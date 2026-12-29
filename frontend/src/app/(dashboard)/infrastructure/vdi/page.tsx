'use client'

import { useTranslations } from 'next-intl'

import FeatureGuard from '@/components/guards/FeatureGuard'
import PermissionGuard from '@/components/guards/PermissionGuard'
import VdiAdmin from '@/components/vdi/VdiAdmin'
import { Features } from '@/contexts/LicenseContext'

/** VDI pools (roadmap#285), an option of the licence. The routes refuse anything outside the caller's tenant, and a right on a part of it. */
export default function VdiPage() {
  const t = useTranslations('vdi')
  return (
    <FeatureGuard feature={Features.VDI}>
      <PermissionGuard permission='vdi.manage' wholeTenant description={t('errors.whole_tenant_required')}>
        <VdiAdmin />
      </PermissionGuard>
    </FeatureGuard>
  )
}
