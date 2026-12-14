/**
 * Claude login paths: credential import vs interactive OAuth fallback.
 *
 * Unit tests exercise `readClaudeCodeCredentials` through `CLAUDE_CONFIG_DIR`.
 * Controller tests construct `SubscriptionsAuthController` with a stub
 * credential reader, so both branches of `login('claude')` run without a real
 * credential store — and without the plugin's public config carrying a test
 * hook. One test mounts the whole plugin and drives the RPC endpoints.
 *
 * Every test that can reach the session store runs inside its own temporary
 * `$DSH_HOME`, scoped to the test rather than to the process, so nothing here
 * touches a developer's real harness home or another spec's.
 */

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { RpcResult } from '../src/compat.js'
import { createFakeConnection } from './fake-connection.js'
import type { FakeConnectionHandler } from './fake-connection.js'

import * as plugin from '../src/index.js'
import { SubscriptionsAuthController } from '../src/index.js'
import { OAuthFlowManager } from '../src/auth/oauth-flow.js'
import { DeviceFlowManager } from '../src/auth/device-flow.js'
import { readClaudeCodeCredentials } from '../src/auth/claude-code-creds.js'
import {
  CLAUDE_AUTHORIZE_URL,
  CLAUDE_CALLBACK_PATH,
  CLAUDE_CLIENT_ID,
  CLAUDE_SCOPE,
  CLAUDE_TOKEN_URL,
} from '../src/providers/claude.js'
import {
  accountKeyOf,
  authFilePath,
  listAccounts,
  saveAccountSession,
} from '../src/auth/store.js'
import type { ClaudeSession, StoredSession } from '../src/auth/store.js'

// These callbacks use the real loopback handler, not a mocked provider or controller.
const CALLBACK_SPEC = {
  callbackPath: '/callback',
  listen: { host: '127.0.0.1', ports: [0] },
  buildAuthorizeUrl: ({ state }: { state: string }) =>
    `https://provider.invalid/authorize?state=${state}`,
}

for (const category of [
  'invalid_request',
  'unauthorized_client',
  'access_denied',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
]) {
  test(`OAuth callback: ${category} omits provider text from the Error and page`, async () => {
    const flows = new OAuthFlowManager()
    const attempt = await flows.start('test-provider', CALLBACK_SPEC)
    const outcome = attempt.waitCode().catch((error: unknown) => error)
    try {
      const url = new URL(attempt.redirectUri)
      url.searchParams.set('state', attempt.state)
      url.searchParams.set('error', category)
      url.searchParams.set('error_description', 'customer-input SHORT_SECRET!')
      url.searchParams.set('code', 'must-not-succeed')
      const response = await fetch(url)
      const page = await response.text()
      const error = await outcome
      assert.equal(response.status, 200)
      assert.ok(error instanceof Error)
      assert.equal(error.constructor, Error)
      assert.doesNotMatch(
        `${error.message}\n${page}`,
        /customer-input SHORT_SECRET!/,
      )
      const detail = `authorization failed (${category}): [provider message omitted]`
      assert.equal(error.message, detail)
      assert.ok(page.includes(`<p>${detail}</p>`))
      assert.equal(flows.isBusy('test-provider'), false)
    } finally {
      attempt.cancel()
      await outcome
    }
  })
}

for (const params of [
  { error: 'customer-input SHORT_SECRET!' },
  { error_description: 'customer-input SHORT_SECRET!' },
  { error: '' },
  { error_description: '', code: 'must-not-succeed' },
  { error: 'access_denied customer-input SHORT_SECRET!' },
  { error: 'toString' },
]) {
  test(`OAuth callback: non-allowlisted failure omits provider text (${JSON.stringify(params)})`, async () => {
    const flows = new OAuthFlowManager()
    const attempt = await flows.start('test-provider', CALLBACK_SPEC)
    const outcome = attempt.waitCode().catch((error: unknown) => error)
    try {
      const url = new URL(attempt.redirectUri)
      url.searchParams.set('state', attempt.state)
      for (const [key, value] of Object.entries(params))
        url.searchParams.set(key, value)
      const response = await fetch(url)
      const page = await response.text()
      const error = await outcome
      assert.equal(response.status, 200)
      assert.ok(error instanceof Error)
      assert.equal(error.constructor, Error)
      assert.doesNotMatch(
        `${error.message}\n${page}`,
        /customer-input SHORT_SECRET!/,
      )
      assert.equal(
        error.message,
        'authorization failed: [provider message omitted]',
      )
      assert.ok(page.includes(`<p>${error.message}</p>`))
      assert.equal(flows.isBusy('test-provider'), false)
    } finally {
      attempt.cancel()
      await outcome
    }
  })
}

