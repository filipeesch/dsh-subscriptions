import { useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  AccountPreferences,
  ProviderPreferences,
} from '../provider-settings.js'
import type {
  AccountStatus,
  SubscriptionProvider,
  SubscriptionsSectionInjected,
} from './SubscriptionsSection.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import {
  accountDraftChanged,
  accountDraftFromPreferences,
  accountModelRows,
  accountPreferencesFromDraft,
  mergeAccountChanges,
} from './account-preferences.js'
import type {
  AccountCatalogRow,
  AccountEditDraft,
} from './account-preferences.js'
import { providerSettingsCss } from './provider-settings-styles.js'

interface Catalog {
  settings: ProviderPreferences
  accounts: AccountCatalogRow[]
}

interface Props {
  provider: SubscriptionProvider
  providerName: string
  account: AccountStatus
  rpc: ConnectionHandle['rpc']
  t: SubscriptionsSectionInjected['t']
  onClose: () => void
  /** Called after a successful save; the page refreshes its account rows. */
  onSaved: () => void
}

const border = '0.5px solid var(--dsw-alias-border-l2)'
const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 }
const actions: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
  alignItems: 'center',
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Per-account management: the account's name, the models its picker group
 * lists, and its pool membership and allowlist. The form reads the provider's
 * latest settings on save and writes only this account, so a concurrent change
 * to another account survives. Cancel and closing write nothing.
 */
