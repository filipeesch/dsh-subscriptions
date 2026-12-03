import {
  CLAUDE_CLI_FALLBACK_VERSION,
  claudeCliVersionFloor,
  detectClaudeVersion,
} from './claude.js'
import type { FetchFn } from './common.js'
import { NpmCliVersionCache } from './npm-cli-version.js'

/**
 * Public metadata only: never send subscription credentials to this endpoint.
 * `latest`, not `stable`: the endpoint gates new models on versions that
 * reach `stable` about a week later.
 */
export const CLAUDE_CLI_VERSION_URL =
  'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest'

/**
 * Lazy, shared-per-plugin lookup of Claude Code's newest release, never
 * below the local CLI or the bundled fallback version. The local probe runs
 * asynchronously during a discovery, so a request reads {@link serve} and
 * never shells out or joins the lookup.
 */
export class ClaudeCliVersionCache extends NpmCliVersionCache {
  constructor(
    fetchFn?: FetchFn,
    now?: () => number,
    timeoutMs?: number,
    detect: () => string | Promise<string> = detectClaudeVersion,
  ) {
    super({
      url: CLAUDE_CLI_VERSION_URL,
      label: 'Claude Code',
      fallback: { version: CLAUDE_CLI_FALLBACK_VERSION, source: 'fallback' },
      detect: async () => claudeCliVersionFloor(await detect()),
      ...(fetchFn === undefined ? {} : { fetchFn }),
      ...(now === undefined ? {} : { now }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
  }
}
