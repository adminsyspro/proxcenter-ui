import { ListItemIcon, ListItemText, MenuItem, MenuList, ThemeProvider, Typography, createTheme } from '@mui/material'
import { expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import menu from './menu'

// The theme keeps a disabled entry at full opacity and tells it apart by colour:
// what it contains must take that colour, or the entry looks like it can be used.
it('greys the text and the icon of a disabled entry', () => {
  render(
    <ThemeProvider theme={createTheme({ components: menu('default') as any })}>
      <MenuList>
        <MenuItem disabled>
          <ListItemIcon sx={{ color: 'rgb(0, 255, 0)' }}><Typography component="i" data-testid="icon" sx={{ color: 'rgb(255, 0, 0)' }} /></ListItemIcon>
          <i data-testid="inline" style={{ color: 'rgb(255, 0, 0)' }} />
          <ListItemText primary="Start" secondary="now" slotProps={{ primary: { sx: { color: 'rgb(0, 0, 255)' } } }} />
        </MenuItem>
        <MenuItem><Typography component="i" data-testid="usable" sx={{ color: 'rgb(255, 0, 0)' }} /></MenuItem>
      </MenuList>
    </ThemeProvider>,
  )
  const color = (el: Element) => getComputedStyle(el).color
  const grey = color(screen.getAllByRole('menuitem')[0])

  const parts = [screen.getByTestId('icon'), screen.getByTestId('inline'), screen.getByText('Start'), screen.getByText('now')]

  expect(parts.map(color)).toEqual(parts.map(() => grey))
  expect(color(screen.getByTestId('usable'))).toBe('rgb(255, 0, 0)')
})
