'use client'

import type { HTMLAttributes, Ref } from 'react'
import { Box, styled, type SxProps, type Theme } from '@mui/material'

const TurningLogo = styled('img')({
  display: 'block',
  '@keyframes k8sSpinnerTurn': { to: { transform: 'rotate(360deg)' } },
  animation: 'k8sSpinnerTurn 1.6s linear infinite',
  // Slower for people who asked for less motion, still visibly busy.
  '@media (prefers-reduced-motion: reduce)': { animationDuration: '6s' },
})

type K8sSpinnerProps = Omit<HTMLAttributes<HTMLSpanElement>, 'children'> & {
  size?: number
  label?: string
  sx?: SxProps<Theme>
  ref?: Ref<HTMLSpanElement>
}

/**
 * The busy indicator of the Kubernetes pages: the Kubernetes logo, turning.
 * Stands in for MUI's CircularProgress wherever something loads or runs. Takes
 * a ref and the DOM handlers, so it can sit inside a Tooltip.
 */
export default function K8sSpinner({ size = 24, label, sx, ref, ...rest }: K8sSpinnerProps) {
  return (
    <Box
      {...rest}
      ref={ref}
      component="span"
      role="progressbar"
      aria-busy="true"
      aria-label={label}
      sx={[
        { display: 'inline-flex', flexShrink: 0, width: size, height: size, verticalAlign: 'middle' },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <TurningLogo src="/images/kubernetes-logo.svg" alt="" width={size} height={size} />
    </Box>
  )
}
