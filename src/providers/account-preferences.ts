import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ProviderId } from '../auth/store.js'
import type {
  ProviderSettingsStore,
  AccountPreferences,
} from '../provider-settings.js'
import type { AccountAwareAdapter } from './accounts.js'
import {
  attachFailureAccount,
  CLAUDE_EXTRA_USAGE_REQUIRED,
  claudeExtraUsageMessage,
  DISCOVERY_TIMEOUT_MS,
  failureAccountOf,
  withTimeout,
} from './common.js'
import type { PoolAdapter } from './pool.js'
import { streamAccountWithReplay } from './replay.js'
import { subscriptionError } from '../llm-error.js'

/** Reserved namespace, recognized even when malformed or no longer enabled. */
import {
  ACCOUNT_MODEL_PREFIX,
  accountModelId,
  accountRouteId,
  readAccountModelId,
  readAccountRouteId,
} from './account-model.js'

export {
  ACCOUNT_MODEL_PREFIX,
  accountModelId,
  accountRouteId,
  readAccountModelId,
  readAccountRouteId,
} from './account-model.js'

/** One connected account as the route layer sees it. */
export interface AccountInfo {
  /** Stable store key; the account's group route is built from it. */
  key: string
  /** Display identity (e-mail or login), the fallback group title. */
  label: string
}

export function parseAccountModelId(
  id: string,
): { account: string; model: string } | undefined {
  const parsed = readAccountModelId(id)
  if (parsed !== undefined) return parsed
  if (!id.startsWith('~account:')) return undefined
  throw new LlmError('Invalid independent account model id', 'NO_ADAPTER')
}

/** Whether the account's pool membership admits `model` (absent means every model). */
export function accountAllowsPool(
  preferences: AccountPreferences | undefined,
  model: string,
): boolean {
  return (
    preferences?.poolEnabled !== false &&
    (preferences?.poolModels?.includes(model) ?? true)
  )
}

/**
 * Whether the account's picker group admits `model` (absent means every
 * model). Separate from {@link accountAllowsPool}: the picker selection never
 * changes which models an account may serve a configured pool.
 */
export function accountAllowsEntry(
  preferences: AccountPreferences | undefined,
  model: string,
): boolean {
  return preferences?.entryModels?.includes(model) ?? true
}

interface Options {
  provider: ProviderId
  adapter: AccountAwareAdapter
  settings: ProviderSettingsStore
  accounts: () => Promise<readonly AccountInfo[]>
  /** Key the bare provider route serves; the first listed account when omitted. */
  defaultAccount?: () => Promise<string | undefined>
  pool: () => PoolAdapter | undefined
  /** Per-account discovery bound (defaults to {@link DISCOVERY_TIMEOUT_MS}; tests shorten it). */
  discoveryTimeoutMs?: number
}

/** Which of the account's preferences decide whether a model may travel. */
type RoutePurpose = 'entry' | 'pool'

/**
 * One registered adapter for a provider's accounts. The route argument decides
 * the account: the bare provider id serves the default account (and keeps the
 * configured pools), and `<provider>~<key>` serves exactly one other account.
 * There is no failover between accounts: an unavailable account fails the
 * request instead of borrowing another account's quota.
 *
 * `providerInfo` is synchronous, so route titles come from the account snapshot
 * left by {@link refreshRoutes}; call it before `handle.replace` so the host
 * reads the current titles and query string.
 */
export class AccountGroupsAdapter extends LlmAdapter {
  private known: AccountInfo[] = []
  private knownDefault: string | undefined
  private refreshSeq = 0
  private appliedSeq = 0

