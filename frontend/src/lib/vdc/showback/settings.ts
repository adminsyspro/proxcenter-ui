// Price grid of the vDC showback (roadmap#286), one key of the settings table
// (tenant `default`, like the other provider settings). The valuation reads it
// on every report, so a price change applies to the next report at once.
//
// A null rate means "not priced": its quantities are left out of the report
// and the export, and the report lists them. A rate of 0 is priced, for free.
import { z } from 'zod'

import { CURRENCY_CODES } from '@/lib/currencies'
import { getSetting, setSetting } from '@/lib/db/settings'

export const SHOWBACK_SETTING_KEY = 'vdc.showback'

const PROVIDER_TENANT = 'default'

const rate = z.number().min(0).max(1_000_000).nullable()

/** The resources a vDC is charged for, from what its usage samples measure. */
export const SHOWBACK_RATE_KEYS = ['vcpuHour', 'ramGibHour', 'storageGibMonth', 'vmHour'] as const

export type ShowbackRateKey = (typeof SHOWBACK_RATE_KEYS)[number]

const rates = z.object({
  /** Per vCPU allocated to the guests of the vDC, per hour. */
  vcpuHour: rate.default(null),
  /** Per GiB of RAM allocated, per hour. */
  ramGibHour: rate.default(null),
  /** Per GiB of disk allocated, per month (730 hours). */
  storageGibMonth: rate.default(null),
  /** Per guest of the vDC, per hour, whatever its size. */
  vmHour: rate.default(null),
})

const vdcRates = z.object({
  vdcId: z.string().min(1).max(64),
  /** A null rate keeps the grid's. */
  vcpuHour: rate.default(null),
  ramGibHour: rate.default(null),
  storageGibMonth: rate.default(null),
  vmHour: rate.default(null),
})

export const showbackSettingsSchema = z.object({
  /** ISO 4217 code from the offered list, the BillingCurrency of the FOCUS export. */
  currency: z.enum(CURRENCY_CODES).default('EUR'),
  /**
   * Who issues the costs: the provider, or the IT department showing them
   * back. InvoiceIssuerName, ServiceProviderName and HostProviderName of the
   * FOCUS export.
   */
  providerName: z.string().trim().min(1).max(120).default('ProxCenter'),
  rates: rates.default({ vcpuHour: null, ramGibHour: null, storageGibMonth: null, vmHour: null }),
  /** A disk price per storage (a faster tier costs more), per GiB-month. */
  storageRates: z.array(z.object({ storageId: z.string().min(1).max(100), gibMonth: z.number().min(0).max(1_000_000) })).max(200).default([]),
  /** A negotiated price per vDC: the ContractedUnitPrice of the export. */
  vdcRates: z.array(vdcRates).max(2000).default([]),
})

export type ShowbackSettings = z.infer<typeof showbackSettingsSchema>
export type ShowbackRates = z.infer<typeof rates>
export type ShowbackVdcRates = z.infer<typeof vdcRates>

export const DEFAULT_SHOWBACK_SETTINGS: ShowbackSettings = showbackSettingsSchema.parse({})

/** Parse whatever the settings row holds; a corrupt row yields the defaults, never a throw. */
export function parseShowbackSettings(raw: unknown): ShowbackSettings {
  const parsed = showbackSettingsSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : structuredClone(DEFAULT_SHOWBACK_SETTINGS)
}

export async function loadShowbackSettings(): Promise<ShowbackSettings> {
  return parseShowbackSettings(await getSetting(SHOWBACK_SETTING_KEY, PROVIDER_TENANT))
}

export async function saveShowbackSettings(settings: ShowbackSettings): Promise<ShowbackSettings> {
  const value = showbackSettingsSchema.parse(settings)
  // One price per storage and per vDC: the last one sent wins.
  value.storageRates = [...new Map(value.storageRates.map(r => [r.storageId, r])).values()]
  value.vdcRates = [...new Map(value.vdcRates.map(r => [r.vdcId, r])).values()]
  await setSetting(SHOWBACK_SETTING_KEY, PROVIDER_TENANT, value)
  return value
}
