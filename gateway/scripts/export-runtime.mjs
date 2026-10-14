/** Pack the validated deployment build and install it outside the DSH workspace. */
import { createHash } from 'node:crypto'
import { globSync, mkdirSync, readFileSync, writeFileSync, readdirSync, copyFileSync, existsSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareManagementSource, sealManagement } from './prepare-management.mjs'

const [sourceArg, outputArg, bundleTarball] = process.argv.slice(2)
if (!sourceArg || !outputArg || !bundleTarball) throw new Error('usage: node --import tsx/esm export-runtime.mjs <DSH build> <output> <Baoluo bundle tarball>')
const source = resolve(sourceArg), output = resolve(outputArg)
if (existsSync(output)) throw new Error(`runtime output already exists: ${output}; use a new release directory`)
const policy = resolve(import.meta.dirname, '..')
const preparedManagement = await prepareManagementSource(source, policy)
// A Baoluo deployment profile may differ from an official upstream release profile;
// its build record must still match every generated client byte.
const { readClientBuildRecord } = await import(pathToFileURL(join(source, 'scripts/client-build-environment.ts')))
const record = readClientBuildRecord(source)
const pnpm = join(source, 'node_modules/pnpm/bin/pnpm.cjs')
const tarballs = join(output, 'tarballs')
mkdirSync(tarballs, {recursive:true})
const manifests = globSync(['packages/*/*/package.json','apps/cli/package.json','vendor/*/package.json','native/system/package.json'], {cwd:source})
const members = manifests.map(file => ({file:join(source,file), manifest:JSON.parse(readFileSync(join(source,file),'utf8'))}))
  .filter(({manifest}) => manifest.name?.startsWith('@deepseek-ai/') && !manifest.name.includes('test-'))
const versions = Object.fromEntries(members.map(({manifest}) => [manifest.name,manifest.version]))
async function run(args, cwd) {
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath,args,{cwd,stdio:'inherit',windowsHide:true})
    child.once('error',fail); child.once('exit',code => code === 0 ? ok() : fail(new Error(`artifact command failed: ${code}`)))
  })
}
let index = 0
await Promise.all(Array.from({length:4},async () => {
  while (index < members.length) {
    const member = members[index++]
    await run([pnpm,'--dir',resolve(member.file,'..'),'pack','--pack-destination',tarballs],source)
  }
}))
const dependencies = Object.fromEntries(readdirSync(tarballs).filter(file=>file.endsWith('.tgz')).map(file => {
  const name = members.find(({manifest}) => file === `${manifest.name.replace('@','').replace('/','-')}-${manifest.version}.tgz`)?.manifest.name
  if (!name) throw new Error(`unknown tarball ${file}`)
  return [name,`file:tarballs/${file}`]
}))
writeFileSync(join(output,'package.json'),JSON.stringify({name:'baoluo-dsh-runtime',version:'1.0.0',private:true,type:'module',dependencies},null,2))
copyFileSync(bundleTarball,join(tarballs,basename(bundleTarball)))
dependencies['baoluo-deployment-bundle'] = `file:tarballs/${basename(bundleTarball)}`
writeFileSync(join(output,'package.json'),JSON.stringify({name:'baoluo-dsh-runtime',version:'1.0.0',private:true,type:'module',dependencies},null,2))
writeFileSync(join(output,'provenance.json'),JSON.stringify({clientBuild:record,versions,packed:readdirSync(tarballs).filter(f=>f.endsWith('.tgz')).map(file=>({file,sha256:createHash('sha256').update(readFileSync(join(tarballs,file))).digest('hex')}))},null,2))
await run([resolve(process.execPath,'..','node_modules/npm/bin/npm-cli.js'),'install','--include=optional','--no-audit','--no-fund'],output)
const managementRelease = await sealManagement(source, output, policy, preparedManagement, record)
console.log(`runtime and management definitions sealed: ${managementRelease}`)
