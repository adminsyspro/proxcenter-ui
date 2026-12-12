import { describe, expect, it } from 'vitest'
import { crdTool } from './crdTools'

describe('crdTool', () => {
  it.each([
    ['metallb.io', 'MetalLB'], ['frrk8s.metallb.io', 'MetalLB'], ['traefik.io', 'Traefik'], ['hub.traefik.io', 'Traefik Hub'],
    ['gateway.networking.k8s.io', 'Gateway API'], ['helm.cattle.io', 'k3s'], ['acme.cert-manager.io', 'cert-manager'],
    ['source.toolkit.fluxcd.io', 'Flux'], ['postgresql.cnpg.io', 'CloudNativePG'], ['example.com', null],
  ])('%s is %s', (group, tool) => {
    expect(crdTool(group)).toBe(tool)
  })
})
