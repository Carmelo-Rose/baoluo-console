import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { confirmStopHold, readStopHolds, recordJobAttachment, tenantJobName } from './luopan-holds.ts'
import { createWindowsTenantJob, observeWindowsTenantJob, type WindowsTenantJob } from './windows-tenant-job.ts'

interface Attachment {
  root: string
  user: string
  id: string
  version: string
  name: string
  runnerPid: number
}

// Start outside the Job. No tenant code may run until the observer holds
// both the original process handle and the Job containing that process.
export async function startObservedJob(root: string, user: string, id: string): Promise<WindowsTenantJob> {
  // The parent publishes the PID immediately after spawn. Never authorize
  // tenant launch from the pre-spawn reservation with PID zero.
  const deadline = performance.now() + 3000
  let hold = readStopHolds(root).find(row => row.user === user)
  while (hold?.id === id && hold.pid === 0 && performance.now() < deadline) {
    await delay(20)
    hold = readStopHolds(root).find(row => row.user === user)
  }
  if (!hold || hold.id !== id || hold.pid !== process.pid || hold.confirmed || hold.state) throw new Error('runner reservation mismatch')
  const name = tenantJobName(hold.version)
  const observer = spawn(process.execPath, [process.argv[1]!, '--observe-tenant-job'], {
    // Keep the observer out of libuv's parent-lifetime Job as well.
    cwd: dirname(process.argv[1]!), detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Job observer did not attach')), 5000)
    observer.once('error', error => { clearTimeout(timer); reject(error) })
    observer.once('exit', () => { clearTimeout(timer); reject(new Error('Job observer exited before attachment')) })
    observer.once('message', reply => {
      clearTimeout(timer)
      if (reply !== name) reject(new Error('Job observer identity mismatch'))
      else resolve()
    })
  })
  const job = createWindowsTenantJob(name)
  observer.send({ root, user, id, runnerPid: process.pid, name, version: hold.version } satisfies Attachment)
  await ready
  return job
}

export async function observeUntilEmpty(): Promise<void> {
  const attachment = await new Promise<Attachment>((resolve, reject) => {
    process.once('disconnect', () => reject(new Error('runner disconnected before Job attachment')))
    process.once('message', resolve)
  })
  const { root, user, id, version, name, runnerPid } = attachment
  if (runnerPid !== process.ppid || !Number.isSafeInteger(runnerPid) || runnerPid <= 0) throw new Error('wrong Job parent')
  const job = observeWindowsTenantJob(name, runnerPid)
  try {
    if (!process.send) throw new Error('missing runner IPC')
    if (name !== tenantJobName(version)) throw new Error('wrong Job generation')
    const attachedVersion = recordJobAttachment(root, user, id, runnerPid, version)
    process.send(name)
    // IPC loss alone cannot prove exit. Keep the native handle until signalled.
    while (!job.runnerExited()) await delay(process.connected ? 250 : 20)
    if (job.activeProcesses() !== 0) job.terminate()
    const deadline = performance.now() + 8000
    while (job.activeProcesses() !== 0) {
      if (performance.now() >= deadline) throw new Error('Windows Job drain timed out')
      await delay(25)
    }
    const hold = readStopHolds(root).find(row => row.user === user)
    if (hold?.id === id && !hold.confirmed) confirmStopHold(root, user, id, runnerPid, attachedVersion)
  } finally {
    job.close()
  }
}
