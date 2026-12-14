# auth/claude-accounts Specification

## Purpose

Keeps several Claude subscriptions, such as a personal and a company one, in one
installation without one account's credentials replacing another's.

## Requirements

### Requirement: Claude Code credentials replace only the same account

When a stored Claude account is bound to Claude Code's credential store, the
plugin SHALL use credentials from that store in place of the stored session only
if they belong to the same account. Sameness SHALL be the e-mail the profile
endpoint reports for the credentials' token, compared with the stored account's
e-mail and ignoring case.

#### Scenario: The CLI rotated the same account

- **GIVEN** a stored, bound account whose tokens differ from Claude Code's
  because the CLI refreshed them
- **WHEN** Claude Code's store holds a valid token that the profile endpoint
  attributes to the same e-mail
- **THEN** the stored session takes those tokens and makes no refresh request

#### Scenario: The CLI token expired and is the same account

- **WHEN** Claude Code's store holds an expired token of the same account
- **THEN** the plugin refreshes it once, writes the result back to Claude Code's
  store, and stores it for the account

### Requirement: Other accounts keep their sessions and the CLI keeps working

Credentials of a different account, or of an account that cannot be established,
SHALL NOT replace the stored session or be stored under its key. The stored
session SHALL refresh with its own refresh token, and Claude Code's store SHALL
keep working for the account it holds.

#### Scenario: The CLI is logged in as another account

- **GIVEN** a stored, bound personal account whose access token has expired
- **WHEN** Claude Code's store holds a valid token of the company account and
  the stored session refreshes
- **THEN** the refresh uses the personal account's own refresh token, the
  personal entry keeps the personal e-mail, and Claude Code's credentials are
  unchanged

#### Scenario: The CLI token expired and is another account

- **WHEN** Claude Code's store holds an expired token of a different account
- **THEN** the plugin refreshes it only to learn the account, writes the result
  back to Claude Code's store so the CLI keeps working, does not store it under
  this account, and refreshes this account with its own refresh token

#### Scenario: The account cannot be established

- **WHEN** the profile lookup for Claude Code's token fails or returns no e-mail
- **THEN** the credentials are not adopted and the stored session refreshes with
  its own refresh token

#### Scenario: Legacy bound account without an e-mail

- **GIVEN** a stored, bound account with no known e-mail
- **WHEN** it is the only Claude account and the stored session refreshes
- **THEN** Claude Code's credentials are adopted as before

#### Scenario: Legacy bound account next to another account

- **GIVEN** a stored, bound account with no known e-mail
- **WHEN** another Claude account is stored and the stored session refreshes
- **THEN** Claude Code's credentials are not adopted

#### Scenario: The CLI token cannot be refreshed

- **WHEN** Claude Code's store holds an expired token of another account and
  refreshing that token is rejected
- **THEN** the identity stays unestablished, the stored session refreshes with
  its own refresh token, and the account is not removed

#### Scenario: Two bound accounts refresh together

- **GIVEN** two bound Claude accounts and one Claude Code credential store
- **WHEN** both accounts refresh at the same time
- **THEN** each keeps a valid session of its own and Claude Code's refresh token
  is refreshed once

### Requirement: Imported accounts carry their identity

Importing Claude Code's credentials SHALL read the account profile for the
imported token and store the reported e-mail and plan with the session. A failed
or empty profile lookup SHALL NOT fail the import; the account is then stored
without them. An imported account whose e-mail matches an account already stored
under a different key, ignoring case, SHALL update that account in place. An
account with a different e-mail SHALL be added beside the existing ones.

#### Scenario: Import reads the profile

- **WHEN** the reader imports credentials and the profile reports an e-mail and
  a plan
- **THEN** the stored account shows that e-mail and plan

#### Scenario: Importing the same account twice

- **WHEN** the reader imports the same account again, or imports an account that
  already signed in through the browser
- **THEN** the roster shows one account for it

#### Scenario: Importing a different account

- **WHEN** the reader imports credentials of an account that is not stored
- **THEN** the roster shows it beside the existing accounts and the existing
  accounts keep their sessions

#### Scenario: Profile unavailable

- **WHEN** the profile lookup fails during import
- **THEN** the import still succeeds and the account is stored without an e-mail

### Requirement: A bound account learns its e-mail on refresh

When a bound Claude session without an e-mail refreshes successfully, the plugin
SHALL read the profile for the new token and store the reported e-mail and plan
on the same account, without changing its key. A failed lookup SHALL NOT fail
the refresh.

#### Scenario: E-mail learned

- **WHEN** a bound account with no e-mail refreshes and the profile reports one
- **THEN** the stored account carries that e-mail under its original key

#### Scenario: Lookup fails

- **WHEN** the profile lookup fails after a successful refresh
- **THEN** the refreshed tokens are stored and the account stays logged in

### Requirement: The add-account hint covers both ways

While a Claude account is connected and no login is running, the add-account
hint SHALL state that browser authorization signs in the account the browser
currently uses, that an incognito window with the manual code adds a different
one, and that importing from Claude Code adds the account the Claude CLI is
currently logged in as. The hint SHALL exist in every locale the settings page
ships.

#### Scenario: Hint shown for a connected Claude account

- **WHEN** Settings → Subscriptions shows a Claude row with a connected account
  and no login running
- **THEN** the hint names the browser, incognito-with-manual-code, and Claude
  CLI ways of adding another account

#### Scenario: Chinese locale

- **WHEN** the page renders in Chinese
- **THEN** the hint appears in Chinese with the same three ways
