# Design

## Context

See proposal.md for motivation. Observed on `origin/main` (`0c38390`):

- `AccountTokenManager` keeps one `TokenManager` per account key and saves a
  refreshed session under that key (`src/providers/accounts.ts`,
  `src/providers/common.ts`). Whatever the refresh callback returns becomes the
  stored session of that key.
- `buildClaudeProvider` in `src/providers/registration.ts` calls
  `refreshClaudeSynced(session, refreshClaude)` for sessions with
  `keychainBound === true`; other sessions call `refreshClaude` directly.
- `refreshClaudeSynced` reads Claude Code's store and, when its access token
  differs from the session's, uses it as the base, returning it unrefreshed if
  it is still valid. Nothing compares accounts.
- `accountKeyOf('claude', session)` is
  `emailAddress ?? tokenHash(refreshToken)`. `SessionController.login` in
  `src/index.ts` imports with `{ ...imported, keychainBound: true }` and no
  profile read.
- A five-minute timer in `src/index.ts` calls `tokens.session(key)` for every
  bound account. It only refreshes sessions inside the preempt window, so it
  does not widen the defect but keeps bound accounts exercising it.
- `readClaudeCodeCredentials` and `writeBackClaudeCodeCredentials` read and
  write the real macOS Keychain on darwin. A test that calls them unguarded
  touches the developer's credentials.
- Whether Claude Code's credential blob includes an e-mail is not confirmed. The
  design works either way: it never relies on the blob's e-mail for identity.

## Goals / Non-Goals

**Goals:**

- Two or more Claude accounts, bound or not, never exchange tokens.
- An imported account is labelled and deduplicated by e-mail.
- Single-account Claude Code users keep today's sync behavior.

**Non-Goals:**

- No change to the storage format, pool routing, independent model entries, the
  OAuth browser flow, or other providers.
- No new UI component, button, or layout. Browser authorization cannot force the
  provider's account chooser, so it keeps depending on the browser session.
- No verification of Claude Code's store beyond the profile e-mail.

## Decisions

### 1. Identity is the profile e-mail of the credentials' token

`refreshClaudeSynced` gains an options argument supplying the credential reader,
the write-back, the profile lookup, and a sole-account check, each defaulting to
the current implementation. Registration passes the profile reader from
`src/providers/claude.ts` (export `fetchClaudeProfile`) and a check built on
`tokens.list()`. The token's own profile is the only identity the plugin can
trust for any credential source.

_Alternatives:_ trusting an e-mail field in the blob (unconfirmed to exist);
comparing refresh-token lineage (the CLI rotates tokens, so lineage breaks on
the very case sync exists for); persisting the Keychain account name (it is the
OS user, identical for every login).

### 2. Resolution order inside `refreshClaudeSynced`

1. No source credentials, or the source token equals the session's: current
   behavior (use the session; refresh if due; write back).
2. Source differs and the session has an e-mail:
   - Source valid: look up its profile. Same e-mail → adopt it. Otherwise own
     refresh.
   - Source expired: refresh it, write the result back to Claude Code's store,
     look up the new token's profile. Same e-mail → return it. Otherwise own
     refresh.
3. Source differs and the session has no e-mail: adopt as today only when the
   check reports a sole Claude account; otherwise own refresh.

"Own refresh" returns the session when it is still valid and otherwise refreshes
it with its own refresh token, with no write-back, because Claude Code's store
holds another account. In the expired-other-account case the write-back keeps
the refresh-token rotation consistent for the CLI; the other stored entry then
sees a fresher token of its own account and adopts it on its next refresh.

A rejected refresh of the source token establishes no identity, so it is not the
stored account's failure: the sequence falls through to own refresh and reports
nothing as permanent. Otherwise a dead token in the CLI's store would delete a
login that never used it.

The whole sequence runs inside one process-wide lock, and the credential read
happens inside it. Every Claude account reads the same store, and the background
sync timer starts a refresh per bound account without awaiting the previous one:
unserialised, two accounts read the CLI's single-use refresh token and the
second spend is rejected, costing a working account its session. Inside the lock
the second caller sees the rotation the first one wrote back and adopts it.

_Alternatives:_ never adopt when the source is expired (a sole account left idle
would lose its rotated refresh token and be removed); block adoption when more
than one account exists (breaks same-account sync for a bound account next to an
OAuth one).

### 3. Import reads the profile, then matches by e-mail

The controller receives a profile reader like the other injected seams. The
import path fills missing `emailAddress` and `subscriptionType` from it. A
claude write whose target key does not exist yet — an import or an OAuth
completion — looks for a stored account with the same e-mail (case-insensitive)
and saves into that key; otherwise it keys as now. This also merges an old
hash-keyed entry that later learned its e-mail.

A write to a key that already exists stays there. A refresh that learns its
e-mail must update its own entry: redirecting it would overwrite the account it
was redirected to and leave the refreshing entry holding a spent token, which
the next request would delete along with its key. Two entries of one
subscription therefore share an e-mail until one is removed, which is the
documented limit.

The write returns the key it stored under, and the controller announces that key
to the auth-changed listeners, so the caches dropped are those of the account
that actually changed.

### 4. A bound session learns its e-mail after refresh

The registration wrapper, after a bound refresh, looks up the profile for the
new token when the session has no e-mail and returns the session with the e-mail
and plan merged. A failed lookup returns the refreshed session untouched.

### 5. Tests never touch the real credential store

Refresh tests inject the reader and write-back. The defect probe becomes the
first regression test: stored personal session, source of the company account,
assertions on the arguments passed to the refresh function and on the result.
Import tests extend the existing controller harness with an injected profile
reader. Hermetic networking stays on, so an unmocked profile call degrades to no
profile instead of reaching a provider.

### 6. UI: hint text only

The shared `addAccountHint` also serves other providers. Add a Claude-specific
key (English and Chinese) and select it in the provider detail when the provider
is Claude. Layout, buttons, and spacing do not change. This is recorded as a
change made without UX Designer sign-off, as the owner chose.

## Risks / Trade-offs

- [Profile endpoint unavailable while the CLI rotated this account's refresh
  token] → the own refresh may fail permanently and remove the account; the
  owner logs in again. Accepted: adopting unverified credentials is the defect,
  and a profile outage is rarer than an account switch.
- [One profile request per request while the CLI holds another account] → it
  happens on every refresh, and a stored token inside the preempt window is
  refreshed by every request, so a measured five requests cost five profile
  lookups. The call is best effort and never blocks identity (a failure means
  "not established"), and it disappears once the CLI holds this account's token
  again or the token leaves the window. Caching the verdict per source token is
  a possible follow-up.
- [Refreshing another account's expired CLI token] → the result is written back
  immediately, matching what the CLI would do; a failed write-back is reported
  by the existing return value and leaves the CLI to refresh itself (the old
  token is no longer valid, so the CLI signs in again). Mitigation: the expired
  path is reached only when the source expired, so the CLI was idle.
- [Browser authorization still follows the browser's account] → documented in
  the hint and docs; not fixable here.
- [Merging by e-mail could join two keys the user wanted apart] → same e-mail is
  the same subscription identity; independent model entries and aliases stay per
  key.

## Migration Plan

No stored-data migration. Existing hash-keyed bound accounts gain an e-mail on
their next successful refresh and merge on the next import of that account. Roll
back by reverting the change; stored sessions stay valid in both versions.
