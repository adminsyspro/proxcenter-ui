import { describe, it, expect } from 'vitest'
import {
  Features,
  EDITION_FEATURES,
  effectiveHasFeature,
  isEnterpriseEdition,
  optionDisplayName,
  OPTION_REGISTRY,
  optionQuantity,
  k8sNodeQuota,
} from './features'

const enterprise = { licensed: true, expired: false, edition: 'enterprise' }

describe('effectiveHasFeature', () => {
  it('grants an edition feature to a licensed enterprise', () => {
    expect(effectiveHasFeature(enterprise, Features.DRS)).toBe(true)
  })
  it('denies HA without the option, even on enterprise', () => {
    expect(effectiveHasFeature(enterprise, Features.HA)).toBe(false)
  })
  it('grants HA via options on enterprise', () => {
    expect(effectiveHasFeature({ ...enterprise, options: ['control_plane_ha'] }, Features.HA)).toBe(true)
  })
  it('grants HA via options on enterprise_plus', () => {
    expect(
      effectiveHasFeature(
        { licensed: true, expired: false, edition: 'enterprise_plus', options: ['control_plane_ha'] },
        Features.HA,
      ),
    ).toBe(true)
  })
  it('denies options on a non-enterprise edition (defense in depth)', () => {
    expect(
      effectiveHasFeature(
        { licensed: true, expired: false, edition: 'community', options: ['control_plane_ha'] },
        Features.HA,
      ),
    ).toBe(false)
  })
  it('denies everything when expired', () => {
    expect(effectiveHasFeature({ ...enterprise, expired: true, options: ['control_plane_ha'] }, Features.HA)).toBe(false)
    expect(effectiveHasFeature({ ...enterprise, expired: true }, Features.DRS)).toBe(false)
  })
  it('denies everything when unlicensed, null or empty', () => {
    expect(effectiveHasFeature(null, Features.DRS)).toBe(false)
    expect(effectiveHasFeature(undefined, Features.HA)).toBe(false)
    expect(effectiveHasFeature({}, Features.DRS)).toBe(false)
    expect(effectiveHasFeature({ licensed: false, edition: 'enterprise', options: ['control_plane_ha'] }, Features.HA)).toBe(false)
  })
})

describe('registry and edition mapping invariants', () => {
  it('HA is the control_plane_ha option capability', () => {
    expect(Features.HA).toBe('control_plane_ha')
  })
  it('HA belongs to NO edition feature list', () => {
    for (const [edition, list] of Object.entries(EDITION_FEATURES)) {
      expect(list.includes(Features.HA), `HA leaked into ${edition}`).toBe(false)
    }
  })
  // enterprise_plus is the higher tier, so it can add features but must never
  // drop one. `white_label` was missing from it while present in `enterprise`,
  // and effectiveHasFeature has no inheritance between editions, so paying more
  // silently removed white labeling, and with it any hope of branded reports.
  it('enterprise_plus is a superset of enterprise', () => {
    const missing = EDITION_FEATURES.enterprise.filter(f => !EDITION_FEATURES.enterprise_plus.includes(f))

    expect(missing, `enterprise_plus is missing ${missing.join(', ')}`).toEqual([])
  })

  it('grants white labeling on both enterprise tiers without an option', () => {
    for (const edition of ['enterprise', 'enterprise_plus']) {
      expect(
        effectiveHasFeature({ licensed: true, edition }, 'white_label'),
        `white_label denied on ${edition}`,
      ).toBe(true)
    }

    expect(effectiveHasFeature({ licensed: true, edition: 'community' }, 'white_label')).toBe(false)
  })

  it('isEnterpriseEdition matches both enterprise tiers only', () => {
    expect(isEnterpriseEdition('enterprise')).toBe(true)
    expect(isEnterpriseEdition('enterprise_plus')).toBe(true)
    expect(isEnterpriseEdition('community')).toBe(false)
    expect(isEnterpriseEdition(undefined)).toBe(false)
  })
  it('every registered option has display info; unknown ids fall back to the raw id', () => {
    expect(OPTION_REGISTRY.control_plane_ha.name).toBe('ProxCenter HA')
    expect(optionDisplayName('control_plane_ha')).toBe('ProxCenter HA')
    expect(optionDisplayName('mystery_cap')).toBe('mystery_cap')
  })
  it('describes the API Access option as covering reads and writes', () => {
    const { description } = OPTION_REGISTRY.api_access
    expect(description).toMatch(/read and write/i)
    expect(description).not.toMatch(/read-only/i)
  })

  it('grants incidents to both enterprise tiers and not to community', () => {
    expect(Features.INCIDENTS).toBe('incidents')
    expect(EDITION_FEATURES.enterprise).toContain('incidents')
    expect(EDITION_FEATURES.enterprise_plus).toContain('incidents')
    expect(EDITION_FEATURES.community ?? []).not.toContain('incidents')
    expect(effectiveHasFeature(enterprise, 'incidents')).toBe(true)
    expect(effectiveHasFeature({ licensed: true, edition: 'community' }, 'incidents')).toBe(false)
  })

  it('grants SLA monitoring to both enterprise tiers and not to community', () => {
    expect(Features.SLA_MONITORING).toBe('sla_monitoring')
    expect(EDITION_FEATURES.enterprise).toContain('sla_monitoring')
    expect(EDITION_FEATURES.enterprise_plus).toContain('sla_monitoring')
    expect(EDITION_FEATURES.community ?? []).not.toContain('sla_monitoring')
    expect(effectiveHasFeature({ licensed: true, edition: 'community' }, 'sla_monitoring')).toBe(false)
    expect(effectiveHasFeature(enterprise, 'sla_monitoring')).toBe(true)
  })

  it('grants the GPU page to both enterprise tiers and not to community', () => {
    expect(Features.GPU_MANAGEMENT).toBe('gpu_management')
    expect(EDITION_FEATURES.enterprise).toContain('gpu_management')
    expect(EDITION_FEATURES.enterprise_plus).toContain('gpu_management')
    expect(effectiveHasFeature({ licensed: true, edition: 'community' }, 'gpu_management')).toBe(false)
    expect(effectiveHasFeature(enterprise, 'gpu_management')).toBe(true)
  })

  it('sells VDI as an option: in no edition, granted by its licence on an Enterprise tier only (roadmap#285)', () => {
    expect(Features.VDI).toBe('vdi')
    expect(OPTION_REGISTRY.vdi.name).toBe('ProxCenter VDI')
    for (const edition of ['enterprise', 'enterprise_plus']) {
      expect(EDITION_FEATURES[edition]).not.toContain('vdi')
      expect(effectiveHasFeature({ licensed: true, edition }, 'vdi')).toBe(false)
      expect(effectiveHasFeature({ licensed: true, edition, options: ['vdi'] }, 'vdi')).toBe(true)
      expect(effectiveHasFeature({ licensed: true, expired: true, edition, options: ['vdi'] }, 'vdi')).toBe(false)
    }
    expect(effectiveHasFeature({ licensed: true, edition: 'community', options: ['vdi'] }, 'vdi')).toBe(false)
  })
  it('grants the vDC showback to both enterprise tiers and not to community (roadmap#286)', () => {
    expect(Features.SHOWBACK).toBe('showback')
    expect(EDITION_FEATURES.enterprise).toContain('showback')
    expect(EDITION_FEATURES.enterprise_plus).toContain('showback')
    expect(effectiveHasFeature({ licensed: true, edition: 'community' }, 'showback')).toBe(false)
    expect(effectiveHasFeature(enterprise, 'showback')).toBe(true)
  })
})