for (const state of [undefined, 'wrong-state']) {
  test(`OAuth callback: error with ${state ?? 'missing state'} does not settle the real attempt`, async () => {
    const flows = new OAuthFlowManager()
    const attempt = await flows.start('test-provider', CALLBACK_SPEC)
    let settled = false
    const outcome = attempt.waitCode().then(
      (code) => {
        settled = true
        return code
      },
      (error: unknown) => {
        settled = true
        return error
      },
    )
    try {
      const url = new URL(attempt.redirectUri)
      url.searchParams.set('error', 'access_denied')
      url.searchParams.set('error_description', 'customer-input SHORT_SECRET!')
      if (state !== undefined) url.searchParams.set('state', state)
      const response = await fetch(url)
      const page = await response.text()
      assert.equal(
        settled,
        false,
        'an uncorrelated error callback must leave waitCode pending',
      )
      assert.equal(response.status, 400)
      assert.equal(page, 'state mismatch')
      assert.doesNotMatch(page, /customer-input SHORT_SECRET!/)
      assert.equal(flows.pending('test-provider'), attempt)
      assert.equal(flows.isBusy('test-provider'), true)
      url.searchParams.delete('error')
      url.searchParams.delete('error_description')
      url.searchParams.set('code', 'real-code')
      url.searchParams.set('state', attempt.state)
      const accepted = await fetch(url)
      assert.equal(accepted.status, 200)
      assert.match(await accepted.text(), /Login successful/)
      assert.equal(await outcome, 'real-code')
      assert.equal(flows.isBusy('test-provider'), false)
    } finally {
      attempt.cancel()
      await outcome
    }
  })
}

const TEMP_DIRS: string[] = []

/** A temp directory removed when the file finishes, fake tokens and all. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  TEMP_DIRS.push(dir)
  return dir
}

after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true })
})

/** Restore an environment variable, keeping "unset" distinct from "empty". */
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

async function withEnv<T>(
  name: string,
  value: string,
  run: () => Promise<T>,
): Promise<T> {
  const saved = process.env[name]
  process.env[name] = value
  try {
    return await run()
  } finally {
    restoreEnv(name, saved)
  }
}

/**
 * Run inside a private harness home. The override is scoped to the call, not
 * to the process, because the specs share one process and the aggregate run
 * imports this file after others that set their own home.
 */
async function inIsolatedHome<T>(run: () => Promise<T>): Promise<T> {
  const home = tempDir('login-spec-dsh-')
  return withEnv('DSH_HOME', home, async () => {
    // The guard only works because `dshHomePath()` resolves `$DSH_HOME` per
    // call. Assert it rather than trust it: were the home ever captured at
    // import time, this suite would silently start writing to the real one.
    assert.ok(
      authFilePath().startsWith(home),
      'the session store resolves inside the temp home',
    )
    return run()
  })
}

/**
 * Whether this machine answers credential reads from the macOS Keychain. When
 * it does, no `CLAUDE_CONFIG_DIR` fixture can be observed, so the file-parsing
 * tests are skipped outright — reporting them as passed would be a lie.
 */
const keychainAnswers = ((): boolean => {
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tempDir('claude-probe-')
  try {
    return readClaudeCodeCredentials() !== undefined
  } finally {
    restoreEnv('CLAUDE_CONFIG_DIR', saved)
  }
})()

const needsFileStore: { skip?: string } = keychainAnswers
  ? {
      skip: 'a Claude Code Keychain entry shadows the credentials file on this machine',
    }
  : {}

const FAKE_SESSION: ClaudeSession = {
  accessToken: 'test-at',
  refreshToken: 'test-rt',
  expiresAt: Date.now() + 3600_000,
  scopes: 'user:inference',
}

const VALID_BLOB = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'test-access-token',
    refreshToken: 'test-refresh-token',
    expiresAt: Date.now() + 3600_000,
    scopes: 'user:inference',
  },
})

/** What the Claude profile endpoint reports for one token. */
type ClaudeProfile = Pick<ClaudeSession, 'emailAddress' | 'subscriptionType'>

/** A profile lookup that establishes no identity, the shipped failure answer. */
const noProfile = async (): Promise<ClaudeProfile> => ({})

/** A controller with no LLM/RPC wiring: enough to drive `login` and `status`. */
function makeController(
  readClaudeCreds: () => ClaudeSession | undefined,
  flows = new OAuthFlowManager(),
  readClaudeProfile: (
    accessToken: string,
  ) => Promise<ClaudeProfile> = noProfile,
) {
  return new SubscriptionsAuthController(
    flows,
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    {},
    readClaudeCreds,
    readClaudeProfile,
  )
}

/** A credentials directory holding one blob, cleaned up with the rest. */
function credentialsDir(prefix: string, blob: string): string {
  const dir = tempDir(prefix)
  writeFileSync(join(dir, '.credentials.json'), blob, { mode: 0o600 })
  return dir
}

