import React from 'react'
import { createRoot } from 'react-dom/client'
import { SubscriptionsSection } from '../src/client/SubscriptionsSection.js'
import { en, zh } from '../src/client/locales.js'

const state = window as any
state.locale ??= (window as any).__fixtureLocale ?? 'en'
const EXPIRES = Date.UTC(2100, 0, 1)
state.settings = {
  promptCacheTtl: '5m',
  accounts: {
    work: {
      alias: 'Work',
      entryModels: ['claude-opus-4-8', 'claude-sonnet-4-8', 'claude-haiku-4-8'],
    },
    personal: { entryModels: ['claude-sonnet-4-8'] },
  },
}
state.saved = []
state.calls = []
state.failSave = false
state.models = [
  {
    id: 'claude-opus-4-8',
    name: 'Claude Opus 4.8',
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    contextWindow: 200000,
    defaultContextWindow: 200000,
    maxContextWindow: 1000000,
  },
  { id: 'claude-sonnet-4-8', name: 'Claude Sonnet 4.8' },
  { id: 'claude-haiku-4-8', name: 'Claude Haiku 4.8' },
]
const accountCatalogs = () => [
  {
    key: 'work',
    label: 'work.person@example.com',
    ...(state.catalogUnavailable === true
      ? { models: [], unavailable: true }
      : {
          models: state.models.map((model: any) => ({
            id: model.id,
            name: model.name,
          })),
        }),
  },
  {
    key: 'personal',
    label: 'filipe.a-very-long-personal-address@example.org',
    models: [{ id: 'claude-sonnet-4-8', name: 'Claude Sonnet 4.8' }],
  },
]
const providers = () => ({
  codex: { busy: false, accounts: [] },
  claude: {
    busy: false,
    visibleModels: state.models.map((model: any) => model.id),
    accounts: [
      {
        key: 'work',
        account: 'work.person@example.com',
        alias: 'Work',
        plan: 'Max 5x',
        isDefault: true,
        expiresAt: EXPIRES,
        groupListed: true,
        entryCount: 3,
      },
      {
        key: 'personal',
        account: 'filipe.a-very-long-personal-address@example.org',
        plan: 'Pro',
        isDefault: false,
        expiresAt: EXPIRES,
        groupListed: true,
        entryCount: 1,
      },
    ],
  },
  grok: { busy: false, accounts: [] },
  copilot: { busy: false, accounts: [] },
  antigravity: { busy: false, accounts: [] },
})
const rpc = {
  call: async (_channel: string, endpoint: string, payload: any) => {
    state.calls.push({ endpoint, payload })
    if (endpoint.endsWith('.status'))
      return { ok: true, value: { providers: providers() } }
    if (endpoint.endsWith('.externalStatus'))
      return { ok: true, value: { 'kimi-code': { configured: true } } }
    if (endpoint.endsWith('.ollamaSettings'))
      return {
        ok: true,
        value: {
          provider: 'ollama-cloud',
          settings: {},
          effective: {
            baseURL: 'http://127.0.0.1:11434',
            apiKeyRef: 'OLLAMA_API_KEY',
            web: false,
          },
          models: [],
          configOverridesModels: false,
          keyUsable: true,
        },
      }
    if (endpoint.endsWith('.providerSettings'))
      return {
        ok: true,
        value: {
          provider: 'claude',
          settings: structuredClone(state.settings),
          models: state.models,
          accounts: accountCatalogs(),
          tools: [],
        },
      }
    if (endpoint.endsWith('.setProviderSettings')) {
      if (state.failSave)
        return { ok: false, error: { message: 'Simulated save failure' } }
      state.settings = payload.settings
      state.saved.push(structuredClone(payload.settings))
      return { ok: true, value: { ok: true } }
    }
    if (endpoint.endsWith('.setModelDefault'))
      return { ok: true, value: { ok: true } }
    if (endpoint.endsWith('.usage')) {
      const account = payload.account
      if (account === 'personal')
        return { ok: true, value: { supported: false } }
      return {
        ok: true,
        value: {
          supported: true,
          plan: 'Max 5x',
          observedAt: Date.now(),
          windows: [
            {
              kind: 'session',
              usedPercent: 31,
              resetsAt: Date.now() + 3 * 3_600_000,
            },
            {
              kind: 'weekly',
              usedPercent: 62,
              resetsAt: Date.now() + 4 * 24 * 3_600_000,
            },
          ],
        },
      }
    }
    if (endpoint.endsWith('.login'))
      return {
        ok: true,
        value: { authorizeUrl: 'https://example.invalid/oauth' },
      }
    return { ok: true, value: {} }
  },
} as any

function App() {
  const dictionary = state.locale === 'zh' ? zh : en
  const t = (key: any, params?: Record<string, unknown>) =>
    Object.entries(params ?? {}).reduce(
      (value, [name, substitution]) =>
        value.replaceAll(`{${name}}`, String(substitution)),
      dictionary[key as keyof typeof dictionary],
    )
  return <SubscriptionsSection rpc={rpc} t={t as any} />
}
createRoot(document.getElementById('root')!).render(<App />)
