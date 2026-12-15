# providers/model-catalog-cache Specification

## Purpose

Keeps the model picker and model resolution independent of provider latency by
serving the last known catalog of every provider and account, and defines how
that catalog refreshes and what survives a restart.

## Requirements

### Requirement: Catalog reads serve the last known catalog

Listing models for the picker and resolving a model SHALL answer from the last
known catalog of the provider route or account without waiting for a network
read, whether or not that catalog is stale. A read of a stale catalog MAY start
one bounded background refresh, but it SHALL NOT await it. A catalog the
provider no longer lists SHALL leave the picker only after a background refresh
has replaced it.

#### Scenario: Stale catalog and a slow provider

- **GIVEN** an account whose last known catalog is older than two hours
- **WHEN** the picker lists that account's models while the provider does not
  answer
- **THEN** the listing is answered at once from the last known catalog

#### Scenario: Fresh catalog

- **WHEN** the picker lists models within two hours of the last refresh
- **THEN** the listing is answered from the last known catalog and no network
  read starts because of the listing

#### Scenario: Stale catalog resolution

- **WHEN** a model is resolved while its account's catalog is stale
- **THEN** the resolution answers from the last known catalog at once; any
  bounded background refresh runs without delaying it

#### Scenario: A model is withdrawn

- **WHEN** the provider stops listing a model
- **THEN** the picker keeps listing it until a background refresh stores the new
  catalog, and lists the new catalog from then on

### Requirement: A route with no known catalog waits within a bound

When a provider route or account has no known catalog, the first read SHALL wait
for the provider within the existing per-account discovery bound and then list
the route's built-in models. A failed or expired read SHALL NOT retry in a loop
on later listings.

#### Scenario: First read succeeds

- **WHEN** an account with no known catalog lists models and the provider
  answers within the bound
- **THEN** the listing carries the provider's catalog and stores it

#### Scenario: First read times out

- **WHEN** an account with no known catalog lists models and the provider does
  not answer within the bound
- **THEN** the listing carries the built-in models and the next listing does not
  start a new wait before the failure back-off ends

### Requirement: Catalogs refresh in the background every two hours

Each provider route that discovers a catalog, and each connected account of it,
SHALL refresh its catalog in the background every two hours. The first refresh
after start SHALL run at once when no catalog is known and otherwise at a random
offset within the interval, so the providers and accounts do not read together.
A refresh SHALL NOT block a listing, a resolution, or a model request.

#### Scenario: Interval elapses

- **WHEN** two hours pass since an account's last successful refresh
- **THEN** the account's catalog is read in the background and replaced by the
  result

#### Scenario: Start with a known catalog

- **WHEN** the plugin starts with a stored catalog
- **THEN** listings are answered from it and the first refresh runs within the
  two-hour interval, not before the first listing

#### Scenario: Offsets differ

- **WHEN** several providers and accounts refresh on the same schedule
- **THEN** their reads are spread across the interval instead of starting
  together

### Requirement: A failed refresh keeps the catalog and backs off

When a background refresh fails or times out, the last known catalog SHALL stay
in use and the next attempt SHALL wait longer than the previous one, up to the
two-hour interval. A successful refresh SHALL reset the wait. A rejected
credential SHALL follow the existing sign-out and invalidation behavior instead
of backing off.

#### Scenario: Provider unreachable

- **WHEN** a refresh fails while a catalog is known
- **THEN** listings keep answering from the known catalog and the next attempt
  is scheduled later than the previous one

#### Scenario: Recovery

- **WHEN** a refresh succeeds after earlier failures
- **THEN** the catalog is replaced and the next refresh returns to the two-hour
  interval

### Requirement: Every account's catalog survives a restart

The catalog of every connected account, default or not, SHALL be stored on disk
after each successful refresh and SHALL seed that account's cache at start. A
stored catalog SHALL NOT be used for another account or after its account is
removed.

#### Scenario: Secondary account after a restart

- **GIVEN** a provider with a second account whose catalog was refreshed before
  the plugin stopped
- **WHEN** the plugin starts and the picker lists that account's models before
  any network read finishes
- **THEN** the listing carries the stored catalog

#### Scenario: Account removed

- **WHEN** an account is signed out
- **THEN** its stored catalog is removed and no listing carries it

#### Scenario: Account never borrows a catalog

- **WHEN** an account has no known catalog and another account of the provider
  does
- **THEN** the first account's listing does not use the other account's catalog

### Requirement: A change refreshes only what it affects

Sign-in, sign-out, a changed credential, a changed provider setting, and the
manual reload SHALL start a background refresh of the affected provider route or
account only. The previous catalog SHALL keep serving listings until the refresh
replaces it, except after sign-out, which removes it. A refresh that was started
before such a change SHALL NOT store its result.

#### Scenario: Sign-in of a new account

- **WHEN** a second account signs in
- **THEN** only that account's catalog is read, and the other accounts' and
  providers' catalogs are not

#### Scenario: Manual reload

- **WHEN** the reader reloads the model list
- **THEN** the affected catalogs refresh in the background while the picker
  keeps listing the previous ones

#### Scenario: Late result after a change

- **WHEN** an account's catalog read finishes after that account signed out
- **THEN** the result is discarded and does not become the account's catalog

### Requirement: The picker is announced only when the catalog changed

After a refresh replaces a catalog, the plugin SHALL announce the route to the
host again only when the set of model ids or display names differs from the
catalog it replaces. A refresh that returns the same ids and names SHALL NOT
cause the picker to list again.

#### Scenario: Catalog unchanged

- **WHEN** a refresh returns the same model ids and names
- **THEN** the picker is not asked to list again

#### Scenario: Catalog changed

- **WHEN** a refresh adds or removes a model
- **THEN** the picker is asked to list again and shows the new set

### Requirement: Model capabilities stay stable across refreshes

A stale or refreshing catalog SHALL keep supplying the reasoning efforts and
limits of the models it lists, so a session that selected a reasoning effort
keeps resolving it until a refresh replaces the catalog.

#### Scenario: Effort selected on a stale catalog

- **GIVEN** a session that selected a reasoning effort a model's last known
  catalog advertises
- **WHEN** the catalog is stale and a refresh is pending
- **THEN** resolving the model still advertises that effort
