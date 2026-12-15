/**
 * Background catalog refresher.
 *
 * Every provider route and every connected account refreshes its catalog on
 * one schedule: an immediate read when nothing is known, otherwise a random
 * offset inside the two-hour period. A successful read schedules the next one
 * a full period later; a failed read backs off from the minimum, doubling up
 * to the period with jitter, while the last known catalog stays in use. Timers
 * are unreferenced, one read runs per target at a time, and disposing clears
 * every timer.
 */

import { CATALOG_REFRESH_PERIOD_MS } from './common.js'

/** First retry delay after a failed refresh; doubled per consecutive failure. */
export const CATALOG_REFRESH_MIN_BACKOFF_MS = 60_000
/** Extra delay fraction added by jitter on top of the doubling backoff. */
const BACKOFF_JITTER_RATIO = 0.25

/** One provider route or connected account whose catalog refreshes. */
export interface CatalogRefreshTarget {
  /** Provider route key (for example `claude`, `cursor`, `ollama-cloud`). */
  provider: string
  /** Connected account key; absent for key-based routes with one catalog. */
  account?: string
  /** Whether a catalog is already known (including a stored seed). */
  hasCatalog(): Promise<boolean> | boolean
  /** Force one read. A transient failure rejects; a rejected credential resolves. */
  refresh(): Promise<unknown>
  /** Picker-visible signature (ids and names) before and after a refresh. */
  pickerSignature?(): Promise<string> | string
  /** Called only when the picker-visible signature changed after a refresh. */
  onCatalogChanged?(): Promise<void> | void
}

/** A provider's current targets; read at each run so accounts follow the store. */
export interface CatalogRefreshSource {
  targets():
    Promise<readonly CatalogRefreshTarget[]> | readonly CatalogRefreshTarget[]
}

/** Scheduler options; tests inject a short period, backoff and seeded random. */
export interface CatalogRefresherOptions {
  periodMs?: number
  minBackoffMs?: number
  random?: () => number
}

function targetKey(target: CatalogRefreshTarget): string {
  return `${target.provider}\u0000${target.account ?? ''}`
}

/** Round an arbitrary random source into [0, 1). */
function unitRandom(random: () => number): number {
  const value = random()
  return Number.isFinite(value) ? Math.min(0.999999, Math.max(0, value)) : 0
}

export class CatalogRefresher {
  private readonly periodMs: number
  private readonly minBackoffMs: number
  private readonly random: () => number
  private readonly sources = new Map<string, CatalogRefreshSource>()
  private readonly targets = new Map<
    string,
    { provider: string; target: CatalogRefreshTarget }
  >()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly failures = new Map<string, number>()
  private readonly running = new Set<string>()
  private readonly pending = new Set<string>()
  /** One initial decision per target key; a newer decision supersedes an older one. */
  private readonly decisions = new Map<string, number>()
  private decisionSeq = 0
  private active = false
  private disposed = false

  constructor(options: CatalogRefresherOptions = {}) {
    this.periodMs = options.periodMs ?? CATALOG_REFRESH_PERIOD_MS
    this.minBackoffMs = options.minBackoffMs ?? CATALOG_REFRESH_MIN_BACKOFF_MS
    this.random = options.random ?? Math.random
  }

  /** Register (or replace) the source for one provider route. */
  addSource(provider: string, source: CatalogRefreshSource): void {
    this.sources.set(provider, source)
    if (this.active && !this.disposed) void this.reconcileProvider(provider)
  }

  /** Begin scheduling every registered source's targets. */
  async start(): Promise<void> {
    if (this.disposed) return
    this.active = true
    await Promise.all(
      [...this.sources.keys()].map((provider) =>
        this.reconcileProvider(provider),
      ),
    )
  }

  /** Re-read every source's targets, scheduling new ones and dropping gone ones. */
  async reconcile(): Promise<void> {
    if (this.disposed) return
    await Promise.all(
      [...this.sources.keys()].map((provider) =>
        this.reconcileProvider(provider),
      ),
    )
  }

  /**
   * Ask for an immediate background read of one affected account, or of every
   * connected account of one provider when `account` is omitted. No other
   * provider or account is scheduled by this call.
   */
  async refresh(provider: string, account?: string): Promise<void> {
    if (this.disposed) return
    await this.reconcileProvider(provider)
    for (const [key, entry] of this.targets) {
      if (entry.provider !== provider) continue
      if (account !== undefined && entry.target.account !== account) continue
      this.failures.delete(key)
      this.schedule(entry.target, 0)
    }
  }

  /** Remove a signed-out account, or every target of a provider when omitted. */
  drop(provider: string, account?: string): void {
    for (const [key, entry] of [...this.targets]) {
      if (entry.provider !== provider) continue
      if (account !== undefined && entry.target.account !== account) continue
      this.dropKey(key)
    }
  }

