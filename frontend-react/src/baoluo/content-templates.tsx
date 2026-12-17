import { useMemo, useState } from 'react'
import { go, useParams } from '@/baoluo/core'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type {
  ProductTemplateNamesReport,
  ProductTemplateUsage,
  ProductTemplateUsageReport,
} from '../../../frontend/src/types'
import { dateTime, useRead } from './content-data'
import { ContentHead, Empty, GridTable, Metrics, Notice } from './content-ui'

function useTemplateReports() {
  const usage = useRead<ProductTemplateUsageReport>(
    '/api/baoluo/product-template-usage'
  )
  const names = useRead<ProductTemplateNamesReport>(
    '/api/baoluo/product-template-names'
  )
  const overrides = useMemo(
    () =>
      new Map(
        (names.data?.shelves || []).flatMap((s) =>
          s.templates
            .filter((t) => !!t.name)
            .map((t) => [t.workflowId, t.name!] as const)
        )
      ),
    [names.data]
  )
  const shown = (row: ProductTemplateUsage) =>
    overrides.get(row.workflowId) || row.name
  const refresh = () => {
    usage.refresh()
    names.refresh()
  }
  return { usage, names, shown, refresh }
}
const release = (r: ProductTemplateUsage['release']) =>
  r === 'stable' ? '正式' : r === 'beta' ? 'Beta 实验' : '—'
