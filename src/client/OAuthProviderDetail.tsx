/**
 * One OAuth-session account's expanded controls, rendered inside its roster
 * row: the account's identity and Manage action, its usage windows with
 * Refresh and reset credits, and its sign-out. The account's own name, picker
 * models, and pool membership live in the Manage dialog, not here. Every
 * action is the page's — this module runs none of them and holds no state.
 */

import type {
  AccountStatus,
  ProviderStatus,
  ProviderUsage,
  SubscriptionsSectionInjected,
  SubscriptionProvider,
} from './SubscriptionsSection.js'
import { sectionStyles as styles } from './subscription-section-styles.js'
import type { SubscriptionsKey } from './locales.js'
import { visibleUsageWindows } from './usage-window-filter.js'
import { resetActionBlock } from './reset-action.js'
import { UsageWindowRow } from './UsageWindowRow.js'
import {
  ResetCreditsDisclosure,
  ResetCreditsErrorLine,
  showsResetCredits,
} from './reset-credits-view.js'

type Translate = SubscriptionsSectionInjected['t']

/** Where a presented CLI version came from. */
export type ClientVersionSource = 'npm' | 'local' | 'fallback' | 'config'

const CLIENT_VERSION_SOURCES: Record<ClientVersionSource, SubscriptionsKey> = {
  npm: 'clientVersionNpm',
  local: 'clientVersionLocal',
  fallback: 'clientVersionFallback',
  config: 'clientVersionConfig',
}

/**
 * The CLI version a route presents, beside the provider name; nothing for routes
 * without one. The source word (npm / local / built-in / configured) is the fix
 * for upstream issue #108: a failed npm lookup must read as a fallback, never as
 * a plan limit.
 */
export function clientVersionText(
  t: Translate,
  clientVersion: ProviderStatus['clientVersion'],
): string {
  if (clientVersion === undefined) return ''
  return t('clientVersion', {
    version: clientVersion.version,
    source: t(CLIENT_VERSION_SOURCES[clientVersion.source]),
  })
}

/**
 * The line a card states when its reading carries a budget but no plan window:
 * the account is metered differently, not broken. Exported so a static render
 * can assert the sentence the card mounts.
 * @param props.t - section translate.
 * @returns the note the card shows under the window rows.
 */
export function PlanWindowsAbsentNote({ t }: { t: Translate }) {
  return <p style={styles.statusLine}>{t('usagePlanWindowsAbsent')}</p>
}

export interface OAuthAccountDetailProps {
  t: Translate
  provider: SubscriptionProvider
  status: ProviderStatus | undefined
  account: AccountStatus
  usage: ProviderUsage | undefined
  observedAt: number | undefined
  usageError: string | undefined
  usageLoading: boolean
  resetBusy: boolean
  resetAccount: string | undefined
  resetMessage: string
  onLogout: (account: string, display: string) => void
  onRefreshUsage: (account: string) => void
  onManage: () => void
  onPrepareReset: (account: string) => void
}

/**
 * One account's expanded row body.
 * @param props - the account's reported state and the page's actions.
 * @returns the identity, usage, and actions the account row expands to.
 */
