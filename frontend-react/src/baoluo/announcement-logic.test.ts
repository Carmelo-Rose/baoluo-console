import { describe, expect, it } from 'vitest'
import {
  approvedCount,
  blankFeature,
  canApprove,
  canExportEdition,
  detectMediaKind,
  exportFilename,
  exportHref,
  isReleaseReadyMessage,
  parseAnnouncementTab,
  payload,
  presentation,
  readyClips,
  releasePaintMessage,
  sameOriginTarget,
  selectedCount,
  stateOf,
  tabQueryValue,
  validateDecision,
  validateMediaFile,
  writeErrorMessage,
  type Edition,
  type Feature,
} from './announcement-logic'

function ready(overrides: Partial<Feature> = {}): Feature {
  return {
    ...blankFeature(),
    title: '商品套图',
    summary: '介绍套图',
    video: 'clip',
    poster: 'cover',
    selected: true,
    digest: 'hash',
    ...overrides,
  }
}

function version(): Edition {
  const decision = {
    actor: 'editor',
    at: '2026-12-14',
    digest: 'hash',
    comment: '',
    verdict: 'approve' as const,
  }
  return {
    date: '2026-12-14',
    candidate: 'candidate',
    base: 'live',
    revision: 3,
    layout: 'card',
    items: [
      { ...ready({ id: 'first' }), decision },
      {
        ...ready({ id: 'second' }),
        decision: { ...decision, verdict: 'skip' },
      },
      { ...ready({ id: 'third', selected: false }) },
      { ...ready({ id: 'fourth', poster: null }) },
      { ...ready({ id: 'fifth', action: 'open' }) },
    ],
  }
}

describe('announcement tab query', () => {
  it('maps review and ready deep links and defaults to studio', () => {
    expect(parseAnnouncementTab('review')).toBe('review')
    expect(parseAnnouncementTab('ready')).toBe('ready')
    expect(parseAnnouncementTab('versions')).toBe('versions')
    expect(parseAnnouncementTab('media')).toBe('media')
    expect(parseAnnouncementTab(null)).toBe('studio')
    expect(parseAnnouncementTab('unknown')).toBe('studio')
    expect(tabQueryValue('studio')).toBe('')
    expect(tabQueryValue('review')).toBe('review')
    expect(tabQueryValue('ready')).toBe('ready')
  })
})

describe('presentation and payload', () => {
  it('keeps studio previews undated and tracks shipped clips by digest', () => {
    const studio = { ...version(), date: 'studio-winter' }
    expect(presentation(studio, [], '2026-12-24').date).toBe('2026-12-24')
    expect(readyClips([studio, version()], [])).toHaveLength(1)
    expect(
      readyClips(
        [studio],
        [{ date: '2026-12-15', digests: { first: 'hash' } }]
      )[0].dates
    ).toEqual(['2026-12-15'])
    expect(
      readyClips(
        [studio],
        [{ date: '2026-12-15', digests: { first: 'other' } }]
      )[0].dates
    ).toEqual([])
  })

  it('sends only editable data when sorting or editing', () => {
    const doc = version()
    doc.items.reverse()
    const body = payload(doc)
    expect(body.revision).toBe(3)
    expect(body.items[0].id).toBe('fifth')
    for (const row of body.items) {
      expect(row).not.toHaveProperty('digest')
      expect(row).not.toHaveProperty('decision')
    }
  })

  it('limits presentation pages and marks gif clips', () => {
    const doc = version()
    expect(selectedCount(doc)).toBe(4)
    expect(approvedCount(doc)).toBe(1)
    expect(doc.items.map(stateOf)).toEqual([
      '已采用',
      '已跳过',
      '未选中',
      '待制作',
      '待审核',
    ])
    const { pages } = presentation(doc, [{ hash: 'clip', ext: 'gif' }])
    expect(pages.map((page) => page.id)).toEqual(['first', 'fifth'])
    expect(pages[0].action).toBeUndefined()
    expect(pages[1].action?.kind).toBe('open')
    expect(pages[0].video).toBe('/api/announcements/media/clip?type=.gif')
    expect(pages[1].poster).toBe('/api/announcements/media/cover')
  })
})

