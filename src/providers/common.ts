/**
 * Plumbing shared by the subscription adapters: HTTP error mapping, a
 * stream idle watchdog, fetch failure classification, OAuth endpoint errors,
 * and the per-provider {@link TokenManager} that owns session freshness.
 * Concurrent refreshes for one provider coalesce behind a single in-flight
 * promise (`inflight`), so a rotating refresh token is never spent twice.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { durationMs, retryAfterInstant, waitFromReset } from './rate-limit.js'
import type { RateLimitResetReader } from './rate-limit.js'
import { subscriptionError } from '../llm-error.js'

/** One configured model catalog entry. */
export interface ModelEntry {
  /** Wire model id; must be non-empty. */
  id: string
  /** Selector label; defaults to the id. */
  name?: string
  /** Known combined request/response context capacity. */
  contextWindow?: number
  /** Per-request output cap for this model. */
  maxTokens?: number
  /** Accepted request modalities; when set, wins over the provider default. */
  inputModalities?: ('text' | 'image')[]
  /**
   * Force this model's upstream protocol. Only the copilot adapter consumes
   * the semantics; the union is inlined here to avoid a circular import of
   * the copilot module's `CopilotWire`.
   */
  wire?: 'chat-completions' | 'responses'
}

/**
 * Validate a configured model catalog (mirrors llm-deepseek's resolveModels).
 * @param models - raw configured entries.
 * @param label - diagnostic prefix naming the provider.
 * @returns the validated entries.
 */
