import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { go, send, setParams, useParams } from '@/baoluo/core'
import { Button } from '@/components/ui/button'
import { DataPagination } from '@/components/data-pagination'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useClientPagination } from '@/hooks/use-client-pagination'
import { useMinWidth } from '@/hooks/use-min-width'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { StatusTag } from '@/components/status-tag'
import type {
  ProductTemplateNamesReport,
  ProductTemplateUsage,
  ProductTemplateUsageReport,
  ShelfNameRow,
  TemplateNameRow,
} from '../../../shared/baoluo/types'
import { dateTime, useRead } from './content-data'
import { Panel } from '@/components/panel'
import { ContentHead, Empty, GridTable, Metrics, Notice } from './content-ui'
import {
  catalogStatusLabel,
  catalogStatusTone,
  filterCatalogRows,
  scopeTemplatesForTenant,
  tenantCatalogActive,
  unrecordedTenantCount,
  type CatalogView,
} from './content-templates-logic'
import {
  MAX_CREATOR,
  MAX_TEMPLATE_NAME,
  creatorBlockReason,
  creatorEditBlocked,
  creatorPayload,
  validateCreator,
  validateDisplayName,
} from './content-template-names-logic'
import {
  creatorEditorSurface,
  groupConsecutive,
  normalizeSavedInlineDraft,
  pickVisibleSelection,
  productCatalogShowsWorkflowId,
  productViewParam,
  readProductView,
  resolveInlineEditorTarget,
  resolveShelfKey,
  templateEditorDirty,
} from './content-split-logic'
import { paneItemClass, paneSticky } from './split-layout'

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
const shortDate = (value?: number | string | null) => {
  if (value === undefined || value === null || value === '') return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleDateString('zh-CN')
}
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

