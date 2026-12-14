# Design

## Context

See proposal.md for motivation. Observed on `origin/main` (`5e3e1c2`):

- The host builds the composer picker from `ctx.llm.listProviders()`: one group
  per registered route, titled with `adapter.providerInfo(route).name`, listing
  `listModels(route)`. A group with no models is dropped. A session may only
  send with a model the route currently lists (`modelAvailable`), and a route
  and a model travel as separate fields, so a route id may contain `:`.
- `register()` in `src/index.ts` registers one `AccountPreferencesAdapter` per
  provider with `registerAdapter([provider], route)`. Its `listModels` merges
  every account's catalog into the provider route and, for an account with
  `independentEntry`, adds `~account:<key>:<model>` entries titled "<alias> ·
  <model>". This is the mixed list in the reader's screenshot.
- The route set is only ever `[provider]`. Every auth or settings change calls
  `handle.replace([route])` for every handle (`authChanged` in
  `src/rpc/registration.ts`, `setProviderSettings`, `setModelDefault`); that
  re-announces the route and makes the host re-list.
- `PoolAdapter` serves an ordinary model through every account that lists it
  (failover on quota exhaustion). Configured `tiers` are extra picker rows
  listed under the first member's provider.
- `AccountStatus.key` is the stable store key; `accountOf()` gives the label.
  Codex keys are JSON strings, so a key cannot be used in a route id as is.
- `providerSettings` (RPC) already returns each account's catalog; the status
  RPC attaches `visibleModels` from local preferences without discovery and can
  attach more the same way.
- `SubscriptionUsageBadge.tsx` resolves an account from `~account:` model ids
  only, and `PROVIDER_NAMES`/`BAR_PROVIDERS` are keyed by bare provider id.

## Goals / Non-Goals

**Goals:**

- One picker group per account when a provider has two or more accounts, with a
  stable identity, an editable title, and no fallback between accounts.
- A per-account picker model selection, stored and validated like the other
  account preferences.
- Account rows in Settings, visible on load, edited one account at a time.

**Non-Goals:**

- No change to credential storage, token refresh, or login flows.
- No change to image, video, or X search account scheduling; those keep their
  own pool.
- No new setting to opt out of the separation.
- No change to Cursor, Ollama, or key-managed sources.

## Decisions

### 1. One adapter, a route set computed from the accounts

A single `AccountGroupsAdapter` per provider replaces
`AccountPreferencesAdapter` as the registered adapter and dispatches on the
route argument. The route set is `[provider]` for zero or one account, and
`[provider, ...routeIdOf(key)]` for each non-default account otherwise, leaving
out a non-default account whose picker selection is saved empty. A refresh
function computes the set from `tokens.list()` and the preferences, then calls
`handle.replace(routes)`. It runs wherever `handle.replace([route])` runs today,
and a per-provider sequence number makes the latest computation win when two
overlap.

_Alternatives:_ one adapter instance per account (registration for many adapters
is all-or-nothing and the route set changes at runtime, so a single handle is
simpler); keeping one route and renaming entries inside it (the host groups by
route, so the picker could not show separate groups).

### 2. Route identity

`routeIdOf(provider, key)` is `<provider>~<encodeURIComponent(key)>`, parsed
back by `readAccountRouteId` in `src/providers/account-model.ts`, the module the
browser half already imports. The encoding keeps Codex's JSON keys and e-mails
free of `/`, `:`, quotes, and spaces. The alias never enters an id. The default
account always uses the bare provider id, resolved live from
`tokens.defaultAccount()`, so existing sessions keep working and a default
change moves the bare id to the new default (a session on the previous default's
own route is told its group is unavailable, per the spec).

_Alternative:_ a stable bare route per account including the default (breaks
saved sessions that selected `claude`).

### 3. Group routing without fallback

`listModels(route)`, `resolveModel(route, id)` and `stream(options)` resolve the
account from `route`, then call the provider adapter's `listOwnModels`,
`resolveOwnModel`, and `streamAccount` for that account only, reusing the
`requireAccount` and `streamAccountWithReplay` paths of the current adapter. A
missing account, an unselected model, or a model the account does not serve
throws `NO_ADAPTER` with the existing "Account route unavailable" message. A
rate-limit or quota error surfaces as the provider's error.

The default route also serves configured tiers and families: `pool.owns` and
`pool.modelsForProvider` stay wired there, as today. A configured pool row is
not in any account's catalog, so the default account's `entryModels` selection
SHALL NOT filter or hide it; pool rows filter only by the provider's model
visibility. Automatic account pooling is switched off for a provider with two or
more accounts inside `families()` in `src/index.ts`, so `pool.owns` is only true
for configured pools. With one account nothing changes.

