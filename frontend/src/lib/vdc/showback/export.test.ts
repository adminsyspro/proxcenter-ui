/**
 * Showback exports (roadmap#286): FOCUS 1.4 rules on the columns, the values
 * and their formats, and the simple CSV.
 */
import { describe, expect, it } from 'vitest'

import { FOCUS_COLUMNS, focusCsv, focusDate, focusNumber, simpleCsv } from './export'
import { buildShowbackReport } from './report'
import type { ShowbackCharge } from './valuation'

function charge(over: Partial<ShowbackCharge> = {}): ShowbackCharge {
  return {
    periodStart: new Date('2026-11-30T00:00:00Z'), periodEnd: new Date('2026-12-01T00:00:00Z'),
    tenantId: 't-uni', tenantName: 'University', vdcId: 'vdc-a', vdcName: 'Physics', connectionId: 'conn-1', pvePoolName: 'vdc-physics',
    sku: 'vcpu', storageId: null, quantity: 96, listUnitPrice: 0.01, contractedUnitPrice: 0.01, listCost: 0.96, cost: 0.96,
    ...over,
  }
}

const META = { currency: 'CAD', providerName: 'STI' }

function parse(csv: string): Array<Record<string, string>> {
  const [head, ...rows] = csv.trim().split('\n')
  const cols = head.split(',')
  return rows.map(r => Object.fromEntries(r.split(',').map((v, i) => [cols[i], v])))
}

describe('focusCsv', () => {
  it('has every Mandatory column of the FOCUS 1.4 Cost and Usage dataset, custom ones prefixed x_', () => {
    const mandatory = [
      'BilledCost', 'BillingAccountId', 'BillingAccountName', 'BillingCurrency', 'BillingPeriodEnd', 'BillingPeriodStart',
      'ChargeCategory', 'ChargeClass', 'ChargeDescription', 'ChargePeriodEnd', 'ChargePeriodStart', 'ContractedCost',
      'EffectiveCost', 'HostProviderName', 'InvoiceIssuerName', 'ListCost', 'PricingQuantity', 'PricingUnit',
      'ServiceCategory', 'ServiceName', 'ServiceProviderName',
    ]
    const head = focusCsv([], META).trim().split(',')

    for (const col of mandatory) expect(head).toContain(col)
    expect(head.filter(c => !/^[A-Z]/.test(c)).every(c => c.startsWith('x_'))).toBe(true)
    expect(head).toEqual([...FOCUS_COLUMNS])
  })

  it('writes a usage charge with the FOCUS values and their rules', () => {
    const [row] = parse(focusCsv([charge()], META))

    expect(row).toMatchObject({
      ChargeCategory: 'Usage', ChargeClass: '', ChargeFrequency: 'Usage-Based', PricingCategory: 'Standard',
      BillingCurrency: 'CAD', InvoiceIssuerName: 'STI', ServiceProviderName: 'STI', HostProviderName: 'STI',
      BillingAccountId: 'tenant/t-uni', BillingAccountName: 'University', BillingAccountType: 'Tenant',
      SubAccountId: 'vdc/vdc-a', SubAccountName: 'Physics', SubAccountType: 'vDC',
      ResourceId: 'vdc/vdc-a', ResourceType: 'Virtual Datacenter', ServiceCategory: 'Compute',
      ChargePeriodStart: '2026-11-30T00:00:00Z', ChargePeriodEnd: '2026-12-01T00:00:00Z',
      BillingPeriodStart: '2026-11-01T00:00:00Z', BillingPeriodEnd: '2026-12-01T00:00:00Z',
      PricingQuantity: '96', PricingUnit: 'Core-Hours', ConsumedQuantity: '96', ConsumedUnit: 'Core-Hours',
      ListUnitPrice: '0.01', ContractedUnitPrice: '0.01', SkuId: 'vdc-vcpu', SkuPriceId: 'vdc-vcpu:list',
      x_ConnectionId: 'conn-1', x_ProxmoxPool: 'vdc-physics', x_StorageId: '',
    })
    // No commitment: billed, effective, contracted and list cost are one amount.
    expect([row.BilledCost, row.EffectiveCost, row.ContractedCost, row.ListCost]).toEqual(['0.96', '0.96', '0.96', '0.96'])
  })

  it('gives a vDC price its own price id and keeps the grid price as list cost', () => {
    const [row] = parse(focusCsv([charge({ contractedUnitPrice: 0.02, cost: 1.92 })], META))

    expect(row).toMatchObject({ ListUnitPrice: '0.01', ListCost: '0.96', ContractedUnitPrice: '0.02', ContractedCost: '1.92', BilledCost: '1.92', SkuPriceId: 'vdc-vcpu:vdc/vdc-a' })
  })

  it('names a disk priced per storage after its storage', () => {
    const [row] = parse(focusCsv([charge({ sku: 'storage', storageId: 'ceph-ssd', quantity: 3.287671 })], META))

    expect(row).toMatchObject({ ServiceCategory: 'Storage', SkuId: 'vdc-storage:ceph-ssd', PricingUnit: 'GiB-Months', x_StorageId: 'ceph-ssd', PricingQuantity: '3.287671' })
  })

  it('keeps a name that a spreadsheet would run as a formula inert', () => {
    const csv = focusCsv([charge({ tenantName: '=HYPERLINK("x")', vdcName: 'R&D, lab' })], META)

    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    expect(csv).toContain('"R&D, lab"')
  })
})

