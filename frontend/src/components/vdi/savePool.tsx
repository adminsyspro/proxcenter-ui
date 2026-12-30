'use client'

import { useTranslations } from 'next-intl'
import { Alert } from '@mui/material'

import { vdiSend } from './api'
import type { PoolBody } from './PoolDialog'
import type { VdiPoolRow } from './types'

/** Creates a pool, or changes `pool`. `warnings`: what else the server says of the one it saved, as the keys of their texts. */
export async function sendPool(pool: VdiPoolRow | null, body: PoolBody): Promise<{ ok: true; warnings: string[] } | { ok: false; code: string }> {
  const r = pool ? await vdiSend(`/api/v1/vdi/pools/${pool.id}`, 'PATCH', body) : await vdiSend('/api/v1/vdi/pools', 'POST', body)
  if (r.ok === false) return r
  const texts = (pool ?? body).type === 'apps' ? 'servers.warnings' : 'pools'

  return { ok: true, warnings: (r.data?.warnings ?? []).map((w: string) => `${texts}.${w}`) }
}

export default function PoolWarnings({ warnings, onChange }: { warnings: string[]; onChange: (left: string[]) => void }) {
  const t = useTranslations('vdi')

  return warnings.map(w => <Alert key={w} severity='warning' onClose={() => onChange(warnings.filter(x => x !== w))}>{t(w as any)}</Alert>)
}
