/**
 * Virtual-provider integration test: Claude (see docs/testing.md).
 *
 * The whole Claude route runs against {@link installFakeClaude}'s virtual
 * backend — no credentials, no browser, no network. What is REAL in every
 * test below: the OAuthFlowManager (loopback callback server, state/PKCE
 * handling), the claudeFlow authorize-URL builder, the JSON token exchange
 * and refresh grants, the usage-limits classifier, the catalog discovery
 * parser, and ClaudeAdapter.stream() through the Anthropic SSE translator.
 *
 * Honest boundary: green here proves OUR side of the provider contract. It
 * cannot detect Anthropic changing their site — that is the manual
 * pre-release canary.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  MessageId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { OAuthFlowManager, type OAuthAttempt } from '../src/auth/oauth-flow.js'
import type { ClaudeSession } from '../src/auth/store.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import {
  AccountGroupsAdapter,
  accountRouteId,
} from '../src/providers/account-preferences.js'
import {
  CLAUDE_EXTRA_USAGE_REQUIRED,
  claudeExtraUsageMessage,
  pickerCatalogSignature,
} from '../src/providers/common.js'
import type { CatalogPersistence, FetchFn } from '../src/providers/common.js'
import { CatalogRefresher } from '../src/providers/catalog-refresher.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLAUDE_API_URL,
  CLAUDE_AUTHORIZE_URL,
  CLAUDE_CLI_FALLBACK_VERSION,
  CLAUDE_MODELS_URL,
  CLAUDE_TOKEN_URL,
  CLAUDE_USAGE_URL,
  ClaudeAdapter,
  claudeFlow,
  exchangeClaudeCode,
  fetchClaudeModels,
  fetchClaudeUsage,
  refreshClaude,
} from '../src/providers/claude.js'
import {
  FAKE_CLAUDE_IDENTITY,
  installFakeClaude,
  type FakeClaude,
} from './fakes/fake-claude.js'

const cliVersion = async (): Promise<string> => CLAUDE_CLI_FALLBACK_VERSION

/** Anthropic SSE carrying one tool_use block under the given wire name. */
function anthropicToolUseSse(name: string): string {
  const events: [string, Record<string, unknown>][] = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 8, output_tokens: 1 },
        },
      },
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu-1', name },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '"hello"}' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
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

interface VirtualLogin {
  fake: FakeClaude
  session: ClaudeSession
  attempt: OAuthAttempt
}

/**
 * Complete a full login against the virtual provider: real authorize URL,
 * simulated browser approval (manual 302 follow), real loopback callback,
 * real code exchange.
 */
async function virtualLogin(
  t: TestContext,
  options: Parameters<typeof installFakeClaude>[1] = {},
): Promise<VirtualLogin> {
  const fake = installFakeClaude(t, options)
  const flows = new OAuthFlowManager()
  const attempt = await flows.start('claude', claudeFlow)
  assert.ok(
    attempt.authorizeUrl.startsWith(`${CLAUDE_AUTHORIZE_URL}?`),
    'the real flow spec targets the real authorize host',
  )
  // Simulate the browser: follow the provider's 302 manually so the test —
  // not the fetch engine — observes the redirect target.
  const approval = await fetch(attempt.authorizeUrl, { redirect: 'manual' })
  assert.equal(approval.status, 302)
  const callbackUrl = approval.headers.get('location')
  assert.ok(callbackUrl !== null && /^http:\/\/localhost:/.test(callbackUrl))
  // The REAL loopback callback server validates state and serves the page.
  const callback = await fetch(callbackUrl)
  assert.equal(callback.status, 200)
  assert.match(await callback.text(), /Login successful/)
  const code = await attempt.waitCode()
  const session = await exchangeClaudeCode(
    code,
    attempt.pkce.verifier,
    attempt.redirectUri,
    attempt.state,
  )
  return { fake, session, attempt }
}

