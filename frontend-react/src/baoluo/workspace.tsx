import {
  lazy,
  Suspense,
  useState,
  useEffect,
  Component,
  type ReactNode,
} from 'react'
import {
  Command as Brand,
  LayoutDashboard,
  ListChecks,
  Users,
  ShieldCheck,
  ChartNoAxesCombined,
  Layers,
  Server,
  Settings,
  Search,
  Sun,
  Moon,
  LogOut,
  ChevronsUpDown,
  RefreshCw,
  ReceiptText,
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
const Member = lazy(() =>
  import('./members').then((m) => ({ default: m.MemberPage }))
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
const menu: Group[] = [
  {
    title: '常用',
    items: [
      { title: '工作台', url: '/overview', icon: LayoutDashboard },
      { title: '待处理', url: '/overview?view=tasks', icon: ListChecks },
      { title: '使用分析', url: '/baoluo/usage', icon: ChartNoAxesCombined },
      { title: '成员管理', url: '/baoluo/users', icon: Users },
      { title: '角色与权限', url: '/baoluo/roles', icon: ShieldCheck },
    ],
  },
  {
    title: '业务',
    items: [
      {
        title: '内容运营',
        icon: Layers,
        items: [
          { title: '版本公告', url: '/baoluo/announcements' },
          { title: '反馈与评价', url: '/baoluo/feedback' },
          { title: '商品模板', url: '/baoluo/product-templates' },
          { title: '模板名称', url: '/content/template-names' },
          { title: '罗盘报告', url: '/baoluo/luopan' },
        ],
      },
      {
        title: '模型与服务',
        icon: Server,
        items: [
          { title: '模型管理', url: '/baoluo/models' },
          { title: '租户状态', url: '/baoluo/status' },
          { title: '项目服务', url: '/projects' },
          { title: '计划任务', url: '/tasks' },
          { title: '代理健康', url: '/proxy-health' },
        ],
      },
      { title: '平台消费', url: '/baoluo/grsai', icon: ReceiptText },
    ],
  },
  {
    title: '系统',
    items: [
      {
        title: '系统管理',
        icon: Settings,
        items: [
          { title: '管理台账号', url: '/admins' },
          { title: '系统设置', url: '/baoluo/settings' },
          { title: '操作记录', url: '/baoluo/audit' },
        ],
      },
    ],
  },
]
function page(path: string) {
  if (path.startsWith('/member/')) {
    try {
      return <Member user={decodeURIComponent(path.slice(8))} />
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
  } = useConsole()
  const [search, setSearch] = useState(false)
  const { resolvedTheme, setTheme } = useTheme()
  const allow = (url: string) =>
    can(url === '/baoluo/grsai' ? '/baoluo/usage' : url)
  const groups = menu
    .map((group) => ({
      ...group,
      items: group.items
        .map((item) =>
          item.items
            ? { ...item, items: item.items.filter((x) => allow(x.url)) }
            : item
        )
        .filter((item) => (item.items ? item.items.length : allow(item.url))),
    }))
    .filter((group) => group.items.length)
  const flat = groups.flatMap((group) =>
    group.items.flatMap((item) => item.items ?? [item])
  )
  const title = flat.find((item) => item.url === path)?.title
  const permitted = path.startsWith('/member/') ? can('/baoluo/users') : !!title
  useEffect(() => {
    document.title = (title || '成员档案') + ' · Baoluo 管理台'
    window.scrollTo(0, 0)
  }, [title, path])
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
  const profile = (full: boolean) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {full ? (
          <SidebarMenuButton size='lg'>
            {avatar}
            <span className='grid text-left text-sm'>
              <b className='font-medium'>{username}</b>
              <span className='text-xs'>
                {preview ? '本地演示数据' : '管理台账号'}
              </span>
            </span>
            <ChevronsUpDown className='ms-auto' />
          </SidebarMenuButton>
        ) : (
          <Button
            size='icon'
            variant='ghost'
            className='rounded-full'
            aria-label='账户菜单'
          >
            {avatar}
          </Button>
        )}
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
  )
  return (
    <SidebarProvider defaultOpen={getCookie('sidebar_state') !== 'false'}>
      <Sidebar variant='inset' collapsible='icon'>
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                size='lg'
                onClick={() => go(flat[0]?.url || '/overview')}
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
            <NavGroup key={group.title} {...group} />
          ))}
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>{profile(true)}</SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset className='@container/content min-w-0'>
        <Header>
          <nav className='hidden gap-6 text-sm md:flex'>
            {[
              ['概览', '/overview'],
              ['成员', '/baoluo/users'],
              ['分析', '/baoluo/usage'],
            ]
              .filter(([, url]) => allow(url))
              .map(([name, url]) => (
                <a
                  key={url}
                  href={'#' + url}
                  className={
                    path === url
                      ? 'font-medium'
                      : 'text-muted-foreground hover:text-primary'
                  }
                >
                  {name}
                </a>
              ))}
          </nav>
          <div className='ms-auto flex items-center gap-1 sm:gap-3'>
            {preview && (
              <span className='text-xs text-muted-foreground'>本地演示</span>
            )}
            <Button
              aria-label='搜索功能'
              variant='outline'
              className='h-8 justify-start px-2 font-normal text-muted-foreground sm:w-44 lg:w-64'
              onClick={() => setSearch(true)}
            >
              <Search />
              <span className='hidden sm:inline'>搜索功能</span>
              <kbd className='ms-auto hidden rounded border bg-muted px-1 text-xs sm:inline'>
                Ctrl K
              </kbd>
            </Button>
            <Button
              aria-label='切换主题'
              variant='ghost'
              size='icon'
              onClick={() =>
                setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')
              }
            >
              {resolvedTheme === 'dark' ? <Moon /> : <Sun />}
            </Button>
            {can('/baoluo/settings') && (
              <Button
                aria-label='系统设置'
                variant='ghost'
                size='icon'
                onClick={() => go('/baoluo/settings')}
              >
                <Settings />
              </Button>
            )}
            {profile(false)}
          </div>
        </Header>
        <Main fluid className='min-w-0'>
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
        <footer className='mt-auto flex flex-wrap gap-3 px-4 pb-3 text-xs text-muted-foreground'>
          {preview ? '本地演示 · 操作仅影响隔离数据' : 'Baoluo'}
          <span>{connected ? '实时连接' : '正在重连 · 定时刷新'}</span>
          {Object.keys(errors).length > 0 && (
            <button className='text-destructive' onClick={() => void refresh()}>
              有 {Object.keys(errors).length} 项数据未加载，重试
            </button>
          )}
        </footer>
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
