# Tasks

## 1. Picker model selection

- [x] 1.1 Add `entryModels` to `AccountPreferences` and `validatePreferences` in
      `src/provider-settings.ts`, with the same checks as `poolModels`. Verify
      with new cases in `test/account-preferences.spec.ts`: absent stays absent,
      `[]` stays empty, duplicates collapse, a non-array or blank id is
      rejected, and a settings file saved before this change still loads.
- [x] 1.2 Add `readAccountRouteId` and `accountRouteId` to
      `src/providers/account-model.ts` (`<provider>~<encodeURIComponent(key)>`).
      Verify with a round-trip test over Codex JSON keys, e-mails, keys with
      `/`, `:`, `~`, `%`, and spaces, and malformed input returning undefined.

## 2. Account route groups

- [x] 2.1 Add a failing integration test in `test/account-route-groups.spec.ts`
      with a fake provider adapter and two accounts: the registry lists two
      routes with titles "<Provider> · <alias or label>", each lists only its
      account's models filtered by `entryModels` and `visibleModels`, one
      account yields one route, and an `entryModels` of `[]` drops that route.
- [x] 2.2 Implement `AccountGroupsAdapter` in
      `src/providers/account-preferences.ts` (listModels, resolveModel, stream,
      providerInfo per route; no fallback; default route keeps the bare id and
      the `~account:` id) and the route-set computation with a per-provider
      sequence guard. Verify 2.1 passes and that a request through the second
      group never reaches the first account's credentials, including when the
      second account's quota is exhausted and the first has quota.
- [x] 2.3 Wire it in `src/index.ts` `register()` and replace every
      `handle.replace([route])` call (`src/index.ts`, `src/rpc/registration.ts`)
      with the recomputed route set. Verify with tests that adding, removing,
      renaming, changing the default, and saving a model selection each change
      the next listing, and that the default change moves the bare id.
- [x] 2.4 Turn automatic account pooling off for providers with two or more
      accounts in `families()` and keep configured families and tiers. Verify
      that an ordinary model is not distributed across accounts, that a
      configured tier still fails over and stays listed on the bare provider
      route even when the default account has a saved picker selection, and that
      one account behaves as before (`test/accounts.spec.ts`,
      `test/account-replay.spec.ts`, `test/account-route-groups.spec.ts`, pool
      specs).
- [x] 2.5 Audit every place that assumes a route id is a bare provider id:
      `src/rpc/registration.ts` (`modelDefaults`, `speed`), `src/tools/`,
      `src/providers/pool-health.ts`, and the speed and fast-tier paths. Verify
      with a test per finding, including a routed two-account Codex test where
      one account's catalog advertises the fast tier and the other does not (the
      fast decision uses the serving account), and record the speed IPC's union
      visibility list as a known limitation in the change's design notes.

## 3. Usage bar

- [x] 3.1 Resolve the selected account from the route id in
      `src/client/SubscriptionUsageBadge.tsx` (`pillAccountFor`, `footerBar`,
      `retainSubscriptionSelection`, `BAR_PROVIDERS`, `PROVIDER_NAMES`). Verify
      with tests in `test/usage.spec.ts`: the second account's group shows the
      second account's usage, an account without a reading shows no bar and not
      the default's numbers, and the bare route still shows the default.

## 4. Settings

Settings layout waits for the approved design; the data contract does not.

- [x] 4.1 Extend the status RPC contract and `AccountStatus` with the account's
      alias and whether its group is listed, read from local preferences without
      discovery. Verify with an RPC test that a status read starts no model
      discovery and reports both fields for two accounts.
- [x] 4.2 Implement the per-account rows in `provider-roster.ts`,
      `ProviderRoster.tsx`, and `OAuthProviderDetail.tsx` from the approved
      design v2: rows visible on load with no default marker or default-first
      ordering, an entry header carrying add-account and provider-wide settings,
      the account's Manage action in the expanded row, and no usage read while
      an account row is collapsed. Verify with rendering tests
      (`test/subscriptions-section-state.spec.ts`, a new account-rows spec): two
      accounts show two rows with no interaction, a collapsed row shows no
      quota, one account shows one row, and expanding starts that account's read
      only.
- [x] 4.3 Implement per-account editing in the account's Manage dialog opened
      from the row (name, picker models, pool participation and allowlist) using
      `mergeAccountChanges` on the latest re-read settings, and trim
      `ProviderAccountManager.tsx` to the provider-wide model editor and the
      Claude cache TTL. Verify in `test/account-manager-ui.spec.ts` and
      `test/account-preferences.spec.ts`: saving one account leaves the other's
      values, cancel writes nothing, a concurrent save of another account
      survives, and an unavailable catalog keeps the saved selection.
- [x] 4.4 Add English and Chinese strings to `src/client/locales.ts` for the
      rows, states, and controls; remove the independent-entry strings that no
      longer have a control. Verify with the locale parity test and a Chinese
      rendering check.
- [x] 4.5 Check the rows at 390, 768, and 1280 px in light and dark themes with
      44 px targets and wrapped long e-mails. Verify with browser captures from
      `test/account-manager-browser.fixture.tsx` or its successor, saved under a
      review-accessible ignored or temporary path in Apply (copied under
      `docs/assets/pr-*/` within `scripts/check-image-budget.mjs` limits when
      the PR exists).

## 5. Specs, design prototype, and documentation

- [x] 5.1 Update the `design/` prototype screens and the `manage-codex` journey
      to the approved design. Verify the referenced IDs and states statically in
      Apply; the Design preview render in both themes at the three widths is the
      carried Design Review check.
- [x] 5.2 Update `docs/account-management.md` (picker groups per account, no
      failover between accounts, default-account identity, picker models versus
      pool models), add the `CHANGELOG.md` entry, bump the minor version in
      `package.json` and `docs/compatibility.md` as the repository requires, and
      add the Agent Note under `.agents/notes/implemented/provider/`. Verify
      with `node scripts/verify-agent-notes.mjs`,
      `node scripts/check-markdown-tables.mjs`, and `pnpm format:check`.
- [x] 5.3 Run `pnpm test`, lint, and typecheck, then capture the real composer
      picker from a local build of this plugin with two accounts, showing two
      groups with their own models, and confirm that selecting one and sending
      uses only that account. Verify with the capture and the passing run, and
      note the host version used.

## Workflow follow-up

- Archive the change and sync `providers/account-model-groups`,
  `settings/provider-roster`, and `usage/footer-quota-bar` after review.

## Apply verification notes

- Evidence directory (ignored, in the task worktree): `.cache/apply-captures/`
  for the Settings account rows, Manage dialog, provider settings, add-account
  hint, catalog-unavailable state, and the real host composer picker, plus
  `.cache/apply/report.md` for the verification report.
- Design preview rendering at the three widths in both themes was not re-run in
  Apply: the preview validator is not available in this environment. The
  approved screens were validated by UX Designer; the `subscriptions` screen and
  `manage-codex` journey updated in Apply were checked statically (referenced
  IDs and states exist in the screen and preview registry). Run the Design
  preview once in a host that provides the preview before merging.
- The owner-approved design v2 replaces the earlier UI draft: no default-account
  marker, default-first order, or "set as default" control; per-account editing
  in the Manage dialog; the independent-entry control removed. The delta specs
  and `design.md` were reconciled with that decision and the shipped behavior in
  Review Fix round 1 (blocker B3).
- The real host capture used local DSH `0.2.2-rc.3-a8d7867-dirty`; the picker
  titled groups with the provider display name `Claude (Subscription)` ("Claude
  (Subscription) · Work" and "· personal@example.invalid").
