# Agent Note: Claude account identity on Claude Code's credential store

Status: implemented

## Problem

One machine can hold a personal and a company Claude subscription, while Claude
Code's credential store holds exactly one of them. The plugin stored several
accounts but adopted whatever the CLI held into any keychain-bound account whose
token differed, without asking whose account that token was. Refreshing a
personal keychain-bound session while the CLI was logged in as the company
account returned the company's tokens and e-mail, the token manager stored them
under the personal key, and both entries then spent one subscription's quota.

Importing from Claude Code had the mirror problem: the import never read the
credentials' e-mail, so the account was keyed by a refresh-token hash, showed no
label, and duplicated an account that had already signed in through the browser.

## Decision

The e-mail the profile endpoint reports for a token is the only identity the
plugin trusts, whichever store the credentials came from. `refreshClaudeSynced`
([claude-code-creds.ts](../../../../src/auth/claude-code-creds.ts)) resolves one
refresh in this order:

1. The store holds nothing, or the token the session already carries: the
   account's own rotation, so the session refreshes when due and the result is
   written back as before.
2. The token differs and the session has an e-mail. A valid token is adopted
   when the profile attributes it to the same e-mail, ignoring case. An expired
   token is refreshed once, written back, and then adopted only if the refreshed
   token's profile matches. Every other outcome refreshes the stored session
   with its own refresh token and writes nothing back, because the store
   contains another account's credentials.
3. The token differs and the session has no e-mail. Nothing can be compared, so
   the credentials are adopted only while the store lists a single Claude
   account; that keeps a legacy single-account installation syncing.

The write-back in the expired case is deliberate: the CLI started that rotation,
and dropping it would log the CLI's own subscription out. A rejected refresh of
the source token establishes no identity, so it falls through to the account's
own refresh instead of propagating: the token was never this account's, and
treating its failure as permanent would delete a login that still works.

The whole sequence runs inside one process-wide lock, with the credential read
inside it. All Claude accounts share Claude Code's one store, and the background
sync timer starts a refresh per bound account without awaiting the previous one;
unserialised, two accounts read the CLI's single-use refresh token, the second
spend is rejected, and a working account is removed. Inside the lock the second
caller sees the rotation the first one wrote back and adopts it.

Adoption keeps what the stored session already carried: its e-mail and plan,
because a credential blob's e-mail is unconfirmed and losing a stored label
would strand the account's key, and its `keychainBound` flag, because only a
bound account consults the store at all — dropping it after one refresh would
end the sync that every later rotation depends on.

The seams are injected rather than configured: `refreshClaudeSynced` takes the
credential reader, the write-back, the profile lookup, and the sole-account
check, all defaulting to the real implementation, and `syncedClaudeRefresh`
([registration.ts](../../../../src/providers/registration.ts)) supplies the
profile lookup and derives the account count from the provider's stored
accounts. Nothing in production can reach an unguarded Keychain read through a
test seam.

The import path reads the profile too ([index.ts](../../../../src/index.ts)
`SubscriptionsAuthController.login`) and fills the e-mail and plan the
credentials lacked. `saveAccountSession`
([store.ts](../../../../src/auth/store.ts)) then writes a NEW key into a stored
account whose e-mail matches, ignoring case, so an import of an account already
stored under another key updates that entry instead of adding a duplicate. A
write to a key that already exists stays there: a refresh that learns its e-mail
must update its own entry, because redirecting it would overwrite the account it
was redirected to and leave the refreshing entry holding a spent token, which
the next request would delete along with its key. The matched entry keeps its
key and the session keeps its label: independent model entries and pool
allowlists are bound to the key, and moving it would silently unbind them. The
write returns the key it stored under, and the controller announces that key, so
the caches the auth transition clears belong to the account that changed.

A bound session that still lacks an e-mail learns it from the profile of the
token its refresh produced, under the same key. A failed lookup leaves the
rotated tokens exactly as refreshed.

The Claude row's add-account hint states both ways to add a second account, and
[account-management.md](../../../../docs/account-management.md) documents the
setup. No design existed for this change: the owner chose to proceed without a
UX Designer stage, and the hint is the only visible difference.

## Alternatives considered

**Trust an e-mail field in Claude Code's blob.** Whether the blob carries one is
unconfirmed, and the defect is precisely that the store's contents are not
trusted. A field in the same untrusted source cannot establish identity.

**Compare refresh-token lineage.** The CLI rotates the refresh token, so the
stored session and the store never share lineage in the very case sync exists
for: the CLI refreshed while the plugin was idle.

**Persist the Keychain account name.** On macOS that name is the operating
system user, identical for every Claude login, so it cannot distinguish two
subscriptions on one machine.

**Refuse to adopt whenever more than one Claude account exists.** This is
simpler, but it breaks same-account sync for a bound account that sits next to
an OAuth one: the CLI's rotation would be ignored and its subscription could
lose the rotation it started.

**Never adopt an expired source token.** Then a sole Claude Code user whose
plugin sat idle would lose the CLI's rotated refresh token and the account would
have to sign in again.

## Consequences

The plugin can name the account behind Claude Code's credentials and refuses to
mix them. Both subscriptions refresh with their own tokens and keep their own
quota.

Identity depends on the profile endpoint. When it is unavailable while the CLI
rotated this account's refresh token, the own refresh may fail permanently and
the account is removed; logging in again fixes it. Adopting unverified
credentials is the defect this note exists to prevent, so the plugin chooses the
failure it can explain.

A differing source token costs a profile request per refresh, and a stored token
inside the preempt window is refreshed by every request: a measured five
requests against a CLI holding another account made five profile lookups. The
lookup is best effort and never establishes identity on failure, and the cost
disappears once the CLI holds this account's token or the stored token leaves
the window. Caching the verdict per source token is a possible follow-up, not
shipped.

A hash-keyed account keeps its key after it learns its e-mail, so its label and
its bindings change independently, and it then shares that e-mail with any entry
of the same subscription until one of them is removed. A browser sign-in of that
same account before its first refresh still adds a second entry, because the
stored entry carries no e-mail to match; the next import of that account or its
first refresh introduces one and later sign-ins merge.

Browser authorization continues to follow the browser's session. The OAuth flow
cannot force the provider's account chooser, so the second account, when added
that way, depends on the window the flow starts from.

Coverage:
[claude-account-identity.spec.ts](../../../../test/claude-account-identity.spec.ts)
drives every resolution-order case, two bound accounts through the real
`AccountTokenManager` with in-memory storage, the learned e-mail, a rejected CLI
refresh, and two accounts refreshing together against a single-use token. The
learned-e-mail collision runs against the real session store inside a temporary
`DSH_HOME`, so the key it lands on is exercised end to end.
[login.spec.ts](../../../../test/login.spec.ts) covers import identity, dedupe
by e-mail, the failed profile, and the key the auth notification names.
[claude-account-hint.spec.ts](../../../../test/claude-account-hint.spec.ts)
renders the hint in both locales. The specs install a guard
([keychain-guard.ts](../../../../test/keychain-guard.ts)) that fails the file if
production code reaches the `security` CLI, so the real credential store is
never read or written. Not verified: the live provider profile endpoint, a real
Keychain rotation, and a browser capture of the Settings page; the hint's markup
is checked by static render, not by a browser.
