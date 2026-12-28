// The token scopes each catalog tool needs over MCP (roadmap#284): all of
// them, on top of mcp:use. The tools check the caller's permissions where they
// read a host, an alert or an automation; several others only rely on the
// inventory they are handed, so what a token may ask is decided here, by the
// scopes an administrator ticked. Same reading as the REST API: vms:read shows
// guests, nodes:read the hosts and the cluster. A tool that counts guests or
// hosts asks for the scope that shows them: without it, it would answer "none
// unprotected" or "no failed task" for what it cannot see.
// No import here: the token dialog reads this table in the browser.
export const TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = {
  list_hosts: ["nodes:read"],
  list_guests: ["vms:read"],
  rank_guest_hardware: ["vms:read"],
  get_capacity: ["vms:read", "nodes:read"],
  simulate_migration: ["vms:read", "nodes:read"],
  list_alerts: ["alerts:read", "vms:read", "nodes:read"],
  list_tasks: ["alerts:read", "vms:read", "nodes:read"],
  list_changes: ["vms:read", "nodes:read"],
  // The migrations page asks for the right to migrate, and so does the tool.
  list_migrations: ["vms:migrate"],
  get_vdc_quotas: ["vms:read"],
  get_drs_status: ["automation:read", "vms:read", "nodes:read"],
  get_site_recovery_status: ["automation:read", "vms:read"],
  get_guest_hardware: ["vms:read"],
  get_node_hardware: ["nodes:read"],
  rank_storage: ["storage:read", "nodes:read"],
  get_backup_coverage: ["backups:read", "vms:read"],
  get_ha_status: ["vms:read", "nodes:read"],
  get_ceph_status: ["nodes:read"],
  list_ceph_osds: ["nodes:read"],
  get_host_maintenance: ["nodes:read"],
  get_gpus: ["vms:read", "nodes:read"],
  get_metrics_history: ["vms:read", "nodes:read"],
  forecast_capacity: ["storage:read", "nodes:read"],
  get_cve_exposure: ["nodes:read"],
}

/** Read-only tools MCP does not offer, and why. */
export const TOOLS_NOT_OFFERED: Readonly<Record<string, string>> = {
  get_health_trend: "Answers only a caller who sees the whole infrastructure, which a token never is",
}

/** Whether a token with these scopes opens at least one tool. */
export function opensATool(scopes: readonly string[]): boolean {
  return Object.values(TOOL_SCOPES).some(needed => needed.every(scope => scopes.includes(scope)))
}
