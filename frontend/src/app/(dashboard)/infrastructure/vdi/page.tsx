'use client'

import { useTranslations } from 'next-intl'

import EnterpriseGuard from '@/components/guards/EnterpriseGuard'
import VdiAdmin from '@/components/vdi/VdiAdmin'
import { Features } from '@/contexts/LicenseContext'

/** VDI pools (roadmap#285), Enterprise. The routes refuse anything outside the caller's tenant. */
export default function VdiPage() {
  const t = useTranslations('vdi')
  return (
    <EnterpriseGuard requiredFeature={Features.VDI} featureName={t('page.title')}>
      <VdiAdmin />
    </EnterpriseGuard>
  )
}