  /** Stop every timer; in-flight reads finish without scheduling another run. */
  dispose(): void {
    this.disposed = true
    this.active = false
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.targets.clear()
    this.pending.clear()
    this.decisions.clear()
  }

  /** Number of timers currently scheduled (used by teardown checks). */
  pendingTimers(): number {
    return this.timers.size
  }

  private dropKey(key: string): void {
    const timer = this.timers.get(key)
    if (timer !== undefined) clearTimeout(timer)
    this.timers.delete(key)
    this.targets.delete(key)
    this.failures.delete(key)
    this.pending.delete(key)
    this.decisions.delete(key)
  }

  private async reconcileProvider(provider: string): Promise<void> {
    const decisions = await this.readTargets(provider)
    if (decisions.length > 0) await Promise.all(decisions)
  }

  /**
   * Read a provider's current targets and start one initial decision per new
   * target. A key is claimed in {@link decisions} before the first await, so a
   * nested reconcile or a running target cannot schedule it a second time.
   * @returns the decision promises to await when the caller needs the timers set.
   */
  private async readTargets(provider: string): Promise<Promise<void>[]> {
    if (this.disposed) return []
    const source = this.sources.get(provider)
    if (source === undefined) return []
    let targets: readonly CatalogRefreshTarget[]
    try {
      targets = await source.targets()
    } catch {
      return []
    }
    if (this.disposed) return []
    const keys = new Set<string>()
    for (const target of targets) {
      const key = targetKey(target)
      keys.add(key)
      this.targets.set(key, { provider, target })
    }
    for (const [key, entry] of [...this.targets]) {
      if (entry.provider === provider && !keys.has(key)) this.dropKey(key)
    }
    const decisions: Promise<void>[] = []
    for (const target of targets) {
      const key = targetKey(target)
      if (
        this.decisions.has(key) ||
        this.timers.has(key) ||
        this.running.has(key) ||
        this.pending.has(key)
      )
        continue
      decisions.push(this.decideInitial(key, target))
    }
    return decisions
  }

  private async decideInitial(
    key: string,
    target: CatalogRefreshTarget,
  ): Promise<void> {
    const token = ++this.decisionSeq
    this.decisions.set(key, token)
    let known: boolean
    try {
      known = await target.hasCatalog()
    } catch {
      known = false
    }
    if (this.disposed || this.decisions.get(key) !== token) return
    this.decisions.delete(key)
    if (!this.targets.has(key) || this.timers.has(key) || this.running.has(key))
      return
    const current = this.targets.get(key)?.target ?? target
    if (!known) {
      this.schedule(current, 0)
      return
    }
    this.schedule(current, Math.floor(unitRandom(this.random) * this.periodMs))
  }

  private backoffDelay(failures: number): number {
    const exponent = Math.min(Math.max(failures - 1, 0), 30)
    const base = Math.min(this.periodMs, this.minBackoffMs * 2 ** exponent)
    const jitter = 1 + unitRandom(this.random) * BACKOFF_JITTER_RATIO
    return Math.min(this.periodMs, Math.floor(base * jitter))
  }

  private schedule(target: CatalogRefreshTarget, delayMs: number): void {
    if (this.disposed) return
    const key = targetKey(target)
    const existing = this.timers.get(key)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(
      () => {
        this.timers.delete(key)
        void this.run(target)
      },
      Math.max(0, delayMs),
    )
    timer.unref()
    this.timers.set(key, timer)
  }

  private async run(target: CatalogRefreshTarget): Promise<void> {
    if (this.disposed) return
    const key = targetKey(target)
    if (this.running.has(key)) {
      this.pending.add(key)
      return
    }
    this.running.add(key)
    try {
      // Re-read the account list even when a run is already under way, but do
      // not wait for new targets' initial decisions before this read executes.
      const decisions = await this.readTargets(target.provider)
      if (decisions.length > 0) void Promise.all(decisions)
      const latest = this.targets.get(key)?.target
      if (latest === undefined) return
      let ok = false
      try {
        const before = latest.pickerSignature
          ? await latest.pickerSignature()
          : undefined
        await latest.refresh()
        ok = true
        if (latest.pickerSignature) {
          const after = await latest.pickerSignature()
          if (after !== before) await latest.onCatalogChanged?.()
        }
      } catch {
        ok = false
      }
      if (this.disposed || !this.targets.has(key)) return
      if (this.pending.delete(key)) {
        this.schedule(latest, 0)
      } else if (ok) {
        this.failures.delete(key)
        this.schedule(latest, this.periodMs)
      } else {
        const failures = (this.failures.get(key) ?? 0) + 1
        this.failures.set(key, failures)
        this.schedule(latest, this.backoffDelay(failures))
      }
    } catch {
      // A scheduler failure must not become an unhandled rejection.
    } finally {
      this.running.delete(key)
    }
  }
}
