/**
 * Claude account identity: Claude Code's credentials may replace a stored
 * account's session only when both are the same subscription.
 *
 * Every test injects the credential reader, the write-back, and the profile
 * lookup, so nothing here reads or writes this machine's credentials. The
 * Keychain guard is imported first: it records any `security` invocation, and
 * the last test fails this file if production code ever reached it.
 *
 * The first test is the defect this change exists for, taken from the isolated
 * probe: a personal keychain-bound session whose token expired, with the CLI
 * logged in as the company account. Before the guard, the personal entry stored
 * the company's tokens and both subscriptions spent one quota.
 */
import { refusedChildProcessCalls } from './keychain-guard.js'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { refreshClaudeSynced } from '../src/auth/claude-code-creds.js'
import type {
  ClaudeCodeSyncOptions,
  ClaudeIdentity,
} from '../src/auth/claude-code-creds.js'
import { syncedClaudeRefresh } from '../src/providers/registration.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { AccountStoreIo } from '../src/providers/accounts.js'
import { OAuthEndpointError } from '../src/providers/common.js'
import { isClaudePermanentRefreshError } from '../src/providers/claude.js'
import {
  authFilePath,
  listAccounts,
  saveAccountSession,
} from '../src/auth/store.js'
import type { AccountEntry, ClaudeSession } from '../src/auth/store.js'

const TEMP_DIRS: string[] = []

/** A temp directory removed when the file finishes, fake stores and all. */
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

/**
 * Run inside a private harness home. The real session store writes there, so a
 * test can exercise `saveAccountSession` itself instead of a fake.
 */
async function inIsolatedHome<T>(run: () => Promise<T>): Promise<T> {
  const home = tempDir('claude-identity-home-')
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.ok(
      authFilePath().startsWith(home),
      'the session store resolves inside the temp home',
    )
    return await run()
  } finally {
    restoreEnv('DSH_HOME', saved)
  }
}

const HOUR_MS = 3_600_000

/** A token that still works. */
const fresh = (): number => Date.now() + HOUR_MS

/** A token that has already expired. */
const expired = (): number => Date.now() - 60_000

/** The personal subscription's stored session, bound to Claude Code's store. */
const PERSONAL: ClaudeSession = {
  accessToken: 'personal-at',
  refreshToken: 'personal-rt',
  expiresAt: expired(),
  scopes: 'user:inference',
  emailAddress: 'personal@example.test',
  subscriptionType: 'max',
  keychainBound: true,
}

/** A legacy bound session stored before identity was persisted. */
const LEGACY: ClaudeSession = {
  accessToken: 'legacy-at',
  refreshToken: 'legacy-rt',
  expiresAt: expired(),
  scopes: 'user:inference',
  keychainBound: true,
}

/** The company account's credentials as Claude Code would hold them. */
function companyCredentials(): ClaudeSession {
  return {
    accessToken: 'company-at',
    refreshToken: 'company-rt',
    expiresAt: fresh(),
    scopes: 'user:inference',
  }
}

/** One recorded write-back, in call order. */
interface WriteBack {
  next: ClaudeSession
  expectedPriorAccessToken: string
}

/** What one refresh did, as the assertions need to see it. */
interface SyncRun {
  result: ClaudeSession
  /** Sessions handed to the OAuth grant, in call order. */
  refreshes: ClaudeSession[]
  writeBacks: WriteBack[]
  /** Access tokens the profile was asked about, in call order. */
  lookups: string[]
}

/**
 * The deterministic OAuth grant: a fresh token pair derived from the request,
 * and exactly the fields `refreshClaude` returns. The binding flag is
 * deliberately absent, because the token endpoint knows nothing about it.
 */
function grant(session: ClaudeSession): Promise<ClaudeSession> {
  return Promise.resolve({
    accessToken: `${session.refreshToken}-next-at`,
    refreshToken: `${session.refreshToken}-next-rt`,
    expiresAt: fresh(),
    scopes: session.scopes,
    ...(session.emailAddress === undefined
      ? {}
      : { emailAddress: session.emailAddress }),
    ...(session.subscriptionType === undefined
      ? {}
      : { subscriptionType: session.subscriptionType }),
  })
}

