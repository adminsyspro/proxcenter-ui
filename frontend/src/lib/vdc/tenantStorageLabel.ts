// src/lib/vdc/tenantStorageLabel.ts
// What a vDC tenant reads for a storage: the name of its storage policy, or a
// neutral name for the vDC's primary storage, never the provider's storage
// id (it stays the value sent with a creation). Pure: shared by the dialogs.

type Translate = (key: string) => string
type LabelledStorage = { storage?: string; policy?: { name?: string | null } | null }

/**
 * The ids, sorted, of the listed storages that have no policy name. Passed
 * to tenantStorageLabel so that two of them do not read the same.
 */
export function unnamedStorageIds<S extends LabelledStorage>(
  list: readonly S[],
  hasName: (s: S) => boolean = s => !!s.policy?.name,
): string[] {
  return list
    .filter(s => !hasName(s))
    .map(s => String(s.storage ?? ''))
    .sort((a, b) => a.localeCompare(b))
}

export function tenantStorageLabel(
  s: LabelledStorage,
  t: Translate,
  tierName?: string | null,
  unnamed?: readonly string[],
): string {
  const named = tierName || s.policy?.name
  if (named) return named

  // Several storages without a policy: a number, in a stable order, tells
  // them apart. The first keeps the bare name.
  const rank = unnamed ? unnamed.indexOf(String(s.storage ?? '')) : -1

  return rank > 0 ? `${t('vdc.standardStorage')} ${rank + 1}` : t('vdc.standardStorage')
}