// ---------------------------------------------------------------------------
// The constants the authorize request is built from
// ---------------------------------------------------------------------------

test('Claude OAuth parameters match what Claude Code sends', () => {
  // Literals on purpose. Every URL assertion below compares the request
  // against these same constants, so only a literal can catch someone
  // changing one — which is exactly the regression that shipped before.
  // Captured from Claude Code 2.1.235's own authorize request.
  assert.equal(CLAUDE_AUTHORIZE_URL, 'https://claude.ai/oauth/authorize')
  assert.equal(CLAUDE_CLIENT_ID, '9d1c250a-e61b-44d9-88ed-5944d1962f5e')
  assert.equal(CLAUDE_CALLBACK_PATH, '/callback')
  assert.equal(
    CLAUDE_SCOPE,
    'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
  )
})

// ---------------------------------------------------------------------------
// Reading the Claude Code credential store
// ---------------------------------------------------------------------------

test(
  'readClaudeCodeCredentials returns session from .credentials.json',
  needsFileStore,
  async () => {
    await withEnv(
      'CLAUDE_CONFIG_DIR',
      credentialsDir('claude-creds-', VALID_BLOB),
      () => {
        const session = readClaudeCodeCredentials()
        assert.ok(session !== undefined, 'the credentials file is read')
        assert.equal(session.accessToken, 'test-access-token')
        assert.equal(session.refreshToken, 'test-refresh-token')
        assert.equal(typeof session.expiresAt, 'number')
        return Promise.resolve()
      },
    )
  },
)

test(
  'readClaudeCodeCredentials returns undefined when no credentials file',
  needsFileStore,
  async () => {
    await withEnv('CLAUDE_CONFIG_DIR', tempDir('claude-empty-'), () => {
      assert.equal(readClaudeCodeCredentials(), undefined)
      return Promise.resolve()
    })
  },
)

test(
  'readClaudeCodeCredentials returns undefined for malformed JSON',
  needsFileStore,
  async () => {
    await withEnv(
      'CLAUDE_CONFIG_DIR',
      credentialsDir('claude-bad-', '{not valid json!!!'),
      () => {
        assert.equal(readClaudeCodeCredentials(), undefined)
        return Promise.resolve()
      },
    )
  },
)

test(
  'readClaudeCodeCredentials returns undefined for incomplete credentials',
  needsFileStore,
  async () => {
    const blob = JSON.stringify({
      claudeAiOauth: { accessToken: 'only-access' },
    })
    await withEnv(
      'CLAUDE_CONFIG_DIR',
      credentialsDir('claude-incomplete-', blob),
      () => {
        assert.equal(
          readClaudeCodeCredentials(),
          undefined,
          'missing refreshToken/expiresAt = undefined',
        )
        return Promise.resolve()
      },
    )
  },
)

test(
  'readClaudeCodeCredentials returns undefined for EMPTY-string credentials',
  needsFileStore,
  async () => {
    // A corrupted Keychain item (observed in the wild after a Claude Code
    // logout) holds the right keys with empty strings — importing it used to
    // poison the auth store and blind every provider's status page.
    const blob = JSON.stringify({
      claudeAiOauth: {
        accessToken: '',
        refreshToken: '',
        expiresAt: 0,
        scopes: ['user:profile'],
        subscriptionType: 'pro',
      },
    })
    await withEnv(
      'CLAUDE_CONFIG_DIR',
      credentialsDir('claude-empty-str-', blob),
      () => {
        assert.equal(
          readClaudeCodeCredentials(),
          undefined,
          'empty tokens = undefined',
        )
        return Promise.resolve()
      },
    )
  },
)

test(
  'readClaudeCodeCredentials reads bare fields (no claudeAiOauth wrapper)',
  needsFileStore,
  async () => {
    const blob = JSON.stringify({
      accessToken: 'bare-at',
      refreshToken: 'bare-rt',
      expiresAt: Date.now() + 3600_000,
    })
    await withEnv(
      'CLAUDE_CONFIG_DIR',
      credentialsDir('claude-bare-', blob),
      () => {
        const session = readClaudeCodeCredentials()
        assert.ok(session !== undefined, 'bare fields are accepted too')
        assert.equal(session.accessToken, 'bare-at')
        return Promise.resolve()
      },
    )
  },
)

// ---------------------------------------------------------------------------
// login('claude'): the two paths
// ---------------------------------------------------------------------------

test('login(claude): credentials found → instant import, session persisted', async () => {
  await inIsolatedHome(async () => {
    const controller = makeController(() => FAKE_SESSION)
    const { authorizeUrl } = await controller.login('claude')
    assert.equal(authorizeUrl, '', 'the import path opens no browser')

    assert.equal(
      (await listAccounts('claude'))[0]?.session.accessToken,
      FAKE_SESSION.accessToken,
    )
    assert.equal((await controller.status('claude')).accounts.length, 1)
  })
})

