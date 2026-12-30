import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, cleanup, waitFor } from '@testing-library/react'

import { SettingsContext } from '@core/contexts/settingsContext'

import { TagColorProvider, useTagColors } from './TagColorContext'

const CONN = 'conn-1'

// Whatever the datacenter is currently answering for its tag-style property.
let datacenterTagStyle = 'color-map=prod:FF0000,shape=dense,ordering=config'

const Probe = () => {
  const { getShape } = useTagColors(CONN)

  return <output data-testid='shape'>{getShape(CONN)}</output>
}

const renderWithSetting = (inventoryTagStyle?: unknown) => {
  const tree = (
    <TagColorProvider>
      <Probe />
    </TagColorProvider>
  )

  return render(
    inventoryTagStyle === undefined ? (
      tree
    ) : (
      <SettingsContext.Provider value={{ settings: { inventoryTagStyle } } as any}>{tree}</SettingsContext.Provider>
    )
  )
}

beforeEach(() => {
  datacenterTagStyle = 'color-map=prod:FF0000,shape=dense,ordering=config'
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { 'tag-style': datacenterTagStyle } }),
    }) as unknown as Response)
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('TagColorProvider tag shape', () => {
  it('follows the datacenter tag-style when the account is left on auto', async () => {
    const { getByTestId } = renderWithSetting('auto')

    await waitFor(() => expect(getByTestId('shape').textContent).toBe('dense'))
  })

  it('lets the account override the datacenter shape', async () => {
    const { getByTestId } = renderWithSetting('circle')

    expect(getByTestId('shape').textContent).toBe('circle')
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(getByTestId('shape').textContent).toBe('circle')
  })

  it('hides the tags when the account picks none', () => {
    const { getByTestId } = renderWithSetting('none')

    expect(getByTestId('shape').textContent).toBe('none')
  })

  it('falls back to the datacenter shape for a value this build does not know', async () => {
    const { getByTestId } = renderWithSetting('pill')

    await waitFor(() => expect(getByTestId('shape').textContent).toBe('dense'))
  })

  it('renders outside a SettingsProvider, on the shipped default shape', async () => {
    datacenterTagStyle = ''

    const { getByTestId } = renderWithSetting()

    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(getByTestId('shape').textContent).toBe('full')
  })
})

// The datacenter colours can change in Proxmox, or in our own datacenter
// options, while the page stays open (#1630).
describe('TagColorProvider refresh', () => {
  const ColorProbe = () => {
    const { getColor, refreshConnection } = useTagColors(CONN)

    return (
      <button type='button' data-testid='color' onClick={() => refreshConnection(CONN)}>{getColor('prod').bg}</button>
    )
  }

  const renderColor = () => render(<TagColorProvider><ColorProbe /></TagColorProvider>)
  const now = vi.spyOn(Date, 'now')
  let clock = 0

  beforeEach(() => {
    clock = 1_000_000
    now.mockImplementation(() => clock)
  })
  afterEach(() => now.mockReset())

  const backToThePage = async (elapsedMs: number) => {
    clock += elapsedMs
    await act(async () => { window.dispatchEvent(new Event('focus')) })
  }

  it('reads the colours again when the user comes back to the page', async () => {
    const { getByTestId } = renderColor()
    await waitFor(() => expect(getByTestId('color').textContent).toBe('#FF0000'))

    datacenterTagStyle = 'color-map=prod:0000FF'
    await backToThePage(6_000)

    await waitFor(() => expect(getByTestId('color').textContent).toBe('#0000FF'))
  })

  it('falls back to the palette once Proxmox has no colour left for the tag', async () => {
    const { getByTestId } = renderColor()
    await waitFor(() => expect(getByTestId('color').textContent).toBe('#FF0000'))

    datacenterTagStyle = ''
    await backToThePage(6_000)

    await waitFor(() => expect(getByTestId('color').textContent).not.toBe('#FF0000'))
  })

  it('asks Proxmox once when focus and visibility events follow each other', async () => {
    const { getByTestId } = renderColor()
    await waitFor(() => expect(getByTestId('color').textContent).toBe('#FF0000'))

    await backToThePage(6_000)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await backToThePage(1_000)

    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the known colours when the refresh fails', async () => {
    const { getByTestId } = renderColor()
    await waitFor(() => expect(getByTestId('color').textContent).toBe('#FF0000'))

    vi.mocked(fetch).mockResolvedValue({ ok: false, status: 502 } as Response)
    await backToThePage(6_000)

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(getByTestId('color').textContent).toBe('#FF0000')
  })

  it('reads the colours at once when our own datacenter options were saved', async () => {
    const { getByTestId } = renderColor()
    await waitFor(() => expect(getByTestId('color').textContent).toBe('#FF0000'))

    datacenterTagStyle = 'color-map=prod:00FF00'
    await act(async () => { getByTestId('color').click() })

    await waitFor(() => expect(getByTestId('color').textContent).toBe('#00FF00'))
  })
})
