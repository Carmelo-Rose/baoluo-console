#!/usr/bin/env node
/**
 * Read-only tenant usage report. Scans one DSH_HOME or a gateway tenant root
 * (one DSH_HOME per login under it) and counts sessions, user messages, turns,
 * tool / skill calls, models, Image2 jobs, product-set jobs, script-cut
 * tasks, and interface clicks in storages/ui_actions.jsonl per tenant, in total
 * and per Asia/Shanghai day. Click targets are not copied into the report.
 * Only `--out` / `--json` are written; tenant data is never modified.
 *
 * Usage:
 *   node tenant-usage-report.mjs --tenants <tenantRoot> --out <dir> [--since YYYY-MM-DD] [--until YYYY-MM-DD]
 *   node tenant-usage-report.mjs --home <DSH_HOME> [--name <label>] --out <dir> [...]
 *   node tenant-usage-report.mjs --tenants <tenantRoot> --json - [--since-days 90]
 *
 * `--json <file>` writes the machine-readable report (version 1) to a file;
 * `--json -` writes it to stdout and prints nothing else there. The Baoluo
 * Console keeps a copy of this script (console/app/scripts/) and reads that JSON.
 *
 * Requires Node >= 22.15 (zlib zstd).
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path'
import zlib from 'node:zlib'

const TZ = 'Asia/Shanghai'
const DAY_MS = 86_400_000
const ZSTD_MAGIC = 0xFD2FB528
const REPORT_VERSION = 1

/** Stable feature category ids (JSON) and their CSV / console labels. */
const CATEGORY_LABELS = {
  preset: '会话预设',
  tool: '工具',
  skill: '技能',
  model: '模型',
  image2Model: 'Image2模型',
  image2ModelImages: 'Image2模型出图',
  image2ModelImagesMissing: 'Image2模型出图数缺失',
  image2Ratio: 'Image2比例',
  productTemplate: '商品套图模板',
  productRange: '商品套图范围',
  productStatus: '商品套图状态',
  scriptCutMode: '剪辑模式',
  scriptCutStage: '剪辑阶段',
  ui: '界面操作',
}

/** Counters kept per tenant in total and per day. */
const COUNTERS = [
  'sessions', 'forks', 'subagentSessions', 'userMessages', 'turns', 'toolCalls', 'toolErrors',
  'image2Jobs', 'image2Images', 'image2Failed', 'productOk', 'productFailed', 'productOther', 'scriptCutTasks',
]

// ── args ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { top: 20 }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined) fail(`${key} needs a value`)
      return v
    }
    if (key === '--tenants') args.tenants = value()
    else if (key === '--home') args.home = value()
    else if (key === '--name') args.name = value()
    else if (key === '--out') args.out = value()
    else if (key === '--json') args.json = value()
    else if (key === '--since') args.since = dayStart(value(), key)
    else if (key === '--since-days') {
      const days = Number(value())
      if (!Number.isInteger(days) || days < 1) fail('--since-days must be a positive integer')
      args.since = dayStart(dayOf(Date.now()), key) - (days - 1) * DAY_MS
    } else if (key === '--until') args.until = dayStart(value(), key) + DAY_MS
    else if (key === '--top') args.top = Number(value())
    else if (key === '-h' || key === '--help') {
      process.stdout.write(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0] + '*/\n')
      process.exit(0)
    } else fail(`unknown argument ${key}`)
  }
  if ((args.tenants === undefined) === (args.home === undefined)) fail('pass exactly one of --tenants or --home')
  if (args.out === undefined && args.json === undefined) args.out = `tenant-usage-${dayOf(Date.now())}`
  return args
}

/** Midnight of a YYYY-MM-DD day in Asia/Shanghai, as epoch ms. */
function dayStart(day, flag) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(`${flag} must be YYYY-MM-DD`)
  return Date.parse(`${day}T00:00:00+08:00`)
}

/** Asia/Shanghai calendar day of an epoch-ms instant. */
function dayOf(ms) {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10)
}

function fail(message) {
  process.stderr.write(`tenant-usage-report: ${message}\n`)
  process.exit(2)
}

// ── zstd session logs ───────────────────────────────────────────────────────

/**
 * Split a concatenated-frame session log into complete frames, mirroring
 * session-persistence-jsonl's scanZstdFrames; a torn final frame is dropped.
 */
function zstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 5) return { frames, torn: true }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid frame magic at byte ${offset}`)
    offset += 4
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, torn: true }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const blockType = (blockHeader >>> 1) & 0x03
      offset += blockType === 0x01 ? 1 : blockHeader >>> 3
      if (offset > buffer.length) return { frames, torn: true }
      if ((blockHeader & 1) !== 0) break
    }
    if (checksum) offset += 4
    if (offset > buffer.length) return { frames, torn: true }
    frames.push(buffer.subarray(start, offset))
  }
  return { frames, torn: false }
}

/** Decode a session log file into parsed events (plain `.jsonl` or `.jsonl.zstd`). */
function readSessionLog(file, warnings) {
  const raw = readFileSync(file)
  let text
  if (file.endsWith('.zstd')) {
    const { frames, torn } = zstdFrames(raw)
    if (torn) warnings.push(`${file}: torn final frame skipped`)
    text = frames.map(frame => zlib.zstdDecompressSync(frame).toString('utf8')).join('')
  } else text = raw.toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      warnings.push(`${file}: unparsable line skipped`)
    }
  }
  return events
}

/** Highest-version session log in every session directory below `root`. */
function findSessionLogs(root) {
  const best = new Map()
  const walk = dir => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      const match = entry.isFile() && /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(entry.name)
      if (!match) continue
      const version = Number(match[1])
      const current = best.get(dir)
      if (current === undefined || version > current.version) best.set(dir, { file: path, version })
    }
  }
  walk(root)
  return [...best.values()]
}

// ── counting ────────────────────────────────────────────────────────────────

function newBucket() {
  const bucket = { active: false, features: new Map() }
  for (const counter of COUNTERS) bucket[counter] = 0
  return bucket
}

function newTenant(name, home) {
  return { name, home, total: newBucket(), days: new Map(), firstActive: undefined, lastActive: undefined, sessionVersions: {} }
}

function dayBucket(tenant, time) {
  const day = dayOf(time)
  let bucket = tenant.days.get(day)
  if (bucket === undefined) tenant.days.set(day, bucket = newBucket())
  return bucket
}

/**
 * Buckets one counted item belongs to: the tenant total, plus the Asia/Shanghai
 * day of `time`. A record without a usable timestamp stays in the total only, so
 * it cannot open a day or an active day.
 */
function bucketsOf(tenant, time) {
  return Number.isFinite(time) ? [tenant.total, dayBucket(tenant, time)] : [tenant.total]
}

/** Add to a counter in the tenant total and in the day of `time`. */
function add(tenant, time, counter, n = 1) {
  if (n === 0) return
  for (const bucket of bucketsOf(tenant, time)) bucket[counter] += n
}

/** Count one feature use (`count`) and/or failure (`errors`) on the day of `time`. */
function bump(tenant, time, category, feature, count = 1, errors = 0) {
  const key = `${category}\u0000${feature}`
  for (const bucket of bucketsOf(tenant, time)) {
    const entry = bucket.features.get(key) ?? { count: 0, errors: 0 }
    entry.count += count
    entry.errors += errors
    bucket.features.set(key, entry)
  }
}

function inWindow(time, args) {
  if (typeof time !== 'number' || Number.isNaN(time)) return false
  return (args.since === undefined || time >= args.since) && (args.until === undefined || time < args.until)
}

function markActive(tenant, time) {
  if (!Number.isFinite(time)) return
  dayBucket(tenant, time).active = true
  if (tenant.firstActive === undefined || time < tenant.firstActive) tenant.firstActive = time
  if (tenant.lastActive === undefined || time > tenant.lastActive) tenant.lastActive = time
}

/** Name a tool call; `skill` calls are split out by the loaded skill. */
function toolFeature(data) {
  if (data.name === 'skill') {
    try {
      const name = JSON.parse(data.arguments ?? '{}').name
      if (typeof name === 'string') return ['skill', name]
    } catch { /* fall through to the bare tool */ }
  }
  return ['tool', String(data.name)]
}

function countSession(tenant, file, version, args, warnings) {
  const events = readSessionLog(file, warnings)
  const header = events[0]
  if (header?.type !== 'session') {
    warnings.push(`${file}: missing session header`)
    return
  }
  tenant.sessionVersions[`v${version}`] = (tenant.sessionVersions[`v${version}`] ?? 0) + 1
  const depth = header.delegationDepth ?? 0
  if (depth > 0) {
    if (inWindow(header.createdAt, args)) add(tenant, header.createdAt, 'subagentSessions')
    return
  }
  if (inWindow(header.createdAt, args)) {
    add(tenant, header.createdAt, 'sessions')
    if (header.isSeeded) add(tenant, header.createdAt, 'forks')
    if (header.agentPreset) bump(tenant, header.createdAt, 'preset', header.agentPreset)
  }

  // A fork carries its parent's events up to the inherited end-seed marker.
  let from = 1
  if (header.isSeeded) {
    const marker = events.findIndex(e => e.type === 'session/end-seed' && e.data?.inherited === true)
    if (marker < 0) warnings.push(`${file}: forked session without inherited marker; counted in full`)
    else from = marker + 1
  }

  const callFeature = new Map()
  let model
  let turnTime
  const countTurnModel = () => {
    if (turnTime !== undefined && model !== undefined) {
      bump(tenant, turnTime, 'model', model)
      turnTime = undefined
    }
  }
  for (let i = from; i < events.length; i++) {
    const event = events[i]
    const data = event.data ?? {}
    if (event.type === 'request/header') {
      const config = data.header?.config
      if (config?.model) model = `${config.provider ?? '?'}/${config.model}`
      countTurnModel()
      continue
    }
    if (!inWindow(event.time, args)) continue
    switch (event.type) {
      case 'turn/start':
        countTurnModel()
        add(tenant, event.time, 'turns')
        turnTime = event.time
        break
      case 'user/message':
        if (data.source?.kind === 'user') {
          add(tenant, event.time, 'userMessages')
          markActive(tenant, event.time)
        }
        break
      case 'image2/layers': {
        if (!Array.isArray(data.layers) || data.layers.length < 2) break
        const provider = data.provider === 'google' ? 'Google' : data.provider === 'grsai' ? 'Grsai' : '未知渠道'
        const operation = 'nano-banana-3 图层拆分 · ' + provider
        add(tenant, event.time, 'image2Jobs')
        add(tenant, event.time, 'image2Images', data.layers.length)
        bump(tenant, event.time, 'image2Model', operation)
        bump(tenant, event.time, 'image2ModelImages', operation, data.layers.length)
        markActive(tenant, event.time)
        break
      }
      case 'tool/call': {
        const [category, feature] = toolFeature(data)
        callFeature.set(data.callId, [category, feature])
        add(tenant, event.time, 'toolCalls')
        bump(tenant, event.time, category, feature)
        break
      }
      case 'tool/result': {
        const target = callFeature.get(data.message?.toolCallId)
        if (data.message?.isError === true && target !== undefined) {
          add(tenant, event.time, 'toolErrors')
          bump(tenant, event.time, target[0], target[1], 0, 1)
        }
        break
      }
    }
  }
  countTurnModel()
}

/** Read a Cordis storage unit file (`{ unit, global, tables }`); missing → undefined. */
function readStorage(home, name, warnings) {
  const file = join(home, 'storages', `${name}.json`)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    warnings.push(`${file}: ${error.message}`)
    return undefined
  }
}

function countImage2(tenant, args, warnings) {
  const jobs = readStorage(tenant.home, 'image2_history', warnings)?.tables?.jobs ?? {}
  for (const job of Object.values(jobs)) {
    const time = job.createdAt
    if (!inWindow(time, args)) continue
    const output = job.snapshot?.succeeded
    const hasOutput = Number.isSafeInteger(output) && output >= 0
    const succeeded = hasOutput ? output : 0
    const selectedModel = job.model?.model
    const snapshotModel = job.snapshot?.model
    const model = typeof selectedModel === 'string' && selectedModel.trim()
      ? selectedModel
      : typeof snapshotModel === 'string' && snapshotModel.trim() ? snapshotModel : '未知模型'
    add(tenant, time, 'image2Jobs')
    add(tenant, time, 'image2Images', succeeded)
    add(tenant, time, 'image2Failed', job.snapshot?.failed ?? 0)
    const usageModel = model === 'nano-banana-3' && job.model?.background === 'transparent'
      ? 'nano-banana-3 透明背景'
      : model
    bump(tenant, time, 'image2Model', usageModel, 1, succeeded === 0 ? 1 : 0)
    if (hasOutput) bump(tenant, time, 'image2ModelImages', usageModel, succeeded)
    else bump(tenant, time, 'image2ModelImagesMissing', usageModel)
    if (job.aspectRatio) bump(tenant, time, 'image2Ratio', job.aspectRatio)
    markActive(tenant, time)
  }
}

function countProductJobs(tenant, args, warnings) {
  const jobs = readStorage(tenant.home, 'product_jobs', warnings)?.tables?.jobs ?? {}
  for (const job of Object.values(jobs)) {
    const time = job.startedAt
    if (!inWindow(time, args)) continue
    const failed = job.status === 'failed'
    add(tenant, time, job.status === 'completed' ? 'productOk' : failed ? 'productFailed' : 'productOther')
    bump(tenant, time, 'productTemplate', job.request?.workflowId ?? '?', 1, failed ? 1 : 0)
    bump(tenant, time, 'productRange', job.request?.range ?? '?')
    bump(tenant, time, 'productStatus', job.status ?? '?')
    markActive(tenant, time)
  }
}

const UI_ACTION_MAX_LINE_BYTES = 512
const UI_ACTION_READ_MAX_BYTES = 32 * 1024 * 1024
const UI_ACTION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const UI_ACTION_TARGET = /^[A-Za-z0-9_.:-]{1,64}$/
const UI_ACTION_KEYS = new Set(['v', 'at', 'plugin', 'action', 'target'])

/**
 * Accept one `storages/ui_actions.jsonl` line. Extra fields, an illegal target,
 * and a line over 512 bytes are dropped so a prompt cannot enter the report.
 * The target itself is not returned to the caller.
 */
function acceptUiActionLine(line) {
  if (Buffer.byteLength(line, 'utf8') + 1 > UI_ACTION_MAX_LINE_BYTES) return undefined
  let value
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  if (keys.some(key => !UI_ACTION_KEYS.has(key))) return undefined
  const hasTarget = Object.hasOwn(value, 'target')
  if (keys.length !== (hasTarget ? 5 : 4)) return undefined
  if (value.v !== 1 || !Number.isSafeInteger(value.at) || value.at < 0) return undefined
  if (typeof value.plugin !== 'string' || !UI_ACTION_ID.test(value.plugin)) return undefined
  if (typeof value.action !== 'string' || !UI_ACTION_ID.test(value.action)) return undefined
  if (hasTarget && (typeof value.target !== 'string' || !UI_ACTION_TARGET.test(value.target))) return undefined
  return { at: value.at, plugin: value.plugin, action: value.action }
}

/** Count interface clicks. A missing file is no usage. Invalid lines are skipped. */
function countUiActions(tenant, args, warnings) {
  const file = join(tenant.home, 'storages', 'ui_actions.jsonl')
  if (!existsSync(file)) return
  let raw
  let fd
  try {
    fd = openSync(file, 'r')
    const info = fstatSync(fd)
    if (!info.isFile()) return
    const length = Math.min(info.size, UI_ACTION_READ_MAX_BYTES)
    raw = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const read = readSync(fd, raw, offset, length - offset, offset)
      if (read === 0) break
      offset += read
    }
    if (offset < length) raw = raw.subarray(0, offset)
    if (info.size > UI_ACTION_READ_MAX_BYTES) warnings.push(`${file}: larger than ${UI_ACTION_READ_MAX_BYTES} bytes; counted the first part only`)
  } catch (error) {
    warnings.push(`${file}: ${error.message}`)
    return
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  let skipped = 0
  for (const line of raw.toString('utf8').split('\n')) {
    if (line === '') continue
    const event = acceptUiActionLine(line)
    if (event === undefined) {
      skipped++
      continue
    }
    if (!inWindow(event.at, args)) continue
    bump(tenant, event.at, 'ui', `${event.plugin}/${event.action}`)
    markActive(tenant, event.at)
  }
  if (skipped > 0) warnings.push(`${file}: skipped ${skipped} invalid lines`)
}

function countScriptCut(tenant, args, warnings) {
  const root = join(tenant.home, 'script-cut')
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name, 'task.json')
    if (!entry.isDirectory() || !existsSync(file)) continue
    let task
    try {
      task = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      warnings.push(`${file}: ${error.message}`)
      continue
    }
    const time = Date.parse(task.createdAt)
    if (!Number.isFinite(time)) warnings.push(`${file}: no usable createdAt; counted without a day`)
    else if (!inWindow(time, args)) continue
    add(tenant, time, 'scriptCutTasks')
    bump(tenant, time, 'scriptCutMode', task.mode ?? '?', 1, task.stage === 'failed' || task.error ? 1 : 0)
    bump(tenant, time, 'scriptCutStage', task.stage ?? '?')
    markActive(tenant, time)
  }
}

function scanTenant(name, home, args, warnings) {
  const tenant = newTenant(name, home)
  for (const { file, version } of findSessionLogs(join(home, 'sessions'))) {
    try {
      countSession(tenant, file, version, args, warnings)
    } catch (error) {
      warnings.push(`${file}: ${error.message}`)
    }
  }
  countImage2(tenant, args, warnings)
  countProductJobs(tenant, args, warnings)
  countScriptCut(tenant, args, warnings)
  countUiActions(tenant, args, warnings)
  return tenant
}

const activeDays = tenant => [...tenant.days.values()].filter(day => day.active).length

// ── output ──────────────────────────────────────────────────────────────────

function formatTime(ms) {
  return ms === undefined ? '' : new Date(ms).toLocaleString('sv-SE', { timeZone: TZ })
}

function csv(rows) {
  const cell = value => {
    const text = value === undefined || value === null ? '' : String(value)
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  // BOM so Excel opens the Chinese headers as UTF-8.
  return '﻿' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n'
}

/** `[category, feature, count, errors]` rows of a bucket, most used first. */
function featureRows(bucket) {
  return [...bucket.features.entries()]
    .map(([key, { count, errors }]) => [...key.split('\u0000'), count, errors])
    .sort((a, b) => b[2] - a[2] || a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
}

function counters(bucket) {
  return Object.fromEntries(COUNTERS.map(counter => [counter, bucket[counter]]))
}

function topTools(tenant, n) {
  return featureRows(tenant.total)
    .filter(([category]) => category === 'tool' || category === 'skill')
    .slice(0, n)
    .map(([, feature, count]) => `${feature}(${count})`)
    .join(' ')
}

function summaryRow(t) {
  const c = t.total
  return {
    租户: t.name,
    新建会话: c.sessions,
    其中分叉: c.forks,
    子代理会话: c.subagentSessions,
    用户消息: c.userMessages,
    对话轮次: c.turns,
    活跃天数: activeDays(t),
    首次活跃: formatTime(t.firstActive),
    最后活跃: formatTime(t.lastActive),
    工具调用: c.toolCalls,
    工具出错: c.toolErrors,
    Image2任务: c.image2Jobs,
    Image2出图: c.image2Images,
    商品套图成功: c.productOk,
    商品套图失败: c.productFailed,
    剪辑任务: c.scriptCutTasks,
    常用工具Top5: topTools(t, 5),
  }
}

/** Machine-readable report consumed by the Baoluo Console. */
function jsonReport(tenants, scanned, args, started, warnings) {
  return {
    version: REPORT_VERSION,
    generatedAt: Date.now(),
    durationMs: Date.now() - started,
    timeZone: TZ,
    scanned,
    since: args.since ?? null,
    until: args.until ?? null,
    categories: CATEGORY_LABELS,
    tenants: tenants.map(t => ({
      user: t.name,
      totals: { ...counters(t.total), activeDays: activeDays(t), firstActive: t.firstActive ?? null, lastActive: t.lastActive ?? null },
      features: featureRows(t.total),
      days: [...t.days.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, bucket]) => ({ date, active: bucket.active, ...counters(bucket), features: featureRows(bucket) })),
      sessionLogVersions: t.sessionVersions,
    })),
    warningCount: warnings.length,
    warnings: warnings.slice(0, 200),
  }
}

function writeCsvReports(out, tenants, args, scanned, started, warnings) {
  mkdirSync(out, { recursive: true })
  const summary = tenants.map(summaryRow)
  const headers = Object.keys(summaryRow(newTenant('', '')))
  writeFileSync(join(out, 'summary.csv'), csv([headers, ...summary.map(r => headers.map(h => r[h]))]))

  const byTenant = []
  const totals = new Map()
  for (const t of tenants) {
    for (const [category, feature, count, errors] of featureRows(t.total)) {
      byTenant.push([t.name, CATEGORY_LABELS[category], feature, count, errors])
      const key = `${category}\u0000${feature}`
      const total = totals.get(key) ?? { category, feature, count: 0, errors: 0, tenants: 0 }
      total.count += count
      total.errors += errors
      if (count > 0) total.tenants++
      totals.set(key, total)
    }
  }
  byTenant.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || b[3] - a[3])
  writeFileSync(join(out, 'features-by-tenant.csv'), csv([['租户', '类别', '功能', '次数', '出错'], ...byTenant]))
  const totalRows = [...totals.values()].sort((a, b) => a.category.localeCompare(b.category) || b.count - a.count)
  writeFileSync(join(out, 'features-total.csv'), csv([
    ['类别', '功能', '总次数', '出错', '使用租户数'],
    ...totalRows.map(r => [CATEGORY_LABELS[r.category], r.feature, r.count, r.errors, r.tenants]),
  ]))

  const daily = [['租户', '日期', '活跃', ...COUNTERS]]
  for (const t of tenants) {
    for (const [date, bucket] of [...t.days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      daily.push([t.name, date, bucket.active ? 1 : 0, ...COUNTERS.map(c => bucket[c])])
    }
  }
  writeFileSync(join(out, 'daily.csv'), csv(daily))
  writeFileSync(join(out, 'report.json'), JSON.stringify(jsonReport(tenants, scanned, args, started, warnings), null, 2))

  const range = `${formatTime(args.since) || '最早'} ~ ${formatTime(args.until) || '现在'}`
  console.log(`\n租户 ${tenants.length} 个，时间范围 ${range}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
  console.table(summary.map(({ 首次活跃, 常用工具Top5, ...rest }) => rest))
  console.log(`\n全体租户最常用的工具 / 技能（前 ${args.top}）：`)
  console.table(totalRows
    .filter(r => r.category === 'tool' || r.category === 'skill')
    .sort((a, b) => b.count - a.count)
    .slice(0, args.top)
    .map(r => ({ 类别: CATEGORY_LABELS[r.category], 功能: r.feature, 总次数: r.count, 出错: r.errors, 使用租户数: r.tenants })))
  if (warnings.length > 0) console.log(`\n${warnings.length} 条警告，详见 report.json 的 warnings`)
  console.log(`\n已写出：${out}\n  summary.csv / features-by-tenant.csv / features-total.csv / daily.csv / report.json`)
}

