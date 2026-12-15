/**
 * dsh-subscriptions: register OAuth-subscription LLM providers
 * (ChatGPT/Codex, Claude, Grok, GitHub Copilot, Google Antigravity) on `ctx.llm`, and expose the `/subscriptions-auth`
 * RPC channel the web Settings page uses to run the logins. The token store
 * lives at `~/.dsh/plugins/subscriptions/auth.json`; the channel registers only when
 * a host `connection` service exists, so headless compositions load fine.
 * @module dsh-subscriptions
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type {
  AdapterRegistrationHandle,
  GenerateOptions,
  LlmModelInfo,
} from '@deepseek-ai/dsh-llm'
// Type-only: activates the optional live agent registry used for subagent speed.
// Type-only: activates the `ctx.tools` Context merge for the inject block.
// Type-only: activates the `ctx.web` Context merge for optional registration.
import type {
  AttachmentStore,
  ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import { OAuthFlowManager, type OAuthAttempt } from './auth/oauth-flow.js'
import { DeviceFlowManager, type DeviceAttempt } from './auth/device-flow.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readClaudeCodeCredentials } from './auth/claude-code-creds.js'
import { ResetRedemption } from './providers/reset-redemption.js'
import { BadRequest } from './auth/rpc.js'
import {
  DEFAULT_OLLAMA_API_KEY_REF,
  DEFAULT_OLLAMA_BASE_URL,
} from './providers/ollama.js'
import {} from './providers/ollama-web.js'
import { OllamaSettingsStore } from './providers/ollama-settings.js'
import type { OllamaModelSetting } from './providers/ollama-settings.js'
import type {
  AuthController,
  ImageBytesResult,
  LoginMethod,
  ProviderStatus,
  SpeedTier,
  VideoBytesResult,
} from './auth/rpc.js'
import { loadModelDefaults } from './model-defaults.js'
import {
  accountKeyOf,
  deleteAccountSession,
  listAccounts,
  saveAccountSession,
  PROVIDER_IDS,
} from './auth/store.js'
import type {
  ClaudeSession,
  CodexSession,
  CopilotSession,
  AntigravitySession,
  GrokSession,
  ProviderId,
  StoredSession,
} from './auth/store.js'
import {
  DISCOVERY_TIMEOUT_MS,
  pickerCatalogSignature,
  validateModels,
  withTimeout,
} from './providers/common.js'
import { CatalogRefresher } from './providers/catalog-refresher.js'
import type { ModelEntry, ProviderUsage } from './providers/common.js'
import { AccountTokenManager } from './providers/accounts.js'
import type { AccountAwareAdapter } from './providers/accounts.js'
import {
  DEFAULT_RATE_LIMIT_MAX_WAIT_MS,
  resolveRateLimitWait,
} from './providers/rate-limit.js'
import type { RateLimitConfig } from './providers/rate-limit.js'
import { DEFAULT_PROMPT_CACHE_TTL } from './translate/anthropic.js'
import type { PromptCacheTtl } from './translate/anthropic.js'
import { ClaudeCliVersionCache } from './providers/claude-cli-version.js'
import type { CliVersion } from './providers/npm-cli-version.js'
import { CodexClientVersionCache } from './providers/codex-client-version.js'
import { CodexWebSearchProvider } from './providers/codex-search.js'
import { PoolAdapter } from './providers/pool.js'
import type { FamilyAssembly } from './providers/pool.js'
import {
  AccountGroupsAdapter,
  accountAllowsPool,
  parseAccountModelId,
} from './providers/account-preferences.js'
export type {
  AccountPreferences,
  ProviderPreferences,
} from './provider-settings.js'
import {
  PROVIDER_BUILDERS,
  type ProviderBuildDeps,
} from './providers/registration.js'
import { ImageAccountPool } from './providers/image-pool.js'
import { assembleRpc } from './rpc/registration.js'
import {
  createCredentialResolver,
  registerKeyRoute,
} from './providers/key-route.js'
import { CursorAdapter, CURSOR_ROUTE } from './providers/cursor/adapter.js'
import { DEFAULT_CURSOR_API_KEY_REF } from './providers/cursor/route.js'
import {
  enabledFor,
  manualWindowFor,
  publishedContextEnabled,
} from './providers/cursor/policy.js'
import { createCursorGateway } from './providers/cursor/sdk.js'
import { PublishedContext } from './providers/cursor/published-context.js'
import {
  loadPublishedContext,
  savePublishedContext,
} from './providers/cursor/published-context-store.js'
import type { CursorImageRef } from './providers/cursor/transcript.js'
import type { Image } from './providers/cursor/prompt.js'
import { CursorSettingsStore } from './providers/cursor-settings.js'
import type { UsageFetchers } from './rpc/registration.js'
import { registerWithAlias } from './tools/registration.js'
import { buildAccountPools, poolKey } from './providers/pool-family.js'
import type { PoolDefinition, PoolMemberRef } from './providers/pool-family.js'
import { PoolHealthRegistry } from './providers/pool-health.js'
import { PoolUsageTracker } from './providers/pool-usage.js'
import {
  CodexAdapter,
  codexFlow,
  codexProfileClaims,
  exchangeCodexCode,
} from './providers/codex.js'
import {
  ClaudeAdapter,
  claudeFlow,
  exchangeClaudeCode,
  fetchClaudeProfile,
  fetchClaudeUsage,
} from './providers/claude.js'
import { grokFlow, exchangeGrokCode, fetchGrokUsage } from './providers/grok.js'
import { completeCopilotLogin, copilotDeviceFlow } from './providers/copilot.js'
import {
  antigravityFlow,
  exchangeAntigravityCode,
  fetchAntigravityUsage,
  resolveAntigravityOAuthConfig,
} from './providers/antigravity.js'
import type { AntigravityRuntimeConfig } from './providers/antigravity.js'
import { createXSearchTool } from './tools/x-search.js'
import { createImageGenerateTool } from './tools/image-generate.js'
import {
  createVideoGenerateTool,
  videosDirectory,
} from './tools/video-generate.js'
import {
  ensureConnectAttemptTimeout,
  hostFetch,
  restoreConnectAttemptTimeout,
} from './http.js'
import { ProviderSettingsStore } from './provider-settings.js'
import { ModelSpeeds } from './model-speeds.js'

export type {
  ModelEntry,
  ProviderUsage,
  UsageWindow,
} from './providers/common.js'
export type { RateLimitConfig, RateLimitWait } from './providers/rate-limit.js'
export type { ProviderStatus } from './auth/rpc.js'
export type {
  AntigravitySession,
  ClaudeSession,
  CodexSession,
  CopilotSession,
  GrokSession,
  ProviderId,
} from './auth/store.js'

export const name = 'dsh-subscriptions'
export const inject = ['llm']

/** Default maximum provider idle time while one stream read is outstanding. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000

/** Bound on one pool quota poll — member selection must not hang on a usage endpoint. */
export const POOL_USAGE_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS
export { withTimeout } from './providers/common.js'

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
  /** Codex /models client_version override; does not change account entitlements. */
  codexClientVersion?: string
  /** Provider routes to register; defaults to every supported provider. */
  providers?: ProviderId[]
  /** Maximum provider idle time while one stream read is outstanding (default five minutes). */
  streamIdleTimeoutMs?: number
  /**
   * How long Anthropic keeps the Claude conversation cache after its last use:
   * `'5m'` (default, the API's own default) or `'1h'`. One hour writes cache
   * entries at 2× the input price instead of 1.25×; benefits depend on reuse
   * and do not establish subscription quota savings. Claude only; requests
   * classified as compaction or session titles stay on five minutes.
   */
  claudePromptCacheTtl?: PromptCacheTtl
  /** Whether and how long a route waits out a closed rate-limit window. */
  rateLimit?: RateLimitConfig
  /** Advisory model catalogs overriding the built-in defaults, per provider. */
  models?: {
    codex?: ModelEntry[]
    claude?: ModelEntry[]
    grok?: ModelEntry[]
    copilot?: ModelEntry[]
    antigravity?: ModelEntry[]
  }
  /** Antigravity-specific OAuth and endpoint configuration. */
  antigravity?: AntigravityRuntimeConfig & {
    /** Google OAuth client id. May instead be supplied as ANTIGRAVITY_CLIENT_ID. */
    clientId?: string
    /** Google OAuth client secret, when required by the client registration. */
    clientSecret?: string
  }
  /**
   * Ollama Cloud key-based route (no OAuth session). These values are the
   * defaults for the Settings card's store (`ollama-settings.json`), which
   * carries the user's overrides; the route itself ships no model catalog,
   * so an unconfigured route advertises nothing.
   */
  ollama?: {
    /** Credential reference naming the Cloud API key (default OLLAMA_API_KEY). */
    apiKeyRef?: string
    /** Native base URL (default https://ollama.com/api); chat maps it to /v1. */
    baseURL?: string
    /**
     * Whole-catalog override; a non-empty list replaces the store's models
     * and keeps its old meaning for existing profiles.
     */
    models?: ModelEntry[]
    /**
     * Default for the card's web search/fetch switch (default false).
     * Registration alone can divert the host's web seam when several
     * providers look available, so it stays off until a profile pins
     * `searchProvider`/`fetchProvider` to `ollama-cloud` or the user turns
     * the switch on.
     */
    web?: boolean
  }
  /** Same-subscription account pools (and optional extra tier models). */
  pool?: {
    /** Enable account pooling (default true; needs ≥2 accounts of one provider). */
    enabled?: boolean
    /** Member selection: plain priority failover, or quota-aware urgency scheduling. */
    strategy?: 'priority' | 'quota_aware' | 'quota_normalized'
    /** A challenger must out-score the sticky member by this factor to take over (default 2). */
    switchMargin?: number
    /** Auto-pool every catalog model across a provider's logged-in accounts (default true). */
    autoAccounts?: boolean
    /** @deprecated Use {@link autoAccounts}. */
    autoFamilies?: boolean
    /** Explicit account lists for one catalog model (same provider); replaces the auto pool. */
    families?: Record<string, PoolMemberRef[]>
    /** Extra picker entries with heterogeneous fallbacks, listed under the first member's provider. */
    tiers?: Record<string, PoolMemberRef[]>
  }
  /**
   * Cursor key-based route (no OAuth session): models and subscription quota
   * through the account's own API key.
   */
  cursor?: {
    /** Credential reference naming the Cursor API key (default CURSOR_API_KEY). */
    apiKeyRef?: string
    /** Working directory for Cursor agents; default is the session's directory. */
    cwd?: string
    /** Manual advertised window per model; it outranks the published capacity. */
    contextWindows?: Record<string, unknown>
    /** Per-model baseline: enablement. */
    models?: Record<string, { enabled?: boolean }>
    /** Whether the models.dev projection may fetch (default true). */
    publishedContext?: boolean
  }
}