test('status reports the CLI version a route presents, only where one is wired', async () => {
  await inIsolatedHome(async () => {
    const controller = new SubscriptionsAuthController(
      new OAuthFlowManager(),
      new DeviceFlowManager(),
      () => {},
      () => undefined,
      {},
      () => undefined,
      undefined,
      undefined,
      {},
      { codex: async () => ({ version: '0.157.1', source: 'npm' }) },
    )
    assert.deepEqual((await controller.status('codex')).clientVersion, {
      version: '0.157.1',
      source: 'npm',
    })
    assert.equal('clientVersion' in (await controller.status('grok')), false)
  })
})

test(
  'login(claude): the shipped controller reads the credential store by default',
  needsFileStore,
  async () => {
    await inIsolatedHome(async () => {
      const dir = credentialsDir('claude-default-', VALID_BLOB)
      await withEnv('CLAUDE_CONFIG_DIR', dir, async () => {
        // No sixth argument: this is the wiring `apply()` ships. Without it the
        // plugin would never import a Claude Code session in production, and
        // every other test here would still pass. The profile lookup is the
        // one seam injected, because the shipped one reaches the provider.
        const controller = new SubscriptionsAuthController(
          new OAuthFlowManager(),
          new DeviceFlowManager(),
          () => {},
          () => undefined,
          {},
          undefined,
          noProfile,
        )
        const { authorizeUrl } = await controller.login('claude')
        assert.equal(
          authorizeUrl,
          '',
          'the default reader found the credentials file',
        )
        assert.equal(
          (await listAccounts('claude'))[0]?.session.accessToken,
          'test-access-token',
        )
      })
    })
  },
)

// ---------------------------------------------------------------------------
// The import carries the account's identity
// ---------------------------------------------------------------------------

/** The profile the e-mail-labelled account reports. */
const IMPORTED_PROFILE: ClaudeProfile = {
  emailAddress: 'me@example.test',
  subscriptionType: 'max',
}

/** Claude Code's credentials for one account, without an e-mail, as the CLI holds them. */
function cliSession(accessToken: string): ClaudeSession {
  return {
    accessToken,
    refreshToken: `${accessToken}-rt`,
    expiresAt: Date.now() + 3_600_000,
    scopes: 'user:inference',
  }
}

/** A stored session of an account that signed in through the browser. */
function browserSession(email: string): ClaudeSession {
  return {
    ...cliSession(`${email}-at`),
    emailAddress: email,
    subscriptionType: 'max',
  }
}

test('login(claude): an import stores the e-mail and plan the profile reports', async () => {
  await inIsolatedHome(async () => {
    const asked: string[] = []
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      async (accessToken) => {
        asked.push(accessToken)
        return IMPORTED_PROFILE
      },
    )
    await controller.login('claude')
    assert.deepEqual(
      asked,
      ['cli-at'],
      'the profile is read for the imported token',
    )
    const [account] = await listAccounts('claude')
    assert.ok(account !== undefined)
    assert.equal(
      account.key,
      'me@example.test',
      'the account is keyed by the identity the profile reported',
    )
    assert.equal(account.session.emailAddress, 'me@example.test')
    assert.equal(account.session.subscriptionType, 'max')
    assert.equal(account.session.keychainBound, true)
  })
})

test('login(claude): importing the same account twice leaves one account', async () => {
  await inIsolatedHome(async () => {
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      async () => IMPORTED_PROFILE,
    )
    await controller.login('claude')
    await controller.login('claude')
    assert.equal((await listAccounts('claude')).length, 1)
    assert.equal((await controller.status('claude')).accounts.length, 1)
  })
})

test('login(claude): an import of an account already signed in through the browser updates it', async () => {
  await inIsolatedHome(async () => {
    // The browser stored the account under its e-mail before the CLI was
    // imported. The import must update that entry, not add a second one beside
    // it — the two would fight over one subscription.
    await saveAccountSession(
      'claude',
      'me@example.test',
      browserSession('me@example.test'),
    )
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      async () => IMPORTED_PROFILE,
    )
    await controller.login('claude')
    const accounts = await listAccounts('claude')
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]?.key, 'me@example.test')
    assert.equal(accounts[0]?.session.accessToken, 'cli-at')
    assert.equal(accounts[0]?.session.keychainBound, true)
  })
})

test('login(claude): an import updates a hash-keyed account that already learned its e-mail', async () => {
  await inIsolatedHome(async () => {
    // An account imported before identity was stored keeps its token-hash key
    // while it learns the e-mail. A later import of the same subscription must
    // land on that key, because independent model entries and pool allowlists
    // are bound to it.
    await saveAccountSession('claude', 'token-legacy', {
      ...browserSession('me@example.test'),
      accessToken: 'legacy-at',
      refreshToken: 'legacy-rt',
    })
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      async () => IMPORTED_PROFILE,
    )
    await controller.login('claude')
    const accounts = await listAccounts('claude')
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]?.key, 'token-legacy')
    assert.equal(accounts[0]?.session.accessToken, 'cli-at')
  })
})

