/** roadmap#285: a VDI refusal in the audit log, its code and its details within reach. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import VdiAuditCell, { hasVdiDetails } from './VdiAuditCell'

afterEach(cleanup)

const ROW = { action: 'vdi.desktop.prepare', error_message: 'rdp_domain_join_failed', details: { step: 'join', detail: 'domain: 0x54b', vmid: 28601 } as unknown }

describe('hasVdiDetails', () => {
  it('is for a VDI row with an error and its details, no other', () => {
    expect(hasVdiDetails(ROW)).toBe(true)
    expect(hasVdiDetails({ ...ROW, error_message: null })).toBe(false)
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
})