export function validateModels(
  models: readonly ModelEntry[],
  label: string,
): ModelEntry[] {
  const seen = new Set<string>()
  return models.map((model) => {
    if (model.id.length === 0)
      throw new Error(`${label}: catalog model ids must be non-empty`)
    if (model.name !== undefined && model.name.length === 0) {
      throw new Error(`${label}: catalog model "${model.id}" has an empty name`)
    }
    if (
      model.contextWindow !== undefined &&
      (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)
    ) {
      throw new Error(
        `${label}: catalog model "${model.id}" contextWindow must be a positive integer`,
      )
    }
    if (
      model.maxTokens !== undefined &&
      (!Number.isInteger(model.maxTokens) || model.maxTokens <= 0)
    ) {
      throw new Error(
        `${label}: catalog model "${model.id}" maxTokens must be a positive integer`,
      )
    }
    if (
      model.inputModalities !== undefined &&
      (model.inputModalities.length === 0 ||
        model.inputModalities.some(
          (modality) => modality !== 'text' && modality !== 'image',
        ))
    ) {
      throw new Error(
        `${label}: catalog model "${model.id}" inputModalities must be a non-empty list of "text"/"image"`,
      )
    }
    if (
      model.wire !== undefined &&
      model.wire !== 'chat-completions' &&
      model.wire !== 'responses'
    ) {
      throw new Error(
        `${label}: catalog model "${model.id}" wire must be "chat-completions" or "responses"`,
      )
    }
    if (seen.has(model.id))
      throw new Error(`${label}: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...(model.name === undefined ? {} : { name: model.name }),
      ...(model.contextWindow === undefined
        ? {}
        : { contextWindow: model.contextWindow }),
      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
      ...(model.inputModalities === undefined
        ? {}
        : { inputModalities: [...model.inputModalities] }),
      ...(model.wire === undefined ? {} : { wire: model.wire }),
    }
  })
}

/**
 * Provider failures can echo credentials or customer input in any format.
 * Shape-based filtering cannot make arbitrary response text safe to display.
 * Here, safe means this diagnostic carries no provider-controlled free text,
 * not that secrets cannot exist elsewhere in the system. Keep raw responses
 * internal for classification and reset parsing; display only local summaries.
 * This deliberately loses model, parameter and plan details useful to support.
 */
function providerDiagnostic(summary: string, hasBody: boolean): string {
  return hasBody ? `${summary}: [provider response body omitted]` : summary
}

/**
 * Parse a provider response or stored JSON string without exposing input excerpts.
 * Success returns the same JSON value; only SyntaxError is replaced, preserving
 * parse-failure type checks and leaving body-read/abort failures unchanged.
 * Node's Unexpected token errors include a bounded input excerpt. Do not retain
 * the original error as cause: the host displays causes recursively.
 * @param input - response to consume once, or JSON text to parse.
 * @param origin - local endpoint/operation label; never response.url, a discovered
 *   URL, a credential, or any other provider-controlled text.
 * @returns the parsed value, without validation or credential filtering.
 * @throws SyntaxError with the local origin and a fixed omission marker.
 */
export async function parseProviderJson<T = unknown>(
  input: Response | string,
  origin: string,
): Promise<T> {
  try {
    return (
      typeof input === 'string' ? JSON.parse(input) : await input.json()
    ) as T
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) throw error
    // Do not attach the original SyntaxError: Node's message quotes the input, and the host renders cause.
    // eslint-disable-next-line preserve-caught-error -- the replacement omits the provider excerpt on purpose
    throw new SyntaxError(providerDiagnostic(`${origin}: invalid JSON`, true))
  }
}

/**
 * Read a bounded JSON body; oversized or malformed payloads fail loudly.
 * Bytes accumulate per chunk and the stream is cancelled past the cap, so
 * the bound limits memory even when the body has no end; a declared
 * over-cap `content-length` fails before the first read.
 */
export async function readBoundedJson(
  response: Response,
  label: string,
  maxBytes: number,
): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    // Stop the socket too: the headers arrived, but the body must never flow.
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`${label} response exceeds ${String(maxBytes)} bytes`)
  }
  if (response.body === null) throw new Error(`${label} response has no body`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) {
        // Cancel before throwing so the live stream does not linger behind
        // a rejection the caller already stopped listening to.
        await reader.cancel().catch(() => undefined)
        throw new Error(`${label} response exceeds ${String(maxBytes)} bytes`)
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* best effort */
    }
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`${label} response is not JSON`)
  }
}

/** Failure code for a Claude request Anthropic rejects for unenabled extra usage. */
export const CLAUDE_EXTRA_USAGE_REQUIRED = 'CLAUDE_EXTRA_USAGE_REQUIRED'

/**
 * Compose the local explanation for an extra-usage rejection. It names the
 * account when known and the place to enable extra usage, and never includes
 * provider response text.
 * @param accountName - the account's alias or label, when known.
 * @returns the message shown to the reader.
 */
export function claudeExtraUsageMessage(accountName?: string): string {
  const account =
    accountName === undefined || accountName.length === 0
      ? 'this Claude account'
      : accountName
  return `Claude requires extra usage for ${account}; add extra usage at claude.ai/settings/usage, or choose another account.`
}

/** Account keys attached to failures that need the serving account named later. */
const failureAccounts = new WeakMap<object, string>()

/**
 * Remember which account produced a failure without widening its serialized
 * failure shape.
 * @param error - the thrown failure.
 * @param account - the serving account key.
 */
export function attachFailureAccount(error: unknown, account: string): void {
  if (typeof error === 'object' && error !== null)
    failureAccounts.set(error, account)
}

/**
 * Read the account attached to a failure, when one was recorded.
 * @param error - the thrown failure.
 * @returns the account key, or undefined.
 */
export function failureAccountOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? failureAccounts.get(error)
    : undefined
}

/** Recognize Anthropic's extra-usage invalid-request rejection from its body. */
function isClaudeExtraUsageError(body: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  if (typeof parsed !== 'object' || parsed === null) return false
  const error = (parsed as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return false
  const detail = error as { type?: unknown; message?: unknown }
  if (
    detail.type !== 'invalid_request_error' ||
    typeof detail.message !== 'string'
  )
    return false
  return (
    /extra usage/i.test(detail.message) &&
    /(?:third-party apps|plan limits)/i.test(detail.message)
  )
}

/** Optional per-call hooks {@link httpLlmError} uses to read a rate-limit window. */
export interface HttpLlmErrorOptions {
  /**
   * The calling provider's reader for the instant its rate-limit window
   * reopens. Consulted on a 429 only, and there ahead of the generic
   * `retry-after` header, because a provider's own field names the window while
   * `retry-after` often names a short backoff.
   */
  rateLimitReset?: RateLimitResetReader
  /** Diagnostic sink for a 429 that disclosed no reset instant this code recognizes. */
  onWarn?: (message: string) => void
}

/**
 * Build an LlmError from a non-2xx provider response, mapping the status to a
 * stable code and, for a rate-limited request, the disclosed reset instant to
 * the `providerRetryAfterMs` the retry plugin waits out.
 *
 * A 429 classifies as `RATE_LIMIT` on the strength of the status alone, ahead
 * of the quota-wording check. On these routes there is no terminal quota to
 * distinguish: a subscription has no balance to top up, only a window that
 * reopens, and providers announce an exhausted window with wording
 * (`usage_limit_reached`) the shared classifier reads as permanent.
 * @param response - the failed response.
 * @param label - diagnostic prefix naming the provider API.
 * @param options - the calling provider's rate-limit reader and warning sink.
 * @returns the classified error.
 */
export async function httpLlmError(
  response: Response,
  label: string,
  options: HttpLlmErrorOptions = {},
): Promise<LlmError> {
  let body = ''
  try {
    body = await response.text()
  } catch {
    // Only swallow error-body reading: the HTTP status still identifies the failure.
  }
  // Preserve the existing classification window; reset readers need the full body.
  const shown = body.slice(0, 500)
  let code: string
  if (response.status === 401 || response.status === 403) code = 'AUTH'
  else if (response.status === 429) code = 'RATE_LIMIT'
  else if (response.status === 400 && isClaudeExtraUsageError(body))
    code = CLAUDE_EXTRA_USAGE_REQUIRED
  else if (isQuotaExceededError(shown)) code = QUOTA_EXCEEDED_CODE
  else if (response.status === 400 && isContextWindowExceededError(shown))
    code = CONTEXT_WINDOW_EXCEEDED_CODE
  else if (response.status === 408 || response.status === 504) code = 'TIMEOUT'
  else if (response.status >= 500) code = 'SERVER'
  else code = `HTTP_${String(response.status)}`
  const message =
    code === CLAUDE_EXTRA_USAGE_REQUIRED
      ? claudeExtraUsageMessage()
      : providerDiagnostic(
          `${label} error (HTTP ${String(response.status)}, ${code})`,
          body.length > 0,
        )
  const now = Date.now()
  // The provider's reader runs on a 429 and nowhere else. Providers attach
  // their rate-limit headers to every response, so reading them on a transient
  // 500 would report the current window's rollover — hours out — as the delay
  // before retrying a failure that has nothing to do with the window, and the
  // retry plugin honours `providerRetryAfterMs` for every retryable code.
  // `retry-after` stays readable on any status: there it is a real backoff the
  // provider asked for (a 503 shedding load), not a window snapshot.
  //
  // On a 429 the provider's own field wins outright rather than being raced
  // against `retry-after`: a rejected window often carries both, and the
  // generic header then names a short backoff that would burn the retry budget
  // re-hitting the same closed window.
  const rateLimited = response.status === 429
  const reset = rateLimited
    ? (options.rateLimitReset?.(response, body, now) ??
      googleQuotaReset(body, now) ??
      retryAfterInstant(response, now))
    : retryAfterInstant(response, now)
  if (reset === undefined && rateLimited) {
    // Header names and values are provider-controlled too; none are displayed.
    options.onWarn?.(
      providerDiagnostic(
        `${label}: 429 disclosed no reset time; [provider response headers omitted]`,
        body.length > 0,
      ),
    )
  }
  return subscriptionError(message, code, {
    status: response.status,
    ...(reset === undefined
      ? {}
      : { providerRetryAfterMs: waitFromReset(reset, now) }),
  })
}

/**
 * Read a Google RPC quota reset from a 429 body.
 *
 * Antigravity discloses the window in `quotaResetDelay` and
 * `quotaResetTimeStamp` and supplies no rate-limit reader. A wait beyond the
 * route's delay ceiling makes the retry plugin fail the turn immediately
 * rather than spending its local retry budget on a closed window. The
 * relative delay wins: it is measured from this response, so a skewed local
 * clock cannot stretch or erase it the way it would an absolute timestamp.
 * @param body - the complete response body.
 * @param now - the current epoch milliseconds.
 * @returns the reset instant, or undefined when the body does not name one.
 */
function googleQuotaReset(body: string, now: number): number | undefined {
  const delay = /"quotaResetDelay"\s*:\s*"([^"]+)"/.exec(body)
  if (delay !== null) {
    const ms = durationMs(delay[1])
    if (ms !== undefined && ms > 0) return now + ms
  }
  const stamp = /"quotaResetTimeStamp"\s*:\s*"([^"]+)"/.exec(body)
  if (stamp === null) return undefined
  const instant = Date.parse(stamp[1])
  return Number.isFinite(instant) && instant > now ? instant : undefined
}

/**
 * Parse a response's `retry-after` header (seconds) into milliseconds.
 * @param response - the failed response.
 * @returns the delay in ms, or undefined when absent/unusable.
 */
function parseRetryAfterMs(response: Response): number | undefined {
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter === null) return undefined
  const seconds = Number(retryAfter)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
}

/** An idle watchdog: aborts its signal when no SSE activity arrives within the timeout. */
export interface IdleWatchdog {
  /** Signal to pass to fetch and body reads; aborts on caller cancel or idle expiry. */
  readonly signal: AbortSignal
  /** Reset the idle timer (call on every received SSE event). */
  pulse(): void
  /** Stop the timer and detach from the caller signal. */
  stop(): void
  /** Whether the last abort came from idle expiry rather than caller cancellation. */
  timedOut(): boolean
}

/**
 * Create an idle watchdog chained to the caller's signal.
 * @param caller - the request's own abort signal, when present.
 * @param timeoutMs - maximum idle interval while a stream read is outstanding.
 * @returns the watchdog; always {@link IdleWatchdog.stop} it when the stream ends.
 */
export function idleWatchdog(
  caller: AbortSignal | undefined,
  timeoutMs: number,
): IdleWatchdog {
  const controller = new AbortController()
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      expired = true
      controller.abort(
        new Error(`stream idle timeout after ${String(timeoutMs)}ms`),
      )
    }, timeoutMs)
    timer.unref()
  }
  const onCallerAbort = (): void => controller.abort(caller?.reason)
  if (caller?.aborted === true) controller.abort(caller.reason)
  else caller?.addEventListener('abort', onCallerAbort, { once: true })
  arm()
  return {
    signal: controller.signal,
    pulse: arm,
    stop() {
      if (timer !== undefined) clearTimeout(timer)
      caller?.removeEventListener('abort', onCallerAbort)
    },
    timedOut: () => expired,
  }
}

/**
 * Classify a thrown fetch failure. Caller cancellation maps to ABORTED, idle
 * expiry to TIMEOUT, and everything else (DNS, TLS, refused connection) to
 * TRANSPORT with the cause chained.
 * @param label - diagnostic prefix naming the provider API.
 * @param error - the thrown value.
 * @param watchdog - the request's idle watchdog.
 * @param caller - the request's own abort signal, when present.
 * @returns the classified error.
 */
export function mapFetchFailure(
  label: string,
  error: unknown,
  watchdog: IdleWatchdog,
  caller: AbortSignal | undefined,
): LlmError {
  if (watchdog.timedOut())
    return new LlmError(`${label} stream idle timeout`, 'TIMEOUT', {
      cause: error,
    })
  if (caller?.aborted === true)
    return new LlmError(`${label} request aborted by caller`, 'ABORTED', {
      cause: error,
    })
  if (error instanceof LlmError) return error
  return new LlmError(`${label} request failed`, 'TRANSPORT', { cause: error })
}

/** OAuth token-endpoint failure carrying the provider's `error` code when it sent one. */
export class OAuthEndpointError extends Error {
  /** HTTP status of the token endpoint response. */
  readonly status: number
  /** The provider's OAuth `error` code (e.g. `invalid_grant`), when present. */
  readonly oauthCode: string | undefined
  /**
   * The endpoint's `retry-after`, in ms, when it sent one. Usage/models
   * endpoints reuse this error type and can rate-limit progressively (each
   * hit within the window extends the next one), so a caller retrying on a
   * fixed schedule instead of honoring this can keep an account locked out
   * indefinitely.
   */
  readonly retryAfterMs: number | undefined

  constructor(
    message: string,
    status: number,
    oauthCode?: string,
    retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'OAuthEndpointError'
    this.status = status
    this.oauthCode = oauthCode
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * Read an OAuth JSON error body into an {@link OAuthEndpointError}. Two body
 * shapes are understood: RFC 6749 (`{ error: "invalid_grant", error_description }`)
 * and the OpenAI API envelope the auth.openai.com token endpoint now answers
 * with (`{ error: { code: "refresh_token_reused", message } }`). The code
 * must land in `oauthCode` either way — the permanent-failure classifiers
 * key on it, and an unrecognized shape would keep a dead login forever.
 * @param response - the failed token-endpoint response.
 * @param label - diagnostic prefix naming the provider.
 * @returns the error to throw.
 */
export async function oauthEndpointError(
  response: Response,
  label: string,
): Promise<OAuthEndpointError> {
  let oauthCode: string | undefined
  let body = ''
  try {
    body = await response.text()
    const parsed = JSON.parse(body) as { error?: unknown }
    if (typeof parsed.error === 'string') {
      oauthCode = parsed.error
    } else if (typeof parsed.error === 'object' && parsed.error !== null) {
      const nested = parsed.error as { code?: unknown }
      if (typeof nested.code === 'string' && nested.code.length > 0)
        oauthCode = nested.code
    }
  } catch {
    // Only swallow error-body reading/parsing: HTTP status still identifies the failure.
  }
  // oauthCode remains structural for auth classification, never display text.
  const message = providerDiagnostic(
    `${label} token endpoint error (HTTP ${String(response.status)})`,
    body.length > 0,
  )
  return new OAuthEndpointError(
    message,
    response.status,
    oauthCode,
    parseRetryAfterMs(response),
  )
}

/** A session fresh enough to serve a request without a refresh. */
interface TimedSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

/** Provider hooks the token manager needs. */
export interface TokenManagerOptions<S extends TimedSession> {
  /** Human-readable provider name for error messages. */
  displayName: string
  /** Refresh this long before `expiresAt`. */
  preemptMs: number
  load(): Promise<S | undefined>
  save(session: S): Promise<void>
  remove(): Promise<void>
  /** Perform the provider's refresh-token grant. */
  refresh(session: S): Promise<S>
  /** Whether a refresh failure is permanent (re-login required). */
  isPermanent(error: unknown): boolean
  /** Called after a permanent refresh failure deleted the stored session. */
  onRemoved?(): void
}

/**
 * Per-provider session freshness: loads the stored session, refreshes
 * proactively inside the preempt window or on demand after a 401, and
 * coalesces concurrent refreshes behind one in-flight promise. Permanent
 * refresh failures delete the stored session and surface INVALID_CREDENTIAL
 * with a re-login hint; transient failures fall back to a still-valid token.
 */
export class TokenManager<S extends TimedSession> {
  private inflight: Promise<S> | undefined
  /** The session whose refresh token the in-flight refresh is spending. */
  private attempted: S | undefined

  constructor(private readonly options: TokenManagerOptions<S>) {
    this.options = options
  }

  /**
   * Read the stored session without any refresh side effect. Catalog queries
   * (`listModels`) use this to decide whether the provider is logged in.
   * @returns the stored session, or `undefined` when logged out.
   */
  peek(): Promise<S | undefined> {
    return this.options.load()
  }

  /**
   * Whether a session is currently stored (cheap; never refreshes).
   * @returns true when logged in.
   */
  async hasSession(): Promise<boolean> {
    return (await this.options.load()) !== undefined
  }

  /**
   * Resolve a usable session, refreshing proactively or on demand.
   * @param forceRefresh - refresh regardless of expiry (used after a 401).
   * @returns the persisted session to send.
   * @throws LlmError MISSING_CREDENTIAL when logged out, INVALID_CREDENTIAL
   *   when the refresh grant is permanently rejected.
   */
  async session(forceRefresh = false): Promise<S> {
    const session = await this.options.load()
    if (session === undefined) {
      throw new LlmError(
        `dsh-subscriptions: not logged in to ${this.options.displayName}; ` +
          'log in via Settings → Subscriptions in the dsh web app',
        'MISSING_CREDENTIAL',
      )
    }
    if (
      !forceRefresh &&
      session.expiresAt - Date.now() > this.options.preemptMs
    ) {
      return session
    }
    this.inflight ??= this.doRefresh(session).finally(() => {
      this.inflight = undefined
    })
    try {
      return await this.inflight
    } catch (error) {
      if (this.options.isPermanent(error)) {
        // A re-login may have landed while this refresh was failing: its
        // session carries a different refresh token, and deleting it would
        // log out an account that just signed in. Serve it instead.
        const attempted = this.attempted
        const stored = await this.options.load()
        if (
          stored !== undefined &&
          attempted !== undefined &&
          stored.refreshToken !== attempted.refreshToken
        ) {
          return stored
        }
        await this.options.remove()
        this.options.onRemoved?.()
        throw new LlmError(
          `${this.options.displayName} login expired or was revoked; log in again via Settings → Subscriptions`,
          'INVALID_CREDENTIAL',
          { cause: error },
        )
      }
      if (!forceRefresh && session.expiresAt > Date.now()) {
        // Transient refresh failure with a still-valid token: use it.
        return session
      }
      throw error instanceof LlmError
        ? error
        : new LlmError(
            `${this.options.displayName} token refresh failed`,
            'AUTH',
            { cause: error },
          )
    }
  }

  private async doRefresh(session: S): Promise<S> {
    // A concurrent caller may have refreshed while this one waited: re-read
    // the store and skip the round trip when the stored session is fresh.
    const current = await this.options.load()
    if (
      current !== undefined &&
      current.accessToken !== session.accessToken &&
      current.expiresAt - Date.now() > this.options.preemptMs
    ) {
      return current
    }
    const attempted = current ?? session
    this.attempted = attempted
    const next = await this.options.refresh(attempted)
    await this.options.save(next)
    return next
  }
}

/** Fetch signature adapters accept for discovery calls (injectable for tests). */
export type FetchFn = typeof fetch

/** Bound on one account catalog fetch or usage poll — a hang must not block the picker. */
export const DISCOVERY_TIMEOUT_MS = 10_000

/**
 * Run `work` with an aborting signal. Resolves undefined when the timeout
 * fires (the fetch is aborted); other failures propagate.
 */
export function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  const signal = AbortSignal.timeout(timeoutMs)
  const aborted = new Promise<undefined>((resolve) => {
    if (signal.aborted) resolve(undefined)
    else
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
  })
  return Promise.race([
    work(signal).then(
      (value) => (signal.aborted ? undefined : value),
      (error: unknown) => {
        if (signal.aborted) return undefined
        throw error
      },
    ),
    aborted,
  ])
}

/** One rate-limit window reported by a provider's usage endpoint. */
export interface UsageWindow {
  /** Window kind: `session` for the short rolling window, `weekly` for the 7-day one. */
  kind: 'session' | 'weekly' | 'other'
  /** Model scope for model-specific windows (e.g. `Opus`), when the provider names one. */
  scope?: string
  /** Percent of the window already consumed (0–100). */
  usedPercent?: number
  /** Epoch milliseconds at which the window resets, when the provider discloses it. */
  resetsAt?: number
  /** Epoch milliseconds of the billing/window start, when disclosed. */
  startsAt?: number
  /** Reported duration; not sufficient to establish fixed-window semantics. */
  windowDurationMs?: number
  /** Provider-verified fixed interval; permits deriving start from end and duration. */
  fixedWindow?: boolean
  /**
   * Display-only start the reader assumed (kind or label based, clamped
   * to now). The time marker may ride it; pace and color must never —
   * it is not evidence of when the window opened. Mutually exclusive
   * with `startsAt`.
   */
  displayStartsAt?: number
  /**
   * Amount already spent in this window, in the currency's minor unit
   * (cents for USD), when the provider reports money instead of, or
   * beside, a percentage. `usedPercent` stays the color and pace input.
   */
  usedAmount?: number
  /** Ceiling the provider reports for this window, in the same minor unit. */
  limitAmount?: number
  /** Whether the ceiling came from the provider or the configured fallback. */
  limitSource?: 'provider' | 'configured'
  /** Amount still available, when the provider reports it. */
  remainingAmount?: number
  /** ISO 4217 currency of the amounts; absent when the provider reports none. */
  currency?: string
}

/** One banked reset credit (Codex), or one grant containing resets (Claude). */
export interface ResetCredit {
  id?: string
  grantedAt?: number
  /** Expiration in epoch ms; never a recurring usage-window reset. */
  expiresAt?: number
  /** Claude grant counts; one array entry per grant, not per remaining reset. */
  resetsTotal?: number
  resetsLeft?: number
  /** Claude's disclosed grant state, absent when the server omits it. */
  usableNow?: boolean
  paused?: boolean
  /**
   * Claude server-selected grant is currently usable. Read-only metadata, not
   * permission to redeem; no Claude redemption endpoint is implemented.
   * Codex entries omit this field and retain their existing semantics.
   */
  claimable?: boolean
  /** Claude program cooldown in epoch ms, repeated on each grant when disclosed. */
  cooldownUntil?: number
}

/** Subscription usage of one provider, as served by the `usage` RPC endpoint. */
export interface ProviderUsage {
  /** Original successful observation time, preserved across cache reads. */
  observedAt?: number
  /** Last refresh failed; cached numbers are display-only until recovery. */
  stale?: boolean
  /** False when the provider has no usage endpoint (grok); windows are absent then. */
  supported: boolean
  /** Usage windows in display order. */
  windows?: UsageWindow[]
  /** Plan name the usage endpoint reported, when present. */
  plan?: string
  /**
   * The provider reported no plan window — no session and no weekly bucket —
   * while still reporting a budget. Displays state it instead of presenting the
   * budget as the whole reading.
   */
  planWindowsAbsent?: boolean
  /** Banked Codex resets or Claude grants, when the provider discloses them. */
  resetCredits?: ResetCredit[]
  /** Optional reset lookup failure; ordinary usage remains usable. */
  resetCreditsError?: string
}

/** One model discovered from a provider's live model-list endpoint. */
export interface DiscoveredModel {
  /** Account-specific server-advertised ceiling for local context overrides. */
  maxContextWindow?: number
  /** Wire model id. */
  id: string
  /** Human-readable display name. */
  name: string
  description?: string
  /** Advertised combined context capacity in tokens. */
  contextWindow?: number
  /** Server-advertised per-request output token ceiling, when disclosed. */
  maxOutputTokens?: number
  /** Provider sort hint; lower sorts earlier. */
  priority?: number
  /** Advertised reasoning efforts, when the provider discloses them. */
  reasoning?: {
    efforts: { id: ReasoningEffortId; name: string; description?: string }[]
    defaultEffort?: ReasoningEffortId
  }
  /** Accepted request modalities the endpoint advertised (e.g. Copilot's vision support flag). */
  inputModalities?: ('text' | 'image')[]
  /** Claude-specific: which extended-thinking wire shape this model accepts. */
  thinkingType?: 'enabled' | 'adaptive'
  /** Codex-specific: the catalog advertises a fast (priority) service tier. */
  fastTier?: boolean
  /** Copilot-specific: which upstream protocol the model's endpoints speak. */
  copilotWire?: 'chat-completions' | 'responses'
  /**
   * Copilot-specific: the catalog also lists `/responses` for this model
   * (dual-protocol entries, e.g. gpt-5.4), so a chat-wire request may reroute
   * there when it combines function tools with a reasoning effort.
   */
  copilotResponses?: boolean
}

/** Display name for a wire reasoning-effort identifier. */
export function effortDisplayName(effort: string): string {
  return effort === 'xhigh'
    ? 'Extra High'
    : effort.charAt(0).toUpperCase() + effort.slice(1)
}

/** The reasoning-block shape every caller passes to {@link mergeReasoning}. */
export interface ReasoningBlock {
  efforts: readonly {
    id: ReasoningEffortId
    name: string
    description?: string
  }[]
  defaultEffort?: ReasoningEffortId
}

/**
 * Fold a configured per-model default effort into a reasoning block, keeping
 * the DSH runtime invariant `defaultEffort ∈ efforts` (the runtime rejects an
 * unknown default with `INVALID_MODEL_REASONING`).
 *
 * A configured level the base set does not advertise is *dropped*, not
 * appended: for claude/grok/copilot the base is the provider's live catalog,
 * i.e. the truth about what the model accepts, so honouring a stale override
 * would put an unsupported effort on every single request instead of letting
 * the harness reject it before provider I/O. The override then simply falls
 * back to the provider's own default until the user picks a level the catalog
 * still lists.
 *
 * `extendable` opts into the opposite rule for a base that is a *built-in
 * fallback* rather than discovered truth (codex, whose static effort list is
 * known to trail the backend): there, appending the configured level is how a
 * newly shipped tier becomes selectable at all.
 * @param configuredDefault - the user-configured default effort id, or undefined.
 * @param base - the discovered/built-in reasoning block, or undefined.
 * @param options - `extendable` marks the base as a fallback that may be extended.
 * @returns the merged block, or undefined when neither side contributes one.
 */
export function mergeReasoning(
  configuredDefault: string | undefined,
  base: ReasoningBlock | undefined,
  options?: { extendable?: boolean },
): DiscoveredModel['reasoning'] | undefined {
  const detached =
    base === undefined
      ? undefined
      : {
          efforts: [...base.efforts],
          ...(base.defaultEffort === undefined
            ? {}
            : { defaultEffort: base.defaultEffort }),
        }
  if (configuredDefault === undefined) return detached
  const effort = ReasoningEffortId(configuredDefault)
  if (base === undefined) {
    // No capability information at all (catalog unavailable, or a model the
    // catalog does not cover). Inventing a reasoning block here would claim a
    // capability nobody advertised; only a fallback-based provider may.
    return options?.extendable === true
      ? {
          efforts: [{ id: effort, name: effortDisplayName(effort) }],
          defaultEffort: effort,
        }
      : undefined
  }
  if (base.efforts.some((entry) => entry.id === effort)) {
    return { efforts: [...base.efforts], defaultEffort: effort }
  }
  if (options?.extendable !== true) return detached
  return {
    efforts: [...base.efforts, { id: effort, name: effortDisplayName(effort) }],
    defaultEffort: effort,
  }
}

/**
 * First account catalog that lists `model` (callers pass default-first).
 * One failing lookup sits that account out so a sibling's metadata still
 * resolves — the same isolation as the picker catalog union.
 */
export async function discoverAcrossAccounts(
  accounts: readonly string[],
  lookup: (account: string) => Promise<DiscoveredModel | undefined>,
): Promise<DiscoveredModel | undefined> {
  for (const account of accounts) {
    try {
      const found = await lookup(account)
      if (found !== undefined) return found
    } catch {
      // sit out
    }
  }
  return undefined
}

/** How often every provider and account catalog is refreshed in the background. */
export const CATALOG_REFRESH_PERIOD_MS = 2 * 60 * 60_000

/**
 * How long a read serves the fallback after a failed discovery instead of
 * re-asking the endpoint. Both request-time reads and cold listings honor it.
 */
export const REQUEST_FAILURE_BACKOFF_MS = 5_000

/**
 * Picker-visible signature of a catalog: the set of model ids and display
 * names. Order changes and capability metadata changes alone do not alter it.
 * @param models - the listed rows, or undefined when nothing is known.
 * @returns a stable signature to compare before and after a refresh.
 */
export function pickerCatalogSignature(
  models: readonly { id: string; name?: string }[] | undefined,
): string {
  if (models === undefined) return ''
  return [
    ...new Set(
      models.map((model) => `${model.id}\u0000${model.name ?? model.id}`),
    ),
  ]
    .sort()
    .join('\n')
}

/** A durable snapshot of one provider's discovered catalog. */
export interface CatalogSnapshot<Model = DiscoveredModel> {
  /** Epoch milliseconds of the successful fetch that produced it. */
  at: number
  models: Model[]
}

/** The durable half of a {@link ModelCatalogCache} (the models.json store). */
export interface CatalogPersistence<Model = DiscoveredModel> {
  /** The last persisted snapshot, or undefined when absent or unusable. */
  load(): Promise<CatalogSnapshot<Model> | undefined>
  /** Persist a fresh snapshot (write-through after every successful fetch). */
  save(snapshot: CatalogSnapshot<Model>): Promise<void>
  /** Drop the persisted snapshot (a 401 proved the credential changed). */
  clear(): Promise<void>
}

/**
 * Cache for one provider's discovered model catalog. The TTL only decides
 * when to REFRESH; it never makes the cache forget: capability metadata
 * (reasoning efforts) must stay stable for a session that selected an effort,
 * or mid-conversation calls fail UNSUPPORTED_REASONING_EFFORT the moment the
 * cache goes stale. `listModels` awaits freshness via {@link get};
 * `resolveModel` uses {@link resolve}, which serves the last-known catalog
 * while a stale entry refreshes in the background, and only awaits the fetch
 * when nothing is known yet. An optional {@link CatalogPersistence} seeds the
 * last-known state across restarts and receives every successful fetch. A 401
 * that still fails after a forced token refresh must call {@link invalidate}.
 */
export class ModelCatalogCache<Model = DiscoveredModel> {
  private entry: CatalogSnapshot<Model> | undefined
  private inflight: Promise<Model[]> | undefined
  /** Settles once the persisted snapshot (when any) has been considered. */
  private seeded: Promise<void> | undefined
  /** Set by {@link invalidate} so an in-flight disk read cannot resurrect dropped state. */
  private seedDisabled = false
  /** Bumped by {@link invalidate} and {@link supersede} so a loser fetch cannot write back. */
  private generation = 0
  /** Identity of the latest refresh, so an abandoned attempt cannot publish. */
  private attemptSeq = 0
  /** Attempts a read gave up on: their late replies are discarded. */
  private readonly abandoned = new Set<number>()
  /** When the last fetch failed, so reads serve the fallback instead of retrying. */
  private failedAt: number | undefined
  /** The failure that set {@link failedAt}, rethrown while the backoff lasts. */
  private lastError: unknown

  constructor(
    private readonly persistence?: CatalogPersistence<Model>,
    private readonly ttlMs = CATALOG_REFRESH_PERIOD_MS,
    options: { seedFromDisk?: boolean } = {},
  ) {
    // A cache fenced by an invalidation may still persist what it fetches; it
    // just may not seed from a store whose clear has not landed yet.
    if (options.seedFromDisk === false) {
      this.seedDisabled = true
      this.seeded = Promise.resolve()
    }
  }

  /**
   * The cached catalog when fresh, without fetching.
   * @returns the cached models, or `undefined` when absent or stale.
   */
  cached(): readonly Model[] | undefined {
    if (this.entry === undefined || Date.now() - this.entry.at >= this.ttlMs)
      return undefined
    return this.entry.models
  }

  /**
   * The last successfully fetched catalog, ignoring TTL. Used to carry
   * capability metadata forward when a later fetch cannot re-enrich.
   * @returns the last-known models, or `undefined` when nothing has been stored.
   */
  lastKnown(): readonly Model[] | undefined {
    return this.entry?.models
  }

  /** Settle the one-time persisted-snapshot read, so last-known checks see it. */
  async ready(): Promise<void> {
    await this.ensureSeeded()
  }

  /** Load the persisted snapshot once; a fetch or invalidate that landed first wins. */
  private ensureSeeded(): Promise<void> {
    if (this.persistence === undefined) return Promise.resolve()
    this.seeded ??= this.persistence.load().then(
      (snapshot) => {
        if (
          snapshot !== undefined &&
          this.entry === undefined &&
          !this.seedDisabled
        ) {
          this.entry = snapshot
        }
      },
      () => undefined,
    )
    return this.seeded
  }

  /** Run (or join) the single in-flight fetch, updating memory and disk on success. */
  private refresh(fetcher: () => Promise<Model[]>): Promise<Model[]> {
    if (this.inflight !== undefined) return this.inflight
    const gen = this.generation
    const attempt = ++this.attemptSeq
    const pending = fetcher()
      .then((models) => {
        // An abandoned attempt must not publish: a newer read may own the slot.
        if (this.generation !== gen || this.abandoned.delete(attempt))
          return models
        this.failedAt = undefined
        this.lastError = undefined
        const snapshot: CatalogSnapshot<Model> = { at: Date.now(), models }
        this.entry = snapshot
        // Write-through is fire-and-forget: a failed save only costs durability.
        void this.persistence?.save(snapshot).catch(() => undefined)
        return models
      })
      .catch((error: unknown) => {
        // Cancellation says nothing about the endpoint; only a real failure
        // makes the next read serve the fallback instead of retrying.
        if (!isAbortShaped(error)) {
          this.failedAt = Date.now()
          this.lastError = error
        }
        throw error
      })
      .finally(() => {
        if (this.generation === gen && this.inflight === pending)
          this.inflight = undefined
      })
    this.inflight = pending
    return pending
  }

  /**
   * Return the last known catalog without starting or awaiting a network
   * read, stale or not. Only an empty cache fetches, bounded by
   * {@link DISCOVERY_TIMEOUT_MS}; a cold read whose previous failure is still
   * inside the backoff fails without calling the fetcher again.
   * @param fetcher - performs the provider's model-list request.
   * @returns the discovered models.
   * @throws the fetcher's failure or the cold-read deadline (the `listModels`
   *   caller warns and falls back).
   */
  async get(fetcher: () => Promise<Model[]>): Promise<readonly Model[]> {
    await this.ensureSeeded()
    const known = this.entry?.models
    if (known !== undefined) return known
    if (
      this.inflight === undefined &&
      this.failedAt !== undefined &&
      Date.now() - this.failedAt < REQUEST_FAILURE_BACKOFF_MS
    ) {
      throw (
        this.lastError ?? new Error('model catalog discovery failed recently')
      )
    }
    const shared = this.inflight ?? this.refresh(fetcher)
    return this.getBounded(shared, this.attemptSeq)
  }

  /** Wait for one cold fetch within the discovery bound, abandoning it on expiry. */
  private async getBounded(
    shared: Promise<Model[]>,
    attempt: number,
  ): Promise<readonly Model[]> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), DISCOVERY_TIMEOUT_MS)
    })
    try {
      const outcome = await Promise.race([shared, expiry])
      if (outcome === 'timeout') {
        this.abandon(attempt)
        const error = new Error('model catalog discovery timed out')
        this.failedAt = Date.now()
        this.lastError = error
        throw error
      }
      return outcome
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Refresh now regardless of the TTL, joining an in-flight fetch. A manager's
   * explicit Reload uses this; ordinary reads keep the TTL.
   * @param fetcher - performs the provider's model-list request.
   * @returns the discovered models.
   * @throws the fetcher's failure.
   */
  async force(fetcher: () => Promise<Model[]>): Promise<readonly Model[]> {
    await this.ensureSeeded()
    return this.refresh(fetcher)
  }

  /**
   * The models for capability resolution. A fresh cache answers directly; a
   * stale one answers immediately from the last-known catalog while a
   * background refresh runs (a mid-conversation `resolveModel` must neither
   * block on nor fail with the network); a cold cache awaits one fetch.
   * @param fetcher - performs the provider's model-list request.
   * @returns the models, or `undefined` when nothing is known (the caller
   *   falls back to its static metadata). Never throws.
   */
  async resolve(
    fetcher: () => Promise<Model[]>,
    onRefreshed?: (models: readonly Model[]) => void,
  ): Promise<readonly Model[] | undefined> {
    await this.ensureSeeded()
    const fresh = this.cached()
    if (fresh !== undefined) return fresh
    const known = this.entry?.models
    if (known !== undefined) {
      // Stale-while-revalidate: the refresh outcome serves the NEXT resolve.
      this.refresh(fetcher)
        .then((models) => onRefreshed?.(models))
        .catch(() => undefined)
      return known
    }
    try {
      const models = await this.refresh(fetcher)
      onRefreshed?.(models)
      return models
    } catch {
      return undefined
    }
  }

  /**
   * The models for one request, bounded in real time. A fresh cache answers
   * directly; a stale one answers from the last-known catalog while a refresh
   * runs behind the same deadline; a cold cache waits within it. A read that
   * expires abandons its refresh: the in-flight slot is released for the next
   * call, and the abandoned attempt's late reply never publishes. When a fetch
   * failed moments ago, the read serves the fallback instead of re-asking —
   * the request already fell back, and explicit listing keeps its own retry.
   * @param fetcher - performs the provider's model-list request.
   * @param options - the request's time budget and the fresh-result hook.
   * @returns the models, or `undefined` when nothing is known in time. Never throws.
   */
  async request(
    fetcher: () => Promise<Model[]>,
    options: {
      /** Hard settle bound for the shared refresh, in milliseconds. */
      timeoutMs: number
      /** Called when a refresh published models during this read. */
      onRefreshed?: (models: readonly Model[]) => void
    },
  ): Promise<readonly Model[] | undefined> {
    await this.ensureSeeded()
    const fresh = this.cached()
    if (fresh !== undefined) return fresh
    const known = this.entry?.models
    if (
      this.inflight === undefined &&
      this.failedAt !== undefined &&
      Date.now() - this.failedAt < REQUEST_FAILURE_BACKOFF_MS
    )
      return known
    const shared = this.inflight ?? this.refresh(fetcher)
    const bounded = this.bounded(shared, this.attemptSeq, options)
    // A stale snapshot answers now; the bounded refresh serves the next read.
    if (known !== undefined) {
      void bounded
      return known
    }
    return (await bounded) ?? undefined
  }

  /** Race one shared refresh against its deadline, abandoning it on expiry. */
  private async bounded(
    shared: Promise<Model[]>,
    attempt: number,
    options: {
      timeoutMs: number
      onRefreshed?: (models: readonly Model[]) => void
    },
  ): Promise<readonly Model[] | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), options.timeoutMs)
    })
    try {
      const outcome = await Promise.race([shared, expiry])
      if (outcome === 'timeout') {
        this.abandon(attempt)
        return undefined
      }
      options.onRefreshed?.(outcome)
      return outcome
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** Release the slot an expired read owned, keeping its late reply out. */
  private abandon(attempt: number): void {
    if (this.attemptSeq !== attempt) return
    this.abandoned.add(attempt)
    this.inflight = undefined
  }

  /**
   * Stop accepting the in-flight fetch and let the next refresh replace the
   * snapshot, while keeping the last known catalog and its stored entry in use
   * until then. A generation bump discards any reply started before this call.
   */
  supersede(): void {
    this.generation += 1
    this.inflight = undefined
    this.abandoned.clear()
    this.failedAt = undefined
    this.lastError = undefined
  }

  /** Drop the cached catalog (e.g. after a 401 proved the credential changed or sign-out). */
  invalidate(): void {
    this.generation += 1
    this.entry = undefined
    this.inflight = undefined
    this.seedDisabled = true
    this.abandoned.clear()
    this.failedAt = undefined
    this.lastError = undefined
    void this.persistence?.clear().catch(() => undefined)
  }
}

/** Whether a fetch stopped because it was cancelled or hit a deadline. */
function isAbortShaped(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
}

/**
 * Invalidation fences and generations for one provider's per-account
 * catalogs. A fenced account's stored snapshot may not seed a cache: the
 * store's clear may still be in flight, and an unopened cache must not
 * resurrect the snapshot a 401 already discarded. The generation changes on
 * every fence, so a refresh started under it cannot invalidate a newer login.
 */
export interface CatalogFence {
  /** Whether a stored snapshot may seed a cache for this account. */
  seeds(account: string): boolean
  /** Fence one account: its stored snapshot may not seed a cache until it is opened. */
  fence(account: string): void
  /**
   * Fence every account, including ones this provider has not opened yet. A
   * provider-wide invalidation must not leave an unopened persisted catalog
   * able to seed itself when it is first read.
   */
  fenceAll(): void
  /** Mark the account's catalog as re-established by a fresh discovery. */
  opened(account: string): void
  /** A token that changes whenever the account is fenced. */
  epoch(account: string): number
}

/** Build one provider's {@link CatalogFence}. */
export function catalogFence(): CatalogFence {
  const fenced = new Set<string>()
  /** Accounts a provider-wide fence still lets seed, after a fresh discovery. */
  const reopened = new Set<string>()
  const epochs = new Map<string, number>()
  let allEpoch = 0
  const epochOf = (account: string): number =>
    allEpoch * 1_000_003 + (epochs.get(account) ?? 0)
  return {
    seeds: (account) =>
      allEpoch === 0 ? !fenced.has(account) : reopened.has(account),
    fence(account) {
      fenced.add(account)
      reopened.delete(account)
      epochs.set(account, (epochs.get(account) ?? 0) + 1)
    },
    fenceAll() {
      allEpoch += 1
      fenced.clear()
      reopened.clear()
    },
    opened(account) {
      fenced.delete(account)
      if (allEpoch !== 0) reopened.add(account)
    },
    epoch: epochOf,
  }
}

/** Whether discovery failed because the stored login is gone. */
export function isMissingOrInvalidCredential(error: unknown): boolean {
  return (
    error instanceof LlmError &&
    (error.code === 'MISSING_CREDENTIAL' || error.code === 'INVALID_CREDENTIAL')
  )
}

/** Whether discovery stopped because the caller cancelled or the timeout fired. */
export function isDiscoveryAborted(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted === true) return true
  // Only treat abort-shaped errors as cancellation when this call had a signal;
  // a refresh TimeoutError must not fail the whole picker union.
  return (
    signal !== undefined &&
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
}

/**
 * Whether discovery failed because the access token was rejected. After
 * {@link discoverOrRetryAuth} this means the token was rejected AGAIN right
 * after a forced refresh: the login is dead server-side (revoked) even though
 * the refresh grant still answers, so the store keeps the session.
 */
export function isDiscoveryAuthFailure(error: unknown): boolean {
  return (
    (error instanceof OAuthEndpointError && error.status === 401) ||
    (error instanceof LlmError && error.code === 'AUTH')
  )
}

/**
 * Run a catalog fetch, retrying once after a forced token refresh when the
 * first attempt is a 401/AUTH. Only {@link ModelCatalogCache.invalidate}s
 * when the retry is also an auth failure, so a refresh race cannot erase
 * last-known capability metadata.
 */
export async function discoverOrRetryAuth<T>(
  session: (forceRefresh?: boolean) => Promise<unknown>,
  catalog: Pick<ModelCatalogCache, 'invalidate'>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error: unknown) {
    if (isMissingOrInvalidCredential(error) || !isDiscoveryAuthFailure(error))
      throw error
    try {
      await session(true)
      return await run()
    } catch (retryError: unknown) {
      if (
        !isMissingOrInvalidCredential(retryError) &&
        isDiscoveryAuthFailure(retryError)
      ) {
        catalog.invalidate()
      }
      throw retryError
    }
  }
}

/**
 * Keep Codex's session header stable for a supplied, non-empty session ID.
 * Existing UUIDs are preserved; other IDs use a SHA-256-derived UUIDv8 (a
 * custom deterministic layout). UUID formatting is a client convention,
 * not a claim about gateway validation or guaranteed prompt-cache hits.
 * Missing and empty IDs have no session identity and receive a fresh UUIDv4.
 */
export function deterministicSessionId(sessionId?: string): string {
  if (sessionId === undefined || sessionId.length === 0) return randomUUID()
  const str = String(sessionId)
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      str,
    )
  ) {
    return str
  }
  const bytes = createHash('sha256').update(str).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