test('login(claude): importing a different account keeps both with their own sessions', async () => {
  await inIsolatedHome(async () => {
    await saveAccountSession(
      'claude',
      'company@example.test',
      browserSession('company@example.test'),
    )
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      async () => IMPORTED_PROFILE,
    )
    await controller.login('claude')
    const accounts = await listAccounts('claude')
    assert.equal(accounts.length, 2)
    const stored = new Map(
      accounts.map((account) => [account.key, account.session]),
    )
    assert.equal(
      stored.get('company@example.test')?.accessToken,
      'company@example.test-at',
      'the existing account kept its session',
    )
    assert.equal(stored.get('me@example.test')?.accessToken, 'cli-at')
  })
})

test('login(claude): the auth notification names the key the import was stored under', async () => {
  await inIsolatedHome(async () => {
    // The stored account keeps its token-hash key after it learned an e-mail, so
    // an import of that subscription lands there. Announcing the e-mail key
    // instead would clear the caches of a key nothing is stored under and leave
    // the real account's catalog, pool health, and usage stale.
    await saveAccountSession('claude', 'token-legacy', {
      ...browserSession('me@example.test'),
      accessToken: 'legacy-at',
      refreshToken: 'legacy-rt',
    })
    const notified: (string | undefined)[] = []
    const controller = new SubscriptionsAuthController(
      new OAuthFlowManager(),
      new DeviceFlowManager(),
      (_provider, account) => {
        notified.push(account)
      },
      () => undefined,
      {},
      () => cliSession('cli-at'),
      async () => IMPORTED_PROFILE,
    )
    await controller.login('claude')
    const accounts = await listAccounts('claude')
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]?.key, 'token-legacy')
    assert.deepEqual(
      notified,
      ['token-legacy'],
      'the notification names the key the session was written to',
    )
  })
})

test('login(claude): a throwing profile lookup still imports under the token hash', async () => {
  await inIsolatedHome(async () => {
    // The shipped lookup answers {} instead of throwing; the import must not
    // depend on that, because an injected reader may fail outright.
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      async () => {
        throw new Error('profile endpoint unavailable')
      },
    )
    await controller.login('claude')
    const [account] = await listAccounts('claude')
    assert.ok(account !== undefined)
    assert.match(account.key, /^token-[0-9a-f]{16}$/)
    assert.equal(account.session.accessToken, 'cli-at')
  })
})

test('login(claude): a failed profile lookup still imports under the token hash', async () => {
  await inIsolatedHome(async () => {
    const controller = makeController(
      () => cliSession('cli-at'),
      undefined,
      noProfile,
    )
    await controller.login('claude')
    const [account] = await listAccounts('claude')
    assert.ok(account !== undefined)
    assert.match(
      account.key,
      /^token-[0-9a-f]{16}$/,
      'without an identity the account stays keyed by its token hash',
    )
    assert.equal(account.session.emailAddress, undefined)
    assert.equal(account.session.accessToken, 'cli-at')
    await controller.login('claude')
    assert.equal(
      (await listAccounts('claude')).length,
      1,
      're-importing the same credentials lands on the same key',
    )
  })
})

test('login(claude): credentials absent → OAuth fallback with Claude Code parameters', async () => {
  await inIsolatedHome(async () => {
    const controller = makeController(() => undefined)
    try {
      const { authorizeUrl } = await controller.login('claude')
      assert.ok(
        authorizeUrl.length > 0,
        'the fallback returns an authorize URL',
      )

      const url = new URL(authorizeUrl)
      assert.equal(`${url.origin}${url.pathname}`, CLAUDE_AUTHORIZE_URL)

      const params = url.searchParams
      assert.equal(params.get('code'), 'true')
      assert.equal(params.get('client_id'), CLAUDE_CLIENT_ID)
      assert.equal(params.get('response_type'), 'code')
      assert.equal(params.get('scope'), CLAUDE_SCOPE)
      assert.equal(params.get('code_challenge_method'), 'S256')
      assert.ok(params.get('code_challenge'), 'PKCE challenge present')

      // The callback is served locally on an ephemeral port, so the redirect
      // URI must carry that port rather than a fixed hosted endpoint. Claude
      // Code 2.1.235 sends the same shape, `localhost` included.
      const redirectUri = new URL(params.get('redirect_uri') ?? '')
      assert.equal(redirectUri.protocol, 'http:')
      assert.equal(redirectUri.hostname, 'localhost')
      assert.ok(
        Number(redirectUri.port) > 0,
        'the redirect URI carries the listening port',
      )
      assert.equal(redirectUri.pathname, CLAUDE_CALLBACK_PATH)

      // 32 random bytes, base64url. The endpoint answered "Invalid request
      // format" to the 22-char state this flow used to send, with every other
      // parameter held identical.
      assert.ok(
        (params.get('state') ?? '').length >= 43,
        'state carries at least 32 bytes of entropy',
      )
    } finally {
      await controller.cancel('claude')
    }
  })
})

