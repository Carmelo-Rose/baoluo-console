import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

export function Panel({ className, ...props }: ComponentProps<'section'>) {
  return (
    <section
      className={cn(
        'rounded-xl border border-card-border bg-card text-card-foreground shadow-[0_1px_2px_rgba(44,42,39,0.06)] dark:shadow-none',
        className
      )}
      {...props}
    />
  )
}
