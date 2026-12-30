'use client'
import { Box } from '@mui/material'
import { TOOL_LOGO, type GitOpsTool } from './gitopsUi'

/** The Argo or Flux logo, at the start of a row or a title. */
export function ToolLogo({ tool, size = 16 }: { tool: GitOpsTool; size?: number }) {
  return <Box component="img" src={TOOL_LOGO[tool]} alt="" sx={{ width: size, height: size, flexShrink: 0, objectFit: 'contain' }} />
}
