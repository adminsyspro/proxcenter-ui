/**
 * roadmap#285: the applications of a pool, as an administrator publishes them and
 * says who may open them. The lists are really read again here: only the routes are
 * made up, and they take the bodies the real ones take.
 */
import { act, cleanup } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { appPatchSchema, appsCreateSchema } from '@/lib/vdi/api'
import { APPS_LIMITS } from '@/lib/vdi/appsPool'

import AppsTab from './AppsTab'
import SessionDialog from './SessionDialog'
import SessionsTable from './SessionsTable'
import type { VdiAppRow, VdiEntitlementRow, VdiOptions, VdiProgram, VdiSessionRow } from './types'

const PNG = 'data:image/png;base64,iVBORw0KGgo='
const URL_OF = '/api/v1/vdi/pools/pa/apps'
const WORD: VdiAppRow = {
  id: 'word', name: 'Word', path: 'C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE', args: '/q', enabled: true, icon: PNG, entitlements: 3,
  servers: { ready: 2, holding: 2, missing: 0 },
}
const NOTEPAD: VdiAppRow = { id: 'notepad', name: 'Notepad', path: 'C:\\Windows\\notepad.exe', args: null, enabled: true, icon: null, entitlements: 0, servers: { ready: 2, holding: 2, missing: 0 } }
const program = (name: string, over: Partial<VdiProgram> = {}): VdiProgram => ({ name, path: `C:\\Apps\\${name}.exe`, args: null, identity: null, icon: PNG, known: false, ...over })
const EXCEL = program('Excel', { args: '/e', identity: 'Office.Excel' })
const PAINT = program('Paint', { icon: null })
const OPTIONS: Pick<VdiOptions, 'vdiUsers' | 'realms' | 'groupsByRealm'> = {
  vdiUsers: [{ id: 'alice', email: 'alice@x.test', displayName: 'Alice', realmName: 'corp', realmKind: 'ldap' }, { id: 'bob', email: 'bob@x.test', displayName: 'Bob', realmName: 'corp', realmKind: 'ldap' }],
  realms: [{ id: 'r1', name: 'corp', kind: 'ldap' }],
  groupsByRealm: { r1: ['CN=Sales'] },
}

type Answer = { status?: number; body: unknown }
let apps: VdiAppRow[]
let rights: Record<string, VdiEntitlementRow[]>
let menu: VdiProgram[]
/** The next answer to `METHOD url`, once, in the place of the usual one. */
let next: Record<string, Answer | Promise<Answer>>
let calls: Array<{ method: string; url: string; body: any }>

const refuse = (what: string, code: string, status = 409) => { next[what] = { status, body: { error: code } } }
/** Holds the next answer to `what` back until it is let go. */
function hold(what: string) {
  let release = (_answer: Answer) => {}
  next[what] = new Promise<Answer>(resolve => { release = resolve })
  return (answer: Answer) => act(async () => { release(answer); await Promise.resolve() })
}

/** The routes of the applications, as short as they can be. */
function usual(method: string, url: string, body: any): Answer {
  const [path, query] = url.split('?')
  const [, id, sub] = path.slice(URL_OF.length).split('/')
  const gone = { status: 404, body: { error: 'not_found' } }
  if (id === 'read') return { body: { data: menu } }
  if (!id && method === 'GET') return { body: { data: apps } }
  if (!id) {
    const parsed = appsCreateSchema.safeParse(body)
    if (!parsed.success) return { status: 400, body: { error: 'invalid_input' } }
    const added = parsed.data.apps.map(a => ({ id: a.name.toLowerCase(), name: a.name, path: a.path, args: a.args, icon: a.icon, enabled: true, entitlements: 0, servers: { ready: 2, holding: 0, missing: 0 } }))
    apps = [...apps, ...added]
    return { status: 201, body: { data: added } }
  }
  const app = apps.find(a => a.id === id)
  if (!app) return gone
  if (sub === 'entitlements') {
    const own = rights[id] ?? []
    if (method === 'GET') return { body: { data: own } }
    if (method === 'DELETE') {
      rights[id] = own.filter(e => e.id !== new URLSearchParams(query).get('id'))
      return { body: { data: {} } }
    }
    if (own.some(e => e.vdiUserId === (body.vdiUserId ?? null) && e.groupRef === (body.groupRef ?? null))) return { status: 409, body: { error: 'already_entitled' } }
    const user = OPTIONS.vdiUsers.find(u => u.id === body.vdiUserId)
    rights[id] = [...own, right(`${id}-${body.vdiUserId ?? body.groupRef}`, { vdiUserId: user?.id ?? null, vdiUserEmail: user?.email ?? null, realmId: body.realmId ?? null, groupRef: body.groupRef ?? null })]
    apps = apps.map(a => (a.id === id ? { ...a, entitlements: rights[id].length } : a))
    // The bare row: no name in it.
    const { id: rightId, vdiUserId, realmId, groupRef } = rights[id].at(-1)!
    return { status: 201, body: { data: { id: rightId, vdiUserId, realmId, groupRef, createdAt: '' } } }
  }
  if (method === 'DELETE') {
    apps = apps.filter(a => a.id !== id)
    return { body: { data: { id } } }
  }
  const parsed = appPatchSchema.safeParse(body)
  if (!parsed.success) return { status: 400, body: { error: 'invalid_input' } }
  apps = apps.map(a => (a.id === id ? { ...a, ...parsed.data } : a))
  return { body: { data: apps.find(a => a.id === id) } }
}
const right = (id: string, over: Partial<VdiEntitlementRow>): VdiEntitlementRow =>
  ({ id, vdiUserId: null, vdiUserEmail: null, vdiUserName: null, realmId: null, realmName: 'corp', realmKind: 'ldap', groupRef: null, createdAt: '', ...over })

