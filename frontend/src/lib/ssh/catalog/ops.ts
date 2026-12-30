// The operations ProxCenter runs on a node over SSH (roadmap#107).
//
// An EXACT operation is a fixed set of command shapes, generated from the
// builder that makes the command (specs.ts) into ssh-catalog.json: the
// barrier refuses anything else under that operation's name.
//
// A TRANSITIONAL operation is a family of migration commands, still built as
// free-form shell scripts. Until its source is converted (one source at a
// time, roadmap#107 lot 3), the barrier lets its commands through as today
// and the orchestrator keeps judging them with its historical allowlist.

export const EXACT_OPS = [
  'node.sensors',
  'node.power',
  'node.tool-check',
  'node.ha-maintenance',
  'node.upgrade',
  'node.upgrade-status',
  'node.reboot',
  'guest.screenshot',
  'guest.unlock',
  'guest.macs',
  'ceph.group-flag',
  'ceph.ok-to-stop',
  'ceph.site-latency',
  'ceph.provision',
  'sflow.probe',
  'sflow.configure',
  'connection.test',
  'connection.sudo-check',
  'compliance.audit',
  'vdc.reachability',
  'changes.config-stamps',
] as const

export const TRANSITIONAL_OPS = [
  'migration.vmware',
  'migration.v2v',
  'migration.xcpng',
  'migration.warm',
  'migration.common',
] as const

export type ExactOp = (typeof EXACT_OPS)[number]
export type TransitionalOp = (typeof TRANSITIONAL_OPS)[number]
export type SshOp = ExactOp | TransitionalOp

export function isExactOp(op: string | null): op is ExactOp {
  return op !== null && (EXACT_OPS as readonly string[]).includes(op)
}

export function isTransitionalOp(op: string | null): op is TransitionalOp {
  return op !== null && (TRANSITIONAL_OPS as readonly string[]).includes(op)
}
