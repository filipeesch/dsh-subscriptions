import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  accountDraftChanged,
  accountDraftFromPreferences,
  accountEntryRows,
  accountEntrySelection,
  accountModelRows,
  accountPoolSelection,
  accountPreferencesFromDraft,
  mergeAccountChanges,
  mergeLatestAccounts,
  mergePromptCacheTtl,
} from '../src/client/account-preferences.js'
import { AccountManageDialog } from '../src/client/AccountManageDialog.js'
import { en, zh } from '../src/client/locales.js'
import type { SubscriptionsKey } from '../src/client/locales.js'
import type { ProviderPreferences } from '../src/provider-settings.js'
import type { AccountStatus } from '../src/client/SubscriptionsSection.js'
import { Component, nodes, settle, text } from './component-harness.js'

const t = (key: SubscriptionsKey, params?: Record<string, unknown>) =>
  en[key].replace(/\{(\w+)\}/g, (_, name: string) =>
    String(params?.[name] ?? ''),
  )

const models = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
]
test('account pool defaults include newly discovered models; [] includes none', () => {
  assert.deepEqual([...accountPoolSelection({}, models)], ['a', 'b'])
  assert.deepEqual([...accountPoolSelection({ poolModels: [] }, models)], [])
  assert.deepEqual(
    [...accountPoolSelection({ poolModels: ['a'] }, models)],
    ['a'],
  )
})
test('saved unavailable model IDs remain editable without inventing discovered models', () => {
  assert.deepEqual(
    accountModelRows(
      { key: 'personal', label: 'Personal', models: [] },
      { poolModels: ['gone'] },
    ),
    [{ id: 'gone', name: 'gone', unavailable: true }],
  )
})
test('model editor saves latest accounts, not its old draft, including removal', () => {
  const draft = {
    visibleModels: ['a'],
    accounts: { personal: { alias: 'Old' } },
  }
  assert.deepEqual(
    mergeLatestAccounts(draft, {
      accounts: { personal: { alias: 'New', poolEnabled: false } },
    }),
    {
      visibleModels: ['a'],
      accounts: { personal: { alias: 'New', poolEnabled: false } },
    },
  )
  assert.deepEqual(mergeLatestAccounts(draft, {}), { visibleModels: ['a'] })
  assert.equal(draft.accounts.personal.alias, 'Old')
})
test('account manager preserves latest other settings and untouched accounts', () => {
  const latest = {
    visibleModels: [],
    tools: { image_generate: false },
    contextWindows: { a: 1000 },
    accounts: { work: { alias: 'Work' }, personal: { alias: 'Old' } },
  }
  assert.deepEqual(
    mergeAccountChanges(latest, {
      personal: { poolEnabled: false, independentEntry: true, poolModels: [] },
    }),
    {
      ...latest,
      accounts: {
        work: { alias: 'Work' },
        personal: {
          poolEnabled: false,
          independentEntry: true,
          poolModels: [],
        },
      },
    },
  )
  assert.equal(latest.accounts.personal.alias, 'Old')
})
test('the TTL draft replaces the re-read settings value; clearing it drops the field', () => {
  const latest = {
    visibleModels: ['a'],
    promptCacheTtl: '1h' as const,
    accounts: { personal: { alias: 'Old' } },
  }
  assert.deepEqual(mergePromptCacheTtl(latest, '5m'), {
    visibleModels: ['a'],
    promptCacheTtl: '5m',
    accounts: latest.accounts,
  })
  assert.deepEqual(mergePromptCacheTtl(latest, undefined), {
    visibleModels: ['a'],
    accounts: latest.accounts,
  })
  assert.equal(
    latest.promptCacheTtl,
    '1h',
    'the merge does not mutate the re-read settings',
  )
})
test('account copy is bilingual and names the new controls', () => {
  for (const key of Object.keys(en).filter(
    (key) =>
      key.startsWith('accounts') ||
      key.startsWith('account') ||
      key.startsWith('providerSettings') ||
      key.startsWith('addAccountDialog'),
  ) as (keyof typeof en)[]) {
    assert.ok(en[key].length, key)
    assert.ok(zh[key].length, key)
  }
  assert.equal('accountsIndependent' in en, false)
  assert.equal('accountsIndependentHint' in en, false)
  assert.match(en.providerSettingsHint, /Manage dialog/)
  assert.match(en.accountPickerHint, /never use another account/)
  assert.match(en.accountPoolNote, /does not change the picker group/)
  assert.match(zh.accountPickerHint, /不会使用其他账号/)
})
test('picker rows keep unavailable saved models and default to every model', () => {
  const models = [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta' },
  ]
  assert.deepEqual([...accountEntrySelection({}, models)], ['a', 'b'])
  assert.deepEqual([...accountEntrySelection({ entryModels: [] }, models)], [])
  assert.deepEqual(
    accountEntryRows(
      { key: 'k', label: 'K', models },
      { entryModels: ['b', 'gone'] },
    ).map((row) => ({ id: row.id, unavailable: row.unavailable })),
    [
      { id: 'a', unavailable: false },
      { id: 'b', unavailable: false },
      { id: 'gone', unavailable: true },
    ],
  )
})

