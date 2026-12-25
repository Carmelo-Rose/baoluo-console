import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

export function ContentHead({
  title,
  refresh,
  loading,
}: {
  title: string
  refresh: () => void
  loading: boolean
}) {
  return (
    <div className='mb-4 flex min-h-8 flex-wrap items-center justify-between gap-3'>
      <h1 className='text-[20px] leading-7 font-semibold tracking-tight'>
        {title}
      </h1>
      <Button variant='outline' onClick={refresh} disabled={loading}>
        <RefreshCw className={loading ? 'animate-spin' : ''} /> 刷新
      </Button>
    </div>
  )
}
export function Notice({
  children,
  error = false,
}: {
  children: React.ReactNode
  error?: boolean
}) {
  return (
    <div
      role={error ? 'alert' : 'status'}
      className={
        'mb-4 rounded-md border px-4 py-3 text-sm ' +
        (error
          ? 'border-destructive/30 bg-destructive/5 text-destructive'
          : 'bg-muted/40 text-muted-foreground')
      }
    >
      {children}
    </div>
  )
}
export function Empty({
  children = '暂无数据',
}: {
  children?: React.ReactNode
}) {
  return (
    <div className='py-12 text-center text-sm text-muted-foreground'>
      {children}
    </div>
  )
}
export function Metrics({ items }: { items: [string, string | number][] }) {
  return (
    <div className='mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4'>
      {items.map(([label, value]) => (
        <Card key={label}>
          <CardContent className='p-4'>
            <div className='text-sm text-muted-foreground'>{label}</div>
            <div className='mt-1 text-2xl font-semibold tabular-nums'>
              {value}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  )
}
export function GridTable({
  headers,
  rows,
  compact = false,
}: {
  headers: React.ReactNode[]
  rows: React.ReactNode[][]
  compact?: boolean
}) {
  if (!rows.length) return <Empty>没有符合条件的记录</Empty>
  return (
    <div className='overflow-x-auto'>
      <table
        className={
          'w-full text-left text-sm ' + (compact ? 'min-w-[56rem]' : '')
        }
      >
        <thead>
          <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
            {headers.map((h, index) => (
              <th
                key={index}
                className={
                  'bg-surface-sunken font-medium whitespace-nowrap ' +
                  (compact ? 'px-2 py-2' : 'px-3 py-3')
                }
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className='border-b last:border-0 hover:bg-accent'>
              {row.map((cell, j) => (
                <td
                  key={j}
                  className={
                    'align-top ' +
                    (compact
                      ? 'max-w-[16rem] px-2 py-2 whitespace-nowrap'
                      : 'px-3 py-3')
                  }
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
export function DetailBlock({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <section className='mt-4'>
      <h3 className='mb-2 text-sm font-semibold'>{title}</h3>
      <div className='rounded-md bg-muted/50 p-3 text-sm break-words whitespace-pre-wrap'>
        {children}
      </div>
    </section>
  )
}