describe('External KMS (roadmap#311)', () => {
  it('grants the choice of an external KMS to both enterprise tiers and not to community', () => {
    const enterprise = { licensed: true, edition: 'enterprise' }
    expect(Features.KEY_MANAGEMENT).toBe('key_management')
    expect(EDITION_FEATURES.enterprise).toContain('key_management')
    expect(EDITION_FEATURES.enterprise_plus).toContain('key_management')
    expect(effectiveHasFeature({ licensed: true, edition: 'community' }, 'key_management')).toBe(false)
    expect(effectiveHasFeature(enterprise, 'key_management')).toBe(true)
  })
})

describe('Kubernetes add-on (licensed per node)', () => {
  it('kubernetes belongs to NO edition feature list', () => {
    for (const list of Object.values(EDITION_FEATURES)) expect(list).not.toContain('kubernetes')
  })
  it('is denied on an enterprise license without the option', () => {
    expect(effectiveHasFeature(enterprise, Features.KUBERNETES)).toBe(false)
    expect(effectiveHasFeature({ ...enterprise, edition: 'enterprise_plus' }, Features.KUBERNETES)).toBe(false)
  })
  it('is granted by the kubernetes option on both enterprise tiers', () => {
    expect(effectiveHasFeature({ ...enterprise, options: ['kubernetes'] }, Features.KUBERNETES)).toBe(true)
    expect(effectiveHasFeature({ ...enterprise, edition: 'enterprise_plus', options: ['kubernetes'] }, Features.KUBERNETES)).toBe(true)
  })
  it('is never granted on community, option or not', () => {
    expect(effectiveHasFeature({ licensed: true, edition: 'community', options: ['kubernetes'] }, Features.KUBERNETES)).toBe(false)
  })
  it('is registered as the ProxCenter Kubernetes option', () => {
    expect(OPTION_REGISTRY.kubernetes?.name).toBe('ProxCenter Kubernetes')
    expect(optionDisplayName('kubernetes')).toBe('ProxCenter Kubernetes')
  })
})

describe('option quantities', () => {
  it('reads a positive integer quantity, 0 when missing or malformed', () => {
    expect(optionQuantity({ option_quantities: { kubernetes: 12 } }, 'kubernetes')).toBe(12)
    expect(optionQuantity({ optionQuantities: { kubernetes: 7 } }, 'kubernetes')).toBe(7)
    expect(optionQuantity({ option_quantities: {} }, 'kubernetes')).toBe(0)
    expect(optionQuantity({}, 'kubernetes')).toBe(0)
    expect(optionQuantity(null, 'kubernetes')).toBe(0)
    expect(optionQuantity({ option_quantities: { kubernetes: -3 } }, 'kubernetes')).toBe(0)
    expect(optionQuantity({ option_quantities: { kubernetes: 'x' as unknown as number } }, 'kubernetes')).toBe(0)
    expect(optionQuantity({ option_quantities: { kubernetes: 4.7 } }, 'kubernetes')).toBe(4)
  })
  it('the K8S node quota counts only when the option is granted (never unlimited)', () => {
    const granted = { ...enterprise, options: ['kubernetes'], option_quantities: { kubernetes: 20 } }
    expect(k8sNodeQuota(granted)).toBe(20)
    expect(k8sNodeQuota({ ...granted, options: [] })).toBe(0)
    expect(k8sNodeQuota({ ...granted, expired: true })).toBe(0)
    expect(k8sNodeQuota({ ...enterprise, options: ['kubernetes'] })).toBe(0)
  })
})
