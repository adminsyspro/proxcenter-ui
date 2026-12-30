// Generic contract of every API token write entry (and of the GET neighbours
// opened with them). Each domain task appends its ids to EXPECTED_WRITE_IDS;
// everything else below applies to the new entries automatically.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const { headersMock } = vi.hoisted(() => ({ headersMock: vi.fn<() => Promise<Headers>>() }))

vi.mock('next/headers', () => ({ headers: headersMock }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn<() => Promise<null>>().mockResolvedValue(null) }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))

import { truncate } from '@/__tests__/setup/prisma-test'
import { ENTERPRISE_WITH_API_ACCESS, seedApiToken, seedDefaultTenant, tokenHeaders } from '@/__tests__/setup/apiTokens'
import { getPrincipal } from '@/lib/auth/principal'
import { _impl } from '@/lib/auth/requireEnterprise'
import { PERMISSIONS, grantsPermission } from '@/lib/rbac'

import {
  PUBLIC_API_ALLOWLIST, _matchAgainst, getAllowlistEntryById, isWriteEntry, matchPublicApiPath, matchesEntry, type AllowlistEntry,
} from './allowlist'
import { _resetLicenseVerdictCache } from './licenseGate'
import { _resetRateLimitCounters } from './rateLimit'
import { READ_SCOPE_IDS, SCOPE_PARTS, WRITE_SCOPE_IDS, expandScopes, isWriteScope, partsOfScope } from './scopes'

