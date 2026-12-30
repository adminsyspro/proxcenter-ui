import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { ExplorerNav, NAV_COLLAPSED_KEY, type NavEntry } from './ExplorerNav'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const icon = (c: string) => <i className={c} />
const top: NavEntry[] = [
  { id: 'overview', label: 'Overview', icon: icon('ri-dashboard-line') },
  { id: 'audit', label: 'Audit', icon: icon('ri-shield-check-line'), href: '/security/compliance?cluster=c1' },
]
const groups = [{ id: 'workloads', title: 'Workloads', entries: [{ id: 'pod', label: 'Pods', icon: icon('ri-box-3-line') }] }]

function render(onPick = vi.fn(), view = 'overview') {
  renderWithProviders(<ExplorerNav top={top} groups={groups} view={view} onPick={onPick} />)
  return onPick
}

describe('ExplorerNav', () => {
  it('lists every entry with its label and group title, and opens the one picked', () => {
    const onPick = render()
    expect(screen.getByText('Overview')).toBeTruthy()
    expect(screen.getByText('Workloads')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Pods' }))
    expect(onPick).toHaveBeenCalledWith('pod')
    expect(screen.getByRole('link', { name: 'Audit' }).getAttribute('href')).toBe('/security/compliance?cluster=c1')
  })

  it('folds to its icons, each still named and still opening its view', async () => {
    const onPick = render()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse menu' }))
    expect(screen.queryByText('Overview')).toBeNull()
    expect(screen.queryByText('Workloads')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pods' }))
    expect(onPick).toHaveBeenCalledWith('pod')
    fireEvent.mouseOver(screen.getByRole('button', { name: 'Pods' }))
    expect(await screen.findByRole('tooltip')).toBeTruthy()
    expect(screen.getByRole('navigation').getAttribute('data-collapsed')).toBe('true')
  })

  it('remembers the folded menu for the next cluster opened, and unfolds', () => {
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse menu' }))
    expect(localStorage.getItem(NAV_COLLAPSED_KEY)).toBe('1')
    cleanup()
    render()
    expect(screen.queryByText('Overview')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand menu' }))
    expect(screen.getByText('Overview')).toBeTruthy()
    expect(localStorage.getItem(NAV_COLLAPSED_KEY)).toBe('0')
  })

  it('keeps the folded icons centred, whatever room the scrollbar takes', () => {
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse menu' }))
    const nav = screen.getByRole('navigation')
    expect(nav.style.getPropertyValue('scrollbar-gutter')).toBe('stable both-edges')
    for (const icon of nav.querySelectorAll<HTMLElement>('.MuiListItemIcon-root')) {
      expect(getComputedStyle(icon).justifyContent).toBe('center')
    }
  })

  it('marks the open view', () => {
    render(vi.fn(), 'pod')
    expect(screen.getByRole('button', { name: 'Pods' }).className).toContain('Mui-selected')
  })
})
