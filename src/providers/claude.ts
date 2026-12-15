/**
 * Claude Pro/Max subscription provider: OAuth against claude.ai /
 * platform.claude.com with the Claude Code client id, and streaming against
 * the Anthropic Messages API with the Claude Code identity headers.
 */

import { execFile } from 'node:child_process'
import {
  EMPTY_RESPONSE_CODE,
  errorChain,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { FlowSpec } from '../auth/oauth-flow.js'
import type { ClaudeSession } from '../auth/store.js'
import type { ProviderId } from '../auth/store.js'
import type { PoolAdapter } from './pool.js'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import {
  hostSupportsImageOffload,
  IMAGE_OFFLOAD_REQUIRED,
  requiredImageOffloadCount,
  resolveImages,
} from '../translate/resolved.js'
import type { TranslatableMessage } from '../translate/resolved.js'
import {
  markMessageCache,
  streamAnthropic,
  toAnthropicMessages,
  toAnthropicSystem,
  toAnthropicToolAliases,
  toAnthropicTools,
} from '../translate/anthropic.js'
import type {
  AnthropicToolAliases,
  PromptCacheTtl,
} from '../translate/anthropic.js'
import {
  attachFailureAccount,
  CLAUDE_EXTRA_USAGE_REQUIRED,
  claudeExtraUsageMessage,
  httpLlmError,
  idleWatchdog,
  mapFetchFailure,
  mergeReasoning,
  ModelCatalogCache,
  catalogFence,
  discoverAcrossAccounts,
  discoverOrRetryAuth,
  isDiscoveryAborted,
  isDiscoveryAuthFailure,
  isMissingOrInvalidCredential,
  parseProviderJson,
  oauthEndpointError,
  OAuthEndpointError,
} from './common.js'
import {
  AccountTokenManager,
  DISCOVERY_TIMEOUT_MS,
  unionAccountCatalogs,
} from './accounts.js'
import type {
  CatalogPersistence,
  DiscoveredModel,
  FetchFn,
  ModelEntry,
  ProviderUsage,
  UsageWindow,
} from './common.js'
import { hostFetch } from '../http.js'
import { subscriptionError } from '../llm-error.js'
import { compareVersions } from './npm-cli-version.js'
import type { CliVersion } from './npm-cli-version.js'
import {
  DEFAULT_RATE_LIMIT_WAIT,
  DEFAULT_RETRY,
  earliestReset,
  jsonBody,
  resetFromFields,
  resetInstantFromHeader,
  subscriptionRetryPolicy,
} from './rate-limit.js'
import type { RateLimitResetReader, RateLimitWait } from './rate-limit.js'

export const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
export const CLAUDE_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
export const CLAUDE_TOKEN_URL = 'https://claude.ai/v1/oauth/token'
export const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages?beta=true'
export const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile'
export const CLAUDE_MODELS_URL = 'https://api.anthropic.com/v1/models?beta=true'
export const CLAUDE_SCOPE =
  'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
export const CLAUDE_CALLBACK_PATH = '/callback'
// Fallbacks only when discovery is unavailable or the model omits its limits.
const CLAUDE_CONTEXT_WINDOW = 200_000
const CLAUDE_DEFAULT_MAX_TOKENS = 32_000
/** Refresh when the access token has less than this much life left. */
export const CLAUDE_PREEMPT_MS = 5 * 60_000

/**
 * Body fields Anthropic uses to name a reset instant, read when the unified
 * headers are absent.
 */
const CLAUDE_RESET_FIELDS = [
  'resets_at',
  'resetsAt',
  'reset_at',
  'retry_after',
] as const

/**
 * Reads the reset instant of the Anthropic window that rejected a request.
 *
 * `anthropic-ratelimit-unified-*` is the subscription-plan family — the one
 * Claude Code renders as "resets 3pm" — and is the only header that names the
 * window which actually rejected this request. The per-bucket
 * `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset`
 * headers are deliberately not read: they are rollover snapshots attached to
 * every response, so on a 429 they cannot say which bucket refused, and the
 * earliest of them is typically the bucket that still had room — a wait that
 * lands straight back in the closed window. The parsed reset supplies the retry
 * hint; diagnostics omit raw provider headers and body text.
 */
export const claudeRateLimitReset: RateLimitResetReader = (
  response,
  body,
  now,
) => {
  const unified = earliestReset(
    resetInstantFromHeader(response, 'anthropic-ratelimit-unified-reset', now),
    resetInstantFromHeader(
      response,
      'anthropic-ratelimit-unified-fallback-reset',
      now,
    ),
  )
  if (unified !== undefined) return unified
  return resetFromFields(jsonBody(body), CLAUDE_RESET_FIELDS, now)
}

/**
 * The subscription endpoint only serves requests presenting as Claude Code,
 * so these headers impersonate the CLI; the harness attribution user-agent
 * cannot be sent here (one user-agent slot, and the CLI's wins). The endpoint
 * also gates new models on the CLI version, so the version normally comes
 * from npm (`ClaudeCliVersionCache`); this is only the offline floor.
 */
export const CLAUDE_CLI_FALLBACK_VERSION = '2.1.283'

/**
 * Candidate invocations, in order of preference. Windows npm installs expose
 * Claude Code as a `.cmd` shim, which must run through a shell.
 */
const CLAUDE_VERSION_PROBES: readonly (readonly [
  string,
  readonly string[],
  { shell?: boolean },
])[] =
  process.platform === 'win32'
    ? [
        ['claude --version', [], { shell: true }],
        ['claude.cmd --version', [], { shell: true }],
      ]
    : [['claude', ['--version'], {}]]

/** Run one probe; the callback form keeps a hung CLI off the event loop. */
function probeClaudeVersion(
  command: string,
  args: readonly string[],
  options: { shell?: boolean },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: 10_000, encoding: 'utf8', ...options },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(String(stdout))
      },
    )
  })
}

/**
 * Read the locally installed Claude Code version, or the bundled fallback
 * when no usable CLI is found. Detection is asynchronous by construction:
 * a request must never block on a probe.
 */
export async function detectClaudeVersion(): Promise<string> {
  let lastError: unknown
  for (const [command, args, options] of CLAUDE_VERSION_PROBES) {
    try {
      const raw = await probeClaudeVersion(command, args, options)
      const match = raw.match(/(\d+\.\d+\.\d+)/)
      if (match) return match[1]!
    } catch (error: unknown) {
      lastError = error
    }
  }
  // This is debug-only: the fallback is expected when Claude Code is absent.
  if (lastError !== undefined) {
    console.debug(
      'dsh-subscriptions: Claude CLI version detection fell back',
      lastError,
    )
  }
  return CLAUDE_CLI_FALLBACK_VERSION
}

/**
 * The lowest version to present: the bundled fallback, raised to the local
 * CLI's version when that one is newer. An outdated local install must not
 * pin requests to a version the endpoint already rejects for new models.
 * @param detected - the local CLI's version, when local detection ran.
 */
export function claudeCliVersionFloor(detected?: string): CliVersion {
  return detected !== undefined &&
    compareVersions(detected, CLAUDE_CLI_FALLBACK_VERSION) > 0
    ? { version: detected, source: 'local' }
    : { version: CLAUDE_CLI_FALLBACK_VERSION, source: 'fallback' }
}

/** The User-Agent Claude Code sends at `version`. */
export function claudeCliUserAgent(version: string): string {
  return `claude-cli/${version} (external, cli)`
}

