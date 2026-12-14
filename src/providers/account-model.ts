/**
 * The account-scoped model id the picker uses for one account's independent
 * entry: `~account:<account>:<model>`, both segments URI-encoded.
 *
 * Pure string handling in its own module so the browser half can read the
 * account out of a selection without importing the node-side adapter stack.
 */

/** Prefix that marks an account-scoped model id. */
export const ACCOUNT_MODEL_PREFIX = '~account:'

/** Separates a provider route from the account its group serves. */
export const ACCOUNT_ROUTE_SEPARATOR = '~'

/**
 * The route identity of one non-default account's picker group:
 * `<provider>~<encodeURIComponent(accountKey)>`. Built from the stable store
 * key, never from the alias, so renaming an account never moves its group.
 */
export function accountRouteId(provider: string, account: string): string {
  return `${provider}${ACCOUNT_ROUTE_SEPARATOR}${encodeURIComponent(account)}`
}

/**
 * Read the provider and account out of an account route id. Returns undefined
 * for a bare provider route and for a malformed one, so callers can fall back
 * to the provider's default account instead of inventing one.
 */
export function readAccountRouteId(
  route: string,
): { provider: string; account: string } | undefined {
  const at = route.indexOf(ACCOUNT_ROUTE_SEPARATOR)
  if (at <= 0) return undefined
  const provider = route.slice(0, at)
  try {
    const account = decodeURIComponent(route.slice(at + 1))
    if (!account || accountRouteId(provider, account) !== route)
      return undefined
    return { provider, account }
  } catch {
    return undefined
  }
}

/** Build the account-scoped id of one account's model. */
export function accountModelId(account: string, model: string): string {
  return `${ACCOUNT_MODEL_PREFIX}${encodeURIComponent(account)}:${encodeURIComponent(model)}`
}

/**
 * Read an account-scoped id. Returns undefined for an ordinary model id, and
 * also for a malformed one, so a caller that only wants the account can fall
 * back to the default.
 */
export function readAccountModelId(
  id: string,
): { account: string; model: string } | undefined {
  if (!id.startsWith(ACCOUNT_MODEL_PREFIX)) return undefined
  const parts = id.slice(ACCOUNT_MODEL_PREFIX.length).split(':')
  try {
    if (parts.length !== 2) throw new Error()
    const account = decodeURIComponent(parts[0])
    const model = decodeURIComponent(parts[1])
    if (!account || !model || accountModelId(account, model) !== id) {
      throw new Error()
    }
    return { account, model }
  } catch {
    return undefined
  }
}
