import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  AccountGroupsAdapter,
  accountAllowsPool,
  accountModelId,
} from '../src/providers/account-preferences.js'
import {
  ProviderSettingsStore,
  validatePreferences,
} from '../src/provider-settings.js'
import { PoolAdapter } from '../src/providers/pool.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'

class Raw extends LlmAdapter {
  calls: string[] = []
  async listOwnModels(provider: string, account?: string) {
    return [
      { provider, id: 'm:/模型', name: 'Model' },
      ...(account === 'b'
        ? [{ provider, id: 'exclusive', name: 'Exclusive' }]
        : []),
    ]
  }
  async resolveOwnModel(provider: string, model: string, account?: string) {
    this.calls.push(`resolve:${account}:${model}`)
    return {
      provider,
      id: model,
      name: 'Model',
      context: { contextWindow: account === 'b' ? 200 : 100 },
    }
  }
  clearAccountCatalog() {}
  // The default stream is not the account seam; it must reject before a chunk.
  // eslint-disable-next-line require-yield -- the throw is the whole body
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('default path forbidden')
  }
  async *streamAccount(
    options: GenerateOptions,
    account: string,
  ): AsyncIterable<StreamChunk> {
    this.calls.push(`stream:${account}:${options.model}`)
    if (options.model === 'reject-b' && account === 'b')
      throw new LlmError('quota exhausted', 'RATE_LIMIT')
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const options = (model: string): GenerateOptions => ({
  provider: 'codex',
  model,
  messages: [],
})
async function consume(route: LlmAdapter, id: string) {
  for await (const _ of route.stream(options(id))) {
    /* collect */
  }
}

test('account preferences validate, persist and keep entry and pool selections apart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-preferences-'))
  try {
    const store = new ProviderSettingsStore(join(dir, 'settings.json'))
    await store.set('codex', {
      accounts: JSON.parse(
        '{"__proto__":{"alias":"  Work  ","poolEnabled":false,"independentEntry":true,"poolModels":[],"entryModels":["m","m","n"]},"b":{}}',
      ),
    })
    const prefs = new ProviderSettingsStore(store.path).get('codex').accounts!
    assert.equal(prefs['__proto__'].alias, 'Work')
    assert.equal(accountAllowsPool(prefs['__proto__'], 'm'), false)
    assert.equal(accountAllowsPool(prefs.b, 'm'), true)
    assert.equal(accountAllowsPool({ poolModels: [] }, 'm'), false)
    assert.equal(accountAllowsPool({ poolModels: ['m'] }, 'm'), true)
    assert.deepEqual(prefs['__proto__'].entryModels, ['m', 'n'])
    assert.equal(prefs.b.entryModels, undefined)
    for (const account of [
      { poolEnabled: 'true' },
      { independentEntry: 1 },
      { poolModels: [null] },
      { entryModels: 'm' },
      { entryModels: ['  '] },
      { entryModels: [7] },
      { alias: 3 },
      [],
    ])
      assert.throws(() =>
        validatePreferences('codex', { accounts: { a: account } }),
      )
    assert.deepEqual(
      validatePreferences('codex', {
        accounts: { a: { entryModels: [] } },
      }).accounts!.a.entryModels,
      [],
    )
    // A settings file written before entryModels existed loads unchanged.
    await writeFile(
      store.path,
      JSON.stringify({
        providers: {
          codex: { accounts: { a: { alias: 'Old', poolModels: [] } } },
        },
        toolHistory: [],
      }),
    )
    const loaded = new ProviderSettingsStore(store.path).get('codex')
    assert.deepEqual(loaded.accounts, {
      a: { alias: 'Old', poolModels: [] },
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the picker group lists models the pool policy excludes, and routes them directly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-pool-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    const accounts = [{ key: 'a', label: 'A' }]
    const route = new AccountGroupsAdapter({
      provider: 'codex',
      adapter: raw,
      settings,
      accounts: async () => accounts,
      pool: () => undefined,
    })
    await settings.set('codex', { accounts: { a: { poolModels: [] } } })
    assert.deepEqual(
      (await route.listModels('codex')).map((model) => model.id),
      ['m:/模型'],
    )
    await consume(route, 'm:/模型')
    assert.ok(raw.calls.includes('stream:a:m:/模型'))
    // A saved picker selection empty means no group model and no request.
    await settings.set('codex', {
      accounts: { a: { poolModels: [], entryModels: [] } },
    })
    assert.deepEqual(await route.listModels('codex'), [])
    await assert.rejects(consume(route, 'm:/模型'), /Account route unavailable/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('configured families and tiers enforce account policy at pool seams', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-pool-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    let accounts = [{ key: 'a', label: 'A' }]
    let pool: PoolAdapter | undefined
    const route = new AccountGroupsAdapter({
      provider: 'codex',
      adapter: raw,
      settings,
      accounts: async () => accounts,
      pool: () => pool,
    })
    await settings.set('codex', { accounts: { a: { poolModels: [] } } })
    pool = new PoolAdapter({
      adapters: { codex: route.poolMember() },
      health: new PoolHealthRegistry(),
      usage: new PoolUsageTracker(() => undefined),
      strategy: 'priority',
      switchMargin: 2,
      defaultAccount: async () => 'a',
      families: async () =>
        new Map([
          [
            'codex/m:/模型',
            {
              members: [{ provider: 'codex', account: 'a', model: 'm:/模型' }],
            },
          ],
        ]),
      tiers: { tier: [{ provider: 'codex', model: 'm:/模型' }] },
      onWarn: () => {},
    })
    for (const id of ['m:/模型', 'tier']) {
      await assert.rejects(consume(route, id))
      await assert.rejects(route.resolveModel('codex', id), /no usable member/)
    }
    assert.equal(raw.calls.length, 0)
    await settings.set('codex', {
      accounts: { a: { poolModels: ['m:/模型'] } },
    })
    await consume(route, 'tier')
    assert.ok(raw.calls.includes('stream:a:m:/模型'))
    accounts = [...accounts, { key: 'b', label: 'B' }]
    await settings.set('codex', { accounts: { a: { poolEnabled: false } } })
    pool = new PoolAdapter({
      adapters: { codex: route.poolMember() },
      health: new PoolHealthRegistry(),
      usage: new PoolUsageTracker(() => undefined),
      strategy: 'priority',
      switchMargin: 2,
      defaultAccount: async () => 'a',
      families: async () => new Map(),
      tiers: {
        mixed: [
          { provider: 'codex', account: 'a', model: 'm:/模型' },
          { provider: 'codex', account: 'b', model: 'm:/模型' },
        ],
      },
      onWarn: () => {},
    })
    assert.equal(
      (await route.resolveModel('codex', 'mixed')).context?.contextWindow,
      200,
    )
    await consume(route, 'mixed')
    assert.ok(raw.calls.includes('stream:b:m:/模型'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("a timed-out discovery falls back to the account's last known catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-timeout-'))
  try {
    class Hanging extends Raw {
      known: string[] | undefined = ['m:/模型']
      override listOwnModels(
        provider: string,
        account?: string,
        signal?: AbortSignal,
      ) {
        if (account === undefined) return super.listOwnModels(provider, account)
        return new Promise<{ provider: string; id: string; name: string }[]>(
          (_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            })
          },
        )
      }
      async lastKnownOwnModels(provider: string) {
        return this.known?.map((id) => ({ provider, id, name: 'Model' }))
      }
    }
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Hanging()
    const route = new AccountGroupsAdapter({
      provider: 'codex',
      adapter: raw,
      settings,
      accounts: async () => [{ key: 'a', label: 'A' }],
      pool: () => undefined,
      discoveryTimeoutMs: 20,
    })
    assert.deepEqual(
      (await route.listModels('codex')).map((model) => model.id),
      ['m:/模型'],
    )
    await consume(route, 'm:/模型')
    assert.ok(raw.calls.includes('stream:a:m:/模型'))
    raw.known = undefined
    await assert.rejects(consume(route, 'm:/模型'), /Account route unavailable/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an account-scoped id of a removed account fails without another account serving it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-removed-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    let accounts = [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ]
    const route = new AccountGroupsAdapter({
      provider: 'codex',
      adapter: raw,
      settings,
      accounts: async () => accounts,
      pool: () => undefined,
    })
    const id = accountModelId('b', 'm:/模型')
    accounts = accounts.filter((entry) => entry.key !== 'b')
    await assert.rejects(consume(route, id), /Account route unavailable/)
    await assert.rejects(
      route.resolveModel('codex', id),
      /Account route unavailable/,
    )
    await assert.rejects(consume(route, '~account:broken'), /Invalid/)
    await assert.rejects(consume(route, '~account:%ZZ:m'), /Invalid/)
    assert.equal(raw.calls.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