const sent = (method: string, url = URL_OF) => calls.filter(c => c.method === method && c.url.split('?')[0] === url)
const changes = () => calls.filter(c => c.method !== 'GET' && !c.url.endsWith('/read')).map(c => [c.method, c.url, c.body])

beforeEach(() => {
  apps = [NOTEPAD, WORD]
  rights = {}
  menu = [EXCEL, program('Word', { path: WORD.path, args: WORD.args, known: true }), PAINT]
  next = {}
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body === undefined ? undefined : JSON.parse(init.body as string)
    calls.push({ method, url, body })
    const once = next[`${method} ${url}`]
    delete next[`${method} ${url}`]
    const { status = 200, body: said } = (await once) ?? usual(method, url, body)
    return new Response(JSON.stringify(said), { status })
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const dialog = async (name?: string | RegExp) => within(await screen.findByRole('dialog', { name }))
const noDialog = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
const row = (id: string) => within(screen.getByTestId(`vdi-app-${id}`))
const open = async () => {
  renderWithProviders(
    <SWRConfig value={{ provider: () => new Map(), revalidateOnMount: true, dedupingInterval: 0 }}>
      <AppsTab poolId='pa' options={OPTIONS as VdiOptions} />
    </SWRConfig>,
  )
  await screen.findByRole('button', { name: 'Read the applications' })
  if (apps.length > 0) await screen.findByTestId(`vdi-app-${apps[0].id}`)
}
const readMenu = async () => {
  fireEvent.click(button('Read the applications'))
  const d = await dialog('Applications of the Start menu')
  return d
}
const tick = (d: ReturnType<typeof within>, name: string | RegExp) => fireEvent.click(d.getByRole('checkbox', { name }))

describe('the list of the applications', () => {
  it('shows each with its icon, its path, its rights and its publication', async () => {
    await open()
    const word = row('word')
    expect(word.getByText('Word')).toBeTruthy()
    expect(word.getByTestId('vdi-app-icon').getAttribute('src')).toBe(PNG)
    expect(word.getByText('3 rights')).toBeTruthy()
    expect(word.getByText('Published')).toBeTruthy()
    expect((word.getByRole('switch', { name: 'Enable Word' }) as HTMLInputElement).checked).toBe(true)
    expect(row('notepad').getByText('No rights')).toBeTruthy()
  })

  it('cuts a long path at its beginning, all in one piece, and gives it whole with its arguments', async () => {
    await open()
    const cell = row('word').getByLabelText(`${WORD.path} /q`)
    // From right to left, the dots come first: nothing is left empty before the name of the program.
    expect(getComputedStyle(cell).direction).toBe('rtl')
    expect(getComputedStyle(cell).textOverflow).toBe('ellipsis')
    expect(cell.children).toHaveLength(1)
    expect(cell.children[0].getAttribute('dir')).toBe('ltr')
    expect(cell.children[0].textContent).toBe(WORD.path)
    expect(parseFloat(getComputedStyle(cell).marginRight)).toBeGreaterThan(0)
  })

  it('says so when the pool has none', async () => {
    apps = []
    await open()
    expect(await screen.findByText('No application yet')).toBeTruthy()
  })

  it('says that it could not be read', async () => {
    apps = []
    refuse(`GET ${URL_OF}`, 'boom', 500)
    await open()
    expect(await screen.findByText('The list could not be loaded.')).toBeTruthy()
    expect(screen.queryByText('No application yet')).toBeNull()
  })

  it.each([
    ['on a part of the servers', { ready: 2, holding: 1, missing: 0 }, ['Published on 1 of 2 servers']],
    ['just changed', { ready: 2, holding: 0, missing: 0 }, ['Not published yet']],
    ['without its program on one', { ready: 2, holding: 1, missing: 1 }, ['Published on 1 of 2 servers', 'Program not found on 1 server']],
    ['without its program anywhere', { ready: 2, holding: 0, missing: 2 }, ['Program not found on 2 servers']],
    ['without a ready server', { ready: 0, holding: 0, missing: 0 }, ['No server ready']],
  ])('tells the publication of one %s', async (_what, servers, texts) => {
    apps = [{ ...WORD, servers }]
    await open()
    expect(within(screen.getByTestId('vdi-app-word-publication')).getAllByText(/./).map(e => e.textContent)).toEqual(texts)
  })

  it('says of one that is off nothing but that', async () => {
    apps = [{ ...WORD, enabled: false, servers: { ready: 2, holding: 0, missing: 1 } }]
    await open()
    expect(screen.getByTestId('vdi-app-word-publication').textContent).toBe('Disabled')
  })

  it.each([
    'https://evil.test/x.png', '//evil.test/x.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PHN2Zz4=', 'javascript:alert(1)',
    'data:image/png,abc', 'data:image/png;base64,abc" onerror="x', ' data:image/png;base64,abcd',
  ])('never shows a picture from %s', async icon => {
    apps = [{ ...WORD, icon }]
    menu = [program('Excel', { icon })]
    await open()
    expect(document.querySelector('img')).toBeNull()
    expect(row('word').getByTestId('vdi-app-icon').className).toContain('ri-apps-2-line')
    const d = await readMenu()
    expect(await d.findByRole('checkbox', { name: 'Excel' })).toBeTruthy()
    expect(document.querySelector('img')).toBeNull()
  })

  it('follows the servers that take an application, without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    apps = [{ ...WORD, servers: { ready: 2, holding: 0, missing: 0 } }]
    await open()
    expect(screen.getByText('Not published yet')).toBeTruthy()
    apps = [WORD]
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(await screen.findByText('Published')).toBeTruthy()
  })
})

describe('the switch of an application', () => {
  const word = () => row('word').getByRole('switch', { name: 'Enable Word' }) as HTMLInputElement

  it('turns it off, once for two clicks, and shows it when it is done', async () => {
    await open()
    const release = hold(`PATCH ${URL_OF}/word`)
    fireEvent.click(word())
    fireEvent.click(word())
    expect(word().checked).toBe(true)
    expect(word().getAttribute('aria-disabled')).toBe('true')
    apps = [NOTEPAD, { ...WORD, enabled: false }]
    await release({ body: { data: apps[1] } })
    await waitFor(() => expect(word().checked).toBe(false))
    await waitFor(() => expect(word().getAttribute('aria-disabled')).toBeNull())
    expect(changes()).toEqual([['PATCH', `${URL_OF}/word`, { enabled: false }]])
  })

  it('stays as it is when it is refused, and says why', async () => {
    await open()
    refuse(`PATCH ${URL_OF}/word`, 'pool_deleting')
    fireEvent.click(word())
    expect(await screen.findByText(/The pool is being deleted/)).toBeTruthy()
    expect(word().checked).toBe(true)
  })

  it('names the one that was refused', async () => {
    await open()
    refuse(`PATCH ${URL_OF}/word`, 'server_silent')
    fireEvent.click(word())
    expect((await screen.findByRole('alert')).textContent).toMatch(/^Word: No server of the pool answered\s*Check that the servers are on/)
  })

  it('reads the list again when the answer has no application: it was deleted meanwhile', async () => {
    await open()
    const release = hold(`PATCH ${URL_OF}/word`)
    fireEvent.click(word())
    apps = [NOTEPAD]
    await release({ body: {} })
    await waitFor(() => expect(screen.queryByTestId('vdi-app-word')).toBeNull())
    expect(row('notepad').getByText('Notepad')).toBeTruthy()
  })

  it('keeps saying that one was refused when another goes well', async () => {
    await open()
    const release = hold(`PATCH ${URL_OF}/word`)
    const other = hold(`PATCH ${URL_OF}/notepad`)
    fireEvent.click(word())
    fireEvent.click(row('notepad').getByRole('switch'))
    await release({ status: 409, body: { error: 'pool_deleting' } })
    expect(await screen.findByText(/The pool is being deleted/)).toBeTruthy()
    apps = [{ ...NOTEPAD, enabled: false }, WORD]
    await other({ body: { data: apps[0] } })
    await waitFor(() => expect((row('notepad').getByRole('switch') as HTMLInputElement).checked).toBe(false))
    await waitFor(() => expect(row('notepad').getByRole('switch').getAttribute('aria-disabled')).toBeNull())
    expect(screen.getByText(/The pool is being deleted/)).toBeTruthy()
  })

  it('shows what was answered even when the list cannot be read again', async () => {
    await open()
    refuse(`GET ${URL_OF}`, 'boom', 500)
    fireEvent.click(word())
    await waitFor(() => expect(word().checked).toBe(false))
  })
})

describe('to delete an application', () => {
  it('names it, says that the program stays, and takes it off the list', async () => {
    await open()
    fireEvent.click(button('Delete Word'))
    const d = await dialog('Delete Word')
    expect(d.getByText('The program stays installed on the servers.')).toBeTruthy()
    const release = hold(`DELETE ${URL_OF}/word`)
    fireEvent.click(d.getByRole('button', { name: 'Delete' }))
    fireEvent.click(d.getByRole('button', { name: 'Delete' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    apps = [NOTEPAD]
    await release({ body: { data: { id: 'word' } } })
    await noDialog()
    expect(screen.queryByTestId('vdi-app-word')).toBeNull()
    expect(changes()).toEqual([['DELETE', `${URL_OF}/word`, undefined]])
  })

  it('says why it was not, and is done when somebody else did it', async () => {
    await open()
    fireEvent.click(button('Delete Word'))
    const d = await dialog('Delete Word')
    refuse(`DELETE ${URL_OF}/word`, 'pool_deleting')
    fireEvent.click(d.getByRole('button', { name: 'Delete' }))
    expect(await d.findByText('The pool is being deleted')).toBeTruthy()
    apps = [NOTEPAD]
    fireEvent.click(d.getByRole('button', { name: 'Delete' }))
    await noDialog()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('a deletion', () => {
  it.each([['done', () => {}], ['done by somebody else', () => { apps = [NOTEPAD] }]])('takes it off even when the list cannot be read again: %s', async (_what, before) => {
    await open()
    fireEvent.click(button('Delete Word'))
    const d = await dialog('Delete Word')
    before()
    refuse(`GET ${URL_OF}`, 'boom', 500)
    fireEvent.click(d.getByRole('button', { name: 'Delete' }))
    await noDialog()
    expect(screen.queryByTestId('vdi-app-word')).toBeNull()
    expect(screen.getByTestId('vdi-app-notepad')).toBeTruthy()
  })
})

describe('to change an application', () => {
  const type = (d: ReturnType<typeof within>, label: string, value: string) => fireEvent.change(d.getByLabelText(label), { target: { value } })
  const save = (d: ReturnType<typeof within>) => fireEvent.click(d.getByRole('button', { name: 'Save' }))

  it('starts from what it is, and sends what was changed only', async () => {
    await open()
    fireEvent.click(button('Edit Word'))
    const d = await dialog('Edit Word')
    expect(['Name', 'Path', 'Arguments (optional)'].map(l => (d.getByLabelText(l) as HTMLInputElement).value)).toEqual(['Word', WORD.path, '/q'])
    type(d, 'Name', ' Word 2024 ')
    type(d, 'Arguments (optional)', '')
    save(d)
    await noDialog()
    expect(changes()).toEqual([['PATCH', `${URL_OF}/word`, { name: 'Word 2024', args: null }]])
    expect(row('word').getByText('Word 2024')).toBeTruthy()
  })

  it('sends nothing when nothing was changed', async () => {
    await open()
    fireEvent.click(button('Edit Word'))
    save(await dialog('Edit Word'))
    await noDialog()
    expect(changes()).toEqual([])
  })

  it.each([
    ['program_not_found', 'The program was not found on the server'],
    ['no_ready_server', 'No server of the pool is ready'],
    ['server_silent', 'No server of the pool answered'],
    ['name_taken', 'An application of this pool already has this name'],
  ])('keeps what was typed when it is refused: %s', async (code, text) => {
    await open()
    fireEvent.click(button('Edit Word'))
    const d = await dialog('Edit Word')
    type(d, 'Path', 'D:\\word.exe')
    refuse(`PATCH ${URL_OF}/word`, code)
    save(d)
    expect((await d.findByRole('alert')).textContent).toContain(text)
    expect((d.getByLabelText('Path') as HTMLInputElement).value).toBe('D:\\word.exe')
  })

  it('says what is wrong before anything is sent', async () => {
    await open()
    fireEvent.click(button('Add by hand'))
    const d = await dialog('Add an application')
    const publish = () => d.getByRole('button', { name: 'Publish' }) as HTMLButtonElement
    expect(publish().disabled).toBe(true)
    expect(d.queryByText(/drive letter/)).toBeNull()
    type(d, 'Name', 'Tool')
    for (const path of ['\\\\share\\tool.exe', 'C:\\tool.cmd', 'tool.exe', 'C:\\a\\..\\tool.exe']) {
      type(d, 'Path', path)
      expect(d.getByText(/drive letter/)).toBeTruthy()
      expect(publish().disabled).toBe(true)
    }
    type(d, 'Path', `C:\\${'x'.repeat(260)}.exe`)
    expect(d.getByText('260 characters at most')).toBeTruthy()
    type(d, 'Path', 'C:\\to\u200bol.exe')
    expect(d.getByText('Remove the invisible characters')).toBeTruthy()
    expect(d.queryByText(/drive letter/)).toBeNull()
    expect(publish().disabled).toBe(true)
    type(d, 'Path', 'C:\\tool.exe')
    expect(publish().disabled).toBe(false)
    type(d, 'Name', 'x'.repeat(65))
    expect(d.getByText('64 characters at most')).toBeTruthy()
    type(d, 'Name', 'Tool')
    type(d, 'Arguments (optional)', 'a\u200bb')
    expect(d.getByText('Remove the invisible characters')).toBeTruthy()
    expect(publish().disabled).toBe(true)
  })

  it('gives its fields the room those of a pool have', async () => {
    await open()
    fireEvent.click(button('Add by hand'))
    const d = await dialog('Add an application')
    // 2.5 times the 8 px of the theme of the tests.
    const gap = (label: string) => getComputedStyle(d.getByLabelText(label).closest('.MuiTextField-root')!).marginTop
    expect([gap('Path'), gap('Arguments (optional)')]).toEqual(['20px', '20px'])
  })

  it('closes without a word on rights when what was added is already gone', async () => {
    await open()
    fireEvent.click(button('Add by hand'))
    const d = await dialog('Add an application')
    type(d, 'Name', 'Tool')
    type(d, 'Path', 'C:\\tool.exe')
    const release = hold(`POST ${URL_OF}`)
    fireEvent.click(d.getByRole('button', { name: 'Publish' }))
    await release({ status: 201, body: { data: [] } })
    await noDialog()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('adds one by hand, once for two clicks, then asks who may open it', async () => {
    await open()
    fireEvent.click(button('Add by hand'))
    const d = await dialog('Add an application')
    type(d, 'Name', 'Tool')
    type(d, 'Path', ' C:\\tool.exe ')
    const release = hold(`POST ${URL_OF}`)
    fireEvent.click(d.getByRole('button', { name: 'Publish' }))
    fireEvent.click(d.getByRole('button', { name: 'Publish' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Add an application' })).toBeTruthy()
    const tool = { ...NOTEPAD, id: 'tool', name: 'Tool', path: 'C:\\tool.exe' }
    apps = [...apps, tool]
    await release({ status: 201, body: { data: [tool] } })
    expect(await dialog('Rights to Tool')).toBeTruthy()
    expect(changes()).toEqual([['POST', URL_OF, { apps: [{ name: 'Tool', path: 'C:\\tool.exe', args: null }] }]])
    expect(await screen.findByTestId('vdi-app-tool')).toBeTruthy()
  })
})

describe('the Start menu of a server', () => {
  it('shows that it is being read, never for how long, then what can be picked', async () => {
    await open()
    const release = hold(`POST ${URL_OF}/read`)
    const d = await readMenu()
    expect(d.getByRole('progressbar')).toBeTruthy()
    expect(d.getByRole('status').textContent).toBe('Reading the Start menu...')
    await release({ body: { data: menu } })
    expect(d.queryByRole('progressbar')).toBeNull()
    expect(d.getByRole('status').textContent).toBe('')
    expect(d.getAllByRole('checkbox').map(c => (c as HTMLInputElement).disabled)).toEqual([false, true, false])
    expect(d.getByText('Already published')).toBeTruthy()
    expect((d.getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('publishes what was ticked as the server gave it, then the list follows and asks who may open it', async () => {
    await open()
    const d = await readMenu()
    await d.findByRole('checkbox', { name: 'Excel' })
    tick(d, 'Excel')
    // What is out of sight stays ticked.
    fireEvent.change(d.getByRole('textbox', { name: 'Search' }), { target: { value: 'PAI' } })
    expect(d.queryByRole('checkbox', { name: 'Excel' })).toBeNull()
    tick(d, 'Paint')
    fireEvent.click(d.getByRole('button', { name: 'Publish (2)' }))
    const access = await dialog('Rights to 2 applications')
    expect(access.getByText('Excel, Paint')).toBeTruthy()
    expect(sent('POST')[0].body).toStrictEqual({ apps: [
      { name: 'Excel', path: 'C:\\Apps\\Excel.exe', args: '/e', identity: 'Office.Excel', icon: PNG },
      { name: 'Paint', path: 'C:\\Apps\\Paint.exe', args: null, identity: null, icon: null },
    ] })
    fireEvent.click(access.getByRole('button', { name: 'Close' }))
    await noDialog()
    // Nobody was given it: the list goes on saying so.
    expect(row('excel').getByText('No rights')).toBeTruthy()
  })

  it('says that a search finds nothing', async () => {
    await open()
    const d = await readMenu()
    await d.findByRole('checkbox', { name: 'Excel' })
    fireEvent.change(d.getByRole('textbox', { name: 'Search' }), { target: { value: 'zzz' } })
    expect(d.getByText('No results')).toBeTruthy()
  })

  it('publishes once for two clicks, and stays until the answer', async () => {
    await open()
    const d = await readMenu()
    await d.findByRole('checkbox', { name: 'Excel' })
    tick(d, 'Excel')
    const release = hold(`POST ${URL_OF}`)
    fireEvent.click(d.getByRole('button', { name: 'Publish (1)' }))
    fireEvent.click(d.getByRole('button', { name: 'Publish (1)' }))
    tick(d, 'Paint')
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(d.getByRole('button', { name: 'Publish (1)' })).toBeTruthy()
    await release(usual('POST', URL_OF, sent('POST')[0].body))
    await dialog('Rights to Excel')
    expect(sent('POST')).toHaveLength(1)
  })

  it.each([
    ['server_silent', 'No server of the pool answered', /Check that the servers are on/],
    ['no_ready_server', 'No server of the pool is ready', /Desktops tab/],
  ])('says what to do when it cannot be read: %s', async (code, text, fix) => {
    await open()
    refuse(`POST ${URL_OF}/read`, code, 503)
    const d = await readMenu()
    const said = await d.findByRole('alert')
    expect(said.textContent).toContain(text)
    expect(said.textContent).toMatch(fix)
    expect(d.queryByRole('button', { name: /^Publish/ })).toBeNull()
    fireEvent.click(d.getByRole('button', { name: 'Retry' }))
    expect(await d.findByRole('checkbox', { name: 'Excel' })).toBeTruthy()
    expect(d.queryByRole('alert')).toBeNull()
  })

  it('says what to do when it is empty', async () => {
    menu = []
    await open()
    const d = await readMenu()
    expect(await d.findByText('The Start menu has no application.')).toBeTruthy()
    expect(d.getByText('Install one on each server, or add it by hand.')).toBeTruthy()
    menu = [EXCEL]
    fireEvent.click(d.getByRole('button', { name: 'Retry' }))
    expect(await d.findByRole('checkbox', { name: 'Excel' })).toBeTruthy()
  })

  it.each([
    ['program_not_found', 'The program was not found on the server'],
    ['apps_too_long', 'The list of the applications is too long for the servers'],
    ['too_many_apps', 'A pool holds 50 applications at most'],
  ])('keeps what was ticked when nothing was published: %s', async (code, text) => {
    await open()
    const d = await readMenu()
    await d.findByRole('checkbox', { name: 'Excel' })
    tick(d, 'Excel')
    refuse(`POST ${URL_OF}`, code)
    fireEvent.click(d.getByRole('button', { name: 'Publish (1)' }))
    expect((await d.findByRole('alert')).textContent).toContain(text)
    expect((d.getByRole('checkbox', { name: 'Excel' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(d.getByRole('button', { name: 'Publish (1)' }))
    expect(await dialog('Rights to Excel')).toBeTruthy()
  })

  it('names those whose name is taken, in the pool or twice among those ticked', async () => {
    menu = [program('Word'), EXCEL, PAINT, program('Paint', { path: 'D:\\paint.exe' })]
    await open()
    const d = await readMenu()
    for (const box of await d.findAllByRole('checkbox')) fireEvent.click(box)
    refuse(`POST ${URL_OF}`, 'name_taken')
    fireEvent.click(d.getByRole('button', { name: 'Publish (4)' }))
    expect((await d.findByRole('alert')).textContent).toContain('Word, Paint.')
    // About what was ticked then.
    tick(d, 'Word')
    expect(d.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['the only one', ['Excel', 'Paint'], /^Program not found on the server: Paint\. Untick it/],
    ['each of several', ['Excel', 'Paint', 'Calc'], /^Program not found on the server, one of these: Paint, Calc\. Untick it/],
  ])('names what the server may not have found, which came without an icon: %s', async (_what, names, text) => {
    menu = [EXCEL, PAINT, program('Calc', { icon: null })]
    await open()
    const d = await readMenu()
    await d.findByRole('checkbox', { name: 'Excel' })
    for (const name of names) tick(d, name)
    refuse(`POST ${URL_OF}`, 'program_not_found')
    fireEvent.click(d.getByRole('button', { name: /^Publish/ }))
    expect((await d.findByRole('alert')).textContent).toMatch(text)
    tick(d, 'Paint')
    expect(d.queryByRole('alert')).toBeNull()
  })

  it('does not send more than a pool can hold', async () => {
    menu = Array.from({ length: APPS_LIMITS.apps + 1 }, (_, i) => program(`Tool ${i}`))
    await open()
    const d = await readMenu()
    for (const box of await d.findAllByRole('checkbox')) fireEvent.click(box)
    fireEvent.click(d.getByRole('button', { name: `Publish (${APPS_LIMITS.apps + 1})` }))
    expect((await d.findByRole('alert')).textContent).toContain('A pool holds 50 applications at most')
    expect(sent('POST')).toEqual([])
  })

  it('leaves a late answer to the dialog that was closed', async () => {
    await open()
    const release = hold(`POST ${URL_OF}/read`)
    const first = await readMenu()
    fireEvent.click(first.getByRole('button', { name: 'Cancel' }))
    await noDialog()
    const again = hold(`POST ${URL_OF}/read`)
    const second = await readMenu()
    await release({ body: { data: [program('Late')] } })
    expect(second.queryByRole('checkbox')).toBeNull()
    expect(second.getByRole('progressbar')).toBeTruthy()
    await again({ body: { data: [EXCEL] } })
    expect(second.getAllByRole('checkbox')).toHaveLength(1)
    expect(second.getByRole('checkbox', { name: 'Excel' })).toBeTruthy()
  })
})

describe('the rights to the applications', () => {
  const add = async (outer: ReturnType<typeof within>, title: string) => {
    fireEvent.click(outer.getByRole('button', { name: 'Add' }))
    return dialog(title)
  }
  /** Publishes Excel and Paint, up to their rights. */
  const published = async () => {
    await open()
    const d = await readMenu()
    await d.findByRole('checkbox', { name: 'Excel' })
    tick(d, 'Excel')
    tick(d, 'Paint')
    fireEvent.click(d.getByRole('button', { name: 'Publish (2)' }))
    return dialog('Rights to 2 applications')
  }
  const posts = (id: string) => sent('POST', `${URL_OF}/${id}/entitlements`).map(c => c.body)

  it('are those of one application, with what they do not separate', async () => {
    rights.word = [right('e1', { vdiUserId: 'alice', vdiUserEmail: 'alice@x.test' }), right('e2', { realmId: 'r1', groupRef: 'CN=Sales' })]
    await open()
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    expect(await d.findByText('alice@x.test (LDAP)')).toBeTruthy()
    expect(d.getByText('CN=Sales')).toBeTruthy()
    expect(d.getByText('Somebody let into a server can start the other applications of the pool there. For a real separation, create two pools.')).toBeTruthy()
    fireEvent.click(within(d.getByTestId('vdi-entitlement-e2')).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(d.queryByText('CN=Sales')).toBeNull())
    expect(changes()).toEqual([['DELETE', `${URL_OF}/word/entitlements?id=e2`, undefined]])
  })

  it('are given to all those just published at once, and the list counts them', async () => {
    const outer = await published()
    expect(await outer.findByText('Nobody may open these applications yet')).toBeTruthy()
    const form = await add(outer, 'Entitle to 2 applications')
    const release = hold(`POST ${URL_OF}/paint/entitlements`)
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Entitle to 2 applications' }), { key: 'Escape' })
    expect(form.getByRole('button', { name: 'Add' }).getAttribute('aria-disabled')).toBe('true')
    await release(usual('POST', `${URL_OF}/paint/entitlements`, { vdiUserId: 'alice' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Entitle to 2 applications' })).toBeNull())
    expect(outer.getAllByText('alice@x.test (LDAP)')).toHaveLength(1)
    expect([posts('excel'), posts('paint')]).toEqual([[{ vdiUserId: 'alice' }], [{ vdiUserId: 'alice' }]])
    await waitFor(() => expect(row('paint').getByText('1 right')).toBeTruthy())
    // One line, one click: it goes from both.
    fireEvent.click(outer.getByRole('button', { name: 'Remove' }))
    expect(await outer.findByText('Nobody may open these applications yet')).toBeTruthy()
    expect([rights.excel, rights.paint]).toEqual([[], []])
  })

  it('say which application did not get them, and give it a second chance alone', async () => {
    const outer = await published()
    const form = await add(outer, 'Entitle to 2 applications')
    refuse(`POST ${URL_OF}/paint/entitlements`, 'boom', 500)
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect((await form.findByRole('alert')).textContent).toMatch(/^Paint: /)
    // Behind the form, the list says who has what.
    expect(within(outer.getByTestId('vdi-entitlement-excel-alice')).getByText('Excel')).toBeTruthy()
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Entitle to 2 applications' })).toBeNull())
    expect(rights.paint).toHaveLength(1)
    expect(within(outer.getByTestId('vdi-entitlement-excel-alice')).queryByText('Excel')).toBeNull()
  })

  it('say that somebody has them already', async () => {
    rights.word = [right('e1', { vdiUserId: 'alice', vdiUserEmail: 'alice@x.test' })]
    await open()
    fireEvent.click(button('Rights to Word'))
    const form = await add(await dialog('Rights to Word'), 'Entitle to Word')
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect(await form.findByText('Already entitled')).toBeTruthy()
  })

  it('say which one kept them when they are taken back, and stay until the answer', async () => {
    rights.word = [right('e1', { vdiUserId: 'alice', vdiUserEmail: 'alice@x.test' })]
    await open()
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    const release = hold(`DELETE ${URL_OF}/word/entitlements?id=e1`)
    fireEvent.click(await d.findByRole('button', { name: 'Remove' }))
    fireEvent.click(d.getByRole('button', { name: 'Remove' }))
    fireEvent.click(d.getByRole('button', { name: 'Close' }))
    expect(screen.getByRole('dialog', { name: 'Rights to Word' })).toBeTruthy()
    await release({ status: 500, body: { error: 'boom' } })
    expect(await d.findByText(/The operation failed/)).toBeTruthy()
    expect(d.getByText('alice@x.test (LDAP)')).toBeTruthy()
    expect(sent('DELETE', `${URL_OF}/word/entitlements`)).toHaveLength(1)
  })

  it('say that they could not be read, not that there is none, and can be read again', async () => {
    rights.word = [right('e1', { vdiUserId: 'alice', vdiUserEmail: 'alice@x.test' })]
    await open()
    refuse(`GET ${URL_OF}/word/entitlements`, 'boom', 500)
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    expect(await d.findByText('The list could not be loaded.')).toBeTruthy()
    expect(d.queryByText(/Nobody may open/)).toBeNull()
    fireEvent.click(d.getByRole('button', { name: 'Retry' }))
    expect(await d.findByText('alice@x.test (LDAP)')).toBeTruthy()
    expect(d.queryByText('The list could not be loaded.')).toBeNull()
  })

  it('of those just published can be read again: the applications are kept', async () => {
    refuse(`GET ${URL_OF}/excel/entitlements`, 'boom', 500)
    const outer = await published()
    expect(await outer.findByText('The list could not be loaded.')).toBeTruthy()
    expect(outer.getByText('Excel, Paint')).toBeTruthy()
    fireEvent.click(outer.getByRole('button', { name: 'Retry' }))
    expect(await outer.findByText('Nobody may open these applications yet')).toBeTruthy()
    fireEvent.click((await add(outer, 'Entitle to 2 applications')).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(rights.paint).toHaveLength(1))
    expect(rights.excel).toHaveLength(1)
  })

  it('show somebody who was just added even when they cannot be read again', async () => {
    await open()
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    await d.findByText('Nobody may open this application yet')
    const form = await add(d, 'Entitle to Word')
    refuse(`GET ${URL_OF}/word/entitlements`, 'boom', 500)
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Entitle to Word' })).toBeNull())
    expect(d.getByText('alice@x.test (LDAP)')).toBeTruthy()
    expect(d.getByText('corp (LDAP)')).toBeTruthy()
    expect(d.getByText('The list could not be loaded.')).toBeTruthy()
    fireEvent.click(d.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(d.queryByText('The list could not be loaded.')).toBeNull())
    expect(d.getAllByText('alice@x.test (LDAP)')).toHaveLength(1)
  })

  it('show a group that was just added with its realm', async () => {
    await open()
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    await d.findByText('Nobody may open this application yet')
    const form = await add(d, 'Entitle to Word')
    fireEvent.click(form.getByRole('radio', { name: 'IdP group' }))
    fireEvent.change(form.getByRole('combobox', { name: 'Who' }), { target: { value: 'CN=Sales' } })
    refuse(`GET ${URL_OF}/word/entitlements`, 'boom', 500)
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Entitle to Word' })).toBeNull())
    expect(d.getByText('CN=Sales')).toBeTruthy()
    expect(d.getByText('corp (LDAP)')).toBeTruthy()
  })

  it('hold somebody once whom a reading showed before the addition was answered', async () => {
    await open()
    const read = hold(`GET ${URL_OF}/word/entitlements`)
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    const form = await add(d, 'Entitle to Word')
    const release = hold(`POST ${URL_OF}/word/entitlements`)
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    const said = usual('POST', `${URL_OF}/word/entitlements`, { vdiUserId: 'alice' })
    await read({ body: { data: rights.word } })
    refuse(`GET ${URL_OF}/word/entitlements`, 'boom', 500)
    await release(said)
    expect(await d.findByText('The list could not be loaded.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Entitle to Word' })).toBeNull())
    fireEvent.click(d.getByRole('button', { name: 'Remove' }))
    expect(await d.findByText('Nobody may open this application yet')).toBeTruthy()
    expect(sent('DELETE', `${URL_OF}/word/entitlements`)).toHaveLength(1)
  })

  it('no longer show somebody who was just removed even when they cannot be read again', async () => {
    rights.word = [right('e1', { vdiUserId: 'alice', vdiUserEmail: 'alice@x.test' }), right('e2', { realmId: 'r1', groupRef: 'CN=Sales' })]
    await open()
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    await d.findByText('alice@x.test (LDAP)')
    refuse(`GET ${URL_OF}/word/entitlements`, 'boom', 500)
    fireEvent.click(within(d.getByTestId('vdi-entitlement-e1')).getByRole('button', { name: 'Remove' }))
    expect(await d.findByText('The list could not be loaded.')).toBeTruthy()
    expect(d.queryByText('alice@x.test (LDAP)')).toBeNull()
    expect(d.getByText('CN=Sales')).toBeTruthy()
  })

  it('keep the names of several applications off the title', async () => {
    const content = (await published()).getByText('Excel, Paint').closest('.MuiDialogContent-root')!
    expect(getComputedStyle(content).paddingTop).toBe('20px')
  })

  it('are not lost to a first reading that comes late', async () => {
    await open()
    const release = hold(`GET ${URL_OF}/word/entitlements`)
    fireEvent.click(button('Rights to Word'))
    const d = await dialog('Rights to Word')
    const form = await add(d, 'Entitle to Word')
    fireEvent.click(form.getByRole('button', { name: 'Add' }))
    expect(await d.findByText('alice@x.test (LDAP)')).toBeTruthy()
    await release({ body: { data: [] } })
    expect(d.getByText('alice@x.test (LDAP)')).toBeTruthy()
  })

  it('of one application are not shown for the next', async () => {
    rights.word = [right('e1', { vdiUserId: 'alice', vdiUserEmail: 'alice@x.test' })]
    await open()
    const release = hold(`GET ${URL_OF}/word/entitlements`)
    fireEvent.click(button('Rights to Word'))
    fireEvent.click((await dialog('Rights to Word')).getByRole('button', { name: 'Close' }))
    await noDialog()
    fireEvent.click(button('Rights to Notepad'))
    const d = await dialog('Rights to Notepad')
    await release({ body: { data: rights.word } })
    expect(await d.findByText('Nobody may open this application yet')).toBeTruthy()
    expect(d.queryByText('alice@x.test (LDAP)')).toBeNull()
  })
})

describe('the sessions on an application server', () => {
  const SESSION: VdiSessionRow = {
    id: 's1', desktopId: 'd1', desktopName: 'srv-1', vmid: 131, poolId: 'pa', poolName: 'office', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: null,
    protocol: 'rdp', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null, apps: ['Word', 'Excel'], poolType: 'apps',
  }

  it('show their pool and the applications opened in the list, and nothing more for a desktop', () => {
    renderWithProviders(<SessionsTable sessions={[SESSION, { ...SESSION, id: 's2', desktopName: 'vdi-1', apps: [], poolType: 'persistent' }]} total={2} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const of = (id: string) => within(screen.getByTestId(`vdi-session-${id}`))
    expect(of('s1').getByText('office')).toBeTruthy()
    expect(of('s1').getByText('Word, Excel')).toBeTruthy()
    expect(of('s2').queryByTestId('vdi-session-apps')).toBeNull()
    // In a column of their own.
    const column = screen.getAllByRole('columnheader').findIndex(th => th.textContent === 'Applications')
    expect(of('s1').getAllByRole('cell')[column].textContent).toBe('Word, Excel')
    expect(of('s2').getAllByRole('cell')[column].textContent).toBe('-')
  })

  /** The detail of a session, as the route gives it. */
  const show = (session: Partial<VdiSessionRow>, actions: string[]) => {
    next['GET /api/v1/vdi/sessions/s1'] = { body: { data: {
      session: { ...SESSION, ...session, lastSeenAt: '2026-12-01T10:05:00Z', durationSeconds: 300 },
      desktop: { id: 'd1', name: 'srv-1', vmid: 131, node: 'pve1', poolId: 'pa', poolName: 'office', power: 'running' },
      user: { email: 'alice@x.test', displayName: null, realmName: 'corp', realmKind: 'ldap' }, portal: null, client: { ip: null, userAgent: null, browser: null },
      timeline: actions.map(action => ({ at: '2026-12-01T10:00:00Z', action, label: 'from the server' })),
    } } }
    renderWithProviders(
      <SWRConfig value={{ provider: () => new Map(), revalidateOnMount: true }}>
        <SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />
      </SWRConfig>,
    )
    return within(screen.getByTestId('vdi-session-dialog'))
  }

  it('show them in the detail, that never calls the server a desktop', async () => {
    const d = show({}, ['vdi.app.launch'])
    expect(await d.findByText('Word, Excel')).toBeTruthy()
    expect(d.getByText('srv-1 · #131 · pve1 · office')).toBeTruthy()
    expect(d.getByRole('button', { name: 'View server' })).toBeTruthy()
    expect(d.getByText('Application opened')).toBeTruthy()
    fireEvent.click(d.getByRole('button', { name: 'Disconnect' }))
    await dialog(/^Disconnect srv-1/)
    expect(document.body.textContent).not.toMatch(/desktop/i)
  })

  it('are on a server too when they were resumed, without an application opened', async () => {
    const d = show({ apps: [] }, ['vdi.session.start'])
    expect(await d.findByRole('button', { name: 'View server' })).toBeTruthy()
    fireEvent.click(d.getByRole('button', { name: 'Disconnect' }))
    await dialog(/^Disconnect srv-1/)
    expect(document.body.textContent).not.toMatch(/desktop/i)
  })

  it.each([['exit', 'Ended on the server'], ['unreachable', 'Server unreachable']])('say how they ended without a desktop, in the detail and the list: %s', async (closeReason, text) => {
    const ended = { apps: [], endedAt: '2026-12-01T10:05:00Z', closeReason }
    const d = show(ended, ['vdi.session.credentials', 'vdi.desktop.address_refused', 'vdi.session.end'])
    expect(await d.findByText(text)).toBeTruthy()
    expect(d.getByText('Sign-in to the server passed to the portal')).toBeTruthy()
    expect(d.getByText('Server address refused')).toBeTruthy()
    expect(d.getByText('Session ended')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/desktop/i)
    cleanup()
    renderWithProviders(<SessionsTable sessions={[{ ...SESSION, ...ended }]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    expect(screen.getByLabelText(text)).toBeTruthy()
  })

  it('leave those of a desktop as they are', async () => {
    const d = show({ apps: [], poolType: 'persistent', endedAt: '2026-12-01T10:05:00Z', closeReason: 'exit' }, ['vdi.session.credentials'])
    expect(await d.findByText('Ended on the desktop')).toBeTruthy()
    expect(d.getByText('Sign-in to the desktop passed to the portal')).toBeTruthy()
    expect(d.getByRole('button', { name: 'View desktop' })).toBeTruthy()
  })
})
