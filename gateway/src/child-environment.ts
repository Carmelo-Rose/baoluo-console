/** A supervisor can inherit publisher-only settings from a service wrapper.
 * Never give them to a tenant runner, its descendants, or a helper process.
 * On Windows Node chooses the first spelling of duplicate environment names.
 */
export function childEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (/^DSH_(?:HOME|GATEWAY_USER|GATEWAY_TENANT_SCOPE|ANALYTICS_POLICY_(?:HOME|PRINCIPAL)|CONVERSATION_USAGE_STATE_FILE)$/iu.test(key)) delete env[key]
    if (/^(?:DSH_UNIFIED_|(?:DSH_)?REDIS_|REDISCLI_AUTH$)/iu.test(key)) delete env[key]
  }
  return env
}
