import { getSetting, setSetting } from '@/lib/db/settings'

// Terminal and files of the pods, one switch for the whole platform: kept on
// the provider tenant and read there whatever the caller's tenant, so a
// tenant cannot turn back on what the provider turned off.

export const POD_ACCESS_KEY = 'k8s.podAccess'
const PLATFORM_TENANT = 'default'

export async function isPodAccessEnabled(): Promise<boolean> {
  const value = await getSetting<{ enabled?: unknown }>(POD_ACCESS_KEY, PLATFORM_TENANT)
  return value?.enabled !== false
}

export async function setPodAccessEnabled(enabled: boolean): Promise<void> {
  await setSetting(POD_ACCESS_KEY, PLATFORM_TENANT, { enabled })
}
