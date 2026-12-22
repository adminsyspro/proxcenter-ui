'use client'

import { Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import ClusterChip from './ClusterChip'
import { OneLine } from './dialogParts'
import type { GroupGuestLine } from './selectionModel'
import TruncatedText from './TruncatedText'

/** The lines of one preview list shown at most. */
const SHOWN_LINES = 100

/** A guest of a preview list, with a short note after it ("from db") when there is something to say. */
export type PreviewGuestLine = GroupGuestLine & { note?: string }

type Props = {
  title: string
  lines: PreviewGuestLine[]
  /** Said in place of the list when it is empty. */
  empty: string
  testId: string
  /** On a shared policy: the name of a line's cluster, shown as a chip (a node name alone does not say which cluster). */
  clusterName?: (id: string) => string
}

/**
 * A list of guests in the preview of a group or of an assignment rule: its title, then one line per guest (its cluster
 * on a shared policy, name, VMID and node, and its note), scrolling past five lines, at most 100.
 */
export default function GuestPreviewLines({ title, lines, empty, testId, clusterName }: Readonly<Props>) {
  const t = useTranslations('microsegPilot.groups.preview')
  return (
    <Box data-testid={testId} sx={{ minWidth: 0 }}>
      <Typography variant='body2' sx={{ fontWeight: 600 }} noWrap>{title}</Typography>
      {lines.length === 0 ? <OneLine text={empty} /> : (
        <Box role='list' aria-label={title} sx={{ maxHeight: 132, overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper' }}>
          {lines.slice(0, SHOWN_LINES).map(l => (
            <Box key={l.key} role='listitem' aria-label={l.name || String(l.vmid)} sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, minHeight: 28, minWidth: 0 }}>
              <Box component='i' className='ri-computer-line' aria-hidden sx={{ fontSize: 14, color: 'text.secondary', flexShrink: 0 }} />
              {clusterName && <ClusterChip connectionId={l.cluster} name={clusterName(l.cluster)} compact />}
              <TruncatedText text={l.name || String(l.vmid)} variant='body2' sx={{ flex: '0 1 auto' }} />
              <Typography noWrap variant='body2' sx={{ color: 'text.secondary', flex: '1 1 0', minWidth: 0 }}>{`${l.vmid}${l.node ? ` · ${l.node}` : ''}`}</Typography>
              {l.note && <Typography noWrap variant='body2' sx={{ color: 'warning.main', flexShrink: 0 }}>{l.note}</Typography>}
            </Box>
          ))}
          {lines.length > SHOWN_LINES && <Typography variant='body2' sx={{ color: 'text.secondary', px: 1 }}>{t('more', { count: lines.length - SHOWN_LINES })}</Typography>}
        </Box>
      )}
    </Box>
  )
}
