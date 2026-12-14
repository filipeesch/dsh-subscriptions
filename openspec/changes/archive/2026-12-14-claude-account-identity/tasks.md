# Tasks

## 1. Refresh guard

- [x] 1.1 Add a failing regression test, in a new
      `test/claude-account-identity.spec.ts`, for the probe: a bound personal
      session, expired, with Claude Code's injected store holding a valid
      company token. Assert that the refresh function receives the personal
      refresh token, the result carries the personal e-mail, and the injected
      write-back is never called. Verify it fails on the current code.
- [x] 1.2 Extend `refreshClaudeSynced` in `src/auth/claude-code-creds.ts` with
      the injected reader, write-back, profile lookup, and sole-account check,
      and implement the resolution order from design.md. Cover same account with
      valid CLI token (adopted, no refresh call), same account with expired CLI
      token (one refresh, one write-back, stored), other account with expired
      CLI token (CLI refreshed and written back, session refreshed with its own
      token), profile failure or no e-mail (not adopted), and legacy session
      without an e-mail alone and next to another account. Verify the new spec
      passes and `pnpm test` still passes for `login.spec.ts`.
- [x] 1.3 Export `fetchClaudeProfile` from `src/providers/claude.ts` and wire
      the profile lookup and sole-account check (from `tokens.list()`) into the
      bound-session refresh in `src/providers/registration.ts`. Verify with a
      test through `AccountTokenManager` holding a personal and a company bound
      account that neither entry receives the other's tokens after both refresh.

## 2. Identity on import and refresh

- [x] 2.1 Add failing tests in `test/login.spec.ts` using the existing harness
      with an injected profile reader: import stores the reported e-mail and
      plan; importing the same account twice and importing an account already
      stored by browser authorization each leave one account; importing a
      different account leaves two with the first session intact; a failing
      profile still imports under the hash key.
- [x] 2.2 Add the profile reader to the controller in `src/index.ts`, fill
      missing e-mail and plan on import, and make the Claude persist step save
      into an existing account with the same e-mail (case-insensitive). Verify
      the tests from 2.1 pass.
- [x] 2.3 After a successful refresh of a bound session without an e-mail, merge
      the e-mail and plan from the profile of the new token in
      `src/providers/registration.ts`; a failed lookup keeps the refreshed
      tokens. Verify with tests for learned e-mail under the original key and
      for a failing lookup.

## 3. Hint, docs, and notes

- [x] 3.1 Add a Claude-specific add-account hint key in `src/client/locales.ts`
      (English and Chinese) naming browser authorization, incognito with the
      manual code, and importing the account the Claude CLI is logged in as, and
      use it for Claude in `src/client/OAuthProviderDetail.tsx`. Verify with a
      rendering test that Claude shows the new hint in both locales, other
      providers keep the shared hint, and
      `test/subscriptions-section-state.spec.ts` still passes.
- [x] 3.2 Document a personal plus company Claude setup in
      `docs/account-management.md` following `docs/AGENTS.md` (English for new
      text, existing Chinese kept): the two ways to add the second account, the
      e-mail label, what happens when the CLI is logged in as another account,
      and the limit that browser authorization follows the browser's account.
      Add a CHANGELOG entry in the repository's format. Verify with
      `node scripts/check-markdown-tables.mjs` and `pnpm format:check`.
- [x] 3.3 Write the Agent Note under `.agents/notes/implemented/provider/`
      following `.agents/notes/AGENTS.md` and the Subscription Hub prose
      standard, recording the identity decision, the alternatives in design.md,
      and the accepted profile-outage risk. Verify with
      `node scripts/verify-agent-notes.mjs`.

## 4. Integration

- [x] 4.1 Run `pnpm install` with the committed lockfile (dependencies are not
      installed in the worktree), then `pnpm build`, `pnpm test`, `pnpm lint`,
      and `pnpm format:check`, and
      `openspec validate claude-account-identity --strict`. Confirm no test
      reads or writes the real Keychain by running the new specs with a
      `security` stub that fails the run if called.

## 5. Review corrections (RF-1)

- [x] 5.1 Real-store check for the learned e-mail, with a hash-keyed bound entry
      and a browser entry of the same subscription: the refresh updates the
      hash-keyed entry under its own key, leaves the other entry untouched, and
      a second read of the same account succeeds with no key removed.
      (`test/claude-account-identity.spec.ts`)
- [x] 5.2 Check that a rejected CLI-token refresh does not remove the stored
      account: through the real `AccountTokenManager` and the real
      permanent-error classifier, the stored account refreshes with its own
      token and nothing is written back.
- [x] 5.3 Check that two bound accounts refreshing together both survive and
      spend Claude Code's single-use refresh token once, against seams that
      reject a second spend.
- [x] 5.4 Check that the auth notification names the key the session was stored
      under when an import merges into an existing account.
      (`test/login.spec.ts`)

## Workflow follow-up

- Owner check, not automatable: add the second account through browser
  authorization in an incognito window with the manual code, then confirm both
  accounts appear in Manage and in the model picker.
- Archive the change after review, syncing the `auth/claude-accounts` spec.
