import { hostFetch } from '../http.js'
import type { FetchFn } from './common.js'

/** Stable `major.minor.patch` only: prerelease and platform tags are not client versions. */
const STABLE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/

/**
 * Compare two stable `major.minor.patch` versions numerically.
 * @returns negative when `a` is older, positive when newer, 0 when equal.
 */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  const different = left.findIndex((part, index) => part !== right[index])
  return different === -1 ? 0 : left[different]! - right[different]!
}

/** Where a presented CLI version came from; shown in Settings so a stale one is visible. */
export type CliVersionSource = 'npm' | 'local' | 'fallback' | 'config'

/** The CLI version a route presents, and where it came from. */
export interface CliVersion {
  version: string
  source: CliVersionSource
}

/** How strongly a source confirms an equal version; higher wins. */
const SOURCE_RANK: Record<CliVersionSource, number> = {
  fallback: 0,
  local: 1,
  npm: 2,
  config: 0,
}

export interface NpmCliVersionOptions {
  /** Registry metadata of the package's `latest` dist-tag; public, so never send credentials. */
  url: string
  /** Names the CLI in lookup errors. */
  label: string
  /**
   * The bundled version served before the first discovery settles, and the
   * floor a discovered version may never go below.
   */
  fallback: CliVersion
  /**
   * Optional local detection, run during a refresh and never on the request
   * path. Its result wins when it is newer than the fallback or the registry's
   * answer.
   */
  detect?: () => CliVersion | Promise<CliVersion>
  fetchFn?: FetchFn
  now?: () => number
  timeoutMs?: number
}

/**
 * Lazy, shared-per-plugin lookup of an official CLI's newest stable version
 * on npm. Subscription endpoints gate new models on the client version they
 * see, so presenting the released CLI's version keeps new models usable
 * without a plugin release for every CLI bump.
 *
 * A request reads {@link serve}: the greatest version discovered so far,
 * which is the bundled fallback until a discovery settles. Discovery
 * ({@link resolve}) is asynchronous and coalesced, so a request never waits
 * for the registry, a sync local probe, or another caller's refresh.
 */
export class NpmCliVersionCache {
  /** The greatest usable version discovered so far; starts at the bundled fallback. */
  private best: CliVersion
  /** Whether a discovery has finished yet, successfully or not. */
  private settled = false
  private expiresAt = 0
  private pending: Promise<string> | undefined
  private readonly fetchFn: FetchFn
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(private readonly options: NpmCliVersionOptions) {
    this.best = options.fallback
    this.fetchFn = options.fetchFn ?? hostFetch
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? 5000
  }

  /** A manual catalog refresh also checks for a newly released CLI. */
  invalidate(): void {
    this.expiresAt = 0
  }

  /**
   * The greatest version already discovered, without waiting on anything. The
   * first call starts one discovery in the background, so a request that runs
   * before any catalog or Settings read still teaches later requests the newer
   * version instead of joining that lookup.
   * @returns the version the route may present right now.
   */
  serve(): CliVersion {
    // A generation-only route still keeps the cache fresh: the first read
    // starts discovery, and later reads start the next one when the TTL or
    // the failure retry cadence has come due.
    if (
      this.pending === undefined &&
      (!this.settled || this.now() >= this.expiresAt)
    ) {
      void this.resolve().catch(() => undefined)
    }
    return this.best
  }

  resolve(): Promise<string> {
    if (this.pending !== undefined) return this.pending
    if (this.settled && this.now() < this.expiresAt)
      return Promise.resolve(this.best.version)
    this.pending = this.refresh().finally(() => {
      this.pending = undefined
    })
    return this.pending
  }

  /**
   * The version presented right now, without waiting on the registry;
   * undefined until the first lookup finishes, so a lookup still in flight
   * is never reported as a failed one.
   */
  current(): CliVersion | undefined {
    return this.settled ? this.best : undefined
  }

  private async refresh(): Promise<string> {
    // Each source publishes as it lands: a slow local probe must not hold a
    // registry answer that has already arrived, and the reverse holds too.
    const detection = this.detected().then((detected) => {
      if (detected !== undefined) this.raise(detected)
    })
    const registry = this.registry().then((fetched) => {
      if (fetched === undefined) {
        // Retain last-known good; on first use this is the fallback. The
        // shorter expiry keeps the existing failure retry cadence.
        this.expiresAt = this.now() + 5 * 60_000
        return
      }
      this.raise({ version: fetched, source: 'npm' })
      this.expiresAt = this.now() + 6 * 60 * 60_000
    })
    try {
      await Promise.all([detection, registry])
    } finally {
      this.settled = true
    }
    return this.best.version
  }

  /** Local detection's version, or undefined when absent, failing, or malformed. */
  private async detected(): Promise<CliVersion | undefined> {
    if (this.options.detect === undefined) return undefined
    try {
      return await this.options.detect()
    } catch {
      return undefined
    }
  }

  /** The registry's `latest` version, or undefined when it fails, stalls, or regresses. */
  private async registry(): Promise<string | undefined> {
    const { url, label } = this.options
    const known = this.best.version
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const lookup = async (): Promise<string> => {
        const response = await this.fetchFn(url, {
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`${label} version lookup failed`)
        const payload: unknown = await response.json()
        const version = (payload as { version?: unknown } | null)?.version
        // Ignore prerelease/platform tags and malformed or regressed metadata.
        if (typeof version !== 'string' || !STABLE_VERSION.test(version)) {
          throw new Error(`Invalid stable ${label} version`)
        }
        if (compareVersions(version, known) < 0)
          throw new Error(`Older ${label} version`)
        return version
      }
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`${label} version lookup timed out`))
        }, this.timeoutMs)
      })
      // Also bounded when an injected transport ignores cancellation.
      return await Promise.race([lookup(), timeout])
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Keep the greatest usable version: a failed or out-of-order result never
   * downgrades, and a registry answer at the same version still confirms the
   * provenance Settings reports (npm over local over the bundled fallback).
   */
  private raise(candidate: CliVersion): void {
    const comparison = compareVersions(candidate.version, this.best.version)
    if (
      comparison > 0 ||
      (comparison === 0 &&
        SOURCE_RANK[candidate.source] > SOURCE_RANK[this.best.source])
    )
      this.best = candidate
  }
}
