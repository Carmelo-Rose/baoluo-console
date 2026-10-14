/** Attach the deployment bundle to the formal web profile, preserving user layers. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

const BUNDLE = 'baoluo-deployment-bundle'

export function ensureTenantProfile(home: string): void {
  const dir = join(home, 'profiles', 'web')
  const file = join(dir, 'package.json')
  mkdirSync(dir, {recursive:true})
  const manifest = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : {
    name:'dsh-profile-web',private:true,dependencies:{},
    dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']}},
  }
  const bundles: unknown = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || bundles.some(item => typeof item !== 'string')) throw new Error(`invalid web profile manifest: ${file}`)
  if (!bundles.includes(BUNDLE)) {
    bundles.push(BUNDLE)
    const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
    writeFileSync(temp,JSON.stringify(manifest,null,2)+'\n')
    renameSync(temp,file)
  }
  const patch = join(dir,'cordis.patch.yml')
  if (!existsSync(patch)) writeFileSync(patch,'[]\n')
}
