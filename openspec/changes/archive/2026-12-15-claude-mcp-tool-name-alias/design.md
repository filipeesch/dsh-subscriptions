# Design

## Context

See proposal.md for why. Today `toAnthropicTools` in
`src/translate/anthropic.ts` maps each host tool to
`{name, description, input_schema}` sorted by name, the message converter writes
`tool_use` blocks with the stored call name, and `AnthropicStreamTranslator`
copies the `tool_use` name from `content_block_start` into the block-start,
tool-call-delta, and final tool-call chunks. `claudeRequestBody` and
`ClaudeAdapter.request` in `src/providers/claude.ts` are the only builders of
the Claude request, and every account, pool member, and account-group route
reaches them. Probes on 2026-12-15 (read-only, status only) fixed the facts the
design relies on: a tool named `mcp_search_tools` is billed as third-party,
`dsh_mcp_search_tools`, `mcpx_search`, `mcp__search`, `mcp-search`, and
`MCP_search` are not, the model calls the aliased tool, and a replayed
`tool_use` with the raw name next to aliased tools is accepted.

## Goals / Non-Goals

**Goals:**

- A Claude request carries no tool name that starts with `mcp_`, and the host
  never sees an alias.
- The change lives in one place on the wire path, so no account, pool, or group
  route can bypass it.

**Non-Goals:**

- No setting, no per-account choice, and no aliasing for other providers.
- No change to the extra-usage failure, its message, or retry behavior.
- No pre-send warning and no read of `has_extra_usage_enabled`.
- No aliasing of any name outside the `mcp_` prefix, and no rewriting of message
  text, system text, or headers.

## Decisions

**Alias rule.** The alias is `dsh_` plus the original name, applied when the
name matches `/^mcp_/`. It is deterministic and needs no state, so the same
tools yield the same bytes on every turn and the cached prefix is stable. The
exact prefix was probed; `dsh_` keeps the original readable in logs. A hash or
counter would be harder to read and add nothing. The match is case-sensitive,
because the probe showed `MCP_search` is not billed.

**One pure helper builds the request map.** A function in
`src/translate/anthropic.ts` takes the tool names of the request and returns the
original-to-alias map and the reverse map, skipping any `mcp_` tool whose alias
equals another tool's name and returning the skipped names so the caller can
warn. `toAnthropicTools` and the history converter take the map. Sorting uses
the name that is sent, so the order is the order the wire carries.

**Replayed history uses the same map.** The converter rewrites the `tool_use`
name from the map. A call whose name is not in the map (a tool no longer
registered) is aliased by the same rule if it starts with `mcp_` and its alias
does not equal a sent tool's name, because a raw `mcp_` name in history next to
no tools is a request Anthropic may bill; the probe only covered raw history
with aliased tools present. This keeps the request free of `mcp_` names in every
case.

**The stream translator restores names.** `AnthropicStreamTranslator` and
`streamAnthropic` take an optional reverse map. The name is restored once, where
`content_block_start` opens the block, so the block-start, every
tool-call-delta, and the final tool-call all carry the original. A name not in
the map passes through. Restoring at that single point avoids touching each
chunk emitter.

**Wire-up at the Claude request.** `ClaudeAdapter` builds the map from
`options.tools` and the replayed messages once per request, passes it to
`claudeRequestBody` and keeps the reverse map for `streamAnthropic`. The pool
reuses `streamCore`, so no other path needs a change. A collision calls the
existing `onWarn` option.

**Keep the failure mapping.** `httpLlmError`, `CLAUDE_EXTRA_USAGE_REQUIRED`, and
the account-naming rewrite stay, because Anthropic can widen the rule and the
reader then needs the same explanation.

## Risks / Trade-offs

- [Anthropic changes the classification] → The 400 returns with the existing
  extra-usage message; the alias rule is one helper to adjust.
- [The alias evades a billing classification and its terms were not checked] →
  The owner decided this explicitly on 2026-12-15; the Agent Note records the
  decision and what would prove it wrong.
- [The first request after the change loses the prompt cache] → One-time cost,
  because the `tools` prefix changes once and then stays stable.
- [A model confuses the `dsh_` name] → The probe showed it calls the aliased
  tool; the integration test pins the round trip.
- [A host tool already named like an alias] → Not aliased, warned, never sent
  twice.