interface SyncOptions {
  /** What Claude Code's store holds; absent means an empty store. */
  source?: ClaudeSession
  /** Whether the stored session is the installation's only Claude account. */
  sole?: boolean
  /** Profile answers by access token; a missing entry is the failure answer. */
  profiles?: Record<string, ClaudeIdentity>
  /** Whether the profile lookup itself throws. */
  profileThrows?: boolean
  /** The grant; defaults to {@link grant}. */
  doRefresh?: (session: ClaudeSession) => Promise<ClaudeSession>
}

/** Run one refresh with every credential seam recorded. */
async function runSync(
  session: ClaudeSession,
  options: SyncOptions = {},
): Promise<SyncRun> {
  const runs: SyncRun = {
    result: session,
    refreshes: [],
    writeBacks: [],
    lookups: [],
  }
  const doRefresh = options.doRefresh ?? grant
  runs.result = await refreshClaudeSynced(
    session,
    async (requested) => {
      runs.refreshes.push(requested)
      return doRefresh(requested)
    },
    {
      readCredentials: () => options.source,
      writeBack: (next, expectedPriorAccessToken) => {
        runs.writeBacks.push({ next, expectedPriorAccessToken })
        return true
      },
      readProfile: async (accessToken) => {
        runs.lookups.push(accessToken)
        if (options.profileThrows === true)
          throw new Error('profile unavailable')
        return options.profiles?.[accessToken] ?? {}
      },
      isSoleAccount: async () => options.sole ?? false,
    },
  )
  return runs
}

/** The tokens one session carries, for a message that names the wrong account. */
function tokensOf(session: ClaudeSession): string {
  return session.accessToken
}

// ---------------------------------------------------------------------------
// The defect: another account's credentials in Claude Code's store
// ---------------------------------------------------------------------------

test('a bound personal session refreshes with its own token while the CLI holds the company account', async () => {
  const run = await runSync(PERSONAL, {
    source: companyCredentials(),
    profiles: { 'company-at': { emailAddress: 'company@example.test' } },
  })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['personal-rt'],
    "the personal refresh token is spent, not the CLI account's",
  )
  assert.equal(tokensOf(run.result), 'personal-rt-next-at')
  assert.equal(run.result.emailAddress, 'personal@example.test')
  assert.equal(
    run.result.keychainBound,
    true,
    'the account stays bound to the CLI store across the refresh',
  )
  assert.deepEqual(
    run.writeBacks,
    [],
    'the CLI holds another account, so its store is not written',
  )
})

test('an expired CLI token of another account is refreshed and written back without replacing the session', async () => {
  const source: ClaudeSession = {
    accessToken: 'company-at',
    refreshToken: 'company-rt',
    expiresAt: expired(),
    scopes: 'user:inference',
  }
  const run = await runSync(PERSONAL, {
    source,
    profiles: {
      'company-rt-next-at': { emailAddress: 'company@example.test' },
    },
  })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['company-rt', 'personal-rt'],
    'the CLI token is refreshed to learn its account, then this account refreshes itself',
  )
  assert.deepEqual(
    run.writeBacks.map((writeBack) => writeBack.expectedPriorAccessToken),
    ['company-at'],
    'the CLI receives the rotation it started, and only that one',
  )
  assert.equal(tokensOf(run.result), 'personal-rt-next-at')
  assert.equal(run.result.emailAddress, 'personal@example.test')
})

test('credentials whose profile cannot be read are not adopted', async () => {
  // A failed or empty profile is the "account cannot be established" case: the
  // store could be either subscription, so the stored one keeps its own token.
  const run = await runSync(PERSONAL, { source: companyCredentials() })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['personal-rt'],
  )
  assert.equal(tokensOf(run.result), 'personal-rt-next-at')
  assert.deepEqual(run.writeBacks, [])
})