  constructor(private readonly options: Options) {
    super()
  }
  private preference(account: string): AccountPreferences | undefined {
    const accounts = this.options.settings.get(this.options.provider).accounts
    return accounts && Object.hasOwn(accounts, account)
      ? accounts[account]
      : undefined
  }
  private async models(account: string): Promise<readonly LlmModelInfo[]> {
    let models: readonly LlmModelInfo[] | undefined
    try {
      models = await withTimeout(
        (signal) =>
          this.options.adapter.listOwnModels(
            this.options.provider,
            account,
            signal,
          ),
        this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
      )
    } catch {
      models = undefined
    }
    if (models !== undefined) return models
    // Discovery timed out or failed: the catalog this account listed last
    // time beats "no models", which would fail the turn with "No eligible
    // account"; an account that never had one lists the provider's built-in
    // rows instead of an empty group.
    const known = await this.options.adapter.lastKnownOwnModels?.(
      this.options.provider,
      account,
    )
    if (known !== undefined) return known
    return this.options.adapter.builtInOwnModels?.(this.options.provider) ?? []
  }
  /**
   * Whether the account's route serves `model`. Account validation on the
   * request path (capability resolution and dispatch) asks the adapter's last
   * usable catalog first: it answers without waiting for a refresh, so a tool
   * result is not held behind model discovery. Only a snapshot that cannot
   * confirm the model falls through to the bounded discovery read.
   */
  private async serves(account: string, model: string): Promise<boolean> {
    if (
      (await this.options.adapter.confirmsOwnModel?.(
        this.options.provider,
        account,
        model,
      )) === true
    )
      return true
    const listed = await this.models(account)
    if (listed.some((entry) => entry.id === model)) return true
    // A known catalog that does not list the model may predate it. The
    // request path keeps its own bounded discovery instead of rejecting from
    // a listing read, which never fetches a known catalog.
    const known = await this.options.adapter.lastKnownOwnModels?.(
      this.options.provider,
      account,
    )
    if (known === undefined) return false
    if (known.some((entry) => entry.id === model)) return true
    if (this.options.adapter.refreshOwnModels === undefined) return false
    try {
      const fresh = await withTimeout(
        () =>
          this.options.adapter.refreshOwnModels!(
            this.options.provider,
            account,
          ),
        this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
      )
      return fresh?.some((entry) => entry.id === model) ?? false
    } catch {
      return false
    }
  }
  private async requireAccount(
    account: string,
    model: string,
    purpose: RoutePurpose = 'entry',
  ): Promise<AccountInfo> {
    const accounts = await this.options.accounts()
    const info = accounts.find((entry) => entry.key === account)
    if (
      info === undefined ||
      (purpose === 'entry'
        ? !accountAllowsEntry(this.preference(account), model)
        : !accountAllowsPool(this.preference(account), model)) ||
      !(await this.serves(account, model))
    ) {
      throw new LlmError(
        `Account route unavailable: ${this.options.provider}/${account}/${model}`,
        'NO_ADAPTER',
      )
    }
    return info
  }
  /** The key the bare provider route serves. */
  private async defaultKey(): Promise<string | undefined> {
    const accounts = await this.options.accounts()
    const key =
      (await this.options.defaultAccount?.()) ?? accounts[0]?.key ?? undefined
    return key === undefined
      ? undefined
      : accounts.find((entry) => entry.key === key)?.key
  }
  /** The account a route serves, or undefined for an unknown or removed route. */
  private async routeAccount(route: string): Promise<AccountInfo | undefined> {
    const accounts = await this.options.accounts()
    const parsed = readAccountRouteId(route)
    if (parsed !== undefined) {
      if (parsed.provider !== this.options.provider) return undefined
      // A default change moves the bare provider id to the new default: the
      // old default's own group is gone and no other account speaks for it.
      if (parsed.account === (await this.defaultKey())) return undefined
      return accounts.find((entry) => entry.key === parsed.account)
    }
    if (route !== this.options.provider) return undefined
    const key = await this.defaultKey()
    return key === undefined
      ? undefined
      : accounts.find((entry) => entry.key === key)
  }
  /**
   * The route set the current accounts require: the bare provider route for
   * zero or one account, then one route per non-default account. An account
   * whose picker selection is saved empty has no group, so its route is left
   * out. The default account's own route is never listed separately: the bare
   * provider id serves it, which keeps sessions saved before a default change
   * pointing at whatever account is the default now.
   */
  routes(): string[] {
    const provider = this.options.provider
    const accounts = this.known
    if (accounts.length <= 1) return [provider]
    const defaultKey = this.knownDefault ?? accounts[0]!.key
    const routes: string[] = [provider]
    for (const account of accounts) {
      if (account.key === defaultKey) continue
      if (this.preference(account.key)?.entryModels?.length === 0) continue
      routes.push(accountRouteId(provider, account.key))
    }
    return routes
  }
  /**
   * Read the accounts and their default, then answer the route set. Callers run
   * this before `handle.replace` so {@link providerInfo} sees current titles and
   * the host re-lists the picker from the new routes.
   */
  async refreshRoutes(): Promise<string[]> {
    const seq = ++this.refreshSeq
    const accounts = [...(await this.options.accounts())]
    const defaultKey = await this.options.defaultAccount?.()
    // Apply every successful read in start order. An older read that finishes
    // while a newer one is still running keeps the snapshot current; a newer
    // read that throws leaves that older snapshot standing. A read older than
    // one already applied never overwrites it.
    if (seq <= this.appliedSeq) return this.routes()
    this.appliedSeq = seq
    this.known = accounts
    this.knownDefault = defaultKey ?? accounts[0]?.key
    return this.routes()
  }
  /** Accounts in the last applied route computation. */
  accountCount(): number {
    return this.known.length
  }
  override providerInfo(route: string): LlmProviderInfo {
    const base = this.options.adapter.providerInfo(this.options.provider)
    if (this.known.length <= 1) return { ...base, id: route }
    const key =
      readAccountRouteId(route)?.account ??
      this.knownDefault ??
      this.known[0]!.key
    const label = this.known.find((entry) => entry.key === key)?.label ?? key
    const alias = this.preference(key)?.alias
    return { ...base, id: route, name: `${base.name} · ${alias || label}` }
  }
  /** Pool-only facade: explicit families/tiers must obey the pool policy. */
  poolMember(): AccountAwareAdapter {
    const raw = this.options.adapter
    const keyFor = async (
      account: string | undefined,
      model: string,
    ): Promise<string> => {
      if (model.startsWith(ACCOUNT_MODEL_PREFIX))
        throw new LlmError(
          'Independent entries cannot be pool members',
          'NO_ADAPTER',
        )
      const key =
        account ??
        (await this.defaultKey()) ??
        (await this.options.accounts())[0]?.key
      if (!key) throw new LlmError('No account available', 'NO_ADAPTER')
      await this.requireAccount(key, model, 'pool')
      return key
    }
    return new Proxy(raw, {
      get: (target, property) => {
        if (property === 'streamAccount')
          return async function* (options: GenerateOptions, account: string) {
            let key: string
            try {
              key = await keyFor(account, options.model)
            } catch (cause) {
              // Skip policy-excluded members without poisoning account health. The
              // pool treats TRANSPORT as switch-without-cooldown; raw is never called.
              throw new LlmError(
                'Pool member unavailable under account preferences',
                'TRANSPORT',
                { cause },
              )
            }
            yield* raw.streamAccount(options, key)
          }
        if (property === 'resolveOwnModel')
          return async (provider: string, model: string, account?: string) =>
            raw.resolveOwnModel(provider, model, await keyFor(account, model))
        const value = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  override async listModels(route: string): Promise<readonly LlmModelInfo[]> {
    const info = await this.routeAccount(route)
    if (info === undefined) return []
    const preferences = this.preference(info.key)
    // Provider visibility gates every row. The account's picker selection
    // gates only its own catalog rows: a configured pool tier is not in the
    // account catalog, and the picker selection must not hide configured pools.
    const visible = (id: string): boolean =>
      !id.startsWith(ACCOUNT_MODEL_PREFIX) &&
      this.options.settings.visible(this.options.provider, id)
    const allowedForEntry = (id: string): boolean =>
      visible(id) && accountAllowsEntry(preferences, id)
    const result = new Map<string, LlmModelInfo>()
    for (const model of await this.models(info.key).catch(() => [])) {
      if (!allowedForEntry(model.id)) continue
      // The host requires each model's provider to be the route it listed
      // under; a group route would otherwise reject the whole catalog.
      result.set(model.id, { ...model, provider: route })
    }
    // One account keeps the saved independent-entry rows working, so an old
    // settings file keeps its exact meaning. Two or more accounts always render
    // one group per account, so the flag stays saved and is ignored.
    if (this.known.length <= 1 && preferences?.independentEntry === true) {
      for (const model of await this.models(info.key).catch(() => [])) {
        if (!allowedForEntry(model.id)) continue
        const id = accountModelId(info.key, model.id)
        result.set(id, {
          ...model,
          provider: route,
          id,
          name: `${preferences.alias || info.label} · ${model.name}`,
        })
      }
    }
    // Configured families and tiers are picker rows on the bare provider route,
    // and the route serving them is the default account's.
    if (readAccountRouteId(route) === undefined) {
      for (const model of (await this.options
        .pool()
        ?.modelsForProvider(this.options.provider)) ?? []) {
        if (!visible(model.id)) continue
        try {
          await this.options
            .pool()!
            .resolveModel(this.options.provider, model.id)
          result.set(model.id, { ...model, provider: route })
        } catch {
          /* excluded tier */
        }
      }
    }
    const priority = (model: LlmModelInfo): number =>
      (model as LlmModelInfo & { priority?: number }).priority ??
      Number.MAX_SAFE_INTEGER
    return [...result.values()].sort(
      (left, right) => priority(left) - priority(right),
    )
  }
  override async resolveModel(
    route: string,
    id: string,
  ): Promise<LlmResolvedModelInfo> {
    const independent = parseAccountModelId(id)
    if (independent !== undefined) {
      const info = await this.requireAccount(
        independent.account,
        independent.model,
      )
      const resolved = await this.options.adapter.resolveOwnModel(
        this.options.provider,
        independent.model,
        independent.account,
      )
      const alias = this.preference(independent.account)?.alias
      return {
        ...resolved,
        provider: route,
        id,
        name: `${alias || info.label} · ${resolved.name}`,
      }
    }
    const routeInfo = await this.routeAccount(route)
    if (routeInfo === undefined) throw this.unavailable(route, id)
    const pool = this.options.pool()
    if (
      readAccountRouteId(route) === undefined &&
      pool !== undefined &&
      (await pool.owns(this.options.provider, id))
    )
      return pool.resolveModel(this.options.provider, id)
    await this.requireAccount(routeInfo.key, id)
    const resolved = await this.options.adapter.resolveOwnModel(
      this.options.provider,
      id,
      routeInfo.key,
    )
    return { ...resolved, provider: route }
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const independent = parseAccountModelId(options.model)
    if (independent !== undefined) {
      const info = await this.requireAccount(
        independent.account,
        independent.model,
      )
      try {
        yield* streamAccountWithReplay(
          this.options.adapter,
          options,
          independent.account,
          independent.model,
        )
      } catch (error) {
        throw this.rewriteExtraUsage(error, info.key, info.label)
      }
      return
    }
    const routeInfo = await this.routeAccount(options.provider)
    if (routeInfo === undefined)
      throw this.unavailable(options.provider, options.model)
    const pool = this.options.pool()
    if (
      readAccountRouteId(options.provider) === undefined &&
      pool !== undefined &&
      (await pool.owns(this.options.provider, options.model))
    ) {
      yield* pool.stream(options)
      return
    }
    const accountInfo = await this.requireAccount(routeInfo.key, options.model)
    try {
      yield* streamAccountWithReplay(
        this.options.adapter,
        options,
        routeInfo.key,
        options.model,
      )
    } catch (error) {
      throw this.rewriteExtraUsage(error, accountInfo.key, accountInfo.label)
    }
  }
  /**
   * Rewrite the Claude extra-usage failure so the message names the account
   * behind the route by its alias or label. Other failures pass through.
   */
  private rewriteExtraUsage(
    error: unknown,
    accountKey: string,
    label: string,
  ): unknown {
    if (
      !(error instanceof LlmError) ||
      error.code !== CLAUDE_EXTRA_USAGE_REQUIRED
    )
      return error
    const key = failureAccountOf(error) ?? accountKey
    const alias = this.preference(key)?.alias
    const name = alias || (key === accountKey ? label : key)
    const rewritten = subscriptionError(
      claudeExtraUsageMessage(name),
      error.code,
      {
        ...(error.failure.status === undefined
          ? {}
          : { status: error.failure.status }),
        ...(error.failure.providerRetryAfterMs === undefined
          ? {}
          : { providerRetryAfterMs: error.failure.providerRetryAfterMs }),
        ...(error.failure.requestId === undefined
          ? {}
          : { requestId: error.failure.requestId }),
      },
    )
    attachFailureAccount(rewritten, key)
    return rewritten
  }

  private unavailable(route: string, model: string): LlmError {
    return new LlmError(
      `Account route unavailable: ${route}/${model}`,
      'NO_ADAPTER',
    )
  }
}
