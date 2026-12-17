import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { dateTime, useRead } from './content-data'
import {
  ContentHead,
  DetailBlock,
  Empty,
  GridTable,
  Notice,
} from './content-ui'

type Feature = {
  id: string
  title: string
  summary: string
  titleEn?: string
  summaryEn?: string
  selected: boolean
  mode: string
  reason?: string
  access?: string
  steps: string[]
  estimate?: string
  source?: string
  entry?: string
  recipe?: string
  action: string
  templateId?: string
  parameters?: Record<string, string>
  video?: string | null
  poster?: string | null
  sample?: string | null
  decision?: {
    verdict: string
    comment?: string
    actor?: string
    at?: string
  } | null
}
type Edition = {
  date: string
  candidate: string
  revision: number
  layout: string
  items: Feature[]
  updated?: string
  archived?: boolean
}
type AnnouncementReport = {
  versions: Edition[]
  media: { hash: string; name: string; ext: string }[]
}
const verdict: Record<string, string> = {
  approve: '已采用',
  rework: '待返工',
  skip: '已跳过',
}
const modes: Record<string, string> = {
  draft: '操作录制',
  live: '实录',
  reuse: '复用真实结果',
}
const state = (item: Feature) =>
  !item.selected
    ? '未选中'
    : item.decision
      ? verdict[item.decision.verdict] || item.decision.verdict
      : item.video && item.poster
        ? '待审核'
        : '待制作'
const media = (hash: string) =>
  '/api/announcements/media/' + encodeURIComponent(hash)
function History({ date }: { date: string }) {
  const { data, error, loading } = useRead<
    {
      revision: number
      actor: string
      at: string
      feature: string
      action: string
      comment: string
    }[]
  >('/api/announcements/' + encodeURIComponent(date) + '/history')
  return (
    <>
      {error && <Notice error>审核记录读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取审核记录…</Empty>}
      {data && (
        <GridTable
          headers={['修订', '时间', '操作人', '功能', '操作', '说明']}
          rows={data.map((r) => [
            r.revision,
            dateTime(r.at),
            r.actor,
            r.feature || '—',
            r.action,
            r.comment || '—',
          ])}
        />
      )}
    </>
  )
}

export function AnnouncementContent() {
  const { data, error, loading, refresh } =
    useRead<AnnouncementReport>('/api/announcements')
  const [studio, setStudio] = useState(false)
  const [edition, setEdition] = useState<Edition | null>(null)
  const [feature, setFeature] = useState<Feature | null>(null)
  const [history, setHistory] = useState(false)
  const versions = (data?.versions || []).filter(
    (v) => v.date.startsWith('studio-') === studio
  )
  function openEdition(v: Edition) {
    setEdition(v)
    setFeature(null)
    setHistory(false)
  }
  function close() {
    if (feature) setFeature(null)
    else setEdition(null)
  }
  return (
    <>
      <ContentHead
        title='版本公告'
        description='浏览版本、演示选题与审核记录。'
        refresh={refresh}
        loading={loading}
      />
      <div className='mb-4 flex gap-2'>
        <Button
          variant={!studio ? 'default' : 'outline'}
          onClick={() => setStudio(false)}
        >
          公告版本
        </Button>
        <Button
          variant={studio ? 'default' : 'outline'}
          onClick={() => setStudio(true)}
        >
          制作批次
        </Button>
      </div>
      {error && <Notice error>版本公告读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取版本公告…</Empty>}
      {!loading && data && (
        <div className='rounded-lg border'>
          <GridTable
            headers={[
              '版本 / 批次',
              '候选标识',
              '展示方式',
              '已选 / 采用',
              '状态',
              '最近更新',
              '详情',
            ]}
            rows={versions.map((v) => [
              v.date.startsWith('studio-') ? '制作批次' : <b>{v.date}</b>,
              v.candidate || '—',
              v.layout === 'dialog' ? '居中弹窗' : '左下角卡片',
              `${v.items.filter((i) => i.selected).length} / ${v.items.filter((i) => i.selected && i.decision?.verdict === 'approve').length}`,
              <Badge variant={v.archived ? 'secondary' : 'outline'}>
                {v.archived ? '已发布' : '制作中'}
              </Badge>,
              dateTime(v.updated),
              <Button size='sm' variant='ghost' onClick={() => openEdition(v)}>
                查看
              </Button>,
            ])}
          />
        </div>
      )}
      <Dialog
        open={!!edition}
        onOpenChange={(open) => {
          if (!open) {
            setEdition(null)
            setFeature(null)
          }
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-3xl'>
          <DialogHeader>
            <DialogTitle>
              {feature ? feature.title : history ? '审核记录' : '版本详情'}
            </DialogTitle>
            <DialogDescription>
              {edition?.date.startsWith('studio-') ? '制作批次' : edition?.date}{' '}
              · {edition?.candidate} · 修订 #{edition?.revision}
            </DialogDescription>
          </DialogHeader>
          {edition && !feature && (
            <Button
              className='w-fit'
              size='sm'
              variant='outline'
              onClick={() => setHistory(!history)}
            >
              {history ? '返回版本' : '查看审核记录'}
            </Button>
          )}
          {edition &&
            !feature &&
            (history ? (
              <History date={edition.date} />
            ) : (
              <GridTable
                headers={['演示', '状态', '详情']}
                rows={edition.items.map((i) => [
                  <div>
                    <b>{i.title}</b>
                    <div className='text-muted-foreground'>{i.id}</div>
                  </div>,
                  state(i),
                  <Button
                    size='sm'
                    variant='ghost'
                    onClick={() => setFeature(i)}
                  >
                    查看
                  </Button>,
                ])}
              />
            ))}
          {feature && (
            <>
              <Button variant='outline' size='sm' onClick={close}>
                返回版本
              </Button>
              <DetailBlock title='功能说明'>
                {feature.summary || '暂无说明'}
              </DetailBlock>
              <DetailBlock title='选题与审核'>
                {[
                  state(feature),
                  modes[feature.mode] || feature.mode,
                  feature.reason,
                  feature.access,
                  feature.estimate,
                  feature.source,
                  feature.entry,
                ]
                  .filter(Boolean)
                  .join('\n') || '—'}
              </DetailBlock>
              <DetailBlock title='操作步骤'>
                {feature.steps?.join('\n') || '暂无步骤'}
              </DetailBlock>
              {feature.decision && (
                <DetailBlock title='审核结论'>
                  {[
                    verdict[feature.decision.verdict],
                    feature.decision.comment,
                    feature.decision.actor,
                    dateTime(feature.decision.at),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </DetailBlock>
              )}
              {feature.poster && (
                <img
                  className='max-h-56 rounded-md object-contain'
                  src={media(feature.poster)}
                  alt='演示封面'
                />
              )}
              {feature.video &&
                (data?.media.some(
                  (a) => a.hash === feature.video && a.ext === 'gif'
                ) ? (
                  <img
                    className='max-h-72 object-contain'
                    src={media(feature.video) + '?type=.gif'}
                    alt='演示'
                  />
                ) : (
                  <video
                    controls
                    className='max-h-72 w-full'
                    src={media(feature.video)}
                    poster={feature.poster ? media(feature.poster) : undefined}
                  />
                ))}
              {feature.sample && (
                <img
                  className='max-h-56 object-contain'
                  src={media(feature.sample)}
                  alt='示例图'
                />
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
