# Agent Note: Separate model-picker groups per account

Status: implemented

## Problem

A reader with two subscriptions of one provider saw one provider row in Settings
and one merged group in the model picker: one account's models were mixed with
the other's, an account's name appeared only through an opt-in independent-entry
flag, and a request could silently fail over to the other account when quota ran
out. Settings showed one collapsed provider row, so managing the two accounts
apart meant opening one dialog that edited them together.

## Decision

**Routes follow the accounts.** One `AccountGroupsAdapter`
(`src/providers/account-preferences.ts`) is registered per provider. Its route
set is the bare provider id while there are at most one account; with two or
more, the bare id serves the default account and every non-default account gets
`<provider>~<encodeURIComponent(key)>` (`src/providers/account-model.ts`),
omitted when its picker selection is saved empty. The default account is
internal: it is the store's default, which is the first connected account, and
its identity moves the bare route when the store's default changes (account
removal). The interface shows no default marker, default-first ordering, or
control, per the owner's approved design v2; the delta specs and design record
that decision.

`refreshRoutes` reads the accounts and the default, stores the snapshot
`providerInfo` titles read, and returns the route set. `src/index.ts` calls it
after every auth or preference change and passes the result to `handle.replace`,
with a per-provider sequence number so an older computation cannot overwrite a
newer one. Renaming an account changes its alias in the snapshot, so the next
announcement carries the new title; the route id is built from the stable
account key, never the alias.

**A group routes through one account only.** `listModels`, `resolveModel`, and
`stream` resolve the account from the route, then call the provider adapter's
per-account methods; a missing account, an entry selection that excludes the
model, or an account catalog that does not list it throws `NO_ADAPTER`. The bare
route also keeps configured families and tiers through the pool, and the default
account serves them. A configured pool row is not in any account catalog, so the
default account's picker selection does not filter it; pool rows respect only
the provider's model visibility. Automatic account pooling is disabled in
`families()` once a provider has two or more accounts, so an ordinary model is
not distributed or failed over. Configured families and tiers still fail over
between their members.

**Picker selection is separate from pool membership.**
`AccountPreferences.entryModels` (absent means every model, `[]` means none) is
validated like `poolModels` and filters only the account's group. `poolEnabled`
and `poolModels` no longer filter picker rows at all; they limit only pool
membership and routing. `independentEntry` still applies with one account: it
keeps its saved `~account:<key>:<model>` rows and fast-model ids, so an existing
single-account file keeps its meaning. With two or more accounts it is ignored
and no control is offered. The legacy `~account:` id is still accepted on the
bare route and resolves to its account.

**Settings data and editing.** The status RPC carries each account's alias,
whether its picker group is listed, and the saved selection count, from local
preferences without discovery. The roster shows one row per account with
provider, name, plan, and group state. `AccountManageDialog` edits one account's
name, picker models, pool participation, and pool allowlist; Save re-reads the
provider's latest settings and writes through `mergeAccountChanges`, so another
client's changes to other accounts survive. Cancel writes nothing. The
provider-wide editor and the Claude prompt-cache TTL moved into
`ProviderAccountManager`, rendered inside the provider settings disclosure.
Expanding an account row loads `providerSettings` for its catalog and states a
catalog-unavailable selection in place; while the catalog is unreadable the
picker-model controls are disabled, and Retry preserves unsaved edits.

**Usage follows the route.** `pillAccountFor` and `footerBar` read the account
from the selection's route id (and still from a legacy `~account:` model id);
`BAR_PROVIDERS`, `PROVIDER_NAMES`, and `retainSubscriptionSelection` use the
provider part of the route. A group whose account has no reading shows no bar,
never the default account's numbers.

**Audit of bare-route assumptions (task 2.5).** `speed` in
`src/rpc/registration.ts` has no route parameter, so its `fastModels` list is
the union across accounts — a known limitation of the Speed toggle's visibility
list. On the request path the serving account is resolved first
(`tokens.defaultAccount()` when unspecified) and
`speedFor(sessionId, model, account)` passes it to
`CodexAdapter.supportsFastTier(model, account)`; a routed two-account test
asserts `service_tier: priority` only through the account whose catalog
advertises the fast tier. The model-defaults editor unions the provider's bare
and account routes so a model only a non-default account serves is still
configurable; its rows stay keyed by the bare provider, and `setModelDefault`
validates an effort against the route that lists the model. Image, video, and X
search tools use their own account pools and are unaffected. Pool health stays
keyed by provider and account.

## Alternatives considered

**One adapter instance per account.** Registration of many adapters is
all-or-nothing and the route set changes while the host runs, so a single
registered adapter that dispatches on the route is simpler.

**A stable bare route per account, including the default.** That would move
saved sessions that selected `claude` onto a newly named route. Keeping the bare
provider id for the internal default preserves them.

**Deriving the route from the alias.** Renaming an account would change its
route and strand sessions. The route uses the stable key and the alias only in
the title.

**Keeping the independent-entry switch for two or more accounts.** The owner's
design makes separation unconditional and puts the per-account model choice in
Manage; an extra opt-in would recreate the mixed group.

**Folding the picker selection into `poolModels`.** Pool membership and picker
visibility are different contracts; using one list would make pool exclusion
hide models and a picker choice change pool routing.

## Consequences

- No failover exists between accounts for picker selections; quota exhaustion on
  the selected account fails the request with the provider's error.
- Existing multi-account readers lose the independent-entry opt-in (saved values
  are ignored) and automatic pooling of ordinary models; configured pools keep
  working. The CHANGELOG entry calls this out.
- Changing the internal default account (through account removal; the interface
  has no control) retires the previous default's own route; a session on it must
  select a model again.
- The status RPC carries preferences without triggering discovery, so collapsed
  rows cannot show a model count for an automatic selection; they state "Picker
  group: all models" and show the count only for an explicit selection.
- The settings browser check captures the account rows, Work expanded, Manage
  (clean and pool), provider settings, add-account hint, catalog-unavailable,
  and the Chinese dialog at 390, 768, and 1280 px in light and dark themes; it
  asserts 44 px targets, no horizontal overflow, that a collapsed row starts no
  usage read, that expanding one account reads only it, that Cancel writes
  nothing, and that saving one account leaves the other unchanged. The real
  composer picker capture and the host version are recorded in the apply report
  at `.cache/apply/report.md`.
- Compatibility evidence from Apply is limited to the local DSH
  `0.2.2-rc.3-a8d7867-dirty`; `handle.replace` with extra routes and route ids
  containing `~` and `%` has not been exercised on the gated `0.1.7-rc.2`,
  `0.2.0-rc.2`, and `0.2.1-rc.5` hosts. Run the host E2E matrix before release.
