/**
 * @vitest-environment jsdom
 *
 * The admin console is one inline page. These tests boot that page against a
 * fake `/__gw/admin/api` so the luopan nav and the recipient search run the
 * same script the browser runs.
 */

import { renderAdminPage } from '../src/admin-page.ts'
import { vi } from 'vitest'
vi.stubGlobal('CSS', { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, character => '\\' + character) })

const people = [
  { name: 'ann', displayName: '安安', role: 'admin' },
  { name: 'lisi', displayName: '李四', role: 'member' },
  { name: 'zhangsan', displayName: '张三', role: 'member' },
]

function rolesPayload() {
  return {
    writable: true,
    catalogReady: true,
    catalog: { keys: [] },
    features: [],
    adminRoles: ['admin'],
    defaultRole: 'member',
    roles: [],
    users: people.map(user => ({
      ...user, hasPassword: true, explicit: true, running: false, stale: false, port: 0,
    })),
  }
}

function settingsPayload(enabled: boolean) {
  return {
    tenantRoot: '/workspace/baoluo-lab/fixtures',
    runtime: {
      listen: '0.0.0.0:9090', tenantRoot: '/workspace/baoluo-lab/fixtures', repoRoot: '/workspace/baoluo-lab/fixtures', patches: [], rolePatches: {},
      adminRoles: ['admin'], defaultRole: 'member', overlayDir: '', featureCatalogFile: 'gateway/features.yaml',
      maxActive: 8, idleTimeout: '不回收', startupTimeout: '1 分钟', sessionMaxAge: '7 天', loginLinkTtl: '1 天',
    },
    template: { path: '', source: 'config', configPath: '', summary: null },
    luopan: {
      enabled,
      lanes: enabled ? [{
        name: 'main',
        scopePrefixes: ['video_order'],
        source: 'config',
        recipients: [
          { user: 'ann', displayName: '安安', registered: true, workspace: 'x', workspaceName: '罗盘报告' },
          { user: 'ghost', displayName: '', registered: false, workspace: '', workspaceName: '' },
        ],
      }] : [],
    },
    users: people.map(user => ({ name: user.name, displayName: user.displayName })),
  }
}

function mount(enabled: boolean): void {
  const html = renderAdminPage('ann')
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  document.body.innerHTML = parsed.body.innerHTML
  const script = parsed.querySelector('script')?.textContent ?? ''
  window.fetch = (async (path: string) => ({
    ok: true,
    text: async () => JSON.stringify(String(path).includes('/settings') ? settingsPayload(enabled) : rolesPayload()),
  })) as typeof fetch
  new Function(script)()
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

function laneInput(index: number): HTMLInputElement {
  const input = document.querySelector(`[data-lane-query="main"][data-index="${index}"]`)
  if (!(input instanceof HTMLInputElement)) throw new Error(`missing recipient input ${index}`)
  return input
}

describe('admin console luopan page', () => {
  it('keeps luopan off the settings page and hides its nav until the gateway has a token', () => {
    const html = renderAdminPage('ann')
    expect(html).toContain('id="nav-luopan" hidden')
    expect(html).toContain('data-panel="luopan"')
    expect(html).not.toContain('罗盘报告收件人')
    const settings = html.slice(html.indexOf('data-panel="settings"'), html.indexOf('data-panel="audit"'))
    expect(settings).not.toContain('id="lanes"')
  })

  it('shows the luopan nav and filters recipients by name, login, or role', async () => {
    mount(true)
    await settle()
    const nav = document.querySelector('#nav-luopan')
    if (!(nav instanceof HTMLElement)) throw new Error('missing luopan nav')
    expect(nav.hidden).toBe(false)

    window.location.hash = '#luopan'
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await settle()
    expect(document.querySelector('[data-panel="luopan"]')?.hasAttribute('hidden')).toBe(false)
    expect(laneInput(0).value).toBe('安安（ann）')
    expect(document.body.textContent).toContain('投递时跳过')

    laneInput(0).focus()
    laneInput(0).value = '李'
    laneInput(0).dispatchEvent(new Event('input', { bubbles: true }))
    let options = [...document.querySelectorAll('.picker-opt')].map(option => option.textContent)
    expect(options).toEqual(['李四lisi · member'])

    const choice = document.querySelector('.picker-opt')
    if (!(choice instanceof HTMLElement)) throw new Error('missing option')
    choice.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(laneInput(0).value).toBe('李四（lisi）')

    document.querySelector('[data-lane-add="main"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const added = laneInput(2)
    expect(document.activeElement).toBe(added)
    added.value = 'admin'
    added.dispatchEvent(new Event('input', { bubbles: true }))
    options = [...document.querySelectorAll('.picker-opt')].map(option => option.textContent)
    expect(options).toEqual(['安安ann · admin'])

    added.value = ''
    added.dispatchEvent(new Event('input', { bubbles: true }))
    expect([...document.querySelectorAll('.picker-opt')].map(option => option.textContent)).toEqual([
      '安安ann · admin',
      '张三zhangsan · member',
    ])
    added.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(laneInput(2).value).toBe('安安（ann）')

    window.fetch = (async (path: string) => ({
      ok: true,
      text: async () => JSON.stringify(String(path).includes('/settings') ? settingsPayload(false) : rolesPayload()),
    })) as typeof fetch
    window.location.hash = '#settings'
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await settle()
    expect(nav.hidden).toBe(true)
    window.location.hash = '#luopan'
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await settle()
    expect(window.location.hash).toBe('#users')
  })
})