test('claude: full OAuth login flow against the virtual provider', async (t) => {
  const { fake, session, attempt } = await virtualLogin(t)
  assert.ok(
    fake.issuedCodes.size <= 1,
    'the issued code was consumed by the exchange',
  )
  assert.equal(session.emailAddress, FAKE_CLAUDE_IDENTITY.email)
  assert.equal(session.subscriptionType, FAKE_CLAUDE_IDENTITY.subscriptionType)
  assert.ok(session.accessToken.length > 0)
  assert.match(session.refreshToken, /^fake-claude-refresh-/)
  assert.ok(session.expiresAt > Date.now())

  // The exchange used the real JSON grant against the real token URL.
  const tokenCall = fake.calls.find((call) => call.url === CLAUDE_TOKEN_URL)
  assert.ok(tokenCall !== undefined)
  assert.equal(tokenCall.method, 'POST')
  assert.match(tokenCall.headers['content-type'] ?? '', /application\/json/)
  const body = JSON.parse(tokenCall.bodyText) as Record<string, unknown>
  assert.equal(body.grant_type, 'authorization_code')
  assert.equal(body.code_verifier, attempt.pkce.verifier)
  assert.equal(body.redirect_uri, attempt.redirectUri)
  assert.equal(body.state, attempt.state)
})

test('claude: forged callback state is rejected by the real callback server', async (t) => {
  installFakeClaude(t)
  const flows = new OAuthFlowManager()
  const attempt = await flows.start('claude', claudeFlow)
  const forged = new URL(attempt.redirectUri)
  forged.searchParams.set('code', 'attacker-code')
  forged.searchParams.set('state', 'wrong-state')
  const response = await fetch(forged.toString())
  assert.equal(response.status, 400)
  // The stray redirect must not settle — or kill — the real attempt.
  assert.ok(flows.isBusy('claude'))
  attempt.cancel()
  await assert.rejects(attempt.waitCode(), /login cancelled/)
})

test('claude: refresh rotates tokens and keeps identity', async (t) => {
  const { fake, session } = await virtualLogin(t)
  const refreshed = await refreshClaude(session)
  assert.notEqual(refreshed.accessToken, session.accessToken)
  // The virtual refresh omits refresh_token: the stored one must survive.
  assert.equal(refreshed.refreshToken, session.refreshToken)
  assert.equal(refreshed.emailAddress, FAKE_CLAUDE_IDENTITY.email)
  assert.equal(
    refreshed.subscriptionType,
    FAKE_CLAUDE_IDENTITY.subscriptionType,
  )

  const refreshCall = fake.calls.find(
    (call) =>
      call.url === CLAUDE_TOKEN_URL &&
      JSON.parse(call.bodyText).grant_type === 'refresh_token',
  )
  assert.ok(refreshCall !== undefined)
  const body = JSON.parse(refreshCall.bodyText) as Record<string, unknown>
  assert.equal(body.refresh_token, session.refreshToken)
  assert.equal(body.scope, session.scopes)
})

test('claude: usage limits array is classified into windows', async (t) => {
  const { fake, session } = await virtualLogin(t)
  const usage = await fetchClaudeUsage(
    session,
    undefined,
    undefined,
    cliVersion,
  )
  assert.equal(usage.supported, true)
  const windows = usage.windows ?? []
  assert.deepEqual(
    windows.map((w) => w.kind),
    ['session', 'weekly'],
  )
  assert.equal(windows[0].usedPercent, 35)
  assert.equal(windows[1].usedPercent, 12)
  assert.ok((windows[1].resetsAt ?? 0) > Date.now())

  const usageCall = fake.calls.find(
    (call) => call.url === `${CLAUDE_USAGE_URL}?cedar_ember=1`,
  )
  assert.ok(usageCall !== undefined)
  assert.equal(
    usageCall.headers['authorization'],
    `Bearer ${session.accessToken}`,
  )
  assert.match(usageCall.headers['user-agent'] ?? '', /claude/)
})

