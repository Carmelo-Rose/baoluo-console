import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/index.css'
import { ThemeProvider } from '@/context/theme-provider'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Toaster } from '@/components/ui/sonner'
import { api, send, ApiError, type Session } from './baoluo/core'
import { ConsoleProvider } from './baoluo/provider'
import { Workspace } from './baoluo/workspace'
import './styles/index.css'

export function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [wait, setWait] = useState(true)
  const [error, setError] = useState('')
  const expire = useCallback(() => setSession(null), [])
  async function load() {
    try {
      setSession(await api<Session>('/api/auth/me'))
      setError('')
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401))
        setError('服务暂不可用，请检查管理台后端。')
    } finally {
      setWait(false)
    }
  }
  useEffect(() => {
    const timer = setTimeout(() => void load(), 0)
    return () => clearTimeout(timer)
  }, [])
  async function login(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    setWait(true)
    try {
      await send('POST', '/api/auth/login', Object.fromEntries(fields))
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败')
      setWait(false)
    }
  }
  if (session)
    return (
      <ConsoleProvider session={session} expire={expire}>
        <Workspace />
      </ConsoleProvider>
    )
  return (
    <div className='grid min-h-svh place-items-center p-5'>
      <form
        className='w-full max-w-sm space-y-5 rounded-xl border p-7 shadow-sm'
        onSubmit={login}
      >
        <h1 className='text-xl font-semibold'>Baoluo 管理台</h1>
        {wait ? (
          <p role='status'>正在连接管理台…</p>
        ) : (
          <>
            <Input
              required
              autoComplete='username'
              aria-label='账号'
              name='username'
              placeholder='管理账号'
            />
            <Input
              required
              autoComplete='current-password'
              aria-label='密码'
              type='password'
              name='password'
              placeholder='密码'
            />
            {error && (
              <p role='alert' className='text-sm text-destructive'>
                {error}
              </p>
            )}
            <Button className='w-full'>登录</Button>
            <Button
              type='button'
              variant='ghost'
              className='w-full'
              onClick={() => void load()}
            >
              重新连接
            </Button>
          </>
        )}
      </form>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(
  <ThemeProvider defaultTheme='light' storageKey='baoluo-react-theme'>
    <App />
    <Toaster richColors />
  </ThemeProvider>
)
