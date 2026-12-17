import { useCallback, useEffect, useState } from 'react'
import { api } from '@/baoluo/core'

export function useRead<T>(path: string) {
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState<{
    key: string
    data: T | null
    error: string
  } | null>(null)
  const refresh = useCallback(() => setVersion((v) => v + 1), [])
  const key = JSON.stringify([path, version])
  useEffect(() => {
    const controller = new AbortController()
    api<T>(path, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setResult({ key, data, error: '' })
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setResult({
            key,
            data: null,
            error: cause instanceof Error ? cause.message : '数据读取失败',
          })
      })
    return () => controller.abort()
  }, [path, key])
  const current = result?.key === key ? result : null
  return {
    data: current?.data ?? null,
    error: current?.error ?? '',
    loading: !current,
    refresh,
  }
}

export function dateTime(value?: number | string | null) {
  if (value === undefined || value === null || value === '') return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString('zh-CN', { hour12: false })
}