// Lazy + memoized: the floor shells out to `claude --version`, so this must
// not run at module-evaluation time (it would fire for every consumer of this
// module regardless of whether Claude is a configured provider). Used when no
// npm-backed resolver is wired in.
let localCliVersion: string | undefined
async function localClaudeCliVersion(): Promise<string> {
  localCliVersion ??= claudeCliVersionFloor(await detectClaudeVersion()).version
  return localCliVersion
}
export const CLAUDE_BETA_FALLBACK = [
  'claude-code-20250219',
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'effort-2025-11-24',
  'compact-2026-01-12',
  'files-api-2025-04-14',
].join(',')

const CLAUDE_BETA_FLAGS = CLAUDE_BETA_FALLBACK

/** Static claude flow facts for the OAuth flow engine. */
export const claudeFlow: FlowSpec = {
  callbackPath: CLAUDE_CALLBACK_PATH,
  // The redirect URI embeds the port, so it must be an ephemeral one.
  listen: { host: 'localhost', ports: [0] },
  buildAuthorizeUrl({ redirectUri, state, pkce }) {
    const params = new URLSearchParams({
      code: 'true',
      client_id: CLAUDE_CLIENT_ID,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: CLAUDE_SCOPE,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state,
    })
    return `${CLAUDE_AUTHORIZE_URL}?${params.toString()}`
  },
}

/** Token endpoint response shape (subset). */
interface ClaudeTokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  scope?: string
}

/**
 * Read the identity one access token belongs to: the e-mail the account label
 * and the multi-account key use, and the plan Settings shows beside it.
 *
 * Best effort by contract: an unavailable endpoint answers `{}` rather than
 * throwing, because only the token exchange owns login success. Callers that
 * need identity to decide something must therefore treat `{}` as "not
 * established" — `refreshClaudeSynced` does, and so does the Claude Code import.
 *
 * @param accessToken - the bearer to ask about.
 * @returns the e-mail and plan, or `{}` when the endpoint did not answer.
 */
export async function fetchClaudeProfile(
  accessToken: string,
): Promise<Pick<ClaudeSession, 'emailAddress' | 'subscriptionType'>> {
  try {
    const response = await hostFetch(CLAUDE_PROFILE_URL, {
      headers: { authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) return {}
    const profile = (await response.json()) as Record<string, unknown>
    const account =
      typeof profile.account === 'object' && profile.account !== null
        ? (profile.account as Record<string, unknown>)
        : {}
    const email =
      profile.emailAddress ??
      profile.email ??
      account.email_address ??
      account.email
    const subscription =
      profile.subscriptionType ??
      profile.subscription_type ??
      account.subscription_type
    return {
      ...(typeof email === 'string' && email.length > 0
        ? { emailAddress: email }
        : {}),
      ...(typeof subscription === 'string' && subscription.length > 0
        ? { subscriptionType: subscription }
        : {}),
    }
  } catch {
    // Profile lookup is decorative; only the token exchange owns login success.
    return {}
  }
}

/** Build a session from a token response. */
async function claudeSession(
  tokens: ClaudeTokenResponse,
  fallbackRefreshToken: string | undefined,
  withProfile: boolean,
): Promise<ClaudeSession> {
  if (
    typeof tokens.access_token !== 'string' ||
    tokens.access_token.length === 0
  ) {
    throw new Error('claude token endpoint returned no access token')
  }
  const refreshToken = tokens.refresh_token ?? fallbackRefreshToken
  if (refreshToken === undefined)
    throw new Error('claude token endpoint returned no refresh token')
  if (typeof tokens.expires_in !== 'number' || tokens.expires_in <= 0) {
    throw new Error('claude token endpoint returned no usable expiry')
  }
  const profile = withProfile
    ? await fetchClaudeProfile(tokens.access_token)
    : {}
  return {
    accessToken: tokens.access_token,
    refreshToken,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    scopes: tokens.scope ?? CLAUDE_SCOPE,
    ...profile,
  }
}

/**
 * Exchange an authorization code for a claude session (JSON grant).
 * @param code - the authorization code from the callback.
 * @param verifier - the PKCE verifier minted for the attempt.
 * @param redirectUri - the attempt's redirect URI.
 * @param state - the attempt's state (echoed to the token endpoint).
 * @returns the session to store.
 */
export async function exchangeClaudeCode(
  code: string,
  verifier: string,
  redirectUri: string,
  state: string,
): Promise<ClaudeSession> {
  const response = await hostFetch(CLAUDE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CLAUDE_CLIENT_ID,
      code_verifier: verifier,
      state,
    }),
  })
  if (!response.ok) throw await oauthEndpointError(response, 'claude')
  return claudeSession(
    (await parseProviderJson(
      response,
      'claude token exchange',
    )) as ClaudeTokenResponse,
    undefined,
    true,
  )
}

/**
 * Refresh a claude session (JSON grant echoing the issued scope).
 * @param session - the stored session.
 * @returns the fresh session to store.
 */
export async function refreshClaude(
  session: ClaudeSession,
): Promise<ClaudeSession> {
  const response = await hostFetch(CLAUDE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: session.refreshToken,
      client_id: CLAUDE_CLIENT_ID,
      scope: session.scopes,
    }),
  })
  if (!response.ok) throw await oauthEndpointError(response, 'claude')
  const next = await claudeSession(
    (await parseProviderJson(
      response,
      'claude token refresh',
    )) as ClaudeTokenResponse,
    session.refreshToken,
    false,
  )
  return {
    ...next,
    ...(session.emailAddress === undefined
      ? {}
      : { emailAddress: session.emailAddress }),
    ...(session.subscriptionType === undefined
      ? {}
      : { subscriptionType: session.subscriptionType }),
  }
}

/**
 * Whether a claude refresh failure means the login is permanently gone.
 * @param error - the thrown refresh error.
 * @returns true when re-login is the only fix.
 */
export function isClaudePermanentRefreshError(error: unknown): boolean {
  return (
    error instanceof OAuthEndpointError &&
    (error.oauthCode === 'invalid_grant' || error.oauthCode === 'invalid_token')
  )
}

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

/** ISO-8601 or numeric epoch (seconds below 1e10 in magnitude, otherwise ms). */
function claudeResetsAt(value: unknown): number | undefined {
  let parsed: number
  if (typeof value === 'number') {
    parsed = Math.trunc(Math.abs(value) < 1e10 ? value * 1000 : value)
  } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    parsed = Date.parse(value)
  } else {
    return undefined
  }
  return Number.isFinite(parsed) && Number.isFinite(new Date(parsed).getTime())
    ? parsed
    : undefined
}

/**
 * Read the observed cedar_ember shape from ItsJazii/pane, not an official
 * contract. Each entry retains its grant id and counts; claimable is only
 * read-only server-selection metadata, never an implemented redemption path.
 */
