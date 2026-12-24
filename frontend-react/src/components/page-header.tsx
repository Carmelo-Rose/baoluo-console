import type { ReactNode } from 'react'

export function PageHeader({
  title,
  actions,
}: {
  title: string
  actions?: ReactNode
}) {
  return (
    <div className='flex min-h-8 flex-wrap items-center justify-between gap-3'>
      <h1 className='text-[20px] leading-7 font-semibold tracking-tight'>
        {title}
      </h1>
      {actions ? (
        <div className='flex flex-wrap items-center gap-2'>{actions}</div>
      ) : null}
    </div>
  )
}