test('a throwing profile lookup is not adopted either', async () => {
  // The shipped lookup answers {} instead of throwing; this pins the guard for
  // an injected reader that does throw, so a caller's bug cannot adopt tokens.
  const run = await runSync(PERSONAL, {
    source: companyCredentials(),
    profileThrows: true,
  })
  assert.equal(tokensOf(run.result), 'personal-rt-next-at')
})

// ---------------------------------------------------------------------------
// The same account: today's single-account sync, unchanged
// ---------------------------------------------------------------------------

test("the CLI's valid token of the same account replaces the stored session without a refresh", async () => {
  const source: ClaudeSession = {
    ...companyCredentials(),
    accessToken: 'rotated-at',
  }
  const run = await runSync(PERSONAL, {
    source,
    profiles: { 'rotated-at': { emailAddress: 'personal@example.test' } },
  })
  assert.deepEqual(run.refreshes, [], 'a valid rotation needs no network')
  assert.equal(tokensOf(run.result), 'rotated-at')
  assert.equal(run.result.keychainBound, true)
  assert.equal(
    run.result.emailAddress,
    'personal@example.test',
    'the stored label survives a blob that carries none',
  )
  assert.deepEqual(run.writeBacks, [])
})

test('the e-mail comparison ignores case', async () => {
  const source: ClaudeSession = {
    ...companyCredentials(),
    accessToken: 'rotated-at',
  }
  const run = await runSync(PERSONAL, {
    source,
    profiles: { 'rotated-at': { emailAddress: 'PErsonal@Example.Test' } },
  })
  assert.equal(tokensOf(run.result), 'rotated-at')
})

test('an expired CLI token of the same account is refreshed once and written back', async () => {
  const source: ClaudeSession = {
    ...companyCredentials(),
    expiresAt: expired(),
  }
  const run = await runSync(PERSONAL, {
    source,
    profiles: {
      'company-rt-next-at': { emailAddress: 'personal@example.test' },
    },
  })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['company-rt'],
    'one refresh, on the CLI token',
  )
  assert.deepEqual(
    run.writeBacks.map((writeBack) => writeBack.expectedPriorAccessToken),
    ['company-at'],
  )
  assert.equal(tokensOf(run.result), 'company-rt-next-at')
  assert.equal(run.result.emailAddress, 'personal@example.test')
})

// ---------------------------------------------------------------------------
// Legacy sessions with no e-mail
// ---------------------------------------------------------------------------

test('a legacy bound session adopts the CLI while it is the only Claude account', async () => {
  const run = await runSync(LEGACY, {
    source: companyCredentials(),
    sole: true,
  })
  assert.deepEqual(run.refreshes, [], 'the CLI rotation is adopted as before')
  assert.equal(tokensOf(run.result), 'company-at')
})

test('a legacy bound session refreshes the CLI token it adopts when that token expired', async () => {
  const source: ClaudeSession = {
    ...companyCredentials(),
    expiresAt: expired(),
  }
  const run = await runSync(LEGACY, { source, sole: true })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['company-rt'],
  )
  assert.deepEqual(
    run.writeBacks.map((writeBack) => writeBack.expectedPriorAccessToken),
    ['company-at'],
    'a sole Claude Code user keeps the write-back that keeps the CLI working',
  )
  assert.equal(tokensOf(run.result), 'company-rt-next-at')
})

test('a legacy bound session beside another account does not adopt the CLI', async () => {
  const run = await runSync(LEGACY, {
    source: companyCredentials(),
    sole: false,
  })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['legacy-rt'],
    'an unverifiable credential could belong to the other account',
  )
  assert.equal(tokensOf(run.result), 'legacy-rt-next-at')
  assert.deepEqual(run.writeBacks, [])
})

// ---------------------------------------------------------------------------
// The account's own rotation, with no other account in the store
// ---------------------------------------------------------------------------

