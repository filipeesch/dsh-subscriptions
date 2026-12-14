# Proposal

## Why

The owner holds a personal and a company Claude subscription and wants both in
one DSH installation. The plugin already stores several Claude accounts, but two
defects make a second account unsafe or confusing:

- A keychain-bound account adopts whatever the Claude Code CLI is logged in as,
  without checking the account. An isolated probe (temporary credentials file,
  no real Keychain) with a personal keychain-bound session and the CLI logged in
  as the company account returned the company tokens and e-mail. The token
  manager then stores them under the personal key, so the personal subscription
  is overwritten and both entries spend the same quota.
- Importing from Claude Code does not read the account profile. An import whose
  credentials carry no e-mail is keyed by a token hash, shows no account label,
  and duplicates an account that already signed in through the browser.

The probe ran against the pre-rebase code; `src/auth/claude-code-creds.ts` is
unchanged on `origin/main`, and the refresh wiring now sits in
`src/providers/registration.ts`, where the same unconditional adoption applies.

## What Changes

- Claude Code credentials replace a stored session only when they belong to the
  same account, verified by the e-mail the profile endpoint reports for their
  token. Credentials of another account, or of an account that cannot be
  verified, are left alone and the stored session refreshes with its own refresh
  token. A legacy keychain-bound session with no known e-mail keeps today's
  behavior only while it is the sole Claude account.
- Importing from Claude Code reads the account profile (best effort) and stores
  the e-mail and plan. An account already stored under another key with the same
  e-mail is updated in place instead of duplicated.
- A keychain-bound session without an e-mail learns it from the profile after a
  successful refresh.
- The add-account hint (English and Chinese) states both ways to add a second
  account. Settings → Subscriptions keeps its layout and controls.
- Documentation describes a personal plus company setup for Claude, and an Agent
  Note records the decision.

The owner approved this scope and chose to proceed without a UX Designer stage.
No design exists or is claimed; the only visible change is the hint text.

## Capabilities

### New Capabilities

- `auth/claude-accounts`: Defines how Claude accounts are identified and how
  Claude Code credentials may update them, so several accounts coexist without
  overwriting each other.

### Modified Capabilities

None. `providers/claude` covers usage windows only and is unchanged.

## Impact

Changes `src/auth/claude-code-creds.ts` (refresh guard), `src/index.ts` (import
path and account matching), `src/providers/registration.ts` (refresh wiring),
`src/providers/claude.ts` (profile reader exported), and the hint in
`src/client/locales.ts`. Adds tests, a section in `docs/account-management.md`,
a CHANGELOG entry, and an Agent Note. No change to storage format, pool routing,
independent model entries, other providers, or the OAuth login flow.