describe('FOCUS formats', () => {
  it('writes dates in UTC without fraction and numbers without exponent', () => {
    expect(focusDate(new Date('2026-11-02T10:00:00.000Z'))).toBe('2026-11-02T10:00:00Z')
    expect(focusNumber(0)).toBe('0')
    expect(focusNumber(100)).toBe('100')
    expect(focusNumber(0.0000006)).toBe('0.000001')
    expect(focusNumber(1e-7)).toBe('0')
    expect(focusNumber(1234567.891)).toBe('1234567.891')
  })
})

describe('simpleCsv', () => {
  it('lists the same lines with readable headers and the currency in the cost column', () => {
    const csv = simpleCsv([charge()], 'CAD')

    expect(csv).toBe(
      'period_start,period_end,tenant,vdc,resource,storage,quantity,unit,unit_price,cost_CAD\n'
      + '2026-11-30T00:00:00Z,2026-12-01T00:00:00Z,University,Physics,vcpu,,96,Core-Hours,0.01,0.96\n',
    )
  })
})

describe('buildShowbackReport', () => {
  it('totals each vDC and tenant from the exported lines, most expensive first', () => {
    const charges = [
      charge(),
      charge({ periodStart: new Date('2026-11-29T00:00:00Z'), quantity: 48, cost: 0.48 }),
      charge({ sku: 'ram', quantity: 192, cost: 0.96 }),
      charge({ vdcId: 'vdc-b', vdcName: 'Chemistry', cost: 5 }),
      charge({ tenantId: 't-other', tenantName: 'Other', vdcId: 'vdc-c', vdcName: 'Ops', cost: 0.1 }),
    ]
    const report = buildShowbackReport(charges, { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z'), currency: 'CAD', unpriced: ['vm'] })

    expect(report.total).toBe(7.5)
    expect(report.tenants.map(t => [t.tenantName, t.cost])).toEqual([['University', 7.4], ['Other', 0.1]])
    const uni = report.tenants[0]
    expect(uni.vdcs.map(v => [v.vdcName, v.cost])).toEqual([['Chemistry', 5], ['Physics', 2.4]])
    expect(uni.vdcs[1].lines).toEqual([
      { sku: 'ram', storageId: null, quantity: 192, cost: 0.96 },
      { sku: 'vcpu', storageId: null, quantity: 144, cost: 1.44 },
    ])
    expect(report).toMatchObject({ currency: 'CAD', unpriced: ['vm'], from: '2026-11-01T00:00:00.000Z' })
  })

  it('rounds a total from the exact lines, not from rounded ones', () => {
    const cheap = (sku: ShowbackCharge['sku']) => charge({ sku, cost: 0.004 })
    const report = buildShowbackReport([cheap('vcpu'), cheap('ram'), cheap('storage'), cheap('vm')], { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z'), currency: 'CAD', unpriced: [] })

    // Four lines of 0.004 show 0.00 each, and total 0.02.
    expect(report.tenants[0].vdcs[0].lines.map(l => l.cost)).toEqual([0, 0, 0, 0])
    expect([report.tenants[0].vdcs[0].cost, report.tenants[0].cost, report.total]).toEqual([0.02, 0.02, 0.02])
  })
})
