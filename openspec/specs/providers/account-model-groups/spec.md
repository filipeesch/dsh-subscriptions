# providers/account-model-groups Specification

## Purpose

Presents the accounts of one OAuth-session provider as separate groups in the
model picker, each named after its account, listing its own models, and routing
only through that account.

## Requirements

### Requirement: Each account is its own picker group

When an OAuth-session provider has two or more connected accounts, the model
picker SHALL show one group per account. The separation SHALL NOT depend on any
setting. When the provider has one connected account, the picker SHALL show one
group for the provider, as before.

#### Scenario: Two accounts

- **WHEN** a provider has two connected accounts
- **THEN** the picker shows two groups for that provider and no group that
  merges the two accounts' models

#### Scenario: One account

- **WHEN** a provider has one connected account
- **THEN** the picker shows one group for that provider, titled with the
  provider name alone

#### Scenario: No opt-in

- **WHEN** a provider has two connected accounts and no account preference was
  ever saved
- **THEN** the picker still shows one group per account

#### Scenario: A second account is removed

- **WHEN** a provider drops from two connected accounts to one
- **THEN** the picker shows one group for the provider, titled with the provider
  name alone

### Requirement: A group is named after its account

When a provider has two or more accounts, each group's title SHALL state the
provider's display name and the account's name: the alias the reader saved for
the account, or else the account's label (its e-mail when known). Renaming an
account SHALL change its group's title and SHALL NOT change which account the
group serves.

#### Scenario: Alias set

- **GIVEN** two Claude accounts, one with the alias "Work"
- **WHEN** the picker opens
- **THEN** that account's group is titled with the provider's display name,
  "Claude (Subscription) · Work", and the other one carries its e-mail

#### Scenario: Alias changed

- **WHEN** the reader renames an account and saves
- **THEN** the next picker listing shows the new title and a session already
  using that group keeps routing through the same account

### Requirement: A group routes only through its account

A request sent through an account's group SHALL use that account's credentials
only. When that account cannot serve the request, including when its quota is
exhausted, the request SHALL fail instead of using another account.

#### Scenario: Request uses its own account

- **GIVEN** two accounts of one provider
- **WHEN** a request goes through the second account's group
- **THEN** only the second account's credentials are used

#### Scenario: Quota exhausted

- **WHEN** the account behind a group has no quota left and another account of
  the provider still has some
- **THEN** the request fails with the provider's error and does not use the
  other account

#### Scenario: Account removed

- **WHEN** a session selects a group whose account has since been removed
- **THEN** sending reports that the model is unavailable, and no other account
  serves it

### Requirement: A group lists the models its account selected

Each account SHALL have a selection of the models its group lists, kept apart
from the selection that limits the account's pool membership. An account without
a saved selection SHALL list every model it can serve that the provider shows. A
saved empty selection SHALL list none. A group that lists no model SHALL NOT
appear in the picker.

#### Scenario: Default selection

- **WHEN** an account has no saved model selection
- **THEN** its group lists all of the account's models that the provider's model
  visibility allows, including models discovered later

#### Scenario: Chosen models

- **GIVEN** two accounts that can serve the same three models
- **WHEN** the reader selects two models for the first account and one for the
  second
- **THEN** the first group lists its two models and the second lists its one

#### Scenario: Nothing selected

- **WHEN** an account's selection is saved empty
- **THEN** that account has no group in the picker

#### Scenario: Pool selection is separate

- **WHEN** an account is left out of the automatic pool or has a pool model
  allowlist
- **THEN** its group's models do not change

#### Scenario: Not served by the account

- **WHEN** a selected model is not in the account's catalog
- **THEN** the group omits it

### Requirement: The default account keeps the provider's id

The plugin keeps one account as an internal default, with no interface control
to select or mark it. That account SHALL keep the provider's existing route
identity. Every other account's group SHALL have a stable identity built from
the provider and the account's stable key, never from its alias. When the
internal default changes (for example on account removal), the provider's
identity SHALL move to the new default.

#### Scenario: An existing session

- **GIVEN** a session saved with the provider's route and a model, and two
  connected accounts
