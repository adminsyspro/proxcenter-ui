import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import FeatureGuard from './FeatureGuard'

const useLicenseMock = vi.fn()
vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: () => useLicenseMock(),
  Features: { HA: 'control_plane_ha' },
}))
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ back: vi.fn(), push: vi.fn() }) }))

describe('FeatureGuard', () => {
  beforeEach(() => useLicenseMock.mockReset())
  afterEach(() => cleanup())

  it('renders children when the feature is granted', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
    render(<FeatureGuard feature='control_plane_ha'><div data-testid='inner' /></FeatureGuard>)
    expect(screen.getByTestId('inner')).toBeInTheDocument()
  })

  it('renders the add-on upsell when denied', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: false })
    render(<FeatureGuard feature='control_plane_ha'><div data-testid='inner' /></FeatureGuard>)
    expect(screen.queryByTestId('inner')).not.toBeInTheDocument()
    expect(screen.getByText('license.optionRestricted')).toBeInTheDocument()
    expect(screen.getByText('license.addonChip')).toBeInTheDocument()
  })

  it('renders nothing but a loader while license loads', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: true })
    render(<FeatureGuard feature='control_plane_ha'><div data-testid='inner' /></FeatureGuard>)
    expect(screen.queryByTestId('inner')).not.toBeInTheDocument()
    expect(screen.queryByText('license.optionRestricted')).not.toBeInTheDocument()
  })

  it('draws the add-on mark given in place of the puzzle on a page', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: false })
    const { container } = render(
      <FeatureGuard feature='kubernetes' icon={<img data-testid='mark' alt='' />}>{null}</FeatureGuard>
    )
    expect(screen.getByTestId('mark')).toBeInTheDocument()
    expect(container.querySelector('.ri-puzzle-line')).toBeNull()
  })

  it('renders the panel upsell with the add-on mark, the chip and the texts', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: false })
    render(
      <FeatureGuard feature='kubernetes' featureName='ProxCenter Kubernetes' variant='panel' icon={<img data-testid='mark' alt='' />}>
        <div data-testid='inner' />
      </FeatureGuard>
    )
    const panel = screen.getByTestId('addon-panel-upsell')
    expect(panel).toBeInTheDocument()
    expect(screen.getByTestId('mark')).toBeInTheDocument()
    expect(screen.queryByTestId('inner')).not.toBeInTheDocument()
    expect(screen.getByText('license.addonChip')).toBeInTheDocument()
    expect(screen.getByText('license.optionRestricted')).toBeInTheDocument()
    expect(screen.getByText('license.featureRequiresOption')).toBeInTheDocument()
    expect(screen.getByText('license.optionUpgradeDescription')).toBeInTheDocument()
  })

  it('falls back to the puzzle in the panel when no mark is given', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: false })
    const { container } = render(<FeatureGuard feature='kubernetes' variant='panel'>{null}</FeatureGuard>)
    // One puzzle as the mark, one in the add-on chip.
    expect(container.querySelectorAll('.ri-puzzle-line')).toHaveLength(2)
  })

  it('renders the children in the panel variant when the feature is granted', () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
    render(<FeatureGuard feature='kubernetes' variant='panel'><div data-testid='inner' /></FeatureGuard>)
    expect(screen.getByTestId('inner')).toBeInTheDocument()
    expect(screen.queryByTestId('addon-panel-upsell')).not.toBeInTheDocument()
  })
})
