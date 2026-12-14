import { useEffect, useId, useRef } from 'react'
import type { CSSProperties } from 'react'
import type {
  SubscriptionProvider,
  SubscriptionsSectionInjected,
} from './SubscriptionsSection.js'
import { providerSettingsCss } from './provider-settings-styles.js'

interface Props {
  provider: SubscriptionProvider
  providerName: string
  t: SubscriptionsSectionInjected['t']
  onCancel: () => void
  onContinue: (method?: 'oauth' | 'keychain') => void
}

const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 }
const actions: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
  alignItems: 'center',
  justifyContent: 'flex-end',
}

/**
 * The add-account hint before authorizing: browser authorization signs in
 * whichever account the browser holds, so the reader switches accounts there
 * first. Continue in browser starts that authorization; Claude also keeps its
 * Claude Code import path. Either action closes the hint, and the provider
 * entry then states the waiting attempt.
 */
export function AddAccountDialog({
  provider,
  providerName,
  t,
  onCancel,
  onContinue,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  useEffect(() => {
    const element = dialog.current
    element?.showModal?.()
    return () => {
      element?.close?.()
    }
  }, [])
  return (
    <dialog
      className="dsh-subscription-manager dsh-account-dialog"
      ref={dialog}
      aria-labelledby={title}
      onCancel={onCancel}
      onClose={onCancel}
      style={{
        width: 460,
        maxWidth: 'calc(100vw - 32px)',
        maxHeight: 'calc(100dvh - 32px)',
        overflow: 'auto',
      }}
    >
      <style>{providerSettingsCss}</style>
      <div style={{ ...stack, padding: 20 }}>
        <h2 id={title} style={{ margin: 0 }}>
          {t('addAccountDialogTitle', { provider: providerName })}
        </h2>
        <p className="dsh-subscription-hint">
          {t('addAccountDialogHint', { provider: providerName })}
        </p>
        <div style={actions}>
          <button type="button" onClick={onCancel}>
            {t('cancel')}
          </button>
          {provider === 'claude' && (
            <button type="button" onClick={() => onContinue('keychain')}>
              {t('addAccountKeychain')}
            </button>
          )}
          <button
            type="button"
            className="dsh-subscription-primary"
            onClick={() => onContinue('oauth')}
          >
            {t('addAccountContinue')}
          </button>
        </div>
      </div>
    </dialog>
  )
}
