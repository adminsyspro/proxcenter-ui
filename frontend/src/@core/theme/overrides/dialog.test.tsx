import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { Dialog, DialogContent, DialogTitle, ThemeProvider, createTheme } from '@mui/material'
import dialog from './dialog'

describe('dialog overrides', () => {
  it('keeps the space between the title bar and the first field', () => {
    const theme = createTheme({ components: dialog('default') as any })
    render(
      <ThemeProvider theme={theme}>
        <Dialog open><DialogTitle>Title</DialogTitle><DialogContent data-testid="content">Field</DialogContent></Dialog>
      </ThemeProvider>,
    )
    const content = document.querySelector('[data-testid=content]') as HTMLElement
    expect(getComputedStyle(content).paddingTop).toBe(theme.spacing(5))
  })
})
