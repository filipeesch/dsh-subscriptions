# Agent Note: Cache-first model catalogs

Status: implemented

## Problem

The model picker waited on provider discovery whenever a catalog snapshot was
older than five minutes: listing blocked for up to ten seconds per account, and
a slow provider could leave a group empty. Secondary accounts of Claude, Grok,
Copilot, and Antigravity kept their catalogs only in memory, so a restart
started cold. Claude had no last-known fallback. Separately, a Claude turn
rejected by Anthropic for extra usage failed with the generic `HTTP_400`
body-omitted error, giving the reader no account or remedy.

## Decision

`ModelCatalogCache.get()` returns the last known snapshot without starting or
awaiting a network read, stale or not. Only an empty cache fetches, bounded by
the ten-second discovery bound; a cold failure sets a five-second backoff so a
later listing does not retry immediately. `request()` and `resolve()` keep
serving a stale snapshot while their bounded refresh runs, so reasoning efforts
and limits stay resolvable. `force()` remains the explicit reload and the
refresher's path.

A `CatalogRefresher` (`src/providers/catalog-refresher.ts`) owns one schedule
for every provider route and connected account: immediate read when nothing is
known, otherwise a random offset inside the two-hour period; success schedules
one period later; failure doubles from a one-minute minimum with jitter up to
the period and keeps the snapshot; timers are unreferenced; one read runs per
target at a time; disposing clears every timer. The account list is read from
the token manager at each run. The picker is re-announced only when a picker
signature of model ids and names changed; Cursor keeps its own metadata
signature.

`accountCatalogStore(provider, account)` with the `seedFromDisk` fence is used
by the secondary caches of Claude, Grok, Copilot, and Antigravity as well as
Codex. Each of those adapters exposes `lastKnownOwnModels` and a built-in row
fallback; `AccountGroupsAdapter` lists the stored catalog when discovery times
out and built-in rows when no catalog is known. Sign-out removes the memory
snapshot, stored entry, and schedule.

`clearAccountCatalog` keeps the epoch and fence guards but now refreshes in
place: the previous snapshot keeps serving while only the affected provider or
account is asked to read again; `remove: true` is the sign-out path that drops
the snapshot and stored entry. Login, a changed credential, provider settings
save, Cursor key save, and manual reload use the in-place path. Cursor and
Ollama Cloud join the shared period; Ollama Cloud stores its discovered
enrichment in `models.json` and still filters by the adopted list.

`httpLlmError` recognizes HTTP 400 plus `invalid_request_error` plus the
extra-usage phrase and returns `CLAUDE_EXTRA_USAGE_REQUIRED` with a fixed local
message. The Claude adapter attaches the account key and `AccountGroupsAdapter`
rewrites the message using the account's alias or label and
`claude.ai/settings/usage`. No provider response text enters the message or
cause. The code is outside the retryable set and the pool rethrows unknown
codes, so the request is neither retried nor moved to another account. The
request body and the `mcp_*` tool names are unchanged by this change; the later
[tool-name alias note](../provider/2026-12-15-claude-mcp-tool-name-alias.md)
aliases those names on the Claude wire.

## Alternatives considered

**A separate `listStale()` read for the picker.** That would leave `get()`
blocking for every other caller and keep two cache behaviors to test; changing
`get()` removes the wait at its source.

**Lowering the picker's discovery bound.** A shorter timeout still waits on
every stale listing and adds a failure mode where an early answer is discarded.

**Keeping invalidation to empty on reload and login.** Relying on the bounded
first read would reintroduce the wait on every reload and make the picker flash
empty; refreshing in place keeps the previous catalog serving meanwhile.

**One timer per cache inside `ModelCatalogCache`.** Scheduling would spread
across six adapters and make teardown and backoff harder to share; one refresher
owns schedule, backoff, and teardown.

**Always re-announcing after every refresh.** That makes the host re-list an
unchanged catalog every two hours; comparing the picker signature avoids it.

**Renaming or omitting the `mcp_*` tools on the Claude wire.** That restores the
request by evading a provider billing classification and was declined for this
change; the owner later reversed that decision in the
[tool-name alias note](../provider/2026-12-15-claude-mcp-tool-name-alias.md).

## What would prove the two-hour period wrong

Evidence that a provider model withdrawal or addition matters to a reader before
the next two-hour refresh and that they cannot trigger Reload, or a refresh rate
that causes provider throttling or measurable extra cost. Either would argue for
a shorter period or event-driven refresh. Conversely, no withdrawn model causing
request failures across several refresh periods would confirm the period is not
too long.

## Consequences

A listing or model resolution with a known catalog does no network work and
answers immediately; capability metadata stays stable across refreshes. A
withdrawn or added model can appear up to two hours late in the picker; the
provider remains authoritative on a request, and explicit Reload or Cursor
Refresh reads immediately. Background refreshes add one catalog read per
provider and account every two hours, with failure backoff and no retry inside a
failed refresh. Every account's catalog enlarges `models.json` by a few
kilobytes. The Claude extra-usage failure is diagnosable without exposing
provider text. Verification is unit-level: fake-clock cache and refresher specs,
account-group fallback and naming specs, per-account persistence tests for the
four adapters, and the existing request-preparation, pool, and Cursor specs; the
web GUI picker latency was not measured.
