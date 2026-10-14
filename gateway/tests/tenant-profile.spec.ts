import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { ensureTenantProfile } from '../src/tenant-profile.ts'

it('attaches the shipped dependency bundle while preserving existing profile preferences and custom bundles', () => {
  const home=mkdtempSync(join(tmpdir(),'baoluo-profile-'))
  try {
    const dir=join(home,'profiles','web'); mkdirSync(dir,{recursive:true})
    const original={name:'custom-web',private:true,dependencies:{'company-plugin':'1.0.0'},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','company-bundle']}}}
    writeFileSync(join(dir,'package.json'),JSON.stringify(original));writeFileSync(join(dir,'cordis.patch.yml'),'# user-owned preference\n[]\n')
    ensureTenantProfile(home);ensureTenantProfile(home)
    const manifest=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))
    expect(manifest.dependencies).toEqual(original.dependencies)
    expect(manifest.dsh.profile.bundles).toEqual([...original.dsh.profile.bundles,'baoluo-deployment-bundle'])
    expect(readFileSync(join(dir,'cordis.patch.yml'),'utf8')).toBe('# user-owned preference\n[]\n')
    writeFileSync(join(dir,'package.json'),'{"dsh":{"profile":{"bundles":42}}}')
    expect(()=>ensureTenantProfile(home)).toThrow(/invalid web profile/)
  } finally {rmSync(home,{recursive:true,force:true})}
})