test('claude: catalog discovery parses capabilities and ceilings', async (t) => {
  const { fake, session } = await virtualLogin(t)
  const models = await fetchClaudeModels(
    session,
    undefined,
    undefined,
    cliVersion,
  )
  assert.deepEqual(
    models.map((m) => m.id),
    ['claude-opus-4-6', 'claude-sonnet-4-6'],
  )
  assert.equal(models[0].name, 'Claude Opus 4.6')
  assert.equal(models[0].contextWindow, 200_000)
  assert.equal(models[0].maxOutputTokens, 32_000)
  assert.equal(models[0].thinkingType, 'enabled')
  assert.deepEqual(
    models[0].reasoning?.efforts.map((e) => e.id),
    ['medium', 'high'],
  )

  const modelsCall = fake.calls.find((call) =>
    call.url.startsWith(CLAUDE_MODELS_URL),
  )
  assert.ok(modelsCall !== undefined)
  assert.equal(
    modelsCall.headers['authorization'],
    `Bearer ${session.accessToken}`,
  )
})

test('claude: a model run streams text through the real adapter', async (t) => {
  const { fake, session } = await virtualLogin(t)
  const tokens = new AccountTokenManager({
    provider: 'claude',
    displayName: 'Virtual Claude',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: async () => session,
      isPermanent: () => false,
    }),
    io: {
      list: async () => [{ key: 'acct', session }],
      get: async () => session,
      save: async () => {},
      remove: async () => {},
    },
  })
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    tokens,
    discovery: false,
    streamIdleTimeoutMs: 5000,
  })
  const options: GenerateOptions = {
    provider: 'claude',
    model: 'claude-opus-4-6',
    sessionId: 'virtual-run' as NonNullable<GenerateOptions['sessionId']>,
    messages: [
      {
        id: MessageId('user'),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'hello' }],
      },
    ],
  }
  let text = ''
  let finish: unknown
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(text, 'Hello, world!')
  assert.deepEqual(finish, { kind: 'stop' })

  const apiCall = fake.calls.find((call) => call.url === CLAUDE_API_URL)
  assert.ok(apiCall !== undefined)
  assert.equal(apiCall.method, 'POST')
  assert.equal(
    apiCall.headers['authorization'],
    `Bearer ${session.accessToken}`,
  )
  const body = JSON.parse(apiCall.bodyText) as Record<string, unknown>
  assert.equal(body.model, 'claude-opus-4-6')
  assert.equal(body.stream, true)
})

test('claude: mcp_ tools travel aliased and calls return under the host name', async (t) => {
  const { fake, session } = await virtualLogin(t, {
    apiResponse: () =>
      new Response(anthropicToolUseSse('dsh_mcp_search_tools'), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  })
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    tokens: claudeTokensFor(session),
    discovery: false,
    streamIdleTimeoutMs: 5000,
  })
  const tools = [
    {
      name: 'mcp_search_tools',
      description: 'host tool',
      parameters: { type: 'object' },
    },
    { name: 'bash', description: 'shell', parameters: { type: 'object' } },
  ]
  const userMessage = {
    id: MessageId('user'),
    role: 'user' as const,
    source: { kind: 'user' as const },
    content: [{ type: 'text' as const, text: 'find it' }],
  }
  const first: StreamChunk[] = []
  for await (const chunk of adapter.stream({
    provider: 'claude',
    model: 'claude-opus-4-6',
    messages: [userMessage],
    tools,
  }))
    first.push(chunk)

  const apiCalls = () =>
    fake.calls.filter((call) => call.url === CLAUDE_API_URL)
  const firstBody = JSON.parse(apiCalls()[0]?.bodyText ?? '{}') as {
    tools?: { name: string }[]
  }
  const sentNames = (firstBody.tools ?? []).map((tool) => tool.name)
  assert.deepEqual(sentNames, ['bash', 'dsh_mcp_search_tools'])
  assert.ok(sentNames.every((name) => !name.startsWith('mcp_')))

  // The fake answers with the alias; the host must see the registered name in
  // every chunk and in the assembled call.
  const deltas = first.filter(
    (chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> =>
      chunk.type === 'tool-call-delta',
  )
  assert.ok(deltas.length > 0)
  assert.ok(deltas.every((chunk) => chunk.name === 'mcp_search_tools'))
  const finalCalls = first.flatMap((chunk) =>
    chunk.type === 'block-end' && chunk.block.type === 'tool-call'
      ? [chunk.block]
      : [],
  )
  assert.equal(finalCalls.length, 1)
  const call = finalCalls[0]
  assert.ok(call !== undefined)

  // The next turn replays the host call name and the request aliases it.
  const history: GenerateOptions['messages'] = [
    userMessage,
    {
      id: MessageId('assistant'),
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        },
      ],
      source: { kind: 'model', provider: 'claude', model: 'claude-opus-4-6' },
    },
    {
      id: MessageId('tool'),
      role: 'tool',
      toolCallId: call.id,
      content: [{ type: 'text', text: 'found' }],
      source: { kind: 'tool', callId: call.id },
    },
  ]
  for await (const _ of adapter.stream({
    provider: 'claude',
    model: 'claude-opus-4-6',
    messages: history,
    tools,
  })) {
    /* drain */
  }
  const secondBody = JSON.parse(apiCalls()[1]?.bodyText ?? '{}') as {
    messages?: { role: string; content: Record<string, unknown>[] }[]
  }
  const toolUse = secondBody.messages
    ?.flatMap((message) => message.content)
    .find((block) => block.type === 'tool_use')
  assert.equal(toolUse?.name, 'dsh_mcp_search_tools')
})

