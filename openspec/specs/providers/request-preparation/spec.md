# providers/request-preparation Specification

## Purpose

Keeps optional catalog and CLI version refreshes from delaying Claude and Codex
requests that the plugin can already send.

## Requirements

### Requirement: Usable account catalogs do not delay requests

When the last usable catalog for a Claude or Codex account confirms the
requested model and the account remains eligible under the current routing
rules, the plugin SHALL proceed without waiting for catalog refresh. A stale
catalog SHALL trigger background refresh. The plugin SHALL NOT use another
account's catalog to establish eligibility or bypass account preferences, known
invalidations, or existing quota rules.

#### Scenario: Catalog refresh is still pending after a tool returns

- **WHEN** a Claude or Codex tool result is ready, the eligible account's stale
  catalog lists the selected model, and a refresh is pending
- **THEN** the provider receives the tool result on the same account and model
  before the refresh finishes

#### Scenario: The local catalog cannot establish eligibility

- **WHEN** the current account has no usable catalog confirming the selected
  model and the existing route requires discovery
- **THEN** the plugin waits only within the existing per-account discovery bound
  and applies the existing routing or unavailable-route behavior without
  borrowing another account's catalog

#### Scenario: A refresh races with account invalidation

- **WHEN** an account is invalidated while its catalog is refreshing
- **THEN** the invalidated catalog cannot establish eligibility for a later
  request, and the old refresh cannot restore it

### Requirement: Claude generation does not wait for CLI version discovery

Claude generation SHALL use a usable version already available to the plugin, or
the bundled fallback when no other usable version is available. It SHALL NOT
wait for registry lookup or execute a synchronous local CLI probe. A successful
discovery SHALL make the resulting version available to later requests without
replacing a newer usable version with an older one.

#### Scenario: Version lookup is pending after a tool returns

- **WHEN** a Claude tool result is ready and a CLI version lookup has not
  finished
- **THEN** the provider receives the result with an available version before the
  lookup finishes

#### Scenario: No discovery has finished yet

- **WHEN** Claude sends its first generation request and neither the registry
  lookup nor the local probe has returned a usable version
- **THEN** the request uses the bundled fallback without waiting for either
  lookup

#### Scenario: A newer version becomes available

- **WHEN** version discovery finishes with a newer usable CLI version
- **THEN** later Claude generation requests present that version