function claudeResetCredits(
  value: unknown,
  now: number,
): ProviderUsage['resetCredits'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined
  const ember = value as Record<string, unknown>
  if (ember.eligible !== true || !Array.isArray(ember.grants)) return undefined
  const cooldownUntil = claudeResetsAt(ember.cooldown_until)
  // An unparseable disclosed cooldown must not assert that claims are available.
  const cooling =
    cooldownUntil === undefined
      ? ember.cooldown_until !== undefined && ember.cooldown_until !== null
      : cooldownUntil > now
  const credits: NonNullable<ProviderUsage['resetCredits']> = []
  let selected = false
  for (const raw of ember.grants) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const grant = raw as Record<string, unknown>
    const {
      id,
      resets_total: total,
      resets_left: left,
      usable_now: usable,
      paused,
    } = grant
    const expiresAt = claudeResetsAt(grant.ends_at)
    if (
      typeof id !== 'string' ||
      id.trim().length === 0 ||
      typeof total !== 'number' ||
      !Number.isSafeInteger(total) ||
      total < 1 ||
      typeof left !== 'number' ||
      !Number.isSafeInteger(left) ||
      expiresAt === undefined ||
      (usable !== undefined && typeof usable !== 'boolean') ||
      (paused !== undefined && typeof paused !== 'boolean')
    )
      continue
    const resetsLeft = Math.max(0, Math.min(left, total))
    if (resetsLeft === 0) continue
    const claimable =
      !selected &&
      id === ember.next_grant_id &&
      usable === true &&
      paused !== true &&
      !cooling &&
      expiresAt > now
    if (claimable) selected = true
    credits.push({
      id,
      expiresAt,
      resetsTotal: total,
      resetsLeft,
      ...(usable === undefined ? {} : { usableNow: usable }),
      ...(paused === undefined ? {} : { paused }),
      claimable,
      ...(cooldownUntil === undefined ? {} : { cooldownUntil }),
    })
  }
  return credits.length > 0 ? credits : undefined
}

/** Claude session and weekly buckets reset as whole five-hour/seven-day windows. */
function claudeWindowTiming(
  kind: UsageWindow['kind'],
): Pick<UsageWindow, 'windowDurationMs' | 'fixedWindow'> {
  return kind === 'session'
    ? { windowDurationMs: 5 * 60 * 60_000, fixedWindow: true }
    : kind === 'weekly'
      ? { windowDurationMs: 7 * 24 * 60 * 60_000, fixedWindow: true }
      : {}
}

/** Map one legacy `{utilization, resets_at}` bucket; undefined when null or unusable. */
function claudeLegacyWindow(
  value: unknown,
  kind: UsageWindow['kind'],
  scope?: string,
): UsageWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const bucket = value as { utilization?: number; resets_at?: unknown }
  if (
    typeof bucket.utilization !== 'number' ||
    !Number.isFinite(bucket.utilization)
  )
    return undefined
  const resetsAt = claudeResetsAt(bucket.resets_at)
  return {
    kind,
    ...(scope === undefined ? {} : { scope }),
    ...claudeWindowTiming(kind),
    usedPercent: bucket.utilization,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }
}

/** One entry of the modern `limits` array (subset). */
interface ClaudeLimitEntry {
  kind?: string
  percent?: number
  resets_at?: unknown
  scope?: { model?: { display_name?: string } }
}

/** Map the modern `limits` array; empty when absent or carrying nothing usable. */
function claudeLimitsWindows(value: unknown): UsageWindow[] {
  if (!Array.isArray(value)) return []
  const windows: UsageWindow[] = []
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue
    const entry = raw as ClaudeLimitEntry
    if (typeof entry.percent !== 'number' || !Number.isFinite(entry.percent))
      continue
    const kind: UsageWindow['kind'] =
      entry.kind === 'session'
        ? 'session'
        : entry.kind === 'weekly_all' || entry.kind === 'weekly_scoped'
          ? 'weekly'
          : 'other'
    const scope = entry.scope?.model?.display_name
    const resetsAt = claudeResetsAt(entry.resets_at)
    windows.push({
      kind,
      ...(typeof scope === 'string' && scope.length > 0 ? { scope } : {}),
      ...claudeWindowTiming(kind),
      usedPercent: entry.percent,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    })
  }
  return windows
}

/** A finite number the endpoint reported, or undefined. */
function claudeNumber(value: unknown): number | undefined {
  const parsed =
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed)
    ? parsed
    : undefined
}

/** A JSON object the payload carried, or undefined for any other value. */
function claudeRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Largest scale the endpoint may declare for a minor-unit amount. */
const CLAUDE_MAX_MONEY_EXPONENT = 6

/** One amount the endpoint reported, in the shared window's minor unit. */
interface ClaudeMoneyAmount {
  cents: number
  currency?: string
}

/**
 * One amount as the mapper needs it: not stated, stated and unusable, or usable.
 *
 * The distinction is load-bearing. An absent ceiling is a spend-only reading and
 * belongs on the card; an unusable ceiling must not silently become one, because
 * that presents a drifted payload as a valid shape.
 */
type ClaudeAmount =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'amount'; amount: ClaudeMoneyAmount }

const CLAUDE_ABSENT: ClaudeAmount = { kind: 'absent' }

/** A reported share, clamped into the seam's 0–100 contract. */
function claudeShare(value: unknown): number | undefined {
  const percent = claudeNumber(value)
  if (percent === undefined) return undefined
  return Math.min(100, Math.max(0, percent))
}

/** Normalize one minor-unit value to the shared window's two decimals. */
function claudeCents(minor: number, exponent: number): number | undefined {
  const cents = minor * 10 ** (2 - exponent)
  return Number.isFinite(cents) ? Math.round(cents) : undefined
}

/** Read a structured amount at the scale the endpoint declared. */
function claudeAmount(value: unknown, fallbackExponent = 2): ClaudeAmount {
  if (value === undefined || value === null) return CLAUDE_ABSENT
  const amount = claudeRecord(value)
  if (amount === undefined) return { kind: 'invalid' }
  const minor = claudeNumber(amount.amount_minor)
  if (minor === undefined || minor < 0) return { kind: 'invalid' }
  let exponent = fallbackExponent
  if (amount.exponent !== undefined && amount.exponent !== null) {
    const declared = claudeNumber(amount.exponent)
    if (
      declared === undefined ||
      !Number.isSafeInteger(declared) ||
      declared < 0 ||
      declared > CLAUDE_MAX_MONEY_EXPONENT
    )
      return { kind: 'invalid' }
    exponent = declared
  }
  const cents = claudeCents(minor, exponent)
  if (cents === undefined) return { kind: 'invalid' }
  const currency =
    typeof amount.currency === 'string' && /^[A-Za-z]{3}$/.test(amount.currency)
      ? amount.currency.toUpperCase()
      : undefined
  return {
    kind: 'amount',
    amount: { cents, ...(currency === undefined ? {} : { currency }) },
  }
}

/** Read a flat amount, where both numbers share the block's declared scale. */
function claudeFlatAmount(value: unknown, exponent: number): ClaudeAmount {
  if (value === undefined || value === null) return CLAUDE_ABSENT
  const minor = claudeNumber(value)
  if (minor === undefined || minor < 0) return { kind: 'invalid' }
  const cents = claudeCents(minor, exponent)
  return cents === undefined
    ? { kind: 'invalid' }
    : { kind: 'amount', amount: { cents } }
}

/**
 * Build the one money window a budget describes.
 *
 * The share comes from the percentage the endpoint reported and, when it reports
 * none, from the amounts. The remaining amount is the one the endpoint reported,
 * or the ceiling minus the spend when both are known — never invented, and never
 * negative. A ceiling stated in another currency is dropped instead of being
 * divided by an amount it cannot be compared with.
 */
