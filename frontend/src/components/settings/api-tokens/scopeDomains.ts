import { partsOfScope } from '@/lib/api-tokens/scopes'

// The scope picker groups the scopes of scopes.ts by domain: one read scope
// each, and the write scopes that act on the same objects. A row is set to
// None, Read or Write; Write grants every write scope of the domain the
// creator may grant (roadmap#265), and always carries the domain's read scope
// too (a write API is unusable without listing what it acts on). The write
// rights can also be picked one by one, on demand (issue #1637). The icons
// reuse the app's vocabulary for each domain (inventory tabs, automation and
// alert settings, compliance pages). A test pins that every scope id of
// scopes.ts sits in exactly one domain.
export type ScopeDomain = {
  id: string
  icon: string
  read: string
  /** The write rights offered one by one. */
  write: readonly string[]
  /** The one scope that stands for all of `write`, on a domain whose rights are its parts. */
  whole?: string
}

/** A domain whose write rights are the parts of its single write scope. */
function splitDomain(id: string, icon: string, prefix: string): ScopeDomain {
  const whole = `${prefix}:write`
  return { id, icon, read: `${prefix}:read`, write: partsOfScope(whole), whole }
}

export const SCOPE_DOMAINS: readonly ScopeDomain[] = [
  {
    id: 'vms',
    icon: 'ri-computer-line',
    read: 'vms:read',
    write: ['vms:power', 'vms:write', 'vms:snapshot', 'vms:migrate', 'vms:nic', 'vms:delete'],
  },
  { id: 'backups', icon: 'ri-save-line', read: 'backups:read', write: ['backups:write', 'backups:restore', 'backups:delete'] },
  splitDomain('storage', 'ri-hard-drive-2-line', 'storage'),
  {
    id: 'nodes',
    icon: 'ri-server-line',
    read: 'nodes:read',
    write: ['ha:write', 'pools:write', 'network:write', 'firewall:write'],
  },
  { id: 'automation', icon: 'ri-robot-line', read: 'automation:read', write: [] },
  { id: 'alerts', icon: 'ri-alarm-warning-line', read: 'alerts:read', write: [] },
  { id: 'reports', icon: 'ri-file-list-3-line', read: 'reports:read', write: [] },
  // Multi-tenant layer (issue #1360).
  splitDomain('tenants', 'ri-building-line', 'tenants'),
  splitDomain('vdcs', 'ri-cloud-line', 'vdcs'),
  { id: 'ipam', icon: 'ri-router-line', read: 'ipam:read', write: [] },
  splitDomain('rbac', 'ri-lock-2-line', 'rbac'),
  splitDomain('users', 'ri-user-line', 'users'),
  // Service accounts, their tokens, tenant IdP connections (issue #1404).
  splitDomain('identity', 'ri-shield-user-line', 'identity'),
  // Kubernetes clusters: day-2 operations, and deploying clusters onto Proxmox.
  { id: 'kubernetes', icon: 'ri-ship-2-line', read: 'k8s:read', write: ['k8s:write', 'k8s:provision'] },
  // The MCP endpoint (roadmap#284): opens it, and each tool then needs the read right of what it reads.
  { id: 'mcp', icon: 'ri-sparkling-line', read: 'mcp:use', write: [] },
]

export type AccessLevel = 'none' | 'read' | 'write'

/** Every scope id a domain can put on a token. */
export function scopesOfDomain(domain: ScopeDomain): string[] {
  return [domain.read, ...(domain.whole ? [domain.whole] : []), ...domain.write]
}

/** The write rights of the domain that `scopes` holds, the whole scope counting for each of them. */
export function selectedRights(domain: ScopeDomain, scopes: readonly string[]): string[] {
  if (domain.whole && scopes.includes(domain.whole)) return [...domain.write]
  return domain.write.filter(scope => scopes.includes(scope))
}

export function accessLevelOf(domain: ScopeDomain, scopes: readonly string[]): AccessLevel {
  if (selectedRights(domain, scopes).length > 0) return 'write'
  return scopes.includes(domain.read) ? 'read' : 'none'
}

/**
 * `scopes` with the domain set to Read plus exactly `rights`; without the read
 * scope when it is not grantable, since a right opens the reads it needs. All the rights
 * of a split domain become its whole scope when `grantable` allows it, so a
 * token on Write is the same whether it was set with the button or box by box.
 */
export function withRights(
  domain: ScopeDomain,
  scopes: readonly string[],
  rights: readonly string[],
  grantable: (scope: string) => boolean,
  readable: boolean,
): string[] {
  const own = new Set(scopesOfDomain(domain))
  const others = scopes.filter(scope => !own.has(scope))
  const all = domain.whole && rights.length === domain.write.length && grantable(domain.whole)
  return [...others, ...(readable ? [domain.read] : []), ...(all ? [domain.whole!] : rights)]
}
