'use client'

import { Box } from '@mui/material'

import { flowSide, flowSideLabel } from '@/lib/microseg/flowSide'
import type { MicrosegFlow, MicrosegZone } from '@/lib/microseg/types'

import { useSelectionsById } from './selectionsContext'
import TruncatedText from './TruncatedText'

/** The glyph of a group: the focus icon of the groups list, then its colour dot. */
export function GroupGlyph({ color }: { color?: string }) {
  return (
    <>
      <Box component='i' className='ri-focus-3-line' aria-hidden sx={{ fontSize: 16, flexShrink: 0, color: 'text.secondary' }} />
      <Box component='span' data-testid='group-dot' sx={{ width: 10, height: 10, borderRadius: '50%', flexShrink: 0, bgcolor: color || 'divider' }} />
    </>
  )
}

type Props = {
  flow: Pick<MicrosegFlow, 'src_zone_id' | 'src_cidr' | 'dst_zone_id' | 'dst_cidr' | 'src_selection_id' | 'dst_selection_id'>
  end: 'src' | 'dst'
  zonesById: ReadonlyMap<string, MicrosegZone>
  minWidth?: number
  variant?: 'body1' | 'body2'
}

/** One end of a flow in a row: a zone (colour dot, name), a group (focus icon, colour dot, label) or a CIDR. */
export default function FlowEnd({ flow, end, zonesById, minWidth = 0, variant }: Props) {
  const selections = useSelectionsById()
  const side = flowSide(flow, end)
  const zone = side.kind === 'zone' && side.id ? zonesById.get(side.id) : undefined
  const selection = side.kind === 'group' ? selections.get(side.id) : undefined
  const text = flowSideLabel(side, zonesById, selections)
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth, flex: '0 1 auto' }}>
      {side.kind === 'group' && <GroupGlyph color={selection?.color} />}
      {zone && <Box component='span' sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: zone.color || 'text.disabled', flexShrink: 0 }} />}
      <TruncatedText text={text} variant={variant} fontWeight={side.kind === 'cidr' ? 400 : 600} />
    </Box>
  )
}
