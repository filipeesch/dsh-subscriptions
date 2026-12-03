import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  ClaudeCliVersionCache,
  CLAUDE_CLI_VERSION_URL,
} from '../src/providers/claude-cli-version.js'
import {
  CLAUDE_CLI_FALLBACK_VERSION,
  ClaudeAdapter,
  claudeCliUserAgent,
  claudeCliVersionFloor,
  fetchClaudeModels,
  fetchClaudeUsage,
} from '../src/providers/claude.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { ClaudeSession } from '../src/auth/store.js'
import type { FetchFn } from '../src/providers/common.js'
import { presentedVersion } from '../src/index.js'

const OLD_LOCAL = '2.1.1'
const NEWER = '9.0.0'
const session: ClaudeSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  scopes: 'scope',
}

function tokens(): AccountTokenManager<ClaudeSession> {
  return new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (s) => Promise.resolve(s),
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([{ key: 'acct', session }]),
      get: () => Promise.resolve(session),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
}

test('Claude Code version floor is the bundled fallback, raised by a newer local CLI', () => {
  // An outdated local install must not pin requests below what new models need.
  assert.deepEqual(claudeCliVersionFloor(), {
    version: CLAUDE_CLI_FALLBACK_VERSION,
    source: 'fallback',
  })
  assert.deepEqual(claudeCliVersionFloor(OLD_LOCAL), {
    version: CLAUDE_CLI_FALLBACK_VERSION,
    source: 'fallback',
  })
  assert.deepEqual(claudeCliVersionFloor(NEWER), {
    version: NEWER,
    source: 'local',
  })
})

test('Claude Code version lookup reads npm latest without credentials and never goes below the floor', async () => {
  let probes = 0
  const detect = () => {
    probes++
    return OLD_LOCAL
  }
  const cache = new ClaudeCliVersionCache(
    async (url, init) => {
      assert.equal(url, CLAUDE_CLI_VERSION_URL)
      assert.deepEqual(init?.headers, { accept: 'application/json' })
      assert.equal(init?.redirect, 'error')
      return Response.json({ version: '2.1.999' })
    },
    undefined,
    undefined,
    detect,
  )
  assert.equal(probes, 0, 'the local CLI is probed lazily, not at construction')
  assert.equal(cache.current(), undefined)
  assert.deepEqual(await Promise.all([cache.resolve(), cache.resolve()]), [
    '2.1.999',
    '2.1.999',
  ])
  assert.equal(probes, 1)
  assert.deepEqual(cache.current(), { version: '2.1.999', source: 'npm' })

  // npm behind the floor (a newer local CLI) keeps the floor.
  const local = new ClaudeCliVersionCache(
    async () => Response.json({ version: '2.1.999' }),
    undefined,
    undefined,
    () => NEWER,
  )
  assert.equal(await local.resolve(), NEWER)
  assert.deepEqual(local.current(), { version: NEWER, source: 'local' })

  // An unreachable registry serves the floor.
  const offline = new ClaudeCliVersionCache(
    async () => new Response('', { status: 503 }),
    undefined,
    undefined,
    detect,
  )
  assert.equal(await offline.resolve(), CLAUDE_CLI_FALLBACK_VERSION)
  assert.deepEqual(offline.current(), {
    version: CLAUDE_CLI_FALLBACK_VERSION,
    source: 'fallback',
  })
})

test('Claude catalog and usage requests present the resolved Claude Code version', async () => {
  const agents: string[] = []
  const fetchFn =
    (payload: unknown): FetchFn =>
    async (_url, init) => {
      agents.push(
        String((init?.headers as Record<string, string>)['user-agent']),
      )
      return Response.json(payload)
    }
  const version = async () => '2.1.999'
  await fetchClaudeModels(
    session,
    fetchFn({ data: [{ id: 'claude-x' }] }),
    undefined,
    version,
  )
  await fetchClaudeUsage(session, fetchFn({}), undefined, version)
  assert.deepEqual(agents, [
    claudeCliUserAgent('2.1.999'),
    claudeCliUserAgent('2.1.999'),
  ])
})

