import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

test('built tenant runner resolves an assigned launch and still owns its child over real IPC', async () => {
  const runner = fileURLToPath(new URL('../dist/tenant-runner.js',import.meta.url))
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'tenant-runner-ipc-')))
  const tenantRoot = join(root,'tenants')
  const home = join(tenantRoot,'alice')
  const sourceRoot = join(root,'gateway')
  const releaseRoot = join(root,'release')
  const stateRoot = join(root,'state')
  for (const dir of [home,join(sourceRoot,'roles'),releaseRoot,stateRoot]) mkdirSync(dir,{recursive:true})
  const sourceCli = join(sourceRoot,'legacy.js')
  const cli = join(releaseRoot,'bin.js')
  const sourcePolicy = join(sourceRoot,'model-selection-policy.cordis.patch.yml')
  const sourceAdmin = join(sourceRoot,'admin-surfaces.cordis.patch.yml')
  const targetPolicy = join(releaseRoot,'model-selection-policy.cordis.patch.yml')
  const targetAdmin = join(releaseRoot,'admin-surfaces.cordis.patch.yml')
  const rolePatch = join(sourceRoot,'roles','member.cordis.patch.yml')
  const routingFile = join(stateRoot,'model-routing.json')
  const deploymentsFile = join(stateRoot,'tenant-deployments.json')
  const put = (file,contents) => writeFileSync(file,contents)
  const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
  put(sourceCli,'legacy CLI marker')
  put(sourcePolicy,'legacy policy')
  put(sourceAdmin,'legacy admin policy')
  put(rolePatch,'live role policy')
  put(targetPolicy,'release policy')
  put(targetAdmin,'release admin policy')
  put(routingFile,'{"model":"release"}')
  put(cli,`process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),pid:process.pid,release:process.env.DSH_TENANT_RELEASE_ID,policy:process.env.DSH_MODEL_POLICY_REVISION,routing:process.env.DSH_MODEL_ROUTING_FILE,role:process.env.DSH_PERMISSION_MODE})+'\\n');setInterval(()=>{},1000)`)
  const registry = {
    version:1,
    revision:1,
    tenantRoot,
    releases:{'dsh-ipc':{repoRoot:releaseRoot,cli,cliSha256:digest(cli),sourceCli,patches:{
      [sourcePolicy]:{path:targetPolicy,sha256:digest(targetPolicy)},
      [sourceAdmin]:{path:targetAdmin,sha256:digest(targetAdmin)},
    }}},
    policies:{'policy-ipc':{file:routingFile,sha256:digest(routingFile),keyFile:join(stateRoot,'.qianwen-key')}},
    assignments:{alice:{releaseId:'dsh-ipc',policyRevision:'policy-ipc'}},
    defaults:{newTenants:null},
  }
  put(deploymentsFile,JSON.stringify(registry))
  const child = spawn(process.execPath,[runner,process.execPath,sourceCli,'web','--patch',sourcePolicy,'--patch',rolePatch,'--patch',sourceAdmin],{
    cwd:sourceRoot,
    env:{...process.env,DSH_HOME:home,DSH_TENANT_ROOT:join(home,'workspaces'),DSH_PERMISSION_MODE:'ask',DSH_TENANT_DEPLOYMENTS_FILE:deploymentsFile},
    stdio:['ignore','pipe','pipe','ipc'],windowsHide:true,
  })
  let payload
  try {
    const [data] = await once(child.stdout,'data')
    payload = JSON.parse(data.toString().trim())
    assert.deepEqual(payload.args,['web','--patch',targetPolicy,'--patch',rolePatch,'--patch',targetAdmin])
    assert.equal(payload.cwd,releaseRoot)
    assert.equal(payload.release,'dsh-ipc')
    assert.equal(payload.policy,'policy-ipc')
    assert.equal(payload.routing,routingFile)
    assert.equal(payload.role,'ask')
    assert.ok(payload.pid > 0)
    const exited = once(child,'exit')
    child.disconnect()
    await exited
    assert.throws(()=>process.kill(payload.pid,0),/ESRCH/)
  } finally {
    if (child.connected) child.disconnect()
    if (child.exitCode === null) child.kill()
    rmSync(root,{recursive:true,force:true})
  }
})