function claudeMoneyWindow(input: {
  used: ClaudeMoneyAmount
  limit?: ClaudeMoneyAmount
  percent?: number
  remaining?: ClaudeMoneyAmount
}): UsageWindow {
  const mixedCurrency =
    input.limit?.currency !== undefined &&
    input.used.currency !== undefined &&
    input.limit.currency !== input.used.currency
  const limit = mixedCurrency ? undefined : input.limit
  const percent =
    input.percent ??
    (limit !== undefined && limit.cents > 0
      ? Math.min(100, (input.used.cents / limit.cents) * 100)
      : undefined)
  const remaining =
    input.remaining?.cents ??
    (limit === undefined
      ? undefined
      : Math.max(0, limit.cents - input.used.cents))
  const currency = input.used.currency ?? limit?.currency
  return {
    kind: 'other',
    scope: 'Extra usage',
    ...(percent === undefined ? {} : { usedPercent: percent }),
    usedAmount: input.used.cents,
    ...(limit === undefined
      ? {}
      : { limitAmount: limit.cents, limitSource: 'provider' as const }),
    ...(remaining === undefined || remaining < 0
      ? {}
      : { remainingAmount: remaining }),
    ...(currency === undefined ? {} : { currency }),
  }
}

/**
 * The dollar budget an enterprise seat reports, as one money window.
 *
 * The spend block is authoritative when it is present: a disabled budget is
 * disabled, and an amount it states but cannot support drops the window rather
 * than resurrecting the older flat shape or inventing a ceiling. Only a block
 * that omits the spend entirely lets the flat extra-usage block answer for it.
 * That block states both numbers at one declared scale, and a ceiling it
 * explicitly reports as zero stays zero.
 */
function claudeBudgetWindow(
  payload: Record<string, unknown>,
): UsageWindow | undefined {
  const spendValue = payload.spend
  if (spendValue !== undefined && spendValue !== null) {
    const spend = claudeRecord(spendValue)
    // A block that is present but not an object is a drifted payload, not an
    // older shape: the flat block must not answer for it.
    if (spend === undefined) return undefined
    if (spend.enabled === false) return undefined
    const used = claudeAmount(spend.used)
    if (used.kind === 'invalid') return undefined
    if (used.kind === 'amount') {
      const cap = claudeRecord(spend.cap)
      let ceiling = claudeAmount(spend.limit)
      if (ceiling.kind === 'absent') {
        const credits = claudeAmount(cap?.credits)
        const money = claudeAmount(cap?.money)
        ceiling = credits.kind === 'absent' ? money : credits
      }
      if (ceiling.kind === 'invalid') return undefined
      const balance = claudeAmount(spend.balance)
      // A balance is a convenience, not the budget: an unusable one, or one in
      // another currency, is ignored and the remaining amount is derived.
      const usableBalance =
        balance.kind === 'amount' &&
        (balance.amount.currency === undefined ||
          used.amount.currency === undefined ||
          balance.amount.currency === used.amount.currency)
          ? balance
          : undefined
      const percent = claudeShare(spend.percent)
      return claudeMoneyWindow({
        used: used.amount,
        ...(ceiling.kind === 'amount' ? { limit: ceiling.amount } : {}),
        ...(percent === undefined ? {} : { percent }),
        ...(usableBalance === undefined
          ? {}
          : { remaining: usableBalance.amount }),
      })
    }
  }

  const extraValue = payload.extra_usage
  if (extraValue === undefined || extraValue === null) return undefined
  const extra = claudeRecord(extraValue)
  if (extra === undefined || extra.is_enabled !== true) return undefined
  let exponent = 2
  if (extra.decimal_places !== undefined && extra.decimal_places !== null) {
    const declared = claudeNumber(extra.decimal_places)
    if (
      declared === undefined ||
      !Number.isSafeInteger(declared) ||
      declared < 0 ||
      declared > CLAUDE_MAX_MONEY_EXPONENT
    )
      return undefined
    exponent = declared
  }
  const used = claudeFlatAmount(extra.used_credits, exponent)
  if (used.kind !== 'amount') return undefined
  const ceiling = claudeFlatAmount(extra.monthly_limit, exponent)
  if (ceiling.kind === 'invalid') return undefined
  const currency =
    typeof extra.currency === 'string' && /^[A-Za-z]{3}$/.test(extra.currency)
      ? extra.currency.toUpperCase()
      : undefined
  const percent = claudeShare(extra.utilization)
  const withCurrency = (amount: ClaudeMoneyAmount): ClaudeMoneyAmount =>
    currency === undefined ? amount : { ...amount, currency }
  return claudeMoneyWindow({
    used: withCurrency(used.amount),
    ...(ceiling.kind === 'amount'
      ? { limit: withCurrency(ceiling.amount) }
      : {}),
    ...(percent === undefined ? {} : { percent }),
  })
}

function claudePlanWindows(payload: Record<string, unknown>): UsageWindow[] {
  const modern = claudeLimitsWindows(payload.limits)
  if (modern.length > 0) return modern
  const legacy = [
    claudeLegacyWindow(payload.five_hour, 'session'),
    claudeLegacyWindow(payload.seven_day, 'weekly'),
    claudeLegacyWindow(payload.seven_day_oauth_apps, 'weekly', 'OAuth apps'),
    claudeLegacyWindow(payload.seven_day_opus, 'weekly', 'Opus'),
    claudeLegacyWindow(payload.seven_day_sonnet, 'weekly', 'Sonnet'),
  ]
  return legacy.filter((window): window is UsageWindow => window !== undefined)
}

/**
 * Fetch the claude subscription usage from the OAuth usage endpoint (the
 * source of Claude Code's `/usage` screen). Newer responses carry a
 * structured `limits` array; older ones the flat `five_hour`/`seven_day*`
 * buckets — both shapes are read, the array winning when it has entries. The
 * dollar budget an enterprise seat reports becomes one money window after the
 * plan windows, and a payload that reports no plan window says so through
 * `planWindowsAbsent` instead of reading as an empty snapshot.
 * Requests the optional cedar_ember banked-reset block with the existing CLI
 * identity. A 400/403 retries once without that parameter; ordinary windows
 * remain available and resetCreditsError records the optional lookup failure.
 * Missing/ineligible blocks and empty or unusable grants expose no credits.
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @param cliVersion - resolves the Claude Code version to present; defaults to the local floor.
 * @returns the mapped usage snapshot.
 */
export async function fetchClaudeUsage(
  session: ClaudeSession,
  fetchFn: FetchFn = hostFetch,
  signal?: AbortSignal,
  cliVersion: () => Promise<string> = localClaudeCliVersion,
): Promise<ProviderUsage> {
  const userAgent = claudeCliUserAgent(await cliVersion())
  const init: RequestInit = {
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      // Unrecognized clients are aggressively rate-limited on this endpoint,
      // so it presents as the CLI like every other subscription request.
      'user-agent': userAgent,
      accept: 'application/json',
    },
    ...(signal === undefined ? {} : { signal }),
  }
  let response = await fetchFn(`${CLAUDE_USAGE_URL}?cedar_ember=1`, init)
  let resetCreditsError: string | undefined
  if (response.status === 400 || response.status === 403) {
    resetCreditsError = `Claude banked resets lookup failed (HTTP ${response.status}); using plain usage.`
    // Optional program support must not turn a working usage endpoint into an error.
    response = await fetchFn(CLAUDE_USAGE_URL, init)
  }
  if (!response.ok) throw await oauthEndpointError(response, 'claude usage')
  const payload = (await parseProviderJson(response, 'claude usage')) as Record<
    string,
    unknown
  >
  const resetCredits =
    resetCreditsError === undefined
      ? claudeResetCredits(payload.cedar_ember, Date.now())
      : undefined
  const resets = {
    ...(resetCredits === undefined ? {} : { resetCredits }),
    ...(resetCreditsError === undefined ? {} : { resetCreditsError }),
  }
  const planWindows = claudePlanWindows(payload)
  const budget = claudeBudgetWindow(payload)
  // The money window goes last: the footer bar states the reading's first
  // window, so an account that reports both keeps its plan quota in front.
  const windows = budget === undefined ? planWindows : [...planWindows, budget]
  // An enterprise seat reports no plan bucket at all; the card says so instead
  // of presenting a lane as the whole reading. An empty reading keeps its own
  // state ("no usage reported"), so the flag rides a reading that has something.
  const planWindowsAbsent =
    windows.length > 0 &&
    !planWindows.some(
      (window) => window.kind === 'session' || window.kind === 'weekly',
    )
  return {
    supported: true,
    windows,
    ...resets,
    ...(planWindowsAbsent ? { planWindowsAbsent: true } : {}),
  }
}

