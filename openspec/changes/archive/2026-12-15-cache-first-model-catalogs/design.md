# Design

## Context

See proposal.md for the motivation. Today every provider already owns a
`ModelCatalogCache` with a five-minute TTL and a durable snapshot in
`models.json`. Request-time reads (`request()`, `resolve()`) already serve a
stale snapshot while a bounded refresh runs. Picker listing does not:
`listOwnModels` calls `catalog.get()`, which awaits the network once the TTL
lapses, for up to `DISCOVERY_TIMEOUT_MS` (ten seconds) per account. The default
account's catalog is persisted; a secondary account's catalog is persisted only
for Codex (`accountCatalogStore`), and Claude, Grok, Copilot, and Antigravity
build `new ModelCatalogCache()` for it. Codex has `lastKnownOwnModels`, which
`AccountGroupsAdapter` consults when discovery times out; Claude does not. The
Cursor route is already cache-first with a ten-minute TTL, a persisted catalog,
and `revalidateCatalog()` at start. Ollama Cloud keeps an in-memory cache and
awaits it within the bound.

Invalidation is guarded by an epoch per account plus a fence (`catalogFence`,
`epochOf`) so a response that began before a sign-out cannot publish. This
design keeps both.

Recorded measurements, all taken from a server-side process and not from the web
GUI, which requires a session token: the Claude catalog endpoint answered in 170
to 335 ms per account over ten reads; the Cursor SDK catalog read answered in
374 to 2760 ms over six reads, and 15.1 s after the key was rate limited. The
design does not depend on those figures: with a known catalog, a listing does no
network work at all.

## Goals / Non-Goals

**Goals:**

- A listing or a resolution with a known catalog never waits for or starts a
  network read.
- One mechanism for every provider that discovers a catalog, so behavior does
  not diverge per provider.
- A restart does not make any account cold.
- The Claude extra-usage rejection becomes diagnosable without showing provider
  text.

**Non-Goals:**

- No change to request bodies, tool names, headers, streaming, reasoning, usage
  windows, pool selection, or account routing.
- No new setting, screen, or interface state. The two-hour period is a constant,
  not a preference.
- No attempt to avoid the Anthropic rejection by renaming or omitting tools.
- No measurement of picker latency in the web GUI; acceptance is by test.

## Decisions

### D1. Serve the snapshot on every read; the TTL only schedules refresh

`ModelCatalogCache.get()` returns the last known catalog when one exists and
never awaits a fetch in that case; only an empty cache awaits one, through the
existing bound. `cached()` freshness stays available to callers that need to
know whether a refresh is due. `force()` keeps its meaning for explicit reload.
The five-minute TTL constant is replaced by the two-hour refresh period.

_Alternatives:_ a new `listStale()` method used only by the picker, which would
leave `get()` blocking for any other caller and keep two behaviors to test; and
lowering the picker bound from ten seconds, which still waits. Chosen because it
removes the waiting at its source and the behavior is stated once.

### D2. A catalog refresher owns the schedule

A small refresher is created per provider route in `src/index.ts` and registered
with `ctx.effect`, like the existing Claude sync timer, so it stops on dispose.
For each provider and each connected account it holds the next due time. It runs
at start when no catalog is known, and otherwise after a random offset inside
the period. After success the next run is one period later; after failure the
delay doubles from a minimum up to the period, with jitter, and the last known
catalog stays in use. Timers are unreferenced. Reads go through the same fetcher
the cache already uses, so authentication retry and the epoch guard are
unchanged. The set of accounts is read from the token manager at each run, so a
new account is scheduled and a removed one is dropped.

_Alternatives:_ one timer per cache inside `ModelCatalogCache`, which would
spread scheduling over six adapters and make teardown harder; and refreshing on
each listing when due, which is the behavior being removed. Chosen for one place
that owns schedule, back-off, and teardown.

### D3. Persist every account's catalog

`accountCatalogStore(provider, account)` already exists and is used by Codex. It
is passed to Claude, Grok, Copilot, and Antigravity secondary-account caches in
`providers/registration.ts`, with the same `seedFromDisk` fence Codex uses, so a
snapshot cleared by sign-out is not reseeded. Sign-out clears the account entry.

### D4. Last-known fallback for every account adapter

