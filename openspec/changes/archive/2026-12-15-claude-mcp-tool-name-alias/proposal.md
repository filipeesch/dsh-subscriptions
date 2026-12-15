# Proposal

## Why

A Claude turn outside programmatic tool calling (PTC) fails with HTTP 400
`invalid_request_error` ("Third-party apps now draw from your extra usage, not
your plan limits") on an account that has no extra usage enabled, even when the
plan has almost all of its limits free. Probes against the real endpoint on
2026-12-15 show the trigger is the tool name: Anthropic bills a request as
third-party when a tool name starts with `mcp_`, and the host registers four of
them (`mcp_search_tools`, `mcp_describe_tool`, `mcp_execute_tool`,
`mcp_authenticate_server`). PTC sends only `run_code`, so it is unaffected.

The account owner does not want to enable extra usage and chose to alias those
names on the wire for the Claude route. The earlier extra-usage change declined
this and the current spec forbids it, so the requirement must be reversed on the
owner's explicit decision.

## What Changes

- The Claude route sends every tool whose name starts with `mcp_` under the name
  `dsh_` plus the original name, in the request's `tools` and in the assistant
  `tool_use` blocks of the replayed history.
- Tool calls the model makes under an alias reach the host under the original
  name, so the host runs the tool it registered.
- A tool whose alias would equal another registered tool's name is not aliased,
  and a diagnostic warning is reported.
- The alias is always on for the Claude route. There is no setting.
- The extra-usage failure code and message stay as they are and keep covering
  the case where Anthropic widens the rule.
- **BREAKING (spec):** the requirement that the plugin never renames Claude
  tools is removed and replaced by the aliasing requirements. The docs and the
  Agent Note that declined the alias are updated.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `providers/claude`: removes "The request is not changed to avoid the
  rejection" and adds requirements that `mcp_`-prefixed host tool names are
  aliased on the wire, restored on the way back, and never collide.

## Impact

- Code: `src/translate/anthropic.ts` (tool mapping, replayed `tool_use` names,
  stream translation) and `src/providers/claude.ts` (request body and stream
  wiring).
- Tests: `test/models.spec.ts`, `test/translate.spec.ts`, and a Claude
  integration test over `test/fakes/fake-claude.ts`.
- Docs: `docs/account-management.md`, the Agent Note
  `.agents/notes/implemented/architecture/2026-12-15-cache-first-model-catalogs.md`,
  and a new provider note recording the owner's decision and its risk.
- Behavior: the first Claude request after the change misses the prompt cache
  once, because the `tools` prefix changes. Other providers and PTC are
  unchanged.
- Risk: the rule belongs to Anthropic and can change without notice; whether its
  terms allow aliasing was not verified.