test('claude: a colliding alias is skipped without duplicating a sent name', async (t) => {
  const { fake, session } = await virtualLogin(t)
  const warnings: string[] = []
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    tokens: claudeTokensFor(session),
    discovery: false,
    streamIdleTimeoutMs: 5000,
    onWarn: (message) => warnings.push(message),
  })
  for await (const _ of adapter.stream({
    provider: 'claude',
    model: 'claude-opus-4-6',
    messages: [
      {
        id: MessageId('user'),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'hello' }],
      },
    ],
    tools: [
      {
        name: 'mcp_x',
        description: 'host tool',
        parameters: { type: 'object' },
      },
      {
        name: 'dsh_mcp_x',
        description: 'host tool',
        parameters: { type: 'object' },
      },
    ],
  })) {
    /* drain */
  }
  const apiCall = fake.calls.find((call) => call.url === CLAUDE_API_URL)
  const body = JSON.parse(apiCall?.bodyText ?? '{}') as {
    tools?: { name: string }[]
  }
  const sent = (body.tools ?? []).map((tool) => tool.name)
  assert.deepEqual(sent, ['dsh_mcp_x', 'mcp_x'])
  assert.equal(new Set(sent).size, sent.length)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /mcp_x/)
  assert.match(warnings[0] ?? '', /dsh_mcp_x/)
  assert.ok(!warnings[0]?.includes(session.accessToken))
})

test('claude: a collision warning is reported once per distinct skipped name', async (t) => {
  const { session } = await virtualLogin(t)
  const warnings: string[] = []
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    tokens: claudeTokensFor(session),
    discovery: false,
    streamIdleTimeoutMs: 5000,
    onWarn: (message) => warnings.push(message),
  })
  const callWith = async (names: string[]): Promise<void> => {
    for await (const _ of adapter.stream({
      provider: 'claude',
      model: 'claude-opus-4-6',
      messages: [
        {
          id: MessageId('user'),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'hello' }],
        },
      ],
      tools: names.map((name) => ({
        name,
        description: 'host tool',
        parameters: { type: 'object' },
      })),
    })) {
      /* drain */
    }
  }
  await callWith(['mcp_x', 'dsh_mcp_x'])
  await callWith(['mcp_x', 'dsh_mcp_x'])
  assert.equal(warnings.length, 1, 'the same collision warns only once')
  assert.match(warnings[0] ?? '', /mcp_x/)

  await callWith(['mcp_y', 'dsh_mcp_y'])
  assert.equal(warnings.length, 2, 'a different collision warns again')
  assert.match(warnings[1] ?? '', /mcp_y/)
  assert.ok(!warnings[1]?.includes(session.accessToken))
})

