import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import GuestContextMenu, { type GuestMenuTarget } from './GuestContextMenu'

let rights: string[] | 'all' = 'all'
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: (p: string) => rights === 'all' || rights.includes(p) }) }))

const guest = (over: Partial<GuestMenuTarget> = {}): GuestMenuTarget => ({
  mouseX: 1, mouseY: 1, connId: 'c1', node: 'pve1', type: 'qemu', vmid: '101', name: 'web', status: 'stopped', isCluster: true, sshEnabled: true, ...over,
})
const handlers = () => ({
  onClose: vi.fn(), onPower: vi.fn(), onClone: vi.fn(), onTemplate: vi.fn(), onSnapshot: vi.fn(),
  onBackup: vi.fn(), onMigrate: vi.fn(), onConsole: vi.fn(), onUnlock: vi.fn(),
})
const open = (target: GuestMenuTarget | null, over: Record<string, unknown> = {}) => {
  const h = handlers()
  renderWithProviders(<GuestContextMenu target={target} busy={false} unlocking={false} migratable {...h} {...over} />)

  return h
}
const items = () => screen.getAllByRole('menuitem').map(i => i.textContent!.trim())
const enabled = () => screen.getAllByRole('menuitem').filter(i => i.getAttribute('aria-disabled') !== 'true').map(i => i.textContent!.trim())

describe('GuestContextMenu', () => {
  beforeEach(() => { rights = 'all' })

  it('offers what the state of the guest allows', () => {
    open(guest())
    expect(items()).toEqual(['Start', 'Pause', 'Hibernate', 'Shutdown (clean stop)', 'Stop', 'Reboot', 'Reset (unsafe)', 'Clone', 'Convert to Template', 'Take Snapshot', 'Backup now', 'Migrate', 'Console', 'Unlock'])
    expect(enabled()).toEqual(['Start', 'Clone', 'Convert to Template', 'Take Snapshot', 'Backup now', 'Migrate', 'Console', 'Unlock'])
  })

  it('offers the power actions of a running guest', () => {
    open(guest({ status: 'running' }))
    expect(enabled()).toEqual(['Pause', 'Hibernate', 'Shutdown (clean stop)', 'Stop', 'Reboot', 'Reset (unsafe)', 'Clone', 'Take Snapshot', 'Backup now', 'Migrate', 'Console', 'Unlock'])
  })

  it('greys what the user has no right to run', () => {
    rights = ['vm.view', 'vm.config', 'vm.config.hardware']
    open(guest())
    expect(items()).toHaveLength(14)
    expect(enabled()).toEqual(['Convert to Template', 'Unlock'])
  })

  it('asks for the suspend right to resume a paused guest', () => {
    rights = ['vm.start']
    open(guest({ status: 'paused' }))
    expect(items()[0]).toBe('Resume')
    expect(enabled()).toEqual([])
  })

  it('leaves out the moves and the unlock that cannot run here', () => {
    open(guest({ isCluster: false, sshEnabled: false }))
    expect(items()).not.toContain('Migrate')
    expect(items()).not.toContain('Unlock')
  })

  it('has only the clone for a template, with its right', () => {
    rights = ['vm.view']
    open(guest({ template: true }))
    expect(items()).toEqual(['Clone'])
    expect(enabled()).toEqual([])
  })

  it('greys everything while an action runs, and is closed without a guest', () => {
    open(guest(), { busy: true })
    expect(enabled()).toEqual([])
    open(null)
    expect(screen.getAllByRole('menu')).toHaveLength(1)
  })

  it('hands each entry to its handler', () => {
    const h = open(guest())
    const click = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name }))
    for (const name of ['Start', 'Clone', 'Convert to Template', 'Take Snapshot', 'Backup now', 'Migrate', 'Console', 'Unlock']) click(name)
    expect(h.onPower).toHaveBeenCalledWith('start')
    for (const f of [h.onClone, h.onTemplate, h.onSnapshot, h.onBackup, h.onMigrate, h.onConsole, h.onUnlock]) expect(f).toHaveBeenCalledOnce()
  })

  it('sends the power action under the name the tree knows', () => {
    const h = open(guest({ status: 'running' }))
    for (const name of ['Pause', 'Hibernate', 'Shutdown (clean stop)', 'Stop', 'Reboot', 'Reset (unsafe)']) fireEvent.click(screen.getByRole('menuitem', { name }))
    expect(h.onPower.mock.calls.flat()).toEqual(['suspend', 'hibernate', 'shutdown', 'stop', 'reboot', 'reset'])
  })
})
