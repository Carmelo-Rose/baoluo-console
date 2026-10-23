import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import ArcoVue from '@arco-design/web-vue'
import Settings from '../src/views/Settings.vue'
import { useConsole } from '../src/store'
import type { ModelProvider } from '../src/types'

const provider: ModelProvider = { id: 'baoluo-test', name: 'Mock Vendor', api: 'openai-completions', baseURL: 'https://mock.example/v1', models: ['mock-chat'], hasKey: true }

async function page() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useConsole()
  store.settings = {
    template: { path: '', source: 'config', configPath: '' }, luopan: { enabled: false, lanes: [] }, users: [], runtime: {}, modelProviders: [],
  }
  const refresh = vi.spyOn(store, 'refreshBaoluo').mockImplementation(async () => {})
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: Settings }] })
  await router.push('/'); await router.isReady()
  const wrapper = mount(Settings, { attachTo: document.body, global: { plugins: [pinia, router, ArcoVue] } })
  await flushPromises()
  const click = async (label: string) => {
    const button = [...document.body.querySelectorAll('button')].find(node => node.textContent?.trim() === label)
    expect(button, `button ${label}`).toBeTruthy()
    ;(button as HTMLButtonElement).click()
    await flushPromises()
  }
  const fill = async (label: string, value: string) => {
    const input = document.body.querySelector(`[aria-label="${label}"]`)
    expect(input, `input ${label}`).toBeTruthy()
    await new DOMWrapper(input!).setValue(value)
  }
  return { wrapper, store, refresh, click, fill }
}

beforeEach(() => { vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}')) })
afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks() })

it('adds, edits and saves a provider while keeping the stored key masked', async () => {
  const { wrapper, store, click, fill } = await page()
  await click('新增供应商')
  await fill('供应商名称', provider.name)
  await fill('API 地址', provider.baseURL)
  await fill('可用模型 ID', 'mock-chat')
  await fill('API 密钥', 'fake-test-key-only')
  await click('保存')
  const writes = vi.mocked(fetch).mock.calls.filter(([path, options]) => String(path).includes('model-providers') && options?.method === 'POST')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(String(writes[0]![1]?.body)).apiKey).toBe('fake-test-key-only')
  expect(document.body.textContent).not.toContain('fake-test-key-only')
  store.settings!.modelProviders = [provider]
  await flushPromises()
  await click('编辑')
  expect((document.body.querySelector('[aria-label="API 密钥"]') as HTMLInputElement).value).toBe('')
  await fill('供应商名称', 'Updated Vendor')
  await click('保存')
  const edits = vi.mocked(fetch).mock.calls.filter(([path, options]) => String(path).includes('model-providers/') && options?.method === 'PUT')
  expect(edits).toHaveLength(1)
  expect(JSON.parse(String(edits[0]![1]?.body)).apiKey).toBe('')
  wrapper.unmount()
})

it('keeps an errored draft, blocks duplicate submission and clears it on cancel', async () => {
  const { wrapper, click, fill } = await page()
  await click('新增供应商')
  await fill('供应商名称', provider.name)
  await fill('API 地址', provider.baseURL)
  await fill('可用模型 ID', 'mock-chat')
  await fill('API 密钥', 'fake-test-key-only')
  let resolve!: (response: Response) => void
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const save = [...document.body.querySelectorAll('button')].find(node => node.textContent?.trim() === '保存') as HTMLButtonElement
  save.click(); save.click()
  expect(vi.mocked(fetch).mock.calls.filter(([path]) => String(path).includes('model-providers'))).toHaveLength(1)
  resolve(new Response(JSON.stringify({ error: '保存失败' }), { status: 400 }))
  await flushPromises()
  expect(document.body.textContent).toContain('保存失败')
  expect((document.body.querySelector('[aria-label="供应商名称"]') as HTMLInputElement).value).toBe(provider.name)
  await click('取消')
  await click('新增供应商')
  expect((document.body.querySelector('[aria-label="供应商名称"]') as HTMLInputElement).value).toBe('')
  expect((document.body.querySelector('[aria-label="API 密钥"]') as HTMLInputElement).value).toBe('')
  wrapper.unmount()
})
