/** Stop the installed DSH process tree when the owning Gateway disappears. */
import { spawn, spawnSync } from 'node:child_process'

const [node, ...args] = process.argv.slice(2)
if (!node || !process.send) throw new Error('tenant runner requires a Gateway IPC owner and Node executable')
const child = spawn(node, args, { stdio: ['ignore', 'inherit', 'inherit'], env: process.env, windowsHide: true })
let stopping = false
function stop(): void {
  if (stopping) return
  stopping = true
  if (child.pid !== undefined) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {stdio:'ignore',windowsHide:true})
    else child.kill('SIGTERM')
  }
  process.exit(0)
}
process.on('disconnect', stop)
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
child.once('error', error => { stopping = true; process.stderr.write(`tenant runner: ${error.message}\n`); process.exit(1) })
child.once('exit', code => { stopping = true; process.exit(code ?? 1) })
