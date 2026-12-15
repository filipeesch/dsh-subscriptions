# Agent Note: Request-time catalog eligibility

Status: implemented

## Problem

After a tool returned, the next subscription request could spend the user's wait
on work the plugin had already replaced answers for. Account validation ran on
the picker's catalog read, which awaits freshness, so a Claude or Codex request
held until model discovery answered. With account pooling enabled, membership
assembly ran the same listing read for every account before a request could
choose a member. Claude generation separately awaited the npm CLI-version
resolver, whose floor can shell out to `claude --version`, so the first turn
after a restart could also wait on a local probe.

The waits were reproduced end to end: the real DSH agent loop, the plugin's own
account route and default pool, and simulated provider transports delivered a
local tool result only after the held discovery was released.

## Decision

A request asks its account route which account serves the model. The route asks
the provider adapter's `requestOwnModels` first: the last usable catalog (warm
or persisted, account-scoped) answers immediately when it lists the model, and a
stale snapshot also starts one deduplicated bounded refresh. Only `undefined` —
nothing usable known — falls through to the existing bounded discovery. Account
presence, preferences, quota ranking, failover, and explicit listing keep their
existing semantics. Cursor, a key route outside the account wrapper, keeps its
own stale-while-revalidate path untouched.

Automatic pool membership uses the same request-time evidence per account, so
building a pool cannot wait on a freshness read either. A cold account's catalog
is still discovered within the request's bound whenever existing health and
quota evidence could let it serve; when that evidence already excludes it, its
catalog cannot change the routing of this request, so its discovery runs behind
the request instead of holding it. The account is never made eligible and its
discovery is never disabled, and the model only some accounts list stays pinned
to the accounts that list it.

The request path's refresh reuses explicit listing's auth retry: a 401 forces
one credential refresh, and a second rejection invalidates the snapshot. An
invalidation fences the account's stored snapshot until a fresh discovery
succeeds, so a held clear cannot reseed an unopened secondary cache, and the
refresh's generation token stops a late reply — or an older generation's 401 —
from touching a newer login.

A provider-wide invalidation (a manual catalog reset) fences every account,
including ones this provider has not opened yet, so a stale file whose clear is
still in flight cannot seed itself on first read. Only a listing owned by the
current account generation may reopen a fence: a reply that resolves after the
invalidation cannot restore the eligibility it no longer describes. A credential
change or reload now refreshes in place, keeping the previous snapshot until the
new read lands; sign-out removes the snapshot as described in the
[cache-first catalog note](2026-12-15-cache-first-model-catalogs.md).

Request-time catalog reads are bounded in real time, not only by an abort
signal. An expired read abandons its refresh: the in-flight slot is released so
the next call can refresh again, and the abandoned attempt's late reply never
publishes. A discovery that just failed is carried through the rest of the
request instead of being asked again, so a 503 cannot turn into a second,
unbounded wait; explicit listing keeps its own retry.

Generation presents the version `NpmCliVersionCache.serve` already knows, or the
bundled fallback before anything has settled. The pool's quota poll — which runs
before the turn's request — reads that same served version instead of joining
the awaiting lookup, so quota selection cannot delay generation; the quota data,
its timeout, and Settings' awaited reads are unchanged. Each source publishes as
it lands, so a slow local probe never holds an arrived registry answer.
Discovery is asynchronous and coalesced, and a generation-only route still
starts the next lookup when the TTL or the failure cadence is due. A failure or
an out-of-order older answer never downgrades the version; an equal registry
answer still confirms npm provenance. Explicitly awaited metadata reads
(Settings, usage, catalog fetch) keep their existing contract.

## Alternatives considered

**Shorten the discovery TTL instead.** That only changes when the wait happens:
the blocking read would fire more often, and the request would still hold every
time it did.

**Keep a second request-only catalog.** Two caches for one account disagree
about invalidation and capability metadata, and a 401 that clears one would
leave the other serving a dead login.

**Await discovery behind a tighter timeout.** A bound does not remove a wait the
available data already answers; it only shortens the stall and adds a failure
mode where a usable account discards its own catalog.

**Apply the request-path read to every provider.** Only Claude and Codex were
reproduced on this route. Widening it would give every account provider a new
eligibility rule without evidence it has the same wait.

**Present the registry version only after the first lookup, and keep awaiting
it.** The first generation after a restart is exactly the request a user feels,
so the bundled fallback serves it instead.

**Leave pool assembly on the listing read.** Membership is part of preparing a
request, so it inherited the same wait; keeping the listing read there would
have left the default configuration as slow as before.

**Keep a failed discovery's follow-on lookup inside the same budget.** A second
read against an endpoint that just failed is still a wait the fallback already
answered; carrying the fallback keeps the request's budget for real work.

## Consequences

A stale snapshot can briefly route on a model list the provider has since
changed. The provider stays authoritative when it rejects the model, and
invalidation, account presence, and preferences still gate eligibility, so a
revoked login cannot regain it from an old catalog.

The first Claude generation after a restart can present the bundled CLI version
until discovery finishes. Later requests present the newer version; a lookup
failure cannot move it backwards. The pool's usage poll still awaits metadata on
purpose, because a quota decision is not a generation request.

Verification lives in `request-preparation` (stale, cold, missing-model,
isolation, selected-account capabilities, auth retry, targeted and provider-wide
fencing, stale-listing replies, bounded reads, fallback carry, version
publishing) and `request-preparation-round-trip` (the real loop with the default
pool: a quota exclusion with a cold excluded account, Claude with npm held and
Codex, plus the unmodified Cursor control). Reverting any one fix makes those
specs hang or fail.
