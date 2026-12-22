'use client'

import { Box, Typography } from '@mui/material'
import K8sSpinner from './K8sSpinner'

/**
 * The loading state of a Kubernetes view, panel or dialog: the turning logo in
 * the middle of the room it has (both ways), with an optional line under it.
 * Inline spinners (a button, a row, an action running with its text) stay
 * K8sSpinner.
 */
export default function K8sLoading({ label, size = 28, minHeight = 160 }: Readonly<{ label?: string; size?: number; minHeight?: number }>) {
  return (
    <Box
      role="status"
      data-testid="k8s-loading"
      sx={{ flex: 1, width: '100%', minHeight, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1, py: 2 }}
    >
      <K8sSpinner size={size} label={label} />
      {label && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{label}</Typography>}
    </Box>
  )
}
