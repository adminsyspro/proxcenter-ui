// PURE module. A scope is a named bundle of EXISTING RBAC permission keys
// (spec section 7). The RBAC assignment scope vocabulary
// (global/connection/node/vm/tag/pool) is orthogonal and untouched.
//
// INVARIANT (#632): the `:read` scopes may only bundle read permissions.
// Every key in READ_SCOPE_DEFINITIONS must be non-dangerous in the seeded
// catalogue AND end in .view or .content — scopes.test.ts enforces both, so a
// future read scope cannot quietly hand a token something write-capable.
// Write scopes (WRITE_SCOPE_DEFINITIONS) list their keys explicitly instead;
// the tests pin the exact tables and forbid automation.*, console and NIC
// mac/vlan keys in them, and admin.* outside ADMIN_WRITE_SCOPE_IDS.
// `compliance:read` used to violate the read invariant: it mapped to
// `admin.compliance`, the single permission guarding both the compliance reads
// and its five mutations. It was inert (no compliance path is in the
// allowlist, so the scope opened nothing at all) but it would have become a
// real escalation the day a compliance route was allowlisted. Removed rather
// than papered over; exposing compliance over the API needs a read-only
// permission to map to first.
export const READ_SCOPE_DEFINITIONS: Record<string, readonly string[]> = {
  "vms:read": ["vm.view"],
  "nodes:read": ["node.view", "connection.view"],
  "storage:read": ["storage.view", "storage.content"],
  "backups:read": ["backup.view", "backup.job.view"],
  "automation:read": ["automation.view"],
  "alerts:read": ["alerts.view", "events.view"],
  "reports:read": ["reports.view"],
  // Multi-tenant layer (issue #1360). The admin reads map the read-only
  // children of the admin rights, never the admin rights themselves.
  "tenants:read": ["admin.tenants.view"],
  "vdcs:read": ["admin.settings.view", "vm.view", "sdn.vnet.view"],
  "ipam:read": ["sdn.vnet.view"],
  "rbac:read": ["admin.rbac.view"],
  "users:read": ["admin.users.view"],
  // Service accounts, their tokens (never a secret) and the IdP connection of
  // customer tenants (issue #1404).
  "identity:read": ["admin.apitokens.view", "admin.settings.view"],
  // Kubernetes clusters of the tenant, imported or deployed onto Proxmox:
  // their inventory, resources, events and deployment state. Never a
  // kubeconfig (no route serving one is allowlisted).
  "k8s:read": ["k8s.view"],
  // Opens the MCP endpoint (roadmap#284) and nothing else: it holds no
  // permission, so what an AI assistant reads is set by the other scopes of
  // the token, and a token made before MCP existed does not open it.
  "mcp:use": [],
}

/**
 * Read scopes whose creator must hold every key, at creation and on each
 * call, exactly like a write scope: they read administration data (users,
 * roles, tenants, provider settings, vDC networks) that holding
 * admin.apitokens alone does not show. reports:read is one of them since it
 * opens what every tenant costs (vDC showback, roadmap#286). mcp:use holds no
 * key, it is here for the rest of the check: the endpoint closes with the
 * account of its creator. The older read
 * scopes keep their historical rule.
 */
export const CREATOR_CHECKED_READ_SCOPE_IDS: readonly string[] = ["tenants:read", "vdcs:read", "ipam:read", "rbac:read", "users:read", "identity:read", "k8s:read", "reports:read", "mcp:use"]

/** Parts that hold the same permissions: what tells them apart is the routes each one opens. */
function partsHolding(permissions: readonly string[], ...ids: string[]): Record<string, readonly string[]> {
  return Object.fromEntries(ids.map(id => [id, permissions]))
}

/**
 * The parts of the write scopes that open a whole domain on their own (issue
 * #1637): one narrower scope per kind of operation, so a token can hold one
 * without the others. The whole scope keeps its meaning and opens every route
 * of its parts; a part never carries a permission its whole does not.
 */
