/** Verified Console identities exist only during an authenticated internal request. */
import { AsyncLocalStorage } from 'node:async_hooks'

const principals = new AsyncLocalStorage<string>()

/** Execute an operation with the identity verified by the internal listener. */
export function withConsoleAdmin<T>(actor: string, action: () => T): T {
  return principals.run(actor, action)
}

/** Whether a writer's actor is the verified Console identity in this request. */
export function isConsoleAdmin(actor: string): boolean {
  return principals.getStore() === actor
}
