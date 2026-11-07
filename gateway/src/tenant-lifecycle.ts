/**
 * Per-login-name gate shared by account deletion and report delivery.
 *
 * Deletion sets `deleting`, aborts in-flight deliveries, and waits until each
 * one has left this gate. A delivery holds the sender and the recipient for
 * the whole attempt, and re-reads the account before it writes. The map is
 * process-local; the on-disk pending marker is what still blocks a start
 * after this process is gone.
 */

interface Lane {
  deleting: boolean
  inflight: number
  waiters: Array<() => void>
  controllers: Set<AbortController>
}

const lanes = new Map<string, Lane>()

function lane(name: string): Lane {
  const existing = lanes.get(name)
  if (existing !== undefined) return existing
  const created: Lane = { deleting: false, inflight: 0, waiters: [], controllers: new Set() }
  lanes.set(name, created)
  return created
}

function release(held: readonly Lane[], controller: AbortController): void {
  for (const row of held) {
    row.inflight = Math.max(0, row.inflight - 1)
    row.controllers.delete(controller)
    if (row.inflight > 0) continue
    const waiters = row.waiters.splice(0)
    for (const wake of waiters) wake()
  }
}

/** Raised when a delivery must not be sent because a named account is being deleted. */
export class DeliveryCancelled extends Error {
  constructor() {
    super('delivery cancelled')
    this.name = 'DeliveryCancelled'
  }
}

/** Whether deletion has started for this login name and has not been rolled back. */
export function isDeleting(name: string): boolean {
  return lanes.get(name)?.deleting === true
}

/**
 * Block new deliveries and abort the ones already inside {@link withDelivery}.
 * @param name - login name being deleted.
 */
export function beginDeleting(name: string): void {
  const row = lane(name)
  row.deleting = true
  for (const controller of [...row.controllers]) controller.abort()
}

/** Allow deliveries again. Used when deletion is refused before the account row is removed. */
export function endDeleting(name: string): void {
  const row = lanes.get(name)
  if (row === undefined) return
  row.deleting = false
  if (row.inflight === 0 && row.controllers.size === 0) lanes.delete(name)
}

/** Resolves when no delivery still holds `name`. */
export function whenIdle(name: string): Promise<void> {
  const row = lanes.get(name)
  if (row === undefined || row.inflight === 0) return Promise.resolve()
  return new Promise(resolve => { row.waiters.push(resolve) })
}

/**
 * Hold each name until `run` finishes. Fails immediately when one of them is deleting.
 * The check and the increment do not await, so they cannot interleave with {@link beginDeleting}.
 * @param names - login names this attempt must not outlive. Duplicates are held once.
 * @param run - the delivery. Its signal aborts when any held name starts deleting.
 */
export async function withDelivery<T>(names: readonly string[], run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const unique = [...new Set(names)]
  const controller = new AbortController()
  const held: Lane[] = []
  for (const name of unique) {
    const row = lane(name)
    if (row.deleting) {
      release(held, controller)
      throw new DeliveryCancelled()
    }
    row.inflight += 1
    row.controllers.add(controller)
    held.push(row)
  }
  try {
    return await run(controller.signal)
  } finally {
    release(held, controller)
  }
}

/** Drop in-memory gates. Tests call this so one case cannot leave a name deleting. */
export function resetTenantLifecycleForTests(): void {
  lanes.clear()
}
