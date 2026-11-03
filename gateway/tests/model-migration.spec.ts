import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { initializeModelPolicy, modelPolicyFile, modelSecretFile } from '../src/admin-models.ts'

let root: string
let config: GatewayConfig
const legacyPolicy = () => join(root, 'model-routing.json')
const legacyKey = () => join(root, '.qianwen-api-key')
const activePolicy = JSON.stringify({ version: 1, routes: {
  conversation: null, imageToPrompt: { provider: 'qianwen', model: 'qwen3.8-flash' },
  videoToPrompt: null, dewuJudge: null, complianceVision: null, productAngle: null,
} }) + '\n'

async function holdModelLock(milliseconds: number): Promise<ChildProcess> {
  const draftDir = join(root, 'model-drafts')
  mkdirSync(draftDir, { recursive: true })
  const program = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('locked\\n');
    setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, Number(process.argv[2]));
  `
  const child = spawn(process.execPath, ['-e', program, join(draftDir, '.model-mutation-lock.sqlite'), String(milliseconds)],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lock holder did not start')), 5000)
    child.stdout!.once('data', () => { clearTimeout(timer); resolve() })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`lock holder exited: ${String(code)}`)) })
  })
  return child
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()) })
  child.kill()
  await closed
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-model-migration-'))
  const file = join(root, 'gateway.yaml')
  writeFileSync(file, `tenants:\n  root: '${root.replaceAll('\\', '/')}/tenants'\n`)
  config = loadGatewayConfig(file)
  config.consoleSettingsFile = join(root, 'settings.yaml')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('initializing independent model drafts', () => {
  it('copies the legacy model selection and credential once without changing the legacy files', () => {
    writeFileSync(legacyPolicy(), activePolicy)
    writeFileSync(legacyKey(), 'legacy-key')
    initializeModelPolicy(config)
    expect(readFileSync(modelPolicyFile(config), 'utf8')).toBe(activePolicy)
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('legacy-key')
    expect(readFileSync(legacyPolicy(), 'utf8')).toBe(activePolicy)
    expect(readFileSync(legacyKey(), 'utf8')).toBe('legacy-key')
    writeFileSync(modelSecretFile(config), 'updated-draft-key')
    writeFileSync(legacyKey(), 'updated-legacy-key')
    initializeModelPolicy(config)
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('updated-draft-key')
  })

  it('fails before publishing a draft if an active legacy route has no credential', () => {
    writeFileSync(legacyPolicy(), activePolicy)
    expect(() => initializeModelPolicy(config)).toThrow(/credential/)
    expect(existsSync(modelPolicyFile(config))).toBe(false)
    expect(existsSync(modelSecretFile(config))).toBe(false)
    expect(readFileSync(legacyPolicy(), 'utf8')).toBe(activePolicy)
  })

  it('does not recreate an initialized legacy policy that is missing', () => {
    writeFileSync(join(root, '.model-routing-initialized'), '1\n')
    expect(() => initializeModelPolicy(config)).toThrow(/legacy model routing policy is missing/)
    expect(existsSync(modelPolicyFile(config))).toBe(false)
  })

  it('preserves an existing draft and does not replace its credential from legacy state', () => {
    mkdirSync(join(root, 'model-drafts'), { recursive: true })
    mkdirSync(join(root, 'model-credentials'), { recursive: true })
    writeFileSync(modelPolicyFile(config), activePolicy)
    writeFileSync(modelSecretFile(config), 'draft-key')
    writeFileSync(legacyPolicy(), activePolicy)
    writeFileSync(legacyKey(), 'different-legacy-key')
    initializeModelPolicy(config)
    expect(readFileSync(modelPolicyFile(config), 'utf8')).toBe(activePolicy)
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('draft-key')
  })

  it('rejects conflicting partial credentials without changing either copy', () => {
    mkdirSync(join(root, 'model-credentials'), { recursive: true })
    writeFileSync(modelSecretFile(config), 'draft-key')
    writeFileSync(legacyPolicy(), activePolicy)
    writeFileSync(legacyKey(), 'legacy-key')
    expect(() => initializeModelPolicy(config)).toThrow(/credentials differ/)
    expect(existsSync(modelPolicyFile(config))).toBe(false)
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('draft-key')
    expect(readFileSync(legacyKey(), 'utf8')).toBe('legacy-key')
  })

  it('resumes an interrupted copy only when the staged credential matches', () => {
    mkdirSync(join(root, 'model-credentials'), { recursive: true })
    writeFileSync(modelSecretFile(config), 'legacy-key')
    writeFileSync(legacyPolicy(), activePolicy)
    writeFileSync(legacyKey(), 'legacy-key')
    initializeModelPolicy(config)
    expect(readFileSync(modelPolicyFile(config), 'utf8')).toBe(activePolicy)
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('legacy-key')
  })

  it('rejects a malformed legacy policy before copying the credential', () => {
    writeFileSync(legacyPolicy(), '{invalid')
    writeFileSync(legacyKey(), 'legacy-key')
    expect(() => initializeModelPolicy(config)).toThrow()
    expect(existsSync(modelPolicyFile(config))).toBe(false)
    expect(existsSync(modelSecretFile(config))).toBe(false)
  })

  it('allows two separate startup processes to initialize the same legacy state', async () => {
    writeFileSync(legacyPolicy(), activePolicy)
    writeFileSync(legacyKey(), 'legacy-key')
    const module = pathToFileURL(join(process.cwd(), 'src', 'admin-models.ts')).href
    const program = `const { initializeModelPolicy } = await import(process.argv[1]);
      initializeModelPolicy({ consoleSettingsFile: process.argv[2] });`
    const run = () => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', program,
        module, config.consoleSettingsFile], { stdio: 'ignore' })
      child.once('error', reject)
      child.once('close', resolve)
    })
    expect(await Promise.all([run(), run()])).toEqual([0, 0])
    expect(readFileSync(modelPolicyFile(config), 'utf8')).toBe(activePolicy)
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('legacy-key')
  })

  it('waits for another process to finish initialization before continuing', async () => {
    const child = await holdModelLock(700)
    try {
      initializeModelPolicy(config)
      expect(existsSync(modelPolicyFile(config))).toBe(true)
    } finally { await stopChild(child) }
  })

  it('fails without initializing if another process holds the lock beyond the wait', async () => {
    const child = await holdModelLock(10000)
    try {
      expect(() => initializeModelPolicy(config)).toThrow(/being updated/)
      expect(existsSync(modelPolicyFile(config))).toBe(false)
    } finally { await stopChild(child) }
  }, 12000)
})
