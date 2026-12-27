import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadCordisYaml, type JsExpr } from '../src/cordis-yaml.ts'
import { resolveTenantManagedRoots } from '../src/supervisor.ts'

type LoaderRow = {
  readonly id?: string
  readonly disabled?: boolean
  readonly insert?: readonly LoaderRow[]
  readonly name?: string
  readonly config?: Readonly<Record<string, JsExpr | boolean>>
}

describe('LAN managed Workspace composition', () => {
  it('resolves three sibling roots below the tenant home', () => {
    const home = resolve('tenant-root', 'alice')
    expect(resolveTenantManagedRoots(home)).toEqual({
      workspacesRoot: join(home, 'workspaces'),
      scratchRoot: join(home, 'scratch'),
      retiredRoot: join(home, 'retired-workspaces'),
    })
  })

  it('replaces directory-picker-auto with the managed Host and Client pair', async () => {
    const path = fileURLToPath(new URL('../tenant.cordis.patch.yml', import.meta.url))
    const rows = loadCordisYaml(await readFile(path, 'utf8')) as LoaderRow[]
    expect(rows).toContainEqual({ id: 'directory-picker', disabled: true })

    const inserted = rows.flatMap(row => row.insert ?? [])
    expect(inserted.map(row => row.name)).toEqual([
      '@deepseek-ai/dsh-managed-workspaces-local',
      '@deepseek-ai/dsh-client-ui-workspace-managed',
      '@deepseek-ai/dsh-client-ui-gateway-account',
      '@deepseek-ai/dsh-experimental-luopan-report',
      '@deepseek-ai/dsh-experimental-ui-luopan-report',
      '@deepseek-ai/dsh-tool-invoice-tracking/access',
      '@deepseek-ai/dsh-experimental-luopan-report/picks-access',
      '@deepseek-ai/dsh-experimental-feedback-ledger',
      '@deepseek-ai/dsh-entitlement-policy',
    ])
    // Feedback stays on this machine: the upstream session upload row is off.
    expect(rows).toContainEqual({ id: 'session-telemetry-otel', disabled: true })
    expect(inserted.some(row => row.name?.includes('directory-picker') === true)).toBe(false)

    expect(inserted.find(row => row.id === 'luopan-report')?.config).toEqual({
      tokenFile: { __jsExpr: "process.env.DSH_LUOPAN_TOKEN_FILE || 'gateway/.luopan-internal-token'" },
      dbPath: { __jsExpr: "process.env.LUOPAN_DB_PATH || 'D:/hyk_sort/apps/luopan/data/compass.db'" },
      requirePicksAccess: true,
    })
    expect(inserted.find(row => row.id === 'luopan-picks-access')).toMatchObject({ disabled: true })

    const managed = inserted[0]
    expect(managed?.config).toEqual({
      workspacesRoot: { __jsExpr: 'process.env.DSH_TENANT_WORKSPACES_ROOT' },
      scratchRoot: { __jsExpr: 'process.env.DSH_TENANT_SCRATCH_ROOT' },
      retiredRoot: { __jsExpr: 'process.env.DSH_TENANT_RETIRED_ROOT' },
    })
  })
})