/** Write entry ids, per domain task. A missing or an undeclared write entry fails. */
const EXPECTED_WRITE_IDS: Record<string, string[]> = {
  vms: [
    'vm-create', 'vm-config-update', 'vm-power', 'vm-clone', 'vm-template',
    'vm-disk-resize', 'vm-disk-move', 'vm-unlock', 'vm-migrate', 'vm-remote-migrate',
    'vm-remote-migrate-check', 'vm-remote-migrate-prepare', 'vm-remote-migrate-shared-storage',
    'vm-remote-migrate-handover', 'vm-delete', 'vm-notes-update',
    'vm-snapshot-create', 'vm-snapshot-delete', 'vm-snapshot-rollback', 'vm-snapshot-update',
  ],
  templates: ['template-deploy'],
  backups: [
    'backup-job-create', 'backup-job-update', 'backup-job-delete', 'backup-job-run', 'backup-job-guests',
    'vm-backup-now', 'vm-restore', 'pbs-backup-delete', 'pbs-backup-verify',
    'pbs-job-prune-create', 'pbs-job-sync-create', 'pbs-job-verify-create', 'pbs-job-tape-create',
    'pbs-job-prune-update', 'pbs-job-sync-update', 'pbs-job-verify-update', 'pbs-job-tape-update',
    'pbs-job-prune-delete', 'pbs-job-sync-delete', 'pbs-job-verify-delete', 'pbs-job-tape-delete',
    'pbs-job-sync-run', 'pbs-job-verify-run', 'pbs-job-tape-run', 'pbs-job-gc-run',
    'gfr-probe', 'gfr-job-create', 'gfr-job-cancel',
  ],
  storage: [
    'storage-attach-pbs', 'storage-detach', 'storage-update', 'storage-scan', 'storage-content-delete', 'storage-download-url', 'storage-oci-pull', 'aplinfo-download',
  ],
  ha: [
    'ha-resource-upsert', 'ha-resource-delete', 'ha-group-create', 'ha-group-update', 'ha-group-delete',
    'ha-affinity-create', 'ha-affinity-update', 'ha-affinity-delete', 'ha-auto-update', 'ha-auto-sync',
  ],
  pools: ['pool-create', 'pool-update', 'pool-delete'],
  network: [
    'node-network-create', 'node-network-apply', 'node-network-revert', 'node-iface-update', 'node-iface-delete',
    'sdn-apply', 'vdc-vnet-create', 'vdc-vnet-update', 'vdc-vnet-delete', 'vdc-evpn-network-update',
  ],
  // Provider administration (issue #1360, lot 2): scope vdcs:write, fleet perimeter.
  vdcs: [
    'admin-vdc-create', 'admin-vdc-update', 'admin-vdc-delete', 'vdc-gpu-quota-update',
    'storage-policy-create', 'storage-policy-update', 'storage-policy-delete',
    'evpn-zone-create', 'evpn-zone-update', 'evpn-zone-delete', 'evpn-zone-member-add', 'evpn-zone-member-remove',
  ],
  // Tenants, users and role assignments (issue #1360, lot 3): one scope per admin right, fleet perimeter.
  tenants: ['tenant-create', 'tenant-update', 'tenant-delete', 'tenant-user-add', 'tenant-user-remove'],
  users: ['user-create', 'user-update', 'user-delete'],
  rbac: ['rbac-assignment-create', 'rbac-assignment-update', 'rbac-assignment-delete'],
  // Service accounts and their tokens (issue #1404): identity:write, fleet perimeter.
  identity: [
    'service-account-create', 'service-account-update', 'service-account-delete',
    'service-account-token-create', 'service-account-token-delete', 'service-account-token-rotate',
    'tenant-oidc-connection-update', 'tenant-oidc-connection-delete',
  ],
  firewall: [
    'fw-alias-create', 'fw-alias-update', 'fw-alias-delete',
    'fw-cluster-options-update', 'fw-cluster-rule-add', 'fw-cluster-rule-create', 'fw-cluster-rule-update', 'fw-cluster-rule-delete',
    'fw-group-create', 'fw-group-delete', 'fw-group-rule-create', 'fw-group-rule-update', 'fw-group-rule-delete',
    'fw-ipset-create', 'fw-ipset-delete', 'fw-ipset-entry-create', 'fw-ipset-entry-delete',
    'fw-node-options-update', 'fw-node-rule-add', 'fw-node-rule-create', 'fw-node-rule-update', 'fw-node-rule-delete',
    'fw-vm-rule-create', 'fw-vm-options-update', 'fw-vm-rule-update', 'fw-vm-rule-delete', 'fw-vm-nic-firewall-update',
  ],
  // Kubernetes clusters: k8s:write (day 2) and k8s:provision (VMs), fleet perimeter.
  kubernetes: [
    'k8s-cluster-action', 'k8s-node-cordon', 'k8s-node-drain', 'k8s-cluster-delete',
    'k8s-cluster-workers', 'k8s-cluster-upgrade', 'k8s-provision-create', 'k8s-provision-register',
    'k8s-cluster-namespace-create', 'k8s-cluster-namespace-update', 'k8s-cluster-namespace-delete', 'k8s-cluster-manifest-apply',
    'k8s-cluster-pull-secret', 'k8s-cluster-pull-secret-delete', 'k8s-registry-create', 'k8s-registry-update', 'k8s-registry-delete', 'k8s-registry-check',
    'k8s-helm-rollback', 'k8s-helm-uninstall', 'k8s-helm-chart-inspect', 'k8s-helm-release-install', 'k8s-helm-release-upgrade', 'k8s-gitops-action', 'k8s-cost-rates-save', 'k8s-cost-rates-reset', 'k8s-traffic-policy-apply', 'k8s-traffic-policy-remove',
  ],
}

