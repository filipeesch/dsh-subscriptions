/**
 * Request preparation: which account-catalog and client-version reads may
 * delay a Claude or Codex request. The real adapters, catalog cache, account
 * route, and translators run; only the provider transport is a stub.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import {
  AccountPreferencesAdapter,
  accountModelId,
} from '../src/providers/account-preferences.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import {
  CLAUDE_API_URL,
  CLAUDE_CLI_FALLBACK_VERSION,
  ClaudeAdapter,
} from '../src/providers/claude.js'
import { CODEX_API_URL, CodexAdapter } from '../src/providers/codex.js'
import { ModelCatalogCache } from '../src/providers/common.js'
import type {
  CatalogPersistence,
  CatalogSnapshot,
  DiscoveredModel,
} from '../src/providers/common.js'
import type { ClaudeSession, CodexSession } from '../src/auth/store.js'

const CLAUDE_MODEL = 'claude-opus-5-5'
const CODEX_MODEL = 'gpt-5.5'

/** A promise another test step settles on purpose. */
function deferred<T>(): { promise: Promise<T>; settle(value: T): void } {
  let settle!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    settle = resolve
  })
  return { promise, settle }
}

/** Poll until a background step lands, so an assertion never races its microtasks. */
async function waitUntil(predicate: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error('the background step never happened')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

/** Durable catalog hooks that answer one fixed snapshot and record saves. */
function memoryCatalog(snapshot?: CatalogSnapshot): CatalogPersistence & {
  calls: { load: number; save: number; clear: number }
} {
  const calls = { load: 0, save: 0, clear: 0 }
  return {
    calls,
    async load() {
      calls.load += 1
      return snapshot
    },
    async save() {
      calls.save += 1
    },
    async clear() {
      calls.clear += 1
    },
  }
}

/** A snapshot old enough that the cache treats it as stale. */
function staleCatalog(
  models: { id: string; name: string }[],
): CatalogPersistence {
  return memoryCatalog({ at: 1, models })
}

function claudeTokens(account = 'acct'): AccountTokenManager<ClaudeSession> {
  const session: ClaudeSession = {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    scopes: 'scope',
  }
  return new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (current) => Promise.resolve(current),
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([{ key: account, session }]),
      get: () => Promise.resolve(session),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
}

function codexTokens(account = 'acct'): AccountTokenManager<CodexSession> {
  const session: CodexSession = {
    accessToken: 'at',
    refreshToken: 'rt',
    accountId: 'acc_test',
    expiresAt: Date.now() + 3_600_000,
  }
  return new AccountTokenManager<CodexSession>({
    provider: 'codex',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (current) => Promise.resolve(current),
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([{ key: account, session }]),
      get: () => Promise.resolve(session),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
}

/** Codex accounts with distinct access tokens, for account-isolation tests. */
function codexTokensFor(accounts: string[]): AccountTokenManager<CodexSession> {
  const sessions = new Map<string, CodexSession>(
    accounts.map((key) => [
      key,
      {
        accessToken: `${key}-token`,
        refreshToken: `${key}-refresh`,
        accountId: `acc_${key}`,
        expiresAt: Date.now() + 3_600_000,
      },
    ]),
  )
  return new AccountTokenManager<CodexSession>({
    provider: 'codex',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (current) => Promise.resolve(current),
      isPermanent: () => false,
    }),
    io: {
      list: () =>
        Promise.resolve(
          [...sessions].map(([key, session]) => ({ key, session })),
        ),
      get: (account) =>
        Promise.resolve(
          account === undefined
            ? sessions.values().next().value
            : sessions.get(account),
        ),
      save: (account, session) => {
        sessions.set(account, session)
        return Promise.resolve()
      },
      remove: (account) => {
        sessions.delete(account)
        return Promise.resolve()
      },
    },
  })
}

/** The registered Claude route over one raw adapter, with no pool and no preferences. */
function routeFor(adapter: AccountAwareAdapter): AccountPreferencesAdapter {
  return new AccountPreferencesAdapter({
    provider: 'claude',
    adapter,
    settings: new ProviderSettingsStore(
      join(tmpdir(), 'request-preparation-noop.json'),
    ),
    accounts: async () => [{ key: 'acct', label: 'acct' }],
    pool: () => undefined,
  })
}

/** One user message for a request under test. */
function request(provider: string, model: string): GenerateOptions {
  return {
    provider,
    model,
    messages: [
      {
        id: MessageId('m'),
        role: 'user',
        content: [{ type: 'text', text: 'go' }],
        source: { kind: 'user' },
      },
    ],
  }
}

/** Anthropic SSE carrying one text block. */
function anthropicText(): string {
  const events: [string, Record<string, unknown>][] = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: CLAUDE_MODEL,
          usage: { input_tokens: 8, output_tokens: 1 },
        },
      },
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hello' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 5 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
  return events
    .map(
      ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    )
    .join('')
}

