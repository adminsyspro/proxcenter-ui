'use client'
import { useEffect, useState } from 'react'
import { Box, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ReleaseProxmox } from '@/lib/k8s/helm/releaseProxmox'
import { releasePath } from './helmUi'

/**
 * What a release holds on Proxmox: its disks and its LoadBalancer addresses.
 * Read once when the drawer opens on the release (it lists cluster objects):
 * no polling, and nothing is shown when there is nothing or the read fails.
 */
export function ReleaseProxmoxBlock({ clusterId, namespace, release, refreshKey = 0 }: { clusterId: string; namespace: string; release: string; refreshKey?: number }) {
  const t = useTranslations('kubernetes.helm.proxmox')
  const [found, setFound] = useState<Pick<ReleaseProxmox, 'volumes' | 'addresses'> | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    fetch(`${releasePath(clusterId, { namespace, name: release })}/proxmox`, { signal: ac.signal })
      .then(async res => (res.ok ? res.json().catch(() => null) : null))
      .then(body => {
        if (ac.signal.aborted || !body) return
        setFound({
          volumes: Array.isArray(body.volumes) ? body.volumes : [],
          addresses: Array.isArray(body.addresses) ? body.addresses : [],
        })
      })
      .catch(() => { /* the block stays hidden */ })
    return () => ac.abort()
  }, [clusterId, namespace, release, refreshKey])

  if (!found || (found.volumes.length === 0 && found.addresses.length === 0)) return null

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, py: 1 }}>
      <Typography variant="subtitle2" sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <i className="ri-server-line" style={{ fontSize: 16 }} aria-hidden />
        {t('title')}
      </Typography>
      {found.volumes.length > 0 && (
        <>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('volumes')}</Typography>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('claim')}</TableCell>
                <TableCell>{t('size')}</TableCell>
                <TableCell>{t('storage')}</TableCell>
                <TableCell>{t('disk')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {found.volumes.map(v => (
                <TableRow key={`${v.claim}/${v.volume}`}>
                  <TableCell>{v.claim}</TableCell>
                  <TableCell>{v.size}</TableCell>
                  <TableCell>{v.storage}</TableCell>
                  <TableCell>{v.volume}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
      {found.addresses.length > 0 && (
        <>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('addresses')}</Typography>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('service')}</TableCell>
                <TableCell>{t('address')}</TableCell>
                <TableCell>{t('ports')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {found.addresses.map(a => (
                <TableRow key={a.service}>
                  <TableCell>{a.service}</TableCell>
                  <TableCell>{a.ip ?? <Typography variant="body2" sx={{ color: 'text.secondary' }} component="span">{t('pending')}</Typography>}</TableCell>
                  <TableCell>{a.ports}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </Box>
  )
}
