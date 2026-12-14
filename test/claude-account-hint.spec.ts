/**
 * The add-account hint names both ways to add a second Claude account.
 *
 * `OAuthProviderDetail` is a pure function of its props — the page calls it
 * during render rather than mounting it as a child — so a plain call plus the
 * tree walker reads exactly the markup the page produces, without React
 * reconciliation.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OAuthProviderDetail } from '../src/client/OAuthProviderDetail.js'
import type { OAuthDetailProps } from '../src/client/OAuthProviderDetail.js'
import { en, zh } from '../src/client/locales.js'
import type { SubscriptionsKey } from '../src/client/locales.js'
import { nodes, text } from './component-harness.js'

/** A translate over the shipped dictionary of one locale. */
function translate(dictionary: typeof en | typeof zh) {
  return (key: SubscriptionsKey, params?: Record<string, unknown>) =>
    dictionary[key].replace(/{(w+)}/g, (_, name: string) =>
      String(params?.[name] ?? ''),
    )
}

/** One connected account with no login running: where the hint appears. */
function connected(
  provider: OAuthDetailProps['provider'],
  dictionary: typeof en | typeof zh,
  busy = false,
): OAuthDetailProps {
  return {
    t: translate(dictionary),
    provider,
    status: {
      busy,
      accounts: [{ key: 'me@example.test', isDefault: true }],
    },
    error: undefined,
    usages: {},
    observedAt: {},
    usageErrors: {},
    usageLoading: {},
    deviceCode: undefined,
    copiedCode: false,
    manualDraft: '',
    resetBusy: false,
    resetAccount: undefined,
    resetMessage: '',
    onManualDraft: () => undefined,
    onManualSubmit: () => undefined,
    onLogin: () => undefined,
    onCancel: () => undefined,
    onLogout: () => undefined,
    onSetDefault: () => undefined,
    onCopyDeviceCode: () => undefined,
    onRefreshUsage: () => undefined,
    onManage: () => undefined,
    onPrepareReset: () => undefined,
  }
}

/** Every paragraph the detail rendered, in order. */
function paragraphs(props: OAuthDetailProps): string[] {
  return nodes(OAuthProviderDetail(props))
    .filter((node) => node.type === 'p')
    .map((node) => text(node))
}

test('Claude states every way to add a second account', () => {
  const rendered = paragraphs(connected('claude', en))
  assert.ok(
    rendered.includes(en.addAccountHintClaude),
    'the Claude row carries the Claude hint',
  )
  assert.equal(
    rendered.includes(en.addAccountHint),
    false,
    'the browser-only wording would leave the import unmentioned',
  )
})

test('the Claude hint names the browser, the incognito manual code, and the import', () => {
  // Wording is behavior here: each of the three ways must be recognizable, or a
  // reader concludes browser authorization is the only option.
  const hint = en.addAccountHintClaude
  assert.match(hint, /browser/i)
  assert.match(hint, /incognito/i)
  assert.match(hint, /manual code/i)
  assert.match(hint, /Claude Code/)
})

test('the Chinese row carries the same three ways', () => {
  const rendered = paragraphs(connected('claude', zh))
  assert.ok(rendered.includes(zh.addAccountHintClaude))
  const hint = zh.addAccountHintClaude
  assert.match(hint, /[\u4e00-\u9fff]/, 'the hint is Chinese, not English')
  assert.match(hint, /无痕/)
  assert.match(hint, /Claude Code/)
})

test('every other provider keeps the shared hint', () => {
  for (const provider of ['codex', 'grok', 'copilot', 'antigravity'] as const) {
    const rendered = paragraphs(connected(provider, en))
    assert.ok(
      rendered.includes(en.addAccountHint),
      `${provider} keeps the shared hint`,
    )
    assert.equal(
      rendered.includes(en.addAccountHintClaude),
      false,
      `${provider} never shows the Claude wording`,
    )
  }
})

test('a running login hides the hint until it settles', () => {
  const rendered = paragraphs(connected('claude', en, true))
  assert.equal(rendered.includes(en.addAccountHintClaude), false)
})