test("a store holding the session's own token refreshes it and writes it back", async () => {
  const stored: ClaudeSession = {
    ...PERSONAL,
    expiresAt: expired(),
    accessToken: 'personal-at',
  }
  const run = await runSync(stored, {
    source: { ...stored },
    profiles: {},
  })
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['personal-rt'],
  )
  assert.deepEqual(
    run.writeBacks.map((writeBack) => writeBack.expectedPriorAccessToken),
    ['personal-at'],
  )
  assert.equal(
    run.result.keychainBound,
    true,
    'a plain refresh must not silently unbind the account',
  )
})

test('an empty store leaves the stored session to refresh on its own', async () => {
  const run = await runSync(PERSONAL, {})
  assert.deepEqual(
    run.refreshes.map((session) => session.refreshToken),
    ['personal-rt'],
  )
  assert.deepEqual(
    run.writeBacks.map((writeBack) => writeBack.expectedPriorAccessToken),
    ['personal-at'],
    'the write-back is attempted as before and succeeds only for a matching blob',
  )
})

// ---------------------------------------------------------------------------
// Through the account token manager: two accounts, one CLI entry
// ---------------------------------------------------------------------------

/** An in-memory account store: the only I/O these manager tests perform. */
interface MemoryStore {
  sessions: Map<string, ClaudeSession>
  io: AccountStoreIo<ClaudeSession>
}

function memoryStore(initial: Record<string, ClaudeSession>): MemoryStore {
  const sessions = new Map(Object.entries(initial))
  return {
    sessions,
    io: {
      list: async () =>
        [...sessions].map(([key, session]) => ({ key, session })),
      get: async (account) =>
        account === undefined ? undefined : sessions.get(account),
      save: async (account, session) => {
        sessions.set(account, session)
      },
      remove: async (account) => {
        sessions.delete(account)
      },
    },
  }
}

/**
 * `buildClaudeProvider`'s refresh wiring under test: a bound session goes
 * through the shipped sync, anything else through the grant.
 *
 * @param options.io - storage; the real store when omitted.
 * @param options.seams - injected credential store and profile lookups.
 * @param options.doRefresh - the grant; defaults to {@link grant}.
 * @param options.isPermanent - the provider's permanent-failure classifier; the
 *   real one matters whenever a test asserts an account survives.
 * @returns the account manager the provider would build.
 */
function claudeManager(options: {
  io?: AccountStoreIo<ClaudeSession>
  seams: ClaudeCodeSyncOptions
  doRefresh?: (session: ClaudeSession) => Promise<ClaudeSession>
  isPermanent?: (error: unknown) => boolean
}): AccountTokenManager<ClaudeSession> {
  const doRefresh = options.doRefresh ?? grant
  const isPermanent = options.isPermanent ?? (() => false)
  let synced: ((session: ClaudeSession) => Promise<ClaudeSession>) | undefined
  // The sync asks the manager for the stored accounts, and the manager needs the
  // refresh to exist first; this holder is wired immediately after construction.
  let list: () => Promise<readonly AccountEntry<ClaudeSession>[]> = () =>
    Promise.reject(new Error('the account manager is not wired yet'))
  const setup = {
    provider: 'claude' as const,
    displayName: 'Claude (Subscription)',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (session: ClaudeSession) => {
        if (session.keychainBound !== true) return doRefresh(session)
        synced ??= syncedClaudeRefresh(() => list(), options.seams, doRefresh)
        return synced(session)
      },
      isPermanent,
    }),
  }
  const tokens =
    options.io === undefined
      ? new AccountTokenManager<ClaudeSession>(setup)
      : new AccountTokenManager<ClaudeSession>({ ...setup, io: options.io })
  list = () => tokens.list()
  return tokens
}