interface ClaudeModelCapabilities {
  thinking?: {
    types?: {
      enabled?: { supported?: boolean }
      adaptive?: { supported?: boolean }
    }
  }
  effort?: {
    supported?: boolean
    low?: { supported?: boolean }
    medium?: { supported?: boolean }
    high?: { supported?: boolean }
    xhigh?: { supported?: boolean }
    max?: { supported?: boolean }
  }
}

function claudeThinkingType(
  capabilities: ClaudeModelCapabilities | undefined,
): 'enabled' | 'adaptive' | undefined {
  const types = capabilities?.thinking?.types
  if (types?.enabled?.supported === true) return 'enabled'
  if (types?.adaptive?.supported === true) return 'adaptive'
  return undefined
}

/** Effort levels in display order; a model exposes only the ones it advertises as supported. */
const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function claudeReasoning(
  capabilities: ClaudeModelCapabilities | undefined,
): DiscoveredModel['reasoning'] {
  const effort = capabilities?.effort
  if (effort?.supported !== true) return undefined
  const efforts = CLAUDE_EFFORT_LEVELS.filter(
    (level) => effort[level]?.supported === true,
  ).map((level) => ({
    id: ReasoningEffortId(level),
    name: level[0].toUpperCase() + level.slice(1),
  }))
  return efforts.length > 0 ? { efforts } : undefined
}

/** One entry of the `/v1/models` response; only the fields the plugin reads. */
interface ClaudeWireModel {
  id?: string
  display_name?: string
  capabilities?: ClaudeModelCapabilities
  /** Advertised input context size in tokens. */
  max_input_tokens?: number
  /** Advertised per-request output ceiling in tokens. */
  max_tokens?: number
}

/** A token limit the endpoint disclosed, or undefined when absent or malformed. */
function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined
}

/**
 * Fetch the live model catalog from the subscription endpoint. `signal`
 * cancels the request; `cliVersion` resolves the Claude Code version to
 * present (defaults to the local floor).
 */