test('one account draft writes only its own fields on top of the latest settings', () => {
  const models = [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta' },
  ]
  const latest: ProviderPreferences = {
    visibleModels: ['a'],
    accounts: {
      work: { alias: 'Work', independentEntry: true },
      personal: { alias: 'Old' },
    },
  }
  const loaded = accountDraftFromPreferences(latest.accounts!.work, models)
  assert.equal(loaded.entryAuto, true)
  assert.equal(accountDraftChanged(loaded, loaded), false)
  assert.equal(loaded.alias, 'Work')
  const next = accountPreferencesFromDraft(latest.accounts!.work, {
    ...loaded,
    alias: '  Trabalho ',
    entryAuto: false,
    entryModels: ['a'],
    poolAuto: false,
    poolModels: ['b'],
  })
  assert.deepEqual(next, {
    alias: 'Trabalho',
    independentEntry: true,
    entryModels: ['a'],
    poolEnabled: true,
    poolModels: ['b'],
  })
  assert.deepEqual(mergeAccountChanges(latest, { work: next }), {
    visibleModels: ['a'],
    accounts: {
      work: next,
      personal: { alias: 'Old' },
    },
  })
  assert.equal(latest.accounts!.personal.alias, 'Old')
})

interface Catalog {
  provider: string
  settings: ProviderPreferences
  accounts: {
    key: string
    label: string
    models: { id: string; name: string }[]
    unavailable?: boolean
  }[]
  models: { id: string; name: string }[]
  tools: []
}

function rpcFixture(initial: Catalog) {
  let data = structuredClone(initial)
  const calls: { endpoint: string; payload: Record<string, unknown> }[] = []
  const rpc = {
    call: async (
      _channel: string,
      endpoint: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'subscriptions-auth.providerSettings')
        return { ok: true, value: structuredClone(data) }
      if (endpoint === 'subscriptions-auth.setProviderSettings') {
        data = {
          ...data,
          settings: payload.settings as ProviderPreferences,
        }
        return { ok: true, value: { ok: true } }
      }
      return { ok: false, error: { message: 'unexpected ' + endpoint } }
    },
  }
  return {
    rpc: rpc as never,
    calls,
    replaceSettings: (settings: ProviderPreferences) => {
      data = { ...data, settings }
    },
    replaceAccounts: (accounts: Catalog['accounts']) => {
      data = { ...data, accounts }
    },
  }
}

function catalogWith(
  overrides: Partial<Catalog['accounts'][number]> = {},
  settings: ProviderPreferences = {
    accounts: {
      work: { alias: 'Work' },
      personal: { alias: 'Personal' },
    },
  },
): Catalog {
  return {
    provider: 'claude',
    settings,
    models: [
      { id: 'opus', name: 'Opus' },
      { id: 'sonnet', name: 'Sonnet' },
    ],
    accounts: [
      {
        key: 'work',
        label: 'work@example.com',
        models: [
          { id: 'opus', name: 'Opus' },
          { id: 'sonnet', name: 'Sonnet' },
        ],
        ...overrides,
      },
      {
        key: 'personal',
        label: 'me@example.com',
        models: [{ id: 'sonnet', name: 'Sonnet' }],
      },
    ],
    tools: [],
  }
}

function manageDialog(
  fixture: ReturnType<typeof rpcFixture>,
  handlers: { onClose?: () => void; onSaved?: () => void } = {},
  account: AccountStatus = {
    key: 'work',
    account: 'work@example.com',
    alias: 'Work',
    isDefault: true,
  },
) {
  let closed = 0
  let saved = 0
  const component = new Component(() =>
    AccountManageDialog({
      provider: 'claude',
      providerName: 'Claude',
      account,
      rpc: fixture.rpc,
      t,
      onClose: () => {
        closed++
        handlers.onClose?.()
      },
      onSaved: () => {
        saved++
        handlers.onSaved?.()
      },
    }),
  )
  component.render()
  return { component, closed: () => closed, saved: () => saved }
}

function nameInput(component: Component) {
  const input = nodes(component.tree).find(
    (node) =>
      node.type === 'input' &&
      node.props.value !== undefined &&
      node.props.type === undefined,
  )
  assert.ok(input, 'the account name input')
  return input
}

test('saving one account leaves the other account untouched; cancel writes nothing', async () => {
  const fixture = rpcFixture(catalogWith())
  const view = manageDialog(fixture)
  await settle(view.component)
  nameInput(view.component).props.onChange({ target: { value: 'Trabalho' } })
  await settle(view.component)
  assert.match(text(view.component.tree), /Unsaved changes to Trabalho/)
  // Cancel writes nothing.
  const cancel = nodes(view.component.tree).find(
    (node) => node.type === 'button' && text(node) === en.cancel,
  )!
  cancel.props.onClick()
  await settle(view.component)
  assert.equal(view.closed(), 1)
  assert.equal(
    fixture.calls.some((call) =>
      call.endpoint.endsWith('.setProviderSettings'),
    ),
    false,
  )
  // Reopen and save.
  const again = manageDialog(fixture)
  await settle(again.component)
  nameInput(again.component).props.onChange({ target: { value: 'Trabalho' } })
  await settle(again.component)
  const save = nodes(again.component.tree).find(
    (node) => node.type === 'button' && text(node) === en.accountSave,
  )!
  assert.equal(save.props.disabled, false)
  nodes(again.component.tree)
    .find((node) => node.type === 'form')!
    .props.onSubmit({ preventDefault() {} })
  await settle(again.component)
  assert.equal(again.saved(), 1)
  const write = fixture.calls.find((call) =>
    call.endpoint.endsWith('.setProviderSettings'),
  )!
  assert.deepEqual(write.payload, {
    provider: 'claude',
    settings: {
      accounts: {
        work: { alias: 'Trabalho', poolEnabled: true },
        personal: { alias: 'Personal' },
      },
    },
  })
})