test('claude: a 401 retry resends the same aliased body and restores the call', async (t) => {
  let apiResponses = 0
  const { fake, session } = await virtualLogin(t, {
    apiResponse: () => {
      apiResponses += 1
      if (apiResponses === 1) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'authentication_error',
              message: 'expired token',
            },
          }),
          {
            status: 401,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response(anthropicToolUseSse('dsh_mcp_search_tools'), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    tokens: claudeTokensFor(session),
    discovery: false,
    streamIdleTimeoutMs: 5000,
  })
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream({
    provider: 'claude',
    model: 'claude-opus-4-6',
    messages: [
      {
        id: MessageId('user'),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'find it' }],
      },
    ],
    tools: [
      {
        name: 'mcp_search_tools',
        description: 'host tool',
        parameters: { type: 'object' },
      },
      { name: 'bash', description: 'shell', parameters: { type: 'object' } },
    ],
  })) {
    chunks.push(chunk)
  }
  assert.equal(apiResponses, 2, 'the 401 is retried once')
  const apiCalls = fake.calls.filter((call) => call.url === CLAUDE_API_URL)
  assert.equal(apiCalls.length, 2)
  const firstBody = apiCalls[0]?.bodyText ?? ''
  const retryBody = apiCalls[1]?.bodyText ?? ''
  assert.equal(retryBody, firstBody, 'the retry sends the same aliased body')
  const sentBody = JSON.parse(retryBody) as { tools?: { name: string }[] }
  const sentNames = (sentBody.tools ?? []).map((tool) => tool.name)
  assert.deepEqual(sentNames, ['bash', 'dsh_mcp_search_tools'])
  assert.ok(sentNames.every((name) => !name.startsWith('mcp_')))

  const deltas = chunks.filter(
    (chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> =>
      chunk.type === 'tool-call-delta',
  )
  assert.ok(deltas.length > 0)
  assert.ok(deltas.every((chunk) => chunk.name === 'mcp_search_tools'))
  const finalCalls = chunks.flatMap((chunk) =>
    chunk.type === 'block-end' && chunk.block.type === 'tool-call'
      ? [chunk.block]
      : [],
  )
  assert.deepEqual(
    finalCalls.map((call) => call.name),
    ['mcp_search_tools'],
  )
})

test('claude: the enterprise budget shape reads through the virtual provider', async (t) => {
  // A seat metered by a dollar ceiling reports no plan bucket at all; the same
  // fixture answers that shape so the reader runs end to end, not only against
  // a hand-built payload.
  const { session } = await virtualLogin(t, {
    usage: () => ({
      five_hour: null,
      seven_day: null,
      seven_day_oauth_apps: null,
      limits: [],
      extra_usage: {
        is_enabled: true,
        monthly_limit: 60000,
        used_credits: 60021,
        utilization: 100,
        currency: 'USD',
        decimal_places: 2,
      },
      spend: {
        used: { amount_minor: 60021, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 60000, currency: 'USD', exponent: 2 },
        percent: 100,
        enabled: true,
      },
    }),
  })
  const reading = await fetchClaudeUsage(
    session,
    undefined,
    undefined,
    cliVersion,
  )
  assert.deepEqual(
    reading.windows?.map((window) => [window.kind, window.scope]),
    [['other', 'Extra usage']],
  )
  assert.equal(reading.windows?.[0]?.usedAmount, 60021)
  assert.equal(reading.windows?.[0]?.currency, 'USD')
  assert.equal(reading.planWindowsAbsent, true)
})

function claudeTokensFor(session: ClaudeSession, key = 'acct') {
  return new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test Claude',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: async () => session,
      isPermanent: () => false,
    }),
    io: {
      list: async () => [{ key, session }],
      get: async () => session,
      save: async () => undefined,
      remove: async () => undefined,
    },
  })
}

