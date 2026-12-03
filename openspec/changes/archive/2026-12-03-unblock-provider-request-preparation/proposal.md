# Proposal

## Why

After a tool returns, Claude and Codex can hold the next request while
refreshing an already usable account catalog. Claude also waits for CLI version
discovery. A DSH agent-loop test with simulated providers reproduced both waits;
it did not measure their contribution to the original conversation's latency.

## What Changes

- Use the last usable catalog for the selected Claude or Codex account while
  refreshing it in the background. Keep discovery bounded when existing data
  cannot establish the route, and preserve account and model selection rules.
- Send Claude requests with an available CLI version without waiting for npm or
  running a synchronous local probe. Apply newly discovered usable versions to
  later requests.
- Verify request ordering through the real DSH tool loop with simulated
  providers. Use Cursor as an unchanged comparison.

## Capabilities

### New Capabilities

- `providers/request-preparation`: Defines which catalog and client-version
  reads may delay a model request.

### Modified Capabilities

None.

## Impact

Changes the Claude and Codex model request preparation paths in
`dsh-subscriptions`. No UI, streaming, reasoning, DSH core or Git capture, MCP
authentication, or other provider behavior changes.
