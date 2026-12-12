'use client'
import { Box, Typography } from '@mui/material'
import type { DiffRow } from '@/lib/k8s/yamlDiff'

/** Two equal columns whatever the length of their lines: a long line is cut by its ellipsis, never widens its side. */
const COLUMNS = 'minmax(0, 1fr) minmax(0, 1fr)'

const ROW_BG: Record<DiffRow['type'], { left?: string; right?: string }> = {
  same: {},
  changed: { left: 'rgba(33, 150, 243, 0.14)', right: 'rgba(33, 150, 243, 0.14)' },
  removed: { left: 'rgba(244, 67, 54, 0.14)' },
  added: { right: 'rgba(76, 175, 80, 0.16)' },
}

function Cell({ text, bg }: { text: string | undefined; bg: string | undefined }) {
  return (
    <Box sx={{ px: 1, bgcolor: bg, whiteSpace: 'pre', minHeight: '1.4em', overflow: 'hidden', textOverflow: 'ellipsis' }} title={text}>
      {text ?? ''}
    </Box>
  )
}

/** Two YAML texts side by side, line against line, changes tinted. */
export function DiffGrid({ rows, leftLabel, rightLabel, maxHeight = '60vh' }: { rows: DiffRow[]; leftLabel: string; rightLabel: string; maxHeight?: string | number }) {
  return (
    <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, maxHeight, overflow: 'auto' }}>
      <Box sx={{ display: 'grid', gridTemplateColumns: COLUMNS, position: 'sticky', top: 0, bgcolor: 'background.paper', borderBottom: '1px solid', borderColor: 'divider', zIndex: 1 }}>
        <Typography variant="caption" sx={{ px: 1, py: 0.5, fontWeight: 600 }} noWrap>{leftLabel}</Typography>
        <Typography variant="caption" sx={{ px: 1, py: 0.5, fontWeight: 600, borderLeft: '1px solid', borderColor: 'divider' }} noWrap>
          {rightLabel}
        </Typography>
      </Box>
      <Box sx={{ display: 'grid', gridTemplateColumns: COLUMNS, fontFamily: 'monospace', fontSize: '0.78rem', lineHeight: 1.4 }}>
        {rows.map((r, idx) => (
          <Box key={idx} sx={{ display: 'contents' }}>
            <Cell text={r.left} bg={ROW_BG[r.type].left} />
            <Box sx={{ borderLeft: '1px solid', borderColor: 'divider' }}><Cell text={r.right} bg={ROW_BG[r.type].right} /></Box>
          </Box>
        ))}
      </Box>
    </Box>
  )
}
