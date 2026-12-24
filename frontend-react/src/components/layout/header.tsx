import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger } from '@/components/ui/sidebar'

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  ref?: React.Ref<HTMLElement>
}

export function Header({ className, children, ...props }: HeaderProps) {
  return (
    <header
      className={cn(
        'z-50 h-[52px] border-b border-border bg-background shadow-none',
        className
      )}
      {...props}
    >
      <div className='relative flex h-full items-center gap-3 px-4'>
        <SidebarTrigger variant='ghost' className='size-8' />
        <Separator orientation='vertical' className='h-4' />
        {children}
      </div>
    </header>
  )
}