/** An account manager on in-memory storage. */
function boundTokens(
  store: MemoryStore,
  seams: ClaudeCodeSyncOptions,
  doRefresh?: (session: ClaudeSession) => Promise<ClaudeSession>,
  isPermanent?: (error: unknown) => boolean,
): AccountTokenManager<ClaudeSession> {
  return claudeManager({
    io: store.io,
    seams,
    ...(doRefresh === undefined ? {} : { doRefresh }),
    ...(isPermanent === undefined ? {} : { isPermanent }),
  })
}

test('two bound accounts keep their own tokens when both refresh', async () => {
  const store = memoryStore({
    'personal@example.test': { ...PERSONAL },
    'company@example.test': {
      accessToken: 'company-stored-at',
      refreshToken: 'company-stored-rt',
      expiresAt: expired(),
      scopes: 'user:inference',
      emailAddress: 'company@example.test',
      keychainBound: true,
    },
  })
  // The CLI is logged in as the company account, already holding a rotation the
  // plugin has not seen.
  let cli: ClaudeSession = {
    accessToken: 'cli-company-at',
    refreshToken: 'cli-company-rt',
    expiresAt: fresh(),
    scopes: 'user:inference',
  }
  const tokens = boundTokens(store, {
    readCredentials: () => cli,
    writeBack: () => true,
    readProfile: async (accessToken) =>
      accessToken.startsWith('cli-company')
        ? { emailAddress: 'company@example.test' }
        : {},
  })
  const personal = await tokens.session('personal@example.test')
  const company = await tokens.session('company@example.test')

  assert.equal(
    tokensOf(personal),
    'personal-rt-next-at',
    'the personal account refreshed with its own token',
  )
  assert.equal(personal.emailAddress, 'personal@example.test')
  assert.equal(tokensOf(company), 'cli-company-at')
  assert.equal(company.emailAddress, 'company@example.test')
  assert.notEqual(tokensOf(personal), tokensOf(company))
  assert.equal(
    store.sessions.get('personal@example.test')?.accessToken,
    'personal-rt-next-at',
  )
  assert.equal(
    store.sessions.get('company@example.test')?.accessToken,
    'cli-company-at',
  )
  assert.equal(
    store.sessions.get('personal@example.test')?.keychainBound,
    true,
    'refreshing did not unbind the personal account',
  )

  // Second round, after a refresh has already been stored: the CLI rotates the
  // company token again. A bound account must still adopt that rotation — if the
  // refresh had dropped the binding flag, this refresh would spend the company
  // refresh token itself and store its own pair instead.
  cli = {
    accessToken: 'cli-company-2-at',
    refreshToken: 'cli-company-2-rt',
    expiresAt: fresh(),
    scopes: 'user:inference',
  }
  const companyAgain = await tokens.session('company@example.test', true)
  assert.equal(tokensOf(companyAgain), 'cli-company-2-at')
  assert.equal(store.sessions.get('company@example.test')?.keychainBound, true)
})

test('a bound account without an e-mail learns it after a refresh, under its original key', async () => {
  const store = memoryStore({ 'token-legacy': { ...LEGACY } })
  const tokens = boundTokens(store, {
    readCredentials: () => undefined,
    writeBack: () => true,
    readProfile: async () => ({
      emailAddress: 'personal@example.test',
      subscriptionType: 'max',
    }),
  })
  const session = await tokens.session('token-legacy')
  assert.equal(session.emailAddress, 'personal@example.test')
  assert.equal(session.subscriptionType, 'max')
  assert.equal(tokensOf(session), 'legacy-rt-next-at')
  assert.deepEqual(
    [...store.sessions.keys()],
    ['token-legacy'],
    'the learned label does not move the account to another key',
  )
})

test('a failed profile lookup after a refresh keeps the rotated tokens', async () => {
  const store = memoryStore({ 'token-legacy': { ...LEGACY } })
  const tokens = boundTokens(store, {
    readCredentials: () => undefined,
    writeBack: () => true,
    readProfile: async () => {
      throw new Error('profile unavailable')
    },
  })
  const session = await tokens.session('token-legacy')
  assert.equal(tokensOf(session), 'legacy-rt-next-at')
  assert.equal(session.emailAddress, undefined)
  assert.equal(
    store.sessions.get('token-legacy')?.accessToken,
    'legacy-rt-next-at',
  )
})