describe('review, media and export guards', () => {
  it('requires a rework comment and complete media before approve', () => {
    const item = ready()
    expect(validateDecision('rework', '  ', item)).toBe('请先填写返工意见')
    expect(validateDecision('rework', '请补封面', item)).toBe('')
    expect(validateDecision('approve', '', { ...item, summary: '' })).toBe(
      '采用前需具备视频、封面和简介'
    )
    expect(canApprove(item)).toBe(true)
    expect(canApprove({ ...item, poster: null })).toBe(false)
    expect(validateDecision('skip', '', item)).toBe('')
  })

  it('accepts allowed media and rejects type or size overflow', () => {
    expect(detectMediaKind({ name: 'clip.MP4', type: '' })).toBe('mp4')
    expect(detectMediaKind({ name: 'cover.jpeg', type: 'image/jpeg' })).toBe(
      'jpg'
    )
    expect(
      validateMediaFile({ name: 'clip.mp4', type: 'video/mp4', size: 1024 })
    ).toBe('')
    expect(
      validateMediaFile({ name: 'notes.txt', type: 'text/plain', size: 10 })
    ).toBe('仅支持 MP4、WebM、GIF、JPEG、PNG 和 WebP')
    expect(
      validateMediaFile({
        name: 'clip.webm',
        type: 'video/webm',
        size: 100 * 1024 * 1024 + 1,
      })
    ).toBe('视频不能超过 100 MB')
    expect(
      validateMediaFile({
        name: 'cover.png',
        type: 'image/png',
        size: 12 * 1024 * 1024 + 1,
      })
    ).toBe('图片不能超过 12 MB')
  })

  it('hides export for studio batches and builds download links', () => {
    expect(canExportEdition(version())).toBe(true)
    expect(canExportEdition({ date: 'studio-abc' })).toBe(false)
    expect(exportHref('2026-12-14', 3)).toBe(
      '/api/announcements/2026-12-14/export?revision=3'
    )
    expect(exportFilename('2026-12-14', 3)).toBe('release-2026-12-14-r3.zip')
  })

  it('explains 409 conflicts and 403 permission errors', () => {
    expect(writeErrorMessage(409, '版本已由其他人更新，请刷新后重新操作')).toBe(
      '版本已由其他人更新，请刷新后重新操作'
    )
    expect(writeErrorMessage(409, '')).toBe(
      '版本已由其他人更新，请刷新后重新操作'
    )
    expect(writeErrorMessage(403, '无版本公告管理权限')).toContain(
      '当前账号没有版本公告管理权限'
    )
    expect(writeErrorMessage(403, '')).toBe('当前账号没有版本公告管理权限')
  })
})

describe('release viewer messaging', () => {
  it('accepts ready messages only from the same origin', () => {
    expect(
      isReleaseReadyMessage(
        'https://console.example',
        { type: 'dsh-release-ready' },
        'https://console.example'
      )
    ).toBe(true)
    expect(
      isReleaseReadyMessage(
        'https://evil.example',
        { type: 'dsh-release-ready' },
        'https://console.example'
      )
    ).toBe(false)
    expect(
      isReleaseReadyMessage(
        'https://console.example',
        { type: 'other' },
        'https://console.example'
      )
    ).toBe(false)
    expect(
      sameOriginTarget('https://console.example', 'https://console.example')
    ).toBe('https://console.example')
    expect(
      sameOriginTarget('https://evil.example', 'https://console.example')
    ).toBe('')
  })

  it('paints card, dialog and history with theme and cloned edition', () => {
    const edition = presentation(version())
    const message = releasePaintMessage('history', edition, true)
    expect(message).toEqual({
      type: 'bc-release',
      surface: 'history',
      edition,
      dark: true,
    })
    expect(message.edition).not.toBe(edition)
  })
})
