/**
 * Request preparation through the real DSH agent loop: a local tool result
 * must reach the provider while catalog refresh (and, for Claude, CLI version
 * discovery) is still pending. The provider transports are fetch/gateway
 * stubs; the adapters, account route, catalog caches, and loop are real.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ProviderId } from '../src/auth/store.js'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import type { AgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { saveAccountSession } from '../src/auth/store.js'
import {
  CLAUDE_API_URL,
  CLAUDE_CLI_FALLBACK_VERSION,
  CLAUDE_MODELS_URL,
  CLAUDE_USAGE_URL,
  claudeCliUserAgent,
} from '../src/providers/claude.js'
import { CLAUDE_CLI_VERSION_URL } from '../src/providers/claude-cli-version.js'
import {
  CODEX_API_URL,
  CODEX_MODELS_URL,
  CODEX_USAGE_URL,
} from '../src/providers/codex.js'
import { CODEX_VERSION_URL } from '../src/providers/codex-client-version.js'
import { modelsFilePath } from '../src/providers/catalog-store.js'
import { CursorAdapter } from '../src/providers/cursor/adapter.js'
import type {
  CursorAgent,
  CursorAgentOptions,
  CursorGateway,
  CursorRun,
} from '../src/providers/cursor/runtime.js'
import type { CursorCatalogModel } from '../src/providers/cursor/catalog.js'
import type { CatalogPersistence } from '../src/providers/common.js'
import { memoryTierStore } from './cursor-test-helpers.js'
import * as plugin from '../src/index.js'

const CLAUDE_MODEL = 'claude-opus-5-5'
const CODEX_MODEL = 'gpt-5-5'
const CURSOR_MODEL = 'claude-sonnet-5-5'
const LEARNED_VERSION = '2.1.999'

/** What a Cursor custom tool resolves with once DSH answers the call. */
interface CursorAgentToolResult {
  content: { type: string; text?: string }[]
  isError: boolean
}

/** A promise another step settles on purpose. */
function deferred<T>(): { promise: Promise<T>; settle(value: T): void } {
  let settle!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    settle = resolve
  })
  return { promise, settle }
}

