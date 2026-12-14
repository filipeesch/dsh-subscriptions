/**
 * The add-account hint before authorizing: browser authorization signs in
 * whichever account the browser currently holds, so the reader switches
 * accounts there first. The dialog pins that wording and its two actions.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AddAccountDialog } from '../src/client/AddAccountDialog.js'
import { en, zh } from '../src/client/locales.js'
import type { SubscriptionsKey } from '../src/client/locales.js'
import { Component, nodes, settle, text } from './component-harness.js'

function translate(dictionary: typeof en | typeof zh) {
  return (key: SubscriptionsKey, params?: Record<string, unknown>) =>
    dictionary[key].replace(/\{(\w+)\}/g, (_, name: string) =>
      String(params?.[name] ?? ''),
    )
}

function dialog(
  dictionary: typeof en | typeof zh,
  handlers: {
    onCancel?: () => void
    onContinue?: (method?: 'oauth' | 'keychain') => void
  } = {},
) {
  const component = new Component(() =>
    AddAccountDialog({
      provider: 'claude',
      providerName: 'Claude',
      t: translate(dictionary),
      onCancel: handlers.onCancel ?? (() => undefined),
      onContinue: handlers.onContinue ?? (() => undefined),
    }),
  )
  component.render()
  return component
}

test('the add-account dialog warns to switch accounts in the browser first', () => {
  const component = dialog(en)
  const body = text(component.tree)
  assert.match(body, /Add a Claude account/)
  assert.match(
    body,
    /Sign in to the other Claude account in your browser first/,
  )
  assert.match(body, /connects the same account again/)
  assert.match(body, /own picker group/)
  assert.ok(
    nodes(component.tree).some(
      (node) => node.type === 'button' && text(node) === en.cancel,
    ),
  )
  assert.ok(
    nodes(component.tree).some(
      (node) => node.type === 'button' && text(node) === en.addAccountContinue,
    ),
  )
})

test('the Chinese dialog states the same switch-account prerequisite', () => {
  const body = text(dialog(zh).tree)
  assert.match(body, /添加 Claude 账号/)
  assert.match(body, /先在浏览器中登录另一个/)
  assert.match(body, new RegExp(zh.addAccountContinue))
})

test('browser authorization and the Claude Code import stay available, and Cancel closes', async () => {
  const started: (string | undefined)[] = []
  let cancelled = 0
  const component = dialog(en, {
    onContinue: (method) => {
      started.push(method)
    },
    onCancel: () => {
      cancelled++
    },
  })
  const buttons = nodes(component.tree).filter((node) => node.type === 'button')
  buttons.find((node) => text(node) === en.addAccountKeychain)!.props.onClick()
  buttons.find((node) => text(node) === en.addAccountContinue)!.props.onClick()
  buttons.find((node) => text(node) === en.cancel)!.props.onClick()
  await settle(component)
  assert.deepEqual(started, ['keychain', 'oauth'])
  assert.equal(cancelled, 1)
})
