import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { K8sSectionCounts } from './K8sSectionCounts'

afterEach(cleanup)

describe('K8sSectionCounts', () => {
  it('sums the nodes and pods of the clusters that answered', () => {
    renderWithProviders(<K8sSectionCounts clusters={3} counts={{ a: { nodes: 2, pods: 22 }, b: { nodes: 2, pods: 9 }, c: { nodes: 2, pods: 56 } }} />)
    expect(screen.getByText('(3 clusters, 6 nodes, 87 pods)')).toBeTruthy()
  })

  it('leaves out a figure no cluster could give, and says one cluster in the singular', () => {
    renderWithProviders(<K8sSectionCounts clusters={1} counts={{ a: { nodes: 1, pods: null } }} />)
    expect(screen.getByText('(1 cluster, 1 node)')).toBeTruthy()
  })

  it('shows the clusters alone until the counts arrive', () => {
    renderWithProviders(<K8sSectionCounts clusters={2} counts={null} />)
    expect(screen.getByText('(2 clusters)')).toBeTruthy()
  })
})