- **WHEN** the session sends a message
- **THEN** the request goes through the internal default account

#### Scenario: Default account removed

- **GIVEN** two connected accounts where the default account owns the bare
  provider route and the second account owns its own group
- **WHEN** the default account is removed and the store moves its default to the
  remaining account
- **THEN** the provider's identity serves the remaining account, and a session
  that selected that account's previous own group is told that its group is
  unavailable until a model is selected again

### Requirement: Groups follow the accounts

The picker's groups SHALL be recomputed after an account is added, removed,
renamed, or changes its picker selection, and when the internal default account
changes (for example on removal of the default), without restarting the host.

#### Scenario: Account added

- **WHEN** the reader connects a second account
- **THEN** the picker lists two groups on its next listing

#### Scenario: Selection saved

- **WHEN** the reader saves a changed model selection for an account
- **THEN** the picker's next listing reflects it

### Requirement: Saved preferences stay valid

Previously saved account preferences SHALL keep loading. The setting that showed
an independent entry in the picker SHALL have no effect while a provider has two
or more accounts, and SHALL NOT be offered; with one account it keeps its
previous behavior, so no saved file changes meaning.

#### Scenario: Old independent entry flag

- **GIVEN** settings saved with an independent entry enabled for one of two
  accounts and not for the other
- **WHEN** the picker opens
- **THEN** both accounts have a group, and no entry is mixed into another
  account's group

#### Scenario: One account keeps its saved flag

- **GIVEN** a provider with one account whose saved preferences enable the
  independent entry
- **WHEN** the picker lists that route
- **THEN** the account-scoped model entry keeps its previous behavior beside the
  provider's own models

### Requirement: Configured pools keep their routing

Pools the operator defines in configuration (families and tiers) SHALL keep
routing as configured. Their rows SHALL stay listed on the bare provider route
regardless of the default account's picker-model selection, filtered only by the
provider's model visibility. Automatic pooling of one model across a provider's
accounts SHALL NOT serve picker selections.

#### Scenario: Configured tier

- **GIVEN** a configured tier that lists members from two accounts
- **WHEN** a request selects the tier
- **THEN** the tier fails over between its members as configured

#### Scenario: Picker selection does not hide a configured tier

- **GIVEN** a provider whose default account has a saved picker selection that
  does not include a configured tier
- **WHEN** the picker lists the provider's route
- **THEN** the tier is still listed there, and is never listed on a non-default
  account's group

#### Scenario: Automatic pool

- **WHEN** a request selects an ordinary model through one account's group
- **THEN** the request is not distributed to another account

### Requirement: The fast tier follows the serving account

A fast-tier request sent through an account's group SHALL use that account's own
catalog capability. When the serving account's catalog does not advertise the
fast tier for the selected model, the request SHALL omit the fast tier even when
another account of the provider advertises it. The speed IPC's model list may
remain the union across accounts because it carries no route.

#### Scenario: Fast account group

- **GIVEN** two connected accounts where only the first account's catalog
  advertises the fast tier for model M
- **WHEN** the reader sets speed fast for M and sends through that account's
  group
- **THEN** the provider request carries the fast service tier

#### Scenario: Non-fast account group

- **GIVEN** the same two accounts
- **WHEN** the reader sends through the other account's group while speed is
  fast
- **THEN** the provider request omits the fast service tier

### Requirement: A group lists its account's last known catalog

An account's group SHALL list the models of that account's last known catalog,
filtered by the account's saved selection. A slow, failed, or expired catalog
read SHALL NOT remove models from the group or hide the group when a last known
catalog exists.

#### Scenario: Catalog read times out

- **GIVEN** an account with a last known catalog that lists three models
- **WHEN** the picker opens and the provider does not answer
- **THEN** the account's group lists the three models its selection allows

#### Scenario: No catalog is known

- **WHEN** an account has no known catalog and the first read fails
- **THEN** the group lists the provider's built-in models until a refresh
  succeeds

#### Scenario: Selection still applies

- **WHEN** the last known catalog lists models the account's saved selection
  leaves out
- **THEN** the group omits them
