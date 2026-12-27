/** Optimistic revisions cover the Gateway's mutable administration files. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ServerResponse } from 'node:http'
import type { GatewayConfig } from './config.ts'
import { productTemplateMetadataFile } from './product-template-metadata.ts'
import { modelProvidersFile } from './model-providers.ts'
import { modelPolicyFile, modelSecretFile } from './admin-models.ts'
import { tenantDeploymentsFile } from './admin-model-deployments.ts'
import { conversationSelectionFile } from './admin-model-selection.ts'
import { modelCreditRatesFile } from './conversation-usage.ts'

const responses = new WeakMap<ServerResponse, GatewayConfig>()

export function adminRevision(config: GatewayConfig): string {
  const settingsDir = dirname(config.consoleSettingsFile)
  const files = [config.usersFile, config.consoleStateFile, config.consoleSettingsFile, modelProvidersFile(config), config.loginLinksFile,
    productTemplateMetadataFile(config), modelPolicyFile(config), modelSecretFile(config), modelSecretFile(config, 'qianwen-plan'), modelSecretFile(config, 'openai'),
    tenantDeploymentsFile(config), conversationSelectionFile(config), modelCreditRatesFile(config), join(settingsDir, 'model-routing.json'),
    join(settingsDir, '.qianwen-api-key'), join(settingsDir, '.qianwen-plan-api-key')]
  if (config.consoleOverlayDir !== '' && existsSync(config.consoleOverlayDir)) {
    files.push(...readdirSync(config.consoleOverlayDir).sort().map(file => join(config.consoleOverlayDir, file)))
  }
  if (existsSync(config.publishedDir)) {
    files.push(...readdirSync(config.publishedDir).filter(file => file.endsWith('.json')).sort().map(file => join(config.publishedDir, file)))
  }
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update('\0').update(existsSync(file) ? readFileSync(file) : '<missing>').update('\0')
  return `"${hash.digest('hex')}"`
}

export function registerRevisionResponse(res: ServerResponse, config: GatewayConfig): void {
  responses.set(res, config)
}

export function sendRevision(res: ServerResponse): void {
  const config = responses.get(res)
  if (config !== undefined) res.setHeader('etag', adminRevision(config))
}