The fast tier is a capability of the account that serves the request, not of the
provider's account union. `CodexAdapter` resolves the serving account (the
explicit account for a pool or group, otherwise `tokens.defaultAccount()`)
before building the request, and `speedFor(sessionId, model, account)` passes
that account to `supportsFastTier(model, account)`. A fast choice for a model is
sent as `service_tier: priority` only when the serving account's own catalog
advertises the tier. The speed IPC's `fastModels` list has no route in its
contract and remains the union across accounts; that is a known limitation of
the Speed toggle's visibility list, recorded here and in the Agent Note.

### 4. Titles

With two or more accounts, `providerInfo(route).name` is
"<provider display name> · <alias || label>" — for Claude the adapter's display
name is "Claude (Subscription)", so a group reads "Claude (Subscription) ·
Work". With one account the title is what it is today. `prepareRoutes` reads
titles at `replace` time, and an alias save already replaces every handle, so
renaming needs no extra hook.

### 5. `entryModels`

`AccountPreferences` gains an optional `entryModels: string[]`, validated like
`poolModels` (strings, trimmed, de-duplicated). A group lists the account's
catalog filtered by `entryModels` (absent means all) and by the provider's
`visibleModels`. Saved ids missing from the catalog are kept in storage and
shown as unavailable in Settings, as `accountModelRows` does for `poolModels`.
`independentEntry` is still read and written. With two or more accounts it is
ignored; with one account it behaves as today, so no saved file changes meaning.
The `~account:` model id stays accepted on the bare route so older sessions
resolve to that account. Pool selection (`poolEnabled`, `poolModels`) no longer
filters the picker rows at all: it limits only pool membership and routing, so a
model the pool excludes can still be listed and used through its own route.

### 6. Settings data and writes

The status RPC attaches, for each account, its alias, whether its group is
listed (`entryModels` is not an empty list), and the saved selection count when
one is explicit, from local preferences with no model discovery. Collapsed
account rows read only that, so an automatic selection states "all models" and a
count appears only for an explicit selection. Expanding an account row loads
`providerSettings` for the catalog, as the manager dialog does. An account's
save re-reads the latest settings and writes through `mergeAccountChanges`, so
another client's changes to other accounts survive. Per-account name, picker
models, pool participation, and pool allowlist live in the Manage dialog opened
from the row. `ProviderAccountManager` is trimmed to the provider-wide model
editor and the Claude cache TTL and renders in the provider settings disclosure.
An unavailable catalog keeps the saved selection and disables the picker-model
controls; Retry preserves unsaved edits. The visual layout belongs to UX
Designer; this design fixes only the data each element needs.

**Owner-approved design v2 (supersedes earlier UI drafts).** The interface has
no default-account marker, no default-first ordering, and no "set as default"
control; the internal default account is not user-selectable. Per-account
editing is in the Manage modal, not inline in the account row. Collapsed rows
show provider, account name, plan, and picker-group state, with no quota or
credential value. The provider entry header carries Add account and the provider
settings disclosure. The independent-entry control is removed from the UI; saved
values keep loading and apply only to single-account installs.

### 7. Usage badge

`readAccountRouteId` lets `pillAccountFor` take the selection's route as well as
its model. `BAR_PROVIDERS`, `PROVIDER_NAMES`, and `retainSubscriptionSelection`
use the provider part of the route. A group whose account has no reading shows
no bar and never falls back to the default account's numbers.

## Risks / Trade-offs

- [No failover between accounts] → intended and approved; the group title makes
  the account explicit. Documented in `docs/account-management.md`.
- [Internal default account changes] → the interface has no control to change
  it, so this happens through account removal; the bare id then serves the new
  default and sessions on that account's previous own route get the unavailable
  message until a model is selected again. Recorded in the spec and the Agent
  Note.
- [Removed account leaves saved sessions on a vanished route] → host reports
  `session/model-unavailable`; the plugin adds no extra handling.
- [Route ids with `~` and `%`] → verify against session storage, the subagent
  `provider/model` listing, and URLs during Apply with a two-account fixture.
- [Per-model speed choice is keyed by model, not route] → the request path uses
  the serving account's fast capability; the speed IPC's visibility list stays a
  union because its contract carries no route. Known limitation, recorded here
  and in the Agent Note, and covered by a routed two-account test.
- [The host picker component is not exercised by unit tests] → Apply captures
  the real picker with two groups against a local build of this plugin.
- [Behavior change for readers with two accounts] → the CHANGELOG entry and a
  minor version bump state the removal of failover and of the opt-in.

## Migration Plan

No data migration. Saved `provider-settings.json` files load unchanged;
`entryModels` is absent until a reader chooses models. Rollback is reverting the
plugin version: the old adapter ignores `entryModels` and registers one route
per provider.
