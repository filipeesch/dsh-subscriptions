import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ClaudeSession } from './store.js'

const PRIMARY_SERVICE = 'Claude Code-credentials'

interface RawCreds {
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  scopes?: string[] | string
  subscriptionType?: string
  emailAddress?: string
}

interface CredentialBlob {
  claudeAiOauth?: RawCreds
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  scopes?: string[] | string
  subscriptionType?: string
  emailAddress?: string
}

const DEFAULT_SCOPES =
  'user:profile user:inference user:sessions:claude_code user:mcp_servers'

function toSession(data: RawCreds): ClaudeSession | undefined {
  // Empty-string tokens (seen from a corrupted Keychain item left by a Claude
  // Code logout) pass the typeof gate but are useless and would poison the
  // auth store — a single such entry fails every provider's status read.
  if (
    typeof data.accessToken !== 'string' ||
    data.accessToken.length === 0 ||
    typeof data.refreshToken !== 'string' ||
    data.refreshToken.length === 0 ||
    typeof data.expiresAt !== 'number' ||
    !Number.isFinite(data.expiresAt)
  ) {
    return undefined
  }
  const scopes = Array.isArray(data.scopes)
    ? data.scopes.join(' ')
    : typeof data.scopes === 'string'
      ? data.scopes
      : DEFAULT_SCOPES
  return {
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt: Math.trunc(data.expiresAt),
    scopes,
    ...(typeof data.emailAddress === 'string'
      ? { emailAddress: data.emailAddress }
      : {}),
    ...(typeof data.subscriptionType === 'string'
      ? { subscriptionType: data.subscriptionType }
      : {}),
  }
}

function parseBlob(raw: string): ClaudeSession | undefined {
  let parsed: CredentialBlob
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  return toSession(parsed.claudeAiOauth ?? parsed)
}

function credentialsFilePath(): string {
  return join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    '.credentials.json',
  )
}

function readKeychainRaw(): string | undefined {
  try {
    return execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', PRIMARY_SERVICE, '-w'],
      {
        timeout: 3000,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    ).trim()
  } catch {
    return undefined
  }
}

function readFileRaw(): string | undefined {
  try {
    return readFileSync(credentialsFilePath(), 'utf8')
  } catch {
    return undefined
  }
}

/** Read the current Claude Code session from its source of truth: macOS Keychain, falling back to the credentials file. */
export function readClaudeCodeCredentials(): ClaudeSession | undefined {
  if (process.platform === 'darwin') {
    const raw = readKeychainRaw()
    const session = raw !== undefined ? parseBlob(raw) : undefined
    if (session) return session
  }
  const raw = readFileRaw()
  return raw !== undefined ? parseBlob(raw) : undefined
}

function blobMatches(raw: string, expectedAccessToken: string): boolean {
  return parseBlob(raw)?.accessToken === expectedAccessToken
}

function getKeychainAccountName(): string | undefined {
  try {
    const output = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', PRIMARY_SERVICE],
      {
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    return /"acct"<blob>="([^"]*)"/.exec(output)?.[1]
  } catch {
    return undefined
  }
}

/** Merge fresh tokens into an existing raw blob, preserving unrelated fields. */
function mergeIntoBlob(
  existingRaw: string,
  next: ClaudeSession,
): string | undefined {
  let parsed: CredentialBlob
  try {
    parsed = JSON.parse(existingRaw)
  } catch {
    return undefined
  }
  const target = (parsed.claudeAiOauth ?? parsed) as RawCreds
  target.accessToken = next.accessToken
  target.refreshToken = next.refreshToken
  target.expiresAt = next.expiresAt
  return JSON.stringify(parsed)
}

/**
 * Write a refreshed session back to Claude Code's own credential store, so
 * the `claude` CLI and any other consumer of the same account see the token
 * we just rotated. A stale-blob mismatch (something else rotated it first)
 * is a no-op — the caller already has that other rotation via readClaudeCodeCredentials.
 * @param next - the freshly refreshed session to persist.
 * @param expectedPriorAccessToken - the access token this refresh started from.
 * @returns whether the write-back succeeded.
 */
