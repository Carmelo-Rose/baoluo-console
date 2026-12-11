/** Short-lived capabilities to open an operator's authorized folder on Windows. */
import { randomBytes } from 'node:crypto'

const ticketLifetimeMs = 60_000
const maximumTickets = 256

interface OperatorFolder {
  readonly directory: string
  readonly createDirectory: boolean
}

type FolderOpenStatus = 'pending' | 'opened' | 'failed'
interface FolderTicket {
  readonly owner: string
  readonly expiresAt: number
  readonly resolve: () => OperatorFolder
  status: FolderOpenStatus
  redeemed: boolean
}

export class VideoRemakeFolderTickets {
  private readonly tickets = new Map<string, FolderTicket>()

  issue(resolve: () => OperatorFolder, owner: string): string {
    const now = Date.now()
    for (const [id, entry] of this.tickets) {
      if (entry.expiresAt <= now) this.tickets.delete(id)
    }
    if (this.tickets.size >= maximumTickets) {
      const oldest = this.tickets.keys().next().value
      if (oldest !== undefined) this.tickets.delete(oldest)
    }
    const id = randomBytes(32).toString('hex')
    this.tickets.set(id, { owner, expiresAt: now + ticketLifetimeMs, resolve, status: 'pending', redeemed: false })
    return id
  }

  status(id: string, owner: string): FolderOpenStatus | undefined {
    const entry = this.current(id)
    return entry?.owner === owner ? entry.status : undefined
  }

  redeem(id: string): OperatorFolder | undefined {
    const entry = this.current(id)
    if (entry === undefined || entry.redeemed || entry.status !== 'pending') return undefined
    entry.redeemed = true
    try {
      return entry.resolve()
    } catch (error) {
      entry.status = 'failed'
      throw error
    }
  }

  finish(id: string, opened: boolean): boolean {
    const entry = this.current(id)
    if (entry === undefined || !entry.redeemed || entry.status !== 'pending') return false
    entry.status = opened ? 'opened' : 'failed'
    return true
  }

  private current(id: string): FolderTicket | undefined {
    const entry = this.tickets.get(id)
    if (entry === undefined || entry.expiresAt > Date.now()) return entry
    this.tickets.delete(id)
    return undefined
  }
}