function TemplateDetail({
  current,
  shown,
}: {
  current: ProductTemplateUsage
  shown: (row: ProductTemplateUsage) => string
}) {
  return (
    <div className='space-y-3'>
      <div>
        <div className='text-base font-semibold'>{shown(current)}</div>
        <div className='text-xs text-muted-foreground'>{current.workflowId}</div>
        {shown(current) !== current.name && (
          <div className='text-xs text-muted-foreground'>
            目录名：{current.name}
          </div>
        )}
      </div>
      <dl className='divide-y text-sm'>
        {[
          ['版本', release(current.release)],
          ['创建者', current.creator || '—'],
          ['累计使用', `${current.useCount} 次`],
          ['首次使用', dateTime(current.firstUsedAt)],
          ['最近使用', dateTime(current.lastUsedAt)],
          ['目录状态', catalogStatusLabel(current.available)],
        ].map(([label, value]) => (
          <div key={label} className='flex justify-between gap-3 py-2'>
            <dt className='text-muted-foreground'>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div>
        <h3 className='mb-2 text-sm font-semibold'>租户使用</h3>
        <div
          className={
            current.tenants.length > 8 ? 'max-h-72 overflow-y-auto' : ''
          }
        >
          <GridTable
            headers={['租户', '使用次数', '最近使用']}
            rows={current.tenants.map((t) => [
              t.displayName || t.user,
              t.useCount,
              dateTime(t.lastUsedAt),
            ])}
          />
        </div>
      </div>
      <Button
        variant='outline'
        size='sm'
        onClick={() =>
          go(
            '/content/template-names?workflow=' +
              encodeURIComponent(current.workflowId)
          )
        }
      >
        改名
      </Button>
    </div>
  )
}

export function TemplatesContent() {
  const { usage, names, shown, refresh } = useTemplateReports()
  const params = useParams()
  const wide = useMinWidth(1024)
  const view = readProductView(params.get('view'))
  const [search, setSearch] = useState('')
  const [tenant, setTenant] = useState('')
  const [status, setStatus] = useState('all')
  const [version, setVersion] = useState('all')
  const [catalogView, setCatalogView] = useState<CatalogView>('used')
  const [selected, setSelected] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const usedTab = tenantCatalogActive(tenant, catalogView)
  const scoped = filterCatalogRows(
    scopeTemplatesForTenant(
      (usage.data?.templates || []).filter(
        (r) => version === 'all' || r.release === version
      ),
      tenant
    ),
    { tenant, catalogView }
  )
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
  const unrecorded = unrecordedTenantCount(usage.data?.tenants || [], tenant)
  const pager = useClientPagination(rows, {
    resetKey: [search, tenant, status, version, catalogView].join('|'),
  })
  const inspirationRows = (usage.data?.imageInspirations || [])
    .filter((t) => !tenant || t.user === tenant)
    .flatMap((t) =>
      t.entries.map((r) => ({
        tenant: t.displayName || t.user,
        name: r.name || r.id,
        origin: r.origin === 'builtin' ? '内置' : '自存',
        count: r.count,
        updatedAt: r.updatedAt,
      }))
    )
  const inspirationPager = useClientPagination(inspirationRows, {
    resetKey: tenant,
  })
  const pageIds = pager.pageRows.map((row) => row.workflowId)
  if (wide && view === 'catalog') {
    const next = pickVisibleSelection(pageIds, selected)
    if (next !== selected) setSelected(next)
  }

  return (
    <>
      <ContentHead
        title='商品模板'
        refresh={refresh}
        loading={usage.loading || names.loading}
      />
      <ReportWarnings usage={usage} names={names} />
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
          <Tabs
            className='mb-4'
            value={view}
            onValueChange={(value) =>
              setParams({ view: productViewParam(readProductView(value)) })
            }
          >
            <TabsList>
              <TabsTrigger value='catalog'>商品模板</TabsTrigger>
              <TabsTrigger value='inspiration'>图片灵感模板</TabsTrigger>
            </TabsList>
          </Tabs>
          {view === 'catalog' ? (
            <div className='grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]'>
              <Panel className='overflow-hidden'>
                <div className='flex flex-wrap gap-2 border-b border-border px-4 py-3'>
                  <Input
                    className='min-w-44 flex-1'
                    placeholder='搜索模板名称、ID、品牌或品类'
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <select
                    aria-label='租户'
                    className='rounded-md border border-input bg-input-bg px-3 text-sm'
                    value={tenant}
                    onChange={(e) => {
                      setTenant(e.target.value)
                      if (e.target.value) setCatalogView('used')
                      if (e.target.value && status === 'unused')
                        setStatus('all')
                    }}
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
                    className='rounded-md border border-input bg-input-bg px-3 text-sm'
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                  >
                    <option value='all'>全部使用状态</option>
                    <option value='used'>使用过</option>
                    <option value='unused' disabled={usedTab}>
                      零次使用
                    </option>
                  </select>
                  <select
                    aria-label='模板版本'
                    className='rounded-md border border-input bg-input-bg px-3 text-sm'
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                  >
                    <option value='all'>全部版本</option>
                    <option value='stable'>正式</option>
                    <option value='beta'>Beta 实验</option>
                  </select>
                </div>
                {tenant && (
                  <div className='space-y-2 px-4 pt-3'>
                    <div className='flex flex-wrap gap-2'>
                      <Button
                        size='sm'
                        variant={catalogView === 'used' ? 'default' : 'outline'}
                        onClick={() => {
                          setCatalogView('used')
                          if (status === 'unused') setStatus('all')
                        }}
                      >
                        该租户用过
                      </Button>
                      <Button
                        size='sm'
                        variant={catalogView === 'all' ? 'default' : 'outline'}
                        onClick={() => setCatalogView('all')}
                      >
                        全目录对照
                      </Button>
                    </div>
                  </div>
                )}
                <div className='px-4 pt-3 pb-4'>
                  {!pager.pageRows.length ? (
                    <Empty>没有符合条件的记录</Empty>
                  ) : (
                    <div className='overflow-x-auto'>
                      <table className='w-full text-left text-sm'>
                        <thead>
                          <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
                            {[
                              '模板',
                              '品牌 / 品类',
                              '版本',
                              <span
                                key='use'
                                className='inline-flex items-center gap-1'
                              >
                                使用次数
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <button
                                      type='button'
                                      className='inline-flex size-4 items-center justify-center rounded-full border text-[10px]'
                                      aria-label='使用次数说明'
                                    >
                                      ?
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    详情图生成计 1 次（含失败）
                                  </TooltipContent>
                                </Tooltip>
                              </span>,
                              '租户数',
                              '最近使用',
                              '目录状态',
                              ...(!wide ? ['详情'] : []),
                            ].map((header, index, headers) => (
                              <th
                                key={index}
                                className={
                                  'bg-surface-sunken px-1.5 py-2 font-medium whitespace-nowrap' +
                                  (wide && index === headers.length - 1
                                    ? ' sticky right-0 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.18)]'
                                    : '')
                                }
                              >
                                {header}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {pager.pageRows.map((r) => {
                            const active = selected === r.workflowId
                            return (
                              <tr
                                key={r.workflowId}
                                tabIndex={0}
                                className={
                                  'cursor-pointer border-b last:border-0 ' +
                                  (active
                                    ? 'bg-selected'
                                    : 'hover:bg-accent')
                                }
                                onClick={() => {
                                  setSelected(r.workflowId)
                                  if (!wide) setDetailOpen(true)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    setSelected(r.workflowId)
                                    if (!wide) setDetailOpen(true)
                                  }
                                }}
                              >
                                <td className='px-1.5 py-2 whitespace-nowrap'>
                                  <div className='flex min-w-0 items-center gap-1'>
                                    <span className='font-medium'>
                                      {shown(r)}
                                    </span>
                                    {shown(r) !== r.name && (
                                      <span className='text-xs text-muted-foreground'>
                                        已改名
                                      </span>
                                    )}
                                    {productCatalogShowsWorkflowId() && (
                                      <span className='max-w-20 truncate text-xs text-muted-foreground'>
                                        {r.workflowId}
                                      </span>
                                    )}
                                    <Button
                                      size='sm'
                                      variant='ghost'
                                      className='h-7 px-1'
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        go(
                                          '/content/template-names?workflow=' +
                                            encodeURIComponent(r.workflowId)
                                        )
                                      }}
                                    >
                                      改名
                                    </Button>
                                  </div>
                                </td>
                                <td className='max-w-24 truncate px-1.5 py-2 whitespace-nowrap'>
                                  {[r.brand, r.category]
                                    .filter(Boolean)
                                    .join(' / ') || '—'}
                                </td>
                                <td className='px-1.5 py-2 whitespace-nowrap'>
                                  {release(r.release)}
                                </td>
                                <td className='px-1.5 py-2 tabular-nums'>
                                  {r.useCount}
                                </td>
                                <td className='px-1.5 py-2 tabular-nums'>
                                  {r.tenantCount}
                                </td>
                                <td className='px-1.5 py-2 text-xs whitespace-nowrap'>
                                  {shortDate(r.lastUsedAt)}
                                </td>
                                <td
                                  className={
                                    'px-1.5 py-2 whitespace-nowrap' +
                                    (wide
                                      ? ' sticky right-0 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.18)] ' +
                                        (active ? 'bg-selected' : 'bg-card')
                                      : '')
                                  }
                                >
                                  <StatusTag
                                    tone={catalogStatusTone(r.available)}
                                  >
                                    {catalogStatusLabel(r.available)}
                                  </StatusTag>
                                </td>
                                {!wide && (
                                  <td
                                    className={
                                      'sticky right-0 px-1.5 py-2 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.18)] ' +
                                      (active ? 'bg-selected' : 'bg-card')
                                    }
                                  >
                                    <Button
                                      size='sm'
                                      variant='ghost'
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        setSelected(r.workflowId)
                                        setDetailOpen(true)
                                      }}
                                    >
                                      查看
                                    </Button>
                                  </td>
                                )}
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <div className='mt-3 space-y-2'>
                    <DataPagination
                      total={pager.total}
                      page={pager.page}
                      pageSize={pager.pageSize}
                      onPageChange={pager.setPage}
                      onPageSizeChange={pager.setPageSize}
                    />
                    <p className='text-xs text-muted-foreground'>
                      更新于 {dateTime(usage.data.generatedAt)}
                      {unrecorded
                        ? ` · ${unrecorded} 个租户暂无采集记录`
                        : ''}
                    </p>
                  </div>
                </div>
              </Panel>
              <Panel className={'hidden p-4 lg:block ' + paneSticky}>
                {current ? (
                  <TemplateDetail current={current} shown={shown} />
                ) : (
                  <Empty>没有符合条件的模板</Empty>
                )}
              </Panel>
            </div>
          ) : (
            <Panel className='p-4'>
              {usage.data.imageInspirations
                .filter((t) => (!tenant || t.user === tenant) && t.error)
                .map((t) => (
                  <Notice key={t.user} error>
                    {t.displayName || t.user} · {t.error}
                  </Notice>
                ))}
              <div className='mb-3 flex flex-wrap gap-2'>
                <select
                  aria-label='租户'
                  className='rounded-md border border-input bg-input-bg px-3 text-sm'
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
              </div>
              <GridTable
                headers={['租户', '模板', '来源', '使用次数', '最近记录']}
                rows={inspirationPager.pageRows.map((r) => [
                  r.tenant,
                  r.name,
                  r.origin,
                  r.count,
                  dateTime(r.updatedAt),
                ])}
              />
              <div className='mt-3'>
                <DataPagination
                  total={inspirationPager.total}
                  page={inspirationPager.page}
                  pageSize={inspirationPager.pageSize}
                  onPageChange={inspirationPager.setPage}
                  onPageSizeChange={inspirationPager.setPageSize}
                />
              </div>
            </Panel>
          )}
        </>
      )}
      <Dialog
        open={detailOpen && !wide && view === 'catalog'}
        onOpenChange={(open) => {
          if (!open) setDetailOpen(false)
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
  const wide = useMinWidth(1024)
  const xl = useMinWidth(1280)
  const focus = params.get('workflow') || ''
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<{
    kind: 'shelf' | 'template'
    path: string
    original: string
  } | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState('')
  const [creatorTarget, setCreatorTarget] = useState<{
    workflowId: string
    label: string
  } | null>(null)
  const [creatorDraft, setCreatorDraft] = useState('')
  const [creatorError, setCreatorError] = useState('')
  const [inlineId, setInlineId] = useState<string | null>(null)
  const [inlineName, setInlineName] = useState('')
  const [inlineCreator, setInlineCreator] = useState('')
  const [inlineNameError, setInlineNameError] = useState('')
  const [inlineCreatorError, setInlineCreatorError] = useState('')
  const [pendingAction, setPendingAction] = useState<null | (() => void)>(null)
  const [loadedInlineId, setLoadedInlineId] = useState<string | null>(null)
  const [seenFocus, setSeenFocus] = useState('')
  const usageById = new Map(
    (usage.data?.templates || []).map((t) => [t.workflowId, t])
  )
  const creatorBlocked = creatorEditBlocked({
    usageReady: !!usage.data,
    usageError: usage.error,
    metadataError: usage.data?.metadataError,
  })
  const blockReason = creatorBlockReason({
    usageReady: !!usage.data,
    usageError: usage.error,
    metadataError: usage.data?.metadataError,
  })
  const allShelves = names.data?.shelves || []
  const matchTemplate = (t: TemplateNameRow) =>
    (!focus || t.workflowId === focus) &&
    (!search.trim() ||
      [
        t.name || '',
        t.original,
        t.workflowId,
        usageById.get(t.workflowId)?.creator || '',
      ].some((v) => v.toLowerCase().includes(search.trim().toLowerCase())))
  const shelfCounts = allShelves.map((shelf) => ({
    shelf,
    count: shelf.templates.filter(matchTemplate).length,
  }))
  const totalCount = shelfCounts.reduce((n, item) => n + item.count, 0)
  const focusOwnerKey =
    focus
      ? allShelves.find((shelf) =>
          shelf.templates.some((template) => template.workflowId === focus)
        )?.key || ''
      : ''
  const shelfKey = resolveShelfKey(
    allShelves.map((shelf) => shelf.key),
    params.get('shelf') || focusOwnerKey
  )
  const shelves = allShelves
    .map((s) => ({
      ...s,
      templates: s.templates.filter(matchTemplate),
    }))
    .filter((s) => s.templates.length)
    .filter((s) => !shelfKey || s.key === shelfKey)
  const orphan =
    focus &&
    !allShelves.some((s) => s.templates.some((t) => t.workflowId === focus))
      ? usageById.get(focus)
      : undefined
  const nameRows = shelves.flatMap((shelf) =>
    shelf.templates.map((template) => ({ shelf, template }))
  )
  const namePager = useClientPagination(nameRows, {
    resetKey: `${search}|${focus}|${shelfKey}`,
  })
  const groupedRows = groupConsecutive(namePager.pageRows, (row) => row.shelf.key)
  const selectedShelf = allShelves.find((shelf) => shelf.key === shelfKey)
  const catalogIds = allShelves.flatMap((shelf) =>
    shelf.templates.map((template) => template.workflowId)
  )
  const inlineTemplate = allShelves
    .flatMap((shelf) => shelf.templates)
    .find((template) => template.workflowId === inlineId)
  const inlineKind = resolveInlineEditorTarget(
    catalogIds,
    [...usageById.keys()],
    inlineId
  )
  const inlineOrphan =
    inlineKind === 'orphan' && inlineId ? usageById.get(inlineId) : undefined
  const inlineLoadKey = inlineTemplate
    ? 'catalog:' + inlineTemplate.workflowId
    : inlineOrphan
      ? 'orphan:' + inlineOrphan.workflowId
      : inlineId
        ? 'missing:' + inlineId
        : ''
  const currentInlineName = inlineTemplate
    ? inlineTemplate.name ?? inlineTemplate.original
    : ''
  const currentInlineCreator = inlineId
    ? usageById.get(inlineId)?.creator || ''
    : ''
  const inlineDirty =
    inlineKind === 'catalog'
      ? !!inlineTemplate &&
        templateEditorDirty({
          nameDraft: inlineName,
          creatorDraft: inlineCreator,
          currentName: currentInlineName,
          currentCreator: currentInlineCreator,
        })
      : inlineKind === 'orphan' && inlineCreator !== currentInlineCreator
  const shelfPath = (shelf: ShelfNameRow) =>
    `/api/baoluo/product-template-names/shelves/${encodeURIComponent(shelf.brandId)}/${encodeURIComponent(shelf.categoryId)}`
  const templatePath = (row: TemplateNameRow) =>
    `/api/baoluo/product-template-names/templates/${encodeURIComponent(row.workflowId)}`

  if (focus !== seenFocus) {
    setSeenFocus(focus)
    if (focus) setInlineId(focus)
  }
  if (inlineLoadKey !== loadedInlineId) {
    setLoadedInlineId(inlineLoadKey)
    if (inlineTemplate) {
      setInlineName(inlineTemplate.name ?? inlineTemplate.original)
      setInlineCreator(usageById.get(inlineTemplate.workflowId)?.creator || '')
      setInlineNameError('')
      setInlineCreatorError('')
    } else if (inlineOrphan) {
      setInlineName('')
      setInlineCreator(inlineOrphan.creator || '')
      setInlineNameError('')
      setInlineCreatorError('')
    } else {
      setInlineName('')
      setInlineCreator('')
      setInlineNameError('')
      setInlineCreatorError('')
    }
  }

  function guard(action: () => void) {
    if (xl && inlineDirty) {
      setPendingAction(() => action)
      return
    }
    action()
  }

  function selectInline(workflowId: string) {
    if (workflowId === inlineId) return
    guard(() => setInlineId(workflowId))
  }

  function chooseShelf(next: string) {
    guard(() => {
      setParams({ shelf: next })
      setInlineId(null)
    })
  }

  function openShelf(shelf: ShelfNameRow) {
    setCreatorTarget(null)
    setEditing({ kind: 'shelf', path: shelfPath(shelf), original: shelf.original })
    setDraft(shelf.name ?? shelf.original)
    setEditError('')
  }
  function openTemplate(row: TemplateNameRow) {
    if (xl) {
      selectInline(row.workflowId)
      return
    }
    setCreatorTarget(null)
    setEditing({
      kind: 'template',
      path: templatePath(row),
      original: row.original,
    })
    setDraft(row.name ?? row.original)
    setEditError('')
  }
  function openCreator(workflowId: string, label: string) {
    if (creatorBlocked) return
    if (creatorEditorSurface(xl) === 'inline') {
      selectInline(workflowId)
      return
    }
    setEditing(null)
    setCreatorTarget({ workflowId, label })
    setCreatorDraft(usageById.get(workflowId)?.creator || '')
    setCreatorError('')
  }
  async function saveName(path: string, name: string | null, done: string) {
    setSaving(true)
    setEditError('')
    try {
      await send('PUT', path, { name })
      toast.success(done)
      setEditing(null)
      if (inlineTemplate && path === templatePath(inlineTemplate))
        setInlineName(name ?? inlineTemplate.original)
      refresh()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '保存失败'
      setEditError(message)
      if (name === null) toast.error('恢复默认失败 · ' + message)
      refresh()
    } finally {
      setSaving(false)
    }
  }
  async function confirmName() {
    if (!editing) return
    const checked = validateDisplayName(draft, editing.original)
    if (checked.error) {
      setEditError(checked.error)
      return
    }
    await saveName(
      editing.path,
      checked.name,
      checked.name ? '已保存，工作台刷新模板列表后生效' : '已恢复为原名'
    )
  }
  async function saveCreator() {
    if (!creatorTarget || creatorBlocked) return
    const problem = validateCreator(creatorDraft)
    if (problem) {
      setCreatorError(problem)
      return
    }
    setSaving(true)
    setCreatorError('')
    try {
      await send(
        'PUT',
        '/api/baoluo/product-template-usage/' +
          encodeURIComponent(creatorTarget.workflowId) +
          '/creator',
        { creator: creatorPayload(creatorDraft) }
      )
      toast.success('已保存创建者')
      setCreatorTarget(null)
      refresh()
    } catch (cause) {
      setCreatorError(cause instanceof Error ? cause.message : '创建者保存失败')
      refresh()
    } finally {
      setSaving(false)
    }
  }
  async function saveInline() {
    const workflowId = inlineTemplate?.workflowId || inlineOrphan?.workflowId
    if (!workflowId) return
    const nameChanged =
      !!inlineTemplate && inlineName !== currentInlineName
    const creatorChanged =
      !creatorBlocked &&
      creatorPayload(inlineCreator) !== creatorPayload(currentInlineCreator)
    if (!nameChanged && !creatorChanged) return
    if (nameChanged && inlineTemplate) {
      const checked = validateDisplayName(inlineName, inlineTemplate.original)
      if (checked.error) {
        setInlineNameError(checked.error)
        return
      }
    }
    if (creatorChanged) {
      const problem = validateCreator(inlineCreator)
      if (problem) {
        setInlineCreatorError(problem)
        return
      }
    }
    setSaving(true)
    setInlineNameError('')
    setInlineCreatorError('')
    let nameOk = true
    let creatorOk = true
    let savedName: string | null = inlineTemplate
      ? inlineTemplate.name ?? inlineTemplate.original
      : null
    if (nameChanged && inlineTemplate) {
      const checked = validateDisplayName(inlineName, inlineTemplate.original)
      try {
        await send('PUT', templatePath(inlineTemplate), { name: checked.name })
        savedName = checked.name
        toast.success(
          checked.name ? '已保存，工作台刷新模板列表后生效' : '已恢复为原名'
        )
      } catch (cause) {
        nameOk = false
        setInlineNameError(cause instanceof Error ? cause.message : '保存失败')
      }
    }
    if (creatorChanged) {
      try {
        await send(
          'PUT',
          '/api/baoluo/product-template-usage/' +
            encodeURIComponent(workflowId) +
            '/creator',
          { creator: creatorPayload(inlineCreator) }
        )
        toast.success('已保存创建者')
      } catch (cause) {
        creatorOk = false
        setInlineCreatorError(
          cause instanceof Error ? cause.message : '创建者保存失败'
        )
      }
    }
    const normalized = normalizeSavedInlineDraft({
      nameDraft: inlineName,
      creatorDraft: inlineCreator,
      originalName: inlineTemplate?.original || '',
      nameSaved: nameChanged && nameOk,
      creatorSaved: creatorChanged && creatorOk,
      savedName,
    })
    setInlineName(normalized.nameDraft)
    setInlineCreator(normalized.creatorDraft)
    if (nameOk || creatorOk) refresh()
    setSaving(false)
  }

  const showAll = !shelfKey
  const tableHeaders = [
    '模板名称',
    ...(showAll ? ['所属组'] : []),
    '原名',
    '创建者',
    ...(!xl ? ['操作'] : []),
  ]

  return (
    <>
      <ContentHead
        title='模板名称'
        refresh={refresh}
        loading={usage.loading || names.loading}
      />
      <ReportWarnings usage={usage} names={names} />
      {creatorBlocked && blockReason && (
        <Notice error>暂时不能编辑创建者 · {blockReason}</Notice>
      )}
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
      ) : null}
      {names.loading && <Empty>正在读取模板名称…</Empty>}
      {orphan && (
        <Panel className='mb-4 p-4'>
          <Notice>
            该模板不在当前名称目录中 · {orphan.name || orphan.workflowId} ·
            不能改显示名，仍可编辑创建者。
          </Notice>
          <div className='flex flex-wrap items-center gap-2 text-sm'>
            <span>创建者 {orphan.creator || '—'}</span>
            <Button
              size='sm'
              variant='outline'
              disabled={creatorBlocked}
              title={blockReason || undefined}
              onClick={() =>
                openCreator(
                  orphan.workflowId,
                  orphan.name || orphan.workflowId
                )
              }
            >
              {orphan.creator ? '修改创建者' : '填写创建者'}
            </Button>
          </div>
        </Panel>
      )}
      {names.data && (
        <div
          className={
            'grid items-start gap-4 ' +
            (xl
              ? 'xl:grid-cols-[220px_minmax(0,1fr)_320px]'
              : 'lg:grid-cols-[220px_minmax(0,1fr)]')
          }
        >
          <Panel className={'hidden p-2 lg:block ' + paneSticky}>
            <div className='mb-1 px-3 py-2 text-sm font-semibold'>模板组</div>
            <button
              type='button'
              aria-pressed={!shelfKey}
              className={paneItemClass(!shelfKey)}
              onClick={() => chooseShelf('')}
            >
              <span>全部</span>
              <span className='ms-auto text-xs text-muted-foreground tabular-nums'>
                {totalCount}
              </span>
            </button>
            {shelfCounts.map(({ shelf, count }) => (
              <button
                key={shelf.key}
                type='button'
                aria-pressed={shelfKey === shelf.key}
                className={paneItemClass(shelfKey === shelf.key, count === 0)}
                onClick={() => chooseShelf(shelf.key)}
              >
                <span className='min-w-0 truncate'>
                  {shelf.name || shelf.original}
                  {shelf.name && (
                    <span className='ml-1 text-xs text-muted-foreground'>
                      已改名
                    </span>
                  )}
                </span>
                <span className='ms-auto text-xs text-muted-foreground tabular-nums'>
                  {count}
                </span>
              </button>
            ))}
          </Panel>
          <Panel className='overflow-hidden'>
            <div className='flex flex-wrap items-center gap-2 border-b border-border px-4 py-3'>
              {!wide && (
                <select
                  aria-label='模板组'
                  className='h-9 rounded-md border border-input bg-input-bg px-3 text-sm'
                  value={shelfKey}
                  onChange={(event) => chooseShelf(event.target.value)}
                >
                  <option value=''>全部</option>
                  {allShelves.map((shelf) => (
                    <option key={shelf.key} value={shelf.key}>
                      {shelf.name || shelf.original}
                    </option>
                  ))}
                </select>
              )}
              {!focus && (
                <Input
                  className='max-w-sm'
                  placeholder='搜索名称、ID 或创建者'
                  value={search}
                  onChange={(event) => {
                    const value = event.target.value
                    guard(() => setSearch(value))
                  }}
                />
              )}
              <span className='ms-auto text-sm text-muted-foreground'>
                共 {nameRows.length} 个模板
              </span>
            </div>
            {selectedShelf && (
              <div className='flex flex-wrap items-center gap-2 border-b border-border px-4 py-2'>
                <span className='text-sm font-medium'>
                  {selectedShelf.name || selectedShelf.original}
                </span>
                {selectedShelf.name && (
                  <span className='text-xs text-muted-foreground'>
                    原名：{selectedShelf.original}
                  </span>
                )}
                <div className='ms-auto flex gap-2'>
                  <Button
                    size='sm'
                    variant='outline'
                    onClick={() => openShelf(selectedShelf)}
                  >
                    改名
                  </Button>
                  {selectedShelf.name && (
                    <Button
                      size='sm'
                      variant='ghost'
                      disabled={saving}
                      onClick={() =>
                        void saveName(
                          shelfPath(selectedShelf),
                          null,
                          '已恢复为原名'
                        )
                      }
                    >
                      恢复默认
                    </Button>
                  )}
                </div>
              </div>
            )}
            {!nameRows.length && !orphan ? (
              <Empty>
                {focus ? '没有找到该模板' : '没有符合条件的模板'}
              </Empty>
            ) : nameRows.length ? (
              <div className='overflow-x-auto lg:max-h-[calc(100vh-16rem)] lg:overflow-y-auto'>
                <table className='w-full text-left text-sm'>
                  <thead>
                    <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
                      {tableHeaders.map((header) => (
                        <th
                          key={header}
                          className='sticky top-0 bg-surface-sunken px-3 py-2 font-medium whitespace-nowrap'
                        >
                          {header}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {groupedRows.flatMap((group) => {
                      const shelf = group.rows[0].shelf
                      const rows = group.rows.map(({ template: t }) => {
                        const active = inlineId === t.workflowId
                        return (
                          <tr
                            key={t.workflowId}
                            className={
                              'cursor-pointer border-b last:border-0 ' +
                              (active ? 'bg-selected' : 'hover:bg-accent')
                            }
                            onClick={() => {
                              if (xl) selectInline(t.workflowId)
                            }}
                          >
                            <td className='px-3 py-2 whitespace-nowrap'>
                              <div className='flex min-w-0 items-center gap-2'>
                                <span className='font-medium'>
                                  {t.name || t.original}
                                </span>
                                {t.name && (
                                  <span className='text-xs text-muted-foreground'>
                                    已改名
                                  </span>
                                )}
                                <span className='text-xs text-muted-foreground'>
                                  {t.workflowId}
                                </span>
                              </div>
                            </td>
                            {showAll && (
                              <td className='px-3 py-2 whitespace-nowrap'>
                                {shelf.name || shelf.original}
                              </td>
                            )}
                            <td className='px-3 py-2 whitespace-nowrap'>
                              {t.original}
                            </td>
                            <td className='px-3 py-2 whitespace-nowrap'>
                              <div className='flex items-center gap-2'>
                                <span>
                                  {usageById.get(t.workflowId)?.creator || '—'}
                                </span>
                                {!xl && (
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    disabled={creatorBlocked}
                                    title={blockReason || undefined}
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      openCreator(
                                        t.workflowId,
                                        t.name ?? t.original
                                      )
                                    }}
                                  >
                                    {usageById.get(t.workflowId)?.creator
                                      ? '修改创建者'
                                      : '填写创建者'}
                                  </Button>
                                )}
                              </div>
                            </td>
                            {!xl && (
                              <td className='px-3 py-2 whitespace-nowrap'>
                                <div className='flex gap-1'>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      openTemplate(t)
                                    }}
                                  >
                                    改名
                                  </Button>
                                  {t.name && (
                                    <Button
                                      size='sm'
                                      variant='ghost'
                                      disabled={saving}
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        void saveName(
                                          templatePath(t),
                                          null,
                                          '已恢复为原名'
                                        )
                                      }}
                                    >
                                      恢复默认
                                    </Button>
                                  )}
                                </div>
                              </td>
                            )}
                          </tr>
                        )
                      })
                      if (!showAll) return rows
                      return [
                        <tr key={'group-' + shelf.key}>
                          <td
                            colSpan={tableHeaders.length}
                            className='bg-surface-sunken px-3 py-2 text-xs font-medium'
                          >
                            <div className='flex flex-wrap items-center gap-2'>
                              <span>{shelf.name || shelf.original}</span>
                              {shelf.name && (
                                <span className='text-muted-foreground'>
                                  已改名
                                </span>
                              )}
                              <Button
                                size='sm'
                                variant='ghost'
                                onClick={() => openShelf(shelf)}
                              >
                                改名
                              </Button>
                              {shelf.name && (
                                <Button
                                  size='sm'
                                  variant='ghost'
                                  disabled={saving}
                                  onClick={() =>
                                    void saveName(
                                      shelfPath(shelf),
                                      null,
                                      '已恢复为原名'
                                    )
                                  }
                                >
                                  恢复默认
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>,
                        ...rows,
                      ]
                    })}
                  </tbody>
                </table>
              </div>
            ) : null}
            {nameRows.length ? (
              <div className='border-t border-border px-4 py-3'>
                <DataPagination
                  total={namePager.total}
                  page={namePager.page}
                  pageSize={namePager.pageSize}
                  onPageChange={(page) => guard(() => namePager.setPage(page))}
                  onPageSizeChange={(size) =>
                    guard(() => namePager.setPageSize(size))
                  }
                />
              </div>
            ) : null}
          </Panel>
          {xl && (
            <Panel className={'p-4 ' + paneSticky}>
              {!inlineTemplate && !inlineOrphan ? (
                <Empty>选择一个模板进行编辑</Empty>
              ) : (
                <div className='space-y-3'>
                  <div>
                    <div className='text-sm font-semibold'>
                      {inlineTemplate
                        ? inlineTemplate.name || inlineTemplate.original
                        : inlineOrphan?.name || inlineOrphan?.workflowId}
                    </div>
                    <div className='text-xs text-muted-foreground'>
                      {inlineTemplate?.workflowId || inlineOrphan?.workflowId}
                    </div>
                  </div>
                  {inlineTemplate ? (
                    <>
                      <label className='grid gap-1 text-sm'>
                        显示名称
                        <Input
                          aria-label='显示名称'
                          maxLength={MAX_TEMPLATE_NAME}
                          value={inlineName}
                          onChange={(event) => setInlineName(event.target.value)}
                        />
                      </label>
                      <p className='text-xs text-muted-foreground'>
                        原名：{inlineTemplate.original}
                      </p>
                      {inlineNameError && <Notice error>{inlineNameError}</Notice>}
                    </>
                  ) : (
                    <Notice>
                      该模板不在当前名称目录中，不能改显示名，仍可编辑创建者。
                    </Notice>
                  )}
                  <label className='grid gap-1 text-sm'>
                    创建者
                    <Input
                      aria-label='模板创建者姓名'
                      maxLength={MAX_CREATOR}
                      disabled={creatorBlocked}
                      value={inlineCreator}
                      onChange={(event) => setInlineCreator(event.target.value)}
                    />
                  </label>
                  {creatorBlocked && blockReason && (
                    <p className='text-xs text-muted-foreground'>{blockReason}</p>
                  )}
                  {inlineCreatorError && (
                    <Notice error>{inlineCreatorError}</Notice>
                  )}
                  <div className='flex flex-wrap gap-2'>
                    {inlineTemplate?.name && (
                      <Button
                        variant='ghost'
                        disabled={saving}
                        onClick={() =>
                          void saveName(
                            templatePath(inlineTemplate),
                            null,
                            '已恢复为原名'
                          )
                        }
                      >
                        恢复默认
                      </Button>
                    )}
                    <Button
                      disabled={saving || !inlineDirty}
                      onClick={() => void saveInline()}
                    >
                      {saving ? '保存中' : '保存'}
                    </Button>
                  </div>
                </div>
              )}
            </Panel>
          )}
        </div>
      )}

      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editing?.kind === 'shelf' ? '修改模板组名称' : '修改模板名称'}
            </DialogTitle>
            <DialogDescription>原名：{editing?.original}</DialogDescription>
          </DialogHeader>
          <Input
            aria-label='新名称'
            maxLength={MAX_TEMPLATE_NAME}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void confirmName()
            }}
          />
          <p className='text-xs text-muted-foreground'>
            {draft.trim().length}/{MAX_TEMPLATE_NAME} · 与原名相同将清除改名
          </p>
          {editError && <Notice error>{editError}</Notice>}
          <DialogFooter>
            <Button variant='outline' onClick={() => setEditing(null)}>
              取消
            </Button>
            <Button disabled={saving} onClick={() => void confirmName()}>
              {saving ? '保存中' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!creatorTarget}
        onOpenChange={(open) => {
          if (!open) setCreatorTarget(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑模板创建者</DialogTitle>
            <DialogDescription>
              {creatorTarget?.label} · {creatorTarget?.workflowId}
            </DialogDescription>
          </DialogHeader>
          <label className='grid gap-1 text-sm'>
            模板创建者
            <Input
              aria-label='模板创建者姓名'
              maxLength={MAX_CREATOR}
              value={creatorDraft}
              onChange={(event) => setCreatorDraft(event.target.value)}
            />
          </label>
          <p className='text-xs text-muted-foreground'>留空可清除</p>
          {creatorError && <Notice error>{creatorError}</Notice>}
          <DialogFooter>
            <Button variant='outline' onClick={() => setCreatorTarget(null)}>
              取消
            </Button>
            <Button
              disabled={saving || creatorBlocked}
              onClick={() => void saveCreator()}
            >
              {saving ? '保存中' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!pendingAction}
        onOpenChange={(open) => {
          if (!open) setPendingAction(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>修改尚未保存</DialogTitle>
            <DialogDescription>
              切换后会丢弃当前未保存的修改。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setPendingAction(null)}>
              继续编辑
            </Button>
            <Button
              onClick={() => {
                const action = pendingAction
                setPendingAction(null)
                setInlineId(null)
                action?.()
              }}
            >
              丢弃修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
