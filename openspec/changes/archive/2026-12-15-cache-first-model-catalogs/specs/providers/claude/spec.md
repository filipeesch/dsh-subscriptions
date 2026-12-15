# Spec Delta

## ADDED Requirements

### Requirement: A turn rejected for extra usage names the account

When Anthropic rejects a Claude request with HTTP 400 and an
`invalid_request_error` that states third-party apps draw from extra usage, the
plugin SHALL fail with a dedicated code and a message it composes itself. The
message SHALL name the account (its alias when saved on the account-group path,
otherwise its label) and point to claude.ai/settings/usage or another account.
It SHALL NOT repeat the provider's response text.

#### Scenario: Account without extra usage

- **WHEN** a request through an account's group is rejected for extra usage
- **THEN** the turn fails with the dedicated code and a message naming that
  account and where to enable extra usage

#### Scenario: Pool member without extra usage

- **WHEN** a request sent through a pool member is rejected for extra usage
- **THEN** the turn fails with the dedicated code and a message naming that
  account by its label and where to enable extra usage

#### Scenario: Other bad requests

- **WHEN** Anthropic rejects a request with HTTP 400 for any other reason
- **THEN** the failure keeps its current code and message

#### Scenario: No provider text

- **WHEN** the rejection is reported
- **THEN** neither the message nor any cause shown to the reader repeats the
  provider's response text

#### Scenario: Not retried and not borrowed

- **WHEN** a request is rejected for extra usage
- **THEN** the plugin does not retry it and does not send it through another
  account

### Requirement: The request is not changed to avoid the rejection

The plugin SHALL NOT rename, omit, or rewrite tools, messages, or headers of a
Claude request to avoid an extra-usage rejection.

#### Scenario: Host tools with the rejected prefix

- **WHEN** the request carries tools whose names start with `mcp_`
- **THEN** the request is sent with those names unchanged
