export interface PerLicenseUsage {
  license_id: string
  max_nodes: number
  used_nodes: number
  unlimited?: boolean
  exceeded?: boolean
  connections?: string[]
  /** How many of used_nodes each of `connections` counts for. */
  connection_nodes?: Record<string, number>
  /** As in ImportedLicenseDTO. */
  series?: string
  is_primary?: boolean
}
export interface ImportedLicenseDTO {
  id: string
  license_id: string
  edition: string
  max_nodes: number
  cluster_uuid: string | null
  expires_at: string
  state: string
  connection_ids: string[]
  customer?: string
  type?: 'edition' | 'option' | (string & {})
  capabilities?: string[]
  /** Option keys: capability -> quantity (K8S: nodes). */
  quantities?: Record<string, number>
  /** Stable id a renewal or a quantity change keeps: the latest key of a series replaces the others. */
  series?: string
  issued_at?: string
  binding_error?: string
}
export interface LicenseTableRow {
  rowId: string
  licenseId: string
  role: 'primary' | 'import' | 'option'
  /** An import that no cluster is counted in: it has no usage to show. */
  uncounted?: boolean
  edition: string
  licensedTo: string
  usedNodes: number
  maxNodes: number
  unlimited: boolean
  expiresAt: string | null
  clusterUuid: string | null
  connectionIds: string[]
  state: string
  // More nodes than the license allows (node_status.per_license[].exceeded):
  // state reads 'exceeded' unless an expired or invalid import says worse.
  exceeded: boolean
  capabilities: string[]
  /** The quantities an option key grants (K8S: nodes); {} otherwise. */
  quantities?: Record<string, number>
  series?: string
  issuedAt?: string
}
export interface TenantRollupRow {
  tenantId: string
  tenantName: string
  usedNodes: number
  maxNodes: number
  unlimited: boolean
  licenseIds: string[]
}

interface LicenseStatusLike {
  license_id?: string
  edition?: string
  expires_at?: string
  customer?: { name?: string; company?: string }
  node_status?: { per_license?: PerLicenseUsage[] }
}

/**
 * Builds the rows for the all-licenses table: the primary (from status) plus
 * one row per imported license, joining per-license usage (used/max, from
 * node_status.per_license) with import metadata (expiry, cluster, connections,
 * from GET /license/imports). An import with no per_license entry (inert/expired)
 * shows used=0, max from its own max_nodes. Imports are listed even without
 * node_status (Community, or an import standing in for the primary), so the
 * tab always shows them with their state.
 */
export function buildLicenseTableRows(
  status: LicenseStatusLike,
  imports: ImportedLicenseDTO[],
  now: number = Date.now(),
): LicenseTableRow[] {
  const perLicense = Array.isArray(status?.node_status?.per_license) ? status.node_status!.per_license! : []

  const usageByLicenseId = new Map<string, PerLicenseUsage>()
  for (const pl of perLicense) usageByLicenseId.set(pl.license_id, pl)

  const rows: LicenseTableRow[] = []

  const primaryUsage = perLicense.find(pl => pl.is_primary)
  if (primaryUsage) {
    rows.push({
      rowId: 'primary',
      licenseId: status.license_id || primaryUsage.license_id,
      role: 'primary',
      edition: status.edition || '',
      licensedTo: status.customer?.company || status.customer?.name || '',
      usedNodes: primaryUsage.used_nodes,
      maxNodes: primaryUsage.max_nodes,
      unlimited: !!primaryUsage.unlimited || primaryUsage.max_nodes <= 0,
      expiresAt: status.expires_at || null,
      clusterUuid: null,
      connectionIds: primaryUsage.connections || [],
      state: primaryUsage.exceeded ? 'exceeded' : 'active',
      exceeded: !!primaryUsage.exceeded,
      capabilities: [],
      quantities: {},
    })
  }

  for (const imp of imports || []) {
    const isOption = imp.type === 'option'
    const usage = usageByLicenseId.get(imp.license_id)
    const state = importState(imp, now)
    rows.push({
      rowId: imp.id,
      licenseId: imp.license_id,
      role: isOption ? 'option' : 'import',
      edition: imp.edition || '',
      licensedTo: imp.customer || '',
      usedNodes: usage ? usage.used_nodes : 0,
      ...(!isOption && !usage ? { uncounted: true } : {}),
      maxNodes: isOption ? 0 : imp.max_nodes,
      unlimited: isOption ? false : imp.max_nodes <= 0,
      expiresAt: imp.expires_at || null,
      clusterUuid: imp.cluster_uuid || null,
      connectionIds: imp.connection_ids || [],
      state: state === 'active' && usage?.exceeded ? 'exceeded' : state,
      exceeded: !!usage?.exceeded,
      capabilities: imp.capabilities || [],
      quantities: imp.quantities || {},
      ...(imp.series ? { series: imp.series } : {}),
      ...(imp.issued_at ? { issuedAt: imp.issued_at } : {}),
    })
  }

  return rows
}

/**
 * The state the orchestrator gives, unless the row is unusable here: bound to
 * another server (binding_error) reads as invalid, past its expiry as expired.
 */
function importState(imp: ImportedLicenseDTO, now: number): string {
  if (imp.binding_error) return 'invalid'
  if (imp.expires_at && new Date(imp.expires_at).getTime() <= now) return 'expired'
  return imp.state
}

/**
 * Per-tenant rollup for the reseller/MSP view: groups each NON-primary license
 * under the tenant that owns its connections (a connection's owning tenant =
 * its tenantId when != 'default'). Assumes one license maps to one client's
 * clusters (the intended MSP model). The primary (provider pool) is excluded.
 */
export function computePerTenantRollup(
  perLicense: PerLicenseUsage[],
  connToTenant: Record<string, string>,
  tenantNameMap: Record<string, string>,
): TenantRollupRow[] {
  const byTenant = new Map<string, TenantRollupRow>()
  for (const lic of perLicense || []) {
    if (lic.is_primary) continue
    const conns = lic.connections || []
    const owning =
      conns.map(c => connToTenant[c]).find(tid => tid && tid !== 'default') ||
      (conns.length ? connToTenant[conns[0]] : undefined) ||
      'default'
    const row = byTenant.get(owning) || {
      tenantId: owning,
      tenantName: tenantNameMap[owning] || owning,
      usedNodes: 0,
      maxNodes: 0,
      unlimited: false,
      licenseIds: [],
    }
    row.usedNodes += lic.used_nodes
    if (lic.unlimited || lic.max_nodes <= 0) row.unlimited = true
    else row.maxNodes += lic.max_nodes
    row.licenseIds.push(lic.license_id)
    byTenant.set(owning, row)
  }
  return Array.from(byTenant.values()).sort((a, b) => a.tenantName.localeCompare(b.tenantName))
}
