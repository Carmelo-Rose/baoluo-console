import { describe, expect, it } from 'vitest'
import {
  canDisableAdmin,
  cloneSelectionDraft,
  conflictRefreshMessage,
  decodeRoute,
  encodeRoute,
  hasUnsavedModelChanges,
  isConflictStatus,
  maskSavedSecret,
  MODEL_SLOTS,
  modelsForSlot,
  menusLabel,
  menusPayload,
  parseProviderModels,
  publishBlocked,
  reorderRoute,
  selectionValidationMessage,
  tenantConfigLabel,
  tenantMatchesPermissionFilter,
  validateAdminPassword,
  validateAdminUsername,
  validateProviderForm,
  type ModelConfig,
  type ModelSelectionDraft,
} from './platform-logic'

describe('admin account rules', () => {
  it('accepts lowercase usernames and rejects invalid ones', () => {
    expect(validateAdminUsername('ops.admin-1')).toBe('')
    expect(validateAdminUsername('Admin')).toContain('小写字母')
    expect(validateAdminPassword('')).toBe('请填写密码。')
  })
  it('distinguishes all menus from an empty explicit list', () => {
    expect(menusPayload(true, ['/admins'])).toBeNull()
    expect(menusPayload(false, [])).toEqual([])
    expect(menusLabel(null)).toBe('全部菜单')
    expect(menusLabel([])).toBe('空菜单')
  })
  it('blocks disabling the last enabled administrator', () => {
    const admins = [{ enabled: true }, { enabled: false }]
    expect(canDisableAdmin({ enabled: true }, admins)).toBe(false)
    expect(
      canDisableAdmin({ enabled: true }, [{ enabled: true }, { enabled: true }])
    ).toBe(true)
  })
})

describe('settings provider rules', () => {
  it('parses model ids from lines or commas', () => {
    expect(parseProviderModels('a\nb, c')).toEqual(['a', 'b', 'c'])
  })
  it('requires a key when creating and allows a blank key when editing', () => {
    const base = {
      name: '本地兼容',
      api: 'openai-completions',
      baseURL: 'https://api.example.com/v1',
      models: ['demo'],
      apiKey: '',
    }
    expect(validateProviderForm({ ...base, editing: false })).toBe(
      '请输入 API 密钥'
    )
    expect(validateProviderForm({ ...base, editing: true })).toBe('')
  })
})

describe('model draft and selection rules', () => {
  const config: ModelConfig = {
    models: [],
    routes: {
      conversation: { provider: 'qianwen-plan', model: 'qwen' },
      imageToPrompt: null,
      videoToPrompt: null,
      dewuJudge: null,
      complianceVision: null,
      productAngle: null,
    },
    credentialConfigured: true,
  }
  it('offers the OpenAI hosted catalog only for manual conversation routing', () => {
    const provider = {
      id: 'openai',
      label: 'OpenAI 托管池',
      credentialConfigured: true,
      models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.3-astra'].map((id) => ({
        id,
        capabilities: ['text', 'tools'],
      })),
    }
    expect(
      modelsForSlot(provider, { id: 'conversation', capability: 'text' }).map(
        (model) => model.id
      )
    ).toEqual([
      'gpt-6-luna',
      'gpt-6.1-terra',
      'gpt-6.3-astra',
    ])
    for (const slot of MODEL_SLOTS.slice(1))
      expect(modelsForSlot(provider, slot)).toEqual([])
  })
  it('encodes routes and detects unsaved drafts or typed keys', () => {
    expect(encodeRoute(config.routes.conversation)).toBe('qianwen-plan::qwen')
    expect(decodeRoute('qwen')).toEqual({
      provider: 'qianwen-plan',
      model: 'qwen',
    })
    const drafts = {
      conversation: 'qianwen-plan::qwen',
      imageToPrompt: '__inherit__',
      videoToPrompt: '__inherit__',
      dewuJudge: '__inherit__',
      complianceVision: '__inherit__',
      productAngle: '__inherit__',
    }
    expect(hasUnsavedModelChanges(config, drafts, {})).toBe(false)
    expect(
      hasUnsavedModelChanges(
        config,
        { ...drafts, conversation: 'qianwen-plan::other' },
        {}
      )
    ).toBe(true)
    expect(
      hasUnsavedModelChanges(config, drafts, { 'qianwen-plan': 'secret' })
    ).toBe(true)
  })
  it('blocks publishing while production drafts are unsaved', () => {
    expect(publishBlocked('production', true, false)).toBe(true)
    expect(publishBlocked('production', false, false)).toBe(false)
    expect(publishBlocked('test', false, false)).toBe(true)
  })
  it('reorders fallback models and validates tenant lists', () => {
    const routes = [
      { provider: 'qianwen-plan', model: 'a' },
      { provider: 'qianwen-plan', model: 'b' },
    ]
    expect(reorderRoute(routes, 1, -1).map((route) => route.model)).toEqual([
      'b',
      'a',
    ])
    const draft: ModelSelectionDraft = {
      global: routes,
      tenants: { tenant_one: { models: [], defaultModel: null } },
    }
    expect(
      selectionValidationMessage(
        draft,
        [{ name: 'tenant_one', displayName: '租户一' }],
        routes
      )
    ).toContain('没有可用的对话模型')
    expect(
      cloneSelectionDraft({
        version: 1,
        global: routes,
        tenants: { tenant_one: { models: null, defaultModel: null } },
        users: [],
        publishedDefault: null,
      }).tenants.tenant_one?.models
    ).toBeNull()
  })
  it('treats 409/412/428 as refresh conflicts and never echoes a saved key', () => {
    expect(isConflictStatus(409)).toBe(true)
    expect(isConflictStatus(412)).toBe(true)
    expect(isConflictStatus(428)).toBe(true)
    expect(isConflictStatus(400)).toBe(false)
    expect(conflictRefreshMessage()).toContain('刷新')
    expect(maskSavedSecret(true)).toBe('••••••••')
    expect(maskSavedSecret(true)).not.toContain('sk-')
  })
  it('filters tenant conversation permissions by authorization and custom overrides', () => {
    expect(tenantMatchesPermissionFilter(undefined, 'all')).toBe(true)
    expect(tenantMatchesPermissionFilter(undefined, 'authorized')).toBe(false)
    expect(
      tenantMatchesPermissionFilter(
        { models: null, defaultModel: null },
        'authorized'
      )
    ).toBe(true)
    expect(
      tenantMatchesPermissionFilter(
        { models: null, defaultModel: null },
        'custom'
      )
    ).toBe(false)
    expect(
      tenantMatchesPermissionFilter(
        { models: [], defaultModel: null },
        'custom'
      )
    ).toBe(true)
    expect(tenantConfigLabel(undefined)).toBe('—')
    expect(tenantConfigLabel({ models: null, defaultModel: null })).toBe(
      '跟随全局'
    )
    expect(
      tenantConfigLabel({
        models: [{ provider: 'demo', model: 'a' }],
        defaultModel: null,
      })
    ).toBe('单独配置 1 个')
  })
  it('keeps model slot titles separate from helper notes', () => {
    const slot = MODEL_SLOTS.find((item) => item.id === 'productAngle')
    expect(slot?.title).toBe('商品套图角度')
    expect(slot?.note).toBe('只作用于套图流程中的角度判断')
    expect(slot?.title.includes(slot?.note || '')).toBe(false)
  })
})