export const SCOPE_PARTS: Record<string, Record<string, readonly string[]>> = {
  "storage:write": {
    "storage:upload": ["storage.view", "storage.content", "storage.upload", "connection.view"],
    "storage:config": ["storage.view", "storage.content", "connection.view", "connection.manage", "backup.view"],
    "storage:delete": ["storage.view", "storage.content", "storage.delete", "connection.view"],
  },
  "vdcs:write": partsHolding(["admin.settings.view", "admin.settings.vdcs"], "vdcs:manage", "vdcs:evpn", "vdcs:policies", "vdcs:delete"),
  "tenants:write": partsHolding(["admin.tenants.view", "admin.tenants"], "tenants:manage", "tenants:members", "tenants:delete"),
  "users:write": partsHolding(["admin.users.view", "admin.users"], "users:create", "users:update", "users:delete"),
  "rbac:write": partsHolding(["admin.rbac.view", "admin.rbac"], "rbac:assign", "rbac:revoke"),
  "identity:write": {
    ...partsHolding(["admin.apitokens.view", "admin.apitokens"], "identity:accounts", "identity:tokens"),
    ...partsHolding(["admin.settings.view", "admin.settings.identity"], "identity:idp"),
  },
}

export const WRITE_SCOPE_DEFINITIONS: Record<string, readonly string[]> = {
  "vms:power": ["vm.view", "connection.view", "vm.start", "vm.stop", "vm.restart", "vm.suspend"],
  "vms:write": ["vm.view", "connection.view", "vm.create", "vm.clone", "vm.config"],
  "vms:snapshot": ["vm.view", "connection.view", "vm.snapshot"],
  "vms:migrate": ["vm.view", "connection.view", "vm.migrate"],
  "vms:delete": ["vm.view", "connection.view", "vm.delete"],
  // The NIC identity keys no other scope carries: a VLAN tag or a MAC chosen
  // by the caller (roadmap#265). Checked against the creator like every write
  // scope, and the vDC network allow-list still bounds the VLAN.
  "vms:nic": ["vm.view", "connection.view", "vm.config.nic.mac", "vm.config.nic.vlan"],
  "backups:write": [
    "backup.view",
    "connection.view",
    "backup.job.view",
    "backup.job.create",
    "backup.job.edit",
    "backup.job.delete",
    "backup.job.run",
    "vm.backup",
  ],
  "backups:restore": ["backup.view", "connection.view", "vm.backup", "backup.restore"],
  "backups:delete": ["backup.view", "connection.view", "backup.delete"],
  "storage:write": [
    "storage.view",
    "storage.content",
    "storage.upload",
    "storage.delete",
    "connection.view",
    "connection.manage",
    "backup.view",
  ],
  "ha:write": ["node.view", "connection.view", "node.manage", "connection.manage"],
  "pools:write": ["connection.view", "connection.manage"],
  "network:write": [
    "node.view",
    "connection.view",
    "node.network",
    "connection.manage",
    "sdn.vnet.view",
    "sdn.vnet.create",
    "sdn.vnet.edit",
    "sdn.vnet.delete",
  ],
  "firewall:write": ["node.view", "connection.view", "node.manage"],
  // Provider administration (issue #1360): a write scope with admin
  // keys, both narrow children of admin.settings that need a global grant,
  // on routes that answer the provider tenant only.
  "vdcs:write": ["admin.settings.view", "admin.settings.vdcs", "vm.view", "sdn.vnet.view"],
  // Tenants, users and role assignments (issue #1360). Each carries the admin
  // right of its own domain and nothing else. A token never acts as a super
  // admin: roles themselves, protected accounts and protected roles stay out
  // of its reach whatever its scopes.
  "tenants:write": ["admin.tenants.view", "admin.tenants"],
  "users:write": ["admin.users.view", "admin.users"],
  "rbac:write": ["admin.rbac.view", "admin.rbac"],
  // Service accounts and their tokens, the IdP connection of customer tenants
  // (issue #1404). A token never mints a token wider than itself, nor one its
  // service account could not use.
  "identity:write": ["admin.apitokens.view", "admin.apitokens", "admin.settings.view", "admin.settings.identity"],
  // Kubernetes: the day-2 operations on nodes and workloads (cordon, drain,
  // restart, scale, rollback, pod deletion), and apart from them the
  // deployment of clusters onto Proxmox with their workers, upgrades and
  // destruction, which create and destroy VMs.
  "k8s:write": ["k8s.view", "k8s.manage", "k8s.namespaces"],
  "k8s:provision": ["k8s.view", "k8s.provision"],
  ...Object.assign({}, ...Object.values(SCOPE_PARTS)),
}

