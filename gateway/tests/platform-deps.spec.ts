import { describe, expect, it } from 'vitest'
import { assertPlatformInstall, parseTarget, selectPlatformPackages } from '../scripts/platform-deps.mjs'

const CUA = '@deepseek-ai/dsh-experimental-cua-macos'
const REQUIRED = ['node-pty', 'koffi', 'sharp', '@deepseek-ai/dsh-web-frontend']

function manifests() {
  return [
    { name: '@deepseek-ai/dsh-cli', dependencies: { 'node-pty': '1.2.0', koffi: '2.0.0', sharp: '0.35.5' }, optionalDependencies: { [CUA]: '0.2.2-rc.1' } },
    { name: 'node-pty', version: '1.2.0' },
    { name: 'koffi', version: '2.0.0' },
    { name: 'sharp', version: '0.35.5' },
    { name: '@deepseek-ai/dsh-web-frontend', version: '0.2.2-rc.1' },
    { name: CUA, version: '0.2.2-rc.1', os: ['darwin'] },
    { name: '@deepseek-ai/dsh-linux-tool', os: ['linux'], cpu: ['x64'] },
  ]
}

function picked(target: string) {
  return selectPlatformPackages(manifests(), parseTarget(target))
}

describe('platform root dependencies', () => {
  it('keeps required packages and drops darwin-only ones on win32 and linux', () => {
    const win = picked('win32-x64')
    const linux = picked('linux-x64')
    const darwin = picked('darwin')
    for (const name of REQUIRED) {
      expect(win.dependencies).toContain(name)
      expect(linux.dependencies).toContain(name)
      expect(darwin.dependencies).toContain(name)
    }
    expect(win.dependencies).not.toContain(CUA)
    expect(win.optionalDependencies).not.toContain(CUA)
    expect(win.omitted).toContain(CUA)
    expect(linux.omitted).toContain(CUA)
    expect(linux.dependencies).toContain('@deepseek-ai/dsh-linux-tool')
    expect(win.omitted).toContain('@deepseek-ai/dsh-linux-tool')
    expect(darwin.optionalDependencies).toContain(CUA)
    expect(darwin.dependencies).not.toContain('@deepseek-ai/dsh-linux-tool')
    const byName = new Map(manifests().map(manifest => [manifest.name, manifest]))
    expect(() => assertPlatformInstall(win.dependencies.map(name => byName.get(name)), parseTarget('win32-x64'))).not.toThrow()
    expect(() => assertPlatformInstall([{ name: CUA, os: ['darwin'] }], parseTarget('win32-x64'))).toThrow(/EBADPLATFORM/u)
  })

  it('refuses to drop a hard dependency that cannot install', () => {
    const rows = [
      { name: '@deepseek-ai/dsh-cli', dependencies: { [CUA]: '0.2.2-rc.1' } },
      { name: CUA, os: ['darwin'] },
      { name: 'node-pty' },
    ]
    expect(() => selectPlatformPackages(rows, parseTarget('win32-x64'))).toThrow(/required package @deepseek-ai\/dsh-experimental-cua-macos/u)
  })
})
