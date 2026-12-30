import { useCallback } from 'react'

import { useRBAC } from '@/contexts/RBACContext'

// The right the route of each guest action checks. Resuming a paused guest is
// the suspend right, not the start one.
const RIGHT = {
  start: 'vm.start',
  resume: 'vm.suspend',
  suspend: 'vm.suspend',
  shutdown: 'vm.stop',
  stop: 'vm.stop',
  reboot: 'vm.restart',
  console: 'vm.console',
  clone: 'vm.clone',
  template: 'vm.config.hardware',
  snapshot: 'vm.snapshot',
  backup: 'vm.backup',
  migrate: 'vm.migrate',
  unlock: 'vm.config.hardware',
  delete: 'vm.delete',
} as const

export type GuestAction = keyof typeof RIGHT

/**
 * Tells which guest actions the current user may run, so that a button or a
 * menu greys the ones the server would refuse. A right held on some guests
 * only counts: the server decides for the others.
 */
export function useGuestActionRights(): (action: GuestAction) => boolean {
  const { hasPermission } = useRBAC()

  return useCallback((action: GuestAction) => hasPermission(RIGHT[action]), [hasPermission])
}
