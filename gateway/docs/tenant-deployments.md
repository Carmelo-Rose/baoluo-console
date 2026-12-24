# Tenant deployment registry v1

The optional `tenant-deployments.json` file pins each assigned tenant to an
immutable DSH release and a model policy. The registry schema is validated for
every launch. Only the selected tenant's release and policy assets are read
and checked for real paths and SHA-256 matches; a damaged canary asset cannot
block an unassigned tenant or a tenant using another release.

```json
{
  "version": 1,
  "revision": 12,
  "tenantRoot": "D:/gateway/tenants",
  "releases": {
    "dsh-2026.10": {
      "repoRoot": "D:/releases/dsh-2026.10",
      "policyRoot": "D:/releases/dsh-2026.10/policy-snapshots",
      "cli": "D:/releases/dsh-2026.10/node_modules/@deepseek-ai/dsh/lib/bin.js",
      "cliSha256": "<64 lowercase hex characters>",
      "conversationModels": ["qianwen/qwen3.8-flash", "qianwen-plan/qwen3.8-max"],
      "sourceCli": "D:/gateway/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js",
      "patches": {
        "D:/gateway/model-selection-policy.cordis.patch.yml": {
          "path": "D:/releases/dsh-2026.10/model-selection-policy.cordis.patch.yml",
          "sha256": "<64 lowercase hex characters>"
        },
        "D:/gateway/admin-surfaces.cordis.patch.yml": {
          "path": "D:/releases/dsh-2026.10/admin-surfaces.cordis.patch.yml",
          "sha256": "<64 lowercase hex characters>"
        }
      }
    }
  },
  "policies": {
    "policy-<sha256>": {
      "file": "D:/gateway/state/model-policies/policy-<sha256>.json",
      "sha256": "<64 lowercase hex characters>",
      "keyFile": "D:/gateway/state/model-credentials/policy-<sha256>.key"
    }
  },
  "assignments": {
    "alice": { "releaseId": "dsh-2026.10", "policyRevision": "policy-<sha256>" }
  },
  "defaults": {
    "newTenants": { "releaseId": "dsh-2026.10", "policyRevision": "policy-<sha256>" }
  }
}
```

`sourceCli` is optional and identifies the legacy CLI path accepted by the
compatibility runner; without it, the incoming CLI must already equal `cli`.
`policyRoot` is optional and allows immutable patch targets outside `repoRoot`.
`patches` maps fixed source patches to immutable copies. Registered role files
under a role directory are optional per launch, so each tenant keeps its own
selected role layer; generated overlays remain live. Assignments use policy IDs as strings. The resolver
does not apply `defaults.newTenants` to an existing, unassigned tenant; the
supervisor applies that default while provisioning a new home. With no registry
the Gateway uses its configured CLI and leaves the launch arguments unchanged.

## Windows CUA compatibility

Before starting a Windows tenant, the Gateway resolves the optional
`@deepseek-ai/dsh-cua-windows` provider from the selected CLI's Web app.
Unassigned tenants and installations without a registry use the Gateway's
configured default CLI for this check.
An installation without that provider can start. An installed provider must
have an entry inside the release with the standalone declaration
`/*! @dsh-capability cua-windows-gateway-deny-v2 */` in its built JavaScript.
Windows Gateway tenants share a Windows session. The Web patch disables the
Computer Use UI and runtime for every tenant, including administrators. The
provider independently skips registration when the generation variable exists.
The previous v1 marker only separated helper lifetimes and is rejected.
Preflight every assigned and default release before upgrading the Gateway.

Keep the existing data root, account records, signing secret and tenant directories.
From the Gateway source directory, use Node 24, the registry path and the
absolute CLI path from the candidate Gateway configuration to
check every assigned release and the new-tenant default before switching versions.
This command reads the registry and installed bundles without starting tenants.

```powershell
@'
import { readTenantDeployments, validateTenantDeploymentAssets, validateTenantGatewayCli, validateWindowsTenantRuntime } from './src/tenant-deployments.ts'
const registry = readTenantDeployments(process.argv[2], { validateAssets: false })
if (!registry) throw new Error('Deployment registry not found')
const assignments = [...Object.values(registry.assignments), registry.defaults.newTenants].filter(Boolean)
const checked = new Set()
for (const { releaseId, policyRevision } of assignments) {
  const key = JSON.stringify([releaseId, policyRevision])
  if (checked.has(key)) continue
  const release = validateTenantDeploymentAssets(registry, releaseId, policyRevision).releases[releaseId]
  validateTenantGatewayCli(release, process.argv[3])
  console.log(key, validateWindowsTenantRuntime(releaseId, release) ?? 'Windows CUA not installed')
  checked.add(key)
}
'@ | node --input-type=module - 'D:/gateway/state/tenant-deployments.json' 'D:/gateway/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'
```

Skip the registry step only for deployments without a registry. Verify each
role's effective patch paths and test existing sessions through backend
preparation in staging. Do not switch if an active binding still points to
an incompatible release. Publishing a policy or assigning a first home now
checks the Windows provider before saving the binding.

To check the default installation separately, pass the configured installation
root and absolute CLI path from the Gateway configuration.

```powershell
@'
import { statSync } from 'node:fs'
import { validateWindowsTenantRuntime } from './src/tenant-deployments.ts'
const [repoRoot, cli] = process.argv.slice(2)
if (!statSync(cli).isFile()) throw new Error('Missing candidate CLI')
console.log(validateWindowsTenantRuntime('default', { repoRoot, cli }) ?? 'Windows CUA not installed')
'@ | node --input-type=module - 'D:/gateway/runtime' 'D:/gateway/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'
```

## Model publication

The model control service keeps drafts separate from publications. The Gateway creates immutable route and credential snapshots, then commits all affected assignments in one registry write. Tenant processes read their current conversation assignment at each new turn. A turn already in progress retains its captured model and credential.

Register `conversationModels` with the managed `provider/model` pairs verified on the built release and its pinned Gateway patches. The Gateway compares the destination releases with the model candidates confirmed by each live tenant process. Install compatible runtimes before using registry model publication. A missing capability or unavailable model blocks the entire publication. Standalone Model Control forwards publication requests to the signed Gateway admin listener so the process checks and registry commit share the same Supervisor.

Conversation-only publications take effect on the next turn without a tenant restart. Changes to the runtime, launch patches, or other pinned model slots can still require a restart. Publishing does not grant features or create a tenant home.

The [publication smoke](../tests/model-publication.e2e.mts) uses a built Gateway runner and built DSH Web with a local model endpoint. Pass the DSH checkout as its first argument. It tests both deployment modes, using two running tenants in each mode and checking their persisted Sessions and runner PIDs across several publications and a clear.

The 2026-10-30 production canary assigns only `test`; `defaults.newTenants` is
`null`, keeping all other and newly enabled tenants on the stable legacy
runtime. The compatibility runner allows that canary while the existing
gateway remains running. The supervisor source also resolves deployments
before computing the launch signature, ready for a later gateway release.
The compatibility runner alone does not apply a non-null new-tenant default;
enable that only after the updated supervisor is deployed.
