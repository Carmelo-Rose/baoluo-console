import { createRequire } from 'node:module'

type Koffi = { load(name: string): { func<T = number>(signature: string): (...args: unknown[]) => T } }
type Handle = bigint | number | object
const require = createRequire(import.meta.url)
const QUERY = 0x1000
const SYNC = 0x00100000

function loadApi() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows owner guard requires Windows x64')
  const kernel = (require('koffi') as Koffi).load('kernel32.dll')
  const create = kernel.func<Handle | null>('void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)')
  const close = kernel.func('int __stdcall CloseHandle(void *)')
  const lastError = kernel.func('uint32 __stdcall GetLastError(void)')
  const current = kernel.func<Handle>('void * __stdcall GetCurrentProcess(void)')
  const open = kernel.func<Handle | null>('void * __stdcall OpenProcess(uint32, int, uint32)')
  const wait = kernel.func('uint32 __stdcall WaitForSingleObject(void *, uint32)')
  const times = kernel.func('int __stdcall GetProcessTimes(void *, void *, void *, void *, void *)')
  function failure(operation: string): Error { return new Error(operation + ' failed: ' + String(lastError())) }
  function dispose(handle: Handle): void { if (!close(handle)) throw failure('CloseHandle') }
  function creation(handle: Handle): string {
    const created = Buffer.alloc(8), exited = Buffer.alloc(8), kernelTime = Buffer.alloc(8), userTime = Buffer.alloc(8)
    if (!times(handle, created, exited, kernelTime, userTime)) throw failure('GetProcessTimes')
    return created.readBigUInt64LE().toString()
  }
  return { create, lastError, current, open, wait, failure, dispose, creation }
}

/** Hold a non-inheritable, non-shareable file handle until the lease is released. */
export function acquireWindowsOwnerGuard(path: string) {
  const api = loadApi()
  const handle = api.create(path, 0xC0000000, 0, null, 4, 0x80, null) // OPEN_ALWAYS, no sharing
  if (handle === null || handle === -1 || handle === -1n || handle === 0xffffffffffffffffn) {
    const error = api.lastError()
    if (error === 32 || error === 33) throw new Error('EEXIST: Windows owner guard is already held')
    throw new Error('CreateFileW owner guard failed: ' + String(error))
  }
  let created: string
  try { created = api.creation(api.current()) } catch (error) { api.dispose(handle); throw error }
  let closed = false
  return {
    created,
    close() { if (!closed) { api.dispose(handle); closed = true } },
    hasExited(pid: number, expectedCreation: string): boolean {
      if (closed) throw new Error('Windows owner guard is closed')
      const processHandle = api.open(QUERY | SYNC, 0, pid)
      if (processHandle === null) {
        const error = api.lastError()
        if (error === 87) return true // ERROR_INVALID_PARAMETER: no such PID
        throw new Error('OpenProcess owner failed: ' + String(error))
      }
      try {
        if (api.creation(processHandle) !== expectedCreation) return false
        const result = api.wait(processHandle, 0)
        if (result === 0) return true
        if (result === 258) return false
        throw api.failure('WaitForSingleObject owner')
      } finally { api.dispose(processHandle) }
    },
  }
}
