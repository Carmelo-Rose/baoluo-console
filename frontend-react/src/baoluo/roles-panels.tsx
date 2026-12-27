import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { Entitlements, Role, RolesData } from '../../../shared/baoluo/types'
import { sourceLabel } from './roles-logic'
import {
  featureEnabled,
  groupFeatures,
  groupQuotaKeys,
  quotaAxisCounts,
} from './roles-panels-logic'

function GroupHeader({
  title,
  selected,
  total,
  disabled,
  onSelectAll,
  onClear,
}: {
  title: string
  selected: number
  total: number
  disabled: boolean
  onSelectAll: () => void
  onClear: () => void
}) {
  return (
    <div className='flex flex-wrap items-center justify-between gap-2 bg-surface-sunken px-3 py-2'>
      <CollapsibleTrigger className='flex min-w-0 items-center gap-2 text-start text-sm font-medium'>
        <ChevronDown className='size-4 shrink-0 text-muted-foreground transition-transform [[data-state=closed]_&]:-rotate-90' />
        <span>{title}</span>
        <span className='text-xs font-normal text-muted-foreground tabular-nums'>
          已选 {selected}/{total}
        </span>
      </CollapsibleTrigger>
      <div className='flex gap-1'>
        <Button
          type='button'
          size='sm'
          variant='ghost'
          disabled={disabled}
          onClick={onSelectAll}
        >
          全选
        </Button>
        <Button
          type='button'
          size='sm'
          variant='ghost'
          disabled={disabled}
          onClick={onClear}
        >
          清空
        </Button>
      </div>
    </div>
  )
}

