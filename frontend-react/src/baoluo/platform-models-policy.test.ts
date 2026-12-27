import { describe, expect, it } from 'vitest'
import {
  clonePolicySelectionDraft,
  policySelectionPayload,
  policyValidationMessage,
  validateModelCreditRates,
  type ModelCreditRates,
  type PolicySelectionDraft,
  type PolicySelectionResponse,
} from './platform-models-policy'

const qwen = { provider: 'qianwen-plan', model: 'qwen4-max' }
const flash = { provider: 'qianwen-plan', model: 'qwen3.8-flash' }

function response(): PolicySelectionResponse {
  return {
    version: 2,
    global: [qwen, flash],
    reasoning: {
      mode: 'configurable',
      defaultEffort: 'high',
      allowedEfforts: ['low', 'high'],
      perModel: { 'qwen4-max': { defaultEffort: 'high' } },
    },
    quotaDefaults: {
      visible: true,
      weeklyCredits: 1250,
      fallbackModel: flash,
    },
    tenants: {
      alpha: {
        models: null,
        defaultModel: qwen,
        reasoning: { mode: 'locked', defaultEffort: 'medium' },
        quota: { visible: false, weeklyCredits: 500 },
      },
    },
    users: [{ name: 'alpha', displayName: 'Alpha' }],
    publishedDefault: qwen,
  }
}

describe('model policy selection mapping', () => {
  it('clones policies and nested route arrays without sharing editable arrays', () => {
    const original = response()
    const draft = clonePolicySelectionDraft(original)
    draft.global.reverse()
    draft.reasoningAllowed.push('off')
    draft.reasoningPerModel!['qwen4-max']!.defaultEffort = 'low'
    draft.reasoningPerModel!['qwen4-max']!.allowedEfforts = ['off']
    draft.tenants.alpha!.reasoning!.defaultEffort = 'off'

    expect(original.global.map((route) => route.model)).toEqual([
      'qwen4-max',
      'qwen3.8-flash',
    ])
    expect(original.reasoning?.allowedEfforts).toEqual(['low', 'high'])
    expect(original.reasoning?.perModel?.['qwen4-max']?.defaultEffort).toBe(
      'high'
    )
    expect(original.reasoning?.perModel?.['qwen4-max']?.allowedEfforts).toBe(
      undefined
    )
    expect(original.tenants.alpha?.reasoning?.defaultEffort).toBe('medium')
  })

  it('preserves the v1 payload when only model permission data is present', () => {
    const draft: PolicySelectionDraft = {
      global: [qwen],
      reasoningMode: 'inherit',
      reasoningDefault: '',
      reasoningAllowed: [],
      quotaVisible: false,
      quotaWeeklyCredits: '',
      quotaFallback: '__inherit__',
      globalFallbackPresent: false,
      quotaFallbackModel: null,
      quotaDefaultsPresent: false,
      quotaDefaultsIsNull: false,
      quotaTouched: false,
      fallbackTouched: false,
      tenants: {
        alpha: { models: null, defaultModel: null },
      },
    }
    expect(policySelectionPayload(draft)).toEqual({
      version: 1,
      global: [qwen],
      tenants: { alpha: { models: null, defaultModel: null } },
    })
  })

  it('serializes policy and shared weekly quota with gateway field names', () => {
    const draft = clonePolicySelectionDraft(response())
    const payload = policySelectionPayload(draft)

    expect(payload.version).toBe(2)
    expect(payload.reasoning).toEqual({
      mode: 'configurable',
      defaultEffort: 'high',
      allowedEfforts: ['low', 'high'],
      perModel: { 'qwen4-max': { defaultEffort: 'high' } },
    })
    expect(payload.quotaDefaults).toEqual({
      visible: true,
      weeklyCredits: 1250,
      fallbackModel: flash,
    })
    expect(payload.tenants.alpha).toEqual({
      models: null,
      defaultModel: qwen,
      reasoning: { mode: 'locked', defaultEffort: 'medium' },
      quota: { visible: false, weeklyCredits: 500 },
    })
  })

  it('preserves distinct top-level and quota fallback routes on unrelated edits', () => {
    const saved = response()
    saved.fallbackModel = qwen
    saved.tenants.alpha!.fallbackModel = qwen
    saved.tenants.alpha!.quota!.fallbackModel = flash
    const draft = clonePolicySelectionDraft(saved)
    draft.reasoningDefault = 'low'

    const payload = policySelectionPayload(draft)
    expect(payload.fallbackModel).toEqual(qwen)
    expect(payload.quotaDefaults?.fallbackModel).toEqual(flash)
    expect(payload.tenants.alpha?.fallbackModel).toEqual(qwen)
    expect(payload.tenants.alpha?.quota?.fallbackModel).toEqual(flash)
  })

  it('clears both fallback fields when the effective global fallback is reset', () => {
    const saved = response()
    saved.fallbackModel = qwen
    const draft = clonePolicySelectionDraft(saved)
    draft.quotaFallback = '__inherit__'
    draft.fallbackTouched = true
    draft.quotaTouched = true

    const payload = policySelectionPayload(draft)
    expect(payload.fallbackModel).toBeNull()
    expect(payload.quotaDefaults?.fallbackModel).toBeNull()
  })

  it('blocks invalid credit and reasoning combinations before save', () => {
    const draft = clonePolicySelectionDraft(response())
    draft.quotaWeeklyCredits = '0'
    expect(
      policyValidationMessage(draft, response().users, [qwen, flash])
    ).toContain('每周 Credits 上限')

    draft.quotaWeeklyCredits = '1250'
    draft.reasoningDefault = 'medium'
    expect(
      policyValidationMessage(draft, response().users, [qwen, flash])
    ).toContain('默认思考档位必须包含')
  })
})

describe('model Credits calibration validation', () => {
  const valid: ModelCreditRates = {
    version: 1,
    calibrationFactor: 1,
    models: {
      'qwen4-max': {
        inputPerM: 1000,
        cacheReadPerM: 200,
        cacheWritePerM: 1250,
        outputPerM: 3000,
        reasoningIncludedInOutput: true,
      },
    },
  }

  it('accepts non-negative rates with a positive calibration factor', () => {
    expect(validateModelCreditRates(valid)).toBe('')
  })

  it('rejects invalid rates and calibration', () => {
    expect(
      validateModelCreditRates({
        ...valid,
        calibrationFactor: 0,
      })
    ).toContain('校准系数')
    expect(
      validateModelCreditRates({
        ...valid,
        models: {
          ...valid.models,
          'qwen4-max': { ...valid.models['qwen4-max']!, inputPerM: -1 },
        },
      })
    ).toContain('非负有限数字')
  })
})
