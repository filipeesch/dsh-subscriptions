import { useEffect, useRef, useState } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { ProviderPreferences } from '../provider-settings.js'
import type { AccountCatalogRow } from './account-preferences.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import {
  OAuthAccountDetail,
  type OAuthAccountDetailProps,
} from './OAuthProviderDetail.js'

interface Catalog {
  settings: ProviderPreferences
  accounts: AccountCatalogRow[]
}

const border = '0.5px solid var(--dsw-alias-border-l2)'

/**
 * One expanded OAuth account row. Expanding loads the provider's account
 * catalog once so an unreadable model list is stated where the reader is,
 * with a Retry that forces a fresh read; the usage reading itself is the
 * page's and stays separate.
 */
export function AccountRowDetail(
  props: OAuthAccountDetailProps & { rpc: ConnectionHandle['rpc'] },
) {
  const { rpc, provider, account, t } = props
  const [unavailable, setUnavailable] = useState(false)
  const [attempt, setAttempt] = useState({ id: 0, force: false })
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    let current = true
    void callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', {
      provider,
      ...(attempt.force ? { force: true } : {}),
    })
      .then((data) => {
        if (!current) return
        const row = data.accounts.find((entry) => entry.key === account.key)
        setUnavailable(row?.unavailable === true)
      })
      .catch(() => {
        if (current) setUnavailable(true)
      })
    return () => {
      current = false
    }
  }, [provider, account.key, rpc, attempt])
  return (
    <>
      {unavailable && (
        <div
          role="status"
          style={{
            display: 'grid',
            gap: 6,
            border,
            borderRadius: 8,
            padding: 10,
            marginBottom: 8,
          }}
        >
          <strong>{t('accountCatalogTitle')}</strong>
          <span className="dsh-subscription-hint">
            {t('accountCatalogHint')}
          </span>
          <div>
            <button
              type="button"
              style={{ minHeight: 44 }}
              onClick={() =>
                setAttempt((value) => ({ id: value.id + 1, force: true }))
              }
            >
              {t('accountCatalogRetry')}
            </button>
          </div>
        </div>
      )}
      <OAuthAccountDetail {...props} />
    </>
  )
}
