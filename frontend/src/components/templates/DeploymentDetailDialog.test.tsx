import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/hooks/useTaskDetail', () => ({ useTaskDetail: () => ({ data: null }) }))
const vdcTenant = vi.hoisted(() => ({ value: false }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))

import DeploymentDetailDialog from './DeploymentDetailDialog'

const deployment = {
  id: 'deploy-1', blueprintId: null, blueprintName: null, connectionId: 'conn-1',
  node: 'pve1', vmid: 100, vmName: 'test', imageSlug: 'debian-12', status: 'failed',
  currentStep: 'failed', error: 'Permission denied', taskUpid: null, config: null,
  startedAt: '2026-09-18T00:00:00Z', completedAt: null, createdAt: '2026-09-18T00:00:00Z',
}

afterEach(() => { vdcTenant.value = false; cleanup() })

describe('deployment detail after failure', () => {
  it('does not show an increasing duration for legacy failures without an end timestamp', () => {
    render(<DeploymentDetailDialog open deployment={deployment} onClose={() => {}} />)
    expect(screen.getByText('tasks.detail.duration').parentElement).toHaveTextContent('—')
  })

  it('uses the recorded failure timestamp and displays the selected image storage', () => {
    render(<DeploymentDetailDialog open deployment={{ ...deployment, completedAt: '2026-09-18T00:00:12Z', config: { downloadStorage: 'imports' } }} onClose={() => {}} />)
    expect(screen.getByText('tasks.detail.duration').parentElement).toHaveTextContent('12s')
    expect(screen.getByText('templates.deploy.target.imageStorage: imports')).toBeInTheDocument()
    expect(screen.getByText('Permission denied')).toBeInTheDocument()
  })

  it('shows neither the host nor the image storage to a vDC tenant', () => {
    vdcTenant.value = true
    render(<DeploymentDetailDialog open deployment={{ ...deployment, config: { downloadStorage: 'imports' } }} onClose={() => {}} />)
    expect(document.body.textContent).not.toContain('pve1')
    expect(document.body.textContent).not.toContain('imports')
    expect(screen.queryByText('templates.deploy.target.node')).toBeNull()
    expect(document.body.textContent).toContain('VMID: 100')
  })
})
