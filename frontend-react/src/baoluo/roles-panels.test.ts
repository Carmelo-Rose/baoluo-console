import { describe, expect, it } from 'vitest'
import type { CatalogKey, Feature, Role } from '../../../shared/baoluo/types'
import {
  featureEnabled,
  groupFeatures,
  groupQuotaKeys,
  quotaAxisCounts,
} from './roles-panels-logic'

const role = {
  name: 'member',
  holders: 1,
  isAdmin: false,
  isProtected: true,
  featureStates: {
    image2: { enabled: true },
    luopan: { enabled: false },
  },
  entitlementSources: {
    effective: { allow: {}, dailyLimits: {} },
    allowSources: {},
    dailyLimitSources: {},
  },
} as Role

describe('role permission grouping', () => {
  it('groups features by kind and counts enabled items', () => {
    const features: Feature[] = [
      { id: 'image2', name: 'Image2 出图', description: '', kind: 'chip' },
      { id: 'luopan', name: '罗盘榜单', description: '', kind: 'tool' },
      { id: 'custom', name: '自定义', description: '', kind: 'other' },
    ]
    const groups = groupFeatures(features)
    expect(groups.map((group) => group.title)).toEqual([
      '对话框工具',
      '后台工具',
      '其他功能',
    ])
    expect(featureEnabled(role, 'image2')).toBe(true)
    expect(featureEnabled(role, 'luopan', { luopan: true })).toBe(true)
  })
  it('groups quota keys by module and counts selected values', () => {
    const keys: CatalogKey[] = [
      {
        key: 'image2.hdSize',
        module: 'image2',
        moduleNameZh: '图片工作台',
        axisNameZh: '高清尺寸',
        values: ['1K', '2K', '4K'],
      },
      {
        key: 'generateImage.images',
        module: 'generateImage',
        moduleNameZh: 'generate_image 工具',
        axisNameZh: '计量通道',
        values: ['default'],
      },
    ]
    expect(groupQuotaKeys(keys).map((group) => group.title)).toEqual([
      '图片工作台',
      'generate_image 工具',
    ])
    expect(quotaAxisCounts({ allow: {}, dailyLimits: {} }, keys[0]!)).toEqual({
      selected: 3,
      total: 3,
    })
    expect(
      quotaAxisCounts(
        { allow: { 'image2.hdSize': ['2K'] }, dailyLimits: {} },
        keys[0]!
      )
    ).toEqual({ selected: 1, total: 3 })
  })
})
