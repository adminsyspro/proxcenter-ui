import { useMemo, useState } from 'react'
import { Box, Button, Collapse, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { diffLines } from '@/lib/k8s/yamlDiff'
import { DiffGrid } from '../DiffGrid'
import { yamlProblem, type YamlProblem } from './chartUi'

const EDITOR_ROWS = 22

/**
 * A chart's values as YAML text, checked as typed, with a reset and the
 * differences with `defaults`: the chart's values.yaml on an install, the
 * release's values carried onto the chosen version on an upgrade (`base`).
 */
export function ValuesEditor({ value, defaults, onChange, disabled = false, readOnly = false, problem: given, base = 'chart' }: {
  value: string
  defaults: string
  onChange: (v: string) => void
  disabled?: boolean
  /** Shown to read, never changed (a reader without the manage right): no reset. */
  readOnly?: boolean
  /** The check of `value` when the host already made it; left out, the editor checks the text itself. */
  problem?: YamlProblem | null
  base?: 'chart' | 'release'
}) {
  const t = useTranslations('kubernetes.helm')
  const [showDiff, setShowDiff] = useState(false)
  const own = useMemo(() => (given === undefined ? yamlProblem(value) : null), [given, value])
  const problem = given === undefined ? own : given
  const diff = useMemo(() => (showDiff ? diffLines(defaults, value) : null), [showDiff, defaults, value])
  const label = t('chart.values.title')

  let helper: string | null = null
  if (problem) {
    helper = problem.reason === null
      ? t('chart.values.notMapping')
      : t('chart.values.invalid', { line: problem.line, reason: problem.reason })
  } else if (!defaults.trim()) {
    helper = t('chart.values.noDefaults')
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography variant="body2" sx={{ fontWeight: 600, flex: 1 }}>{label}</Typography>
        {!readOnly && (
          <Button size="small" disabled={disabled} startIcon={<i className="ri-arrow-go-back-line" />} onClick={() => onChange(defaults)}>
            {t('chart.values.reset')}
          </Button>
        )}
        <Button
          size="small"
          aria-expanded={showDiff}
          startIcon={<i className={showDiff ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />}
          onClick={() => setShowDiff(s => !s)}
        >
          {t('chart.values.diff')}
        </Button>
      </Box>
      <Collapse in={showDiff} unmountOnExit>
        {diff && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mb: 1 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {diff.changes === 0 ? t('compare.identical') : t('compare.changes', { count: diff.changes })}
              {diff.truncated ? ` ${t('compare.truncated')}` : ''}
            </Typography>
            <DiffGrid rows={diff.rows} leftLabel={t(base === 'release' ? 'chart.values.releaseValues' : 'chart.values.defaults')} rightLabel={t('chart.values.yours')} maxHeight={320} />
          </Box>
        )}
      </Collapse>
      <TextField
        multiline
        rows={EDITOR_ROWS}
        value={value}
        disabled={disabled}
        onChange={e => onChange(e.target.value)}
        error={!!problem}
        helperText={helper}
        slotProps={{
          htmlInput: {
            'aria-label': label,
            readOnly,
            spellCheck: false,
            autoCapitalize: 'off',
            autoCorrect: 'off',
            style: { fontFamily: 'monospace', fontSize: '0.8rem', lineHeight: 1.45, whiteSpace: 'pre', overflowX: 'auto' },
          },
        }}
      />
    </Box>
  )
}