test('claude: extra-usage rejection names the account and hides provider text', async (t) => {
  const { session } = await virtualLogin(t)
  const previous = globalThis.fetch
  const body = JSON.stringify({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message:
        'Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going. SHORT_SECRET!',
    },
  })
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(body, {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const adapter = new ClaudeAdapter({
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      tokens: claudeTokensFor(session),
      discovery: false,
      streamIdleTimeoutMs: 5000,
    })
    const settings = new ProviderSettingsStore(
      `${process.env.DSH_HOME ?? '/tmp'}/extra-usage-settings.json`,
    )
    const route = new AccountGroupsAdapter({
      provider: 'claude',
      adapter,
      settings,
      accounts: async () => [{ key: 'acct', label: 'acct@example.com' }],
      defaultAccount: async () => 'acct',
      pool: () => undefined,
    })
    await settings.set('claude', { accounts: { acct: { alias: 'Work' } } })
    await route.refreshRoutes()
    await assert.rejects(
      (async () => {
        for await (const _ of route.stream({
          provider: 'claude',
          model: 'claude-opus-4-6',
          messages: [],
        })) {
          /* collect */
        }
      })(),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        const failure = error as Error & {
          code?: string
          cause?: unknown
          failure?: { status?: number }
        }
        assert.equal(failure.code, CLAUDE_EXTRA_USAGE_REQUIRED)
        assert.equal(failure.failure?.status, 400)
        assert.match(error.message, /Work/)
        assert.match(error.message, /claude\.ai\/settings\/usage/)
        assert.doesNotMatch(error.message, /SHORT_SECRET|Third-party/)
        assert.equal(error.cause, undefined)
        return true
      },
    )
    assert.equal(calls, 1, 'the rejected request is not retried')
  } finally {
    globalThis.fetch = previous
  }
})

test('claude: a rejection despite aliased tool names keeps the extra-usage failure', async (t) => {
  const { session } = await virtualLogin(t)
  const previous = globalThis.fetch
  const body = JSON.stringify({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message:
        'Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going. SHORT_SECRET!',
    },
  })
  let calls = 0
  let sentBody = ''
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    calls += 1
    sentBody = typeof init?.body === 'string' ? init.body : ''
    return new Response(body, {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const adapter = new ClaudeAdapter({
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      tokens: claudeTokensFor(session),
      discovery: false,
      streamIdleTimeoutMs: 5000,
    })
    await assert.rejects(
      (async () => {
        for await (const _ of adapter.stream({
          provider: 'claude',
          model: 'claude-opus-4-6',
          messages: [
            {
              id: MessageId('user'),
              role: 'user',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'hi' }],
            },
          ],
          tools: [
            {
              name: 'mcp_search_tools',
              description: 'host tool',
              parameters: { type: 'object' },
            },
          ],
        })) {
          /* collect */
        }
      })(),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        const failure = error as Error & {
          code?: string
          cause?: unknown
          failure?: { status?: number }
        }
        assert.equal(failure.code, CLAUDE_EXTRA_USAGE_REQUIRED)
        assert.equal(failure.failure?.status, 400)
        assert.equal(
          error.message,
          claudeExtraUsageMessage(FAKE_CLAUDE_IDENTITY.email),
        )
        assert.doesNotMatch(error.message, /SHORT_SECRET|Third-party/)
        assert.equal(error.cause, undefined)
        return true
      },
    )
    assert.equal(calls, 1, 'the rejected request is not retried')
    const sent = JSON.parse(sentBody) as { tools?: { name: string }[] }
    assert.deepEqual(
      (sent.tools ?? []).map((tool) => tool.name),
      ['dsh_mcp_search_tools'],
      'the rejected request already carried the alias',
    )
  } finally {
    globalThis.fetch = previous
  }
})

