// src/lib/vdc/tenantStorageLabel.ts
// What a vDC tenant reads for a storage: the name of its storage policy, or a
// neutral name for the vDC's primary storage, never the provider's storage
// id (it stays the value sent with a creation). Pure: shared by the dialogs.

type Translate = (key: string) => string

export function tenantStorageLabel(
  s: { storage?: string; policy?: { name?: string | null } | null },
  t: Translate,
  tierName?: string | null,
): string {
  const name = tierName || s.policy?.name

  return name ? name : t('vdc.standardStorage')
}