/** Responses SSE carrying one text part. */
function codexText(): string {
  return (
    'data: {"type":"response.output_text.delta","delta":"Hello","item_id":"m1","content_index":0}\n\n' +
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5}}}\n\n' +
    'data: [DONE]\n\n'
  )
}

/** Collect a stream, failing loudly when it does not finish in time. */
async function collect(
  stream: AsyncIterable<StreamChunk>,
  ms: number,
  waitedFor: string,
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the request waited for ${waitedFor}`)),
      ms,
    )
  })
  try {
    const drain = (async () => {
      for await (const chunk of stream) chunks.push(chunk)
    })()
    await Promise.race([drain, deadline])
    return chunks
  } finally {
    clearTimeout(timer)
  }
}

/** Run one provider turn over a stubbed transport; reports what reached it. */
async function servedTurn(
  route: { stream(options: GenerateOptions): AsyncIterable<StreamChunk> },
  provider: string,
  model: string,
  body: string,
  apiUrl: string,
): Promise<string[]> {
  const original = globalThis.fetch
  const seen: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    assert.equal(String(input), apiUrl)
    seen.push(String(input))
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof globalThis.fetch
  try {
    await collect(
      route.stream(request(provider, model)),
      500,
      'the catalog refresh',
    )
  } finally {
    globalThis.fetch = original
  }
  return seen
}

test('a stale Claude catalog confirming the model sends the request before the refresh settles', async () => {
  const refresh = deferred<Response>()
  const catalogCalls: string[] = []
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokens(),
    discovery: true,
    catalogStore: staleCatalog([{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }]),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: (url) => {
      catalogCalls.push(String(url))
      return refresh.promise
    },
  })
  const route = routeFor(adapter)
  const served = await servedTurn(
    route,
    'claude',
    CLAUDE_MODEL,
    anthropicText(),
    CLAUDE_API_URL,
  )
  assert.equal(served.length, 1, 'the provider received the request')
  await waitUntil(() => catalogCalls.length === 1)
  assert.equal(
    catalogCalls.length,
    1,
    'the stale catalog refreshed in the background',
  )
})

test('a stale Codex catalog confirming the model sends the request before the refresh settles', async () => {
  const refresh = deferred<Response>()
  const catalogCalls: string[] = []
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokens(),
    discovery: true,
    catalogStore: staleCatalog([{ id: CODEX_MODEL, name: 'GPT-5.5' }]),
    fetchFn: (url) => {
      catalogCalls.push(String(url))
      return refresh.promise
    },
  })
  const route = new AccountPreferencesAdapter({
    provider: 'codex',
    adapter,
    settings: new ProviderSettingsStore(
      join(tmpdir(), 'request-preparation-noop.json'),
    ),
    accounts: async () => [{ key: 'acct', label: 'acct' }],
    pool: () => undefined,
  })
  const served = await servedTurn(
    route,
    'codex',
    CODEX_MODEL,
    codexText(),
    CODEX_API_URL,
  )
  assert.equal(served.length, 1, 'the provider received the request')
  await waitUntil(() => catalogCalls.length === 1)
  assert.equal(
    catalogCalls.length,
    1,
    'the stale catalog refreshed in the background',
  )
})

test('a cold catalog uses one bounded discovery instead of borrowing another answer', async () => {
  const catalogCalls: string[] = []
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokens(),
    discovery: true,
    catalogStore: memoryCatalog(),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: (url) => {
      catalogCalls.push(String(url))
      return Promise.resolve(
        Response.json({ data: [{ id: CLAUDE_MODEL, display_name: 'Opus' }] }),
      )
    },
  })
  const route = routeFor(adapter)
  const served = await servedTurn(
    route,
    'claude',
    CLAUDE_MODEL,
    anthropicText(),
    CLAUDE_API_URL,
  )
  assert.equal(served.length, 1)
  assert.equal(catalogCalls.length, 1, 'discovery runs once inside its bound')
})

test('a catalog that does not list the model still discovers it', async () => {
  const catalogCalls: string[] = []
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokens(),
    discovery: true,
    catalogStore: memoryCatalog({
      at: 1,
      models: [{ id: 'claude-older', name: 'Older' }],
    }),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: (url) => {
      catalogCalls.push(String(url))
      return Promise.resolve(
        Response.json({ data: [{ id: CLAUDE_MODEL, display_name: 'Opus' }] }),
      )
    },
  })
  const route = routeFor(adapter)
  await servedTurn(
    route,
    'claude',
    CLAUDE_MODEL,
    anthropicText(),
    CLAUDE_API_URL,
  )
  assert.equal(
    catalogCalls.length,
    1,
    'the unresolved model triggered discovery',
  )
})

test('one account catalog cannot confirm the model of another account', async () => {
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: new AccountTokenManager<ClaudeSession>({
      provider: 'claude',
      displayName: 'Test',
      makeOptions: () => ({
        preemptMs: 0,
        refresh: (current) => Promise.resolve(current),
        isPermanent: () => false,
      }),
      io: {
        list: () =>
          Promise.resolve([
            {
              key: 'first',
              session: {
                accessToken: 'at',
                refreshToken: 'rt',
                expiresAt: Date.now() + 3_600_000,
                scopes: 'scope',
              },
            },
            {
              key: 'second',
              session: {
                accessToken: 'at2',
                refreshToken: 'rt2',
                expiresAt: Date.now() + 3_600_000,
                scopes: 'scope',
              },
            },
          ]),
        get: (account) =>
          Promise.resolve({
            accessToken: account === 'second' ? 'at2' : 'at',
            refreshToken: account === 'second' ? 'rt2' : 'rt',
            expiresAt: Date.now() + 3_600_000,
            scopes: 'scope',
          }),
        save: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
    }),
    discovery: true,
    catalogStore: staleCatalog([{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }]),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => new Promise<Response>(() => undefined),
  })
  assert.equal(
    await adapter.confirmsOwnModel?.('claude', 'first', CLAUDE_MODEL),
    true,
  )
  assert.equal(
    await adapter.confirmsOwnModel?.('claude', 'second', CLAUDE_MODEL),
    false,
  )
})

test('an invalidated catalog cannot confirm a later request, but a fresh discovery can', async () => {
  let answer: () => Promise<Response> = () =>
    new Promise<Response>(() => undefined)
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokens(),
    discovery: true,
    catalogStore: staleCatalog([{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }]),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => answer(),
  })
  assert.equal(
    await adapter.confirmsOwnModel?.('claude', 'acct', CLAUDE_MODEL),
    true,
  )
  adapter.clearAccountCatalog()
  assert.equal(
    await adapter.confirmsOwnModel?.('claude', 'acct', CLAUDE_MODEL),
    false,
  )
  // A later discovery repopulates the catalog the request path reads.
  answer = () =>
    Promise.resolve(
      Response.json({ data: [{ id: CLAUDE_MODEL, display_name: 'Opus' }] }),
    )
  await adapter.listOwnModels('claude', 'acct')
  assert.equal(
    await adapter.confirmsOwnModel?.('claude', 'acct', CLAUDE_MODEL),
    true,
  )
})

test('concurrent request-path reads share one catalog refresh', async () => {
  const refresh = deferred<Response>()
  let calls = 0
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokens(),
    discovery: true,
    catalogStore: staleCatalog([{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }]),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => {
      calls += 1
      return refresh.promise
    },
  })
  const [first, second] = await Promise.all([
    adapter.confirmsOwnModel?.('claude', 'acct', CLAUDE_MODEL),
    adapter.confirmsOwnModel?.('claude', 'acct', CLAUDE_MODEL),
  ])
  assert.equal(first, true)
  assert.equal(second, true)
  await waitUntil(() => calls === 1)
  assert.equal(calls, 1, 'the in-flight refresh was joined, not restarted')
})
/** Claude accounts with distinct access tokens, for account-isolation tests. */
function claudeTokensFor(
  entries: { key: string; accessToken: string }[],
): AccountTokenManager<ClaudeSession> {
  const sessions = new Map<string, ClaudeSession>(
    entries.map((entry) => [
      entry.key,
      {
        accessToken: entry.accessToken,
        refreshToken: `${entry.key}-refresh`,
        expiresAt: Date.now() + 3_600_000,
        scopes: 'user:inference',
      },
    ]),
  )
  return new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (current) => Promise.resolve(current),
      isPermanent: () => false,
    }),
    io: {
      list: () =>
        Promise.resolve(
          [...sessions].map(([key, session]) => ({ key, session })),
        ),
      get: (account) =>
        Promise.resolve(
          account === undefined
            ? sessions.values().next().value
            : sessions.get(account),
        ),
      save: (account, session) => {
        sessions.set(account, session)
        return Promise.resolve()
      },
      remove: (account) => {
        sessions.delete(account)
        return Promise.resolve()
      },
    },
  })
}

/** One observed generation request: URL, headers, and parsed body. */
interface ObservedRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** Run one provider turn over a stubbed transport; returns what reached it. */
async function servedRequests(
  route: { stream(options: GenerateOptions): AsyncIterable<StreamChunk> },
  model: string,
  body: string,
  apiUrl: string,
  provider = 'claude',
): Promise<ObservedRequest[]> {
  const original = globalThis.fetch
  const requests: ObservedRequest[] = []
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    assert.equal(String(input), apiUrl)
    const headers: Record<string, string> = {}
    if (init?.headers !== undefined)
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
    requests.push({
      url: String(input),
      headers,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    })
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof globalThis.fetch
  try {
    await collect(
      route.stream(request(provider, model)),
      500,
      'the catalog refresh',
    )
  } finally {
    globalThis.fetch = original
  }
  return requests
}

test('Claude generation resolves capabilities from the selected account, not the default one', async () => {
  const heldDefault = deferred<Response>()
  let defaultCatalogCalls = 0
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokensFor([
      { key: 'default', accessToken: 'token-a' },
      { key: 'work', accessToken: 'token-b' },
    ]),
    discovery: true,
    // The default account's catalog is cold and its fetch never settles.
    catalogStore: memoryCatalog(),
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: (_url, init) => {
      const authorization = new Headers(init?.headers).get('authorization')
      if (authorization === 'Bearer token-a') {
        defaultCatalogCalls += 1
        return heldDefault.promise
      }
      return Promise.resolve(
        Response.json({
          data: [
            {
              id: CLAUDE_MODEL,
              display_name: 'Work Opus',
              max_tokens: 4242,
            },
          ],
        }),
      )
    },
  })
  // Warm the selected account from its own (responsive) discovery.
  await adapter.listOwnModels('claude', 'work')

  const settings = new ProviderSettingsStore(
    join(tmpdir(), 'request-preparation-independent.json'),
  )
  await settings.set('claude', {
    accounts: { work: { independentEntry: true } },
  })
  const route = new AccountPreferencesAdapter({
    provider: 'claude',
    adapter,
    settings,
    accounts: async () => [
      { key: 'default', label: 'default' },
      { key: 'work', label: 'work' },
    ],
    pool: () => undefined,
  })
  const served = await servedRequests(
    route,
    accountModelId('work', CLAUDE_MODEL),
    anthropicText(),
    CLAUDE_API_URL,
  )
  assert.equal(served.length, 1, 'the selected account received the request')
  assert.equal(served[0]!.headers.authorization, 'Bearer token-b')
  assert.equal(
    served[0]!.body.max_tokens,
    4242,
    "the request reflects the selected account's advertised limit",
  )
  assert.equal(
    defaultCatalogCalls,
    0,
    'the unrelated account was never asked for capabilities',
  )
  heldDefault.settle(Response.json({ data: [] }))
})

test('a background refresh retries auth and drops the snapshot after a confirmed rejection', async () => {
  let refreshes = 0
  let clears = 0
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: new AccountTokenManager<CodexSession>({
      provider: 'codex',
      displayName: 'Test',
      makeOptions: () => ({
        preemptMs: 0,
        refresh: (current) => {
          refreshes += 1
          return Promise.resolve(current)
        },
        isPermanent: () => false,
      }),
      io: {
        list: () =>
          Promise.resolve([
            {
              key: 'acct',
              session: {
                accessToken: 'at',
                refreshToken: 'rt',
                accountId: 'acc_test',
                expiresAt: Date.now() + 3_600_000,
              },
            },
          ]),
        get: () =>
          Promise.resolve({
            accessToken: 'at',
            refreshToken: 'rt',
            accountId: 'acc_test',
            expiresAt: Date.now() + 3_600_000,
          }),
        save: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
    }),
    discovery: true,
    catalogStore: {
      load: () =>
        Promise.resolve({
          at: 1,
          models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
        }),
      save: () => Promise.resolve(),
      clear: () => {
        clears += 1
        return Promise.resolve()
      },
    },
    fetchFn: () => Promise.resolve(new Response('', { status: 401 })),
  })
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'acct', CODEX_MODEL),
    true,
  )
  await waitUntil(() => clears === 1)
  assert.equal(
    refreshes,
    1,
    'the background refresh forced one credential refresh',
  )
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'acct', CODEX_MODEL),
    false,
    'a revoked snapshot no longer confirms eligibility',
  )
})

test('a fenced secondary account cannot reseed the snapshot its held clear left on disk', async () => {
  const clearHeld = deferred<void>()
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokensFor(['default', 'second']),
    discovery: true,
    catalogStore: memoryCatalog(),
    accountCatalogStore: () => ({
      // The old snapshot is still readable: its clear has not landed yet.
      load: () =>
        Promise.resolve({
          at: 1,
          models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
        }),
      save: () => Promise.resolve(),
      clear: () => clearHeld.promise,
    }),
    fetchFn: () => new Promise<Response>(() => undefined),
  })
  adapter.clearAccountCatalog('second')
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'second', CODEX_MODEL),
    false,
    'the fenced account waits for a fresh discovery',
  )
  clearHeld.settle()
})

test('a late refresh completion cannot republish an invalidated catalog', async () => {
  const late = deferred<Response>()
  const saves: unknown[] = []
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokens(),
    discovery: true,
    catalogStore: {
      load: () =>
        Promise.resolve({
          at: 1,
          models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
        }),
      save: (snapshot) => {
        saves.push(snapshot)
        return Promise.resolve()
      },
      clear: () => Promise.resolve(),
    },
    fetchFn: () => late.promise,
  })
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'acct', CODEX_MODEL),
    true,
  )
  // The account logs out while the refresh is in flight.
  adapter.clearAccountCatalog('acct')
  late.settle(
    Response.json({ models: [{ slug: CODEX_MODEL, display_name: 'GPT-5.5' }] }),
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(saves, [], 'the old generation never wrote its result')
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'acct', CODEX_MODEL),
    false,
    'the invalidated snapshot did not come back',
  )
})

test('a request read settles its deadline, releases the slot, and discards the abandoned reply', async () => {
  const cache = new ModelCatalogCache<DiscoveredModel>()
  const first = deferred<DiscoveredModel[]>()
  const started = Date.now()
  assert.equal(
    await cache.request(() => first.promise, { timeoutMs: 25 }),
    undefined,
    'the cold read gave up inside its bound',
  )
  assert.ok(Date.now() - started < 500, 'the deadline is a real settle bound')
  // The released slot accepts a new refresh.
  const models = await cache.request(
    () => Promise.resolve([{ id: 'new', name: 'New' }]),
    { timeoutMs: 500 },
  )
  assert.deepEqual(
    models?.map((model) => model.id),
    ['new'],
  )
  // The abandoned attempt's late reply must not overwrite it.
  first.settle([{ id: 'old', name: 'Old' }])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(
    cache.lastKnown()?.map((model) => model.id),
    ['new'],
  )
})

test('a failed cold discovery carries its fallback instead of a second unbounded fetch', async () => {
  let calls = 0
  const held = deferred<Response>()
  const adapter = new ClaudeAdapter({
    models: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokens(),
    discovery: true,
    catalogStore: memoryCatalog(),
    discoveryTimeoutMs: 50,
    serveCliVersion: (): string => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => {
      calls += 1
      return calls === 1
        ? Promise.resolve(new Response('', { status: 503 }))
        : held.promise
    },
  })
  const route = new AccountPreferencesAdapter({
    provider: 'claude',
    adapter,
    settings: new ProviderSettingsStore(
      join(tmpdir(), 'request-preparation-fallback.json'),
    ),
    accounts: async () => [{ key: 'acct', label: 'acct' }],
    pool: () => undefined,
    discoveryTimeoutMs: 50,
  })
  const served = await servedRequests(
    route,
    CLAUDE_MODEL,
    anthropicText(),
    CLAUDE_API_URL,
  )
  assert.equal(served.length, 1, 'the request completed on the fallback')
  assert.equal(calls, 1, 'the fallback carried instead of asking again')
})

test('a held Codex discovery stays inside the request bound', async () => {
  let calls = 0
  const held = deferred<Response>()
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokens(),
    discovery: true,
    catalogStore: memoryCatalog(),
    discoveryTimeoutMs: 40,
    fetchFn: () => {
      calls += 1
      return held.promise
    },
  })
  const started = Date.now()
  // Capability resolution reads the catalog on the request path: with nothing
  // known it stays inside the bound instead of waiting on the endpoint.
  const resolved = await adapter.resolveOwnModel('codex', CODEX_MODEL, 'acct')
  assert.ok(Date.now() - started < 500, 'the read is bounded in real time')
  assert.equal(resolved.id, CODEX_MODEL)
  assert.ok(calls >= 1, 'the read did try the endpoint')
})

test('a transient refresh failure keeps the usable snapshot', async () => {
  let answer: () => Promise<Response> = () =>
    Promise.resolve(new Response('', { status: 503 }))
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokens(),
    discovery: true,
    catalogStore: {
      load: () =>
        Promise.resolve({
          at: 1,
          models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
        }),
      save: () => Promise.resolve(),
      clear: () => Promise.resolve(),
    },
    fetchFn: () => answer(),
  })
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'acct', CODEX_MODEL),
    true,
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'acct', CODEX_MODEL),
    true,
    'a transient failure does not discard usable evidence',
  )
  answer = () => new Promise<Response>(() => undefined)
})

test('a provider-wide invalidation fences an unopened persisted secondary catalog', async () => {
  let loads = 0
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokensFor(['default', 'second']),
    discovery: true,
    catalogStore: memoryCatalog(),
    accountCatalogStore: () => ({
      load: () => {
        loads += 1
        return Promise.resolve({
          at: 1,
          models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
        })
      },
      save: () => Promise.resolve(),
      // The store's clear may still be in flight when the cache opens.
      clear: () => Promise.resolve(),
    }),
    fetchFn: () => new Promise<Response>(() => undefined),
  })
  adapter.clearAccountCatalog()
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'second', CODEX_MODEL),
    false,
    'the unopened account may not seed the snapshot a reset cleared',
  )
  assert.equal(loads, 0, 'the fenced cache never read the stale file')
})

test('a listing that began before an invalidation cannot reopen the fence', async () => {
  const heldListing = deferred<Response>()
  const clearHeld = deferred<void>()
  let calls = 0
  let answer = (): Promise<Response> => {
    calls += 1
    return heldListing.promise
  }
  const adapter = new CodexAdapter({
    models: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: codexTokensFor(['default', 'second']),
    discovery: true,
    catalogStore: memoryCatalog(),
    accountCatalogStore: () => ({
      load: () =>
        Promise.resolve({
          at: 1,
          models: [{ id: 'old-model', name: 'Old' }],
        }),
      save: () => Promise.resolve(),
      clear: () => clearHeld.promise,
    }),
    fetchFn: () => answer(),
  })
  const listing = adapter.listOwnModels('codex', 'second')
  await waitUntil(() => calls === 1)
  // Invalidate while the explicit listing is in flight; the disk clear hangs.
  adapter.clearAccountCatalog('second')
  heldListing.settle(
    Response.json({ models: [{ slug: 'old-model', display_name: 'Old' }] }),
  )
  await listing
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'second', 'old-model'),
    false,
    'the delayed reply did not restore stale eligibility',
  )
  // Only a new successful fetch may reopen the fence.
  answer = () =>
    Promise.resolve(
      Response.json({ models: [{ slug: 'new-model', display_name: 'New' }] }),
    )
  await adapter.listOwnModels('codex', 'second')
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'second', 'new-model'),
    true,
    'a fresh discovery restores eligibility',
  )
  assert.equal(
    await adapter.confirmsOwnModel('codex', 'second', 'old-model'),
    false,
  )
  clearHeld.settle()
})