function ReportWarnings({
  usage,
  names,
}: {
  usage: ReturnType<typeof useTemplateReports>['usage']
  names: ReturnType<typeof useTemplateReports>['names']
}) {
  return (
    <>
      {usage.error && <Notice error>使用统计读取失败 · {usage.error}</Notice>}
      {names.error && (
        <Notice error>
          模板名称读取失败 · {names.error}。暂时显示目录名称。
        </Notice>
      )}
      {usage.data?.catalogError && (
        <Notice error>模板目录读取失败 · {usage.data.catalogError}</Notice>
      )}
      {usage.data?.metadataError && (
        <Notice error>创建者信息读取失败 · {usage.data.metadataError}</Notice>
      )}
      {names.data?.catalogError && (
        <Notice error>名称目录读取失败 · {names.data.catalogError}</Notice>
      )}
      {usage.data?.tenants
        .filter((t) => t.error)
        .map((t) => (
          <Notice key={t.user} error>
            {t.displayName || t.user} · {t.error}。该租户未计入统计。
          </Notice>
        ))}
    </>
  )
}
export function TemplatesContent() {
  const { usage, names, shown, refresh } = useTemplateReports()
  const [search, setSearch] = useState('')
  const [tenant, setTenant] = useState('')
  const [status, setStatus] = useState('all')
  const [version, setVersion] = useState('all')
  const [selected, setSelected] = useState<string | null>(null)
  const scoped = (usage.data?.templates || [])
    .filter((r) => version === 'all' || r.release === version)
    .map((r) => {
      if (!tenant) return r
      const u = r.tenants.find((t) => t.user === tenant)
      return {
        ...r,
        useCount: u?.useCount || 0,
        tenantCount: u ? 1 : 0,
        firstUsedAt: u?.firstUsedAt ?? null,
        lastUsedAt: u?.lastUsedAt ?? null,
        tenants: u ? [u] : [],
      }
    })
  const rows = scoped
    .filter(
      (r) =>
        (!search.trim() ||
          [shown(r), r.name, r.workflowId, r.brand, r.category].some((v) =>
            (v || '').toLowerCase().includes(search.trim().toLowerCase())
          )) &&
        (status === 'all' ||
          (status === 'used'
            ? r.useCount > 0
            : r.useCount === 0 && r.available === true))
    )
    .sort((a, b) => b.useCount - a.useCount)
  const current = scoped.find((r) => r.workflowId === selected)
  return (
    <>
      <ContentHead
        title='商品模板统计'
        description='查看模板使用次数、租户分布和创建者。'
        refresh={refresh}
        loading={usage.loading || names.loading}
      />
      <ReportWarnings usage={usage} names={names} />
      <Notice>
        实际启动详情图生成计 1 次，生成失败也计入。预览、仅主图或
        SKU、自动重试不计数。历史使用量未回填。
      </Notice>
      {usage.loading && <Empty>正在读取模板使用记录…</Empty>}
      {usage.data && (
        <>
          <Metrics
            items={[
              ['累计使用次数', scoped.reduce((n, r) => n + r.useCount, 0)],
              ['使用过的模板', scoped.filter((r) => r.useCount > 0).length],
              [
                '零次使用模板',
                scoped.filter((r) => r.available === true && !r.useCount)
                  .length,
              ],
              [
                '使用租户数',
                new Set(scoped.flatMap((r) => r.tenants.map((t) => t.user)))
                  .size,
              ],
            ]}
          />
          <div className='rounded-lg border p-4'>
            <div className='mb-4 flex flex-wrap gap-2'>
              <Input
                className='min-w-44 flex-1'
                placeholder='搜索模板名称、ID、品牌或品类'
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select
                aria-label='租户'
                className='rounded-md border bg-background px-3 text-sm'
                value={tenant}
                onChange={(e) => setTenant(e.target.value)}
              >
                <option value=''>全部租户</option>
                {usage.data.tenants.map((t) => (
                  <option key={t.user} value={t.user}>
                    {t.displayName || t.user}
                  </option>
                ))}
              </select>
              <select
                aria-label='使用状态'
                className='rounded-md border bg-background px-3 text-sm'
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              >
                <option value='all'>全部使用状态</option>
                <option value='used'>使用过</option>
                <option value='unused'>零次使用</option>
              </select>
              <select
                aria-label='模板版本'
                className='rounded-md border bg-background px-3 text-sm'
                value={version}
                onChange={(e) => setVersion(e.target.value)}
              >
                <option value='all'>全部版本</option>
                <option value='stable'>正式</option>
                <option value='beta'>Beta 实验</option>
              </select>
            </div>
            <GridTable
              headers={[
                '模板',
                '品牌 / 品类',
                '版本',
                '创建者',
                '使用次数',
                '租户数',
                '最近使用',
                '详情',
              ]}
              rows={rows.map((r) => [
                <div>
                  <b>{shown(r)}</b>
                  <div className='text-xs text-muted-foreground'>
                    {r.workflowId}
                  </div>
                </div>,
                [r.brand, r.category].filter(Boolean).join(' / ') || '—',
                release(r.release),
                r.creator || '—',
                r.useCount,
                r.tenantCount,
                dateTime(r.lastUsedAt),
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setSelected(r.workflowId)}
                >
                  查看
                </Button>,
              ])}
            />
            <p className='mt-3 text-xs text-muted-foreground'>
              共 {rows.length} 个模板 · 更新于{' '}
              {dateTime(usage.data.generatedAt)}
            </p>
          </div>
          <section className='mt-5 rounded-lg border p-4'>
            <h2 className='mb-2 font-semibold'>图片灵感模板</h2>
            <p className='mb-3 text-sm text-muted-foreground'>
              按租户和模板统计实际图片生成次数。
            </p>
            {usage.data.imageInspirations
              .filter((t) => (!tenant || t.user === tenant) && t.error)
              .map((t) => (
                <Notice key={t.user} error>
                  {t.displayName || t.user} · {t.error}
                </Notice>
              ))}
            <GridTable
              headers={['租户', '模板', '来源', '使用次数', '最近记录']}
              rows={usage.data.imageInspirations
                .filter((t) => !tenant || t.user === tenant)
                .flatMap((t) =>
                  t.entries.map((r) => [
                    t.displayName || t.user,
                    r.name || r.id,
                    r.origin === 'builtin' ? '内置' : '自存',
                    r.count,
                    dateTime(r.updatedAt),
                  ])
                )}
            />
          </section>
        </>
      )}
      <Dialog
        open={!!current}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-2xl'>
          <DialogHeader>
            <DialogTitle>模板使用明细</DialogTitle>
            <DialogDescription>
              {current && shown(current)} · {current?.workflowId}
            </DialogDescription>
          </DialogHeader>
          {current && (
            <>
              <GridTable
                headers={['项目', '内容']}
                rows={[
                  ['版本', release(current.release)],
                  ['创建者', current.creator || '—'],
                  ['累计使用', `${current.useCount} 次`],
                  ['首次使用', dateTime(current.firstUsedAt)],
                  ['最近使用', dateTime(current.lastUsedAt)],
                ]}
              />
              <Button
                variant='outline'
                onClick={() =>
                  go(
                    '/content/template-names?workflow=' +
                      encodeURIComponent(current.workflowId)
                  )
                }
              >
                查看名称与创建者
              </Button>
              <GridTable
                headers={['租户', '使用次数', '最近使用']}
                rows={current.tenants.map((t) => [
                  t.displayName || t.user,
                  t.useCount,
                  dateTime(t.lastUsedAt),
                ])}
              />
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

export function TemplateNamesContent() {
  const { usage, names, refresh } = useTemplateReports()
  const params = useParams()
  const focus = params.get('workflow') || ''
  const [search, setSearch] = useState('')
  const usageById = new Map(
    (usage.data?.templates || []).map((t) => [t.workflowId, t])
  )
  const shelves = (names.data?.shelves || [])
    .map((s) => ({
      ...s,
      templates: s.templates.filter(
        (t) =>
          (!focus || t.workflowId === focus) &&
          (!search.trim() ||
            [
              t.name || '',
              t.original,
              t.workflowId,
              usageById.get(t.workflowId)?.creator || '',
            ].some((v) =>
              v.toLowerCase().includes(search.trim().toLowerCase())
            ))
      ),
    }))
    .filter((s) => s.templates.length)
  const orphan =
    focus &&
    !shelves.some((s) => s.templates.some((t) => t.workflowId === focus))
      ? usageById.get(focus)
      : undefined
  return (
    <>
      <ContentHead
        title='模板名称'
        description='浏览模板组、名称和创建者。'
        refresh={refresh}
        loading={usage.loading || names.loading}
      />
      <ReportWarnings usage={usage} names={names} />
      {focus ? (
        <div className='mb-4 flex items-center gap-3'>
          <span className='text-sm text-muted-foreground'>
            已定位到 {focus}
          </span>
          <Button
            size='sm'
            variant='outline'
            onClick={() => go('/content/template-names')}
          >
            查看全部
          </Button>
        </div>
      ) : (
        <Input
          className='mb-4 max-w-md'
          placeholder='搜索名称、ID 或创建者'
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {names.loading && <Empty>正在读取模板名称…</Empty>}
      {names.data && !shelves.length && !orphan && (
        <Empty>{focus ? '没有找到该模板' : '没有符合条件的模板'}</Empty>
      )}
      {orphan && (
        <Notice>
          该模板不在当前名称目录中 · {orphan.name || orphan.workflowId} · 创建者{' '}
          {orphan.creator || '—'}
        </Notice>
      )}
      {shelves.map((s) => (
        <section key={s.key} className='mb-4 rounded-lg border p-4'>
          <div className='mb-3 flex items-center gap-2'>
            <h2 className='font-semibold'>{s.name || s.original}</h2>
            <Badge variant='outline'>模板组</Badge>
          </div>
          <GridTable
            headers={['模板名称', '原名', '创建者']}
            rows={s.templates.map((t) => [
              <div>
                <b>{t.name || t.original}</b>
                <div className='text-xs text-muted-foreground'>
                  {t.workflowId}
                </div>
              </div>,
              t.original,
              usageById.get(t.workflowId)?.creator || '—',
            ])}
          />
        </section>
      ))}
    </>
  )
}
