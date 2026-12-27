import { createContext, useContext, useMemo, useSyncExternalStore } from 'react'
import { api, send, ApiError } from '../../../shared/baoluo/api'
import { archiveFromRoute } from './member-drawer-nav'
import type {
  Host,
  Project,
  Task,
  RolesData,
  Settings,
  GatewayStatus,
  AuditEntry,
  Operation,
  UsageResponse,
} from '../../../shared/baoluo/types'

export { api, send, ApiError }

const route = () => location.hash.slice(1) || '/overview'
function subscribe(cb: () => void) {
  window.addEventListener('hashchange', cb)
  return () => window.removeEventListener('hashchange', cb)
}
export function useRoute() {
  return useSyncExternalStore(subscribe, route)
}
export function useParams() {
  const at = useRoute()
  return useMemo(() => new URLSearchParams(at.split('?')[1]), [at])
}
export function go(path: string) {
  if (!path.startsWith('/') || path.startsWith('//')) return
  if (path !== route()) {
    location.hash = path
    window.scrollTo(0, 0)
  }
}
export function setParams(p: Record<string, string>) {
  const [path, query] = route().split('?')
  const params = new URLSearchParams(query)
  for (const [k, v] of Object.entries(p))
    if (v) params.set(k, v)
    else params.delete(k)
  history.replaceState(
    history.state,
    '',
    '#' + path + (params.size ? '?' + params : '')
  )
  window.dispatchEvent(new Event('hashchange'))
}
export function openMember(user: string, tab: string) {
  const from = archiveFromRoute(route())
  const params = new URLSearchParams(from.split('?')[1])
  params.set('from', from)
  params.set('tab', tab)
  params.set('scroll', String(window.scrollY))
  go('/member/' + encodeURIComponent(user) + '?' + params)
}
export function backToList() {
  const params = new URLSearchParams(route().split('?')[1])
  const from = params.get('from') || ''
  const target = /^\/(overview|baoluo\/(users|roles|usage|status))(\?|$)/.test(
    from
  )
    ? from
    : '/baoluo/users'
  history.replaceState(null, '', '#' + target)
  window.dispatchEvent(new Event('hashchange'))
  requestAnimationFrame(() =>
    requestAnimationFrame(() =>
      window.scrollTo(0, Number(params.get('scroll')) || 0)
    )
  )
}

type Session = {
  username: string
  visibleMenus: string[] | null
  preview?: boolean
}
export type Data = {
  hosts: Host[]
  projects: Project[]
  tasks: Task[]
  roles: RolesData | null
  gateway: GatewayStatus | null
  settings: Settings | null
  usage: UsageResponse | null
  operations: Operation[]
  audit: AuditEntry[]
}
export const empty: Data = {
  hosts: [],
  projects: [],
  tasks: [],
  roles: null,
  gateway: null,
  settings: null,
  usage: null,
  operations: [],
  audit: [],
}
export const paths: Record<keyof Data, string> = {
  hosts: '/api/hosts',
  projects: '/api/projects',
  tasks: '/api/tasks',
  roles: '/api/baoluo/roles',
  gateway: '/api/baoluo/status',
  settings: '/api/baoluo/settings',
  usage: '/api/usage',
  operations: '/api/operations?limit=200',
  audit: '/api/baoluo/audit',
}
type State = Data & {
  revision: string
  errors: Record<string, string>
  ready: boolean
  loading: boolean
  connected: boolean
  preview: boolean
  username: string
  can: (path: string) => boolean
  refresh: () => Promise<void>
  logout: () => Promise<void>
}
export const ConsoleContext = createContext<State | null>(null)
export function useConsole() {
  const state = useContext(ConsoleContext)
  if (!state) throw Error('ConsoleProvider missing')
  return state
}
export const socketRef: { current?: WebSocket } = {}
export function sendSocket(message: unknown) {
  const socket = socketRef.current
  if (socket?.readyState !== WebSocket.OPEN) return false
  socket.send(JSON.stringify(message))
  return true
}
export type { Session }