export function writeBackClaudeCodeCredentials(
  next: ClaudeSession,
  expectedPriorAccessToken: string,
): boolean {
  if (process.platform === 'darwin') {
    const raw = readKeychainRaw()
    if (raw === undefined || !blobMatches(raw, expectedPriorAccessToken))
      return false
    const updated = mergeIntoBlob(raw, next)
    if (updated === undefined) return false
    const account = getKeychainAccountName() ?? PRIMARY_SERVICE
    try {
      execFileSync(
        '/usr/bin/security',
        [
          'add-generic-password',
          '-s',
          PRIMARY_SERVICE,
          '-a',
          account,
          '-w',
          updated,
          '-U',
        ],
        {
          timeout: 2000,
          stdio: 'ignore',
        },
      )
      return true
    } catch {
      return false
    }
  }
  const path = credentialsFilePath()
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  if (!blobMatches(raw, expectedPriorAccessToken)) return false
  const updated = mergeIntoBlob(raw, next)
  if (updated === undefined) return false
  try {
    const dir = dirname(path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, updated, { encoding: 'utf8', mode: 0o600 })
    chmodSync(path, 0o600)
    return true
  } catch {
    return false
  }
}

/** The identity fields the profile endpoint reports for one access token. */
export type ClaudeIdentity = Pick<
  ClaudeSession,
  'emailAddress' | 'subscriptionType'
>

/** Injected seams for {@link refreshClaudeSynced}, defaulting to the real store. */
export interface ClaudeCodeSyncOptions {
  /** Read Claude Code's own stored session. */
  readCredentials?: () => ClaudeSession | undefined
  /** Persist a refreshed session back to Claude Code's store. */
  writeBack?: (next: ClaudeSession, expectedPriorAccessToken: string) => boolean
  /**
   * Identity of one access token, from the provider's profile endpoint.
   * Absent means identity cannot be established, so credentials that differ
   * from the stored session's are never adopted.
   */
  readProfile?: (accessToken: string) => Promise<ClaudeIdentity>
  /**
   * Whether the stored session is this installation's only Claude account.
   * Absent reads as false, so unverifiable credentials are never adopted.
   */
  isSoleAccount?: () => Promise<boolean>
}

/** How much of the session's remaining life still counts as usable. */
const FRESH_MARGIN_MS = 60_000

/** Whether a session serves a request without a refresh. */
function isFresh(session: ClaudeSession): boolean {
  return session.expiresAt > Date.now() + FRESH_MARGIN_MS
}

/**
 * Keep what a stored session carries that a refresh or Claude Code's store does
 * not return. Dropping a known e-mail would strand the account's key and lose
 * its label in Settings; dropping `keychainBound` would end the sync this
 * module exists for, because only a bound account consults the store at all.
 */
function keepIdentity(
  next: ClaudeSession,
  known: ClaudeSession,
): ClaudeSession {
  return {
    ...next,
    ...(next.emailAddress === undefined && known.emailAddress !== undefined
      ? { emailAddress: known.emailAddress }
      : {}),
    ...(next.subscriptionType === undefined &&
    known.subscriptionType !== undefined
      ? { subscriptionType: known.subscriptionType }
      : {}),
    ...(next.keychainBound === undefined && known.keychainBound !== undefined
      ? { keychainBound: known.keychainBound }
      : {}),
  }
}

/** Whether a profile's e-mail names the stored account, ignoring case. */
function sameAccount(email: string | undefined, known: string): boolean {
  return email !== undefined && email.toLowerCase() === known.toLowerCase()
}

/**
 * One refresh at a time, because every Claude account in this installation
 * reads and writes the same Claude Code credential store. The background sync
 * timer starts a refresh per bound account without waiting for the previous
 * one, so two accounts would otherwise read the CLI's single-use refresh token
 * and the second spend would be rejected — costing an account that still works
 * its session.
 */
let syncChain: Promise<unknown> = Promise.resolve()

/**
 * Run one refresh after every refresh already queued, so the credential read
 * inside it sees what the previous one wrote back.
 * @param run - the whole refresh, credential read included.
 * @returns whatever `run` returns.
 */
