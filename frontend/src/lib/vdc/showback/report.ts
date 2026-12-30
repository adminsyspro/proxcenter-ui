// The showback report of a period (roadmap#286): what each vDC costs, grouped
// by tenant, per resource. Pure, built from the same charges as the exports,
// so the totals on screen are the sums of the exported lines.
import type { ShowbackCharge, ShowbackSku } from './valuation'

export type ShowbackLine = { sku: ShowbackSku; storageId: string | null; quantity: number; cost: number }

export type ShowbackVdc = { vdcId: string; vdcName: string; lines: ShowbackLine[]; cost: number }

export type ShowbackTenant = { tenantId: string; tenantName: string; vdcs: ShowbackVdc[]; cost: number }

export type ShowbackReport = {
  from: string
  to: string
  currency: string
  tenants: ShowbackTenant[]
  unpriced: ShowbackSku[]
  total: number
}

const round2 = (n: number) => Math.round(n * 100) / 100
const round6 = (n: number) => Math.round(n * 1e6) / 1e6

export function buildShowbackReport(
  charges: ShowbackCharge[],
  opts: { from: Date; to: Date; currency: string; unpriced: ShowbackSku[] },
): ShowbackReport {
  const tenants = new Map<string, ShowbackTenant & { vdcMap: Map<string, ShowbackVdc & { lineMap: Map<string, ShowbackLine> }> }>()

  for (const c of charges) {
    let tenant = tenants.get(c.tenantId)
    if (!tenant) {
      tenant = { tenantId: c.tenantId, tenantName: c.tenantName, vdcs: [], cost: 0, vdcMap: new Map() }
      tenants.set(c.tenantId, tenant)
    }
    let vdc = tenant.vdcMap.get(c.vdcId)
    if (!vdc) {
      vdc = { vdcId: c.vdcId, vdcName: c.vdcName, lines: [], cost: 0, lineMap: new Map() }
      tenant.vdcMap.set(c.vdcId, vdc)
    }
    const key = `${c.sku}|${c.storageId ?? ''}`
    const line = vdc.lineMap.get(key) ?? { sku: c.sku, storageId: c.storageId, quantity: 0, cost: 0 }
    line.quantity += c.quantity
    line.cost += c.cost
    vdc.lineMap.set(key, line)
  }

  // Summed at full precision and rounded for display only: a total is the
  // rounded sum of the exported lines, not the sum of rounded lines.
  let total = 0
  const out: ShowbackTenant[] = []
  for (const { vdcMap, ...tenant } of tenants.values()) {
    let tenantCost = 0
    tenant.vdcs = [...vdcMap.values()].map(({ lineMap, ...vdc }) => {
      const raw = [...lineMap.values()]
      const cost = raw.reduce((s, l) => s + l.cost, 0)
      tenantCost += cost
      const lines = raw
        .map(l => ({ ...l, quantity: round6(l.quantity), cost: round2(l.cost) }))
        .sort((a, b) => a.sku.localeCompare(b.sku) || (a.storageId ?? '').localeCompare(b.storageId ?? ''))
      return { ...vdc, lines, cost: round2(cost) }
    }).sort((a, b) => b.cost - a.cost || a.vdcName.localeCompare(b.vdcName))
    tenant.cost = round2(tenantCost)
    total += tenantCost
    out.push(tenant)
  }
  out.sort((a, b) => b.cost - a.cost || a.tenantName.localeCompare(b.tenantName))

  return {
    from: opts.from.toISOString(),
    to: opts.to.toISOString(),
    currency: opts.currency,
    tenants: out,
    unpriced: opts.unpriced,
    total: round2(total),
  }
}
