/**
 * Fail the spec process if production code reaches the macOS Keychain.
 *
 * Import this module before the module under test: it replaces
 * `child_process.execFileSync` and re-syncs the builtin's ESM named exports, so
 * a later import binds the stub. The replacement records its arguments and
 * throws.
 *
 * The throw alone is not enough. The credential reader catches a failed
 * `security` call and falls back to the credentials file, so a spec that forgot
 * to inject its own reader would still pass its own assertions. The recorded
 * attempts are therefore asserted empty at the end of the spec: reaching the
 * Keychain fails the file even when the behavior under test looks correct.
 */
import { createRequire, syncBuiltinESMExports } from 'node:module'

/** Arguments of every refused child-process call, in order. */
export const refusedChildProcessCalls: unknown[][] = []

/** The slice of `node:child_process` this guard replaces. */
interface ChildProcessModule {
  execFileSync: (...args: unknown[]) => unknown
}

const childProcess = createRequire(import.meta.url)(
  'node:child_process',
) as ChildProcessModule

childProcess.execFileSync = (...args: unknown[]): never => {
  refusedChildProcessCalls.push(args)
  throw new Error(
    'the spec reached a real child process; inject the credential store instead',
  )
}

syncBuiltinESMExports()
