'use client'

import { useTranslations } from 'next-intl'
import { Alert, Typography } from '@mui/material'

export type LowSpaceVm = { vm: string; drive: string; freeMb: number; neededMb: number }

/** An offline batch: the VMs the conversion would refuse, then those nothing is known about. */
export function GuestSpaceBatchAlert({ vms, unknown }: Readonly<{ vms: LowSpaceVm[]; unknown: string[] }>) {
  const t = useTranslations()
  const names = vms.map(v => t('inventoryPage.esxiMigration.guestSpaceBatchVm', { vm: v.vm, drive: v.drive, free: Math.floor(v.freeMb) })).join(', ')

  return (
    <>
      {vms.length > 0 && <Alert severity="error" data-testid="bulk-guest-space"><Typography variant="body2">{t('inventoryPage.esxiMigration.guestSpaceBatchBlocked', { vms: names })}</Typography></Alert>}
      {unknown.length > 0 && <Alert severity="warning" data-testid="bulk-guest-space-unknown"><Typography variant="body2">{t('inventoryPage.esxiMigration.guestSpaceBatchUnknown', { vms: unknown.join(', ') })}</Typography></Alert>}
    </>
  )
}
