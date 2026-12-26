/** roadmap#285: a VDI refusal in the audit log, its code and its details within reach. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import VdiAuditCell, { hasVdiDetails } from './VdiAuditCell'

afterEach(cleanup)

const ROW = { action: 'vdi.desktop.prepare', error_message: 'rdp_domain_join_failed', details: { step: 'join', detail: 'domain: 0x54b', vmid: 28601 } as unknown }

describe('hasVdiDetails', () => {
  it('is for a VDI row that has details, no other', () => {
    expect(hasVdiDetails(ROW)).toBe(true)
    expect(hasVdiDetails({ ...ROW, error_message: null })).toBe(true)
    expect(hasVdiDetails({ ...ROW, details: null })).toBe(false)
    expect(hasVdiDetails({ ...ROW, action: 'login_failed' })).toBe(false)
  })
})

describe('VdiAuditCell', () => {
  const cell = () => screen.getByText(/^The desktop could not join/)

  /** jsdom does not know :focus-visible. */
  const reach = () => { const on = cell(); vi.spyOn(on, 'matches').mockReturnValue(true); act(() => on.focus()) }

  it.each([['hovers it', () => { fireEvent.mouseOver(cell()) }], ['comes to it with the keyboard', reach]])('shows the code and the details to who %s', async (_how, come) => {
    renderWithProviders(<VdiAuditCell row={ROW} tabIndex={0} />)
    expect(cell().tabIndex).toBe(0)
    come()
    const tip = (await screen.findByRole('tooltip')).textContent!
    for (const text of ['rdp_domain_join_failed', 'step: join', 'domain: 0x54b', '28601']) expect(tip).toContain(text)
    // The whole sentence too: the cell may cut it.
    expect(tip).toMatch(/The desktop could not join/)
  })

  it('takes details kept as text, and shows them as they are when they are not JSON', async () => {
    renderWithProviders(<VdiAuditCell row={{ ...ROW, details: '{"steps":[{"step":"create","ok":false}],"leftover":"PXC-TEST-1"}' }} tabIndex={-1} />)
    fireEvent.mouseOver(cell())
    expect((await screen.findByRole('tooltip')).textContent).toContain('steps: [{"step":"create","ok":false}]\nleftover: PXC-TEST-1')
    cleanup()
    renderWithProviders(<VdiAuditCell row={{ ...ROW, details: 'cut {' }} tabIndex={-1} />)
    fireEvent.mouseOver(cell())
    expect((await screen.findByRole('tooltip')).textContent).toContain('cut {')
  })

  it('shows what a row without an error holds, not that it is an object', async () => {
    renderWithProviders(<VdiAuditCell row={{ action: 'vdi.domain.update', error_message: null, details: { changes: { name: 'Corp 2', tenantIds: ['t1'] }, ports: 2 } }} tabIndex={0} />)
    const on = screen.getByText('changes.name: Corp 2, changes.tenantIds: ["t1"], ports: 2')
    fireEvent.mouseOver(on)
    expect((await screen.findByRole('tooltip')).textContent).toBe('changes.name: Corp 2\nchanges.tenantIds: ["t1"]\nports: 2')
  })

  it('does not say that an account was removed, only that it is not let in any more', () => {
    renderWithProviders(<VdiAuditCell row={{ action: 'vdi.desktop.account', error_message: null, details: { vmid: 28601, replacedAccountSid: 'S-1-5-21-9' } }} tabIndex={0} />)
    expect(screen.getByText('vmid: 28601, Account no longer let in: S-1-5-21-9')).toBeTruthy()
  })

  it('scrolls long details with the keyboard, and leaves the keys to the grid when there is nothing to scroll', async () => {
    const grid = vi.fn()
    renderWithProviders(<div onKeyDown={grid}><VdiAuditCell row={ROW} tabIndex={0} /></div>)
    const on = cell()
    reach()
    const box = (await screen.findByRole('tooltip')).querySelector<HTMLElement>('[data-scroll]')!
    // jsdom has no layout, nor a position to scroll to.
    Object.defineProperty(box, 'scrollTop', { value: 0, writable: true })
    const size = (height: number, all: number) => { Object.defineProperty(box, 'clientHeight', { configurable: true, value: height }); Object.defineProperty(box, 'scrollHeight', { configurable: true, value: all }) }
    size(300, 300)
    fireEvent.keyDown(on, { key: 'PageDown' })
    expect(grid).toHaveBeenCalledTimes(1)
    size(300, 900)
    fireEvent.keyDown(on, { key: 'PageDown' })
    expect(box.scrollTop).toBeGreaterThan(200)
    fireEvent.keyDown(on, { key: 'PageUp' })
    expect(box.scrollTop).toBe(0)
    expect(grid).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(on, { key: 'ArrowDown' })
    expect(grid).toHaveBeenCalledTimes(2)
  })
})
