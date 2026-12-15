# Tasks

## 1. Alias map and request side

- [x] 1.1 Add the pure alias helper in `src/translate/anthropic.ts` (`mcp_` to
      `dsh_mcp_`, original-to-alias and alias-to-original maps, skipped names on
      collision) and verify unit tests cover the four host tools, `bash`,
      `mcp__x`, `MCP_x`, `mcp_`, and a collision
- [x] 1.2 Make `toAnthropicTools` and the replayed `tool_use` conversion use the
      map, sorting by the sent name, and verify tests show no sent name starts
      with `mcp_`, the order is identical across two calls and across a reversed
      input, and a raw `mcp_` call in history with no matching tool is still
      aliased
- [x] 1.3 Replace the
      `claudeRequestBody sends the four mcp_ tool names unchanged` test in
      `test/models.spec.ts` with an alias test and verify the body differs from
      the old one only in those four names

## 2. Response side

- [x] 2.1 Give `AnthropicStreamTranslator` and `streamAnthropic` an optional
      reverse map applied where `content_block_start` opens a `tool_use` block,
      and verify translator tests in `test/translate.spec.ts` show block-start,
      every tool-call-delta, and the final tool-call carry the original name and
      an unmapped name passes through

## 3. Wiring and integration

- [x] 3.1 Build the map once per request in `ClaudeAdapter`
      (`src/providers/claude.ts`), pass it to the body and to `streamAnthropic`,
      and report a collision through `onWarn` without naming credentials or
      response text; verify a collision test shows both names sent once and one
      warning
- [x] 3.2 Add a Claude integration test over `test/fakes/fake-claude.ts` and
      verify the sent body has `dsh_mcp_*` names only, the host receives a call
      to `mcp_search_tools`, and the next turn's history is aliased
- [x] 3.3 Verify the extra-usage tests still pass unchanged
      (`test/common.spec.ts`, `test/claude-integration.spec.ts`,
      `test/account-route-groups.spec.ts`, `test/pool.spec.ts`) and add one
      asserting the 400 despite the alias keeps the code and message

## 4. Spec, docs, and decision record

- [x] 4.1 Update `docs/account-management.md` (the extra-usage section no longer
      says the tools are not renamed; state the alias, that it is always on, and
      the risk) and verify the text matches the spec and
      `node scripts/check-markdown-tables.mjs` passes
- [x] 4.2 Add an implemented provider Agent Note under
      `.agents/notes/implemented/provider/` recording the owner's decision, the
      probe evidence, the alternatives (enable extra usage, PTC, message only),
      and what would prove it wrong; update the declined-alternative paragraph
      in
      `.agents/notes/implemented/architecture/2026-12-15-cache-first-model-catalogs.md`
      to link to it; verify `node scripts/verify-agent-notes.mjs` and
      `npx --yes markdownlint-cli2@0.22.0` pass

## 5. Final checks

- [x] 5.1 Run `pnpm test`, `pnpm lint`, `pnpm format:check`, and
      `openspec validate claude-mcp-tool-name-alias --strict` and verify all
      pass
- [x] 5.2 Run the read-only status probe against the gmail account with the real
      body built by `claudeRequestBody` and the four `mcp_` host tools (baseline
      today: 400 with raw names, 200 with aliases) and verify the status is 200
      and the stream is cancelled before any output; record the result in the
      review handoff

## Workflow follow-up

- Archive the change after code review approves it.
- Verify the archived main spec for `providers/claude` no longer contains the
  prohibition.
