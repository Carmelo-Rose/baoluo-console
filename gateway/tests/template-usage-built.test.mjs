import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, createHmac, randomBytes } from 'node:crypto'

async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

test('the shipped Gateway serves signed template counts from offline homes without changing data', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'baoluo-usage-built-'))
  const release = join(root, 'release'), data = join(root, 'data'), runtime = join(root, 'runtime')
  const key = 'isolated-fixture-service-key-for-built-api-test'
  let child, output = ''
  try {
    for (const dir of [join(release, 'dist'), join(data, 'config'), join(data, 'tenants'), runtime]) await mkdir(dir, { recursive: true })
    await cp(fileURLToPath(new URL('../dist/bin.js', import.meta.url)), join(release, 'dist/bin.js'))
    await writeFile(join(release, 'package.json'), '{"type":"module"}')
    for (const dep of ['js-yaml', 'argparse']) await cp(fileURLToPath(new URL('../node_modules/' + dep, import.meta.url)), join(release, 'node_modules', dep), { recursive: true })
    for (const pkg of ['dsh-base', 'dsh-web-app']) {
      const dir = join(runtime, 'node_modules/@deepseek-ai', pkg)
      await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'cordis.patch.yml'), '[]\n')
    }
    const templates = join(runtime, 'node_modules/@deepseek-ai/dsh-product-pipeline/templates')
    for (const [id, replaces] of [['cap-v1', undefined], ['cap-v2', 'cap-v1'], ['future-v1', undefined]]) {
      const dir = join(templates, id); await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'template.json'), JSON.stringify({version:id,replaces,detail:{name:{zh:id}}}))
    }
    const publicPort = await freePort(), adminPort = await freePort()
    const slash = value => value.replaceAll('\\', '/')
    await writeFile(join(data, 'config/gateway.config.yaml'), `listen:\n  host: 127.0.0.1\n  port: ${publicPort}\nharness:\n  repoRoot: '${slash(runtime)}'\ninternalAdmin:\n  port: ${adminPort}\n`)
    await writeFile(join(data, 'config/.admin-service-key'), key)
    await writeFile(join(data, 'config/users.yaml'), 'users:\n  - name: alice\n  - name: bob\n  - name: carol\n')
    const count = (workspaceId, workflowId, useCount, firstUsedAt) => ({workspaceId,workflowId,useCount,firstUsedAt,lastUsedAt:firstUsedAt+1000})
    const usage = async (user, values) => {
      const dir = join(data, 'tenants', user, 'storages'); await mkdir(dir, {recursive:true})
      const file = join(dir, 'product_template_usage.json')
      await writeFile(file, JSON.stringify({unit:{name:'product_template_usage',version:1},global:null,tables:{templates:Object.fromEntries(values.map((value,i)=>[String(i),value]))}}))
      return file
    }
    const alice = await usage('alice', [count('workspace-a','cap-v2',3,1000),count('workspace-b','cap-v2',2,2000)])
    const bob = await usage('bob', [count('workspace-a','cap-v2',4,3000),count('workspace-a','removed-v1',1,1000)])
    const before = await readFile(alice, 'utf8')
    child = spawn(process.execPath, [join(release, 'dist/bin.js'), 'serve'], {cwd:release,env:{...process.env,DSH_GATEWAY_DATA:data},stdio:['ignore','pipe','pipe'],windowsHide:true})
    child.stdout.on('data', x => { output += x }); child.stderr.on('data', x => { output += x })
    const base = `http://127.0.0.1:${adminPort}`
    let ready = false
    for (let i=0;i<80;i++) {
      if (child.exitCode !== null) throw new Error('built Gateway exited: '+output)
      try { ready = (await fetch(base+'/internal/admin/v1/status')).status === 401 } catch {}
      if (ready) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(ready, output)
    const signed = uri => {
      const actor='fixture-operator', timestamp=String(Date.now()), nonce=randomBytes(16).toString('hex')
      const message=['GET',uri,actor,timestamp,nonce,createHash('sha256').update('').digest('hex'),''].join('\n')
      return {authorization:'Bearer '+key,'x-baoluo-actor':actor,'x-baoluo-timestamp':timestamp,'x-baoluo-nonce':nonce,'x-baoluo-signature':createHmac('sha256',key).update(message).digest('hex')}
    }
    const uri='/internal/admin/v1/product-template-usage'
    assert.equal((await fetch(base+uri)).status,401)
    const response=await fetch(base+uri,{headers:signed(uri)})
    assert.equal(response.status,200)
    const report=await response.json()
    assert.equal(report.catalogError,undefined)
    assert.deepEqual(report.templates.map(x=>[x.workflowId,x.useCount,x.tenantCount]),[['cap-v2',9,2],['removed-v1',1,1],['future-v1',0,0]])
    assert.equal(report.templates[0].firstUsedAt,1000); assert.equal(report.templates[0].lastUsedAt,4000)
    assert.equal(report.tenants.find(x=>x.user==='carol').recorded,false)
    assert.equal(await readFile(alice,'utf8'),before)
    const filtered=uri+'?tenant=bob'
    const filteredReport=await (await fetch(base+filtered,{headers:signed(filtered)})).json()
    assert.equal(filteredReport.templates[0].useCount,4)
    const traversal=uri+'?tenant=..%2Fconfig'
    assert.equal((await fetch(base+traversal,{headers:signed(traversal)})).status,400)
    await writeFile(bob,'{"unit":{"name":"product_template_usage","version":2},"tables":{"templates":{}}}')
    const invalid=await (await fetch(base+uri,{headers:signed(uri)})).json()
    assert.ok(invalid.tenants.find(x=>x.user==='bob').error)
    assert.equal(invalid.templates[0].useCount,5)
    const statusUri='/internal/admin/v1/status'
    const status=await (await fetch(base+statusUri,{headers:signed(statusUri)})).json()
    assert.deepEqual(status.tenants,[])
    assert.equal((await fetch(`http://127.0.0.1:${publicPort}/__gw/status`)).status,200)
  } finally {
    if (child && child.exitCode === null) { child.kill(); await new Promise(resolve=>child.once('exit',resolve)) }
    await rm(root,{recursive:true,force:true})
  }
})
