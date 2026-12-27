/** Screens fed by the demo answers: each one stopped on the `{ data: [] }` answer of a route without a mock. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { PoliciesView } from '@/app/(dashboard)/infrastructure/inventory/k8s/[id]/policies/PoliciesView'
import EncryptionCard from '@/components/settings/encryption/EncryptionCard'

import { demoResponse } from '../demo-api'
import { DEMO_K8S_CLUSTERS } from '../k8s/fleet'

beforeEach(() => {
  vi.stubEnv('DEMO_MODE', 'true')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
    (await demoResponse(new Request(`http://localhost${url}`, init))) ?? new Response('{}', { status: 404 })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('screens on the demo data', () => {
  it('HTTPS / Certificates shows the encryption keys at rest: one active key, every secret under it', async () => {
    renderWithProviders(<EncryptionCard />)

    expect(await screen.findByText('All stored secrets are under the active key')).toBeTruthy()
    expect(screen.getByText('Created')).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it.each(DEMO_K8S_CLUSTERS.map(c => [c.id]))('the Network tab of the policies of %s lists its namespaces and draws the matrix', async id => {
    renderWithProviders(<PoliciesView clusterId={id} namespace="" clusterWide kyverno={false} namespaces={[]} />)

    expect(await screen.findByTestId('network-row-kube-system')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Matrix' }))
    expect(screen.queryByTestId('network-row-kube-system')).toBeNull()
  })

  it('the two projects of the production cluster are isolated', async () => {
    renderWithProviders(<PoliciesView clusterId="demo-k8s-prod" namespace="" clusterWide kyverno={false} namespaces={[]} />)

    for (const ns of ['shop', 'payments']) {
      expect((await screen.findByTestId(`network-row-${ns}`)).textContent).toContain('Active')
    }
  })
})
