import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmProviderInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  AccountGroupsAdapter,
  accountModelId,
  accountRouteId,
  readAccountRouteId,
} from '../src/providers/account-preferences.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import { subscriptionError } from '../src/llm-error.js'
import {
  attachFailureAccount,
  CLAUDE_EXTRA_USAGE_REQUIRED,
  claudeExtraUsageMessage,
} from '../src/providers/common.js'

class Raw extends LlmAdapter {
  calls: string[] = []
  failAccount?: string
  hangAccounts = new Set<string>()
  lastKnown = new Map<
    string,
    readonly { provider: string; id: string; name: string }[]
  >()
  builtInModels: readonly { provider: string; id: string; name: string }[] = []
  extraUsageAccounts = new Set<string>()
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Claude' }
  }
  async listOwnModels(provider: string, account?: string) {
    if (account !== undefined && this.hangAccounts.has(account))
      return new Promise<never>(() => undefined)
    const models = [
      { provider, id: 'm1', name: 'M1' },
      { provider, id: 'm2', name: 'M2' },
    ]
    if (account === 'a') models.push({ provider, id: 'only-a', name: 'Only A' })
    if (account === 'b') models.push({ provider, id: 'only-b', name: 'Only B' })
    return models
  }
  async resolveOwnModel(provider: string, model: string, account?: string) {
    this.calls.push(`resolve:${account}:${model}`)
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: account === 'b' ? 200 : 100 },
    }
  }
  async lastKnownOwnModels(provider: string, account: string) {
    return this.lastKnown.get(account)?.map((model) => ({ ...model, provider }))
  }
  builtInOwnModels(provider: string) {
    return this.builtInModels.map((model) => ({ ...model, provider }))
  }
  async refreshOwnModels(provider: string, account: string) {
    return this.lastKnownOwnModels(provider, account).then(
      (models) => models ?? [],
    )
  }
  clearAccountCatalog() {}
  // eslint-disable-next-line require-yield -- the throw is the whole body
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('default path forbidden')
  }
  async *streamAccount(
    options: GenerateOptions,
    account: string,
  ): AsyncIterable<StreamChunk> {
    this.calls.push(`stream:${account}:${options.model}`)
    if (this.failAccount === account)
      throw new LlmError('quota exhausted', 'RATE_LIMIT')
    if (this.extraUsageAccounts.has(account)) {
      const error = subscriptionError(
        claudeExtraUsageMessage(),
        CLAUDE_EXTRA_USAGE_REQUIRED,
        { status: 400 },
      )
      attachFailureAccount(error, account)
      throw error
    }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const options = (route: string, model: string): GenerateOptions => ({
  provider: route,
  model,
  messages: [],
})

async function consume(route: LlmAdapter, request: GenerateOptions) {
  for await (const _ of route.stream(request)) {
    /* collect */
  }
}

interface Fixture {
  adapter: AccountGroupsAdapter
  raw: Raw
  settings: ProviderSettingsStore
  setAccounts: (next: { key: string; label: string }[]) => void
  setDefault: (key: string | undefined) => void
}

async function fixture(
  accounts: { key: string; label: string }[],
  defaultAccount: string | undefined = accounts[0]?.key,
  discoveryTimeoutMs?: number,
): Promise<{ dir: string; fixture: Fixture }> {
  const dir = await mkdtemp(join(tmpdir(), 'account-groups-'))
  const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
  const raw = new Raw()
  let current = accounts
  let fallback: string | undefined = defaultAccount
  const adapter = new AccountGroupsAdapter({
    provider: 'claude',
    adapter: raw,
    settings,
    accounts: async () => current,
    defaultAccount: async () => fallback,
    pool: () => undefined,
    ...(discoveryTimeoutMs === undefined ? {} : { discoveryTimeoutMs }),
  })
  return {
    dir,
    fixture: {
      adapter,
      raw,
      settings,
      setAccounts: (next) => {
        current = next
      },
      setDefault: (key) => {
        fallback = key
      },
    },
  }
}

test('account route ids round-trip every stored key shape and reject malformed routes', () => {
  const keys = [
    JSON.stringify({ account_id: 'acct_123', email: 'a@b.c' }),
    'filipe.personal@example.org',
    'team/prod:eu',
    'a~b',
    '100%',
    'with spaces',
  ]
  for (const key of keys) {
    const route = accountRouteId('codex', key)
    assert.deepEqual(readAccountRouteId(route), {
      provider: 'codex',
      account: key,
    })
  }
  for (const route of [
    'claude',
    'claude~',
    '~key',
    'claude~%ZZ',
    'claude~%E0%A4%A',
    '',
  ])
    assert.equal(readAccountRouteId(route), undefined, route)
})

test('two accounts yield one route per account, titled and filtered by account', async () => {
  const { dir, fixture: f } = await fixture([
    { key: 'a', label: 'work@example.com' },
    { key: 'b', label: 'other@example.com' },
  ])
  try {
    await f.settings.set('claude', { accounts: { a: { alias: 'Work' } } })
    const routes = await f.adapter.refreshRoutes()
    assert.deepEqual(routes, ['claude', accountRouteId('claude', 'b')])
    const routeB = accountRouteId('claude', 'b')
    assert.deepEqual(f.adapter.providerInfo('claude'), {
      id: 'claude',
      name: 'Claude · Work',
    })
    assert.deepEqual(f.adapter.providerInfo(routeB), {
      id: routeB,
      name: 'Claude · other@example.com',
    })
    assert.deepEqual(
      (await f.adapter.listModels('claude')).map((model) => model.id),
      ['m1', 'm2', 'only-a'],
    )
    const listedB = await f.adapter.listModels(routeB)
    assert.deepEqual(
      listedB.map((model) => model.id),
      ['m1', 'm2', 'only-b'],
    )
    assert.ok(
      listedB.every((model) => model.provider === routeB),
      'each model reports its group route as the provider',
    )
    const resolvedB = await f.adapter.resolveModel(routeB, 'only-b')
    assert.equal(resolvedB.context?.contextWindow, 200)
    assert.equal(resolvedB.provider, routeB)
    await consume(f.adapter, options(routeB, 'm1'))
    assert.deepEqual(f.raw.calls.slice(-2), ['resolve:b:only-b', 'stream:b:m1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('picker selections filter each group and an empty selection drops its route', async () => {
  const { dir, fixture: f } = await fixture([
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
  ])
  try {
    const routeB = accountRouteId('claude', 'b')
    await f.settings.set('claude', {
      accounts: { a: { entryModels: ['m1'] }, b: { entryModels: ['only-b'] } },
    })
    assert.deepEqual(
      (await f.adapter.listModels('claude')).map((model) => model.id),
      ['m1'],
    )
    assert.deepEqual(
      (await f.adapter.listModels(routeB)).map((model) => model.id),
      ['only-b'],
    )
    await assert.rejects(
      f.adapter.resolveModel(routeB, 'm1'),
      /Account route unavailable/,
    )
    await f.settings.set('claude', { accounts: { b: { entryModels: [] } } })
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude'])
    assert.deepEqual(await f.adapter.listModels(routeB), [])
    await assert.rejects(
      consume(f.adapter, options(routeB, 'm1')),
      /Account route unavailable/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('one account keeps the bare provider route and its provider title', async () => {
  const { dir, fixture: f } = await fixture([{ key: 'a', label: 'A' }])
  try {
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude'])
    assert.deepEqual(f.adapter.providerInfo('claude'), {
      id: 'claude',
      name: 'Claude',
    })
    assert.deepEqual(
      (await f.adapter.listModels('claude')).map((model) => model.id),
      ['m1', 'm2', 'only-a'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('changing the default moves the bare route and retires the old group id', async () => {
  const { dir, fixture: f } = await fixture([
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
  ])
  try {
    const routeA = accountRouteId('claude', 'a')
    const routeB = accountRouteId('claude', 'b')
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude', routeB])
    f.setDefault('b')
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude', routeA])
    assert.deepEqual(
      (await f.adapter.listModels('claude')).map((model) => model.id),
      ['m1', 'm2', 'only-b'],
    )
    await consume(f.adapter, options('claude', 'm1'))
    assert.deepEqual(f.raw.calls.slice(-1), ['stream:b:m1'])
    await assert.rejects(
      consume(f.adapter, options(routeB, 'm1')),
      /Account route unavailable/,
    )
    await assert.rejects(
      f.adapter.resolveModel(routeB, 'm1'),
      /Account route unavailable/,
    )
    assert.equal(f.raw.calls.includes('stream:a:m1'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a request through one group never reaches another account on quota exhaustion', async () => {
  const { dir, fixture: f } = await fixture([
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
  ])
  try {
    const routeB = accountRouteId('claude', 'b')
    f.raw.failAccount = 'b'
    const before = f.raw.calls.length
    await assert.rejects(consume(f.adapter, options(routeB, 'm1')), {
      code: 'RATE_LIMIT',
    })
    assert.deepEqual(f.raw.calls.slice(before), ['stream:b:m1'])
    delete f.raw.failAccount
    await consume(f.adapter, options('claude', 'm1'))
    assert.deepEqual(f.raw.calls.slice(-1), ['stream:a:m1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ignores the independent-entry flag with two accounts and keeps legacy ids working', async () => {
  const { dir, fixture: f } = await fixture([
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
  ])
  try {
    await f.settings.set('claude', {
      accounts: {
        a: { independentEntry: true, alias: 'Work' },
        b: { independentEntry: false },
      },
    })
    assert.deepEqual(await f.adapter.refreshRoutes(), [
      'claude',
      accountRouteId('claude', 'b'),
    ])
    const listed = await f.adapter.listModels('claude')
    assert.deepEqual(
      listed.map((model) => model.id),
      ['m1', 'm2', 'only-a'],
    )
    // A session saved with the account-scoped id still resolves that account.
    const legacy = accountModelId('b', 'm1')
    assert.equal(
      (await f.adapter.resolveModel('claude', legacy)).name,
      'B · m1',
    )
    await consume(f.adapter, options('claude', legacy))
    assert.deepEqual(f.raw.calls.slice(-1), ['stream:b:m1'])
    await assert.rejects(
      consume(f.adapter, options('claude', '~account:broken')),
      /Invalid/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('one account keeps saved independent-entry rows in its single group', async () => {
  const { dir, fixture: f } = await fixture([{ key: 'a', label: 'A' }])
  try {
    await f.settings.set('claude', {
      accounts: { a: { independentEntry: true, alias: 'Work' } },
    })
    const id = accountModelId('a', 'm1')
    const listed = await f.adapter.listModels('claude')
    assert.equal(listed.find((model) => model.id === id)?.name, 'Work · M1')
    assert.equal((await f.adapter.resolveModel('claude', id)).name, 'Work · m1')
    await consume(f.adapter, options('claude', id))
    assert.deepEqual(f.raw.calls.slice(-1), ['stream:a:m1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('adding, removing, renaming, and saving a selection each change the next listing', async () => {
  const { dir, fixture: f } = await fixture([{ key: 'a', label: 'A' }])
  try {
    const routeB = accountRouteId('claude', 'b')
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude'])
    f.setAccounts([
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ])
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude', routeB])
    assert.equal(
      (await f.adapter.listModels('claude')).some(
        (model) => model.id === 'only-b',
      ),
      false,
      'the bare group serves the default account only',
    )
    await f.settings.set('claude', { accounts: { b: { alias: 'Bee' } } })
    await f.adapter.refreshRoutes()
    assert.equal(f.adapter.providerInfo(routeB).name, 'Claude · Bee')
    assert.deepEqual(f.adapter.providerInfo(routeB).id, routeB)
    await f.settings.set('claude', {
      accounts: { b: { alias: 'Bee', entryModels: ['only-b'] } },
    })
    assert.deepEqual(
      (await f.adapter.listModels(routeB)).map((model) => model.id),
      ['only-b'],
    )
    f.setAccounts([{ key: 'a', label: 'A' }])
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude'])
    assert.deepEqual(f.adapter.providerInfo('claude'), {
      id: 'claude',
      name: 'Claude',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('configured pool rows stay listed on the provider route regardless of the default account picker selection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-groups-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    const accounts = [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ]
    const calls: string[] = []
    const pool = {
      modelsForProvider: async (provider: string) => [
        { provider, id: 'tier-x', name: 'Tier X' },
      ],
      owns: async (_provider: string, model: string) => model === 'tier-x',
      resolveModel: async (provider: string, model: string) => {
        calls.push(`resolve:${model}`)
        return { provider, id: model, name: 'Tier X' }
      },
      stream: async function* (options: GenerateOptions) {
        calls.push(`stream:${options.model}`)
        yield { type: 'text-delta', index: 0, text: 'tier' } as StreamChunk
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      },
    }
    const adapter = new AccountGroupsAdapter({
      provider: 'claude',
      adapter: raw,
      settings,
      accounts: async () => accounts,
      defaultAccount: async () => 'a',
      pool: () => pool as never,
    })
    await settings.set('claude', {
      accounts: { a: { entryModels: ['m1'] } },
    })
    assert.deepEqual(
      (await adapter.listModels('claude')).map((model) => model.id),
      ['m1', 'tier-x'],
      'the configured tier remains listed beside the selected account model',
    )
    await settings.set('claude', { accounts: { a: { entryModels: [] } } })
    assert.deepEqual(
      (await adapter.listModels('claude')).map((model) => model.id),
      ['tier-x'],
      'an empty picker selection removes account models, not configured tiers',
    )
    await settings.set('claude', { accounts: { a: { entryModels: ['m1'] } } })
    const routeB = accountRouteId('claude', 'b')
    assert.deepEqual(
      (await adapter.listModels(routeB)).map((model) => model.id),
      ['m1', 'm2', 'only-b'],
      'a non-default group never lists a configured tier',
    )
    await settings.set('claude', { visibleModels: ['m1'] })
    assert.deepEqual(
      (await adapter.listModels('claude')).map((model) => model.id),
      ['m1'],
      'provider visibility still gates a configured tier',
    )
    await settings.set('claude', {
      accounts: { a: { entryModels: ['m1'] } },
    })
    calls.length = 0
    const resolved = await adapter.resolveModel('claude', 'tier-x')
    assert.equal(resolved.id, 'tier-x')
    await consume(adapter, options('claude', 'tier-x'))
    assert.deepEqual(calls, ['resolve:tier-x', 'stream:tier-x'])
    assert.equal(
      raw.calls.some((call) => call.includes('tier-x')),
      false,
      'the tier request never reached the raw account adapter',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('an older route refresh cannot overwrite a newer account snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-groups-race-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    const gates: (() => void)[] = []
    let call = 0
    const adapter = new AccountGroupsAdapter({
      provider: 'claude',
      adapter: raw,
      settings,
      accounts: async () => {
        const mine = call++
        if (mine === 0)
          return await new Promise<{ key: string; label: string }[]>(
            (resolve) => {
              gates.push(() => resolve([{ key: 'a', label: 'A' }]))
            },
          )
        return [
          { key: 'a', label: 'A' },
          { key: 'b', label: 'B' },
        ]
      },
      defaultAccount: async () => 'a',
      pool: () => undefined,
    })
    await settings.set('claude', { accounts: { b: { alias: 'Bee' } } })
    const first = adapter.refreshRoutes()
    const second = adapter.refreshRoutes()
    assert.deepEqual(await second, ['claude', accountRouteId('claude', 'b')])
    gates[0]!()
    await first
    assert.deepEqual(adapter.routes(), [
      'claude',
      accountRouteId('claude', 'b'),
    ])
    assert.equal(
      adapter.providerInfo(accountRouteId('claude', 'b')).name,
      'Claude · Bee',
      'the newer snapshot keeps its title',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('an older successful refresh stands when the newer refresh fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-groups-fail-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    const gates: (() => void)[] = []
    const failures: (() => void)[] = []
    let call = 0
    const adapter = new AccountGroupsAdapter({
      provider: 'claude',
      adapter: raw,
      settings,
      accounts: async () => {
        const mine = call++
        if (mine === 0)
          return await new Promise<{ key: string; label: string }[]>(
            (resolve) => {
              gates.push(() =>
                resolve([
                  { key: 'a', label: 'A' },
                  { key: 'b', label: 'B' },
                ]),
              )
            },
          )
        return await new Promise<{ key: string; label: string }[]>(
          (_resolve, reject) => {
            failures.push(() => reject(new Error('accounts read failed')))
          },
        )
      },
      defaultAccount: async () => 'a',
      pool: () => undefined,
    })
    const first = adapter.refreshRoutes()
    const second = adapter.refreshRoutes().catch((error: Error) => error)
    await new Promise((resolve) => setTimeout(resolve, 10))
    gates[0]!()
    assert.deepEqual(await first, ['claude', accountRouteId('claude', 'b')])
    failures[0]!()
    assert.ok((await second) instanceof Error)
    assert.deepEqual(
      adapter.routes(),
      ['claude', accountRouteId('claude', 'b')],
      'the last successful snapshot still serves titles and routes',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a group lists its account last known catalog when the provider never answers', async () => {
  const { dir, fixture: f } = await fixture(
    [
      { key: 'a', label: 'a@example.com' },
      { key: 'b', label: 'b@example.com' },
    ],
    'a',
    20,
  )
  try {
    f.raw.hangAccounts.add('b')
    f.raw.lastKnown.set('b', [
      { provider: 'claude', id: 'stored-1', name: 'Stored 1' },
      { provider: 'claude', id: 'stored-2', name: 'Stored 2' },
      { provider: 'claude', id: 'stored-3', name: 'Stored 3' },
    ])
    await f.settings.set('claude', {
      accounts: { b: { entryModels: ['stored-1', 'stored-3'] } },
    })
    const routeB = accountRouteId('claude', 'b')
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude', routeB])
    const listed = await f.adapter.listModels(routeB)
    assert.deepEqual(
      listed.map((model) => model.id),
      ['stored-1', 'stored-3'],
      'the stored catalog lists while the provider hangs and the selection filters it',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a group with no known catalog lists built-in rows after the first read fails', async () => {
  const { dir, fixture: f } = await fixture(
    [
      { key: 'a', label: 'a@example.com' },
      { key: 'b', label: 'b@example.com' },
    ],
    'a',
    20,
  )
  try {
    f.raw.hangAccounts.add('b')
    f.raw.builtInModels = [
      { provider: 'claude', id: 'builtin-1', name: 'Builtin 1' },
      { provider: 'claude', id: 'builtin-2', name: 'Builtin 2' },
    ]
    await f.settings.set('claude', {
      accounts: { b: { entryModels: ['builtin-1'] } },
    })
    const routeB = accountRouteId('claude', 'b')
    assert.deepEqual(await f.adapter.refreshRoutes(), ['claude', routeB])
    const listed = await f.adapter.listModels(routeB)
    assert.deepEqual(
      listed.map((model) => model.id),
      ['builtin-1'],
      'the group appears with the built-in rows the saved selection allows',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Claude extra-usage failures name the account alias or label behind the route', async () => {
  const { dir, fixture: f } = await fixture([
    { key: 'a', label: 'a@example.com' },
    { key: 'b', label: 'b@example.com' },
  ])
  try {
    await f.settings.set('claude', { accounts: { a: { alias: 'Work' } } })
    f.raw.extraUsageAccounts.add('a')
    f.raw.extraUsageAccounts.add('b')
    await f.adapter.refreshRoutes()
    await assert.rejects(
      consume(f.adapter, options('claude', 'm1')),
      (error: unknown) => {
        assert.ok(error instanceof LlmError)
        assert.equal(error.code, CLAUDE_EXTRA_USAGE_REQUIRED)
        assert.match(error.message, /Work/)
        assert.match(error.message, /claude\.ai\/settings\/usage/)
        assert.doesNotMatch(error.message, /a@example\.com/)
        return true
      },
    )
    await assert.rejects(
      consume(f.adapter, options(accountRouteId('claude', 'b'), 'm1')),
      (error: unknown) => {
        assert.ok(error instanceof LlmError)
        assert.equal(error.code, CLAUDE_EXTRA_USAGE_REQUIRED)
        assert.match(error.message, /b@example\.com/)
        assert.match(error.message, /claude\.ai\/settings\/usage/)
        return true
      },
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