`lastKnownOwnModels` is implemented for Claude, Grok, Copilot, and Antigravity
with the same contract as Codex (no network, `undefined` when nothing is known).
`AccountGroupsAdapter.models()` already prefers it on timeout; with D1 the
listing reaches it first. A listing with no snapshot returns the provider's
built-in list instead of an empty group.

### D5. Invalidation refreshes in place

`clearAccountCatalog(account?)` today drops the in-memory snapshot and fences
the account. It keeps the fence and epoch bump, so an in-flight read started
before the change cannot publish, but it asks the refresher for an immediate
background read of the affected provider or account and keeps serving the
previous snapshot until that read replaces it. Sign-out still removes the
snapshot, the stored entry, and the schedule. Callers: `authChanged` (login,
logout, credential death), the provider settings save, Cursor key save
(`cursorForgetCatalog`), and the reload path in `modelDefaults.catalog(true)`
and `get(provider, true)`, which now refresh in the background instead of
blocking on a cold read.

_Alternative:_ keep invalidating to empty and rely on D1's bounded first read,
which reintroduces the wait on every reload. Rejected.

### D6. Re-announce the picker only on change

The refresher compares a signature of model ids and display names before and
after a refresh, as the Cursor adapter already does with `catalogSignature`, and
calls the route re-announcement (`refreshRoutes` / `handle.replace`) only when
it differs. Initial start keeps the existing announcement. The Cursor
`onCatalogApplied` path keeps its own signature and is not duplicated.

### D7. Cursor and Ollama Cloud join the same period

Cursor keeps its structure; its catalog TTL becomes the shared period and its
refresh joins the refresher's schedule, replacing the ten-minute TTL. Its
credential check and the key-missing behavior are unchanged. Ollama Cloud gains
a stored last-known catalog read and the same background refresh, and keeps
adopted-catalog filtering (discovery enriches, never extends, the list).

### D8. Classify the extra-usage rejection locally

`httpLlmError` already reads the response body to classify it. It additionally
recognizes status 400, an `invalid_request_error` type, and the phrase that
third-party apps draw from extra usage, using the body only as input to that
check, and returns an `LlmError` with a new code, `CLAUDE_EXTRA_USAGE_REQUIRED`,
and a fixed message that does not name an account. The Claude adapter, which
knows the account key in `streamCore(options, account)`, attaches that key to
the failure. The alias lives in the account preferences that
`AccountGroupsAdapter` holds, so that adapter, which already wraps every account
stream, rewrites the message to name the account by its alias or, when none is
saved, its label, and says where to enable extra usage. A failure that reaches
the host by another path (a pool member) keeps the label from the key. The code
is not in the host's retryable list, so it is not retried, and
`classifyPoolFailure` rethrows unknown codes untouched, so the request is not
moved to another account. The body, headers, and tool names are not touched.
Other 400s keep `HTTP_400` and `[provider response body omitted]`.

_Alternatives:_ renaming the four `mcp_*` tools on the Claude wire, which
restores the request but evades a provider billing classification and was
declined; and showing the provider's message, which the existing diagnostics
rule forbids.

## Risks / Trade-offs

- [A withdrawn or newly added model appears up to two hours late] → accepted by
  the owner; reload, sign-in, and sign-out refresh at once in the background.
- [A refresh started before sign-out publishes afterward] → the epoch and fence
  guards stay on every read the refresher starts; a test releases a held read
  after sign-out.
- [A catalog no longer matches what the provider serves, so a model fails at
  request time] → request failures already report the provider's error, and the
  request path keeps its bounded discovery when no catalog confirms the model.
- [Several providers read at once at start] → random offsets inside the period,
  immediate reads only for empty caches.
- [A rate-limited key makes refresh fail repeatedly (Cursor returned 429 under a
  burst)] → back-off with jitter and one in-flight read per cache; there is no
  retry inside a failed refresh.
- [The extra-usage phrase changes at Anthropic] → classification falls back to
  today's generic `HTTP_400` message, which is a safe default; the fixture
  records the observed phrase.
- [Storing more catalogs enlarges `models.json`] → one entry per account, a few
  kilobytes each.

## Migration Plan

No data migration. A stored default-account snapshot is read as before; a
missing secondary-account snapshot is treated as no known catalog and is read
once, then stored. Rollback is a release revert: the stored entries are ignored
by the previous version.