/** The only entries allowed to resolve their connection inside the handler. */
const HANDLER_PERIMETER_IDS = [
  'gfr-probe', 'gfr-job-create', 'gfr-job-cancel',
  'vdc-vnets-list', 'vdc-vnet-create', 'vdc-vnet-get', 'vdc-vnet-update', 'vdc-vnet-delete',
  // Multi-tenant reads (issue #1360): the handler filters on the token perimeter.
  'vdc-vnet-ipam', 'vdc-vnet-ipam-next-free', 'vdcs-list', 'admin-vdcs-list', 'admin-vdc-get',
  'vdc-evpn-networks', 'evpn-zones-list', 'evpn-zone-get', 'vdc-moves-list', 'vdc-move-get',
  // Lot 2: the GPU quota read, and the EVPN network update judged per vDC.
  'vdc-gpu-quota-get', 'vdc-evpn-network-update', 'template-deployment-get',
  // vDC showback (roadmap#286): the valuation keeps the token's connections only.
  'admin-showback-report', 'admin-showback-export',
  // MCP (roadmap#284): each tool reads the snapshot already narrowed to the token.
  'mcp',
]

/** GET handlers of a file opened in write that stay closed (spec: consoles only). */
const CLOSED_GET_NEIGHBOUR_FILES: string[] = [
  // The YAML of a resource to edit it carries the true values (a Secret's): the UI's session only, never a token.
  'src/app/api/v1/k8s/clusters/[id]/manifest/route.ts',
]

const FRONTEND_ROOT = path.resolve(__dirname, '..', '..', '..')
const writeEntries = PUBLIC_API_ALLOWLIST.filter(isWriteEntry)

function routeSource(entry: AllowlistEntry): string {
  return readFileSync(path.join(FRONTEND_ROOT, entry.routeFile), 'utf8')
}

/** {x} -> x1, an enum segment -> its first value, a vmKey segment -> a parseable key. */
function samplePath(entry: AllowlistEntry): string {
  const vmKey = entry.vmKeySegment ?? (entry.guestScope && 'vmKey' in entry.guestScope ? entry.guestScope.vmKey : null)
  return entry.pattern.split('/').map(segment => {
    if (!segment.startsWith('{') || !segment.endsWith('}')) return segment
    const name = segment.slice(1, -1)
    const allowed = entry.segmentEnum?.[name]
    if (allowed) return allowed[0]
    return name === vmKey ? 'x1:qemu:n1:100' : `${name}1`
  }).join('/')
}

function hasBodyField(entry: AllowlistEntry): boolean {
  const guest = entry.guestScope
  return entry.connectionField?.source === 'body' ||
    (entry.secondaryConnections ?? []).some(f => f.source === 'body') ||
    (!!guest && 'vmidField' in guest && guest.vmidField.source === 'body')
}

/** Entries whose path names a guest ({vmid} or a vmKey segment) without confining it to the vDC. */
function unconfinedGuestEntries(entries: AllowlistEntry[] = PUBLIC_API_ALLOWLIST): string[] {
  return entries
    .filter(e => (e.pattern.split('/').includes('{vmid}') || !!e.vmKeySegment) && !e.guestScope)
    .map(e => e.id)
}

const byRouteFile = new Map<string, AllowlistEntry[]>()
for (const entry of PUBLIC_API_ALLOWLIST) {
  byRouteFile.set(entry.routeFile, [...(byRouteFile.get(entry.routeFile) ?? []), entry])
}
/** Route files opened in write, with every entry (GET neighbours included) pointing at them. */
const writeRouteFiles = [...byRouteFile.entries()].filter(([, entries]) => entries.some(isWriteEntry))