export function OAuthAccountDetail(props: OAuthAccountDetailProps) {
  const { t, account } = props
  const usage = props.usage
  const shownWindows = visibleUsageWindows(
    props.provider,
    usage?.windows,
    props.status?.visibleModels,
  )
  const display = account.account ?? account.key
  const sortedCredits = [...(usage?.resetCredits ?? [])].sort(
    (a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity),
  )
  const nextReset = sortedCredits.find(
    (c) => c.expiresAt === undefined || c.expiresAt > Date.now(),
  )
  const resetBlock = usage ? resetActionBlock(usage) : 'resetUseRefresh'
  const resetDisabled = props.resetBusy || resetBlock !== undefined
  const onlyAccount = (props.status?.accounts.length ?? 1) <= 1
  const plan = usage?.plan ?? account.plan
  return (
    <div style={styles.detail}>
      <div style={styles.accountHeader}>
        <span style={styles.statusLine}>
          {display}
          {account.expiresAt !== undefined &&
            ' · ' +
              t('accountExpires', {
                date: new Date(account.expiresAt).toLocaleString(),
              })}
        </span>
        <button
          type="button"
          style={styles.accountManageButton}
          aria-haspopup="dialog"
          onClick={() => props.onManage()}
        >
          {t('accountsManage')}
        </button>
      </div>
      <div style={styles.usage}>
        <div style={styles.usageHeader}>
          <span style={styles.usageTitle}>{t('usageTitle')}</span>
          {plan !== undefined && (
            <span style={styles.usagePlan}>{t('usagePlan', { plan })}</span>
          )}
          <button
            type="button"
            style={styles.usageRefresh}
            disabled={props.usageLoading}
            onClick={() => props.onRefreshUsage(account.key)}
          >
            {t('usageRefresh')}
          </button>
        </div>
        {usage === undefined &&
          props.usageError === undefined &&
          props.usageLoading && (
            <p style={styles.statusLine}>{t('usageLoading')}</p>
          )}
        {props.usageError === undefined &&
          !props.usageLoading &&
          (usage === undefined || usage.supported === false) && (
            <p style={styles.statusLine}>{t('usageUnavailable')}</p>
          )}
        {props.usageError !== undefined && (
          <p style={styles.errorLine}>
            {t('usageError', { message: props.usageError })}
          </p>
        )}
        {usage?.windows !== undefined && usage.windows.length === 0 && (
          <p style={styles.statusLine}>{t('usageEmpty')}</p>
        )}
        {usage?.windows !== undefined &&
          usage.windows.length > 0 &&
          shownWindows.length === 0 && (
            <p style={styles.statusLine}>{t('usageNoVisibleModels')}</p>
          )}
        {shownWindows.map((window, index) => (
          <UsageWindowRow
            key={index}
            window={window}
            t={t}
            observedAt={props.observedAt}
            stale={props.usageError !== undefined || usage?.stale === true}
          />
        ))}
        {usage?.planWindowsAbsent === true &&
          shownWindows.some((window) => window.usedAmount !== undefined) && (
            <PlanWindowsAbsentNote t={t} />
          )}
        {(props.provider === 'codex' || props.provider === 'claude') &&
          usage?.resetCreditsError !== undefined && (
            <ResetCreditsErrorLine
              provider={props.provider}
              message={usage.resetCreditsError}
              t={t}
            />
          )}
        {(props.provider === 'codex' || props.provider === 'claude') &&
          showsResetCredits(props.provider, usage?.resetCredits) && (
            <ResetCreditsDisclosure
              mode={props.provider === 'claude' ? 'grants' : 'credits'}
              credits={sortedCredits}
              t={t}
              {...(nextReset !== undefined ? { nextCredit: nextReset } : {})}
              {...(props.provider === 'codex'
                ? {
                    useAction: {
                      accountKey: account.key,
                      busy:
                        props.resetBusy && props.resetAccount === account.key,
                      disabled: resetDisabled,
                      title: t(
                        props.resetBusy
                          ? 'resetUseChecking'
                          : (resetBlock ?? 'resetUseReady'),
                      ),
                      label: t('resetUseButton'),
                      onUse: () => {
                        if (!resetDisabled) props.onPrepareReset(account.key)
                      },
                    },
                  }
                : {})}
              {...(props.resetAccount === account.key &&
              props.resetMessage !== ''
                ? { statusMessage: props.resetMessage }
                : {})}
            />
          )}
      </div>
      <div style={styles.accountFooter}>
        <button
          type="button"
          style={styles.accountSignOut}
          onClick={() => props.onLogout(account.key, display)}
        >
          {t(onlyAccount ? 'accountSignOutOne' : 'accountSignOut', {
            account: display,
          })}
        </button>
      </div>
    </div>
  )
}
