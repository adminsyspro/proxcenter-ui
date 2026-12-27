// ProxCenter no longer runs free-form commands on the nodes (roadmap#107):
// a rolling update that asks for pre- or post-update commands is refused
// here, before anything reaches the orchestrator, which refuses them too.

import { foldKey } from '@/lib/orchestrator/requestBody'

export const FREE_COMMANDS_REFUSED = 'Pre- and post-update commands are no longer supported: ProxCenter does not run free-form commands on the nodes.'

const listed = (v: unknown) => Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== ''

// The orchestrator decodes JSON keys whatever their case
// (PRE_UPDATE_COMMANDS reaches the same field): match them the same way.
const FREE_COMMAND_KEYS = new Set(['pre_update_commands', 'post_update_commands'])

/** Whether a rolling-update configuration asks for pre- or post-update commands. */
export function asksForFreeCommands(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false

  return Object.entries(config as Record<string, unknown>).some(([k, v]) => FREE_COMMAND_KEYS.has(foldKey(k)) && listed(v))
}