/** Wait for a promise, failing with the environment's own words when it stalls. */
async function deadline<T>(
  work: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not finish in ${ms}ms`)),
      ms,
    )
  })
  try {
    return await Promise.race([work, expiry])
  } finally {
    clearTimeout(timer)
  }
}

/** Poll until a background step lands, so an assertion never races its microtasks. */
async function waitUntil(predicate: () => boolean, ms = 1000): Promise<void> {
  const deadlineAt = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadlineAt)
      throw new Error('the background step never happened')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

interface Mounted {
  ctx: Context
  harness: AgentLoopTestHarness
}

/**
 * Mount the real loop prerequisites and the plugin itself in an isolated
 * DSH home, so the plugin's own catalog and auth paths are the ones under
 * test.
 */
async function mountPlugin(
  t: TestContext,
  providers: ProviderId[],
  options: { pool?: boolean } = {},
): Promise<Mounted> {
  const home = await mkdtemp(join(tmpdir(), 'request-preparation-loop-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    // A background write may still be landing: retry the cleanup instead of
    // failing the test on a directory that empties a moment later.
    await rm(home, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    })
  })
  await mountAgentLoopTestDependencies(ctx)
  // Pooled routing polls usage, which the metadata contract still awaits.
  // Tests that are not about the pool isolate the account route without it;
  // the pooled tests below mock responsive usage instead.
  await ctx.plugin(plugin, {
    providers,
    pool: { enabled: options.pool === true },
  })
  const harness = await mountAgentLoopTestHarness(ctx)
  return { ctx, harness }
}

/** Persist stale catalog snapshots, per provider and (optionally) per account. */
async function seedStaleCatalog(
  entries: Record<string, { id: string; name: string }[]>,
  accounts: Record<string, Record<string, { id: string; name: string }[]>> = {},
): Promise<void> {
  const path = modelsFilePath()
  await mkdir(join(path, '..'), { recursive: true })
  const store: Record<string, unknown> = {}
  for (const [provider, models] of Object.entries(entries))
    store[provider] = { at: 1, models }
  const sections: Record<string, unknown> = {}
  for (const [provider, byAccount] of Object.entries(accounts)) {
    sections[provider] = Object.fromEntries(
      Object.entries(byAccount).map(([account, models]) => [
        account,
        { at: 1, models },
      ]),
    )
  }
  if (Object.keys(sections).length > 0) store.accounts = sections
  await writeFile(path, JSON.stringify(store))
}

/**
 * Register one local tool the simulated model can call.
 *
 * The definition is written out rather than taken from a test fixture: the
 * fixture helper moved between supported DSH versions, while this shape is
 * the same in every version's tool contract.
 */
function registerEchoTool(ctx: Context): void {
  const definition: ToolDefinition = {
    name: 'echo',
    description: 'Echo one value back to the caller.',
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [
        { type: 'text', text: String((value as { text: string }).text) },
      ],
    },
    async execute(args) {
      const value = (args as { value?: unknown }).value
      return { text: `echo:${String(value)}` }
    },
  }
  ctx.tools.register(definition)
}

/** Anthropic SSE carrying one text block. */
function anthropicText(text: string): string {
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
        delta: { type: 'text_delta', text },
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

/** Anthropic SSE carrying one tool call. */
function anthropicToolCall(name: string, args: unknown): string {
  const events: [string, Record<string, unknown>][] = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_tool',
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
        content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) },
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

/** Responses SSE carrying one function call. */
function codexToolCall(name: string, args: unknown): string {
  const itemId = 'fc_1'
  const callId = 'call_1'
  const events: Record<string, unknown>[] = [
    {
      type: 'response.output_item.added',
      item: { type: 'function_call', id: itemId, call_id: callId, name },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      delta: JSON.stringify(args),
    },
    {
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        id: itemId,
        call_id: callId,
        name,
        arguments: JSON.stringify(args),
      },
    },
    {
      type: 'response.completed',
      response: { usage: { input_tokens: 10, output_tokens: 5 } },
    },
  ]
  return (
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') +
    'data: [DONE]\n\n'
  )
}

/** Responses SSE carrying one text part. */
function codexText(text: string): string {
  return (
    `data: ${JSON.stringify({
      type: 'response.output_text.delta',
      delta: text,
      item_id: 'm1',
      content_index: 0,
    })}\n\n` +
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5}}}\n\n' +
    'data: [DONE]\n\n'
  )
}

interface GenerationRequest {
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** Read the request headers and parsed body one transport observed. */
function observed(
  headers: Record<string, string>,
  bodyText: string,
): GenerationRequest {
  return { headers, body: JSON.parse(bodyText) as Record<string, unknown> }
}

function headerMap(init?: RequestInit): Record<string, string> {
  const headers: Record<string, string> = {}
  if (init?.headers !== undefined)
    new Headers(init.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
  return headers
}

test('Claude sends the tool result while catalog refresh and version lookup are held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['claude'])
  await saveAccountSession('claude', 'default', {
    accessToken: 'claude-token',
    refreshToken: 'claude-refresh',
    emailAddress: 'loop@example.invalid',
    expiresAt: Date.now() + 3_600_000,
    scopes: 'user:inference',
  })
  await seedStaleCatalog({
    claude: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
  })
  // Keep local CLI detection on its bundled fallback so the presented version
  // is the one discovery owns, not whatever this machine happens to install.
  const previousPath = process.env.PATH
  process.env.PATH = ''
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  })

  const catalogHeld = deferred<Response>()
  const versionHeld = deferred<Response>()
  const requests: GenerationRequest[] = []
  let catalogCalls = 0
  let versionCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === CLAUDE_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? anthropicToolCall('echo', { value: 'hi' })
            : anthropicText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url === CLAUDE_MODELS_URL) {
        catalogCalls += 1
        return catalogHeld.promise
      }
      if (url.startsWith(CLAUDE_CLI_VERSION_URL)) {
        versionCalls += 1
        return versionHeld.promise
      }
      throw new Error(`unexpected request: ${url}`)
    },
  )

  registerEchoTool(ctx)
  const agent = await harness.create('claude-loop' as never, {
    provider: 'claude',
    model: CLAUDE_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the Claude turn',
  )

  assert.equal(
    requests.length,
    2,
    'the tool result reached the provider before either refresh settled',
  )
  assert.equal(
    requests[1]!.headers.authorization,
    'Bearer claude-token',
    'the expected account served the request',
  )
  assert.equal(requests[1]!.body.model, CLAUDE_MODEL)
  assert.match(
    JSON.stringify(requests[1]!.body),
    /echo:hi/,
    'the tool result travelled with the request',
  )
  await waitUntil(() => versionCalls === 1)
  assert.equal(versionCalls, 1, 'the version lookup started behind the request')
  assert.equal(
    catalogCalls,
    0,
    'the catalog refresh is still queued behind the held version lookup',
  )
  assert.equal(
    requests[0]!.headers['user-agent'],
    claudeCliUserAgent(CLAUDE_CLI_FALLBACK_VERSION),
    'generation presented the bundled version while discovery was pending',
  )

  // Releasing the version lookup lets the background catalog refresh reach its
  // own barrier; the tool round trip above already preceded both.
  versionHeld.settle(Response.json({ version: LEARNED_VERSION }))
  await waitUntil(() => catalogCalls === 1)
  assert.equal(requests.length, 2, 'the tool round trip preceded the refresh')
  catalogHeld.settle(
    Response.json({ data: [{ id: CLAUDE_MODEL, display_name: 'Opus' }] }),
  )

  // A later request presents the version discovery learned.
  await deadline(
    (async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'again' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the follow-up Claude turn',
  )
  assert.equal(requests.length, 3)
  assert.equal(
    requests[2]!.headers['user-agent'],
    claudeCliUserAgent(LEARNED_VERSION),
    'the learned version reached a later request',
  )
})

test('Codex sends the tool result while its catalog refresh is held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['codex'])
  await saveAccountSession('codex', 'default', {
    accessToken: 'codex-token',
    refreshToken: 'codex-refresh',
    accountId: 'acc_loop',
    expiresAt: Date.now() + 3_600_000,
  })
  await seedStaleCatalog({
    codex: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
  })

  const catalogHeld = deferred<Response>()
  const requests: GenerationRequest[] = []
  let catalogCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === CODEX_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? codexToolCall('echo', { value: 'hi' })
            : codexText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.startsWith(CODEX_MODELS_URL)) {
        catalogCalls += 1
        return catalogHeld.promise
      }
      if (url.startsWith(CODEX_VERSION_URL)) {
        return Response.json({ version: '0.160.0' })
      }
      throw new Error(`unexpected request: ${url}`)
    },
  )

  registerEchoTool(ctx)
  const agent = await harness.create('codex-loop' as never, {
    provider: 'codex',
    model: CODEX_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the Codex turn',
  )

  assert.equal(
    requests.length,
    2,
    'the tool result reached the provider before the refresh settled',
  )
  assert.equal(requests[1]!.headers.authorization, 'Bearer codex-token')
  assert.equal(requests[1]!.headers['chatgpt-account-id'], 'acc_loop')
  assert.equal(requests[1]!.body.model, CODEX_MODEL)
  assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
  await waitUntil(() => catalogCalls === 1)
  assert.equal(
    catalogCalls,
    1,
    'the stale catalog refreshed behind the request',
  )
  catalogHeld.settle(
    Response.json({ models: [{ slug: CODEX_MODEL, display_name: 'GPT-5.5' }] }),
  )
})
test('Cursor, the unchanged control, delivers the tool result to the live run while its catalog refresh is held', async (t) => {
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx)

  const catalogHeld = deferred<CursorCatalogModel[]>()
  const sends: string[] = []
  let createOptions: CursorAgentOptions | undefined
  let catalogCalls = 0
  let execution: Promise<CursorAgentToolResult> | undefined
  let releaseRun!: () => void
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve
  })
  const run: CursorRun = {
    async *stream() {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'calling' }] },
      }
      await runGate
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'done' }] },
      }
    },
    async wait() {
      await runGate
      return { status: 'finished' }
    },
    async cancel() {
      releaseRun()
    },
  }
  const agent: CursorAgent = {
    async send(message) {
      sends.push(JSON.stringify(message))
      const tools = (
        createOptions as
          | {
              local?: {
                customTools?: Record<
                  string,
                  { execute: (args: unknown, ctx: unknown) => Promise<unknown> }
                >
              }
            }
          | undefined
      )?.local?.customTools
      if (sends.length === 1 && tools !== undefined) {
        for (const tool of Object.values(tools)) {
          execution = tool.execute(
            { value: 'hi' },
            {
              toolCallId: 'c1',
            },
          ) as Promise<CursorAgentToolResult>
          void execution.then(() => releaseRun())
        }
      }
      return run
    },
    close() {},
  }
  const gateway: CursorGateway = {
    async createAgent(options) {
      createOptions = options
      return agent
    },
    async deleteAgent() {},
    async listModels() {
      catalogCalls += 1
      return catalogHeld.promise
    },
  }
  // A stale catalog listing the model: the route's own reads answer from it.
  const seeded: CatalogPersistence<CursorCatalogModel> = {
    async load() {
      return { at: 1, models: [{ id: CURSOR_MODEL, displayName: 'Sonnet' }] }
    },
    async save() {},
    async clear() {},
  }
  const adapter = new CursorAdapter({
    gateway,
    apiKey: async () => 'crsr_test',
    cwd: () => tmpdir(),
    keyRef: 'CURSOR_API_KEY',
    prewarm: false,
    catalogPersistence: seeded,
    ...memoryTierStore(),
  })
  ctx.llm.registerAdapter(['cursor'], adapter)
  registerEchoTool(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const sessionAgent = await harness.create('cursor-loop' as never, {
    provider: 'cursor',
    model: CURSOR_MODEL,
  })
  await deadline(
    (async () => {
      sessionAgent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await sessionAgent.whenIdle()
    })(),
    5000,
    'the Cursor turn',
  )

  // The result continued the run already open: Cursor resumes its own stream
  // instead of opening a second one, so the transcript stays one conversation.
  assert.equal(sends.length, 1, 'the tool result continued the same live run')
  assert.ok(execution !== undefined, 'the run handed its tool call to DSH')
  const result = await deadline(execution!, 1000, 'the Cursor tool result')
  assert.equal(
    JSON.stringify(result),
    JSON.stringify({
      content: [{ type: 'text', text: 'echo:hi' }],
      isError: false,
    }),
    'the run received the tool result unchanged',
  )
  await waitUntil(() => catalogCalls === 1)
  assert.equal(catalogCalls, 1, 'the catalog refresh is held, not awaited')
  assert.match(
    JSON.stringify(sessionAgent.session.snapshotEvents()),
    /done/,
    'the run answered after the tool result',
  )
  catalogHeld.settle([])
})
/** One account's usage reading the pool can rank: `percent` used right now. */
function claudeUsage(percent: number): Response {
  return Response.json({
    limits: [
      {
        kind: 'session',
        percent,
        resets_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ],
  })
}

/** The Codex usage reading the pool ranks by. */
function codexUsage(percent: number): Response {
  return Response.json({
    rate_limit: {
      primary_window: {
        used_percent: percent,
        limit_window_seconds: 18_000,
        reset_after_seconds: 3_600,
      },
    },
  })
}

test('a default Claude pool sends the tool result while the stale catalog refresh is held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['claude'], { pool: true })
  await saveAccountSession('claude', 'default', {
    accessToken: 'token-a',
    refreshToken: 'claude-refresh-a',
    emailAddress: 'pool-a@example.invalid',
    expiresAt: Date.now() + 3_600_000,
    scopes: 'user:inference',
  })
  await seedStaleCatalog({
    claude: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
  })
  const catalogHeld = deferred<Response>()
  const requests: GenerationRequest[] = []
  let catalogCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === CLAUDE_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? anthropicToolCall('echo', { value: 'hi' })
            : anthropicText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url === CLAUDE_MODELS_URL) {
        catalogCalls += 1
        return catalogHeld.promise
      }
      if (url.startsWith(CLAUDE_USAGE_URL)) return claudeUsage(10)
      if (url.startsWith(CLAUDE_CLI_VERSION_URL))
        return Response.json({ version: LEARNED_VERSION })
      throw new Error(`unexpected request: ${url}`)
    },
  )
  registerEchoTool(ctx)
  const agent = await harness.create('claude-pool-one' as never, {
    provider: 'claude',
    model: CLAUDE_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the pooled Claude turn',
  )
  assert.equal(requests.length, 2, 'the tool result reached the provider')
  assert.equal(requests[1]!.headers.authorization, 'Bearer token-a')
  assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
  await waitUntil(() => catalogCalls >= 1)
  assert.ok(catalogCalls >= 1, 'the stale catalog refreshed behind the request')
})

test('a Claude pool honours quota and still sends while a catalog refresh is held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['claude'], { pool: true })
  await saveAccountSession('claude', 'default', {
    accessToken: 'token-a',
    refreshToken: 'claude-refresh-a',
    emailAddress: 'pool-a@example.invalid',
    expiresAt: Date.now() + 3_600_000,
    scopes: 'user:inference',
  })
  await saveAccountSession('claude', 'spare', {
    accessToken: 'token-b',
    refreshToken: 'claude-refresh-b',
    emailAddress: 'pool-b@example.invalid',
    expiresAt: Date.now() + 3_600_000,
    scopes: 'user:inference',
  })
  // The default account's catalog is stale evidence; the spare is discovered.
  await seedStaleCatalog({
    claude: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
  })
  const heldDefaultCatalog = deferred<Response>()
  const requests: GenerationRequest[] = []
  let defaultCatalogCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const authorization = headerMap(init).authorization
      if (url === CLAUDE_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? anthropicToolCall('echo', { value: 'hi' })
            : anthropicText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url === CLAUDE_MODELS_URL) {
        if (authorization === 'Bearer token-a') {
          defaultCatalogCalls += 1
          return heldDefaultCatalog.promise
        }
        return Response.json({
          data: [{ id: CLAUDE_MODEL, display_name: 'Claude Opus 5.5' }],
        })
      }
      if (url.startsWith(CLAUDE_USAGE_URL))
        return claudeUsage(authorization === 'Bearer token-a' ? 100 : 10)
      if (url.startsWith(CLAUDE_CLI_VERSION_URL))
        return Response.json({ version: LEARNED_VERSION })
      throw new Error(`unexpected request: ${url}`)
    },
  )
  registerEchoTool(ctx)
  const agent = await harness.create('claude-pool-two' as never, {
    provider: 'claude',
    model: CLAUDE_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the pooled Claude turn',
  )
  assert.equal(requests.length, 2, 'the tool result reached the provider')
  assert.ok(
    requests.every(
      (request) => request.headers.authorization === 'Bearer token-b',
    ),
    'the exhausted default account did not serve the request',
  )
  assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
  await waitUntil(() => defaultCatalogCalls >= 1)
  assert.ok(
    defaultCatalogCalls >= 1,
    'the held refresh belonged to the excluded account',
  )
})

test('a default Codex pool sends the tool result while the stale catalog refresh is held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['codex'], { pool: true })
  await saveAccountSession('codex', 'default', {
    accessToken: 'codex-token-a',
    refreshToken: 'codex-refresh-a',
    accountId: 'acc_default',
    expiresAt: Date.now() + 3_600_000,
  })
  await seedStaleCatalog({
    codex: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
  })
  const catalogHeld = deferred<Response>()
  const requests: GenerationRequest[] = []
  let catalogCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === CODEX_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? codexToolCall('echo', { value: 'hi' })
            : codexText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.startsWith(CODEX_MODELS_URL)) {
        catalogCalls += 1
        return catalogHeld.promise
      }
      if (url.startsWith(CODEX_USAGE_URL)) return codexUsage(10)
      if (url.startsWith(CODEX_VERSION_URL))
        return Response.json({ version: '0.160.0' })
      throw new Error(`unexpected request: ${url}`)
    },
  )
  registerEchoTool(ctx)
  const agent = await harness.create('codex-pool-one' as never, {
    provider: 'codex',
    model: CODEX_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the pooled Codex turn',
  )
  assert.equal(requests.length, 2, 'the tool result reached the provider')
  assert.equal(requests[1]!.headers.authorization, 'Bearer codex-token-a')
  assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
  await waitUntil(() => catalogCalls >= 1)
  assert.ok(catalogCalls >= 1, 'the stale catalog refreshed behind the request')
})

test('a Codex pool honours quota and still sends while a catalog refresh is held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['codex'], { pool: true })
  await saveAccountSession('codex', 'default', {
    accessToken: 'codex-token-a',
    refreshToken: 'codex-refresh-a',
    accountId: 'acc_default',
    expiresAt: Date.now() + 3_600_000,
  })
  await saveAccountSession('codex', 'spare', {
    accessToken: 'codex-token-b',
    refreshToken: 'codex-refresh-b',
    accountId: 'acc_second',
    expiresAt: Date.now() + 3_600_000,
  })
  await seedStaleCatalog(
    { codex: [{ id: CODEX_MODEL, name: 'GPT-5.5' }] },
    { codex: { acc_second: [{ id: CODEX_MODEL, name: 'GPT-5.5' }] } },
  )
  const heldDefaultCatalog = deferred<Response>()
  const requests: GenerationRequest[] = []
  let defaultCatalogCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const authorization = headerMap(init).authorization
      if (url === CODEX_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? codexToolCall('echo', { value: 'hi' })
            : codexText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.startsWith(CODEX_MODELS_URL)) {
        if (authorization === 'Bearer codex-token-a') {
          defaultCatalogCalls += 1
          return heldDefaultCatalog.promise
        }
        return Response.json({
          models: [{ slug: CODEX_MODEL, display_name: 'GPT-5.5' }],
        })
      }
      if (url.startsWith(CODEX_USAGE_URL))
        return codexUsage(authorization === 'Bearer codex-token-a' ? 100 : 10)
      if (url.startsWith(CODEX_VERSION_URL))
        return Response.json({ version: '0.160.0' })
      throw new Error(`unexpected request: ${url}`)
    },
  )
  registerEchoTool(ctx)
  const agent = await harness.create('codex-pool-two' as never, {
    provider: 'codex',
    model: CODEX_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the pooled Codex turn',
  )
  assert.equal(requests.length, 2, 'the tool result reached the provider')
  assert.ok(
    requests.every(
      (request) => request.headers.authorization === 'Bearer codex-token-b',
    ),
    'the exhausted default account did not serve the request',
  )
  assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
  await waitUntil(() => defaultCatalogCalls >= 1)
  assert.ok(
    defaultCatalogCalls >= 1,
    'the held refresh belonged to the excluded account',
  )
})
for (const mixed of [false, true]) {
  const scenario = mixed ? ' with Codex also signed in' : ''
  test(
    'a default Claude pool sends while a quota-excluded cold account and npm are held' +
      scenario,
    async (t) => {
      const { ctx, harness } = await mountPlugin(
        t,
        mixed ? ['claude', 'codex'] : ['claude'],
        { pool: true },
      )
      if (mixed) {
        await saveAccountSession('codex', 'default', {
          accessToken: 'codex-token-cold',
          refreshToken: 'codex-refresh-cold',
          accountId: 'acc_cold',
          expiresAt: Date.now() + 3_600_000,
        })
      }
      await saveAccountSession('claude', 'default', {
        accessToken: 'token-a',
        refreshToken: 'claude-refresh-a',
        emailAddress: 'pool-a@example.invalid',
        expiresAt: Date.now() + 3_600_000,
        scopes: 'user:inference',
      })
      await saveAccountSession('claude', 'spare', {
        accessToken: 'token-b',
        refreshToken: 'claude-refresh-b',
        emailAddress: 'pool-b@example.invalid',
        expiresAt: Date.now() + 3_600_000,
        scopes: 'user:inference',
      })
      // A qualifies from a persisted snapshot; B is cold and quota-exhausted.
      await seedStaleCatalog({
        claude: [{ id: CLAUDE_MODEL, name: 'Claude Opus 5.5' }],
      })
      const previousPath = process.env.PATH
      process.env.PATH = ''
      t.after(() => {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
      })
      const heldCatalog = deferred<Response>()
      const heldVersion = deferred<Response>()
      const heldCodexCatalog = deferred<Response>()
      t.after(() =>
        heldCodexCatalog.settle(new Response(null, { status: 503 })),
      )
      const requests: GenerationRequest[] = []
      const usageAccounts: string[] = []
      let versionCalls = 0
      t.mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const authorization = headerMap(init).authorization
          if (url.startsWith(CODEX_MODELS_URL)) return heldCodexCatalog.promise
          if (url.startsWith(CODEX_USAGE_URL)) return codexUsage(100)
          if (url.startsWith(CODEX_VERSION_URL))
            return Response.json({ version: '0.160.0' })
          if (url === CLAUDE_API_URL) {
            requests.push(observed(headerMap(init), String(init?.body)))
            return new Response(
              requests.length === 1
                ? anthropicToolCall('echo', { value: 'hi' })
                : anthropicText('done'),
              { headers: { 'content-type': 'text/event-stream' } },
            )
          }
          if (url === CLAUDE_MODELS_URL) return heldCatalog.promise
          if (url.startsWith(CLAUDE_USAGE_URL)) {
            usageAccounts.push(authorization ?? '')
            return claudeUsage(authorization === 'Bearer token-b' ? 100 : 10)
          }
          if (url.startsWith(CLAUDE_CLI_VERSION_URL)) {
            versionCalls += 1
            return heldVersion.promise
          }
          throw new Error(`unexpected request: ${url}`)
        },
      )
      registerEchoTool(ctx)
      const agent = await harness.create('claude-pool-cold' as never, {
        provider: 'claude',
        model: CLAUDE_MODEL,
      })
      await deadline(
        (async () => {
          agent.followup(
            createUserMessage({
              content: [{ type: 'text', text: 'use the tool' }],
              source: { kind: 'user' },
            }),
          )
          await agent.whenIdle()
        })(),
        5000,
        'the pooled Claude turn with a cold excluded account',
      )
      assert.equal(requests.length, 2, 'the tool result reached the provider')
      assert.ok(
        requests.every(
          (request) => request.headers.authorization === 'Bearer token-a',
        ),
        'the qualifying account served; the excluded one was not made eligible',
      )
      assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
      assert.ok(
        usageAccounts.includes('Bearer token-a') &&
          usageAccounts.includes('Bearer token-b'),
        'quota was consulted for both accounts',
      )
      assert.equal(versionCalls, 1)
      assert.equal(
        requests[0]!.headers['user-agent'],
        claudeCliUserAgent(CLAUDE_CLI_FALLBACK_VERSION),
        'the available version was presented while npm was held',
      )
      // Nothing above was released: both barriers were still pending when the
      // tool result arrived. Release them only to leave the fixture clean.
      heldCatalog.settle(new Response('', { status: 503 }))
      heldVersion.settle(Response.json({ version: LEARNED_VERSION }))
    },
  )
}

test('a default Codex pool sends while a quota-excluded cold account catalog is held', async (t) => {
  const { ctx, harness } = await mountPlugin(t, ['codex'], { pool: true })
  await saveAccountSession('codex', 'default', {
    accessToken: 'codex-token-a',
    refreshToken: 'codex-refresh-a',
    accountId: 'acc_default',
    expiresAt: Date.now() + 3_600_000,
  })
  await saveAccountSession('codex', 'spare', {
    accessToken: 'codex-token-b',
    refreshToken: 'codex-refresh-b',
    accountId: 'acc_second',
    expiresAt: Date.now() + 3_600_000,
  })
  await seedStaleCatalog({
    codex: [{ id: CODEX_MODEL, name: 'GPT-5.5' }],
  })
  const heldCatalog = deferred<Response>()
  const requests: GenerationRequest[] = []
  const usageAccounts: string[] = []
  let coldCatalogCalls = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const authorization = headerMap(init).authorization
      if (url === CODEX_API_URL) {
        requests.push(observed(headerMap(init), String(init?.body)))
        return new Response(
          requests.length === 1
            ? codexToolCall('echo', { value: 'hi' })
            : codexText('done'),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.startsWith(CODEX_MODELS_URL)) {
        if (authorization === 'Bearer codex-token-b') coldCatalogCalls += 1
        return heldCatalog.promise
      }
      if (url.startsWith(CODEX_USAGE_URL)) {
        usageAccounts.push(authorization ?? '')
        return codexUsage(authorization === 'Bearer codex-token-b' ? 100 : 10)
      }
      if (url.startsWith(CODEX_VERSION_URL))
        return Response.json({ version: '0.160.0' })
      throw new Error(`unexpected request: ${url}`)
    },
  )
  registerEchoTool(ctx)
  const agent = await harness.create('codex-pool-cold' as never, {
    provider: 'codex',
    model: CODEX_MODEL,
  })
  await deadline(
    (async () => {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'use the tool' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
    })(),
    5000,
    'the pooled Codex turn with a cold excluded account',
  )
  assert.equal(requests.length, 2, 'the tool result reached the provider')
  assert.ok(
    requests.every(
      (request) => request.headers.authorization === 'Bearer codex-token-a',
    ),
    'the qualifying account served; the excluded one was not made eligible',
  )
  assert.match(JSON.stringify(requests[1]!.body), /echo:hi/)
  assert.ok(
    usageAccounts.includes('Bearer codex-token-a') &&
      usageAccounts.includes('Bearer codex-token-b'),
    'quota was consulted for both accounts',
  )
  await waitUntil(() => coldCatalogCalls >= 1)
  assert.ok(
    coldCatalogCalls >= 1,
    'the excluded cold account still discovered behind the request',
  )
  heldCatalog.settle(new Response('', { status: 503 }))
})

test('cold Codex accounts with exhausted quota do not fall back to generation', async (t) => {
  const { harness } = await mountPlugin(t, ['codex'], { pool: true })
  for (const [key, accountId] of [
    ['default', 'acc_default'],
    ['spare', 'acc_second'],
  ] as const) {
    await saveAccountSession('codex', key, {
      accessToken: 'codex-token-' + key,
      refreshToken: 'codex-refresh-' + key,
      accountId,
      expiresAt: Date.now() + 3_600_000,
    })
  }
  const usageAccounts = new Set<string>()
  let generationRequests = 0
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === CODEX_API_URL) {
        generationRequests += 1
        return new Response(codexText('unexpected generation'), {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (url.startsWith(CODEX_MODELS_URL))
        return Response.json({ models: [{ slug: CODEX_MODEL }] })
      if (url.startsWith(CODEX_USAGE_URL)) {
        usageAccounts.add(headerMap(init).authorization ?? '')
        return codexUsage(100)
      }
      if (url.startsWith(CODEX_VERSION_URL))
        return Response.json({ version: '0.160.0' })
      throw new Error('unexpected request: ' + url)
    },
  )
  const agent = await harness.create('codex-pool-cold-exhausted' as never, {
    provider: 'codex',
    model: CODEX_MODEL,
  })
  agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: 'answer' }],
      source: { kind: 'user' },
    }),
  )
  await deadline(agent.whenIdle(), 5000, 'the exhausted Codex turn')
  assert.deepEqual(
    usageAccounts,
    new Set(['Bearer codex-token-default', 'Bearer codex-token-spare']),
  )
  assert.equal(generationRequests, 0)
  const turn = agent.session
    .snapshotEvents()
    .findLast((event) => event.type === 'turn/end')
  assert.equal(turn?.data.reason.kind, 'error')
  assert.equal(turn.data.reason.error.code, 'QUOTA')
})