function serializeSync<T>(run: () => Promise<T>): Promise<T> {
  const next = syncChain.then(run, run)
  syncChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/**
 * Refresh a Claude session, first checking whether Claude Code's own store
 * already holds a fresher token (rotated by the `claude` CLI or another
 * consumer) before hitting the OAuth endpoint ourselves — and writing our own
 * refresh back to that store so every consumer of the account stays synced.
 *
 * With several subscriptions on one machine the store belongs to whichever
 * account the CLI is logged in as, so its credentials replace the stored
 * session only when the profile endpoint attributes their token to the same
 * e-mail. Another account's credentials are left for that account: this one
 * refreshes with its own refresh token and writes nothing back. A source token
 * that cannot be refreshed establishes no identity either, and is not this
 * account's failure.
 *
 * Refreshes are serialised process-wide because they share that one store; a
 * caller therefore sees the rotation the previous refresh wrote back.
 *
 * @param session - the session TokenManager wants refreshed.
 * @param doRefresh - the actual OAuth refresh-token grant (network call).
 * @param options - injected credential store, profile lookup, and account count.
 * @returns the freshest session this account may use.
 */
export function refreshClaudeSynced(
  session: ClaudeSession,
  doRefresh: (session: ClaudeSession) => Promise<ClaudeSession>,
  options: ClaudeCodeSyncOptions = {},
): Promise<ClaudeSession> {
  return serializeSync(() => refreshClaudeLocked(session, doRefresh, options))
}

/**
 * The resolution order documented on {@link refreshClaudeSynced}, run inside
 * the store lock.
 * @param session - the session TokenManager wants refreshed.
 * @param doRefresh - the OAuth refresh-token grant.
 * @param options - injected credential store, profile lookup, and account count.
 * @returns the freshest session this account may use.
 */
async function refreshClaudeLocked(
  session: ClaudeSession,
  doRefresh: (session: ClaudeSession) => Promise<ClaudeSession>,
  options: ClaudeCodeSyncOptions,
): Promise<ClaudeSession> {
  const read = options.readCredentials ?? readClaudeCodeCredentials
  const writeBack = options.writeBack ?? writeBackClaudeCodeCredentials
  const readProfile =
    options.readProfile ?? ((): Promise<ClaudeIdentity> => Promise.resolve({}))
  const fromSource = read()

  /** The identity of one token; a failed lookup leaves it unestablished. */
  const identityOf = async (accessToken: string): Promise<ClaudeIdentity> => {
    try {
      return await readProfile(accessToken)
    } catch {
      return {}
    }
  }

  /** Refresh the stored session with its own grant; the CLI's store is not ours to touch. */
  const ownRefresh = async (): Promise<ClaudeSession> => {
    if (isFresh(session)) return session
    return keepIdentity(await doRefresh(session), session)
  }

  /**
   * Treat Claude Code's credentials as this account's, as a single-account
   * installation always has: adopt a valid token, and refresh plus write back
   * an expired one so the CLI keeps the rotation it started.
   */
  const adoptSource = async (source: ClaudeSession): Promise<ClaudeSession> => {
    if (isFresh(source)) return keepIdentity(source, session)
    const next = await doRefresh(source)
    writeBack(next, source.accessToken)
    return keepIdentity(next, session)
  }

  // Nothing in the store, or the token the session already carries: this is the
  // account's own rotation, so the single-account behavior applies in full.
  if (
    fromSource === undefined ||
    fromSource.accessToken === session.accessToken
  ) {
    if (isFresh(session)) return session
    const next = await doRefresh(session)
    writeBack(next, session.accessToken)
    return keepIdentity(next, session)
  }

  const known = session.emailAddress
  if (known === undefined) {
    // Nothing to compare the credentials against. Only a sole Claude account
    // may keep adopting them; beside another account they may be that one's.
    const sole = (await options.isSoleAccount?.()) ?? false
    return sole ? adoptSource(fromSource) : ownRefresh()
  }

  if (isFresh(fromSource)) {
    const identity = await identityOf(fromSource.accessToken)
    return sameAccount(identity.emailAddress, known)
      ? keepIdentity(fromSource, session)
      : ownRefresh()
  }

  // The CLI's token expired: refreshing it is the only way to learn which
  // account it belongs to, and the result goes back to the store because the
  // CLI started that rotation. Only a matching account keeps it.
  let rotated: ClaudeSession
  try {
    rotated = await doRefresh(fromSource)
  } catch {
    // The CLI's token was never this account's, so its rejection says nothing
    // about this login: identity stays unestablished and the stored account
    // refreshes with its own token. Letting the error escape would classify
    // this account as permanently failed and delete a session that still works.
    return ownRefresh()
  }
  writeBack(rotated, fromSource.accessToken)
  const identity = await identityOf(rotated.accessToken)
  return sameAccount(identity.emailAddress, known)
    ? keepIdentity(rotated, session)
    : ownRefresh()
}