const providerIdSchema = z.union([
  'codex',
  'claude',
  'grok',
  'copilot',
  'antigravity',
])
const modelEntrySchema: z<ModelEntry> = z.object({
  id: z.string().required(),
  name: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  inputModalities: z.array(z.union(['text', 'image'])),
  wire: z.union(['chat-completions', 'responses']),
})

const poolMemberSchema: z<PoolMemberRef> = z.object({
  provider: providerIdSchema.required(),
  account: z.string(),
  model: z.string().required(),
})

export const Config: z<Config> = z.object({
  providers: z
    .array(providerIdSchema)
    .default(['codex', 'claude', 'grok', 'copilot', 'antigravity']),
  codexClientVersion: z.string(),
  streamIdleTimeoutMs: z
    .number()
    .min(1)
    .default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  claudePromptCacheTtl: z.union(['5m', '1h']).default(DEFAULT_PROMPT_CACHE_TTL),
  rateLimit: z.object({
    wait: z.boolean().default(true),
    maxWaitMs: z.number().min(1).default(DEFAULT_RATE_LIMIT_MAX_WAIT_MS),
  }),
  models: z.object({
    codex: z.array(modelEntrySchema),
    claude: z.array(modelEntrySchema),
    grok: z.array(modelEntrySchema),
    copilot: z.array(modelEntrySchema),
    antigravity: z.array(modelEntrySchema),
  }),
  antigravity: z.object({
    clientId: z.string(),
    clientSecret: z.string().role('secret'),
    baseURL: z.string(),
    userAgent: z.string(),
    onboard: z.boolean().default(true),
  }),
  cursor: z.object({
    apiKeyRef: z.string().default(DEFAULT_CURSOR_API_KEY_REF),
    cwd: z.string(),
    // Individual entries are validated by the policy, not the schema: one bad
    // entry is ignored instead of rejecting the whole configuration.
    // Raw values are accepted here and validated one entry at a time by the
    // policy, so one bad type does not reject the whole configuration.
    contextWindows: z.dict(z.any()),
    models: z.dict(z.object({ enabled: z.boolean() })),
    publishedContext: z.boolean(),
  }),
  ollama: z.object({
    apiKeyRef: z.string().default(DEFAULT_OLLAMA_API_KEY_REF),
    baseURL: z.string().default(DEFAULT_OLLAMA_BASE_URL),
    models: z.array(modelEntrySchema),
    web: z.boolean().default(false),
  }),
  pool: z.object({
    enabled: z.boolean().default(true),
    strategy: z
      .union(['priority', 'quota_aware', 'quota_normalized'])
      .default('quota_aware'),
    switchMargin: z.number().min(1).default(2),
    autoAccounts: z.boolean().default(true),
    autoFamilies: z.boolean(),
    families: z.dict(z.array(poolMemberSchema)),
    tiers: z.dict(z.array(poolMemberSchema)),
  }),
})

/** Built-in catalogs used when the config does not override a provider's models. */
const DEFAULT_MODELS: Record<ProviderId, ModelEntry[]> = {
  // Static fallback only: the authenticated /codex/models discovery wins
  // whenever it succeeds. List refreshed 2026-10-01 from the live catalog
  // (gpt-5.1-era entries replaced by the gpt-6-astra / gpt-5.6 family).
  codex: [
    { id: 'gpt-6-astra', name: 'GPT-6-Astra', contextWindow: 272_000 },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', contextWindow: 272_000 },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', contextWindow: 272_000 },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', contextWindow: 272_000 },
    { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 272_000 },
  ],
  claude: [
    {
      id: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      maxTokens: 128_000,
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-opus-5',
      name: 'Claude Opus 5',
      maxTokens: 128_000,
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-sonnet-5',
      name: 'Claude Sonnet 5',
      maxTokens: 128_000,
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-fable-5',
      name: 'Claude Fable 5',
      maxTokens: 128_000,
      contextWindow: 1_000_000,
    },
    {
      id: 'claude-haiku-4-5-20251001',
      name: 'Claude Haiku 4.5',
      maxTokens: 64_000,
    },
  ],
  grok: [
    { id: 'grok-4', name: 'Grok 4' },
    { id: 'grok-4-fast-reasoning', name: 'Grok 4 Fast Reasoning' },
    { id: 'grok-code-fast-1', name: 'Grok Code Fast 1' },
  ],
  // Static fallback only: the live /models catalog (with per-model vision
  // flags and context windows) wins whenever discovery succeeds. Refreshed
  // 2026-10-01: Copilot now carries the GPT-6 family, which — like the
  // gpt-5.5/5.6 families — only speaks /responses.
  copilot: [
    {
      id: 'gpt-6-sol',
      name: 'GPT-6 Sol',
      inputModalities: ['text', 'image'],
      wire: 'responses',
    },
    {
      id: 'gpt-6-luna',
      name: 'GPT-6 Luna',
      inputModalities: ['text', 'image'],
      wire: 'responses',
    },
    {
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      inputModalities: ['text', 'image'],
      wire: 'responses',
    },
    {
      id: 'claude-haiku-4.5',
      name: 'Claude Haiku 4.5',
      inputModalities: ['text', 'image'],
    },
  ],
  // Static fallback only; the authenticated fetchAvailableModels response wins.
  antigravity: [
    {
      id: 'gemini-3-flash',
      name: 'Gemini 3 Flash',
      inputModalities: ['text', 'image'],
    },
    {
      id: 'gemini-3.1-pro-high',
      name: 'Gemini 3.1 Pro High',
      inputModalities: ['text', 'image'],
    },
    {
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      inputModalities: ['text', 'image'],
    },
    {
      id: 'claude-opus-4-6-thinking',
      name: 'Claude Opus 4.6 Thinking',
      inputModalities: ['text', 'image'],
    },
  ],
}

/** Validate and detach the model catalog for every provider. */
function resolveCatalog(
  models: Config['models'],
): Record<ProviderId, ModelEntry[]> {
  const resolve = (provider: ProviderId): ModelEntry[] => {
    // Schemastery injects `[]` for omitted array fields, so an empty list
    // cannot be told apart from an absent one: both mean the built-ins.
    const configured = models?.[provider]
    const entries =
      configured !== undefined && configured.length > 0
        ? configured
        : DEFAULT_MODELS[provider]
    return validateModels(entries, `${name}: models.${provider}`)
  }
  return {
    codex: resolve('codex'),
    claude: resolve('claude'),
    grok: resolve('grok'),
    copilot: resolve('copilot'),
    antigravity: resolve('antigravity'),
  }
}