test('login(codex): status stays busy through the token exchange so the Settings page keeps polling', async () => {
  await inIsolatedHome(async () => {
    // The loopback flow drops its attempt the moment the code arrives, while
    // the exchange + persist still runs for seconds on a slow link. The page
    // polls only while busy: a poll landing in that window used to see
    // busy=false with no account, stop polling, and leave the card at
    // "not logged in" although the session landed one second later.
    let releaseExchange: ((session: StoredSession) => void) | undefined
    let exchanged = 0
    class Probe extends SubscriptionsAuthController {
      protected override exchange(): Promise<StoredSession> {
        exchanged += 1
        return new Promise((resolve) => {
          releaseExchange = resolve
        })
      }
    }
    const flows = new OAuthFlowManager()
    const controller = new Probe(
      flows,
      new DeviceFlowManager(),
      () => {},
      () => undefined,
      {},
      () => undefined,
    )
    try {
      const { authorizeUrl } = await controller.login('codex')
      const attempt = flows.pending('codex')
      assert.ok(attempt !== undefined)
      assert.equal(
        (await controller.status('codex')).busy,
        true,
        'busy while waiting for the code',
      )

      attempt.manual(
        `${attempt.redirectUri}?code=abc&state=${new URL(authorizeUrl).searchParams.get('state') ?? ''}`,
      )
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(
        flows.isBusy('codex'),
        false,
        'the flow manager has already let go of the attempt',
      )
      assert.equal(exchanged, 1, 'the exchange is running')
      const during = await controller.status('codex')
      assert.equal(during.busy, true, 'the exchange window still reads as busy')
      assert.equal(during.accounts.length, 0)

      releaseExchange!({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000,
        accountId: 'acct-1',
        emailAddress: 'me@example.com',
      } as StoredSession)
      await new Promise((resolve) => setTimeout(resolve, 50))
      const after = await controller.status('codex')
      assert.equal(after.busy, false, 'settled once the session is stored')
      assert.equal(after.accounts.length, 1)
      assert.equal(after.accounts[0]?.account, 'me@example.com')
    } finally {
      await controller.cancel('codex')
    }
  })
})

test('login(claude): a later import cancels the OAuth attempt left in flight', async () => {
  await inIsolatedHome(async () => {
    // The user clicks Connect with no credentials, then logs in through the
    // CLI and clicks again. Without the cancel, the first attempt's listener
    // stays bound, `busy` never clears, and finishing the flow in the tab
    // that is still open overwrites the session imported here.
    let credentials: ClaudeSession | undefined
    const flows = new OAuthFlowManager()
    const controller = makeController(() => credentials, flows)

    try {
      const { authorizeUrl } = await controller.login('claude')
      assert.ok(authorizeUrl.length > 0)
      assert.equal(flows.isBusy('claude'), true, 'an attempt is in flight')

      credentials = FAKE_SESSION
      const second = await controller.login('claude')

      assert.equal(second.authorizeUrl, '', 'the second click imports')
      assert.equal(
        flows.isBusy('claude'),
        false,
        'the stale attempt was cancelled',
      )
      assert.equal(flows.pending('claude'), undefined)
      assert.equal(
        (await controller.status('claude')).busy,
        false,
        'the Settings card leaves the busy state',
      )
      assert.equal(
        (await listAccounts('claude'))[0]?.session.accessToken,
        FAKE_SESSION.accessToken,
      )
    } finally {
      // Without this an assertion failure leaves the callback server bound and
      // the test runner hangs until the flow's own timeout.
      await controller.cancel('claude')
    }
  })
})

// ---------------------------------------------------------------------------
// A token exchange that outlives its attempt
// ---------------------------------------------------------------------------

/** How a held token request ends once it is released. */
type ExchangeOutcome = 'token' | 'network-failure'

/** A Claude token endpoint that answers only when `release()` is called. */
interface HeldTokenEndpoint {
  /** Settles once the token request has been received. */
  readonly requested: Promise<void>
  /** Let the held token response through. */
  release(): void
  /** Put the real `fetch` back. */
  restore(): void
}

/**
 * Hold the Claude token endpoint open. Only that URL is served; the profile
 * lookup that follows a successful exchange is best-effort and tolerates the
 * 404, so no network is touched either way.
 *
 * @param accessToken - the access token the held response finally carries.
 * @param outcome - what the release produces: the token, or the network
 *   failure a token exchange hits when the connection drops mid-flight.
 */
