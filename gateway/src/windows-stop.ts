import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** Target one owner only. No network listener, restart loop or force-kill fallback. */
function owner(root: string): string {
  const row = JSON.parse(readFileSync(join(root, '.gateway-owner.lock'), 'utf8'))
  if (row.version !== 2 || typeof row.id !== 'string' || !/^[a-f0-9-]{36}$/.test(row.id)) throw new Error('unknown gateway owner')
  return 'Global\\BaoluoStop-' + row.id
}

function api() {
  const kernel = (createRequire(import.meta.url)('koffi') as typeof import('koffi')).load('kernel32.dll')
  return {
    create: kernel.func('void * __stdcall CreateEventW(void *, int, int, str16)'),
    open: kernel.func('void * __stdcall OpenEventW(uint32, int, str16)'),
    signal: kernel.func('int __stdcall SetEvent(void *)'),
    wait: kernel.func('uint32 __stdcall WaitForSingleObject(void *, uint32)'),
    close: kernel.func('int __stdcall CloseHandle(void *)'),
  }
}

export function listenForWindowsStop(root: string, stop: () => void): void {
  const { create, wait, close } = api()
  const event = create(null, 0, 0, owner(root))
  if (!event) throw new Error('could not create gateway stop event')
  const timer = setInterval(() => {
    const state = wait(event, 0)
    if (state === 258) return
    clearInterval(timer)
    close(event)
    if (state === 0) stop()
    else console.error('gateway: stop event unavailable')
  }, 250)
  timer.unref()
}

export async function requestWindowsStop(root: string): Promise<number> {
  if (process.platform !== 'win32') throw new Error('use SIGTERM on this platform')
  const { open, signal, close } = api()
  const target = owner(root)
  const event = open(2, 0, target) // EVENT_MODIFY_STATE
  if (!event) throw new Error('no matching gateway stop event')
  try {
    if (owner(root) !== target || !signal(event)) throw new Error('could not request gateway shutdown')
  } finally { close(event) }
  const deadline = performance.now() + 24000
  while (performance.now() < deadline) {
    await delay(100)
    try {
      if (owner(root) !== target) throw new Error('gateway owner changed while stopping')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    }
  }
  throw new Error('gateway shutdown not confirmed within 24s')
}
