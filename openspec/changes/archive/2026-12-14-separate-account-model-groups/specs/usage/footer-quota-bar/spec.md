# Spec Delta

## MODIFIED Requirements

### Requirement: The selected model's account

The bar SHALL reflect the account the selected model is bound to: the account
whose group the selected model belongs to, or the account the provider's bare
route serves (its internal default account) when the selection names none. The
interface exposes no default-account control.

#### Scenario: Model bound to one account

- **WHEN** the selected model belongs to one account's group
- **THEN** the bar shows that account's usage

#### Scenario: Model without an account binding

- **WHEN** the selected model is selected on the bare provider route rather than
  on an account's group
- **THEN** the bar shows the account the bare route serves

#### Scenario: Second account's group

- **GIVEN** two connected accounts of one provider
- **WHEN** the selected model belongs to the second account's group
- **THEN** the bar and its provider identity show the second account's usage and
  never the default account's

#### Scenario: Group of an account without a reading

- **WHEN** the selected group's account reports no usage
- **THEN** no bar appears and the default account's numbers are not shown
