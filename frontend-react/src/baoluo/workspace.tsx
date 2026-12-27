import {
  lazy,
  Suspense,
  useState,
  useEffect,
  Component,
  type ReactNode,
} from 'react'
import {
  Activity,
  Boxes,
  CalendarClock,
  ChartNoAxesCombined,
  Command as Brand,
  Compass,
  FolderKanban,
  HeartPulse,
  HardDrive,
  LayoutDashboard,
  LogOut,
  Megaphone,
  MessageSquare,
  Package,
  ReceiptText,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Moon,
  Tags,
  UserCog,
  Users,
} from 'lucide-react'
import { toast } from 'sonner'
import { getCookie } from '@/lib/cookies'
import { useTheme } from '@/context/theme-provider'
import { Button } from '@/components/ui/button'
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from '@/components/ui/command'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
} from '@/components/ui/sidebar'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { NavGroup } from '@/components/layout/nav-group'
import type { NavGroup as Group } from '@/components/layout/types'
import { go, useConsole, useRoute } from './core'
import {
  luopanMenuVisible,
  staleTenantCount,
  statusMenuBadge,
} from './workspace-nav'

const HomePage = lazy(() =>
  import('./home').then((m) => ({ default: m.HomePage }))
)

const Usage = lazy(() =>
  import('./usage').then((m) => ({ default: m.UsagePage }))
)
const Consumption = lazy(() =>
  import('./usage').then((m) => ({ default: m.ConsumptionPage }))
)
const Members = lazy(() =>
  import('./members').then((m) => ({ default: m.MembersPage }))
)
const Roles = lazy(() =>
  import('./roles').then((m) => ({ default: m.RolesPage }))
)
const Ops = lazy(() => import('./ops').then((m) => ({ default: m.OpsPage })))
const Content = lazy(() =>
  import('./content').then((m) => ({ default: m.ContentPage }))
)
const Platform = lazy(() =>
  import('./platform').then((m) => ({ default: m.PlatformPage }))
)
const Storage = lazy(() =>
  import('./storage').then((m) => ({ default: m.StoragePage }))
)
const menu: Group[] = [
  {
    title: '',
    items: [{ title: '工作台', url: '/overview', icon: LayoutDashboard }],
  },
  {
    title: '成员与权限',
    items: [
      { title: '成员管理', url: '/baoluo/users', icon: Users },
      { title: '角色与权限', url: '/baoluo/roles', icon: ShieldCheck },
    ],
  },
  {
    title: '分析',
    items: [
      { title: '使用分析', url: '/baoluo/usage', icon: ChartNoAxesCombined },
      { title: '平台消费', url: '/baoluo/grsai', icon: ReceiptText },
    ],
  },
  {
    title: '内容',
    items: [
      { title: '版本公告', url: '/baoluo/announcements', icon: Megaphone },
      { title: '反馈与评价', url: '/baoluo/feedback', icon: MessageSquare },
      { title: '商品模板', url: '/baoluo/product-templates', icon: Package },
      { title: '模板名称', url: '/content/template-names', icon: Tags },
      { title: '罗盘报告', url: '/baoluo/luopan', icon: Compass },
    ],
  },
  {
    title: '服务',
    items: [
      { title: '模型管理', url: '/baoluo/models', icon: Boxes },
      { title: '统一存储', url: '/baoluo/storage', icon: HardDrive },
      { title: '租户状态', url: '/baoluo/status', icon: Activity },
      { title: '项目服务', url: '/projects', icon: FolderKanban },
      { title: '计划任务', url: '/tasks', icon: CalendarClock },
      { title: '代理健康', url: '/proxy-health', icon: HeartPulse },
    ],
  },
  {
    title: '系统',
    items: [
      { title: '管理台账号', url: '/admins', icon: UserCog },
      { title: '系统设置', url: '/baoluo/settings', icon: Settings },
      { title: '操作记录', url: '/baoluo/audit', icon: ScrollText },
    ],
  },
]
function page(path: string) {
  if (path.startsWith('/member/')) {
    try {
      decodeURIComponent(path.slice(8))
      return <Members />
    } catch {
      return <p>无效的成员链接</p>
    }
  }
  switch (path) {
    case '/overview':
      return <HomePage />
    case '/baoluo/users':
      return <Members />
    case '/baoluo/roles':
      return <Roles />
    case '/baoluo/usage':
      return <Usage />
    case '/baoluo/grsai':
      return <Consumption />
    case '/baoluo/storage':
      return <Storage />
    case '/projects':
    case '/tasks':
    case '/proxy-health':
    case '/baoluo/audit':
    case '/baoluo/status':
      return <Ops path={path} />
    case '/baoluo/settings':
    case '/baoluo/models':
    case '/admins':
      return <Platform path={path} />
    default:
      return <Content path={path} />
  }
}
class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <div role='alert'>
        此页面暂时无法展示。
        <Button variant='outline' onClick={() => location.reload()}>
          重新加载
        </Button>
      </div>
    ) : (
      this.props.children
    )
  }
}