export async function fetchClaudeModels(
  session: ClaudeSession,
  fetchFn: FetchFn = hostFetch,
  signal?: AbortSignal,
  cliVersion: () => Promise<string> = localClaudeCliVersion,
): Promise<DiscoveredModel[]> {
  const userAgent = claudeCliUserAgent(await cliVersion())
  const response = await fetchFn(CLAUDE_MODELS_URL, {
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'anthropic-version': '2023-06-01',
      'user-agent': userAgent,
      'anthropic-dangerous-direct-browser-access': 'true',
      accept: 'application/json',
    },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw await httpLlmError(response, 'claude models API')
  const payload = (await parseProviderJson(response, 'claude models API')) as {
    data?: ClaudeWireModel[]
  }
  if (!Array.isArray(payload.data)) {
    throw new Error('claude models API returned an invalid catalog')
  }
  const models: DiscoveredModel[] = payload.data
    .filter(
      (m): m is ClaudeWireModel & { id: string } => typeof m.id === 'string',
    )
    .map((m) => {
      const thinkingType = claudeThinkingType(m.capabilities)
      const reasoning = claudeReasoning(m.capabilities)
      // The endpoint advertises each model's limits; carrying them through keeps
      // the route current for models newer than the bundled catalog (#101).
      const contextWindow = positiveTokenCount(m.max_input_tokens)
      const maxOutputTokens = positiveTokenCount(m.max_tokens)
      return {
        id: m.id,
        name: m.display_name ?? m.id,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        ...(thinkingType === undefined ? {} : { thinkingType }),
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    })
  if (models.length === 0) {
    throw new Error('claude models API returned an empty catalog')
  }
  return models
}

/**
 * The output cap for one model: configuration may lower the default, but never
 * exceeds a server-advertised ceiling; the built-in constant is the last resort.
 */
function claudeMaxTokens(
  configured: ModelEntry | undefined,
  disc: DiscoveredModel | undefined,
): number {
  const outputLimit = disc?.maxOutputTokens
  const preferred =
    configured?.maxTokens ?? outputLimit ?? CLAUDE_DEFAULT_MAX_TOKENS
  return outputLimit === undefined
    ? preferred
    : Math.min(preferred, outputLimit)
}

/** Constructor dependencies for {@link ClaudeAdapter}. */
export interface ClaudeAdapterOptions {
  models: readonly ModelEntry[]
  streamIdleTimeoutMs: number
  tokens: AccountTokenManager<ClaudeSession>
  /** Late-bound pool facade (wired after adapter construction); pools list under their first member's provider. */
  pool?: () => PoolAdapter | undefined
  /** Whether to fetch the live catalog when logged in (false when config `models` overrides). */
  discovery: boolean
  fetchFn?: FetchFn
  onWarn?: (message: string) => void
  /** How long this route may hold a turn open waiting for a rate-limit window; defaults to waiting on, six-hour ceiling. */
  rateLimit?: RateLimitWait
  /** Resolve the attachment service per request; absent means image requests fail loudly. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Durable catalog store seeding capability metadata across restarts. */
  catalogStore?: CatalogPersistence
  /** Durable per-account catalog store for non-default accounts. */
  accountCatalogStore?: (account: string) => CatalogPersistence
  /** Per-account catalog bound for request-time reads (defaults to {@link DISCOVERY_TIMEOUT_MS}). */
  discoveryTimeoutMs?: number
  /**
   * Per-model default reasoning effort override (the Settings page's picker).
   * Returns the user-configured default for one model, or undefined to follow
   * the provider's own default.
   */
  defaultEffortOf?: (model: string) => string | undefined
  /**
   * The user's local context-window override for one model (the Settings
   * editor). Returns undefined to follow the advertised window. The result
   * is capped at that window: Anthropic advertises no separate maximum.
   */
  contextWindowOf?: (model: string) => number | undefined
  /** Resolves the Claude Code version to present (npm-backed); absent means the local floor. */
  resolveCliVersion?: () => Promise<string>
  /**
   * The version generation presents right now, without waiting on discovery.
   * Absent means the bundled fallback. A generation request never joins a
   * lookup started by catalog, usage, or Settings work.
   */
  serveCliVersion?: () => string
  /** Cache breakpoint lifetime; absent means the API's five-minute default. */
  promptCacheTtl?: PromptCacheTtl
  /**
   * The Settings page's per-route TTL override, consulted on every request so
   * a saved change applies from the next turn without a restart. Returning
   * undefined follows {@link ClaudeAdapterOptions.promptCacheTtl}.
   */
  promptCacheTtlOverride?: () => PromptCacheTtl | undefined
}

/**
 * Anthropic rejects any image edge over 2000px once a request carries many
 * images, and every later turn resends the history, so one oversized
 * screenshot would fail the session for good (#110). Images are sent within
 * this cap; 3.75MB encoded stays under the 5MB base64 per-image limit.
 */
const CLAUDE_IMAGE_LIMIT = { maxEdge: 2000, maxBytes: 3_750_000 }

/**
 * Inline image data a Claude request may carry, in base64 bytes. Every turn
 * resends the history, so screenshots accumulate until the request passes the
 * API's 32MB body limit and every later turn and compaction fails with HTTP
 * 413 `request_too_large`. Past this budget the host offloads the oldest
 * images to text and retries; the remaining 12MB holds prompts, tools, and text.
 */
export const CLAUDE_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024

/** The Claude 4.5 family accepts image input. */
const CLAUDE_MODALITIES: readonly ('text' | 'image')[] = ['text', 'image']

/**
 * Assemble the Anthropic request body.
 *
 * Extracted from the adapter so the wire shape — cache breakpoints above all —
 * is testable without a network round trip. The message array is marked before
 * it is placed so the breakpoints land on the blocks the body ships: one on the
 * last `system` block (covering `tools` + `system`, which render ahead of it)
 * and up to three across the history, Anthropic's four-slot maximum.
 * @param options - the generate request.
 * @param messages - conversation messages with images already resolved.
 * @param maxTokens - the resolved output cap.
 * @param thinking - the thinking parameter, when the model takes one.
 * @param effort - the reasoning effort, when the model advertises efforts.
 * @param cacheTtl - lifetime of every cache breakpoint; defaults to five minutes.
 * Requests that carry a `purpose` (compaction, session titles) always use five
 * minutes to preserve their existing auxiliary-request behavior — the override
 * changes the TTL for ordinary turns only, never the auxiliary floor. A
 * five-minute mark can still read an entry a one-hour mark wrote.
 * @param toolAliases - alias map for this request; absent builds one from
 * `options.tools`.
 * @returns the JSON body to POST.
 */
export function claudeRequestBody(
  options: Omit<GenerateOptions, 'purpose'> & { purpose?: string },
  messages: readonly TranslatableMessage[],
  maxTokens: number,
  thinking?: Record<string, unknown>,
  effort?: string,
  cacheTtl?: PromptCacheTtl,
  toolAliases?: AnthropicToolAliases,
): Record<string, unknown> {
  // Auxiliary callers own this extension even when a host's GenerateOptions
  // omits or reserves `purpose`; ordinary turns retain the configured TTL.
  const purpose = options.purpose
  const ttl = purpose === undefined ? cacheTtl : undefined
  const aliases =
    toolAliases ??
    toAnthropicToolAliases((options.tools ?? []).map((tool) => tool.name))
  const anthropicMessages = toAnthropicMessages(messages, aliases)
  markMessageCache(anthropicMessages, ttl)
  return {
    model: options.model,
    max_tokens: maxTokens,
    system: toAnthropicSystem(options.system, messages, ttl),
    messages: anthropicMessages,
    ...(options.tools !== undefined && options.tools.length > 0
      ? { tools: toAnthropicTools(options.tools, aliases) }
      : {}),
    ...(thinking === undefined ? {} : { thinking }),
    ...(effort === undefined ? {} : { output_config: { effort } }),
    stream: true,
    ...(options.sessionId !== undefined
      ? { metadata: { user_id: String(options.sessionId) } }
      : {}),
  }
}

/** Claude wire adapter: one instance serves the `claude` provider route. */
export class ClaudeAdapter extends LlmAdapter {
  private readonly catalog: ModelCatalogCache
  /** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
  private readonly accountCatalogs = new Map<string, ModelCatalogCache>()
  /** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
  private catalogOwner: string | undefined
  /** Invalidation fences for non-default accounts: a fence holds eligibility back. */
  private readonly fence = catalogFence()
  /** Bumped on a full invalidation, so a stale refresh cannot touch a newer login. */
  private catalogGeneration = 0
  /** Per-account invalidation counter; combined with {@link catalogGeneration}. */
  private readonly accountGenerations = new Map<string, number>()
  /** Collision names already reported, so each distinct skip warns once. */
  private readonly warnedToolAliasSkips = new Set<string>()

  constructor(private readonly options: ClaudeAdapterOptions) {
    super()
    this.catalog = new ModelCatalogCache(options.catalogStore)
  }

  /** The bound one request may spend on catalog evidence. */
  private requestDiscoveryMs(): number {
    return this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS
  }

  private async fetchCatalog(
    account?: string,
    signal?: AbortSignal,
  ): Promise<DiscoveredModel[]> {
    return fetchClaudeModels(
      await this.options.tokens.session(account),
      this.options.fetchFn,
      signal,
      this.options.resolveCliVersion,
    )
  }

  /** A token that changes when the account's catalog is invalidated. */
  private epochOf(account: string): number {
    return (
      this.catalogGeneration * 1_000_003 +
      (this.accountGenerations.get(account) ?? 0)
    )
  }

  /**
   * Background discovery for request-time reads. It reuses explicit listing's
   * auth retry: a 401 forces one credential refresh, and a second rejection
   * invalidates the snapshot — unless a newer login already fenced this
   * generation.
   */
  private refreshCatalog(
    account: string,
    catalog: ModelCatalogCache,
    epoch: number,
  ): () => Promise<DiscoveredModel[]> {
    const signal = AbortSignal.timeout(this.requestDiscoveryMs())
    return () =>
      discoverOrRetryAuth(
        (force) => this.options.tokens.session(account, force),
        {
          invalidate: () => {
            if (this.epochOf(account) === epoch) catalog.invalidate()
          },
        },
        () => this.fetchCatalog(account, signal),
      )
  }

  /** Picker rows for discovered entries. */
  private listed(
    provider: string,
    models: readonly DiscoveredModel[],
  ): LlmModelInfo[] {
    return models.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: CLAUDE_MODALITIES,
    }))
  }

  /**
   * The account's last usable catalog for one request, without waiting for a
   * refresh. A stale snapshot answers while a bounded refresh runs; a cold
   * cache stays within the request's discovery bound; `undefined` means
   * nothing usable was known, so the caller runs its own bounded discovery.
   */
  async requestOwnModels(
    provider: string,
    account: string,
  ): Promise<readonly LlmModelInfo[] | undefined> {
    if (!(await this.options.tokens.hasSession(account))) return undefined
    if (!this.options.discovery) return this.staticModels(provider)
    const catalog = await this.catalogFor(account)
    await catalog.ready()
    // Nothing usable sends the caller to its own bounded discovery instead of
    // waiting here; with a snapshot, the bounded refresh runs behind it.
    if (catalog.lastKnown() === undefined) return undefined
    const epoch = this.epochOf(account)
    const models = await catalog.request(
      this.refreshCatalog(account, catalog, epoch),
      {
        timeoutMs: this.requestDiscoveryMs(),
        onRefreshed: () => {
          if (this.epochOf(account) === epoch) this.fence.opened(account)
        },
      },
    )
    return models === undefined ? undefined : this.listed(provider, models)
  }

  /** Request-path eligibility: the account's last usable catalog names the model. */
  async confirmsOwnModel(
    provider: string,
    account: string,
    model: string,
  ): Promise<boolean> {
    const models = await this.requestOwnModels(provider, account)
    return models?.some((entry) => entry.id === model) ?? false
  }

  /**
   * Invalidate cached catalogs after a credential change, login, settings
   * change, or reload. By default the last known snapshot keeps serving until
   * the background refresh replaces it; `remove` drops the snapshot and
   * stored entry for sign-out. Both paths keep the epoch and fence guards so
   * a read started before the change cannot publish.
   */
  clearAccountCatalog(account?: string, options?: { remove?: boolean }): void {
    const remove = options?.remove === true
    if (account === undefined) {
      if (remove) {
        for (const cache of this.accountCatalogs.values()) cache.invalidate()
        this.accountCatalogs.clear()
      } else {
        for (const cache of this.accountCatalogs.values()) cache.supersede()
      }
      this.catalogGeneration += 1
      // Unopened secondary caches must not seed from snapshots this reset
      // cleared (the store write may still be in flight).
      this.fence.fenceAll()
    } else {
      const cache = this.accountCatalogs.get(account)
      if (remove) {
        cache?.invalidate()
        this.accountCatalogs.delete(account)
      } else {
        cache?.supersede()
      }
      this.accountGenerations.set(account, this.epochOf(account) + 1)
      this.fence.fence(account)
    }
    if (
      account === undefined ||
      this.catalogOwner === account ||
      this.catalogOwner === undefined
    ) {
      this.catalogOwner = undefined
      if (remove) this.catalog.invalidate()
      else this.catalog.supersede()
    }
  }

  /** The last catalog this account listed, without any network. */
  async lastKnownOwnModels(
    provider: string,
    account: string,
  ): Promise<readonly LlmModelInfo[] | undefined> {
    if (
      !this.options.discovery ||
      !(await this.options.tokens.hasSession(account))
    )
      return undefined
    const catalog = await this.catalogFor(account)
    await catalog.ready()
    const known = catalog.lastKnown()
    return known === undefined ? undefined : this.listed(provider, known)
  }

  /** Built-in rows for an account whose catalog has not been discovered. */
  builtInOwnModels(provider: string): readonly LlmModelInfo[] {
    return this.staticModels(provider)
  }

  /**
   * Force one background catalog read for the account, using the same auth
   * retry and epoch guards as a listing. A rejected credential resolves as no
   * models; a transient failure rejects so the refresher backs off.
   */
  async refreshOwnModels(
    provider: string,
    account: string,
  ): Promise<readonly LlmModelInfo[]> {
    if (!(await this.options.tokens.hasSession(account))) return []
    if (!this.options.discovery) return this.staticModels(provider)
    const catalog = await this.catalogFor(account)
    const epoch = this.epochOf(account)
    try {
      const models = await catalog.force(
        this.refreshCatalog(account, catalog, epoch),
      )
      if (this.epochOf(account) === epoch) this.fence.opened(account)
      return this.listed(provider, models)
    } catch (error: unknown) {
      if (isMissingOrInvalidCredential(error) || isDiscoveryAuthFailure(error))
        return []
      this.options.onWarn?.(
        `claude model discovery failed; keeping the last known catalog (${errorChain(error)})`,
      )
      throw error
    }
  }

  /** Persisted cache for the default account; its own persisted cache for any other. */
  private async catalogFor(account?: string): Promise<ModelCatalogCache> {
    const defaultKey = await this.options.tokens.defaultAccount()
    const key = account ?? defaultKey
    if (key === undefined || key === defaultKey) {
      if (this.catalogOwner !== undefined && this.catalogOwner !== defaultKey) {
        this.catalog.invalidate()
      }
      this.catalogOwner = defaultKey
      return this.catalog
    }
    let cache = this.accountCatalogs.get(key)
    if (cache === undefined) {
      cache = new ModelCatalogCache(
        this.options.accountCatalogStore?.(key),
        undefined,
        { seedFromDisk: this.fence.seeds(key) },
      )
      this.accountCatalogs.set(key, cache)
    }
    return cache
  }

  private async discovered(
    model: string,
    account?: string,
  ): Promise<DiscoveredModel | undefined> {
    if (!this.options.discovery) return undefined
    // A named account is looked up alone: its window and capabilities must not
    // be borrowed from another account's catalog, and its cold read must not
    // wait on an unrelated account.
    const accounts =
      account === undefined
        ? (await this.options.tokens.list()).map((entry) => entry.key)
        : [account]
    return discoverAcrossAccounts(accounts, async (account) => {
      const catalog = await this.catalogFor(account)
      const epoch = this.epochOf(account)
      const models = await catalog.request(
        this.refreshCatalog(account, catalog, epoch),
        {
          timeoutMs: this.requestDiscoveryMs(),
          onRefreshed: () => {
            if (this.epochOf(account) === epoch) this.fence.opened(account)
          },
        },
      )
      return models?.find((entry) => entry.id === model)
    })
  }

  private staticModels(provider: string): LlmModelInfo[] {
    return this.options.models.map((model) => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities: model.inputModalities ?? CLAUDE_MODALITIES,
    }))
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Claude (Subscription)' }
  }

  override providerRetryPolicy(provider: string) {
    return subscriptionRetryPolicy(
      DEFAULT_RETRY,
      this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
      `claude: provider "${provider}" retryPolicy`,
    )
  }

  override async listModels(
    provider: string,
  ): Promise<readonly LlmModelInfo[]> {
    const own = await this.listOwnModels(provider)
    const pool = this.options.pool?.()
    if (pool === undefined) return own
    const extra = await pool.modelsForProvider(provider as ProviderId)
    const seen = new Set(own.map((model) => model.id))
    // Account pools reuse the catalog row; only configured tiers are extra.
    return [...own, ...extra.filter((model) => !seen.has(model.id))]
  }

  /** The provider's own catalog: union of every account, or one account when named. */
  async listOwnModels(
    provider: string,
    account?: string,
    signal?: AbortSignal,
  ): Promise<readonly LlmModelInfo[]> {
    if (account === undefined) {
      const accounts = (await this.options.tokens.list()).map(
        (entry) => entry.key,
      )
      if (accounts.length === 0) return []
      return unionAccountCatalogs(
        accounts,
        (key, accountSignal) =>
          this.listOwnModels(provider, key, accountSignal),
        {
          timeoutMs: DISCOVERY_TIMEOUT_MS,
          ...(signal === undefined ? {} : { signal }),
        },
      )
    }
    if (!(await this.options.tokens.hasSession(account))) {
      return []
    }
    if (!this.options.discovery) return this.staticModels(provider)
    const catalog = await this.catalogFor(account)
    const epoch = this.epochOf(account)
    try {
      const models = await discoverOrRetryAuth(
        (force) => this.options.tokens.session(account, force),
        {
          invalidate: () => {
            if (this.epochOf(account) === epoch) catalog.invalidate()
          },
        },
        () => catalog.get(() => this.fetchCatalog(account, signal)),
      )
      // Only a result owned by the current generation may reopen the fence:
      // a listing that began before an invalidation cannot restore eligibility.
      if (this.epochOf(account) === epoch) this.fence.opened(account)
      return this.listed(provider, models)
    } catch (error: unknown) {
      if (isDiscoveryAborted(error, signal)) throw error
      if (isMissingOrInvalidCredential(error)) return []
      this.options.onWarn?.(
        `claude model discovery failed; using the built-in catalog (${errorChain(error)})`,
      )
      return this.staticModels(provider)
    }
  }

  override async resolveModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    const pool = this.options.pool?.()
    if (
      pool !== undefined &&
      (await pool.owns(provider as ProviderId, model))
    ) {
      return pool.resolveModel(provider, model)
    }
    return this.resolveOwnModel(provider, model)
  }

  /** Capability resolution of the provider's own models (the pool resolves members here). */
  async resolveOwnModel(
    provider: string,
    model: string,
    account?: string,
  ): Promise<LlmResolvedModelInfo> {
    const disc = await this.discovered(model, account)
    const configured = this.options.models.find((entry) => entry.id === model)
    const limits = this.contextLimitsFor(disc, configured)
    const reasoning = mergeReasoning(
      this.options.defaultEffortOf?.(model),
      disc?.reasoning,
    )
    return {
      provider,
      id: model,
      name: disc?.name ?? configured?.name ?? model,
      inputModalities: configured?.inputModalities ?? CLAUDE_MODALITIES,
      context: {
        contextWindow: Math.min(
          this.options.contextWindowOf?.(model) ?? limits.default,
          limits.max,
        ),
      },
      defaultMaxTokens: claudeMaxTokens(configured, disc),
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }

  /** The advertised window is both the default and the ceiling for a local override. */
  private contextLimitsFor(
    disc: DiscoveredModel | undefined,
    configured: { contextWindow?: number } | undefined,
  ): { default: number; max: number } {
    const advertised =
      disc?.contextWindow ?? configured?.contextWindow ?? CLAUDE_CONTEXT_WINDOW
    return { default: advertised, max: advertised }
  }

  /** Account-specific bounds the Settings editor shows next to a model's override input. */
  async contextLimits(
    model: string,
    account?: string,
  ): Promise<{ default: number; max: number }> {
    return this.contextLimitsFor(
      await this.discovered(model, account),
      this.options.models.find((entry) => entry.id === model),
    )
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const pool = this.options.pool?.()
    if (
      pool !== undefined &&
      (await pool.owns(options.provider as ProviderId, options.model))
    ) {
      yield* pool.stream(options)
      return
    }
    yield* this.streamCore(options)
  }

  /** Pool seam: stream through one specific account instead of the default. */
  streamAccount(
    options: GenerateOptions,
    account: string,
  ): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(
    options: GenerateOptions,
    account?: string,
  ): AsyncIterable<StreamChunk> {
    const watchdog = idleWatchdog(
      options.signal,
      this.options.streamIdleTimeoutMs,
    )
    try {
      let session = await this.options.tokens.session(account)
      // One map serves the tool list, the replayed history, and the stream
      // restore; a 401 retry resends the same request and must keep it.
      const aliases = toAnthropicToolAliases(
        (options.tools ?? []).map((tool) => tool.name),
      )
      for (const name of aliases.skipped) {
        if (this.warnedToolAliasSkips.has(name)) continue
        this.warnedToolAliasSkips.add(name)
        this.options.onWarn?.(
          `claude tool alias skipped: ${name} stays unchanged because dsh_${name} is already a registered tool`,
        )
      }
      let response = await this.request(
        options,
        session,
        watchdog.signal,
        account,
        aliases,
      )
      if (response.status === 401) {
        session = await this.options.tokens.session(account, true)
        response = await this.request(
          options,
          session,
          watchdog.signal,
          account,
          aliases,
        )
      }
      if (!response.ok) {
        throw await httpLlmError(response, 'claude API', {
          rateLimitReset: claudeRateLimitReset,
          ...(this.options.onWarn === undefined
            ? {}
            : { onWarn: this.options.onWarn }),
        })
      }
      if (response.body === null) {
        throw new LlmError(
          'claude API returned no response body',
          EMPTY_RESPONSE_CODE,
        )
      }
      yield* streamAnthropic(
        response.body,
        () => {
          watchdog.pulse()
        },
        aliases.reverse,
      )
    } catch (error: unknown) {
      const failure = mapFetchFailure(
        'claude API',
        error,
        watchdog,
        options.signal,
      )
      if (failure.code !== CLAUDE_EXTRA_USAGE_REQUIRED) throw failure
      const key = account ?? (await this.options.tokens.defaultAccount())
      if (key === undefined) throw failure
      const label = (await this.options.tokens.peek(key))?.emailAddress ?? key
      const named = subscriptionError(
        claudeExtraUsageMessage(label),
        failure.code,
        {
          ...(failure.failure.status === undefined
            ? {}
            : { status: failure.failure.status }),
          ...(failure.failure.providerRetryAfterMs === undefined
            ? {}
            : { providerRetryAfterMs: failure.failure.providerRetryAfterMs }),
          ...(failure.failure.requestId === undefined
            ? {}
            : { requestId: failure.failure.requestId }),
        },
      )
      attachFailureAccount(named, key)
      throw named
    } finally {
      watchdog.stop()
    }
  }

  /**
   * `display: 'summarized'` is set explicitly on both shapes: `adaptive`-type
   * models default to `display: 'omitted'`, which returns thinking blocks with
   * an empty `thinking` field — without this override the "Think" panel would
   * always render empty even though real reasoning (and billed thinking_tokens)
   * ran.
   */
  private thinkingParam(
    thinkingType: 'enabled' | 'adaptive' | undefined,
    maxTokens: number,
  ): Record<string, unknown> | undefined {
    if (thinkingType === 'adaptive')
      return { type: 'adaptive', display: 'summarized' }
    if (thinkingType === 'enabled') {
      const budget = Math.min(
        Math.max(1_024, Math.floor(maxTokens * 0.5)),
        maxTokens - 100,
      )
      if (budget < 1_024) return undefined
      return { type: 'enabled', budget_tokens: budget, display: 'summarized' }
    }
    return undefined
  }

  private async request(
    options: GenerateOptions,
    session: ClaudeSession,
    signal: AbortSignal,
    account: string | undefined,
    toolAliases: AnthropicToolAliases,
  ): Promise<Response> {
    const messages = await resolveImages(
      options.messages,
      this.options.resolveAttachments?.(),
      signal,
      CLAUDE_IMAGE_LIMIT,
    )
    if (hostSupportsImageOffload()) {
      const offloadImages = requiredImageOffloadCount(
        messages,
        CLAUDE_REQUEST_IMAGE_BUDGET,
      )
      if (offloadImages > 0) {
        // The supported 0.1.7-rc.2 floor reads `offloadImages`; older option types lack it.
        throw new LlmError(
          `claude request images exceed the ${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; ` +
            `${offloadImages} more oldest image(s) must be offloaded`,
          IMAGE_OFFLOAD_REQUIRED,
          { offloadImages } as ErrorOptions,
        )
      }
    }
    // The selected account's own metadata: another account's catalog must not
    // shape this request, nor delay it while its cold lookup settles.
    const disc = await this.discovered(options.model, account)
    const maxTokens =
      options.maxTokens ??
      claudeMaxTokens(
        this.options.models.find((entry) => entry.id === options.model),
        disc,
      )
    const thinking = this.thinkingParam(disc?.thinkingType, maxTokens)
    const effort =
      options.reasoningEffort !== undefined && disc?.reasoning !== undefined
        ? String(options.reasoningEffort)
        : undefined
    // Read the Settings override per request: a saved change must apply from
    // the next turn, and a cached value here would go stale.
    const cacheTtl =
      this.options.promptCacheTtlOverride?.() ?? this.options.promptCacheTtl
    const body = claudeRequestBody(
      options,
      messages,
      maxTokens,
      thinking,
      effort,
      cacheTtl,
      toolAliases,
    )
    const cliVersion =
      this.options.serveCliVersion?.() ?? CLAUDE_CLI_FALLBACK_VERSION
    return hostFetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': CLAUDE_BETA_FLAGS,
        'user-agent': claudeCliUserAgent(cliVersion),
        'x-app': 'cli',
        'anthropic-dangerous-direct-browser-access': 'true',
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    })
  }
}
