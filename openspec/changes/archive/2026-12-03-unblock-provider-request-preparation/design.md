# Design

## Context

The account wrapper uses the picker-style catalog read in both model resolution
and stream selection. That read waits for freshness even when a stale snapshot
already confirms the model. The Claude generation path also awaits the
npm-backed version resolver, whose initial floor can invoke a synchronous local
probe. See [the proposal](proposal.md) for the observed impact.

## Goals / Non-Goals

**Goals:** Use account-specific evidence to prepare requests without waiting for
optional refreshes. Verify the ordering at the transport boundary after a real
DSH tool result.

**Non-Goals:** Change picker or manual refresh behavior, account preferences,
pool or quota policy, credential recovery, or Cursor's tool-call grouping. No UI
design is needed.

## Decisions

1. **Separate request eligibility from picker freshness.** In the Claude and
   Codex account paths, use the account's cached or persisted catalog if it
   confirms the model under current preferences. Deduplicate background refresh
   and bound it independently of the request that starts it. Let the existing
   bounded discovery path decide when no usable snapshot confirms the model,
   including a catalog that lacks the requested model. Apply this to both
   resolution and dispatch so an improvement at one entry point is not lost at
   the other. Keep catalog listing and manual refresh semantics separate. Reuse
   the current cache ownership and invalidation mechanisms instead of
   introducing a second catalog or applying a cache policy to every provider.
2. **Give Claude generation a nonblocking version read.** Serve the greatest
   usable version already known, starting with the bundled fallback. Make local
   detection asynchronous and reuse one bounded refresh in flight; registry
   lookups keep their existing timeout and retry cadence. Pass the available
   version to generation without joining a refresh initiated by catalog or
   settings work. Preserve explicitly awaited metadata refresh where required
   and leave Codex's version policy unchanged. Do not warm everything
   synchronously at startup: that only moves the wait and creates work for
   unused routes.
3. **Assert order, not elapsed milliseconds.** Use the actual DSH agent loop, a
   local tool, the plugin's request preparation, and simulated provider
   transport. Hold the catalog or version lookup behind a test barrier. Assert
   receipt of the tool result with the expected account and model before
   releasing the barrier; also exercise a later request after refresh. Use the
   same tool round trip for Cursor as a control, without altering its runtime.

## Risks / Trade-offs

- A catalog can be stale while permissions change remotely. Preserve account
  presence and preference checks, auth-error handling, and invalidation; a
  revoked or replaced account must not regain eligibility from an old refresh.
  The provider remains authoritative when it rejects a model.
- The first Claude request may use the bundled version before discovery can
  advertise a newer one. Keep the compatible bundled floor and use the newer
  usable version for later requests without downgrading on lookup failure or
  out-of-order completion.
- Repeated requests can start overlapping refreshes if callers own the refresh
  lifetime. Coalesce by account or version cache, preserve failure bounds, and
  do not let an abandoned refresh repopulate invalidated entries.

## Migration Plan

No schema or configuration migration. Existing usable snapshots seed request
preparation; rolling back restores the previous blocking reads.
