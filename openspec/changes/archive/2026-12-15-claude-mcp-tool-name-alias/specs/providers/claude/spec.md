## MODIFIED Requirements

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

#### Scenario: Rejection despite the alias

- **WHEN** a request that already carries aliased tool names is still rejected
  for extra usage
- **THEN** the turn fails with the same dedicated code and message, and the
  request is not altered further

## REMOVED Requirements

### Requirement: The request is not changed to avoid the rejection

**Reason**: The account owner decided on 2026-12-15 that the Claude route must
not depend on enabling extra usage, and probes show Anthropic bills a request as
third-party because a tool name starts with `mcp_`. The aliasing requirements
replace the prohibition.

**Migration**: None for readers. The only changed request content is the name of
tools that start with `mcp_`, specified in the requirements below.

## ADDED Requirements

### Requirement: Host tool names that start with mcp_ are aliased on the wire

The Claude route SHALL send each tool whose name starts with `mcp_` under the
name `dsh_` followed by the original name, in the request's tool list and in the
tool calls of replayed assistant messages. It SHALL always do so, for every
Claude account and request, and SHALL change no other tool name, message, or
header.

#### Scenario: Tool list carries the alias

- **WHEN** a request carries a tool named `mcp_search_tools`
- **THEN** the request sends that tool as `dsh_mcp_search_tools` and no tool
  name in the request starts with `mcp_`

#### Scenario: Replayed history carries the alias

- **WHEN** a replayed assistant message holds a call to `mcp_execute_tool`
- **THEN** the request sends that call as `dsh_mcp_execute_tool`

#### Scenario: Other names are untouched

- **WHEN** a tool name does not start with `mcp_`, such as `bash`, `MCP_x`, or
  `run_code`
- **THEN** the request sends that name unchanged

#### Scenario: Stable across turns

- **WHEN** the same tools are sent on two consecutive requests
- **THEN** both requests carry identical tool names in the same order, so the
  prompt cache prefix does not change between them

### Requirement: Aliased tool calls reach the host under the original name

The Claude route SHALL deliver a tool call the model makes under an alias to the
host under the name the host registered, in every chunk of the call and in the
final assembled call.

#### Scenario: Call restored

- **WHEN** the model calls `dsh_mcp_search_tools`
- **THEN** the host receives a call to `mcp_search_tools` and no chunk carries
  the alias

#### Scenario: Name outside the aliased set

- **WHEN** the model calls a tool the request did not alias
- **THEN** the host receives that name unchanged

### Requirement: An alias never collides with a registered tool

When a host tool is already named exactly as the alias of an `mcp_` tool, the
Claude route SHALL NOT alias that `mcp_` tool, SHALL send both tools under
distinct names, and SHALL report a diagnostic warning that names no credential
and repeats no provider response.

#### Scenario: Registered name equals an alias

- **WHEN** the host registers both `mcp_x` and `dsh_mcp_x`
- **THEN** the request sends `mcp_x` and `dsh_mcp_x` unchanged, no name is sent
  twice, and a warning is reported