/** The display account of a stored session, for the status endpoint. */
function accountOf(
  provider: ProviderId,
  session: StoredSession | undefined,
): string | undefined {
  if (session === undefined) return undefined
  switch (provider) {
    case 'codex': {
      const codex = session as CodexSession
      // Sessions stored before identity claims were persisted still carry the
      // id token: decode the email on the fly instead of forcing a re-login.
      return (
        codex.emailAddress ??
        codexProfileClaims(codex.idToken).emailAddress ??
        codex.accountId
      )
    }
    case 'claude':
      return (session as ClaudeSession).emailAddress
    case 'grok':
      return (session as GrokSession).account
    case 'copilot':
      return (session as CopilotSession).account
    case 'antigravity':
      return (session as AntigravitySession).account
  }
}

/**
 * Fill the identity a Claude session lacks from the account profile. A value
 * the session already carries wins: the profile is best effort, and a stored
 * label is what the account's key and its Settings row were built from.
 * @param session - the session as read.
 * @param profile - what the profile endpoint reported for its token.
 * @returns the session with every field it was missing.
 */
function withProfileIdentity(
  session: ClaudeSession,
  profile: Pick<ClaudeSession, 'emailAddress' | 'subscriptionType'>,
): ClaudeSession {
  return {
    ...session,
    ...(session.emailAddress === undefined && profile.emailAddress !== undefined
      ? { emailAddress: profile.emailAddress }
      : {}),
    ...(session.subscriptionType === undefined &&
    profile.subscriptionType !== undefined
      ? { subscriptionType: profile.subscriptionType }
      : {}),
  }
}

/** The plan name a stored session carries, when the provider told us. */
function planOf(
  provider: ProviderId,
  session: StoredSession,
): string | undefined {
  switch (provider) {
    case 'codex':
      return (session as CodexSession).planType
    case 'claude':
      return (session as ClaudeSession).subscriptionType
    case 'grok':
      return undefined
    case 'copilot':
      return undefined
  }
}

