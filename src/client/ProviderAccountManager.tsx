import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { ProviderPreferences } from '../provider-settings.js'
import type { PromptCacheTtl } from '../translate/anthropic.js'
import type { SubscriptionProvider } from './SubscriptionsSection.js'
import type { SubscriptionsKey } from './locales.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import {
  mergeAccountChanges,
  mergeLatestAccounts,
  mergePromptCacheTtl,
} from './account-preferences.js'
import { ProviderModelEditor } from './ProviderModelEditor.js'
import type { ProviderModelEditorHandle } from './ProviderModelEditor.js'
import { providerSettingsCss } from './provider-settings-styles.js'

interface Catalog {
  settings: ProviderPreferences
}

interface Props {
  provider: SubscriptionProvider
  name: string
  rpc: ConnectionHandle['rpc']
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
  /** Called after the provider-wide settings save. */
  onSaved?: () => void
}

const border = '0.5px solid var(--dsw-alias-border-l2)'
const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 }
const actions: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
  alignItems: 'center',
}

/**
 * The provider-wide half of Settings: the model editor (visibility, default
 * effort, subagent speed, context, tools) and the Claude prompt-cache TTL.
 * Per-account settings live in the AccountManageDialog. One Save submits the
 * model draft and the TTL together, on top of the freshly re-read settings so
 * an account edit saved meanwhile survives.
 */
export function ProviderAccountManager({
  provider,
  name,
  rpc,
  t,
  onSaved,
}: Props) {
  const [ttlDraft, setTtlDraft] = useState<PromptCacheTtl>()
  const [ttlSaved, setTtlSaved] = useState<PromptCacheTtl>()
  const [ttlDirty, setTtlDirty] = useState(false)
  const [ttlLoading, setTtlLoading] = useState(true)
  const [ttlError, setTtlError] = useState('')
  const [modelsDirty, setModelsDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [attempt, setAttempt] = useState(0)
  // Remounts the editor after a save or cancel so its draft reloads.
  const [editorKey, setEditorKey] = useState(0)
  const alive = useRef(true)
  const saveLock = useRef(false)
  const editor = useRef<ProviderModelEditorHandle>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    let current = true
    setTtlLoading(true)
    setTtlError('')
    void callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', { provider })
      .then((data) => {
        if (!current) return
        setTtlSaved(data.settings.promptCacheTtl)
        setTtlDraft(data.settings.promptCacheTtl)
        setTtlDirty(false)
      })
      .catch((error) => {
        if (current)
          setTtlError(
            t('accountsLoadFailed', {
              message: error instanceof Error ? error.message : String(error),
            }),
          )
      })
      .finally(() => {
        if (current) setTtlLoading(false)
      })
    return () => {
      current = false
    }
    // `t` only formats the load error; a new translator must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch on provider, rpc, and attempt only
  }, [provider, rpc, attempt])
  async function save() {
    if (saveLock.current) return
    const models =
      editor.current === null ? { efforts: [] } : editor.current.collect()
    if (models === undefined) return
    saveLock.current = true
    setSaving(true)
    setSaveError('')
    let savedEfforts = 0
    try {
      for (const { model, effort } of models.efforts) {
        await callSubscriptionsAuth(rpc, 'setModelDefault', {
          provider,
          model,
          ...(effort ? { effort } : {}),
        })
        savedEfforts++
        if (!alive.current) return
      }
      const latest = await callSubscriptionsAuth<Catalog>(
        rpc,
        'providerSettings',
        { provider },
      )
      if (!alive.current) return
      const base =
        models.settings === undefined
          ? latest.settings
          : mergeLatestAccounts(models.settings, latest.settings)
      const withTtl = mergePromptCacheTtl(
        base,
        ttlDirty ? ttlDraft : latest.settings.promptCacheTtl,
      )
      await callSubscriptionsAuth(rpc, 'setProviderSettings', {
        provider,
        settings: mergeAccountChanges(withTtl, {}),
      })
      if (!alive.current) return
      setTtlSaved(ttlDirty ? ttlDraft : latest.settings.promptCacheTtl)
      setTtlDraft(ttlDirty ? ttlDraft : latest.settings.promptCacheTtl)
      setTtlDirty(false)
      setModelsDirty(false)
      setEditorKey((value) => value + 1)
      onSaved?.()
    } catch (error) {
      if (alive.current) {
        const message = error instanceof Error ? error.message : String(error)
        setSaveError(
          (savedEfforts ? t('modelsPartialSave') + ' ' : '') +
            t('accountsSaveFailed', { message }),
        )
      }
    } finally {
      saveLock.current = false
      if (alive.current) setSaving(false)
    }
  }
  function cancel() {
    setTtlDraft(ttlSaved)
    setTtlDirty(false)
    setEditorKey((value) => value + 1)
    setModelsDirty(false)
    setSaveError('')
  }
  return (
    <div style={{ ...stack, minWidth: 0 }}>
      <style>{providerSettingsCss}</style>
      <p className="dsh-subscription-hint">
        {t('providerSettingsHint', { provider: name })}
      </p>
      {ttlError !== '' && <p role="alert">{ttlError}</p>}
      <ProviderModelEditor
        key={editorKey}
        ref={editor}
        provider={provider}
        rpc={rpc}
        t={t}
        disabled={saving}
        onDirtyChange={setModelsDirty}
      />
      {provider === 'claude' && !ttlLoading && ttlError === '' && (
        <div
          style={{
            ...stack,
            gap: 6,
            borderTop: border,
            paddingTop: 12,
          }}
        >
          <label style={{ ...stack, gap: 6 }}>
            <span className="dsh-subscription-label">
              {t('claudeCacheTtl')}
            </span>
            <select
              aria-label={t('claudeCacheTtl')}
              style={{ width: 220 }}
              value={ttlDraft ?? ''}
              disabled={saving}
              onChange={(event) => {
                const value = event.target.value
                setTtlDraft(
                  value === '' ? undefined : (value as PromptCacheTtl),
                )
                setTtlDirty(true)
              }}
            >
              <option value="">{t('claudeCacheTtlFollowConfig')}</option>
              <option value="5m">{t('claudeCacheTtl5m')}</option>
              <option value="1h">{t('claudeCacheTtl1h')}</option>
            </select>
          </label>
          <p className="dsh-subscription-hint">{t('claudeCacheTtlHint')}</p>
        </div>
      )}
      {ttlError !== '' && (
        <div>
          <button
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t('modelDefaultsRetry')}
          </button>
        </div>
      )}
      {saveError !== '' && <p role="alert">{saveError}</p>}
      <footer style={{ ...actions, justifyContent: 'flex-end' }}>
        <button
          type="button"
          disabled={saving || (!modelsDirty && !ttlDirty)}
          onClick={cancel}
        >
          {t('cancel')}
        </button>
        <button
          type="button"
          className="dsh-subscription-primary"
          disabled={saving || ttlLoading || (!modelsDirty && !ttlDirty)}
          onClick={() => {
            void save()
          }}
        >
          {saving ? t('modelDefaultsSaving') : t('modelsSave')}
        </button>
      </footer>
    </div>
  )
}
