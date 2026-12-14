# Proposal

## Why

A reader with two subscriptions of one provider, such as a personal and a
company Claude account, cannot manage them apart or tell them apart in the model
picker. Settings shows one collapsed row per provider, and the composer picker
lists one provider group where an account's models appear as "e-mail · Model"
entries mixed in with the ordinary ones, and only after an opt-in setting buried
in the account manager. Each account should read as its own entry, the way
Claude and Cursor already do, with its own name and its own models.

## What Changes

- With two or more connected accounts of an OAuth-session provider, the model
  picker SHALL show one group per account, titled with the provider and the
  account's name, each listing only that account's models. There is no setting
  to turn the separation on or off. With one account the picker is unchanged.
- Each account group routes only through its own account. A group never falls
  back to another account, including when its quota is exhausted.
- An account has an editable name (its alias) and a new "models in the picker"
  selection that limits the models its group lists. The selection is separate
  from the pool allowlist.
- Settings shows one row per connected account for these providers, visible when
  the page opens, instead of one collapsed row per provider. Each account row
  expands to its identity, usage, sign-out, and a Manage action; the account's
  name and picker models are edited in the Manage dialog, and no default marker
  is shown. Adding an account and provider-wide model and cache settings sit in
  the provider's header.
- The "show an independent entry in the model picker" opt-in goes away for
  providers with two or more accounts. Saved values stay valid and are ignored
  there.
- The automatic account pool no longer feeds the model picker. Configured pool
  tiers and families keep working.
- **BREAKING**: with two or more accounts, a model no longer fails over from one
  account to the other when the first account's quota runs out.
- **BREAKING**: the roster requirement that a collapsed row states no account
  name no longer holds for OAuth-session providers.

## Capabilities

### New Capabilities

- `providers/account-model-groups`: how accounts of one OAuth-session provider
  appear as separate picker groups, how a group names and routes its account,
  and how a group's model list is chosen.

### Modified Capabilities

- `settings/provider-roster`: OAuth-session providers list one row per account,
  visible on load, with per-account editing; the collapsed-row rule changes for
  them.
- `usage/footer-quota-bar`: the selected model's account is read from the
  account group the model belongs to.

## Impact

- `src/index.ts` and `src/rpc/registration.ts`: route registration per account,
  re-announced on login, logout, rename, default change, and model selection
  saves.
- `src/providers/account-preferences.ts`, `src/provider-settings.ts`: an account
  route adapter, the `entryModels` preference and its validation.
- `src/client/SubscriptionUsageBadge.tsx` and any code that assumes a route id
  is a bare provider id.
- `src/client/ProviderRoster.tsx`, `OAuthProviderDetail.tsx`,
  `ProviderAccountManager.tsx`, `provider-roster.ts`, `locales.ts` (English and
  Chinese), and the `design/` prototype.
- `docs/account-management.md`, `CHANGELOG.md`, the package version, and an
  Agent Note.
- Saved settings keep their shape; `entryModels` is optional.