export function RolesPermissionPanels({
  roles,
  role,
  quota,
  featureDraft,
  writable,
  busy,
  draftKind,
  onFeatureChange,
  onFeaturesChange,
  onQuotaChange,
}: {
  roles: RolesData
  role: Role
  quota: Entitlements | null
  featureDraft?: Record<string, boolean>
  writable: boolean
  busy: boolean
  draftKind?: 'features' | 'quota'
  onFeatureChange: (id: string, enabled: boolean) => void
  onFeaturesChange: (ids: string[], enabled: boolean) => void
  onQuotaChange: (update: (quota: Entitlements) => void) => void
}) {
  const [tab, setTab] = useState('features')
  const featureDisabled =
    !writable || busy || (!!draftKind && draftKind !== 'features')
  const quotaDisabled =
    !writable ||
    !roles.catalogReady ||
    busy ||
    (!!draftKind && draftKind !== 'quota')
  const featureGroups = groupFeatures(roles.features)
  const quotaGroups = groupQuotaKeys(roles.catalog.keys)

  return (
    <div>
        <Tabs value={tab} onValueChange={setTab} className='space-y-3'>
          <TabsList>
            <TabsTrigger value='features'>功能权限</TabsTrigger>
            <TabsTrigger value='quota'>配额</TabsTrigger>
          </TabsList>
          <TabsContent value='features' className='space-y-3'>
            {roles.features.length === 0 && (
              <p className='text-sm text-muted-foreground'>暂无功能目录</p>
            )}
            {featureGroups.map((group) => {
              const selected = group.items.filter((feature) =>
                featureEnabled(role, feature.id, featureDraft)
              ).length
              return (
                <Collapsible
                  key={group.id}
                  defaultOpen
                  className='overflow-hidden rounded-lg border border-card-border'
                >
                  <GroupHeader
                    title={group.title}
                    selected={selected}
                    total={group.items.length}
                    disabled={featureDisabled}
                    onSelectAll={() =>
                      onFeaturesChange(
                        group.items.map((feature) => feature.id),
                        true
                      )
                    }
                    onClear={() =>
                      onFeaturesChange(
                        group.items.map((feature) => feature.id),
                        false
                      )
                    }
                  />
                  <CollapsibleContent className='grid gap-1 p-2 sm:grid-cols-2 xl:grid-cols-3'>
                    {group.items.map((feature) => {
                      const state = role.featureStates[feature.id]
                      const enabled = featureEnabled(
                        role,
                        feature.id,
                        featureDraft
                      )
                      return (
                        <div
                          key={feature.id}
                          className='flex items-start justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-accent'
                        >
                          <div className='min-w-0'>
                            <div
                              className={
                                'text-sm font-medium ' +
                                (enabled
                                  ? 'text-foreground'
                                  : 'text-muted-foreground')
                              }
                            >
                              {feature.name}
                            </div>
                            <p className='line-clamp-2 text-xs text-muted-foreground'>
                              {feature.description}
                            </p>
                            <p className='mt-1 text-[11px] break-all text-muted-foreground'>
                              {sourceLabel(state?.source)}
                              {state?.partial ? ' · 部分开启' : ''}
                            </p>
                          </div>
                          <Switch
                            aria-label={feature.name}
                            checked={enabled}
                            disabled={featureDisabled}
                            onCheckedChange={(value) =>
                              onFeatureChange(feature.id, value)
                            }
                          />
                        </div>
                      )
                    })}
                  </CollapsibleContent>
                </Collapsible>
              )
            })}
          </TabsContent>
          <TabsContent value='quota' className='space-y-3'>
            {!roles.catalogReady && (
              <p className='text-sm text-muted-foreground'>
                权益目录未配置，暂时不能编辑。
              </p>
            )}
            {quota &&
              quotaGroups.map((group) => {
                const counts = group.items.reduce(
                  (total, entry) => {
                    const next = quotaAxisCounts(quota, entry)
                    return {
                      selected: total.selected + next.selected,
                      total: total.total + next.total,
                    }
                  },
                  { selected: 0, total: 0 }
                )
                return (
                  <Collapsible
                    key={group.id}
                    defaultOpen
                    className='overflow-hidden rounded-lg border border-card-border'
                  >
                    <GroupHeader
                      title={group.title}
                      selected={counts.selected}
                      total={counts.total}
                      disabled={quotaDisabled}
                      onSelectAll={() =>
                        onQuotaChange((next) => {
                          for (const entry of group.items)
                            delete next.allow[entry.key]
                        })
                      }
                      onClear={() =>
                        onQuotaChange((next) => {
                          for (const entry of group.items)
                            next.allow[entry.key] = []
                        })
                      }
                    />
                    <CollapsibleContent className='grid gap-1 p-2 lg:grid-cols-2'>
                      {group.items.map((entry) => {
                        const unrestricted =
                          quota.allow[entry.key] === undefined
                        return (
                          <div
                            key={entry.key}
                            className='space-y-2 rounded-md px-2 py-1.5 hover:bg-accent'
                          >
                            <div className='flex items-start justify-between gap-2'>
                              <div className='min-w-0'>
                                <div className='text-sm font-medium'>
                                  {entry.axisNameZh}
                                </div>
                                <div className='text-[11px] break-all text-muted-foreground'>
                                  {entry.key} ·{' '}
                                  {sourceLabel(
                                    role.entitlementSources.allowSources[
                                      entry.key
                                    ] ||
                                      role.entitlementSources.dailyLimitSources[
                                        entry.key
                                      ]
                                  )}
                                </div>
                              </div>
                              <label className='flex items-center gap-1.5 text-xs'>
                                <Checkbox
                                  checked={unrestricted}
                                  disabled={quotaDisabled}
                                  onCheckedChange={(checked) =>
                                    onQuotaChange((next) => {
                                      if (checked === true)
                                        delete next.allow[entry.key]
                                      else
                                        next.allow[entry.key] =
                                          entry.values.map(String)
                                    })
                                  }
                                />
                                全部可用
                              </label>
                            </div>
                            <div className='space-y-1.5'>
                              {entry.values.map(String).map((value) => (
                                <div
                                  key={value}
                                  className='flex flex-wrap items-center justify-between gap-2'
                                >
                                  <label className='flex items-center gap-1.5 text-sm'>
                                    <Checkbox
                                      checked={
                                        unrestricted ||
                                        !!quota.allow[entry.key]?.includes(
                                          value
                                        )
                                      }
                                      disabled={quotaDisabled || unrestricted}
                                      onCheckedChange={(checked) =>
                                        onQuotaChange((next) => {
                                          const values =
                                            next.allow[entry.key] || []
                                          next.allow[entry.key] =
                                            checked === true
                                              ? [...new Set([...values, value])]
                                              : values.filter(
                                                  (item) => item !== value
                                                )
                                        })
                                      }
                                    />
                                    {value}
                                  </label>
                                  <label className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
                                    每日上限
                                    <Input
                                      type='number'
                                      min={0}
                                      step={1}
                                      className='h-7 w-20'
                                      placeholder='不限'
                                      disabled={quotaDisabled}
                                      aria-label={
                                        entry.axisNameZh +
                                        ' ' +
                                        value +
                                        ' 每日上限'
                                      }
                                      value={
                                        quota.dailyLimits[entry.key]?.[value] ??
                                        ''
                                      }
                                      onChange={(event) => {
                                        const raw = event.target.value
                                        if (
                                          raw !== '' &&
                                          (!Number.isSafeInteger(Number(raw)) ||
                                            Number(raw) < 0)
                                        )
                                          return
                                        onQuotaChange((next) => {
                                          if (raw === '') {
                                            if (next.dailyLimits[entry.key]) {
                                              delete next.dailyLimits[
                                                entry.key
                                              ][value]
                                              if (
                                                !Object.keys(
                                                  next.dailyLimits[entry.key]
                                                ).length
                                              )
                                                delete next.dailyLimits[
                                                  entry.key
                                                ]
                                            }
                                          } else
                                            (next.dailyLimits[entry.key] ||=
                                              {})[value] = Number(raw)
                                        })
                                      }}
                                    />
                                  </label>
                                </div>
                              ))}
                            </div>
                          </div>
                        )
                      })}
                    </CollapsibleContent>
                  </Collapsible>
                )
              })}
            {quota &&
              [
                ...new Set([
                  ...Object.keys(quota.allow),
                  ...Object.keys(quota.dailyLimits),
                ]),
              ].flatMap((key) => {
                const entry = roles.catalog.keys.find(
                  (item) => item.key === key
                )
                const existing = [
                  ...new Set([
                    ...(quota.allow[key] || []),
                    ...Object.keys(quota.dailyLimits[key] || {}),
                  ]),
                ]
                const retired = existing.filter(
                  (value) => !entry?.values.map(String).includes(value)
                )
                if (entry && !retired.length) return []
                return [
                  <div
                    key={key}
                    className='space-y-2 rounded-md border p-3 text-sm'
                  >
                    <div className='font-medium'>
                      {key} ·{' '}
                      {entry ? '目录中已停用的取值' : '目录中已移除的维度'}
                    </div>
                    <p className='text-muted-foreground'>现有配置保留</p>
                    <div className='text-muted-foreground'>
                      {retired.join('、')}
                    </div>
                    <Button
                      size='sm'
                      variant='outline'
                      disabled={quotaDisabled}
                      onClick={() =>
                        onQuotaChange((next) => {
                          if (!entry) {
                            delete next.allow[key]
                            delete next.dailyLimits[key]
                            return
                          }
                          if (next.allow[key])
                            next.allow[key] = next.allow[key]!.filter(
                              (value) => !retired.includes(value)
                            )
                          if (next.dailyLimits[key]) {
                            for (const value of retired)
                              delete next.dailyLimits[key][value]
                            if (!Object.keys(next.dailyLimits[key]).length)
                              delete next.dailyLimits[key]
                          }
                        })
                      }
                    >
                      移除旧配置
                    </Button>
                  </div>,
                ]
              })}
            {quota && (
              <label className='grid gap-2 text-sm'>
                每日配额重置时区
                <Input
                  placeholder='Asia/Shanghai'
                  value={quota.resetTimezone || ''}
                  disabled={quotaDisabled}
                  onChange={(event) =>
                    onQuotaChange((next) => {
                      if (event.target.value.trim())
                        next.resetTimezone = event.target.value
                      else delete next.resetTimezone
                    })
                  }
                />
                <span className='text-xs text-muted-foreground'>
                  {sourceLabel(role.entitlementSources.resetTimezoneSource)}
                </span>
              </label>
            )}
          </TabsContent>
        </Tabs>
    </div>
  )
}
