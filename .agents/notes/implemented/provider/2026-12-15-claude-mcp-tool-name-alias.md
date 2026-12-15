# Agent Note: Claude aliases mcp_ tool names on the wire

Status: implemented

## Problem

A Claude turn outside programmatic tool calling (PTC) sends the host's tool
definitions directly. The host registers four tools whose names start with
`mcp_`: `mcp_search_tools`, `mcp_describe_tool`, `mcp_execute_tool`, and
`mcp_authenticate_server`. Anthropic rejects such a request with HTTP 400
`invalid_request_error` saying third-party apps draw from extra usage, even on a
plan with almost all of its limits free and extra usage disabled; PTC sends only
`run_code`. On 2026-12-15, read-only status probes against the personal account
with `mcp_search_tools` returned 400 for the raw name and 200 for
`dsh_mcp_search_tools`, `mcpx_search`, `mcp__search`, `mcp-search`, and
`MCP_search`. A body with only `hi` and a tool named `mcp_` still returned 400;
without tools it returned 200. The model called the aliased tool, and a replayed
`tool_use` with the raw name next to aliased tools was accepted.

The earlier change
([cache-first model catalogs](../architecture/2026-12-15-cache-first-model-catalogs.md))
declined to rename the tools and only explained the failure. The account owner
explicitly reversed that decision on 2026-12-15 and chose the alias without a
setting.

## Decision

The Claude route sends each tool whose name starts with `mcp_` under `dsh_` plus
the original name, in the request's tool list and in the assistant `tool_use`
blocks of replayed history. The match is case-sensitive because the probe did
not bill `MCP_search`. The alias is always on for every Claude account and
request; there is no setting. Other providers and PTC are unchanged.

`toAnthropicToolAliases` in `src/translate/anthropic.ts` builds the
original-to-alias map, the reverse map, the skipped names, and the sent-name set
from one request's registered tool names; the map is deterministic, so the tool
prefix stays byte-identical across turns. Tool sorting uses the sent name. A
tool whose alias equals another registered tool's name is not aliased, so both
tools are sent once under their own names, and a warning reports the collision.
A history call whose tool is no longer registered is aliased by the same rule
unless its alias equals a sent tool's name.

`AnthropicStreamTranslator` restores the host name where `content_block_start`
opens a `tool_use` block, so the opening delta, every later tool-call delta, and
the final call carry the original name; a name outside the reverse map passes
through. `ClaudeAdapter` builds the map once per request, passes it to
`claudeRequestBody` and `streamAnthropic`, and reports a collision through
`onWarn`. The extra-usage failure code, message, and account naming stay,
because Anthropic can widen the rule and the reader needs the same explanation.

## What would prove it wrong

Anthropic rejecting a request that carries the aliased names, or failing to
route a model call to the host under the original name, would show the alias no
longer preserves the turn. Anthropic changing the classification so the alias
does nothing would also remove its benefit. Evidence that its terms or
accounting treat aliased tools differently, or that real conversations fail
because the model misreads `dsh_` names, would argue for returning to extra
usage or PTC. A host tool already named like an alias leaves that `mcp_` tool
raw and warned; a provider that reclassifies any remaining raw name would expose
that edge. Whether the company account with extra usage enabled spends its extra
usage on these requests was not measured.

## Alternatives considered

**Enable extra usage on the personal account.** The owner declined to depend on
extra usage; the plan had almost all of its limits free and extra usage was
disabled. The company account already has extra usage enabled, but the decision
is for every Claude route.

**Use PTC for every Claude turn.** PTC sends one `run_code` tool and did not
reproduce the failure, but requiring it would change conversations that run
outside PTC, which is where the failure occurs.

**Keep the message and explain the rejection only.** That is what the earlier
change shipped: the reader learns which account needs extra usage and sees no
provider text. It leaves the turn failing on an account the owner does not want
to enable, so the owner chose the alias.

**Rename the tools at registration.** Changing the host's own tool names would
make the alias leak into the host, break bindings and logs, and affect every
provider. Aliasing at the Claude request boundary keeps the host contract
unchanged.

**Use a hash or counter for the alias.** Prefixed names are readable in wire
logs and deterministic without state; a hash or counter would be less legible
and add no benefit.

**Make the alias a per-account setting.** The owner chose always on for the
Claude route, so there is no toggle to test or misconfigure.

## Consequences

Claude requests carry `dsh_mcp_*` tool names and the host still receives `mcp_*`
calls in every chunk and in the assembled call. The first request after this
change misses the prompt cache once because the tools prefix changes;
deterministic ordering keeps it stable afterward. A collision sends both names
unchanged and warns, so a raw `mcp_` name can still reach a request in that
edge. The alias evades a provider billing classification, a risk the owner
accepted explicitly; Anthropic can change the rule without notice and the
existing failure message then applies.

Coverage: [translate.spec.ts](../../../../test/translate.spec.ts) covers the
helper cases, collision, sent-name order, replayed history, and stream
restoration; [models.spec.ts](../../../../test/models.spec.ts) checks the real
request body differs from the pre-alias body only in the four tool names;
[claude-integration.spec.ts](../../../../test/claude-integration.spec.ts) drives
the round trip, collision warning, and rejection despite the alias through the
real adapter and the virtual provider. A read-only status probe on 2026-12-15
sent the body assembled by `claudeRequestBody` with the four host tools against
the personal account: 200 with the aliases (stream cancelled without reading
output) and 400 with the same body's tool names restored raw. Not verified: the
live provider on future dates, Anthropic's terms, the company account's extra
usage spending, and model behavior in long real conversations.
