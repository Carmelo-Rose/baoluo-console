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
the compatibility runner starts the old CLI unchanged.

The model control service keeps draft routes and a protected draft credential
separate from publications. Publishing creates a new immutable route snapshot
and credential snapshot, then atomically changes one tenant's assignment.
Saving another draft cannot change a published tenant. Publishing does not
grant features, create a tenant home, or restart a backend. A ready backend
must be explicitly restarted to adopt another assignment.

The 2026-10-30 production canary assigns only `test`; `defaults.newTenants` is
`null`, keeping all other and newly enabled tenants on the stable legacy
runtime. The compatibility runner allows that canary while the existing
gateway remains running. The supervisor source also resolves deployments
before computing the launch signature, ready for a later gateway release.
The compatibility runner alone does not apply a non-null new-tenant default;
enable that only after the updated supervisor is deployed.