export const SCOPE_DEFINITIONS: Record<string, readonly string[]> = {
  ...READ_SCOPE_DEFINITIONS,
  ...WRITE_SCOPE_DEFINITIONS,
}

export const READ_SCOPE_IDS = Object.keys(READ_SCOPE_DEFINITIONS)
export const WRITE_SCOPE_IDS = Object.keys(WRITE_SCOPE_DEFINITIONS)
export const ALL_SCOPE_IDS = Object.keys(SCOPE_DEFINITIONS)

/** The part ids of a whole write scope; empty for any other scope. */
export function partsOfScope(id: string): string[] {
  return Object.hasOwn(SCOPE_PARTS, id) ? Object.keys(SCOPE_PARTS[id]) : []
}

/** The scopes with, after them, the parts of every whole write scope among them. */
export function withScopeParts(ids: readonly string[]): string[] {
  return [...new Set([...ids, ...ids.flatMap(partsOfScope)])]
}

/** Whether a token carrying `carried` holds `id`, by itself or through the whole scope it is a part of. */
export function carriesScope(carried: readonly string[], id: string): boolean {
  return withScopeParts(carried).includes(id)
}

/**
 * Write scopes carrying an admin right, which only counts when granted
 * globally. They read back what they manage.
 */
export const ADMIN_WRITE_SCOPE_IDS: readonly string[] = withScopeParts(["vdcs:write", "tenants:write", "users:write", "rbac:write", "identity:write"])

/**
 * Kubernetes scopes: a cluster belongs to a tenant, not to a connection (an
 * imported one has none), so no connection perimeter bounds them.
 */
export const K8S_SCOPE_IDS: readonly string[] = ["k8s:read", "k8s:write", "k8s:provision"]

/**
 * Write scopes no connection perimeter can hold: vDC operations reach
 * clusters beyond any one connection (fleet-wide VNI scan, stretched
 * networks, PBS storages), and tenants, users and role assignments belong to
 * no connection at all. A token restricted to connections cannot carry them
 * (issue #1360).
 */
export const FLEET_SCOPE_IDS: readonly string[] = [...ADMIN_WRITE_SCOPE_IDS, ...K8S_SCOPE_IDS]

/**
 * Scopes whose every route answers the provider tenant only: a customer
 * tenant's token is never minted with them (issue #1404).
 */
export const PROVIDER_ONLY_SCOPE_IDS: readonly string[] = withScopeParts(["tenants:read", "tenants:write", "vdcs:write"])

/** Scopes that let a token destroy data; the UI asks for extra confirmation. */
export const DESTRUCTIVE_SCOPE_IDS: readonly string[] = [
  "vms:delete", "backups:delete", "k8s:provision",
  "storage:delete", "vdcs:delete", "tenants:delete", "users:delete",
]

/**
 * Scopes whose every route is closed to a vDC tenant (lib/tenant/iaasGuard):
 * its tokens are never minted with them.
 */
export const NOT_FOR_VDC_TENANT_SCOPE_IDS: readonly string[] = ["mcp:use"]

export function isWriteScope(id: string): boolean {
  return Object.hasOwn(WRITE_SCOPE_DEFINITIONS, id)
}

/**
 * Scopes that read administration data: the admin read scopes and the admin
 * write scopes, which read back what they manage. A read relying on one of
 * them checks the creator's rights again on every call, write scope or not.
 */
export function readsAdminData(id: string): boolean {
  return CREATOR_CHECKED_READ_SCOPE_IDS.includes(id) || ADMIN_WRITE_SCOPE_IDS.includes(id)
}

/** Scopes the creator must hold: every write scope and the admin read scopes. */
export function isCreatorCheckedScope(id: string): boolean {
  return isWriteScope(id) || CREATOR_CHECKED_READ_SCOPE_IDS.includes(id)
}

/** Unknown scopes contribute nothing (fail-closed). */
export function expandScopes(scopes: readonly string[]): Set<string> {
  const permissions = new Set<string>()
  for (const scope of scopes) {
    for (const permission of SCOPE_DEFINITIONS[scope] ?? []) permissions.add(permission)
  }
  return permissions
}
