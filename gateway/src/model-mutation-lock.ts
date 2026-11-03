/** Cross-process exclusion for model revisions and the mutations they guard. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { modelDraftDirectory } from './admin-models.ts'
import type { GatewayConfig } from './config.ts'

type LockScope = { readonly file: string; active: boolean }
const scopes = new AsyncLocalStorage<LockScope>()

export class ModelMutationBusyError extends Error {
  constructor() { super('model configuration is being updated') }
}

function busy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('errcode' in error) || typeof error.errcode !== 'number') return false
  // SQLite may return an extended result code; its low byte is the base code.
  return (error.errcode & 0xff) === 5 || (error.errcode & 0xff) === 6
}

/** Run synchronous initialization under the same lock used by model mutations. */
export function withModelMutationLockSync<T>(config: GatewayConfig, action: () => T): T {
  const directory = modelDraftDirectory(config)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(realpathSync.native(directory), '.model-mutation-lock.sqlite')
  const inherited = scopes.getStore()
  if (inherited?.active === true && inherited.file === file) return action()
  try { closeSync(openSync(file, 'wx', 0o600)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  let database: DatabaseSync | undefined
  let acquired = false
  let scope: LockScope | undefined
  try {
    // Initialization can race another starting process. Wait briefly for it to
    // finish, then fail loudly rather than serving partially initialized state.
    database = new DatabaseSync(file, { timeout: 5000 })
    database.exec('BEGIN IMMEDIATE')
    acquired = true
    scope = { file, active: true }
    return scopes.run(scope, action)
  } catch (error) {
    if (!acquired && busy(error)) throw new ModelMutationBusyError()
    throw error
  } finally {
    if (scope !== undefined) scope.active = false
    if (database !== undefined) {
      try { if (acquired) database.exec('ROLLBACK') }
      finally { database.close() }
    }
  }
}

/**
 * The database contains no application data. BEGIN IMMEDIATE reserves its
 * filesystem lock across awaits, and the OS releases that lock on process exit.
 * Never unlink this file: doing so could let two processes lock different files.
 */
export async function withModelMutationLock<T>(config: GatewayConfig, action: () => Promise<T>): Promise<T> {
  const directory = modelDraftDirectory(config)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(realpathSync.native(directory), '.model-mutation-lock.sqlite')
  const inherited = scopes.getStore()
  if (inherited?.active === true && inherited.file === file) return await action()
  // Seed the permanent database with restricted permissions only if absent.
  // Its existence never means "locked". Do not open/close an existing file
  // outside SQLite: on POSIX that can release this process's existing locks.
  try { closeSync(openSync(file, 'wx', 0o600)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  let database: DatabaseSync | undefined
  let acquired = false
  let scope: LockScope | undefined
  try {
    database = new DatabaseSync(file, { timeout: 0 })
    database.exec('BEGIN IMMEDIATE')
    acquired = true
    scope = { file, active: true }
    return await scopes.run(scope, action)
  } catch (error) {
    if (!acquired && busy(error)) throw new ModelMutationBusyError()
    throw error
  } finally {
    // Descendant async work may retain its ALS context after the owner returns.
    // Such work must acquire a new transaction, never reuse expired ownership.
    if (scope !== undefined) scope.active = false
    if (database !== undefined) {
      try { if (acquired) database.exec('ROLLBACK') }
      finally { database.close() }
    }
  }
}
