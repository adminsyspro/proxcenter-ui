/** What the catalogues of the templates share: the view, the list with its sheet, the panel, the buttons of a tab. */
import { useState } from 'react'

import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

import Catalogue from './Catalogue'
import { Facts, SheetHead } from './Sheet'
import TabActions, { TabActionsSlot } from './TabActions'
import { useSpecs } from './useSpecs'
import { useCatalogueView, viewStorageKey } from './useCatalogueView'
import ViewSwitch from './ViewSwitch'

interface Item { id: string; name: string }
const A = { id: 'a', name: 'Alpha' }, B = { id: 'b', name: 'Beta' }

const screenIs = (width: number) => vi.stubGlobal('matchMedia', (query: string) => ({
  matches: width <= Number(/max-width:\s*([\d.]+)px/.exec(query)?.[1]), media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
}))

function Page({ items }: { items: Item[] }) {
  const { view } = useCatalogueView('vdi')

  return (
    <>
      <ViewSwitch catalogue='vdi' />
      <Catalogue
        view={view === 'table' ? 'table' : 'list'}
        label='Things' items={items} keyOf={i => i.id}
        entryOf={i => ({ logo: null, title: i.name, subtitle: `about ${i.name}` })}
        sheet={i => <SheetHead logo={null} title={i.name} subtitle='sheet' />}
        table={open => <table><tbody>{items.map(i => <tr key={i.id}><td><button onClick={() => open(i)}>{`row ${i.name}`}</button></td></tr>)}</tbody></table>}
      />
    </>
  )
}
const heading = () => screen.getByRole('heading', { level: 2 }).textContent
const entry = (name: string) => within(screen.getByRole('list', { name: 'Things' })).getByRole('button', { name: new RegExp(name) })
const table = () => fireEvent.click(screen.getByRole('button', { name: 'Table' }))

beforeEach(() => { screenIs(1500); window.localStorage.clear() })
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('the view', () => {
  it('is the list at first, then the last choice of this browser', () => {
    const { unmount } = renderWithProviders(<Page items={[A, B]} />)
    expect(screen.getByRole('list', { name: 'Things' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'List and details' }).getAttribute('aria-pressed')).toBe('true')
    table()
    expect(screen.queryByRole('list', { name: 'Things' })).toBeNull()
    expect(window.localStorage.getItem(viewStorageKey('vdi'))).toBe('table')
    unmount()
    renderWithProviders(<Page items={[A, B]} />)
    expect(screen.getByRole('table')).toBeTruthy()
  })

  it('stays as it is when its button is pressed again, and starts with the list for a word it does not know', () => {
    window.localStorage.setItem(viewStorageKey('vdi'), 'cards')
    renderWithProviders(<Page items={[A]} />)
    fireEvent.click(screen.getByRole('button', { name: 'List and details' }))
    expect(screen.getByRole('list', { name: 'Things' })).toBeTruthy()
  })

  it('is of each catalogue apart, and only the images have cards, which come first', () => {
    const pressed = () => screen.getAllByRole('button').map(b => [b.getAttribute('aria-label'), b.getAttribute('aria-pressed')])
    renderWithProviders(<><ViewSwitch catalogue='images' /><ViewSwitch catalogue='vdi' /></>)
    expect(pressed()).toEqual([['Cards', 'true'], ['List and details', 'false'], ['Table', 'false'], ['List and details', 'true'], ['Table', 'false']])
    fireEvent.click(screen.getAllByRole('button', { name: 'Table' })[0])
    expect(pressed()).toEqual([['Cards', 'false'], ['List and details', 'false'], ['Table', 'true'], ['List and details', 'true'], ['Table', 'false']])
  })

  it('changes, from one tab to the next too, where the browser keeps nothing', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    const { unmount } = renderWithProviders(<Page items={[A]} />)
    table()
    unmount()
    renderWithProviders(<Page items={[A]} />)
    expect(screen.getByRole('table')).toBeTruthy()
    get.mockRestore()
    set.mockRestore()
    fireEvent.click(screen.getByRole('button', { name: 'List and details' }))
  })
})