describe('write contract: declared entries', () => {
  it('the write entries are exactly EXPECTED_WRITE_IDS', () => {
    const expected = Object.values(EXPECTED_WRITE_IDS).flat()
    expect(new Set(expected).size).toBe(expected.length)
    expect(writeEntries.map(e => e.id).sort()).toEqual([...expected].sort())
  })

  it.each(PUBLIC_API_ALLOWLIST.map(e => [e.id, e] as const))('(a) %s is the guarded export of its route file', (_id, entry) => {
    // A mutating export is wrapped by withAudit() (#1105, enforced by
    // lib/audit/routeCoverage.test.ts); the guard stays the innermost wrapper
    // so the token verdict is decided before anything else runs.
    const guarded = `withPublicApiGuard\\("${entry.id}"`
    expect(routeSource(entry)).toMatch(
      new RegExp(`export const ${entry.method} = (?:withAudit\\(\\{[^}]*\\}, )?${guarded}`),
    )
  })

  it.each(writeEntries.map(e => [e.id, e] as const))('(b, c) %s needs one write scope, or a whole one and its part, and declares its perimeter', (_id, entry) => {
    const [scope, ...parts] = entry.requiredScopes
    expect(isWriteScope(scope)).toBe(true)
    // A whole scope split into parts (issue #1637) names exactly the part that covers the route.
    expect(parts).toHaveLength(partsOfScope(scope).length > 0 ? 1 : 0)
    for (const part of parts) expect(partsOfScope(scope)).toContain(part)
    expect(!!(entry.connectionSegment || entry.vmKeySegment || entry.connectionField || entry.perimeter === 'handler' || entry.perimeter === 'fleet')).toBe(true)
  })

  it('every part of a write scope opens exactly its own routes (issue #1637)', () => {
    const opened = Object.fromEntries(Object.keys(SCOPE_PARTS).flatMap(partsOfScope).map(part => [
      part, writeEntries.filter(e => e.requiredScopes.includes(part)).map(e => e.id).sort(),
    ]))
    expect(opened).toEqual({
      'storage:upload': ['aplinfo-download', 'storage-download-url', 'storage-oci-pull'],
      'storage:config': ['storage-attach-pbs', 'storage-detach', 'storage-scan', 'storage-update'],
      'storage:delete': ['storage-content-delete'],
      'vdcs:manage': ['admin-vdc-create', 'admin-vdc-update', 'vdc-gpu-quota-update'],
      'vdcs:evpn': ['evpn-zone-create', 'evpn-zone-delete', 'evpn-zone-member-add', 'evpn-zone-member-remove', 'evpn-zone-update'],
      'vdcs:policies': ['storage-policy-create', 'storage-policy-delete', 'storage-policy-update'],
      'vdcs:delete': ['admin-vdc-delete'],
      'tenants:manage': ['tenant-create', 'tenant-update'],
      'tenants:members': ['tenant-user-add', 'tenant-user-remove'],
      'tenants:delete': ['tenant-delete'],
      'users:create': ['user-create'],
      'users:update': ['user-update'],
      'users:delete': ['user-delete'],
      'rbac:assign': ['rbac-assignment-create', 'rbac-assignment-update'],
      'rbac:revoke': ['rbac-assignment-delete'],
      'identity:accounts': ['service-account-create', 'service-account-delete', 'service-account-update'],
      'identity:tokens': ['service-account-token-create', 'service-account-token-delete', 'service-account-token-rotate'],
      'identity:idp': ['tenant-oidc-connection-delete', 'tenant-oidc-connection-update'],
    })
  })

  it('the parts read back what they manage, and the OCI tags open only to the part that pulls', () => {
    expect(getAllowlistEntryById('tenants-list')?.requiredScopes).toEqual(['tenants:read', 'tenants:write', 'tenants:manage', 'tenants:members', 'tenants:delete'])
    expect(getAllowlistEntryById('storage-oci-tags')?.requiredScopes).toEqual(['storage:write', 'storage:upload'])
  })

  it('a part opens a read of its domain only when it carries the right that read checks', () => {
    const scopesOf = (id: string) => getAllowlistEntryById(id)?.requiredScopes
    // admin.settings.view: the IdP part alone holds it, the others would borrow it from another scope of the token.
    expect(scopesOf('tenant-oidc-connection-get')).toEqual(['identity:read', 'identity:write', 'identity:idp'])
    for (const id of ['service-accounts-list', 'service-account-get', 'service-account-tokens-list']) {
      expect(scopesOf(id), id).toEqual(['identity:read', 'identity:write', 'identity:accounts', 'identity:tokens'])
    }
    // connection.manage: the configuration part alone holds it.
    for (const id of ['storage-config-read', 'storage-san-luns']) expect(scopesOf(id), id).toEqual(['storage:read', 'storage:write', 'storage:config'])
  })

  it('(c) perimeter "handler" is reserved to HANDLER_PERIMETER_IDS', () => {
    const handlerResolved = PUBLIC_API_ALLOWLIST.filter(e => e.perimeter === 'handler').map(e => e.id)
    expect(handlerResolved.filter(id => !HANDLER_PERIMETER_IDS.includes(id))).toEqual([])
  })

  // (d) only sees literal PERMISSIONS.X in the route file itself, not keys
  // built at runtime (classifier, NIC helpers) nor those checked in imported modules.
  it.each(writeRouteFiles)('(d) every permission checked in %s is granted by its entries', (file, entries) => {
    const granted = new Set<string>()
    for (const entry of entries) {
      for (const key of expandScopes(entry.requiredScopes)) granted.add(key)
      for (const key of entry.secondaryPermissions ?? []) granted.add(key)
    }
    const source = readFileSync(path.join(FRONTEND_ROOT, file), 'utf8')
    const names = [...new Set([...source.matchAll(/PERMISSIONS\.([A-Z0-9_]+)/g)].map(m => m[1]))]
    const permissions = PERMISSIONS as Record<string, string>
    for (const name of names) expect(permissions[name], `unknown PERMISSIONS.${name}`).toBeDefined()
    expect(names.filter(name => !grantsPermission(granted, permissions[name]))).toEqual([])
  })

  it.each(PUBLIC_API_ALLOWLIST.filter(hasBodyField).map(e => [e.id, e] as const))(
    '%s reads a body field, so its handler parses a JSON body (the guards read JSON only)',
    (_id, entry) => {
      expect(routeSource(entry)).toMatch(/\.json\(\)/)
    },
  )

  it('every GET of a file opened in write is opened too, with the scopes of its write neighbours', () => {
    for (const [file, entries] of writeRouteFiles) {
      if (CLOSED_GET_NEIGHBOUR_FILES.includes(file)) continue
      const writes = entries.filter(isWriteEntry)
      const source = readFileSync(path.join(FRONTEND_ROOT, file), 'utf8')
      const exportsGet = /export\s+(?:async\s+)?(?:function|const|let)\s+GET\b|export\s*\{[^}]*\bGET\b/.test(source)
      const gets = entries.filter(e => e.method === 'GET')
      expect(gets.length, `${file} exports GET`).toBe(exportsGet ? 1 : 0)
      for (const get of gets) {
        expect(get.requiredScopes.some(s => !isWriteScope(s)), `${get.id} lists a read scope`).toBe(true)
        for (const write of writes) expect(get.requiredScopes).toEqual(expect.arrayContaining(write.requiredScopes))
      }
    }
  })

  it('(h) every entry whose path names a guest declares guestScope', () => {
    expect(unconfinedGuestEntries()).toEqual([])
  })

  it('(h) bites: a {vmid} or vmKey entry stripped of its guestScope is reported', () => {
    const stripped = new Set(['vm-power', 'vm-notes-update'])
    const entries = PUBLIC_API_ALLOWLIST.map(e => (stripped.has(e.id) ? { ...e, guestScope: undefined } : e))
    expect(unconfinedGuestEntries(entries).sort()).toEqual(['vm-notes-update', 'vm-power'])
  })

  it('(f) no (method, sample path) matches two entries, and the shared matcher picks its own', () => {
    for (const entry of PUBLIC_API_ALLOWLIST) {
      const sample = samplePath(entry)
      expect(matchPublicApiPath(sample, entry.method).entryId, sample).toBe(entry.id)
      const others = PUBLIC_API_ALLOWLIST.filter(o => o.id !== entry.id && matchesEntry(o, sample, entry.method))
      expect(others.map(o => o.id), sample).toEqual([])
    }
  })
})

