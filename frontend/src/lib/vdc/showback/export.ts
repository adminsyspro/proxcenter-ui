// Exports of the vDC showback (roadmap#286).
//
// FOCUS 1.4 (FinOps Open Cost and Usage Specification, Cost and Usage
// dataset): every Mandatory column, and the Conditional ones a usage-priced
// private cloud has (accounts, resources, SKUs, unit prices, quantities). It
// is read as is by FinOps tools (Finout, Cloudability, Power BI FinOps...).
// The tenant is the billing account, the vDC both the sub account and the
// resource. The grid's price is the list price, a vDC's own price the
// contracted one; nothing is discounted further, so the billed, effective and
// contracted costs are equal.
//
// The simple CSV is the same lines with readable headers, for a spreadsheet.
import { SKU_UNIT, type ShowbackCharge, type ShowbackSku } from './valuation'

export const FOCUS_VERSION = '1.4'

export const FOCUS_COLUMNS = [
  'BilledCost', 'BillingAccountId', 'BillingAccountName', 'BillingAccountType', 'BillingCurrency',
  'BillingPeriodEnd', 'BillingPeriodStart', 'ChargeCategory', 'ChargeClass', 'ChargeDescription',
  'ChargeFrequency', 'ChargePeriodEnd', 'ChargePeriodStart', 'ConsumedQuantity', 'ConsumedUnit',
  'ContractedCost', 'ContractedUnitPrice', 'EffectiveCost', 'HostProviderName', 'InvoiceIssuerName',
  'ListCost', 'ListUnitPrice', 'PricingCategory', 'PricingQuantity', 'PricingUnit',
  'ResourceId', 'ResourceName', 'ResourceType', 'ServiceCategory', 'ServiceName',
  'ServiceProviderName', 'SkuId', 'SkuPriceId', 'SubAccountId', 'SubAccountName', 'SubAccountType',
  'x_ConnectionId', 'x_ProxmoxPool', 'x_StorageId',
] as const

type FocusColumn = (typeof FOCUS_COLUMNS)[number]
type Cell = string | number | null

const SKU_SERVICE: Record<ShowbackSku, { category: 'Compute' | 'Storage'; name: string; description: string }> = {
  vcpu: { category: 'Compute', name: 'Virtual Datacenter Compute', description: 'vCPU allocated to the guests of the vDC' },
  ram: { category: 'Compute', name: 'Virtual Datacenter Compute', description: 'RAM allocated to the guests of the vDC' },
  vm: { category: 'Compute', name: 'Virtual Datacenter Compute', description: 'Guests of the vDC' },
  storage: { category: 'Storage', name: 'Virtual Datacenter Storage', description: 'Disk allocated to the guests of the vDC' },
}

/** FOCUS DateTimeFormat: `YYYY-MM-DDTHH:mm:ssZ`, UTC, no fraction. */
export function focusDate(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** FOCUS NumericFormat: plain decimal, no exponent, no thousands separator. */
export function focusNumber(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0'
  return n.toFixed(6).replace(/\.?0+$/, '')
}

/** The calendar month (UTC) holding a charge: the FOCUS billing period. */
function billingPeriod(d: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)),
    end: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)),
  }
}

function csvCell(value: Cell): string {
  if (value === null) return ''
  if (typeof value === 'number') return focusNumber(value)
  // Leading = + - @ would be read as a formula by a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\n\r;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

const skuId = (c: ShowbackCharge) => (c.storageId === null ? `vdc-${c.sku}` : `vdc-storage:${c.storageId}`)

function focusRow(c: ShowbackCharge, meta: { currency: string; providerName: string }): Record<FocusColumn, Cell> {
  const service = SKU_SERVICE[c.sku]
  const period = billingPeriod(c.periodStart)
  const unit = SKU_UNIT[c.sku]
  const sku = skuId(c)
  return {
    BilledCost: c.cost,
    BillingAccountId: `tenant/${c.tenantId}`,
    BillingAccountName: c.tenantName,
    BillingAccountType: 'Tenant',
    BillingCurrency: meta.currency,
    BillingPeriodEnd: focusDate(period.end),
    BillingPeriodStart: focusDate(period.start),
    ChargeCategory: 'Usage',
    ChargeClass: null,
    ChargeDescription: c.storageId === null ? service.description : `${service.description} on storage ${c.storageId}`,
    ChargeFrequency: 'Usage-Based',
    ChargePeriodEnd: focusDate(c.periodEnd),
    ChargePeriodStart: focusDate(c.periodStart),
    ConsumedQuantity: c.quantity,
    ConsumedUnit: unit,
    ContractedCost: c.cost,
    ContractedUnitPrice: c.contractedUnitPrice,
    EffectiveCost: c.cost,
    HostProviderName: meta.providerName,
    InvoiceIssuerName: meta.providerName,
    ListCost: c.listCost,
    ListUnitPrice: c.listUnitPrice,
    PricingCategory: 'Standard',
    PricingQuantity: c.quantity,
    PricingUnit: unit,
    ResourceId: `vdc/${c.vdcId}`,
    ResourceName: c.vdcName,
    ResourceType: 'Virtual Datacenter',
    ServiceCategory: service.category,
    ServiceName: service.name,
    ServiceProviderName: meta.providerName,
    SkuId: sku,
    // A vDC with its own price has its own price id under the same SKU.
    SkuPriceId: c.contractedUnitPrice === c.listUnitPrice ? `${sku}:list` : `${sku}:vdc/${c.vdcId}`,
    SubAccountId: `vdc/${c.vdcId}`,
    SubAccountName: c.vdcName,
    SubAccountType: 'vDC',
    x_ConnectionId: c.connectionId,
    x_ProxmoxPool: c.pvePoolName,
    x_StorageId: c.storageId,
  }
}

export function focusCsv(charges: ShowbackCharge[], meta: { currency: string; providerName: string }): string {
  const lines = [FOCUS_COLUMNS.join(',')]
  for (const c of charges) {
    const row = focusRow(c, meta)
    lines.push(FOCUS_COLUMNS.map(col => csvCell(row[col])).join(','))
  }
  return lines.join('\n') + '\n'
}

export function simpleCsv(charges: ShowbackCharge[], currency: string): string {
  const head = ['period_start', 'period_end', 'tenant', 'vdc', 'resource', 'storage', 'quantity', 'unit', 'unit_price', `cost_${currency}`]
  const lines = [head.join(',')]
  for (const c of charges) {
    lines.push([
      focusDate(c.periodStart), focusDate(c.periodEnd), c.tenantName, c.vdcName, c.sku, c.storageId,
      c.quantity, SKU_UNIT[c.sku], c.contractedUnitPrice, c.cost,
    ].map(csvCell).join(','))
  }
  return lines.join('\n') + '\n'
}
