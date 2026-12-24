import { useEffect, useState } from 'react'
import { api, go } from '@/baoluo/core'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import type { Role, RolesData } from '../../../frontend/src/types'
import { displayRoleName } from './role-labels'

type Route = { provider: string; model: string }
type ModelSelection = {
  version: number
  global: Route[]
  tenants: Record<
    string,
    { models: Route[] | null; defaultModel: Route | null }
  >
  publishedDefault: Route | null
}
const layers: Record<string, string> = {
  shared: '共享配置',
  role: '角色配置',
  console: '管理台',
}
function layer(value?: string) {
  return value ? layers[value] || value : '默认配置'
}
function routeEqual(a: Route, b: Route) {
  return a.provider === b.provider && a.model === b.model
}
function routeName(route: Route) {
  return route.provider + ' / ' + route.model
}

export function MemberPermissions({
  user,
  role,
  data,
}: {
  user: string
  role?: Role
  data: RolesData
}) {
  const [models, setModels] = useState<ModelSelection | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let live = true
    api<ModelSelection>('/api/baoluo/models/selection')
      .then((result) => {
        if (!live) return
        if (
          result?.version !== 1 ||
          !Array.isArray(result.global) ||
          !result.tenants
        )
          throw new Error('模型权限配置格式不正确。')
        setModels(result)
      })
      .catch((cause) => {
        if (live)
          setError(
            cause instanceof Error ? cause.message : '模型权限读取失败。'
          )
      })
    return () => {
      live = false
    }
  }, [user, retry])
  const entry = models?.tenants[user]
  const allowed = entry ? (entry.models ?? models?.global ?? []) : []
  const defaultModel =
    entry && allowed.length
      ? (entry.defaultModel &&
          allowed.find((route) => routeEqual(route, entry.defaultModel!))) ||
        (models?.publishedDefault &&
          allowed.find((route) =>
            routeEqual(route, models.publishedDefault!)
          )) ||
        allowed[0]
      : null
  const effective = role?.entitlementSources.effective
  return (
    <div className='grid gap-4'>
      <Card>
        <CardHeader className='flex flex-row flex-wrap items-start justify-between gap-3'>
          <div>
            <CardTitle>角色权限</CardTitle>
            <CardDescription className='mt-1'>
              成员通过当前角色获得功能权限与配额。
            </CardDescription>
          </div>
          <Button
            variant='outline'
            size='sm'
            onClick={() =>
              go(
                '/baoluo/roles' +
                  (role?.name ? '?role=' + encodeURIComponent(role.name) : '')
              )
            }
          >
            管理角色
          </Button>
        </CardHeader>
        <CardContent>
          {!role ? (
            <p className='text-sm text-muted-foreground'>
              未找到当前角色的权限配置。
            </p>
          ) : (
            <>
              <div className='mb-4 flex flex-wrap items-center gap-2'>
                <Badge variant='secondary'>{displayRoleName(role.name)}</Badge>
                {role.isAdmin && <Badge variant='outline'>业务管理员</Badge>}
              </div>
              <div className='divide-y rounded-lg border'>
                {data.features.map((feature) => {
                  const state = role.featureStates[feature.id]
                  const enabled = state?.enabled ?? true
                  return (
                    <div
                      key={feature.id}
                      className='flex items-center justify-between gap-3 p-3'
                    >
                      <div>
                        <div className='text-sm font-medium'>
                          {feature.name}
                        </div>
                        <p className='text-xs text-muted-foreground'>
                          {feature.description}
                        </p>
                      </div>
                      <div className='shrink-0 text-end'>
                        <Badge
                          variant='outline'
                          className={
                            enabled
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-muted-foreground'
                          }
                        >
                          {state?.partial
                            ? '部分开启'
                            : enabled
                              ? '开启'
                              : '关闭'}
                        </Badge>
                        <div className='mt-1 text-xs text-muted-foreground'>
                          {layer(state?.source?.layer)}
                        </div>
                      </div>
                    </div>
                  )
                })}
                {!data.features.length && (
                  <p className='p-3 text-sm text-muted-foreground'>
                    暂无功能目录。
                  </p>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>权益与每日配额</CardTitle>
          <CardDescription>显示角色配置计算后的有效值及来源。</CardDescription>
        </CardHeader>
        <CardContent className='space-y-3'>
          {!role || !effective ? (
            <p className='text-sm text-muted-foreground'>暂无配额信息。</p>
          ) : (
            <>
              {data.catalog.keys.map((axis) => {
                const allowedValues = effective.allow[axis.key]
                const limits = effective.dailyLimits[axis.key] ?? {}
                const source =
                  role.entitlementSources.allowSources[axis.key] ||
                  role.entitlementSources.dailyLimitSources[axis.key]
                return (
                  <div key={axis.key} className='rounded-lg border p-3'>
                    <div className='flex flex-wrap items-center justify-between gap-2'>
                      <span className='text-sm font-medium'>
                        {axis.moduleNameZh} · {axis.axisNameZh}
                      </span>
                      <span className='text-xs text-muted-foreground'>
                        {layer(source?.layer)}
                      </span>
                    </div>
                    <p className='mt-2 text-sm text-muted-foreground'>
                      {allowedValues === undefined
                        ? '全部可用'
                        : allowedValues.length
                          ? allowedValues.join('、')
                          : '无可用值'}
                    </p>
                    {Object.entries(limits).map(([key, limit]) => (
                      <div
                        key={key}
                        className='mt-1 text-xs text-muted-foreground'
                      >
                        {key} · 每日上限 {limit}
                      </div>
                    ))}
                  </div>
                )
              })}
              {!data.catalog.keys.length && (
                <p className='text-sm text-muted-foreground'>暂无权益目录。</p>
              )}
              <p className='text-xs text-muted-foreground'>
                重置时区 {effective.resetTimezone || '默认配置'} ·{' '}
                {layer(role.entitlementSources.resetTimezoneSource?.layer)}
              </p>
            </>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className='flex flex-row flex-wrap items-start justify-between gap-3'>
          <div>
            <CardTitle>对话模型授权</CardTitle>
            <CardDescription className='mt-1'>
              成员自选开通状态及模型回退顺序。
            </CardDescription>
          </div>
          <Button
            variant='outline'
            size='sm'
            onClick={() => go('/baoluo/models')}
          >
            管理模型
          </Button>
        </CardHeader>
        <CardContent className='space-y-3'>
          {error ? (
            <div className='space-y-2'>
              <p role='alert' className='text-sm text-destructive'>
                {error}
              </p>
              <Button
                variant='outline'
                size='sm'
                onClick={() => {
                  setError('')
                  setModels(null)
                  setRetry((n) => n + 1)
                }}
              >
                重试
              </Button>
            </div>
          ) : !models ? (
            <p className='text-sm text-muted-foreground'>正在读取模型授权…</p>
          ) : !entry ? (
            <p className='text-sm text-muted-foreground'>
              未开通自选，继续使用原有全局对话配置。
            </p>
          ) : (
            <>
              <div className='flex flex-wrap gap-2'>
                <Badge variant='secondary'>自选已开通</Badge>
                <Badge variant='outline'>
                  {entry.models === null ? '继承全局列表' : '独立列表'}
                </Badge>
              </div>
              {allowed.length ? (
                <ol className='list-inside list-decimal space-y-1 text-sm'>
                  {allowed.map((route, index) => (
                    <li key={routeName(route) + index}>
                      {routeName(route)}{' '}
                      {defaultModel && routeEqual(route, defaultModel) && (
                        <Badge variant='outline'>默认</Badge>
                      )}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className='text-sm text-muted-foreground'>暂无可用模型。</p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
