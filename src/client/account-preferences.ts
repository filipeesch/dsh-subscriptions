import type {
  AccountPreferences,
  ProviderPreferences,
} from '../provider-settings.js'
import type { PromptCacheTtl } from '../translate/anthropic.js'

export interface AccountCatalogRow {
  key: string
  label: string
  models: { id: string; name: string }[]
  unavailable?: boolean
}

/** Missing allowlist follows discovery; explicit [] must remain empty. */
export function accountPoolSelection(
  account: AccountPreferences,
  models: readonly { id: string }[],
): Set<string> {
  return new Set(account.poolModels ?? models.map((model) => model.id))
}

/** Retain unavailable saved IDs so a temporary catalog failure cannot erase them. */
export function accountModelRows(
  account: AccountCatalogRow,
  preferences: AccountPreferences,
) {
  const known = new Set(account.models.map((model) => model.id))
  return [
    ...account.models.map((model) => ({ ...model, unavailable: false })),
    ...(preferences.poolModels ?? [])
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: id, unavailable: true })),
  ]
}

/** Missing picker selection means every model; explicit [] must remain empty. */
export function accountEntrySelection(
  account: AccountPreferences,
  models: readonly { id: string }[],
): Set<string> {
  return new Set(account.entryModels ?? models.map((model) => model.id))
}

/** Picker rows to edit: the catalog plus any saved selection it no longer lists. */
export function accountEntryRows(
  account: AccountCatalogRow,
  preferences: AccountPreferences,
) {
  const known = new Set(account.models.map((model) => model.id))
  return [
    ...account.models.map((model) => ({ ...model, unavailable: false })),
    ...(preferences.entryModels ?? [])
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: id, unavailable: true })),
  ]
}

/** One account's editable form state, before anything is saved. */
export interface AccountEditDraft {
  alias: string
  /** Absent picker selection: include every model, including later ones. */
  entryAuto: boolean
  entryModels: string[]
  poolEnabled: boolean
  poolAuto: boolean
  poolModels: string[]
}

/** The form state an account's saved preferences start from. */
export function accountDraftFromPreferences(
  preferences: AccountPreferences,
  models: readonly { id: string }[],
): AccountEditDraft {
  return {
    alias: preferences.alias ?? '',
    entryAuto: preferences.entryModels === undefined,
    entryModels: [
      ...(preferences.entryModels ?? models.map((model) => model.id)),
    ],
    poolEnabled: preferences.poolEnabled !== false,
    poolAuto: preferences.poolModels === undefined,
    poolModels: [
      ...(preferences.poolModels ?? models.map((model) => model.id)),
    ],
  }
}

/**
 * The preferences one account's saved form writes. Fields the form does not
 * own (a saved independent-entry flag) survive from `base`; nothing is written
 * for any other account.
 */
export function accountPreferencesFromDraft(
  base: AccountPreferences,
  draft: AccountEditDraft,
): AccountPreferences {
  const next: AccountPreferences = { ...base }
  const alias = draft.alias.trim()
  if (alias !== '') next.alias = alias
  else delete next.alias
  if (draft.entryAuto) delete next.entryModels
  else next.entryModels = [...new Set(draft.entryModels)]
  next.poolEnabled = draft.poolEnabled
  if (draft.poolAuto) delete next.poolModels
  else next.poolModels = [...new Set(draft.poolModels)]
  return next
}

/** Whether a form differs from the loaded baseline it started from. */
export function accountDraftChanged(
  loaded: AccountEditDraft,
  draft: AccountEditDraft,
): boolean {
  const same = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length &&
    new Set(left).size === new Set(right).size &&
    left.every((id) => right.includes(id))
  return (
    loaded.alias.trim() !== draft.alias.trim() ||
    loaded.entryAuto !== draft.entryAuto ||
    loaded.poolEnabled !== draft.poolEnabled ||
    loaded.poolAuto !== draft.poolAuto ||
    !same(loaded.entryModels, draft.entryModels) ||
    !same(loaded.poolModels, draft.poolModels)
  )
}

/** The model editor owns everything except the separately managed accounts. */
export function mergeLatestAccounts(
  draft: ProviderPreferences,
  latest: ProviderPreferences,
): ProviderPreferences {
  const { accounts: _stale, ...settings } = draft
  return {
    ...settings,
    ...(latest.accounts === undefined ? {} : { accounts: latest.accounts }),
  }
}

/**
 * The account manager owns the Claude prompt-cache TTL picker. The model
 * editor's draft carries the TTL it loaded, so the dialog always replaces it
 * with the picker's choice when touched, or the freshly re-read value
 * otherwise.
 */
export function mergePromptCacheTtl(
  settings: ProviderPreferences,
  promptCacheTtl: PromptCacheTtl | undefined,
): ProviderPreferences {
  const { promptCacheTtl: _stale, ...rest } = settings
  return promptCacheTtl === undefined ? rest : { ...rest, promptCacheTtl }
}

/** Only touched accounts replace their latest preferences; other settings survive. */
export function mergeAccountChanges(
  latest: ProviderPreferences,
  changes: Record<string, AccountPreferences>,
): ProviderPreferences {
  return { ...latest, accounts: { ...latest.accounts, ...changes } }
}