export function AccountManageDialog({
  provider,
  providerName,
  account,
  rpc,
  t,
  onClose,
  onSaved,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [catalog, setCatalog] = useState<Catalog>()
  const [catalogUnavailable, setCatalogUnavailable] = useState(false)
  const [loaded, setLoaded] = useState<AccountEditDraft>()
  const [draft, setDraft] = useState<AccountEditDraft>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)
  const [attempt, setAttempt] = useState({ id: 0, force: false })
  const alive = useRef(true)
  const saveLock = useRef(false)
  const dirtyRef = useRef(false)
  useEffect(() => {
    alive.current = true
    const element = dialog.current
    element?.showModal?.()
    return () => {
      alive.current = false
      element?.close?.()
    }
  }, [])
  useEffect(() => {
    let current = true
    setLoading(true)
    setLoadError('')
    void callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', {
      provider,
      ...(attempt.force ? { force: true } : {}),
    })
      .then((data) => {
        if (!current) return
        setCatalog(data)
        const row = data.accounts.find((entry) => entry.key === account.key)
        const models = row?.models ?? []
        setCatalogUnavailable(row?.unavailable === true)
        const next = accountDraftFromPreferences(
          data.settings.accounts?.[account.key] ?? {},
          models,
        )
        setLoaded(next)
        // A retry refreshes the catalog and the saved baseline; unsaved edits
        // stay in the form instead of being discarded by the re-read.
        setDraft((current) =>
          current !== undefined && dirtyRef.current ? current : next,
        )
      })
      .catch((error) => {
        if (current) setLoadError(messageOf(error))
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
    // The effect formats its failure through the render's translate, so only
    // the provider, account, rpc, and retry attempt refetch.
  }, [provider, account.key, rpc, attempt])
  const row = catalog?.accounts.find((entry) => entry.key === account.key)
  const label = row?.label ?? account.account ?? account.key
  const dirty =
    loaded !== undefined &&
    draft !== undefined &&
    accountDraftChanged(loaded, draft)
  dirtyRef.current = dirty
  const displayName = draft?.alias.trim() || label
  function edit(next: Partial<AccountEditDraft>) {
    setDraft((current) =>
      current === undefined ? current : { ...current, ...next },
    )
  }
  async function save() {
    if (draft === undefined || saveLock.current) return
    saveLock.current = true
    setSaving(true)
    setSaveError('')
    try {
      // Re-read before writing so another client's edits to other accounts
      // survive, and this account's untouched fields stay as saved.
      const latest = await callSubscriptionsAuth<Catalog>(
        rpc,
        'providerSettings',
        { provider },
      )
      if (!alive.current) return
      const base: AccountPreferences =
        latest.settings.accounts?.[account.key] ?? {}
      const next = accountPreferencesFromDraft(base, draft)
      await callSubscriptionsAuth(rpc, 'setProviderSettings', {
        provider,
        settings: mergeAccountChanges(latest.settings, {
          [account.key]: next,
        }),
      })
      if (!alive.current) return
      onSaved()
    } catch (error) {
      if (alive.current) setSaveError(messageOf(error))
    } finally {
      saveLock.current = false
      if (alive.current) setSaving(false)
    }
  }
  const pickerModels = row?.models ?? []
  const pickerKnown = new Set(pickerModels.map((model) => model.id))
  const pickerRows = draft
    ? [
        ...pickerModels.map((model) => ({ ...model, unavailable: false })),
        ...(draft.entryAuto ? [] : draft.entryModels)
          .filter((id) => !pickerKnown.has(id))
          .map((id) => ({ id, name: id, unavailable: true })),
      ]
    : []
  const pickerSelected = draft
    ? new Set(
        draft.entryAuto
          ? pickerModels.map((model) => model.id)
          : draft.entryModels,
      )
    : new Set<string>()
  const poolRows = draft
    ? accountModelRows(
        row ?? { key: account.key, label, models: [] },
        draft.poolAuto ? {} : { poolModels: draft.poolModels },
      )
    : []
  const poolSelected = draft
    ? new Set(
        draft.poolAuto ? poolRows.map((model) => model.id) : draft.poolModels,
      )
    : new Set<string>()
  function togglePicker(id: string, checked: boolean) {
    if (draft === undefined) return
    const next = new Set(
      draft.entryAuto
        ? pickerModels.map((model) => model.id)
        : draft.entryModels,
    )
    if (checked) next.add(id)
    else next.delete(id)
    edit({ entryAuto: false, entryModels: [...next] })
  }
  function togglePool(id: string, checked: boolean) {
    if (draft === undefined) return
    const next = new Set(
      draft.poolAuto ? poolRows.map((model) => model.id) : draft.poolModels,
    )
    if (checked) next.add(id)
    else next.delete(id)
    edit({ poolAuto: false, poolModels: [...next] })
  }
  return (
    <dialog
      className="dsh-subscription-manager dsh-account-dialog"
      ref={dialog}
      aria-labelledby={title}
      onCancel={(event) => {
        if (saveLock.current) event.preventDefault()
      }}
      onClose={onClose}
      style={{
        width: 620,
        maxWidth: 'calc(100vw - 32px)',
        maxHeight: 'calc(100dvh - 32px)',
        overflow: 'auto',
      }}
    >
      <style>{providerSettingsCss}</style>
      <div style={{ ...stack, padding: 20 }}>
        <header style={{ ...actions, justifyContent: 'space-between' }}>
          <h2 id={title} style={{ margin: 0, overflowWrap: 'anywhere' }}>
            {t('accountManageTitle', {
              provider: providerName,
              account: displayName,
            })}
          </h2>
          <button type="button" disabled={saving} onClick={onClose}>
            {t('imageClose')}
          </button>
        </header>
        {loadError !== '' && (
          <div style={stack} role="alert">
            <span>
              {t('accountReadFailedTitle', { provider: providerName })}
            </span>
            <span className="dsh-subscription-hint">
              {t('accountReadFailedHint')}
            </span>
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() =>
                setAttempt((value) => ({ id: value.id + 1, force: true }))
              }
            >
              {t('modelDefaultsRetry')}
            </button>
          </div>
        )}
        {loading && (
          <p role="status" className="dsh-subscription-hint">
            {t('accountsLoading')}
          </p>
        )}
        {!loading && draft !== undefined && (
          <form
            style={stack}
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <label style={{ ...stack, gap: 6 }}>
              <span className="dsh-subscription-label">
                {t('accountNameLabel')}
              </span>
              <input
                value={draft.alias}
                placeholder={label}
                disabled={saving}
                onChange={(event) => edit({ alias: event.target.value })}
              />
            </label>
            <p className="dsh-subscription-hint">
              {draft.alias.trim() === ''
                ? t('accountNameHintUnnamed')
                : t('accountNameHint', {
                    email: label,
                    provider: providerName,
                    groupName: draft.alias.trim(),
                  })}
            </p>
            <hr style={{ border: 0, borderTop: border, margin: 0 }} />
            <div style={stack}>
              <span className="dsh-subscription-label">
                {t('accountPickerLabel')}
              </span>
              <p className="dsh-subscription-hint">{t('accountPickerHint')}</p>
              {catalogUnavailable && (
                <div
                  style={{
                    ...stack,
                    gap: 6,
                    border,
                    borderRadius: 8,
                    padding: 10,
                  }}
                  role="status"
                >
                  <strong>{t('accountCatalogTitle')}</strong>
                  <span className="dsh-subscription-hint">
                    {t('accountCatalogHint')}
                  </span>
                  <div>
                    <button
                      type="button"
                      disabled={saving || loading}
                      onClick={() =>
                        setAttempt((value) => ({
                          id: value.id + 1,
                          force: true,
                        }))
                      }
                    >
                      {t('accountCatalogRetry')}
                    </button>
                  </div>
                </div>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={draft.entryAuto}
                  disabled={saving || catalogUnavailable}
                  onChange={(event) =>
                    edit({ entryAuto: event.target.checked })
                  }
                />{' '}
                {t('accountPickerAuto')}
              </label>
              <div style={actions}>
                <button
                  type="button"
                  disabled={
                    saving || catalogUnavailable || pickerModels.length === 0
                  }
                  onClick={() =>
                    edit({
                      entryAuto: false,
                      entryModels: pickerModels.map((model) => model.id),
                    })
                  }
                >
                  {t('modelsSelectAll')}
                </button>
                <button
                  type="button"
                  disabled={saving || catalogUnavailable}
                  onClick={() => edit({ entryAuto: false, entryModels: [] })}
                >
                  {t('modelsSelectNone')}
                </button>
              </div>
              <div
                style={{
                  ...stack,
                  gap: 8,
                  maxHeight: 240,
                  overflowY: 'auto',
                }}
              >
                {pickerRows.map((model) => (
                  <label key={model.id} style={{ overflowWrap: 'anywhere' }}>
                    <input
                      type="checkbox"
                      checked={pickerSelected.has(model.id)}
                      disabled={saving || catalogUnavailable}
                      onChange={(event) =>
                        togglePicker(model.id, event.target.checked)
                      }
                    />{' '}
                    {model.name}
                    {model.unavailable && ` (${t('modelsUnavailable')})`}
                  </label>
                ))}
                {pickerRows.length === 0 && (
                  <p className="dsh-subscription-hint">
                    {t('accountsNoModels')}
                  </p>
                )}
              </div>
            </div>
            <details>
              <summary
                style={{
                  minHeight: 44,
                  display: 'flex',
                  alignItems: 'center',
                  cursor: 'pointer',
                  fontWeight: 500,
                  overflowWrap: 'anywhere',
                }}
              >
                {t('accountPoolSummary')}
              </summary>
              <div style={{ ...stack, padding: '8px 4px' }}>
                <strong className="dsh-subscription-label">
                  {t('accountPoolSeparate')}
                </strong>
                <p className="dsh-subscription-hint">{t('accountPoolNote')}</p>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.poolEnabled}
                    disabled={saving}
                    onChange={(event) =>
                      edit({ poolEnabled: event.target.checked })
                    }
                  />{' '}
                  {t('accountsPoolEnabled')}
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.poolAuto}
                    disabled={saving}
                    onChange={(event) =>
                      edit({ poolAuto: event.target.checked })
                    }
                  />{' '}
                  {t('accountsModelsAutomatic')}
                </label>
                {!draft.poolAuto && (
                  <>
                    <div style={actions}>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          edit({
                            poolAuto: false,
                            poolModels: poolRows.map((model) => model.id),
                          })
                        }
                      >
                        {t('modelsSelectAll')}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          edit({ poolAuto: false, poolModels: [] })
                        }
                      >
                        {t('modelsSelectNone')}
                      </button>
                    </div>
                    <div
                      style={{
                        ...stack,
                        gap: 8,
                        maxHeight: 200,
                        overflowY: 'auto',
                      }}
                    >
                      {poolRows.map((model) => (
                        <label
                          key={model.id}
                          style={{ overflowWrap: 'anywhere' }}
                        >
                          <input
                            type="checkbox"
                            checked={poolSelected.has(model.id)}
                            disabled={saving}
                            onChange={(event) =>
                              togglePool(model.id, event.target.checked)
                            }
                          />{' '}
                          {model.name}
                          {model.unavailable && ` (${t('modelsUnavailable')})`}
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </details>
            {dirty && !saving && saveError === '' && (
              <div
                style={{
                  ...stack,
                  gap: 4,
                  border,
                  borderRadius: 8,
                  padding: 10,
                }}
                role="status"
              >
                <strong>
                  {t('accountUnsavedTitle', { account: displayName })}
                </strong>
                <span className="dsh-subscription-hint">
                  {t('accountUnsavedHint')}
                </span>
              </div>
            )}
            {saveError !== '' && (
              <div
                style={{
                  ...stack,
                  gap: 4,
                  border,
                  borderRadius: 8,
                  padding: 10,
                }}
                role="alert"
              >
                <strong>
                  {t('accountSaveErrorTitle', { account: displayName })}
                </strong>
                <span className="dsh-subscription-hint">
                  {t('accountSaveErrorHint')}
                </span>
              </div>
            )}
            <footer
              style={{
                ...actions,
                justifyContent: 'flex-end',
                borderTop: border,
                paddingTop: 12,
              }}
            >
              {saving && (
                <span className="dsh-subscription-hint" role="status">
                  {t('accountSaving', { account: displayName })}
                </span>
              )}
              <button type="button" disabled={saving} onClick={onClose}>
                {t('cancel')}
              </button>
              <button
                type="submit"
                className="dsh-subscription-primary"
                disabled={!dirty || saving}
              >
                {saving
                  ? t('accountSaving', { account: displayName })
                  : saveError !== ''
                    ? t('accountTryAgain')
                    : t('accountSave')}
              </button>
            </footer>
          </form>
        )}
      </div>
    </dialog>
  )
}