// ── Next routing: a dynamic segment never swallows a static sibling route ──
const APP_ROOT = path.join(FRONTEND_ROOT, 'src', 'app')
/** A value no route folder carries, standing for any other dynamic segment. */
const ANY_VALUE = 'pxc-sample-value'

function subfolders(dir: string): string[] {
  return readdirSync(dir).filter(name => statSync(path.join(dir, name)).isDirectory())
}

/**
 * The route.ts Next serves for `segments` under `dir`, null when none: a
 * static folder wins over [dynamic], then [...catchAll] / [[...optional]];
 * route groups (x) are transparent, _private and @slot folders never route.
 * A dead end backtracks to the next candidate, like Next's matcher.
 */
function resolveNextRoute(dir: string, segments: string[]): string | null {
  const folders = subfolders(dir)
  for (const group of folders.filter(f => f.startsWith('('))) {
    const found = resolveNextRoute(path.join(dir, group), segments)
    if (found) return found
  }
  const route = path.join(dir, 'route.ts')
  if (segments.length === 0) {
    const optional = folders.find(f => f.startsWith('[[...'))
    if (existsSync(route)) return route
    return optional && existsSync(path.join(dir, optional, 'route.ts')) ? path.join(dir, optional, 'route.ts') : null
  }
  const [head, ...rest] = segments
  const ordered = [
    ...folders.filter(f => f === head && !/^[[(_@]/.test(f)),
    ...folders.filter(f => /^\[[^.[]/.test(f)),
  ]
  for (const folder of ordered) {
    const found = resolveNextRoute(path.join(dir, folder), rest)
    if (found) return found
  }
  const catchAll = folders.find(f => f.startsWith('[...') || f.startsWith('[[...'))
  return catchAll && existsSync(path.join(dir, catchAll, 'route.ts')) ? path.join(dir, catchAll, 'route.ts') : null
}

function exportsMethod(file: string, method: string): boolean {
  const source = readFileSync(file, 'utf8')
  return new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let)\\s+${method}\\b|export\\s*\\{[^}]*\\b${method}\\b`).test(source)
}

/**
 * (g) For each dynamic segment of an entry, every static sibling folder is
 * tried in its place: when Next would serve that path from ANOTHER route file
 * answering the method, the shared matcher must not hand it this entry's
 * verdict (segmentExclude it, or let that file's own entry match).
 */
function swallowedSiblings(entry: AllowlistEntry, entries: AllowlistEntry[] = PUBLIC_API_ALLOWLIST): string[] {
  const dirs = entry.routeFile.replace(/^src\/app\//, '').replace(/\/route\.ts$/, '').split('/')
  const pattern = entry.pattern.split('/').slice(1)
  const own = path.join(FRONTEND_ROOT, entry.routeFile)
  const found: string[] = []
  pattern.forEach((segment, i) => {
    if (!segment.startsWith('{')) return
    const parent = path.join(APP_ROOT, ...dirs.slice(0, i))
    for (const sibling of subfolders(parent).filter(f => !/^[[(_@]/.test(f))) {
      const sample = pattern.map((p, j) => {
        if (j === i) return sibling
        if (!p.startsWith('{')) return p
        return entry.segmentEnum?.[p.slice(1, -1)]?.[0] ?? ANY_VALUE
      })
      const served = resolveNextRoute(APP_ROOT, sample)
      if (!served || served === own || !exportsMethod(served, entry.method)) continue
      const samplePath = `/${sample.join('/')}`
      if (_matchAgainst(entries, samplePath, entry.method).entryId === entry.id) {
        found.push(`${entry.method} ${samplePath} -> ${path.relative(FRONTEND_ROOT, served)}`)
      }
    }
  })
  return found
}

describe('write contract: Next static-over-dynamic routing', () => {
  it('every entry route file mirrors its pattern, one folder per segment', () => {
    for (const entry of PUBLIC_API_ALLOWLIST) {
      const dirs = entry.routeFile.replace(/^src\/app\//, '').replace(/\/route\.ts$/, '').split('/')
      expect(dirs.map(d => d.replace(/^\[(.+)\]$/, '{$1}')), entry.id).toEqual(entry.pattern.split('/').slice(1))
    }
  })

  it.each(PUBLIC_API_ALLOWLIST.map(e => [e.id, e] as const))('(g) %s never swallows a static sibling route', (_id, entry) => {
    expect(swallowedSiblings(entry)).toEqual([])
  })

  it('(g) bites: without its runs exclusion, backup-job-get would serve backup-jobs/runs', () => {
    const entry = getAllowlistEntryById('backup-job-get')!
    const unexcluded = { ...entry, segmentExclude: undefined }
    const entries = PUBLIC_API_ALLOWLIST.map(e => (e.id === entry.id ? unexcluded : e))
    expect(swallowedSiblings(unexcluded, entries)).toEqual([
      'GET /api/v1/connections/pxc-sample-value/backup-jobs/runs -> src/app/api/v1/connections/[id]/backup-jobs/runs/route.ts',
    ])
  })
})

describe('write contract: a read-only token is refused every write (getPrincipal)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    _resetLicenseVerdictCache()
    _resetRateLimitCounters()
    vi.spyOn(_impl, 'getServerLicense').mockResolvedValue(ENTERPRISE_WITH_API_ACCESS)
    await truncate(['api_tokens', 'users', 'tenants', 'security_policies'])
    await seedDefaultTenant()
  })

  it('(e) a token with every read scope gets 403 on each write entry', async () => {
    expect(READ_SCOPE_IDS).toHaveLength(15)
    const { secret } = await seedApiToken({ scopes: [...READ_SCOPE_IDS] })
    for (const entry of writeEntries) {
      const sample = samplePath(entry)
      headersMock.mockResolvedValue(tokenHeaders(secret, entry.id, sample, entry.method))
      const result = await getPrincipal()
      expect(result.ok, entry.id).toBe(false)
      expect(result.rejection, entry.id).toMatchObject({
        status: 403,
        body: { error: 'Token holds none of the required scopes', requiredScopes: entry.requiredScopes, route: sample },
      })
    }
  })

  it('a token holding one part, or one VM right, gets 403 on the other writes of its domain (issue #1637)', async () => {
    const cases = Object.keys(SCOPE_PARTS).flatMap(whole => partsOfScope(whole).map(scope => ({
      scope, entries: writeEntries.filter(e => e.requiredScopes.includes(whole)),
    })))
    cases.push({ scope: 'vms:snapshot', entries: writeEntries.filter(e => e.requiredScopes[0].startsWith('vms:')) })
    for (const { scope, entries } of cases) {
      const { secret } = await seedApiToken({ scopes: [scope] })
      for (const entry of entries) {
        headersMock.mockResolvedValue(tokenHeaders(secret, entry.id, samplePath(entry), entry.method))
        const result = await getPrincipal()
        expect(result.ok, `${scope} on ${entry.id}`).toBe(entry.requiredScopes.includes(scope))
      }
    }
  })

  it('task-status opens to any write scope and to no read-only token', async () => {
    const entry = getAllowlistEntryById('task-status')!
    expect(entry.requiredScopes).toEqual(WRITE_SCOPE_IDS)
    const sample = samplePath(entry)
    const readOnly = await seedApiToken({ scopes: [...READ_SCOPE_IDS] })
    headersMock.mockResolvedValue(tokenHeaders(readOnly.secret, entry.id, sample, 'GET'))
    expect((await getPrincipal()).rejection).toMatchObject({ status: 403 })
    for (const scope of WRITE_SCOPE_IDS) {
      const writer = await seedApiToken({ scopes: [scope] })
      headersMock.mockResolvedValue(tokenHeaders(writer.secret, entry.id, sample, 'GET'))
      expect((await getPrincipal()).ok, scope).toBe(true)
    }
  })
})