function shortcutLabel() {
  if (typeof navigator === 'undefined') return 'Ctrl K'
  return /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'
}

export function Workspace() {
  const route = useRoute(),
    path = route.split('?')[0]
  const {
    username,
    preview,
    can,
    logout,
    refresh,
    errors,
    ready,
    loading,
    connected,
    roles,
    settings,
    gateway,
  } = useConsole()
  const [search, setSearch] = useState(false)
  const { resolvedTheme, setTheme } = useTheme()
  const allow = (url: string) =>
    can(url === '/baoluo/grsai' ? '/baoluo/usage' : url)
  const staleCount = staleTenantCount(gateway?.tenants)
  const groups = menu
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => !item.items && allow(item.url))
        .filter(
          (item) =>
            item.url !== '/baoluo/luopan' ||
            luopanMenuVisible(settings?.luopan.enabled)
        )
        .map((item) =>
          item.url === '/baoluo/status'
            ? { ...item, badge: statusMenuBadge(staleCount) }
            : item
        ),
    }))
    .filter((group) => group.items.length)
  const flat = groups.flatMap((group) =>
    group.items.filter((item): item is typeof item & { url: string } =>
      Boolean(item.url)
    )
  )
  const memberName = path.startsWith('/member/')
    ? (() => {
        try {
          const login = decodeURIComponent(path.slice(8))
          const member = roles?.users.find((item) => item.name === login)
          return member?.displayName || login
        } catch {
          return '成员档案'
        }
      })()
    : ''
  const title = path.startsWith('/member/')
    ? memberName
    : flat.find((item) => item.url === path)?.title
  const permitted = path.startsWith('/member/') ? can('/baoluo/users') : !!title
  useEffect(() => {
    const nextTitle =
      (path.startsWith('/member/')
        ? `成员管理 / ${memberName || '成员档案'}`
        : title || '页面') + ' · Baoluo 管理台'
    const titleNode = window.document.querySelector('title')
    if (titleNode) titleNode.textContent = nextTitle
    window.scrollTo(0, 0)
  }, [title, path, memberName])
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearch((prev) => !prev)
      }
    }
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [])

  const avatar = (
    <span className='grid size-8 shrink-0 place-items-center rounded-full bg-secondary text-xs font-semibold'>
      {username.slice(0, 2).toUpperCase()}
    </span>
  )
  return (
    <SidebarProvider defaultOpen={getCookie('sidebar_state') !== 'false'}>
      <Sidebar variant='inset' collapsible='icon'>
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                size='lg'
                className='pointer-events-none cursor-default hover:bg-transparent hover:text-sidebar-foreground active:bg-transparent'
                tabIndex={-1}
                aria-disabled
              >
                <span className='grid size-8 shrink-0 place-items-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground'>
                  <Brand className='size-4' />
                </span>
                <span className='grid text-left text-sm leading-tight'>
                  <strong className='font-semibold'>Baoluo</strong>
                  <span className='text-xs'>管理控制台</span>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          {groups.map((group) => (
            <NavGroup key={group.title || 'pinned'} {...group} />
          ))}
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild tooltip='旧版入口'>
                <a href='/vue'>
                  <span className='text-xs text-muted-foreground'>旧版入口</span>
                </a>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset className='@container/content min-w-0'>
        <Header>
          <div className='min-w-0 flex-1 truncate text-sm font-medium'>
            {path.startsWith('/member/') ? (
              <nav
                aria-label='面包屑'
                className='flex min-w-0 items-center gap-1.5'
              >
                <a
                  href='#/baoluo/users'
                  className='truncate text-muted-foreground hover:text-foreground'
                >
                  成员管理
                </a>
                <span className='text-muted-foreground'>/</span>
                <span className='truncate'>{memberName || '成员档案'}</span>
              </nav>
            ) : (
              <span>{title || '页面'}</span>
            )}
          </div>
          <div className='ms-auto flex items-center gap-1 sm:gap-2'>
            {preview && (
              <span className='hidden text-xs text-muted-foreground sm:inline'>
                本地演示
              </span>
            )}
            <Button
              aria-label='搜索功能'
              variant='outline'
              className='h-8 justify-start px-2 font-normal text-muted-foreground sm:w-44 lg:w-56'
              onClick={() => setSearch(true)}
            >
              <Search />
              <span className='hidden sm:inline'>搜索</span>
              <kbd className='ms-auto hidden rounded border bg-muted px-1 text-xs sm:inline'>
                {shortcutLabel()}
              </kbd>
            </Button>
            <Button
              aria-label='切换主题'
              variant='ghost'
              size='icon'
              className='size-8'
              onClick={() =>
                setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')
              }
            >
              {resolvedTheme === 'dark' ? <Moon /> : <Sun />}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size='icon'
                  variant='ghost'
                  className='size-8 rounded-full'
                  aria-label='账户菜单'
                >
                  {avatar}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuLabel>
                  {username} · {preview ? '隔离预览' : '管理台'}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void refresh()}>
                  <RefreshCw />
                  刷新数据
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    void logout().catch(() => toast.error('退出失败，请重试'))
                  }
                >
                  <LogOut />
                  退出登录
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </Header>
        <Main fluid className='min-w-0 py-4'>
          <Guard key={path}>
            <Suspense fallback={<p role='status'>正在加载页面…</p>}>
              {!ready && loading ? (
                <p role='status'>正在读取管理台数据…</p>
              ) : permitted ? (
                page(path)
              ) : (
                <div className='space-y-3'>
                  <p>页面不存在或当前账号没有访问权限。</p>
                  {flat[0] && (
                    <Button onClick={() => go(flat[0].url)}>
                      前往{flat[0].title}
                    </Button>
                  )}
                </div>
              )}
            </Suspense>
          </Guard>
        </Main>
        {(!connected || Object.keys(errors).length > 0) && (
          <footer className='mt-auto flex flex-wrap gap-3 px-4 pb-3 text-xs text-muted-foreground'>
            {!connected && <span>连接已断开 · 正在重连</span>}
            {Object.keys(errors).length > 0 && (
              <button
                className='text-destructive'
                onClick={() => void refresh()}
              >
                有 {Object.keys(errors).length} 项数据未加载，重试
              </button>
            )}
          </footer>
        )}
      </SidebarInset>
      <CommandDialog
        title='搜索功能'
        description='按功能名称或成员姓名查找'
        open={search}
        onOpenChange={setSearch}
      >
        <CommandInput placeholder='搜索功能或成员…' />
        <CommandList>
          <CommandEmpty>没有匹配结果</CommandEmpty>
          <CommandGroup heading='页面'>
            {flat.map((item) => (
              <CommandItem
                key={item.url}
                value={item.title}
                onSelect={() => {
                  setSearch(false)
                  go(item.url)
                }}
              >
                {item.title}
              </CommandItem>
            ))}
          </CommandGroup>
          {can('/baoluo/users') && (
            <CommandGroup heading='成员'>
              {roles?.users.map((u) => (
                <CommandItem
                  key={u.name}
                  value={(u.displayName || '') + ' ' + u.name}
                  onSelect={() => {
                    setSearch(false)
                    go('/member/' + encodeURIComponent(u.name) + '?tab=basic')
                  }}
                >
                  {u.displayName || u.name} · {u.name}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
      </CommandDialog>
    </SidebarProvider>
  )
}
