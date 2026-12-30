'use client'

import { useState } from 'react'
import { Button } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import PullSecretDialog from './PullSecretDialog'

type Props = {
  cluster: { id: string; name: string }
  /** The namespace the explorer shows, first chosen in the dialog ('' for all). */
  namespace: string
}

/**
 * From inside a cluster: writes an image pull secret of one of the tenant's
 * registries, the cluster already chosen. The registries are read when the
 * button is pressed, never before.
 */
export default function ClusterPullSecretButton({ cluster, namespace }: Props) {
  const t = useTranslations('kubernetes.registries.pullSecret')
  const [registries, setRegistries] = useState<RegistryPublic[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [opened, setOpened] = useState(0)

  const open = async () => {
    setLoading(true)
    const res = await fetch('/api/v1/k8s/registries', { cache: 'no-store' }).catch(() => null)
    const body = res?.ok ? await res.json().catch(() => null) : null
    setLoading(false)
    setRegistries(Array.isArray(body?.registries) ? body.registries : [])
    setOpened(n => n + 1)
  }

  return (
    <>
      <Button
        size='small' variant='outlined' onClick={() => { void open() }} disabled={loading}
        startIcon={loading ? <K8sSpinner size={14} /> : <i className='ri-key-2-line' />}
      >
        {t('open')}
      </Button>
      {registries && (
        <PullSecretDialog
          key={opened} open registry={null} registries={registries} clusters={[cluster]}
          initialNamespace={namespace || undefined} onClose={() => setRegistries(null)}
        />
      )}
    </>
  )
}