test('claude: a stale snapshot proceeds without waiting for discovery', async () => {
  const store: CatalogPersistence = {
    load: () =>
      Promise.resolve({
        at: 1,
        models: [{ id: 'claude-stale', name: 'Claude Stale' }],
      }),
    save: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  }
  const held = new Promise<Response>(() => undefined)
  let listingCalls = 0
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-5', name: 'Claude Opus 4.5' }],
    tokens: claudeTokensFor({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 3_600_000,
      scopes: 'scope',
    }),
    discovery: true,
    streamIdleTimeoutMs: 1000,
    catalogStore: store,
    serveCliVersion: () => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => {
      listingCalls += 1
      return held
    },
  })
  const started = Date.now()
  const listed = await adapter.listOwnModels('claude', 'acct')
  assert.deepEqual(
    listed.map((model) => model.id),
    ['claude-stale'],
  )
  assert.equal(listingCalls, 0, 'the listing started no discovery read')
  const resolved = await adapter.resolveModel('claude', 'claude-stale')
  assert.equal(resolved.id, 'claude-stale')
  assert.ok(Date.now() - started < 500, 'neither read waited on the provider')
})

test('claude: a late refresh after sign-out never republishes the catalog', async () => {
  const snapshots: unknown[] = []
  const store: CatalogPersistence = {
    load: () =>
      Promise.resolve({
        at: 1,
        models: [{ id: 'claude-old', name: 'Claude Old' }],
      }),
    save: (snapshot) => {
      snapshots.push(snapshot)
      return Promise.resolve()
    },
    clear: () => Promise.resolve(),
  }
  let finish: (response: Response) => void = () => undefined
  const late = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-5', name: 'Claude Opus 4.5' }],
    tokens: claudeTokensFor({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 3_600_000,
      scopes: 'scope',
    }),
    discovery: true,
    streamIdleTimeoutMs: 1000,
    catalogStore: store,
    serveCliVersion: () => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => late,
  })
  assert.equal(
    await adapter.confirmsOwnModel('claude', 'acct', 'claude-old'),
    true,
  )
  adapter.clearAccountCatalog('acct', { remove: true })
  finish(
    Response.json({
      data: [{ id: 'claude-old', display_name: 'Claude Old' }],
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(snapshots, [], 'the late reply wrote nothing')
  assert.equal(
    await adapter.confirmsOwnModel('claude', 'acct', 'claude-old'),
    false,
    'the signed-out catalog did not come back',
  )
})

test('claude: two accounts list both stored groups offline and refresh in the background', async () => {
  const sessions = new Map<string, ClaudeSession>([
    [
      'first',
      {
        accessToken: 'at-first',
        refreshToken: 'rt-first',
        expiresAt: Date.now() + 3_600_000,
        scopes: 'scope',
        emailAddress: 'first@example.invalid',
      },
    ],
    [
      'second',
      {
        accessToken: 'at-second',
        refreshToken: 'rt-second',
        expiresAt: Date.now() + 3_600_000,
        scopes: 'scope',
        emailAddress: 'second@example.invalid',
      },
    ],
  ])
  const tokens = new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test Claude',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: async (value) => value,
      isPermanent: () => false,
    }),
    io: {
      list: async () =>
        [...sessions].map(([key, session]) => ({ key, session })),
      get: async (key) =>
        key === undefined ? sessions.get('first') : sessions.get(key),
      save: async () => undefined,
      remove: async () => undefined,
    },
  })
  const { mkdtemp, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'claude-two-account-'))
  const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
  const defaultStore: CatalogPersistence = {
    load: () =>
      Promise.resolve({
        at: Date.now(),
        models: [{ id: 'claude-default-old', name: 'Default Old' }],
      }),
    save: async () => {},
    clear: async () => {},
  }
  const secondStore: CatalogPersistence = {
    load: () =>
      Promise.resolve({
        at: Date.now(),
        models: [{ id: 'claude-second-old', name: 'Second Old' }],
      }),
    save: async () => {},
    clear: async () => {},
  }
  let online = false
  const fetchFn = ((_input: unknown, init?: RequestInit) => {
    if (!online) return Promise.reject(new Error('offline'))
    const token = String(
      (init?.headers as Record<string, string> | undefined)?.authorization ??
        '',
    ).replace(/^Bearer /, '')
    const id =
      token === 'at-second' ? 'claude-second-new' : 'claude-default-new'
    return Promise.resolve(Response.json({ data: [{ id, display_name: id }] }))
  }) as FetchFn
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-builtin', name: 'Claude Builtin' }],
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: true,
    catalogStore: defaultStore,
    accountCatalogStore: (account) =>
      account === 'second' ? secondStore : defaultStore,
    resolveCliVersion: async () => '2.1.1',
    serveCliVersion: () => '2.1.1',
    fetchFn,
  })
  const route = new AccountGroupsAdapter({
    provider: 'claude',
    adapter,
    settings,
    accounts: async () => [
      { key: 'first', label: 'first@example.invalid' },
      { key: 'second', label: 'second@example.invalid' },
    ],
    defaultAccount: async () => 'first',
    pool: () => undefined,
  })
  const secondRoute = accountRouteId('claude', 'second')
  assert.deepEqual(await route.refreshRoutes(), ['claude', secondRoute])
  try {
    assert.deepEqual(
      (await route.listModels('claude')).map((model) => model.id),
      ['claude-default-old'],
    )
    assert.deepEqual(
      (await route.listModels(secondRoute)).map((model) => model.id),
      ['claude-second-old'],
      'the restarted account lists its stored catalog with the network blocked',
    )
    const refresher = new CatalogRefresher({ random: () => 0.5 })
    refresher.addSource('claude', {
      targets: async () => {
        const entries = await tokens.list()
        return entries.map(({ key }) => ({
          provider: 'claude',
          account: key,
          hasCatalog: async () =>
            (await adapter.lastKnownOwnModels('claude', key)) !== undefined,
          refresh: async () => {
            await adapter.refreshOwnModels('claude', key)
          },
          pickerSignature: async () =>
            pickerCatalogSignature(
              await adapter.lastKnownOwnModels('claude', key),
            ),
          onCatalogChanged: () => {
            void route.refreshRoutes()
          },
        }))
      },
    })
    await refresher.start()
    online = true
    await refresher.refresh('claude', 'first')
    await refresher.refresh('claude', 'second')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(
      (await route.listModels('claude')).map((model) => model.id),
      ['claude-default-new'],
    )
    assert.deepEqual(
      (await route.listModels(secondRoute)).map((model) => model.id),
      ['claude-second-new'],
      'the returning network refreshes both stored catalogs in the background',
    )
    refresher.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('claude: a refresh superseded without removal does not store its stale result', async () => {
  const saves: unknown[] = []
  const store: CatalogPersistence = {
    load: () =>
      Promise.resolve({
        at: 1,
        models: [{ id: 'claude-old', name: 'Claude Old' }],
      }),
    save: (snapshot) => {
      saves.push(snapshot)
      return Promise.resolve()
    },
    clear: () => Promise.resolve(),
  }
  let started: () => void = () => undefined
  const began = new Promise<void>((resolve) => {
    started = resolve
  })
  let finish: (response: Response) => void = () => undefined
  const late = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-4-5', name: 'Claude Opus 4.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: claudeTokensFor({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 3_600_000,
      scopes: 'scope',
    }),
    discovery: true,
    catalogStore: store,
    serveCliVersion: () => CLAUDE_CLI_FALLBACK_VERSION,
    fetchFn: () => {
      started()
      return late
    },
  })
  // Seed the known snapshot before the refresh starts.
  assert.deepEqual(
    (await adapter.listOwnModels('claude', 'acct')).map((model) => model.id),
    ['claude-old'],
  )
  const refreshing = adapter.refreshOwnModels('claude', 'acct')
  await began
  // A credential change without removal supersedes the in-flight read but
  // keeps the previous snapshot serving.
  adapter.clearAccountCatalog('acct')
  finish(
    Response.json({
      data: [{ id: 'claude-stale', display_name: 'Claude Stale' }],
    }),
  )
  await refreshing
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(saves, [], 'the superseded reply stored nothing')
  assert.deepEqual(
    (await adapter.listOwnModels('claude', 'acct')).map((model) => model.id),
    ['claude-old'],
    'the previous snapshot stays in use after the supersede',
  )
})
