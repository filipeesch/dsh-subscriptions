# Spec Delta

## ADDED Requirements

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