function holdTokenEndpoint(
  accessToken: string,
  outcome: ExchangeOutcome = 'token',
): HeldTokenEndpoint {
  const real = globalThis.fetch
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let requested!: () => void
  const seen = new Promise<void>((resolve) => {
    requested = resolve
  })
  globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== CLAUDE_TOKEN_URL)
      return new Response('not found', { status: 404 })
    requested()
    await gate
    if (outcome === 'network-failure') throw new TypeError('fetch failed')
    return Response.json({
      access_token: accessToken,
      refresh_token: `${accessToken}-rt`,
      expires_in: 3600,
      scope: CLAUDE_SCOPE,
    })
  }) as typeof fetch
  return {
    requested: seen,
    release,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

/**
 * Drive one OAuth attempt up to the point where its code has arrived but the
 * token exchange is still running — the window in which the attempt is gone
 * from the flow manager's pending map and nothing can cancel it any more.
 *
 * @param controller - the controller under test, with no Claude credentials yet.
 * @param authorizeUrl - the URL `login('claude')` returned.
 * @param accessToken - the token the delayed exchange will produce.
 * @param outcome - how that exchange ends once the endpoint is released.
 * @returns the held endpoint, to be released once the racing actor has run.
 */
async function deliverCallback(
  authorizeUrl: string,
  accessToken: string,
  outcome: ExchangeOutcome = 'token',
): Promise<HeldTokenEndpoint> {
  const real = globalThis.fetch
  const params = new URL(authorizeUrl).searchParams
  const held = holdTokenEndpoint(accessToken, outcome)
  const callback = new URL(params.get('redirect_uri') ?? '')
  callback.searchParams.set('code', 'callback-code')
  callback.searchParams.set('state', params.get('state') ?? '')
  // The real fetch: the loopback callback server is a live HTTP server.
  const response = await real(callback)
  assert.equal(response.status, 200, 'the callback server accepted the code')
  await response.text()
  await held.requested
  return held
}

test('login(claude): an import beats a token exchange that is still running', async () => {
  await inIsolatedHome(async () => {
    let credentials: ClaudeSession | undefined
    const flows = new OAuthFlowManager()
    const controller = makeController(() => credentials, flows)
    const { authorizeUrl } = await controller.login('claude')
    const held = await deliverCallback(authorizeUrl, 'old-oauth')
    try {
      // The code arrived, so the attempt is no longer pending — `cancel()` on
      // it is a no-op from here on, which is exactly why the guard exists.
      assert.equal(
        flows.pending('claude'),
        undefined,
        'the attempt left the pending map',
      )
      assert.equal((await controller.status('claude')).busy, false)

      credentials = { ...FAKE_SESSION, accessToken: 'imported-cli' }
      await controller.login('claude')
      assert.equal(
        (await listAccounts('claude'))[0]?.session.accessToken,
        'imported-cli',
      )

      held.release()
      await controller.settled('claude')
      assert.equal(
        (await listAccounts('claude'))[0]?.session.accessToken,
        'imported-cli',
        'the superseded exchange did not overwrite the imported session',
      )
    } finally {
      held.restore()
    }
  })
})

test('login(claude): an import beats a token exchange that then fails', async () => {
  await inIsolatedHome(async () => {
    // The mirror of the success case: the superseded exchange loses its
    // network instead of returning a token. Its failure belongs to a claim
    // nobody holds any more, so the Settings card must not show an error on a
    // provider that is logged in.
    let credentials: ClaudeSession | undefined
    const flows = new OAuthFlowManager()
    const controller = makeController(() => credentials, flows)
    const { authorizeUrl } = await controller.login('claude')
    const held = await deliverCallback(
      authorizeUrl,
      'old-oauth',
      'network-failure',
    )
    try {
      credentials = { ...FAKE_SESSION, accessToken: 'imported-cli' }
      await controller.login('claude')

      held.release()
      await controller.settled('claude')
      const status = await controller.status('claude')
      assert.equal(
        status.accounts.length,
        1,
        'the imported session is still the stored one',
      )
      assert.equal(
        (await listAccounts('claude'))[0]?.session.accessToken,
        'imported-cli',
      )
      assert.equal(
        status.detail,
        undefined,
        'the superseded failure stayed off the status',
      )
    } finally {
      held.restore()
    }
  })
})

test('login(claude): a logout beats a token exchange that is still running', async () => {
  await inIsolatedHome(async () => {
    const flows = new OAuthFlowManager()
    const controller = makeController(() => undefined, flows)
    const { authorizeUrl } = await controller.login('claude')
    const held = await deliverCallback(authorizeUrl, 'old-oauth')
    try {
      await controller.logout('claude', accountKeyOf('claude', FAKE_SESSION))
      assert.equal(
        (await listAccounts('claude')).length,
        0,
        'the logout cleared the store',
      )

      held.release()
      await controller.settled('claude')
      assert.equal(
        (await listAccounts('claude')).length,
        0,
        'the superseded exchange did not restore the session',
      )
      assert.equal((await controller.status('claude')).accounts.length, 0)
    } finally {
      held.restore()
    }
  })
})

test('claude: an import and a logout fired together settle in call order', async () => {
  await inIsolatedHome(async () => {
    // Both endpoints read-modify-write the same store file. Fired without an
    // await between them they would race there, so the writes are queued per
    // provider and the later call is the one that survives.
    const controller = makeController(() => ({
      ...FAKE_SESSION,
      accessToken: 'imported-cli',
    }))
    const importing = controller.login('claude')
    const loggingOut = controller.logout(
      'claude',
      accountKeyOf('claude', FAKE_SESSION),
    )
    await Promise.all([importing, loggingOut])
    assert.equal(
      (await listAccounts('claude')).length,
      0,
      'the logout was the later call, so it wins',
    )
  })
})

// ---------------------------------------------------------------------------
// The same endpoints through the plugin's RPC channel
// ---------------------------------------------------------------------------

/** Mount the plugin with a fake llm/connection host; return the RPC handler. */
async function mountPlugin(): Promise<FakeConnectionHandler> {
  const ctx = new Context()
  ctx.provide('llm', {
    registerAdapter: () => Object.assign(() => {}, { replace: () => {} }),
  })
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  // codexClientVersion pins the presented version so `status` never reaches
  // for the npm registry (the hermetic run blocks it); the config branch is
  // the deterministic one for a mounted-plugin test.
  ctx.plugin(plugin, { providers: ['codex'], codexClientVersion: '0.153.4' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(fake.registered(), 'the subscriptions-auth routes were registered')
  return fake.handler
}

function signal(): AbortSignal {
  return new AbortController().signal
}

interface StatusValue {
  providers: Record<string, { accounts: unknown[]; busy: boolean }>
}

/** Unwrap a successful RPC result, failing the test with its error otherwise. */
function okValue<T>(result: RpcResult<unknown>, what: string): T {
  assert.ok(result.ok, `${what}: ${result.ok ? '' : result.error.message}`)
  return result.value as T
}

test('auth RPC: status / login / cancel round trip', async () => {
  await inIsolatedHome(async () => {
    // Driven through codex, whose login always takes the OAuth branch: this
    // covers the endpoint routing and the status shape the Settings page
    // consumes, without needing a credential reader injected anywhere.
    const handler = await mountPlugin()

    const before = okValue<StatusValue>(
      await handler('status', {}, signal()),
      'status',
    )
    assert.equal(before.providers.codex.accounts.length, 0)
    assert.equal(before.providers.codex.busy, false)

    try {
      const login = okValue<{ authorizeUrl: string }>(
        await handler('login', { provider: 'codex' }, signal()),
        'login',
      )
      assert.ok(
        login.authorizeUrl.startsWith('https://'),
        'login returns an authorize URL',
      )

      const during = okValue<StatusValue>(
        await handler('status', {}, signal()),
        'status while busy',
      )
      assert.equal(during.providers.codex.busy, true)
    } finally {
      okValue(
        await handler('cancel', { provider: 'codex' }, signal()),
        'cancel',
      )
    }

    const after = okValue<StatusValue>(
      await handler('status', {}, signal()),
      'status after cancel',
    )
    assert.equal(after.providers.codex.busy, false)
  })
})

test('auth RPC: an unknown provider is rejected, not dispatched', async () => {
  await inIsolatedHome(async () => {
    const handler = await mountPlugin()
    const result = await handler('login', { provider: 'gemini' }, signal())
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error.code, 'bad-request')
  })
})

test('login(antigravity): no client configuration opens the Google PKCE authorization flow', async () => {
  await inIsolatedHome(() =>
    withEnv('ANTIGRAVITY_CLIENT_ID', '', () =>
      withEnv('ANTIGRAVITY_CLIENT_SECRET', '', async () => {
        const controller = makeController(() => undefined)
        try {
          const { authorizeUrl } = await controller.login('antigravity')
          const url = new URL(authorizeUrl)
          assert.equal(
            url.origin + url.pathname,
            'https://accounts.google.com/o/oauth2/v2/auth',
          )
          assert.match(
            url.searchParams.get('client_id') ?? '',
            /\.apps\.googleusercontent\.com$/,
          )
          assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
          assert.equal(url.searchParams.get('access_type'), 'offline')
          assert.ok((url.searchParams.get('state') ?? '').length >= 43)
          assert.equal(
            new URL(url.searchParams.get('redirect_uri')!).pathname,
            '/oauth-callback',
          )
          assert.equal(url.searchParams.has('client_secret'), false)
        } finally {
          await controller.cancel('antigravity')
        }
      }),
    ),
  )
})
