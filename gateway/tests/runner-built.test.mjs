import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('built tenant owner kills its DSH child when the Gateway IPC pipe disappears', async () => {
  const runner = fileURLToPath(new URL('../dist/tenant-runner.js',import.meta.url))
  const child = spawn(process.execPath,[runner,process.execPath,'-e','console.log(process.pid); setInterval(()=>{},1000)'],{stdio:['ignore','pipe','pipe','ipc'],windowsHide:true})
  let pid
  try {
    const [data] = await once(child.stdout,'data')
    pid = Number(data.toString().trim())
    assert.ok(pid > 0)
    const exited = once(child,'exit')
    child.disconnect()
    await exited
    assert.throws(()=>process.kill(pid,0),/ESRCH/)
  } finally {
    if (child.connected) child.disconnect()
    if (child.exitCode === null) child.kill()
  }
})
