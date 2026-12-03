# Tasks

## 1. Account Catalogs

- [x] 1.1 Add a request-specific catalog read for Claude and Codex and use it in
      account validation for model resolution and dispatch. Test that a stale
      same-account catalog confirming the model allows the request to proceed
      before refresh settles.
- [x] 1.2 Preserve routing and refresh boundaries. Test bounded discovery for
      missing or inconclusive snapshots, account isolation and preferences,
      invalidation during refresh, and coalescing of concurrent refreshes.
      Verify picker and manual refresh behavior and existing pool policy still
      pass their focused tests.

## 2. Claude CLI Version

- [x] 2.1 Give Claude generation a nonblocking version read backed by a bundled
      fallback and asynchronous discovery. Test that a request is sent with the
      available version while discovery is pending, that a later request uses
      the newer learned version, and that lookup failure or an older result
      cannot downgrade it.
- [x] 2.2 Verify registration uses the nonblocking read for Claude generation
      without invoking a synchronous probe, and that explicitly awaited metadata
      refresh and Codex's version behavior retain their existing contract. Run
      the focused CLI version tests.

## 3. Tool Round Trip

- [x] 3.1 Exercise the real DSH agent loop with a local tool and simulated
      Claude and Codex transports. Hold catalog refresh for each route and
      version lookup for Claude behind a test barrier; assert that the provider
      receives the tool result on the expected account and model before the
      barrier is released.
- [x] 3.2 Run the same round trip with simulated Cursor as an unchanged control.
      Verify that the result reaches the existing run while catalog refresh is
      pending and that its tool-call grouping behavior remains unchanged.
- [x] 3.3 Run the affected account, catalog, version, and provider integration
      checks and the project build. Validate this change with
      `openspec validate unblock-provider-request-preparation --strict`.
