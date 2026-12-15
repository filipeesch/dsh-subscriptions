# Proposal

## Why

The model picker waits on the network. Once a provider's five-minute catalog
cache expires, listing models blocks for up to ten seconds per account, and
selecting a model re-reads the catalog per account. Secondary accounts of
Claude, Grok, Copilot, and Antigravity keep their catalog only in memory, so
every restart starts cold. Claude has no last-known-catalog fallback, so a slow
read can leave an account's picker group empty. The reader asked for the picker
to always read a cache that refreshes in the background, regardless of how long
the provider takes.

Separately, a Claude turn can fail with
`claude API error (HTTP 400, HTTP_400): [provider response body omitted]`.
Replaying the recorded request showed that Anthropic answers
`invalid_request_error` "Third-party apps now draw from your extra usage, not
your plan limits" for the account that has no extra usage enabled, whenever the
request carries a tool whose name starts with `mcp_`. The plugin hides the
response body, so the turn gives no hint of the cause or the account.

## What Changes

- Every model catalog read for the picker and for model resolution serves the
  last known catalog without waiting for the network, whether or not it is
  stale. Only a provider or account with no known catalog waits, within the
  existing ten-second bound, and then lists the built-in models.
- Each provider and each connected account refreshes its catalog in the
  background every two hours, at a randomized offset, keeping the last known
  catalog when a refresh fails and backing off before the next attempt.
- The catalog of every connected account is stored on disk, so a restart no
  longer starts cold. Claude gains a last-known-catalog fallback.
- A change that can alter an account's catalog refreshes only the affected
  provider or account in the background and keeps serving the old catalog until
  the new one arrives: sign-in, sign-out, a changed credential, a changed
  provider setting, and the manual reload.
- The picker is re-announced to the host only when the set of model ids or names
  changed.
- A Claude turn that Anthropic rejects for extra usage fails with its own error
  code and a local message that names the account and where to enable extra
  usage. The provider's response text is still never shown, and every other 400
  keeps its current message.
- No tool is renamed or removed to avoid that rejection.

## Capabilities

### New Capabilities

- `providers/model-catalog-cache`: Defines when a model catalog is served from
  the last known snapshot, how and when it refreshes, and what survives a
  restart.

### Modified Capabilities

- `providers/account-model-groups`: An account's group lists the account's last
  known catalog, so a slow or failing catalog read no longer empties it.
- `providers/claude`: A turn rejected for extra usage reports a specific failure
  that names the account.

## Impact

Changes the catalog cache, account adapters, and route announcements of the
Claude, Codex, Grok, Copilot, Antigravity, Cursor, and Ollama Cloud routes in
`dsh-subscriptions`, the failure classification of Claude requests, the settings
reload and sign-in paths that already invalidate catalogs, and
`docs/account-management.md`, the changelog, and the Agent Notes. No request
body, tool name, streaming, reasoning, usage, or pool behavior changes, and no
new setting or screen is added. Models Anthropic or another provider withdraws
disappear from the picker after the next background refresh, up to two hours
later. A background refresh adds one catalog read per provider and account every
two hours.