test('a concurrent save of another account survives this account save', async () => {
  const fixture = rpcFixture(catalogWith())
  const view = manageDialog(fixture)
  await settle(view.component)
  // Another client renames the personal account after this dialog loaded.
  fixture.replaceSettings({
    accounts: {
      work: { alias: 'Work' },
      personal: { alias: 'Pessoal', poolEnabled: false },
    },
  })
  nameInput(view.component).props.onChange({ target: { value: 'Trabalho' } })
  await settle(view.component)
  nodes(view.component.tree)
    .find((node) => node.type === 'form')!
    .props.onSubmit({ preventDefault() {} })
  await settle(view.component)
  const write = fixture.calls.find((call) =>
    call.endpoint.endsWith('.setProviderSettings'),
  )!
  assert.deepEqual(
    (write.payload.settings as ProviderPreferences).accounts!.personal,
    { alias: 'Pessoal', poolEnabled: false },
  )
  assert.equal(
    (write.payload.settings as ProviderPreferences).accounts!.work.alias,
    'Trabalho',
  )
  assert.equal(
    fixture.calls.at(-2)!.endpoint,
    'subscriptions-auth.providerSettings',
    'a fresh read immediately precedes the write',
  )
})

test('an unavailable catalog keeps the saved picker selection and says so', async () => {
  const fixture = rpcFixture(
    catalogWith(
      { models: [], unavailable: true },
      { accounts: { work: { entryModels: ['gone'] } } },
    ),
  )
  const view = manageDialog(fixture)
  await settle(view.component)
  const body = text(view.component.tree)
  assert.match(body, new RegExp(en.accountCatalogTitle))
  assert.match(body, /gone/)
  assert.match(body, new RegExp(en.modelsUnavailable))
  const autoLabel = nodes(view.component.tree).find(
    (node) =>
      node.type === 'label' && text(node).includes(en.accountPickerAuto),
  )!
  assert.equal(
    nodes(autoLabel).find((node) => node.type === 'input')?.props.disabled,
    true,
    'the picker controls are disabled while the catalog is unreadable',
  )
  nameInput(view.component).props.onChange({ target: { value: 'Trabalho' } })
  await settle(view.component)
  nodes(view.component.tree)
    .find((node) => node.type === 'form')!
    .props.onSubmit({ preventDefault() {} })
  await settle(view.component)
  const write = fixture.calls.find((call) =>
    call.endpoint.endsWith('.setProviderSettings'),
  )!
  assert.deepEqual(
    (write.payload.settings as ProviderPreferences).accounts!.work,
    { alias: 'Trabalho', entryModels: ['gone'], poolEnabled: true },
  )
})

test('Retry reading models preserves unsaved account edits', async () => {
  const fixture = rpcFixture(
    catalogWith(
      { models: [], unavailable: true },
      { accounts: { work: { entryModels: ['opus'] } } },
    ),
  )
  const view = manageDialog(fixture)
  await settle(view.component)
  nameInput(view.component).props.onChange({ target: { value: 'Trabalho' } })
  await settle(view.component)
  fixture.replaceAccounts([
    {
      key: 'work',
      label: 'work@example.com',
      models: [
        { id: 'opus', name: 'Opus' },
        { id: 'sonnet', name: 'Sonnet' },
      ],
    },
  ])
  nodes(view.component.tree)
    .find(
      (node) => node.type === 'button' && text(node) === en.accountCatalogRetry,
    )!
    .props.onClick()
  await settle(view.component)
  assert.equal(
    nameInput(view.component).props.value,
    'Trabalho',
    'the unsaved name survives the catalog reload',
  )
  assert.doesNotMatch(
    text(view.component.tree),
    new RegExp(en.accountCatalogTitle),
    'the refreshed catalog clears the unavailable state',
  )
  assert.match(
    text(view.component.tree),
    new RegExp(en.accountUnsavedTitle.replace('{account}', 'Trabalho')),
  )
})

test('the Claude prompt-cache TTL picker copy names the config it overrides, in both locales', () => {
  assert.match(en.claudeCacheTtlHint, /claudePromptCacheTtl/)
  assert.match(en.claudeCacheTtlHint, /Follow config/)
  assert.match(zh.claudeCacheTtlHint, /claudePromptCacheTtl/)
  assert.match(zh.claudeCacheTtlHint, /跟随配置/)
})