// ---------------------------------------------------------------------------
// The real credential store stays untouched
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Round 1 review corrections
// ---------------------------------------------------------------------------

test('a learned e-mail updates a bound account under its own key, never its twin', async () => {
  await inIsolatedHome(async () => {
    // A: a legacy keychain import — token-hash key, no e-mail, expired.
    // X: the same subscription signed in through the browser, keyed by e-mail.
    // A's refresh learns the e-mail, which is the same subscription as X. The
    // learned label must not move the write into X: A would keep a spent token
    // and its next request would be rejected and removed, taking its key — and
    // whatever is bound to it — with it.
    await saveAccountSession('claude', 'token-A', {
      accessToken: 'A-at',
      refreshToken: 'A-rt',
      expiresAt: expired(),
      scopes: 'user:inference',
      keychainBound: true,
    })
    await saveAccountSession('claude', 'me@x.test', {
      accessToken: 'X-at',
      refreshToken: 'X-rt',
      expiresAt: fresh(),
      scopes: 'user:inference',
      emailAddress: 'me@x.test',
    })
    const grants: string[] = []
    const tokens = claudeManager({
      seams: {
        readCredentials: () => undefined,
        writeBack: () => true,
        readProfile: async () => ({ emailAddress: 'me@x.test' }),
      },
      doRefresh: async (session) => {
        grants.push(session.refreshToken)
        return {
          accessToken: `${session.refreshToken}-next-at`,
          refreshToken: `${session.refreshToken}-next-rt`,
          expiresAt: fresh(),
          scopes: session.scopes,
        }
      },
    })
    const first = await tokens.session('token-A')
    assert.equal(first.accessToken, 'A-rt-next-at')
    assert.equal(first.emailAddress, 'me@x.test')

    const stored = new Map(
      (await listAccounts('claude')).map((account) => [
        account.key,
        account.session,
      ]),
    )
    assert.deepEqual(
      [...stored.keys()].sort(),
      ['me@x.test', 'token-A'],
      'no entry was added or removed',
    )
    assert.equal(stored.get('token-A')?.accessToken, 'A-rt-next-at')
    assert.equal(stored.get('token-A')?.emailAddress, 'me@x.test')
    assert.equal(stored.get('token-A')?.keychainBound, true)
    assert.equal(
      stored.get('me@x.test')?.accessToken,
      'X-at',
      'the twin keeps its own session',
    )
    assert.equal(stored.get('me@x.test')?.keychainBound, undefined)

    // The refresh token A spent is the one it stored: a second read finds its
    // own fresh session instead of failing on a token that never reached it.
    const second = await tokens.session('token-A')
    assert.equal(second.accessToken, 'A-rt-next-at')
    assert.deepEqual(grants, ['A-rt'])
  })
})

test('a CLI token that cannot be refreshed does not remove the stored account', async () => {
  // The CLI's expired token belongs to the company account and its refresh is
  // rejected. That rejection is evidence about the CLI's credentials, not about
  // the personal login, which must refresh itself and survive.
  const store = memoryStore({ 'personal@example.test': { ...PERSONAL } })
  const cli: ClaudeSession = {
    accessToken: 'cli-company-at',
    refreshToken: 'cli-company-rt',
    expiresAt: expired(),
    scopes: 'user:inference',
  }
  const grants: string[] = []
  const writeBacks: string[] = []
  const tokens = boundTokens(
    store,
    {
      readCredentials: () => cli,
      writeBack: (_next, prior) => {
        writeBacks.push(prior)
        return true
      },
      readProfile: async () => ({ emailAddress: 'company@example.test' }),
    },
    async (session) => {
      grants.push(session.refreshToken)
      if (session.refreshToken === 'cli-company-rt') {
        throw new OAuthEndpointError(
          'the CLI token was revoked',
          400,
          'invalid_grant',
        )
      }
      return grant(session)
    },
    isClaudePermanentRefreshError,
  )

  const session = await tokens.session('personal@example.test')
  assert.equal(session.accessToken, 'personal-rt-next-at')
  assert.deepEqual(
    grants,
    ['cli-company-rt', 'personal-rt'],
    "the failed CLI attempt is followed by this account's own refresh",
  )
  assert.deepEqual(
    writeBacks,
    [],
    'a token it could not rotate is not written back',
  )
  assert.deepEqual(
    [...store.sessions.keys()],
    ['personal@example.test'],
    'the stored account survived a failure that was never its own',
  )
})

