# Tasks

## 1. Cache-first catalog reads

- [x] 1.1 Make `ModelCatalogCache.get()` return the last known catalog without
      awaiting or starting a fetch, stale or not, and wait (within the existing
      ten-second bound) only when nothing is known; replace the five-minute TTL
      constant with a two-hour refresh period. Verify with
      `test/common.spec.ts`: a stale snapshot with a pending fetch answers at
      once on a fake clock, an empty cache waits and times out into the built-in
      list, and a failed first read does not retry on the next listing before
      the back-off ends.
- [x] 1.2 Record the before and after in the same spec: with the old behavior
      emulated by `force()`, a stale catalog and a fetch held open make the
      listing wait for the bound; with `get()`, the held fetch is never awaited
      and the fake fetcher is called zero times by the listing. Verify the spec
      fails against the previous `get()` and passes now.
- [x] 1.3 Keep reasoning efforts and limits resolvable from a stale or
      refreshing catalog. Verify with a spec in `test/common.spec.ts` or
      `test/models.spec.ts` that a selected effort still resolves while a
      refresh is pending.
- [x] 1.4 Note the new read contract in `docs/account-management.md` (what the
      picker serves, when it refreshes, how long a withdrawn model can stay) and
      verify the text matches the behavior the specs assert.

## 2. Last-known catalogs and persistence for every account

- [x] 2.1 Pass `accountCatalogStore(provider, account)` and the `seedFromDisk`
      fence to the secondary-account caches of Claude, Grok, Copilot, and
      Antigravity in `src/providers/registration.ts` and the four adapters, and
      clear the entry on sign-out. Verify with `test/catalog-store.spec.ts` and
      each provider's account spec that a second account's catalog is listed
      after the adapter is recreated, that sign-out removes it, and that no
      account lists another account's catalog.
- [x] 2.2 Add `lastKnownOwnModels` to Claude, Grok, Copilot, and Antigravity
      with the Codex contract (no network, `undefined` when unknown), and let
      `AccountGroupsAdapter.models()` and the request-time eligibility check use
      it. Verify with `test/account-route-groups.spec.ts` that a group lists its
      stored models when the provider never answers, and with
      `test/claude-integration.spec.ts` that a Claude turn on a stale snapshot
      proceeds without waiting.
- [x] 2.3 Return the provider's built-in models for an account with no known
      catalog whose first read failed, instead of an empty group. Verify with
      `test/account-route-groups.spec.ts` that the group appears with the
      built-in list and that the saved selection still filters it.

## 3. Background refresher

- [x] 3.1 Add the refresher in `src/providers/` that schedules each provider
      route and each connected account: immediate read when nothing is known,
      otherwise a random offset inside the two-hour period; success schedules
      one period later; failure doubles the delay with jitter up to the period
      and keeps the snapshot; timers are unreferenced; one read in flight per
      cache. Verify with a new spec using fake timers and a seeded random
      source: interval, offset spread, back-off growth and reset, and that a
      listing never starts a read.
- [x] 3.2 Wire it in `src/index.ts` through `ctx.effect` so it stops on dispose,
      read the account list from the token manager at each run, and cover Cursor
      (joining the shared period in place of its ten-minute TTL, keeping the
      missing-key behavior) and Ollama Cloud (stored last-known read,
      adopted-catalog filtering unchanged). Verify with
      `test/cursor-catalog.spec.ts`, `test/ollama-settings-rpc.spec.ts`, and a
      teardown assertion that no timer remains after dispose.
- [x] 3.3 Re-announce the picker only when the signature of model ids and
      display names changed, reusing the signature idea of the Cursor adapter,
      and keep the initial announcement. Verify that a refresh with the same
      catalog calls `handle.replace` zero times and that an added model calls it
      once.
- [x] 3.4 Document the schedule, back-off, and the two-hour limit on how late a
      provider's change appears in `docs/account-management.md` and the
      changelog. Verify the numbers in the text match the constants.

## 4. Invalidation refreshes in place

- [x] 4.1 Change `clearAccountCatalog` so login, a changed credential, a
      provider settings save, Cursor key save, and the reload paths in
      `src/rpc/registration.ts` keep the epoch and fence guards, keep serving
      the previous snapshot, and ask the refresher for an immediate background
      read of the affected provider or account only; sign-out removes the
      snapshot, the stored entry, and the schedule. Verify with
      `test/provider-settings-rpc.spec.ts`, `test/model-defaults-rpc.spec.ts`,
      and `test/account-route-groups.spec.ts`: a second account signing in reads
      only that account, a reload keeps listing the old catalog until the new
      one lands, and a read released after sign-out is discarded.
- [x] 4.2 Verify with a spec that an invalidation during an in-flight refresh
      cannot restore eligibility or publish the old catalog, extending the
      existing race coverage in `test/claude-integration.spec.ts`.
- [x] 4.3 Update the Agent Note for the catalog decision in
      `.agents/notes/implemented/` (run `node scripts/verify-agent-notes.mjs`)
      with the alternatives in design.md D1 and D5 and what would prove the
      two-hour period wrong; verify the script passes.

## 5. Extra-usage diagnostic for Claude

- [x] 5.1 In `httpLlmError` recognize HTTP 400 plus `invalid_request_error` plus
      the extra-usage phrase, using the body only as classification input, and
      have the Claude adapter attach the account key and `AccountGroupsAdapter`
      compose the message naming the account's alias or, when none is saved, its
      label, plus `claude.ai/settings/usage`, with no provider text in the
      message or cause. Verify with `test/common.spec.ts` fixtures: the recorded
      extra-usage body becomes the new code, any other 400 body keeps `HTTP_400`
      and the current message, a body that contains a credential-like string
      never reaches the message, and the alias, or else the label, of the
      account behind the route used is the one named.
- [x] 5.2 Verify the new code is not retried and does not move the request to
      another account: assert it is outside the route's retryable codes and that
      the pool rethrows it untouched, extending
      `test/claude-integration.spec.ts` and the pool failure specs.
- [x] 5.3 Verify the request body is unchanged: a spec in `test/models.spec.ts`
      asserts that the four `mcp_` tool names are sent as given and the body
      stays byte-identical to before.
- [x] 5.4 Document the failure code and what to do about it in
      `docs/account-management.md` and the changelog, and verify the documented
      URL and wording match the message under test.

## 6. Integration checks

- [x] 6.1 Run `pnpm test`, `pnpm lint`, and `pnpm build`, and verify all pass
      with no skipped or newly disabled specs.
- [x] 6.2 Run `node scripts/check-host-exports.mjs` and
      `node scripts/check-host-contract.mjs` for the DSH version the repository
      pins (`dsh-versions.txt`) and verify both pass.
- [x] 6.3 Verify end to end against the fake providers that a two-account Claude
      setup lists both groups from stored catalogs after a restart with the
      network blocked, then refreshes in the background when it returns.

## Workflow follow-up

- Archive the change after the project's review requirements are satisfied.
- Verify the archived result.
