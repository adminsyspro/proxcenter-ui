import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { DnsServersField } from './DnsServersField'

afterEach(cleanup)

// The wizard keeps the servers as a list: the harness shows the list it holds.
function Harness({ initial = [] as string[], error }: Readonly<{ initial?: string[]; error?: string }>) {
  const [dns, setDns] = useState<string[]>(initial)
  return (
    <>
      <DnsServersField label="DNS servers" help="Type an address, then press Enter" error={error} value={dns} onChange={setDns} />
      <output data-testid="dns">{JSON.stringify(dns)}</output>
    </>
  )
}

const input = () => screen.getByLabelText('DNS servers') as HTMLInputElement
const held = () => JSON.parse(screen.getByTestId('dns').textContent ?? '[]')
const badges = () => [...document.querySelectorAll('.MuiChip-root')].map(c => c.textContent)

describe('DnsServersField (ui#1618)', () => {
  it('turns each address into a badge when Enter is pressed', async () => {
    renderWithProviders(<Harness />)
    await userEvent.type(input(), '1.1.1.1{Enter}8.8.8.8{Enter}')
    expect(badges()).toEqual(['1.1.1.1', '8.8.8.8'])
    expect(held()).toEqual(['1.1.1.1', '8.8.8.8'])
    expect(input().value).toBe('')
  })

  it('also takes a comma or a space after an address', async () => {
    renderWithProviders(<Harness />)
    await userEvent.type(input(), '1.1.1.1,8.8.8.8 9.9.9.9{Enter}')
    expect(held()).toEqual(['1.1.1.1', '8.8.8.8', '9.9.9.9'])
  })

  it('splits a pasted list into badges', async () => {
    renderWithProviders(<Harness />)
    await userEvent.click(input())
    await userEvent.paste('1.1.1.1, 8.8.8.8')
    await userEvent.keyboard('{Enter}')
    expect(held()).toEqual(['1.1.1.1', '8.8.8.8'])
  })

  it('keeps an address typed without Enter when the field is left', async () => {
    renderWithProviders(<Harness />)
    await userEvent.type(input(), '1.1.1.1')
    fireEvent.blur(input())
    expect(held()).toEqual(['1.1.1.1'])
  })

  it('takes an address once', async () => {
    renderWithProviders(<Harness initial={['1.1.1.1']} />)
    await userEvent.type(input(), '1.1.1.1{Enter}')
    expect(held()).toEqual(['1.1.1.1'])
  })

  it('removes a badge with its cross, and the last one with Backspace', async () => {
    renderWithProviders(<Harness initial={['1.1.1.1', '8.8.8.8', '9.9.9.9']} />)
    await userEvent.click(document.querySelectorAll('.MuiChip-deleteIcon')[0])
    expect(held()).toEqual(['8.8.8.8', '9.9.9.9'])
    await userEvent.type(input(), '{Backspace}')
    expect(held()).toEqual(['8.8.8.8'])
  })

  it('marks a badge that is not an IPv4 address', async () => {
    renderWithProviders(<Harness />)
    await userEvent.type(input(), '1.1.1.1{Enter}8.8.8{Enter}')
    const chips = [...document.querySelectorAll('.MuiChip-root')]
    expect(chips.map(c => c.classList.contains('MuiChip-colorError'))).toEqual([false, true])
  })

  it('shows the help, or the error in its place', () => {
    const { rerender } = renderWithProviders(<Harness />)
    expect(screen.getByText('Type an address, then press Enter')).toBeTruthy()
    rerender(<Harness error="DNS servers must be IPv4 addresses: x" />)
    expect(screen.getByText('DNS servers must be IPv4 addresses: x')).toBeTruthy()
    expect(screen.queryByText('Type an address, then press Enter')).toBeNull()
    expect(input().getAttribute('aria-invalid')).toBe('true')
  })
})