test('Claude generation presents the version it was served without awaiting discovery', async () => {
  const original = globalThis.fetch
  const agents: string[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    agents.push(String((init?.headers as Record<string, string>)['user-agent']))
    return new Response(
      JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'stop here' },
      }),
      { status: 400 },
    )
  }) as typeof globalThis.fetch
  try {
    const adapter = new ClaudeAdapter({
      models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
      streamIdleTimeoutMs: 1000,
      tokens: tokens(),
      discovery: false,
      serveCliVersion: () => '2.1.999',
    })
    const options: GenerateOptions = {
      provider: 'claude',
      model: 'claude-opus-5-5',
      messages: [
        {
          id: MessageId('m'),
          role: 'user',
          content: [{ type: 'text', text: 'hi' }],
          source: { kind: 'user' },
        },
      ],
      maxTokens: 1_000,
    }
    await assert.rejects(async () => {
      for await (const _chunk of adapter.stream(options)) {
        /* drain */
      }
    })
    assert.deepEqual(agents, [claudeCliUserAgent('2.1.999')])
  } finally {
    globalThis.fetch = original
  }
})

test('Settings waits out the first version lookup, but not a stalled refresh', async () => {
  // Cold: the first lookup is awaited past the refresh budget, so a slow
  // registry is not misreported as a fallback.
  let calls = 0
  const cache = new ClaudeCliVersionCache(
    () => {
      calls++
      return calls === 1
        ? new Promise((resolve) =>
            setTimeout(
              () => resolve(Response.json({ version: '2.1.999' })),
              50,
            ),
          )
        : new Promise(() => {})
    },
    undefined,
    200,
    () => OLD_LOCAL,
  )
  assert.deepEqual(await presentedVersion(cache, 5)(), {
    version: '2.1.999',
    source: 'npm',
  })
  // Warm: a stalled refresh shows the last result promptly.
  cache.invalidate()
  const started = Date.now()
  assert.deepEqual(await presentedVersion(cache, 20)(), {
    version: '2.1.999',
    source: 'npm',
  })
  assert.ok(Date.now() - started < 150)
  // A registry that never answers is bounded by the lookup deadline, then reported as the fallback.
  const offline = new ClaudeCliVersionCache(
    () => new Promise(() => {}),
    undefined,
    30,
    () => OLD_LOCAL,
  )
  assert.deepEqual(await presentedVersion(offline, 5)(), {
    version: CLAUDE_CLI_FALLBACK_VERSION,
    source: 'fallback',
  })
})
/** Run one Claude turn against a stub that records its user-agent and fails the request. */
async function turnUserAgent(adapter: ClaudeAdapter): Promise<string> {
  const original = globalThis.fetch
  let agent = ''
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    agent = String((init?.headers as Record<string, string>)['user-agent'])
    return new Response('{}', { status: 400 })
  }) as typeof globalThis.fetch
  try {
    for await (const _chunk of adapter.stream({
      provider: 'claude',
      model: 'claude-opus-5-5',
      messages: [
        {
          id: MessageId('m'),
          role: 'user',
          content: [{ type: 'text', text: 'hi' }],
          source: { kind: 'user' },
        },
      ],
      maxTokens: 1_000,
    })) {
      /* the stub fails the request; the header is the observation */
    }
  } catch {
    /* expected: the stub answers 400 */
  } finally {
    globalThis.fetch = original
  }
  return agent
}

