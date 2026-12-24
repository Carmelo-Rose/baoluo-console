import { useState } from 'react'
import { go, setParams, useConsole } from '@/baoluo/core'
import { ArrowRight, RefreshCw, Server } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { StatusTag } from '@/components/status-tag'
import { displayRoleName } from './role-labels'
import { summarizeTenantStatus, tenantStateLabel } from './tenant-status'

export function HomeTenantStatus() {
  const { gateway, roles, errors, refresh, can } = useConsole()
  const [refreshing, setRefreshing] = useState(false)
  if (!can('/baoluo/status')) return null

  const summary = summarizeTenantStatus(gateway?.tenants, roles?.users)
  const overview = [
    ...summary.abnormalTenants,
    ...(gateway?.tenants.filter((tenant) => tenant.ready && !tenant.stale) ??
      []),
  ].slice(0, 6)

  async function reload() {
    setRefreshing(true)
    try {
      await refresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <Card>
      <CardHeader className='flex flex-row items-start justify-between gap-3 space-y-0'>
        <div>
          <CardTitle className='flex items-center gap-2'>
            <Server className='size-4' />
            租户状态
          </CardTitle>
          <CardDescription>查看成员后端运行、异常与停止情况。</CardDescription>
        </div>
        <div className='flex flex-wrap gap-2'>
          <Button
            size='sm'
            variant='outline'
            disabled={refreshing}
            onClick={() => void reload()}
          >
            <RefreshCw className={refreshing ? 'animate-spin' : ''} />
            刷新
          </Button>
          <Button
            size='sm'
            variant='ghost'
            onClick={() => setParams({ view: 'status' })}
          >
            查看完整状态 <ArrowRight />
          </Button>
          <Button
            size='sm'
            variant='ghost'
            onClick={() => go('/baoluo/status')}
          >
            独立页面
          </Button>
        </div>
      </CardHeader>
      <CardContent className='space-y-4'>
        {errors.gateway && !gateway ? (
          <p className='rounded-md border bg-muted/40 p-3 text-sm text-muted-foreground'>
            租户状态暂时无法读取：{errors.gateway}
          </p>
        ) : !gateway ? (
          <p className='text-sm text-muted-foreground'>正在读取租户状态…</p>
        ) : (
          <>
            <div className='grid gap-2 sm:grid-cols-3'>
              {[
                { label: '运行中', value: summary.running },
                { label: '异常', value: summary.abnormal },
                { label: '已停止', value: summary.stopped },
              ].map((item) => (
                <div
                  key={item.label}
                  className={
                    'rounded-lg border px-3 py-2 ' +
                    (item.label === '异常' && item.value
                      ? 'border-warning/40 bg-warning/10'
                      : 'bg-muted/30')
                  }
                >
                  <div className='text-xs text-muted-foreground'>
                    {item.label}
                  </div>
                  <div className='text-xl font-semibold'>{item.value}</div>
                </div>
              ))}
            </div>
            {gateway.tenants.length === 0 ? (
              <p className='text-sm text-muted-foreground'>
                当前没有在线租户后端。
              </p>
            ) : (
              <div className='space-y-2'>
                {overview.map((tenant) => {
                  const abnormal = !tenant.ready || tenant.stale
                  return (
                    <div
                      key={tenant.user}
                      className={
                        'flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 ' +
                        (abnormal ? 'border-warning/40 bg-warning/10' : '')
                      }
                    >
                      <div className='min-w-0'>
                        <div className='truncate text-sm font-medium'>
                          {tenant.displayName || tenant.user}
                        </div>
                        <div className='truncate text-xs text-muted-foreground'>
                          {tenant.user} · {displayRoleName(tenant.role)}
                        </div>
                      </div>
                      <StatusTag
                        tone={
                          !tenant.ready
                            ? 'warning'
                            : tenant.stale
                              ? 'warning'
                              : 'success'
                        }
                      >
                        {tenantStateLabel(tenant)}
                      </StatusTag>
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}
