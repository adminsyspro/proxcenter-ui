import { describe, expect, it } from 'vitest'

import mockData from '@/lib/demo/mock-data.json'

import { DEMO_CONSOLE_WINDOWS, demoScreenLines } from './demoConsoles'

const resources = ((mockData as Record<string, any>)['/api/v1/connections/demo-pve-cluster-001/resources']?.data ?? []) as any[]

describe('demo consoles', () => {
  it('a few consoles wait minimized in the task bar', () => {
    expect(DEMO_CONSOLE_WINDOWS.length).toBeGreaterThanOrEqual(3)
    expect(DEMO_CONSOLE_WINDOWS.every(w => w.minimized && !w.maximized)).toBe(true)
  })

  it('each one is a running guest of the demo inventory, on its node', () => {
    for (const w of DEMO_CONSOLE_WINDOWS) {
      const guest = resources.find(r => r.type === w.type && String(r.vmid) === w.vmid)

      expect(guest, `${w.type} ${w.vmid}`).toBeDefined()
      expect({ node: guest.node, name: guest.name, status: guest.status }).toEqual({ node: w.node, name: w.name, status: 'running' })
    }
  })

  it('the simulated screen shows the guest waiting for a login', () => {
    expect(demoScreenLines({ name: 'web-prod-01', vmid: '100', type: 'qemu' }).join('\n')).toMatch(/web-prod-01 login:/)
  })
})