/**
 * Auth operations behind the `/subscriptions-auth` RPC channel: start/complete
 * OAuth attempts in the background, feed pasted codes, cancel, log out, and
 * answer usage lookups.
 *
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export class SubscriptionsAuthController implements AuthController {
  /** Last login failure per provider, surfaced as `detail` until the next success. */
  private lastError = new Map<ProviderId, string>()
  /**
   * Logins per provider whose attempt has left its flow manager (the code
   * arrived, or the device poll settled) but whose token exchange + persist
   * is still running. In that window the flow manager says busy=false while
   * no session exists yet (loggedIn=false); the Settings page polls only
   * while busy, so without counting it the card would stop at "not logged
   * in" one tick before the session lands and never refresh on its own. A
   * count rather than a set: a superseded attempt finishing late must not
   * clear the window of the attempt that replaced it.
   */
  private finalizing = new Map<ProviderId, number>()

  private beginFinalizing(provider: ProviderId): void {
    this.finalizing.set(provider, (this.finalizing.get(provider) ?? 0) + 1)
  }

  private endFinalizing(provider: ProviderId): void {
    const left = (this.finalizing.get(provider) ?? 1) - 1
    if (left <= 0) this.finalizing.delete(provider)
    else this.finalizing.set(provider, left)
  }

  /** In-flight OAuth completions, one per provider at most. */
  private completions = new Map<ProviderId, Promise<void>>()

  /**
   * Per-provider claim counter. Everything that takes ownership of a
   * provider's session — starting a login, importing Claude Code credentials,
   * cancelling, logging out — bumps it, and a session write carrying an older
   * number has been superseded and is dropped.
   *
   * The counter is what makes a late OAuth completion safe: an attempt leaves
   * `OAuthFlowManager`'s pending map the moment its callback delivers the
   * code, while the token exchange that follows can still run for seconds. For
   * that whole window `pending(provider)?.cancel()` is a no-op, so ownership
   * cannot be read off the flow manager.
   */
  private claims = new Map<ProviderId, number>()

  constructor(
    private readonly flows: OAuthFlowManager,
    /** Device-flow attempts (copilot); polled in the background like the loopback flows. */
    private readonly deviceFlows: DeviceFlowManager,
    /** Announces an auth-state change so catalog readers re-query (fires `llm/adapters-updated`). */
    private readonly onAuthChanged: (
      provider: ProviderId,
      account?: string,
      removed?: boolean,
    ) => void,
    /** Lazy attachment-store lookup for the `image` endpoint. */
    private readonly resolveAttachments: () => AttachmentStore | undefined,
    /** Usage lookups for providers that expose a usage endpoint. */
    private readonly usageFetchers: UsageFetchers = {},
    /**
     * Reads the Claude Code session from its own store. Constructor-injected so
     * tests can drive both login paths without a real credential store; the
     * plugin itself always uses the default.
     */
    private readonly readClaudeCreds: () =>
      ClaudeSession | undefined = readClaudeCodeCredentials,
    /**
     * Reads the account profile for one Claude token. Constructor-injected for
     * the same reason as the credential reader: the import path must be
     * testable without reaching the provider. The default is the provider's own
     * best-effort lookup, which answers `{}` instead of throwing.
     */
    private readonly readClaudeProfile: (
      accessToken: string,
    ) => Promise<
      Pick<ClaudeSession, 'emailAddress' | 'subscriptionType'>
    > = fetchClaudeProfile,
    /**
     * The pool's usage cache, when the pool is enabled. Routing `usage`
     * through it (instead of the raw fetcher) means the Settings page shares
     * the same negative cache as `quota_aware` selection — reopening the
     * page can no longer re-hit an endpoint that is still cooling down from
     * a 429.
     */
    private readonly poolUsage: PoolUsageTracker | undefined = undefined,
    /** Antigravity OAuth/runtime configuration. */
    private readonly antigravityConfig: Config['antigravity'] = {},
    /** The CLI version each route presents, shown beside the provider in Settings. */
    private readonly clientVersions: Partial<
      Record<ProviderId, () => Promise<CliVersion | undefined>>
    > = {},
    private readonly resetRedemption?: ResetRedemption,
    /**
     * Runs on a manual (forced) usage refresh of one account. The plugin
     * clears that account's pool cooldowns here: the Settings "Refresh"
     * button is the user's "retry now" — a stale cooldown left by a transient
     * failure must not outlive an explicit re-check.
     */
    private readonly onUsageForced?: (
      provider: ProviderId,
      account: string,
    ) => void,
  ) {}

  prepareReset(account: string, signal: AbortSignal) {
    if (!this.resetRedemption)
      throw new BadRequest('Reset redemption unavailable')
    return this.resetRedemption.prepare(
      account,
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    )
  }

  async consumeReset(
    account: string,
    ticket: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.resetRedemption)
      throw new BadRequest('Reset redemption unavailable')
    await this.resetRedemption.redeem(
      account,
      ticket,
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    )
  }

  usage(
    provider: ProviderId,
    account: string,
    signal: AbortSignal,
    force = false,
  ): Promise<ProviderUsage> {
    if (force) this.onUsageForced?.(provider, account)
    const fetcher = this.usageFetchers[provider]
    if (fetcher === undefined) return Promise.resolve({ supported: false })
    if (this.poolUsage === undefined) return fetcher(account, signal)
    return this.poolUsage.snapshotFor(provider, account, force)
  }

  async readImage(
    ref: ImageAttachmentRef,
    signal: AbortSignal,
  ): Promise<ImageBytesResult> {
    const attachments = this.resolveAttachments()
    if (attachments === undefined) {
      throw new Error(
        'no attachment service is mounted; generated-image bytes are unavailable',
      )
    }
    const stored = await attachments.readImage(ref, signal)
    return {
      mediaType: stored.ref.mediaType,
      dataBase64: Buffer.from(stored.data).toString('base64'),
    }
  }

  async readVideo(
    name: string,
    signal: AbortSignal,
  ): Promise<VideoBytesResult> {
    // The RPC layer validated `name` down to a bare file name, so this join
    // cannot escape the videos directory.
    const data = await readFile(join(videosDirectory(), name), { signal })
    return { mediaType: 'video/mp4', dataBase64: data.toString('base64') }
  }

  async status(provider: ProviderId): Promise<ProviderStatus> {
    const entries = await listAccounts(provider)
    // The plan name is shown by the usage section, so `detail` only carries errors.
    const detail = this.lastError.get(provider)
    const clientVersion = await this.clientVersions[provider]?.()
    return {
      busy:
        this.flows.isBusy(provider) ||
        this.deviceFlows.isBusy(provider) ||
        this.finalizing.has(provider),
      accounts: entries.map(({ key, session }, index) => {
        const account = accountOf(provider, session)
        const plan = planOf(provider, session)
        return {
          key,
          isDefault: index === 0,
          expiresAt: session.expiresAt,
          ...(account === undefined ? {} : { account }),
          ...(plan === undefined ? {} : { plan }),
        }
      }),
      ...(detail === undefined ? {} : { detail }),
      ...(clientVersion === undefined ? {} : { clientVersion }),
    }
  }

  async login(
    provider: ProviderId,
    method?: LoginMethod,
  ): Promise<{ authorizeUrl: string; userCode?: string }> {
    if (provider === 'claude' && method !== 'oauth') {
      const imported = this.readClaudeCreds()
      if (imported !== undefined) {
        // An OAuth attempt may be in flight from an earlier click — the user
        // logged in through the CLI meanwhile. Claiming supersedes it whether
        // it is still waiting for its code or already exchanging one; the
        // cancel on top of that frees the listener, so `busy` clears and the
        // still-open browser tab cannot finish the flow.
        const claim = this.claim('claude')
        this.flows.pending('claude')?.cancel()
        // The profile names the account the imported token belongs to, which is
        // what lets an import of an account stored under another key update it
        // instead of adding a second entry. Its failure cannot cost the import:
        // the account is then keyed by its token hash, as before. The lookup is
        // the one await between claiming and writing, so the claim is checked
        // again below: a logout or a second login that landed meanwhile owns the
        // session, not this click.
        const profile = await this.readClaudeProfile(
          imported.accessToken,
        ).catch(() => ({}))
        if (this.claims.get('claude') !== claim) return { authorizeUrl: '' }
        // Keychain imports are bound: only they sync refreshes back to
        // Claude Code's credential store.
        const session: ClaudeSession = {
          ...withProfileIdentity(imported, profile),
          keychainBound: true,
        }
        const stored = await this.persist('claude', session)
        this.lastError.delete('claude')
        // Announce the key the write landed on: an import can merge into an
        // account stored under another key, and that account's cached catalog,
        // pool health, and usage are what must be dropped.
        this.onAuthChanged('claude', stored)
        return { authorizeUrl: '' }
      }
      if (method === 'keychain') {
        throw new Error(
          'no Claude Code credentials found; run `claude` and log in first, or choose the browser flow',
        )
      }
      // No Claude Code CLI / credential store — fall back to interactive OAuth.
      const attempt = await this.flows.start('claude', claudeFlow)
      this.completions.set(
        'claude',
        this.complete('claude', attempt, this.claim('claude')),
      )
      return { authorizeUrl: attempt.authorizeUrl }
    }
    if (provider === 'claude') {
      // Explicit browser flow: skip the credential import entirely.
      const attempt = await this.flows.start('claude', claudeFlow)
      this.completions.set(
        'claude',
        this.complete('claude', attempt, this.claim('claude')),
      )
      return { authorizeUrl: attempt.authorizeUrl }
    }
    if (provider === 'copilot') {
      // Device flow: no redirect URI — the UI shows the user code while the
      // background task polls GitHub for the token.
      const attempt = await this.deviceFlows.start(
        provider,
        copilotDeviceFlow(),
      )
      this.beginFinalizing(provider)
      void this.completeDevice(provider, attempt)
      return {
        authorizeUrl: attempt.verificationUrl,
        userCode: attempt.userCode,
      }
    }
    const spec =
      provider === 'grok'
        ? await grokFlow()
        : provider === 'antigravity'
          ? antigravityFlow(
              resolveAntigravityOAuthConfig(this.antigravityConfig),
            )
          : codexFlow
    const attempt = await this.flows.start(provider, spec)
    // Claimed only once the attempt exists: a rejected `start()` (one attempt
    // per provider) must not supersede the attempt already running.
    this.beginFinalizing(provider)
    this.completions.set(
      provider,
      this.complete(provider, attempt, this.claim(provider)),
    )
    return { authorizeUrl: attempt.authorizeUrl }
  }

  /**
   * Take ownership of a provider's session, superseding every older claim.
   * @param provider - the provider route.
   * @returns the claim number a later write checks itself against.
   */
  private claim(provider: ProviderId): number {
    const next = (this.claims.get(provider) ?? 0) + 1
    this.claims.set(provider, next)
    return next
  }

  /**
   * Drive one attempt to a stored session; records failures for the status
   * endpoint. The exchange runs unsupervised — the attempt is gone from the
   * flow manager as soon as its code arrives — so the result is stored only
   * while `claim` still owns the provider's session.
   */
  private async complete(
    provider: ProviderId,
    attempt: OAuthAttempt,
    claim: number,
  ): Promise<void> {
    try {
      const code = await attempt.waitCode()
      const session = await this.exchange(provider, code, attempt)
      // Whoever claimed the session while the exchange ran owns it now, and
      // this result is stale. The check and the store call sit in one
      // synchronous stretch, and the store queues a write the moment it is
      // called, so a claim arriving after the check is ordered after this
      // write too.
      if (this.claims.get(provider) !== claim) return
      const stored = await this.persist(provider, session)
      this.lastError.delete(provider)
      this.onAuthChanged(provider, stored)
    } catch (error) {
      // A failure is as stale as a success would have been: whoever claimed
      // the session while the exchange ran owns what the card shows, so a
      // superseded attempt must not put an error on a provider that has since
      // been imported, logged in again, or logged out.
      if (this.claims.get(provider) !== claim) return
      // A user-cancelled attempt is not a failure worth surfacing. Every
      // in-tree canceller claims first, so the guard above already covers
      // this; the check stands on its own so the invariant does not depend on
      // callers ordering the two.
      if (!(error instanceof Error && error.message === 'login cancelled')) {
        this.lastError.set(provider, errorChain(error))
      }
    } finally {
      this.endFinalizing(provider)
    }
  }

  /** Drive one device-flow attempt to a stored session (the copilot path of {@link complete}). */
  private async completeDevice(
    provider: ProviderId,
    attempt: DeviceAttempt,
  ): Promise<void> {
    try {
      const githubToken = await attempt.waitToken()
      const session = await completeCopilotLogin(githubToken)
      const stored = await this.persist(provider, session)
      this.lastError.delete(provider)
      this.onAuthChanged(provider, stored)
    } catch (error) {
      // A user-cancelled attempt is not a failure worth surfacing.
      if (!(error instanceof Error && error.message === 'login cancelled')) {
        this.lastError.set(provider, errorChain(error))
      }
    } finally {
      this.endFinalizing(provider)
    }
  }

  /** Token exchange for one OAuth code; `protected` so tests can stand in for the provider endpoint. */
  protected exchange(
    provider: ProviderId,
    code: string,
    attempt: OAuthAttempt,
  ): Promise<StoredSession> {
    switch (provider) {
      case 'codex':
        return exchangeCodexCode(
          code,
          attempt.pkce.verifier,
          attempt.redirectUri,
        )
      case 'claude':
        return exchangeClaudeCode(
          code,
          attempt.pkce.verifier,
          attempt.redirectUri,
          attempt.state,
        )
      case 'grok':
        return exchangeGrokCode(
          code,
          attempt.pkce.verifier,
          attempt.redirectUri,
          attempt.pkce.challenge,
        )
      case 'copilot':
        // Device flow: exchange happens in completeDevice, never here.
        return Promise.reject(
          new Error(
            'copilot uses the device flow; no authorization code to exchange',
          ),
        )
      case 'antigravity':
        return exchangeAntigravityCode(
          code,
          attempt.pkce.verifier,
          attempt.redirectUri,
          resolveAntigravityOAuthConfig(this.antigravityConfig),
          this.antigravityConfig,
        )
    }
  }

  /**
   * Store one session under its account's stable identity: re-logging the same
   * account updates in place, a different account appends.
   * @param provider - the provider route.
   * @param session - the session to store.
   * @returns the key it was stored under, which the store may redirect to an
   *   existing account that already claims the same identity.
   */
  private persist(
    provider: ProviderId,
    session: StoredSession,
  ): Promise<string> {
    return saveAccountSession(
      provider,
      accountKeyOf(provider, session),
      session as never,
    )
  }

  /**
   * Settle once no OAuth completion is running for a provider.
   *
   * @internal Exported for tests only: a login's token exchange outlives the
   * `login()` call that started it, and a test asserting on what it stored
   * would otherwise have to guess at a timeout.
   */
  async settled(provider: ProviderId): Promise<void> {
    await this.completions.get(provider)
  }

  manual(provider: ProviderId, input: string): Promise<void> {
    const attempt = this.flows.pending(provider)
    if (attempt === undefined) {
      return Promise.reject(
        new Error(`no ${provider} login attempt is in progress`),
      )
    }
    attempt.manual(input)
    return Promise.resolve()
  }

  cancel(provider: ProviderId): Promise<void> {
    // Claiming covers the attempt whose code already arrived: it is no longer
    // pending, but its token exchange may still be on its way to a store write.
    this.claim(provider)
    this.flows.pending(provider)?.cancel()
    this.deviceFlows.pending(provider)?.cancel()
    return Promise.resolve()
  }

  async logout(provider: ProviderId, account: string): Promise<void> {
    this.claim(provider)
    this.flows.pending(provider)?.cancel()
    this.deviceFlows.pending(provider)?.cancel()
    await deleteAccountSession(provider, account)
    this.lastError.delete(provider)
    this.onAuthChanged(provider, account, true)
  }
}

