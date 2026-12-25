import { createRequire } from 'node:module'

type NativeHandle = bigint | object
type Koffi = { load(name: string): { func<T = number>(signature: string): (...args: unknown[]) => T } }
const require = createRequire(import.meta.url)

const ERROR_ALREADY_EXISTS = 183
const JOB_OBJECT_QUERY = 0x0004
const JOB_OBJECT_TERMINATE = 0x0008
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const SYNCHRONIZE = 0x00100000
const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 258

/** A non-inheritable Job handle held by the runner until its process exits. */
export interface WindowsTenantJob {
  activeProcesses(): number
}

/** Only the observer outside the Job may hold this second handle. */
export interface WindowsTenantJobObserver extends WindowsTenantJob {
  runnerExited(): boolean
  terminate(): void
  close(): void
}

function validateName(name: string): void {
  if (typeof name !== 'string' || !/^(?:Local|Global)\\[^\\\0]+$/u.test(name)) throw new Error('invalid tenant Job name')
}

function loadJobApi() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('tenant Job requires Windows x64')
  const koffi: Koffi = require('koffi')
  const kernel = koffi.load('kernel32.dll')
  const query = kernel.func('int __stdcall QueryInformationJobObject(void *, int, void *, uint32, void *)')
  const closeHandle = kernel.func('int __stdcall CloseHandle(void *)')
  const lastError = kernel.func('uint32 __stdcall GetLastError(void)')
  const current = kernel.func<NativeHandle>('void * __stdcall GetCurrentProcess(void)')

  function failure(operation: string): Error {
    return new Error(operation + ' failed: ' + String(lastError()))
  }

  function close(handle: NativeHandle): void {
    if (!closeHandle(handle)) throw failure('CloseHandle')
  }

  function activeProcesses(job: NativeHandle): number {
    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses on Windows x64.
    const accounting = Buffer.alloc(48)
    if (!query(job, 1, accounting, accounting.length, null)) throw failure('QueryInformationJobObject')
    return accounting.readUInt32LE(40)
  }

  return { kernel, lastError, failure, current, close, activeProcesses }
}

/** A machine-wide name lets a new console session inspect the same Job.
 * Only accept an absent runner AND an empty or destroyed Job. An access
 * error, a reused PID or a different machine must never count as exit.
 */
export function isPreviousJobGone(name: string, pid: number): boolean {
  validateName(name)
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try { process.kill(pid, 0); return false }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false }
  const { kernel, lastError, close, activeProcesses } = loadJobApi()
  const open = kernel.func<NativeHandle | null>('void * __stdcall OpenJobObjectW(uint32, int, str16)')
  const handle = open(JOB_OBJECT_QUERY, 0, name)
  if (handle === null) return lastError() === 2 // ERROR_FILE_NOT_FOUND only
  try { return activeProcesses(handle) === 0 } finally { close(handle) }
}

/** Assign the runner before launching tenants. Use a fresh random name for observation. */
export function createWindowsTenantJob(name?: string): WindowsTenantJob {
  if (name !== undefined) validateName(name)
  const { kernel, lastError, failure, current, close, activeProcesses } = loadJobApi()
  const create = kernel.func<NativeHandle | null>('void * __stdcall CreateJobObjectW(void *, str16)')
  const set = kernel.func('int __stdcall SetInformationJobObject(void *, int, void *, uint32)')
  const assign = kernel.func('int __stdcall AssignProcessToJobObject(void *, void *)')
  const job = create(null, name ?? null)
  const error = lastError()
  if (job === null) throw new Error('CreateJobObjectW failed: ' + String(error))
  try {
    // CreateJobObjectW also succeeds for an existing Job. Never change its limits or join it.
    if (name !== undefined && error === ERROR_ALREADY_EXISTS) throw new Error('Windows tenant Job already exists')
    const limits = Buffer.alloc(144)
    limits.writeUInt32LE(0x2000, 16) // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!set(job, 9, limits, limits.length)) throw failure('SetInformationJobObject')
    if (!assign(job, current())) throw failure('AssignProcessToJobObject')
    return { activeProcesses: () => activeProcesses(job) }
  } catch (error) {
    close(job)
    throw error
  }
}

/**
 * Pin the runner and its exact Job before tenant launch. Spawn the observer before
 * the runner joins the Job. Close both handles after observing an empty Job or on
 * failure, since the observer's handle also keeps kill-on-last-close from firing.
 */
export function observeWindowsTenantJob(name: string, runnerPid: number): WindowsTenantJobObserver {
  validateName(name)
  if (!Number.isInteger(runnerPid) || runnerPid <= 0 || runnerPid > 0xffffffff) throw new Error('invalid tenant runner PID')
  const { kernel, failure, current, close, activeProcesses } = loadJobApi()
  const openJob = kernel.func<NativeHandle | null>('void * __stdcall OpenJobObjectW(uint32, int, str16)')
  const openProcess = kernel.func<NativeHandle | null>('void * __stdcall OpenProcess(uint32, int, uint32)')
  const isMember = kernel.func('int __stdcall IsProcessInJob(void *, void *, void *)')
  const wait = kernel.func('uint32 __stdcall WaitForSingleObject(void *, uint32)')
  const terminate = kernel.func('int __stdcall TerminateJobObject(void *, uint32)')
  const job = openJob(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, 0, name)
  if (job === null) throw failure('OpenJobObjectW')
  let runner: NativeHandle | null = null
  let closed = false

  const dispose = (): void => {
    if (closed) return
    closed = true
    try {
      if (runner !== null) close(runner)
    } finally {
      close(job)
    }
  }

  try {
    runner = openProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, runnerPid)
    if (runner === null) throw failure('OpenProcess')
    const member = Buffer.alloc(4)
    if (!isMember(runner, job, member)) throw failure('IsProcessInJob(runner)')
    if (!member.readInt32LE()) throw new Error('runner is outside the specified tenant Job')
    if (!isMember(current(), job, member)) throw failure('IsProcessInJob(observer)')
    if (member.readInt32LE()) throw new Error('observer must be outside the tenant Job')
  } catch (error) {
    dispose()
    throw error
  }

  function assertOpen(): void {
    if (closed) throw new Error('tenant Job observer is closed')
  }

  function runnerExited(): boolean {
    assertOpen()
    const result = wait(runner, 0)
    if (result === WAIT_OBJECT_0) return true
    if (result === WAIT_TIMEOUT) return false
    throw failure('WaitForSingleObject')
  }

  return {
    runnerExited,
    activeProcesses() {
      assertOpen()
      return activeProcesses(job)
    },
    terminate() {
      if (!runnerExited()) throw new Error('cannot terminate the tenant Job while its runner is alive')
      if (!terminate(job, 1)) throw failure('TerminateJobObject')
    },
    close: dispose,
  }
}
