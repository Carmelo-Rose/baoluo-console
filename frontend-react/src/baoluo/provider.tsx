import { useEffect, useState, useCallback, useRef, type ReactNode } from 'react'
import { clearRevision, onUnauthorized } from '../../../shared/baoluo/api'
import type { Task } from '../../../shared/baoluo/types'
import {
  api,
  send,
  ApiError,
  ConsoleContext,
  empty,
  paths,
  socketRef,
  type Session,
  type Data,
} from './core'
import { mergeRefreshData } from './refresh-merge'
import { readRoleLabelsFromBackend, setBackendRoleLabels } from './role-labels'

export function ConsoleProvider({
  session,
  expire,
  children,
}: {
  session: Session
  expire: () => void
  children: ReactNode
}) {
  const [data, update] = useState(empty)
  const [revision, setRevision] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [ready, setReady] = useState(false)
  const [connected, setConnected] = useState(false)
  const seq = useRef(0)
  const dataRef = useRef(empty)
  const revisionRef = useRef('')
  const commitData = useCallback((recipe: (prev: Data) => Data) => {
    const next = recipe(dataRef.current)
    dataRef.current = next
    update(next)
  }, [])
  const can = useCallback(
    (path: string) =>
      session.visibleMenus == null ||
      session.visibleMenus.includes(path.split('?')[0]),
    [session]
  )
  const refresh = useCallback(async () => {
    const current = ++seq.current
    if (current > 1) setLoading(true)
    const succeeded: Partial<Data> = {},
      failures: Record<string, string> = {}
    let etag = ''
    let rolesOk = false
    await Promise.all(
      (Object.keys(paths) as (keyof Data)[]).map(async (k) => {
        if (k === 'usage' && !can('/baoluo/usage')) return
        if (k === 'audit' && !can('/baoluo/audit')) return
        if (k === 'operations' && !can('/projects') && !can('/baoluo/audit'))
          return
        try {
          const value = await api(paths[k], {
            signal: AbortSignal.timeout(15000),
            onRevision: (tag) => {
              if (k === 'roles') etag = tag || ''
            },
          })
          if (!value || Array.isArray(empty[k]) !== Array.isArray(value))
            throw new Error('返回数据格式异常')
          Object.assign(succeeded, { [k]: value })
          if (k === 'roles') rolesOk = true
        } catch (err) {
          failures[k] = err instanceof Error ? err.message : '读取失败'
        }
      })
    )
    if (seq.current !== current) return
    if (rolesOk) {
      revisionRef.current = etag
      setRevision(etag)
    } else {
      setRevision(revisionRef.current)
    }
    commitData((prev) => mergeRefreshData(prev, succeeded))
    setBackendRoleLabels(
      readRoleLabelsFromBackend(dataRef.current.settings, dataRef.current.roles)
    )
    setErrors(failures)
    setLoading(false)
    setReady(true)
  }, [can, commitData])
  useEffect(() => {
    let stopped = false,
      retry = 0,
      delay = 1000
    onUnauthorized(expire)
    const kickoff = window.setTimeout(() => void refresh(), 0)
    const timer = window.setInterval(() => void refresh(), 30000)
    function connect() {
      if (stopped) return
      const ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') +
          location.host +
          '/ws/ui'
      )
      socketRef.current = ws
      ws.onopen = () => {
        if (stopped) return
        setConnected(true)
        delay = 1000
      }
      ws.onmessage = (e) => {
        if (stopped) return
        let m
        try {
          m = JSON.parse(e.data)
        } catch {
          return
        }
        if (!m) return
        if (m.type === 'log')
          window.dispatchEvent(new CustomEvent('project-log', { detail: m }))
        if (m.type === 'host_status')
          commitData((prev) => ({
            ...prev,
            hosts: prev.hosts.map((h) =>
              h.id === m.host_id ? { ...h, online: m.online } : h
            ),
            projects: prev.projects.map((p) =>
              p.host === m.host_id ? { ...p, host_online: m.online } : p
            ),
            tasks: prev.tasks.map((t) =>
              t.host === m.host_id ? { ...t, host_online: m.online } : t
            ),
          }))
        if (m.type === 'project_state' || m.type === 'snapshot')
          commitData((prev) => ({
            ...prev,
            projects: prev.projects.map((p) => ({
              ...p,
              ...(m.type === 'snapshot'
                ? m.state?.[p.id]
                : m.project_id === p.id
                  ? m.state
                  : null),
            })),
          }))
        if (m.type === 'tasks')
          commitData((prev) => ({
            ...prev,
            tasks: [
              ...prev.tasks.filter((t) => t.host !== m.host_id),
              ...(m.tasks || []).map((t: Task) => ({
                ...t,
                host: m.host_id,
                host_online: prev.hosts.some(
                  (h) => h.id === m.host_id && h.online
                ),
              })),
            ],
          }))
      }
      ws.onclose = () => {
        if (stopped) return
        setConnected(false)
        retry = window.setTimeout(async () => {
          try {
            await api('/api/auth/me')
          } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
              if (!stopped) expire()
              return
            }
          }
          connect()
        }, delay)
        delay = Math.min(30000, delay * 2)
      }
    }
    connect()
    return () => {
      stopped = true
      clearTimeout(kickoff)
      clearInterval(timer)
      window.dispatchEvent(new Event('baoluo-session-end'))
      clearTimeout(retry)
      socketRef.current?.close()
      socketRef.current = undefined
      clearRevision()
      onUnauthorized(() => {})
    }
  }, [commitData, expire, refresh])
  const logout = async () => {
    await send('POST', '/api/auth/logout')
    expire()
  }
  const state = {
    ...data,
    ready,
    loading,
    errors,
    revision,
    connected,
    refresh,
    logout,
    can,
    username: session.username,
    preview: !!session.preview,
  }
  return (
    <ConsoleContext.Provider value={state}>{children}</ConsoleContext.Provider>
  )
}
