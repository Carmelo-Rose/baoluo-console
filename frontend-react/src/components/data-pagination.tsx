import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { PAGE_SIZES, pageCount, showPageSize, showPager } from '@/lib/pagination'

export function DataPagination({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  pageSizes = PAGE_SIZES,
}: {
  total: number
  page: number
  pageSize: number
  onPageChange: (page: number) => void
  onPageSizeChange?: (pageSize: number) => void
  pageSizes?: readonly number[]
}) {
  const pages = pageCount(total, pageSize)
  const current = Math.min(Math.max(1, page), pages)
  const pager = showPager(total, pageSize)
  const pageSizeSelect =
    Boolean(onPageSizeChange) && showPageSize(total, pageSizes)

  return (
    <div className='flex flex-wrap items-center justify-end gap-2 text-sm text-muted-foreground'>
      <span>共 {total} 条</span>
      {pageSizeSelect && onPageSizeChange ? (
        <Select
          value={String(pageSize)}
          onValueChange={(value) => onPageSizeChange(Number(value))}
        >
          <SelectTrigger aria-label='每页条数' className='h-8 w-28'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {pageSizes.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size} 条/页
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      {pager ? (
        <>
          <Button
            size='sm'
            variant='outline'
            disabled={current <= 1}
            onClick={() => onPageChange(current - 1)}
          >
            上一页
          </Button>
          <span>
            第 {current} / {pages} 页
          </span>
          <Button
            size='sm'
            variant='outline'
            disabled={current >= pages}
            onClick={() => onPageChange(current + 1)}
          >
            下一页
          </Button>
        </>
      ) : null}
    </div>
  )
}
