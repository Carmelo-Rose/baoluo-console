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
import type { Settings, Lane } from '../../../frontend/src/types'
import { useRead } from './content-data'
import { ContentHead, Empty, GridTable, Metrics, Notice } from './content-ui'

export function LuopanContent() {
  const { data, error, loading, refresh } = useRead<Settings>(
    '/api/baoluo/settings'
  )
  const [selected, setSelected] = useState<Lane | null>(null)
  const luopan = data?.luopan
  const label = (name: string) => {
    const user = data?.users.find((u) => u.name === name)
    return user?.displayName ? `${user.displayName} · ${name}` : name
  }
  return (
    <>
      <ContentHead
        title='罗盘报告'
        description='查看报告线路、范围和投递收件人。'
        refresh={refresh}
        loading={loading}
      />
      {error && <Notice error>罗盘设置读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取罗盘线路…</Empty>}
      {luopan && !luopan.enabled && <Notice>网关未启用罗盘报告。</Notice>}
      {luopan?.enabled && (
        <>
          <Metrics
            items={[
              ['报告线路', luopan.lanes.length],
              [
                '收件人配置',
                luopan.lanes.reduce((n, l) => n + l.recipients.length, 0),
              ],
            ]}
          />
          <div className='rounded-lg border p-4'>
            <GridTable
              headers={['线路', '报告范围', '收件人数', '来源', '详情']}
              rows={luopan.lanes.map((l) => [
                <b>{l.name}</b>,
                l.scopePrefixes.join('、') || '全部',
                l.recipients.length,
                <Badge variant='outline'>
                  {l.source === 'console' ? '管理台设置' : '配置文件'}
                </Badge>,
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setSelected(l)}
                >
                  查看
                </Button>,
              ])}
            />
          </div>
        </>
      )}
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-2xl'>
          <DialogHeader>
            <DialogTitle>线路详情 · {selected?.name}</DialogTitle>
            <DialogDescription>报告范围与收件人配置</DialogDescription>
          </DialogHeader>
          {selected && (
            <>
              <p className='text-sm text-muted-foreground'>
                报告范围 · {selected.scopePrefixes.join('、') || '全部'}
              </p>
              <GridTable
                headers={['收件人', '工作区', '注册状态']}
                rows={selected.recipients.map((r) => [
                  label(r.user),
                  r.workspaceName || '默认工作区',
                  data?.users.some((u) => u.name === r.user)
                    ? '已注册'
                    : '未注册，投递时跳过',
                ])}
              />
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