test('Claude generation proceeds while the version lookup is pending and later presents the learned version', async () => {
  let release!: (response: Response) => void
  let lookups = 0
  const cache = new ClaudeCliVersionCache(
    () => {
      lookups++
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    },
    undefined,
    undefined,
    () => OLD_LOCAL,
  )
  const adapter = new ClaudeAdapter({
    models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens: tokens(),
    discovery: false,
    serveCliVersion: () => cache.serve().version,
  })
  // Nothing has been discovered yet, so the bundled fallback is presented now.
  assert.equal(
    await turnUserAgent(adapter),
    claudeCliUserAgent(CLAUDE_CLI_FALLBACK_VERSION),
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(lookups, 1, 'generation starts discovery without joining it')
  assert.equal(cache.current(), undefined, 'the lookup has not settled yet')
  release(Response.json({ version: '2.1.999' }))
  assert.equal(await cache.resolve(), '2.1.999')
  assert.equal(await turnUserAgent(adapter), claudeCliUserAgent('2.1.999'))
})

test('a failed or older lookup cannot downgrade the version generation presents', async () => {
  let now = 1_000
  let answer = (): Response => Response.json({ version: '2.2.0' })
  const cache = new ClaudeCliVersionCache(
    async () => answer(),
    () => now,
    undefined,
    () => OLD_LOCAL,
  )
  assert.equal(await cache.resolve(), '2.2.0')
  // A registry answer below the learned version is rejected as a regression.
  now += 6 * 60 * 60_000
  answer = () => Response.json({ version: OLD_LOCAL })
  assert.equal(await cache.resolve(), '2.2.0')
  // A failing registry keeps the last-known good version.
  now += 5 * 60_000
  cache.invalidate()
  answer = () => new Response('', { status: 503 })
  assert.equal(await cache.resolve(), '2.2.0')
  assert.deepEqual(cache.serve(), { version: '2.2.0', source: 'npm' })
})

/** Poll until a background step lands, so an assertion never races its microtasks. */
async function waitUntil(predicate: () => boolean, ms = 1000): Promise<void> {
  const deadlineAt = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadlineAt)
      throw new Error('the background step never happened')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

test('a registry answer is presented before the local probe settles', async () => {
  let releaseProbe!: (version: string) => void
  const cache = new ClaudeCliVersionCache(
    async () => Response.json({ version: '2.2.0' }),
    undefined,
    undefined,
    () =>
      new Promise<string>((resolve) => {
        releaseProbe = resolve
      }),
  )
  cache.serve()
  // The registry lands while the local probe is still pending.
  await waitUntil(() => cache.serve().version === '2.2.0')
  assert.deepEqual(cache.serve(), { version: '2.2.0', source: 'npm' })
  releaseProbe('2.1.300')
  await cache.resolve()
  assert.deepEqual(cache.current(), { version: '2.2.0', source: 'npm' })
})

test('generation alone keeps the version fresh at the TTL and the failure cadence', async () => {
  let now = 1_000
  let calls = 0
  let answer = (): Promise<Response> => {
    calls += 1
    return Promise.resolve(Response.json({ version: '2.2.0' }))
  }
  const cache = new ClaudeCliVersionCache(
    () => answer(),
    () => now,
    undefined,
    () => OLD_LOCAL,
  )
  cache.serve()
  await cache.resolve()
  assert.equal(calls, 1)
  // Reads inside the TTL do not look the registry up again.
  cache.serve()
  cache.serve()
  assert.equal(calls, 1)
  // Expiry makes the next generation read start a lookup by itself.
  now += 6 * 60 * 60_000
  cache.serve()
  await cache.resolve()
  assert.equal(calls, 2)
  // A failure keeps the learned version and retries after five minutes.
  answer = () => {
    calls += 1
    return Promise.resolve(new Response('', { status: 503 }))
  }
  now += 6 * 60 * 60_000
  await cache.resolve()
  assert.deepEqual(cache.serve(), { version: '2.2.0', source: 'npm' })
  const afterFailure = calls
  now += 4 * 60_000
  cache.serve()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls, afterFailure, 'the retry cadence has not elapsed')
  now += 60_000
  cache.serve()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(
    calls,
    afterFailure + 1,
    'the failure retried after five minutes',
  )
})

test('an equal registry version confirms npm provenance', async () => {
  const cache = new ClaudeCliVersionCache(
    async () => Response.json({ version: CLAUDE_CLI_FALLBACK_VERSION }),
    undefined,
    undefined,
    () => OLD_LOCAL,
  )
  await cache.resolve()
  assert.deepEqual(cache.current(), {
    version: CLAUDE_CLI_FALLBACK_VERSION,
    source: 'npm',
  })
})
