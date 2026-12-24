import { useRoute } from '@/baoluo/core'
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { type NavGroup as NavGroupProps, type NavLink } from './types'

export function NavGroup({ title, items }: NavGroupProps) {
  const href = useRoute()
  return (
    <SidebarGroup>
      {title ? <SidebarGroupLabel>{title}</SidebarGroupLabel> : null}
      <SidebarMenu>
        {items.map((item) => {
          if (item.items) return null
          return (
            <SidebarMenuLink
              key={`${item.title}-${item.url}`}
              item={item}
              href={href}
            />
          )
        })}
      </SidebarMenu>
    </SidebarGroup>
  )
}

function SidebarMenuLink({ item, href }: { item: NavLink; href: string }) {
  const { setOpenMobile } = useSidebar()
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={checkIsActive(href, item)}
        tooltip={item.title}
      >
        <a href={'#' + item.url} onClick={() => setOpenMobile(false)}>
          {item.icon && <item.icon />}
          <span>{item.title}</span>
        </a>
      </SidebarMenuButton>
      {item.badge ? <SidebarMenuBadge>{item.badge}</SidebarMenuBadge> : null}
    </SidebarMenuItem>
  )
}

function checkIsActive(href: string, item: NavLink): boolean {
  const path = href.split('?')[0]
  if (path.startsWith('/member/')) return item.url === '/baoluo/users'
  return item.url === path
}