describe('the list with its sheet', () => {
  it('shows the first entry, then the chosen one, and says which it is', () => {
    renderWithProviders(<Page items={[A, B]} />)
    expect(heading()).toBe('Alpha')
    fireEvent.click(entry('Beta'))
    expect(heading()).toBe('Beta')
    expect([entry('Alpha'), entry('Beta')].map(b => b.getAttribute('aria-current'))).toEqual([null, 'true'])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('goes back to the first when the chosen one is gone, and has nothing to show without any', () => {
    const { rerender } = renderWithProviders(<Page items={[A, B]} />)
    fireEvent.click(entry('Beta'))
    rerender(<Page items={[A]} />)
    expect(heading()).toBe('Alpha')
    rerender(<Page items={[]} />)
    expect(screen.queryByRole('heading')).toBeNull()
  })

  it('stays on the one it shows when another comes first', () => {
    const { rerender } = renderWithProviders(<Page items={[A]} />)
    rerender(<Page items={[B, A]} />)
    expect(heading()).toBe('Alpha')
    expect(entry('Alpha').getAttribute('aria-current')).toBe('true')
  })

  it('comes back to the chosen one once a search shows it again', () => {
    const { rerender } = renderWithProviders(<Page items={[A, B]} />)
    fireEvent.click(entry('Beta'))
    rerender(<Page items={[A]} />)
    expect(heading()).toBe('Alpha')
    rerender(<Page items={[A, B]} />)
    expect(heading()).toBe('Beta')
  })

  it('opens the sheet over the list on a narrow screen', async () => {
    screenIs(700)
    renderWithProviders(<Page items={[A, B]} />)
    expect(screen.queryByRole('heading')).toBeNull()
    fireEvent.click(entry('Beta'))
    expect(await screen.findByRole('dialog', { name: 'Beta' })).toBeTruthy()
    // In the middle of the page, never a panel on its side.
    expect([!!document.querySelector('.MuiDialog-root'), !!document.querySelector('.MuiDrawer-root')]).toEqual([true, false])
  })
})

describe('the sheet over the page', () => {
  const open = async (items: Item[]) => {
    window.localStorage.setItem(viewStorageKey('vdi'), 'table')
    const page = renderWithProviders(<Page items={items} />)
    fireEvent.click(screen.getByRole('button', { name: 'row Beta' }))
    expect(await screen.findByRole('dialog', { name: 'Beta' })).toBeTruthy()
    return page
  }
  const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  it('closes with its button, and with Escape', async () => {
    await open([A, B])
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await closed()
    fireEvent.click(screen.getByRole('button', { name: 'row Beta' }))
    fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Beta' }), { key: 'Escape' })
    await closed()
  })

  it('leaves with its entry, and does not open again by itself when that one comes back', async () => {
    const { rerender } = await open([A, B])
    rerender(<Page items={[A]} />)
    await closed()
    rerender(<Page items={[A, B]} />)
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('the buttons of a tab', () => {
  function Tabs() {
    const [slot, setSlot] = useState<HTMLElement | null>(null)
    const [tab, setTab] = useState(true)
    return (
      <TabActionsSlot.Provider value={slot}>
        <div data-testid='slot' ref={setSlot} />
        <div data-testid='tab'>{tab && <TabActions><button onClick={() => setTab(false)}>act</button></TabActions>}</div>
      </TabActionsSlot.Provider>
    )
  }

  it('are where the page wants them, and leave with their tab', () => {
    renderWithProviders(<Tabs />)
    expect(within(screen.getByTestId('tab')).queryByRole('button')).toBeNull()
    fireEvent.click(within(screen.getByTestId('slot')).getByRole('button', { name: 'act' }))
    expect(screen.queryByRole('button', { name: 'act' })).toBeNull()
  })

  it('are in the tab itself without a page', () => {
    renderWithProviders(<TabActions><button>act</button></TabActions>)
    expect(screen.getByRole('button', { name: 'act' })).toBeTruthy()
  })
})

describe('the facts', () => {
  function Sizes() {
    const specs = useSpecs()
    return <Facts facts={[
      { label: specs.label, icon: 'ri-x', value: specs.of(2, 1536) }, { label: 'small', icon: 'ri-x', value: specs.of(1, 512) }, { label: 'one', icon: 'ri-x', value: specs.of(null, 8192) }, { label: 'none', icon: 'ri-x', value: String(specs.of(null, null)) },
      false, { label: 'disk', icon: 'ri-x', value: specs.disk('20G') }, { label: 'odd', icon: 'ri-x', value: specs.disk('auto') },
    ]} />
  }

  it('say sizes in the words of the reader', () => {
    renderWithProviders(<Sizes />)
    expect(screen.getAllByRole('definition').map(d => d.textContent)).toEqual(['2 vCPU, 1.5 GB', '1 vCPU, 512 MB', '8 GB', 'null', '20 GB', 'auto'])
  })
})