function main() {
  if (typeof zlib.zstdDecompressSync !== 'function') fail(`Node ${process.version} has no zstd; use Node >= 22.15`)
  const args = parseArgs(process.argv.slice(2))
  const warnings = []

  let homes
  if (args.home !== undefined) {
    const home = resolve(args.home)
    if (!existsSync(home)) fail(`DSH_HOME ${home} does not exist`)
    homes = [[args.name ?? basename(home), home]]
  } else {
    const root = resolve(args.tenants)
    if (!existsSync(root)) fail(`tenant root ${root} does not exist`)
    // statSync follows junctions / symlinks, which Dirent.isDirectory() reports as non-directories.
    const isDir = path => { try { return statSync(path).isDirectory() } catch { return false } }
    homes = readdirSync(root)
      .filter(name => !name.startsWith('.') && isDir(join(root, name))
        && (existsSync(join(root, name, 'sessions')) || existsSync(join(root, name, 'storages'))))
      .map(name => [name, join(root, name)])
  }

  const scanned = resolve(args.home ?? args.tenants)
  for (const target of [args.out, args.json === '-' ? undefined : args.json]) {
    if (target === undefined) continue
    const inside = relative(scanned, resolve(target))
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) fail('--out / --json must not be inside the scanned data directory')
  }

  const started = Date.now()
  const tenants = homes.map(([name, home]) => {
    process.stderr.write(`scanning ${name} ...\n`)
    return scanTenant(name, home, args, warnings)
  })
  tenants.sort((a, b) => b.total.userMessages - a.total.userMessages || b.total.toolCalls - a.total.toolCalls)

  if (args.json !== undefined) {
    const text = JSON.stringify(jsonReport(tenants, scanned, args, started, warnings))
    if (args.json === '-') process.stdout.write(text + '\n')
    else {
      mkdirSync(dirname(resolve(args.json)), { recursive: true })
      writeFileSync(args.json, text)
    }
  }
  if (args.out !== undefined) writeCsvReports(resolve(args.out), tenants, args, scanned, started, warnings)
}

main()