export { presentedVersion } from './rpc/registration.js'
export type { UsageFetchers } from './rpc/registration.js'

/**
 * Resolve the working directory for one Cursor session: the configured
 * override, then the session's own directory when the host exposes it, then
 * the process directory. Both host services are optional on minimal
 * compositions.
 */
function cursorWorkingDirectory(
  ctx: Context,
  sessionId: string | undefined,
  override: string | undefined,
): string {
  const configured = override?.trim()
  if (configured) return configured
  try {
    const services = ctx as unknown as { get(name: string): unknown }
    const sessions = services.get('sessions') as
      { get?(id: string): unknown } | undefined
    const session =
      sessionId === undefined ? undefined : sessions?.get?.(sessionId)
    if (session !== undefined) {
      const directories = services.get('workingDirectory') as
        { get?(session: unknown): unknown } | undefined
      const directory = directories?.get?.(session)
      if (typeof directory === 'string' && directory) return directory
    }
  } catch {
    /* the working directory service is optional */
  }
  return process.cwd()
}

/**
 * Read one image attachment for Cursor. An unreadable image returns nothing and
 * the transcript carries a text note in its place, so one bad attachment never
 * fails the whole message.
 */
function cursorImageReader(
  ctx: Context,
): (ref: CursorImageRef, signal?: AbortSignal) => Promise<Image | undefined> {
  return async (ref, signal) => {
    const attachments = ctx.get('attachments') as AttachmentStore | undefined
    if (!attachments) return undefined
    try {
      const stored = await attachments.readImage(ref, signal)
      return {
        data: Buffer.from(stored.data).toString('base64'),
        mimeType: stored.ref.mediaType,
      }
    } catch {
      return undefined
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  // Outbound requests (catalog discovery, the npm version lookup, token
  // refresh) must survive links where one TCP handshake exceeds Node's 250ms
  // Happy Eyeballs attempt budget; see MIN_CONNECT_ATTEMPT_TIMEOUT_MS.
  const previousAttemptTimeout = ensureConnectAttemptTimeout()
  ctx.effect(
    () => () => {
      restoreConnectAttemptTimeout(previousAttemptTimeout)
    },
    'dsh-subscriptions: connect attempt timeout',
  )
  const preferences = new ProviderSettingsStore()
  const ollamaSettings = new OllamaSettingsStore(undefined, (message) => {
    ctx.logger.warn(`${name}: ${message}`)
  })
  const codexVersion = new CodexClientVersionCache()
  const claudeVersion = new ClaudeCliVersionCache()
  const providers = [...new Set(config.providers ?? [...PROVIDER_IDS])]
  const streamIdleTimeoutMs =
    config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) {
    throw new Error(
      `${name}: streamIdleTimeoutMs must be a positive finite number`,
    )
  }
  // The schema rejects anything else in the settings UI, but `apply` is also
  // called with a plain object (tests, `--patch` overlays), so check here too.
  const claudePromptCacheTtl =
    config.claudePromptCacheTtl ?? DEFAULT_PROMPT_CACHE_TTL
  if (claudePromptCacheTtl !== '5m' && claudePromptCacheTtl !== '1h') {
    throw new Error(`${name}: claudePromptCacheTtl must be '5m' or '1h'`)
  }
  const rateLimit = resolveRateLimitWait(config.rateLimit, `${name}: rateLimit`)
  const catalog = resolveCatalog(config.models)
  // A non-empty configured catalog is an explicit override: it wins over live
  // discovery entirely (schemastery injects [] for omitted arrays, so only a
  // non-empty list counts as configured).
  const overridden = new Set<ProviderId>(
    PROVIDER_IDS.filter(
      (provider) => (config.models?.[provider]?.length ?? 0) > 0,
    ),
  )
  const flows = new OAuthFlowManager()
  const deviceFlows = new DeviceFlowManager()
  const onWarn = (message: string): void => {
    ctx.logger.warn(`dsh-subscriptions: ${message}`)
  }
  // Optional: resolves ImageBlock references to bytes for vision-capable
  // models. Resolved per request — the attachments service may start after
  // this plugin's apply, so a one-time capture would stay undefined forever.
  const resolveAttachments = (): AttachmentStore | undefined =>
    ctx.get('attachments') as AttachmentStore | undefined

  // Ollama Cloud effective settings. The Settings card stores overrides; the
  // plugin config supplies the defaults, and `config.ollama.models` keeps its
  // old meaning as a whole-catalog override (non-empty wins over the store)
  // so an existing profile keeps pinning the list. Every reader below is a
  // function: a save on the card must reach chat, usage, discovery, and web
  // without a restart.
  const ollamaBaseURL = (): string =>
    ollamaSettings.baseURL() ??
    config.ollama?.baseURL ??
    DEFAULT_OLLAMA_BASE_URL
  const ollamaApiKeyRef = (): string =>
    ollamaSettings.apiKeyRef() ??
    config.ollama?.apiKeyRef ??
    DEFAULT_OLLAMA_API_KEY_REF
  const ollamaWebEnabled = (): boolean =>
    ollamaSettings.web() ?? config.ollama?.web ?? false
  const ollamaModelsOverridden = (): boolean =>
    (config.ollama?.models?.length ?? 0) > 0
  const ollamaCatalog = (): readonly OllamaModelSetting[] => {
    const override = config.ollama?.models
    if (override !== undefined && override.length > 0) {
      return override.map((entry) => ({
        id: entry.id,
        ...(entry.name === undefined ? {} : { name: entry.name }),
        ...(entry.contextWindow === undefined
          ? {}
          : { contextWindow: entry.contextWindow }),
        ...(entry.maxTokens === undefined
          ? {}
          : { maxTokens: entry.maxTokens }),
        ...(entry.inputModalities?.includes('image') === true
          ? { vision: true }
          : {}),
      }))
    }
    // No stored override and no config override means no catalog at all: the
    // route ships no built-in rows, so the picker entry stays hidden.
    return ollamaSettings.models() ?? []
  }

  // Registration handles are kept so an auth-state change can re-announce the
  // route (`replace` fires `llm/adapters-updated`), which makes the web model
  // picker re-query `listModels` and show/hide the provider.
  const handles = new Map<string, AdapterRegistrationHandle>()
  // The account-group adapter per provider, whose route set follows the
  // accounts; a sequence number keeps the latest computation the one announced.
  const routeAdapters = new Map<ProviderId, AccountGroupsAdapter>()
  const routeSeq = new Map<ProviderId, number>()
  const refreshRoutes = (only?: ProviderId, initial = false): void => {
    for (const [provider, adapter] of routeAdapters) {
      if (only !== undefined && provider !== only) continue
      const seq = (routeSeq.get(provider) ?? 0) + 1
      routeSeq.set(provider, seq)
      void adapter
        .refreshRoutes()
        .then((routes) => {
          if (routeSeq.get(provider) !== seq) return
          const handle = handles.get(provider)
          if (handle === undefined) return
          // The initial registration already announced the bare route; an
          // unchanged single route needs no second announcement at startup.
          // Two accounts sharing only the bare route still need their titles
          // refreshed, so skip only when the adapter has at most one account.
          if (
            initial &&
            routes.length === 1 &&
            routes[0] === provider &&
            adapter.accountCount() <= 1
          )
            return
          handle.replace(routes)
        })
        .catch(() => undefined)
    }
  }
  // The constructed adapters, for the pool route to fail over between.
  const adapters = new Map<ProviderId, AccountAwareAdapter>()
  // Per-provider account token managers; also the pool's account lists.
  const accountTokens = new Map<
    ProviderId,
    AccountTokenManager<StoredSession>
  >()
  // Pool state, assigned when the pool route registers below; read here so an
  // auth change immediately recovers the account's cooling members and
  // refreshes its quota snapshot.
  let poolHealth: PoolHealthRegistry | undefined
  let poolUsage: PoolUsageTracker | undefined
  let poolAdapter: PoolAdapter | undefined
  const imagePool = new ImageAccountPool({
    enabled:
      config.pool?.enabled !== false &&
      (config.pool?.autoAccounts ?? config.pool?.autoFamilies ?? true),
    onWarn,
  })
  const catalogRefresher = new CatalogRefresher()
  const authChanged = (
    provider: ProviderId,
    account?: string,
    removed = false,
  ): void => {
    if (provider === 'codex' || provider === 'grok')
      imagePool.clear(provider, account)
    // Login, logout, and credential death all pass through here; a copilot
    // auth transition also drops the adapter's captured reasoning replay
    // state (isolation is already account-scoped — this is memory hygiene).
    if (provider === 'copilot') clearCopilotReplay?.()
    adapters
      .get(provider)
      ?.clearAccountCatalog(account, removed ? { remove: true } : undefined)
    if (removed) catalogRefresher.drop(provider, account)
    else void catalogRefresher.refresh(provider, account)
    poolHealth?.clear(provider, account)
    poolUsage?.invalidate(provider, account)
    poolAdapter?.invalidate()
    // Account groups follow the accounts and preferences: recompute every
    // provider's route set and re-announce it so the picker re-queries.
    refreshRoutes()
  }
  // Per-model default effort overrides: start the load so the adapters'
  // synchronous `defaultEffortOf` callbacks see the persisted state as soon
  // as the model picker resolves; a load failure leaves the overrides empty.
  void loadModelDefaults()
  // Token managers double as the tools' credential source, so they are
  // captured beside the registrations for the inject block below.
  let codexTokens: AccountTokenManager<CodexSession> | undefined
  let claudeTokens: AccountTokenManager<ClaudeSession> | undefined
  let grokTokens: AccountTokenManager<GrokSession> | undefined
  // Usage lookups resolve the session through the refresh-aware path, so an
  // expired access token renews instead of failing the lookup.
  const usageFetchers: UsageFetchers = {}
  // Composer choices persist by model, independently of subagent defaults.
  // Legacy callers without a model retain their session-only override.
  const modelSpeeds = new ModelSpeeds()
  const speedBySession = new Map<string, SpeedTier>()
  const speedBySessionModel = new Map<string, Map<string, SpeedTier>>()
  const selectedSpeed = (sessionId: string, model?: string): SpeedTier => {
    if (model !== undefined) model = parseAccountModelId(model)?.model ?? model
    const explicit =
      (model === undefined
        ? undefined
        : speedBySessionModel.get(sessionId)?.get(model)) ??
      speedBySession.get(sessionId)
    if (explicit !== undefined) return explicit
    // The request has no subagent flag. The live registry exposes durable
    // origin metadata for spawned, nested, and restored subagents alike.
    const agent = ctx
      .get('agents')
      ?.get(sessionId as NonNullable<GenerateOptions['sessionId']>)
    if (model !== undefined && agent?.session.header.origin === 'subagent') {
      return preferences.subagentSpeed(model)
    }
    return model === undefined
      ? 'standard'
      : (modelSpeeds.get(model) ?? 'standard')
  }
  let codexAdapter: CodexAdapter | undefined
  let claudeAdapter: ClaudeAdapter | undefined
  // Dropped on every copilot auth transition so replay state (captured
  // reasoning) never survives an account switch in memory.
  let clearCopilotReplay: (() => void) | undefined
  const memberAdapters = new Map<ProviderId, AccountAwareAdapter>()
  const register = (
    provider: ProviderId,
    adapter: AccountAwareAdapter,
  ): AdapterRegistrationHandle => {
    const route = new AccountGroupsAdapter({
      provider,
      adapter,
      settings: preferences,
      pool: () => poolAdapter,
      accounts: async () =>
        ((await accountTokens.get(provider)?.list()) ?? []).map(
          ({ key, session }) => ({
            key,
            label: accountOf(provider, session) ?? key,
          }),
        ),
      defaultAccount: async () => accountTokens.get(provider)?.defaultAccount(),
    })
    routeAdapters.set(provider, route)
    memberAdapters.set(provider, route.poolMember())
    return ctx.llm.registerAdapter([provider], route)
  }
  const buildDeps: ProviderBuildDeps = {
    config,
    preferences,
    codexVersion,
    claudeVersion,
    streamIdleTimeoutMs,
    rateLimit,
    claudePromptCacheTtl,
    catalog,
    overridden,
    onWarn,
    resolveAttachments,
    pool: () => poolAdapter,
    selectedSpeed,
  }
  for (const provider of providers) {
    const built = PROVIDER_BUILDERS[provider](buildDeps)
    if (built.tokens !== undefined) accountTokens.set(provider, built.tokens)
    if (built.usage !== undefined) usageFetchers[provider] = built.usage
    if (built.clearReplayState !== undefined)
      clearCopilotReplay = built.clearReplayState
    adapters.set(provider, built.adapter)
    const builtTokens = accountTokens.get(provider)
    const builtAdapter = adapters.get(provider)!
    if (builtTokens !== undefined) {
      catalogRefresher.addSource(provider, {
        targets: async () => {
          const accounts = (await builtTokens.list()).map((entry) => entry.key)
          return accounts.map((account) => ({
            provider,
            account,
            hasCatalog: async () =>
              (await builtAdapter.lastKnownOwnModels?.(provider, account)) !==
              undefined,
            refresh: async () => {
              await builtAdapter.refreshOwnModels?.(provider, account)
            },
            pickerSignature: async () =>
              pickerCatalogSignature(
                await builtAdapter.lastKnownOwnModels?.(provider, account),
              ),
            onCatalogChanged: () => {
              refreshRoutes(provider)
            },
          }))
        },
      })
    }
    handles.set(provider, register(provider, built.adapter))
    if (provider === 'codex') {
      codexAdapter = built.adapter as CodexAdapter
      codexTokens = built.tokens as AccountTokenManager<CodexSession>
    }
    if (provider === 'claude') {
      claudeAdapter = built.adapter as ClaudeAdapter
      claudeTokens = built.tokens as AccountTokenManager<ClaudeSession>
    }
    if (provider === 'grok')
      grokTokens = built.tokens as AccountTokenManager<GrokSession>
  }
  // Same-subscription account pools: a catalog model with ≥2 accounts of
  // that provider is served through the pool (same id, same picker group).
  // Configured tiers are extra picker rows. Built whenever enabled; a
  // provider with fewer than two accounts simply has nothing to pool.
  const poolConfig = config.pool
  const autoAccounts =
    poolConfig?.autoAccounts ?? poolConfig?.autoFamilies ?? true
  if (poolConfig?.enabled !== false && adapters.size >= 1) {
    // Every poll gets a hard timeout: a cold usage cache AWAITS the first
    // fetch during member selection, and a hanging usage endpoint must
    // degrade the strategy (zero urgency), not stall the user's request.
    // Copilot has no usage endpoint, so its accounts resolve no fetcher and
    // score zero urgency — the natural last resort.
    const fetcherFor = (
      provider: ProviderId,
      account: string,
    ): (() => Promise<ProviderUsage>) | undefined => {
      switch (provider) {
        case 'codex': {
          // Settings shares this cache; keep optional reset credits and errors.
          const fetcher = usageFetchers.codex
          return fetcher === undefined
            ? undefined
            : () => fetcher(account, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS))
        }
        case 'claude': {
          const tokens = claudeTokens
          // Quota selection runs before a turn's request; it must not join a
          // CLI version discovery. The version only shapes the read's
          // User-Agent, so the available one serves it; the quota data and its
          // timeout are unchanged, and explicit Settings reads still await.
          return tokens === undefined
            ? undefined
            : async () =>
                fetchClaudeUsage(
                  await tokens.session(account),
                  hostFetch,
                  AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
                  () => Promise.resolve(claudeVersion.serve().version),
                )
        }
        case 'grok': {
          const tokens = grokTokens
          return tokens === undefined
            ? undefined
            : async () =>
                fetchGrokUsage(
                  await tokens.session(account),
                  hostFetch,
                  AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
                )
        }
        case 'antigravity': {
          const tokens = accountTokens.get('antigravity')
          return tokens === undefined
            ? undefined
            : async () =>
                fetchAntigravityUsage(
                  (await tokens.session(account)) as AntigravitySession,
                  config.antigravity,
                  hostFetch,
                  AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS),
                )
        }
        case 'copilot':
          return undefined
      }
    }
    poolHealth = new PoolHealthRegistry()
    poolUsage = new PoolUsageTracker(fetcherFor)
    const families = async (
      assembly?: FamilyAssembly,
    ): Promise<Map<string, PoolDefinition>> => {
      const pools = new Map<string, PoolDefinition>()
      if (autoAccounts) {
        // Discover each account's catalog separately: a model only pools the
        // accounts that actually list it (Plus is not asked to serve Pro-only
        // models). A hang or discovery failure sits that account out.
        const sources: Parameters<typeof buildAccountPools>[0] = {}
        await Promise.all(
          [...adapters].map(async ([provider, adapter]) => {
            if (assembly !== undefined && provider !== assembly.provider) return
            try {
              const accounts = (
                (await accountTokens.get(provider)?.list()) ?? []
              ).map((entry) => entry.key)
              if (accounts.length === 0) return
              // Two or more accounts have one picker group each and never move
              // a request to another account, so automatic pooling stops here.
              // Configured families and tiers are added after this block.
              if (accounts.length >= 2) return
              const settings = preferences.get(provider).accounts
              const policyFor = (account: string) =>
                settings && Object.hasOwn(settings, account)
                  ? settings[account]
                  : undefined
              const knownAccounts = await Promise.all(
                accounts.map(async (account) => ({
                  account,
                  known: await adapter.requestOwnModels?.(provider, account),
                })),
              )
              const model = assembly?.model
              // Skipping cold candidates must not erase the pool and let the
              // direct fallback send without the pool's quota gate.
              const hasKnownMember =
                model !== undefined &&
                knownAccounts.some(
                  ({ account, known }) =>
                    accountAllowsPool(policyFor(account), model) &&
                    known?.some((entry) => entry.id === model) === true,
                )
              const catalogs = (
                await Promise.all(
                  knownAccounts.map(async ({ account, known }) => {
                    if (known === undefined && hasKnownMember) {
                      // A cold account can only change this request's routing
                      // while existing health and quota evidence still let it
                      // serve. When they already exclude it, its catalog is
                      // discovered behind the request instead of holding it.
                      const matters =
                        adapter.requestOwnModels === undefined ||
                        assembly?.model === undefined ||
                        assembly.coldAccountMatters === undefined ||
                        (await assembly.coldAccountMatters(provider, account))
                      if (!matters) {
                        void withTimeout(
                          (signal) =>
                            adapter.listOwnModels(provider, account, signal),
                          POOL_USAGE_TIMEOUT_MS,
                        ).catch(() => undefined)
                        return undefined
                      }
                    }
                    const models =
                      known ??
                      (await withTimeout(
                        (signal) =>
                          adapter.listOwnModels(provider, account, signal),
                        POOL_USAGE_TIMEOUT_MS,
                      ))
                    const policy = policyFor(account)
                    return models === undefined
                      ? undefined
                      : {
                          account,
                          models: models.filter((model) =>
                            accountAllowsPool(policy, model.id),
                          ),
                        }
                  }),
                )
              ).filter((entry) => entry !== undefined)
              if (catalogs.length > 0) sources[provider] = { catalogs }
            } catch {
              // Discovery failures are already reported by the owning adapter.
            }
          }),
        )
        for (const [key, definition] of buildAccountPools(sources))
          pools.set(key, definition)
      }
      for (const [id, members] of Object.entries(poolConfig?.families ?? {})) {
        if (members.length === 0) continue
        const owner = members[0].provider
        const kept = members.filter((member) => member.provider === owner)
        if (kept.length < members.length) {
          onWarn(
            `pool "${id}": cross-provider members are ignored; only ${owner} accounts are pooled`,
          )
        }
        pools.set(poolKey(owner, id), { members: kept })
      }
      return pools
    }
    poolAdapter = new PoolAdapter({
      adapters: Object.fromEntries(memberAdapters),
      health: poolHealth,
      usage: poolUsage,
      strategy: poolConfig?.strategy ?? 'quota_aware',
      switchMargin: poolConfig?.switchMargin ?? 2,
      defaultAccount: (provider) =>
        accountTokens.get(provider)?.defaultAccount() ??
        Promise.resolve(undefined),
      resolveAccount: (provider, account) =>
        accountTokens.get(provider)?.resolveAccount(account) ??
        Promise.resolve(account),
      families,
      tiers: poolConfig?.tiers ?? {},
      onWarn,
    })
  }

  // Keep the full catalog for the editor and routing; filter only picker enumeration.
  const fullCatalogs = new Map<
    ProviderId,
    (provider: string) => Promise<readonly LlmModelInfo[]>
  >()
  for (const [provider, adapter] of adapters) {
    const list = adapter.listModels.bind(adapter)
    fullCatalogs.set(provider, list)
    adapter.listModels = async (route) =>
      (await list(route)).filter((model) =>
        preferences.visible(provider, model.id),
      )
  }

  // Cursor is a key-based route: it authenticates with a DSH credential and
  // stays outside the OAuth account machinery, like the Ollama Cloud route.
  const cursorSettings = new CursorSettingsStore(undefined, (message) => {
    ctx.logger.warn(`${name}: ${message}`)
  })
  const cursorApiKeyRef = (): string =>
    config.cursor?.apiKeyRef ?? DEFAULT_CURSOR_API_KEY_REF
  // Per field: the stored setting, then the configured baseline, then the route
  // default. The requested tier is not configurable: it is always the largest
  // the catalog offers, minus any tier Cursor accepted after a rejection.
  const cursorPolicy = () => config.cursor
  const cursorManualWindow = (modelId: string): number | undefined =>
    manualWindowFor(cursorSettings.get(), cursorPolicy(), modelId)
  const cursorEnabled = (modelId: string): boolean =>
    enabledFor(cursorSettings.get(), cursorPolicy(), modelId)
  const cursorPublishedEnabled = (): boolean =>
    publishedContextEnabled(cursorSettings.get(), cursorPolicy())
  const cursorTierWarning = (error: unknown): void => {
    ctx.logger.warn(
      `${name}: cannot save the accepted Cursor tier: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
  // Published capacities are a cache read on the request path: a slow or failed
  // refresh must never delay a turn, so the fetch runs out of band.
  const cursorPublished = new PublishedContext({
    enabled: () => cursorPublishedEnabled(),
    fetch: hostFetch,
    onWarn: (message) => ctx.logger.warn(`${name}: ${message}`),
    persist: (snapshot) => {
      void savePublishedContext(snapshot).catch((error: unknown) => {
        ctx.logger.warn(
          `${name}: cannot save published capacities: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
    },
  })
  void loadPublishedContext().then(
    (snapshot) => {
      cursorPublished.load(snapshot)
    },
    () => undefined,
  )
  let cursorAdapter: CursorAdapter | undefined
  let cursorRouteHandle: AdapterRegistrationHandle | undefined
  const notifyCursorPicker = (): void => {
    cursorRouteHandle?.replace([CURSOR_ROUTE])
  }
  catalogRefresher.addSource(CURSOR_ROUTE, {
    targets: () =>
      cursorAdapter === undefined
        ? []
        : [
            {
              provider: CURSOR_ROUTE,
              hasCatalog: () => cursorAdapter!.hasKnownCatalog(),
              // The adapter's own onCatalogApplied signature decides whether
              // the picker is re-announced; no second announcement here.
              refresh: () => cursorAdapter!.refreshCatalog(),
            },
          ],
  })
  ctx.inject(['credentials'], (credentialsCtx) => {
    const resolveCredential = createCredentialResolver(credentialsCtx)
    const adapter = new CursorAdapter({
      gateway: createCursorGateway(),
      apiKey: async () => (await resolveCredential(cursorApiKeyRef()))?.value,
      cwd: (sessionId) =>
        cursorWorkingDirectory(ctx, sessionId, config.cursor?.cwd),
      publishedWindow: (modelId) => cursorPublished.windowFor(modelId),
      manualWindow: cursorManualWindow,
      enabled: cursorEnabled,
      acceptedTier: (modelId) => cursorSettings.acceptedTier(modelId),
      rememberAcceptedTier: (modelId, value) => {
        void cursorSettings
          .rememberAcceptedTier(modelId, value)
          .catch(cursorTierWarning)
      },
      forgetAcceptedTier: (modelId, expected) => {
        const write =
          expected === undefined
            ? cursorSettings.forgetAcceptedTier(modelId)
            : cursorSettings.forgetAcceptedTierIf(modelId, expected)
        void write.catch(cursorTierWarning)
      },
      onCatalog: (ids) => cursorPublished.note(ids),
      // Fired after the new metadata is installed, so a synchronous re-list in
      // the host sees the same entry the notification is about.
      onCatalogApplied: () => notifyCursorPicker(),
      keyRef: cursorApiKeyRef(),
      readImage: cursorImageReader(ctx),
      onWarn: (message) => ctx.logger.warn(`${name}: ${message}`),
    })
    cursorAdapter = adapter
    cursorRouteHandle = registerKeyRoute(credentialsCtx, CURSOR_ROUTE, adapter)
    // A stored catalog reaches the public projection even before the first
    // picker read; its refresh joins the shared background schedule.
    void adapter.publishStoredCatalog()
    void catalogRefresher.reconcile()
  })
  ctx.effect(
    () => () => {
      cursorAdapter?.dispose()
    },
    'dsh-subscriptions: cursor sessions',
  )

  const refreshProviderCatalog = (provider: ProviderId): void => {
    adapters.get(provider)?.clearAccountCatalog()
    void catalogRefresher.refresh(provider)
  }
  // Announce the account groups the stored accounts form on first load.
  refreshRoutes(undefined, true)
  assembleRpc({
    ctx,
    config,
    providers,
    preferences,
    adapters,
    handles,
    refreshRoutes,
    accountTokens,
    fullCatalogs,
    codexAdapter,
    claudeAdapter,
    codexTokens,
    codexVersion,
    claudeVersion,
    poolAdapter,
    poolHealth,
    poolUsage,
    flows,
    deviceFlows,
    authChanged,
    catalogRefresher,
    refreshProviderCatalog,
    accountOf,
    SubscriptionsAuthController,
    resolveAttachments,
    usageFetchers,
    selectedSpeed,
    streamIdleTimeoutMs,
    onWarn,
    speedBySession,
    speedBySessionModel,
    modelSpeeds,
    ollamaSettings,
    ollamaBaseURL,
    ollamaApiKeyRef,
    ollamaWebEnabled,
    ollamaModelsOverridden,
    ollamaCatalog,
    cursorSettings,
    cursorApiKeyRef,
    cursorCatalog: async (refresh?: boolean) => {
      if (refresh === true) {
        return (await cursorAdapter?.refreshCatalog()) ?? []
      }
      return (await cursorAdapter?.catalogSnapshot()) ?? []
    },
    cursorConfig: () => config.cursor ?? {},
    cursorPublishedWindow: (modelId: string) =>
      cursorPublished.windowFor(modelId),
    cursorKnownContext: () => {
      const fetchedAt = cursorPublished.fetchedAt()
      return {
        enabled: cursorPublishedEnabled(),
        ...(fetchedAt === undefined ? {} : { fetchedAt }),
      }
    },
    cursorRefreshContext: async () => {
      const models = (await cursorAdapter?.catalogSnapshot()) ?? []
      return cursorPublished.refresh(models.map((model) => model.id))
    },
    cursorNotifyPicker: notifyCursorPicker,
    // A key save invalidates the catalog the old credential produced, so the
    // card's validation read cannot join a fetch started before the save.
    cursorForgetCatalog: () => cursorAdapter?.forgetCatalog(),
    cursorValidateKey: async (apiKey) => {
      // No adapter means no Cursor route on this host: the validation cannot
      // prove the key, so it fails rather than reporting a success nobody made.
      if (cursorAdapter === undefined)
        throw new Error('the Cursor route is not mounted')
      await cursorAdapter.validateKey(apiKey)
    },
    // Opening the card must not reach the SDK; only its Refresh asks for a
    // live discovery, and the picker keeps the cache current meanwhile.
    // The count is the enabled models, which is what the picker lists.
    cursorModelCount: async (refresh?: boolean) => {
      if (cursorAdapter === undefined) return undefined
      const models =
        refresh === true
          ? await cursorAdapter.refreshCatalog()
          : await cursorAdapter.catalogSnapshot()
      return models.filter((model) => cursorEnabled(model.id)).length
    },
  })
  ctx.effect(
    () => () => {
      catalogRefresher.dispose()
    },
    'dsh-subscriptions: catalog refresher',
  )
  void catalogRefresher.start()

  // Proactively keep keychain-bound Claude accounts synced with Claude Code's
  // own store (Keychain/file) every 5 minutes, so a session left idle between
  // requests does not go stale from a token rotation that happened outside
  // this plugin (the `claude` CLI refreshing on its own, or another
  // consumer). OAuth-only accounts refresh on demand and are not touched.
  if (claudeTokens !== undefined) {
    const tokens = claudeTokens
    const syncTimer = setInterval(() => {
      void tokens.list().then(
        (accounts) => {
          for (const { key, session } of accounts) {
            if (session.keychainBound !== true) continue
            tokens.session(key).catch(() => {
              // Best-effort: TokenManager already surfaces failures via onRemoved.
            })
          }
        },
        () => undefined,
      )
    }, 5 * 60_000)
    ctx.effect(
      () => () => {
        clearInterval(syncTimer)
      },
      'dsh-subscriptions: claude background sync timer',
    )
  }

  // `web` is optional on headless/minimal compositions. Register Codex behind
  // DSH's native web_search tool when the capability seam is mounted.
  //
  // `web_search` is the host's tool, not one this plugin registers, so the
  // Codex switch gates this provider's `available()` rather than the tool
  // itself: turned off, the seam auto-selects another registered provider, or
  // reports WEB_PROVIDER_UNAVAILABLE the way dsh-tool-web expects. Denying the
  // tool per agent would instead take web_search away from every other
  // provider in the composition.
  if (codexTokens !== undefined) {
    const tokens = codexTokens
    ctx.inject(['web'], (webCtx) => {
      webCtx.web.registerSearchProvider(
        new CodexWebSearchProvider({
          tokens,
          enabled: () => preferences.toolEnabled('codex', 'web_search'),
          fetchFn: hostFetch,
        }),
      )
    })
  }

  // `tools` is optional (headless/minimal compositions may not mount it), so
  // registration waits for the service instead of injecting it at load.
  // x_search and video_generate follow the grok provider; image_generate
  // prefers the codex provider and falls back to grok.
  ctx.inject(['tools'], (toolsCtx) => {
    const registeredNames = new Map<string, string>()
    if (grokTokens !== undefined) {
      for (const definition of [
        createXSearchTool({ tokens: grokTokens }),
        createVideoGenerateTool({ tokens: grokTokens }),
      ]) {
        const result = registerWithAlias(toolsCtx.tools, definition)
        if (result !== undefined)
          registeredNames.set(definition.name, result.name)
      }
    }
    if (codexTokens !== undefined || grokTokens !== undefined) {
      const result = registerWithAlias(
        toolsCtx.tools,
        createImageGenerateTool({
          imagePool,
          ...(codexTokens === undefined ? {} : { codexTokens }),
          ...(grokTokens === undefined ? {} : { grokTokens }),
          resolveAttachments,
          resolveLlm: () => ctx.get('llm'),
          providerEnabled: (provider, createdAt) =>
            preferences.toolEnabled(provider, 'image_generate', createdAt),
        }),
      )
      if (result !== undefined)
        registeredNames.set('image_generate', result.name)
    }
    // Restrictions are scoped to each agent. Keep global definitions registered
    // so already-open sessions retain both their schemas and execution path.
    toolsCtx.on('agent/created', ({ agent }) => {
      const at = agent.session.header.createdAt
      const deny: string[] = []
      if (grokTokens !== undefined) {
        for (const tool of ['x_search', 'video_generate'] as const) {
          const registered = registeredNames.get(tool)
          if (
            registered !== undefined &&
            !preferences.toolEnabled('grok', tool, at)
          )
            deny.push(registered)
        }
      }
      if (
        (codexTokens !== undefined || grokTokens !== undefined) &&
        !(
          codexTokens !== undefined &&
          preferences.toolEnabled('codex', 'image_generate', at)
        ) &&
        !(
          grokTokens !== undefined &&
          preferences.toolEnabled('grok', 'image_generate', at)
        )
      ) {
        const registered = registeredNames.get('image_generate')
        if (registered !== undefined) deny.push(registered)
      }
      if (deny.length) agent.ctx.tools.restrict({ deny })
      return undefined
    })
  })
}
