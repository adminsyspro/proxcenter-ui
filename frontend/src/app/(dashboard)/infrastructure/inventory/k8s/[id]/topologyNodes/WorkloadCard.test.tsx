import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { ReactFlowProvider } from '@xyflow/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { WorkloadCard } from './WorkloadCard'

afterEach(cleanup)

const card = (data: Record<string, unknown>) => renderWithProviders(
  <ReactFlowProvider><WorkloadCard data={{ width: 200, height: 70, healthy: true, ...data } as never} /></ReactFlowProvider>,
)

describe('WorkloadCard', () => {
  it('says which Proxmox storage holds a volume', () => {
    card({ kind: 'pv', name: 'pv-1', subline: '1Gi', storage: { driver: 'csi.proxmox.sinextra.dev', proxmox: { region: 'lab', node: 'pve2', storage: 'local-lvm' } } })
    expect(screen.getByLabelText('Proxmox storage')).toBeInTheDocument()
    expect(screen.getByText('local-lvm @ pve2 · 1Gi')).toBeInTheDocument()
  })

  it('names the new kinds in their badge, and says why a secret is missing', () => {
    card({ kind: 'secret', name: 'env', healthy: false, reason: 'NotFound' })
    expect(screen.getByText('Secret')).toBeInTheDocument()
    expect(screen.getByText('NotFound')).toBeInTheDocument()
    cleanup()
    card({ kind: 'hpa', name: 'web', subline: '1–3 · 2' })
    expect(screen.getByText('Autoscaler')).toBeInTheDocument()
  })

  it('shows the restarts and the warnings of the last hour', () => {
    card({ kind: 'podGroup', name: 'web', podCount: 2, healthyCount: 1, restarts: 7, warnings: 3 })
    expect(screen.getByLabelText('7 restarts')).toBeInTheDocument()
    expect(screen.getByLabelText('3 warnings in the last hour')).toBeInTheDocument()
  })

  it('says why a card is degraded', () => {
    card({ kind: 'podGroup', name: 'web', healthy: true, reason: 'ContainerCreating', podCount: 2, healthyCount: 1 })
    expect(screen.getByText('ContainerCreating')).toBeInTheDocument()
  })
})

