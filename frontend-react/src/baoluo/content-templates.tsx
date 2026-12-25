import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { go, send, useParams } from '@/baoluo/core'
import { Button } from '@/components/ui/button'
import { DataPagination } from '@/components/data-pagination'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useClientPagination } from '@/hooks/use-client-pagination'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { StatusTag } from '@/components/status-tag'
import type {
  ProductTemplateNamesReport,
  ProductTemplateUsage,
  ProductTemplateUsageReport,
  ShelfNameRow,
  TemplateNameRow,
} from '../../../frontend/src/types'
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
  const [catalogView, setCatalogView] = useState<CatalogView>('used')
  const [selected, setSelected] = useState<string | null>(null)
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
                  if (e.target.value && status === 'unused') setStatus('all')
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
              <div className='mb-4 space-y-2'>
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
            <div className='px-4 pb-4 pt-3'>
            <GridTable
              headers={[
                '模板',
                '品牌 / 品类',
                '版本',
                '创建者',
                <span key='use' className='inline-flex items-center gap-1'>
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
                    <TooltipContent>详情图生成计 1 次（含失败）</TooltipContent>
                  </Tooltip>
                </span>,
                '租户数',
                '最近使用',
                '目录状态',
                '详情',
              ]}
              rows={pager.pageRows.map((r) => [
                <div>
                  <div className='flex flex-wrap items-center gap-2'>
                    <b>{shown(r)}</b>
                    {shown(r) !== r.name && (
                      <StatusTag tone='success'>已改名</StatusTag>
                    )}
                    <Button
                      size='sm'
                      variant='ghost'
                      onClick={() =>
                        go(
                          '/content/template-names?workflow=' +
                            encodeURIComponent(r.workflowId)
                        )
                      }
                    >
                      改名
                    </Button>
                  </div>
                  <div className='text-xs text-muted-foreground'>
                    {r.workflowId}
                  </div>
                  {shown(r) !== r.name && (
                    <div className='text-xs text-muted-foreground'>
                      目录名：{r.name}
                    </div>
                  )}
                </div>,
                [r.brand, r.category].filter(Boolean).join(' / ') || '—',
                release(r.release),
                r.creator || '—',
                r.useCount,
                r.tenantCount,
                dateTime(r.lastUsedAt),
                <StatusTag tone={catalogStatusTone(r.available)}>
                  {catalogStatusLabel(r.available)}
                </StatusTag>,
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setSelected(r.workflowId)}
                >
                  查看
                </Button>,
              ])}
            />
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
                {unrecorded ? ` · ${unrecorded} 个租户暂无采集记录` : ''}
              </p>
            </div>
            </div>
          </Panel>
          <Panel className='mt-5 p-4'>
            <h2 className='mb-2 text-base font-semibold'>图片灵感模板</h2>
            {usage.data.imageInspirations
              .filter((t) => (!tenant || t.user === tenant) && t.error)
              .map((t) => (
                <Notice key={t.user} error>
                  {t.displayName || t.user} · {t.error}
                </Notice>
              ))}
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
  const nameRows = shelves.flatMap((shelf) =>
    shelf.templates.map((template) => ({ shelf, template }))
  )
  const namePager = useClientPagination(nameRows, {
    resetKey: `${search}|${focus}`,
  })
  const pagedShelves = namePager.pageRows.reduce<
    Array<(typeof shelves)[number]>
  >((groups, row) => {
    const last = groups[groups.length - 1]
    if (last && last.key === row.shelf.key) {
      last.templates = [...last.templates, row.template]
      return groups
    }
    groups.push({ ...row.shelf, templates: [row.template] })
    return groups
  }, [])
  const shelfPath = (shelf: ShelfNameRow) =>
    `/api/baoluo/product-template-names/shelves/${encodeURIComponent(shelf.brandId)}/${encodeURIComponent(shelf.categoryId)}`
  const templatePath = (row: TemplateNameRow) =>
    `/api/baoluo/product-template-names/templates/${encodeURIComponent(row.workflowId)}`

  function openShelf(shelf: ShelfNameRow) {
    setCreatorTarget(null)
    setEditing({ kind: 'shelf', path: shelfPath(shelf), original: shelf.original })
    setDraft(shelf.name ?? shelf.original)
    setEditError('')
  }
  function openTemplate(row: TemplateNameRow) {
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

  return (
    <>
      <ContentHead
        title='模板名称'
        refresh={refresh}
        loading={usage.loading || names.loading}
      />
      <ReportWarnings usage={usage} names={names} />
      <Notice>工作台刷新后显示新名称；创建者仅管理台可见</Notice>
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
      {pagedShelves.map((s) => (
        <Panel key={s.key} className='mb-4 p-4'>
          <div className='mb-3 flex flex-wrap items-center gap-2'>
            <h2 className='text-base font-semibold'>{s.name || s.original}</h2>
            <StatusTag>模板组</StatusTag>
            {s.name && <StatusTag tone='success'>已改名</StatusTag>}
            {s.name && (
              <span className='text-xs text-muted-foreground'>
                原名：{s.original}
              </span>
            )}
            <div className='ml-auto flex gap-2'>
              <Button size='sm' variant='outline' onClick={() => openShelf(s)}>
                改名
              </Button>
              {s.name && (
                <Button
                  size='sm'
                  variant='ghost'
                  disabled={saving}
                  onClick={() =>
                    void saveName(shelfPath(s), null, '已恢复为原名')
                  }
                >
                  恢复默认
                </Button>
              )}
            </div>
          </div>
          <GridTable
            headers={['模板名称', '原名', '创建者', '操作']}
            rows={s.templates.map((t) => [
              <div>
                <b>{t.name || t.original}</b>
                {t.name && (
                  <span className='ml-2'>
                    <StatusTag tone='success'>已改名</StatusTag>
                  </span>
                )}
                <div className='text-xs text-muted-foreground'>
                  {t.workflowId}
                </div>
              </div>,
              t.original,
              <div>
                <div>{usageById.get(t.workflowId)?.creator || '—'}</div>
                <Button
                  size='sm'
                  variant='ghost'
                  disabled={creatorBlocked}
                  title={blockReason || undefined}
                  onClick={() =>
                    openCreator(t.workflowId, t.name ?? t.original)
                  }
                >
                  {usageById.get(t.workflowId)?.creator
                    ? '修改创建者'
                    : '填写创建者'}
                </Button>
              </div>,
              <div className='flex flex-wrap gap-1'>
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => openTemplate(t)}
                >
                  改名
                </Button>
                {t.name && (
                  <Button
                    size='sm'
                    variant='ghost'
                    disabled={saving}
                    onClick={() =>
                      void saveName(templatePath(t), null, '已恢复为原名')
                    }
                  >
                    恢复默认
                  </Button>
                )}
              </div>,
            ])}
          />
        </Panel>
      ))}
      {nameRows.length ? (
        <DataPagination
          total={namePager.total}
          page={namePager.page}
          pageSize={namePager.pageSize}
          onPageChange={namePager.setPage}
          onPageSizeChange={namePager.setPageSize}
        />
      ) : null}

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
    </>
  )
}
