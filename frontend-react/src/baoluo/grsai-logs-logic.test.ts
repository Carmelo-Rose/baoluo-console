import { describe, expect, it } from 'vitest'
import {
  buildLogsQuery,
  defaultLogRange,
  logDetailRows,
  nextLogSort,
  pageCount,
  readLogView,
  resultLabel,
  visibleLogsLoad,
} from './grsai-logs-logic'

describe('grsai logs helpers', () => {
  it('builds the logs query with optional filters', () => {
    const query = buildLogsQuery({
      since: '2026-11-01',
      until: '2026-11-30',
      model: 'gpt-image-2.5',
      resultType: '1',
      keyword: '  task-9  ',
      page: 2,
      pageSize: 50,
      sort: 'credits',
      order: 'asc',
    })
    expect(query.get('since')).toBe('2026-11-01')
    expect(query.get('until')).toBe('2026-11-30')
    expect(query.get('model')).toBe('gpt-image-2.5')
    expect(query.get('resultType')).toBe('1')
    expect(query.get('keyword')).toBe('task-9')
    expect(query.get('page')).toBe('2')
    expect(query.get('pageSize')).toBe('50')
    expect(query.get('sort')).toBe('credits')
    expect(query.get('order')).toBe('asc')
  })

  it('omits empty optional filters and maps result labels', () => {
    const query = buildLogsQuery({
      since: '2026-11-01',
      until: '2026-11-02',
      model: '',
      resultType: '',
      keyword: '   ',
      page: 1,
      pageSize: 20,
      sort: 'time',
      order: 'desc',
    })
    expect(query.has('model')).toBe(false)
    expect(query.has('resultType')).toBe(false)
    expect(query.has('keyword')).toBe(false)
    expect(resultLabel(0)).toBe('成功')
    expect(resultLabel(1)).toBe('失败')
    expect(resultLabel(2)).toBe('退款')
  })

  it('toggles sort order and reads the three log views', () => {
    expect(nextLogSort('time', 'desc', 'time')).toEqual({
      sort: 'time',
      order: 'asc',
    })
    expect(nextLogSort('time', 'desc', 'model')).toEqual({
      sort: 'model',
      order: 'desc',
    })
    expect(readLogView('day')).toBe('day')
    expect(readLogView('model')).toBe('model')
    expect(readLogView('other')).toBe('detail')
    expect(pageCount(41, 20)).toBe(3)
    expect(defaultLogRange(Date.parse('2026-12-24T04:00:00+08:00'))[1]).toBe(
      '2026-12-24'
    )
  })

  it('builds drawer rows from a log record', () => {
    expect(
      logDetailRows({
        logKey: 'k1',
        taskId: 't1',
        createTime: '2026-12-01 10:00:00',
        createTs: 1,
        service: 'image',
        model: 'gpt-image-2.5',
        credits: 12,
        useSecond: 3,
        resultType: 1,
        remark: '超时',
      }).map((row) => row.value)
    ).toEqual([
      '2026-12-01 10:00:00',
      't1',
      'gpt-image-2.5',
      'image',
      '12',
      '3 s',
      '失败',
      '超时',
    ])
  })

  it('keeps the previous logs payload while a newer request is loading', () => {
    const previous = {
      key: 'old',
      data: { total: 189, models: ['gpt-image-2.5'] },
      error: '',
    }
    expect(visibleLogsLoad(previous, 'new')).toEqual({
      data: previous.data,
      error: '',
      loading: true,
    })
    expect(visibleLogsLoad(previous, 'old')).toEqual({
      data: previous.data,
      error: '',
      loading: false,
    })
    expect(visibleLogsLoad(null, 'new')).toEqual({
      data: null,
      error: '',
      loading: true,
    })
  })
})