test('two bound accounts refreshing together keep both sessions and spend the CLI token once', async () => {
  const store = memoryStore({
    'personal@example.test': { ...PERSONAL },
    'company@example.test': {
      accessToken: 'company-at',
      refreshToken: 'company-rt',
      expiresAt: expired(),
      scopes: 'user:inference',
      emailAddress: 'company@example.test',
      keychainBound: true,
    },
  })
  // The CLI is logged in as the company account with an expired token whose
  // refresh token is single-use, as the provider's rotation is: a second spend
  // is rejected.
  let cli: ClaudeSession = {
    accessToken: 'cli-company-at',
    refreshToken: 'cli-company-rt',
    expiresAt: expired(),
    scopes: 'user:inference',
  }
  const spends = new Map<string, number>()
  const tokens = boundTokens(
    store,
    {
      readCredentials: () => cli,
      writeBack: (next, prior) => {
        if (cli.accessToken !== prior) return false
        cli = {
          accessToken: next.accessToken,
          refreshToken: next.refreshToken,
          expiresAt: next.expiresAt,
          scopes: 'user:inference',
        }
        return true
      },
      readProfile: async (accessToken) =>
        accessToken.startsWith('cli-company-')
          ? { emailAddress: 'company@example.test' }
          : {},
    },
    async (session) => {
      // Let both callers reach the store before either answers, so an unlocked
      // implementation reads the same CLI token twice.
      await new Promise((resolve) => setImmediate(resolve))
      spends.set(
        session.refreshToken,
        (spends.get(session.refreshToken) ?? 0) + 1,
      )
      if ((spends.get(session.refreshToken) ?? 0) > 1) {
        throw new OAuthEndpointError(
          'refresh token reused',
          400,
          'invalid_grant',
        )
      }
      return {
        accessToken: `${session.refreshToken}-next-at`,
        refreshToken: `${session.refreshToken}-next-rt`,
        expiresAt: fresh(),
        scopes: session.scopes,
        ...(session.emailAddress === undefined
          ? {}
          : { emailAddress: session.emailAddress }),
      }
    },
    isClaudePermanentRefreshError,
  )

  const [personal, company] = await Promise.all([
    tokens.session('personal@example.test'),
    tokens.session('company@example.test'),
  ])

  assert.deepEqual(
    [...store.sessions.keys()].sort(),
    ['company@example.test', 'personal@example.test'],
    'both accounts kept their sessions',
  )
  assert.equal(
    spends.get('cli-company-rt'),
    1,
    'the CLI refresh token was spent once, so no account lost a race',
  )
  assert.equal(personal.accessToken, 'personal-rt-next-at')
  assert.equal(personal.emailAddress, 'personal@example.test')
  assert.equal(
    company.accessToken,
    'cli-company-rt-next-at',
    'the second caller adopted the rotation the first one wrote back',
  )
  assert.equal(company.emailAddress, 'company@example.test')
  assert.notEqual(personal.accessToken, company.accessToken)
})

test('no test in this file reached the macOS Keychain', () => {
  // A last test rather than a setup assertion: it runs after every injected
  // path above, so a reader that silently fell back to the real store fails the
  // file instead of hiding behind the credential reader's own catch.
  assert.deepEqual(refusedChildProcessCalls, [])
})
