import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

import { useGuestActionRights, type GuestAction } from './useGuestActionRights'

let rights: string[] = []
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: (p: string) => rights.includes(p) }) }))

const allowed = (...held: string[]) => {
  rights = held
  const can = renderHook(() => useGuestActionRights()).result.current
  const all: GuestAction[] = ['start', 'resume', 'suspend', 'shutdown', 'stop', 'reboot', 'console', 'clone', 'template', 'snapshot', 'backup', 'migrate', 'unlock', 'delete']

  return all.filter(can)
}

describe('useGuestActionRights', () => {
  it('asks for the right the route of each action checks', () => {
    expect(allowed()).toEqual([])
    expect(allowed('vm.start')).toEqual(['start'])
    expect(allowed('vm.suspend')).toEqual(['resume', 'suspend'])
    expect(allowed('vm.stop')).toEqual(['shutdown', 'stop'])
    expect(allowed('vm.restart')).toEqual(['reboot'])
    expect(allowed('vm.config.hardware')).toEqual(['template', 'unlock'])
    expect(allowed('vm.console', 'vm.clone', 'vm.snapshot', 'vm.backup', 'vm.migrate', 'vm.delete'))
      .toEqual(['console', 'clone', 'snapshot', 'backup', 'migrate', 'delete'])
  })
})
