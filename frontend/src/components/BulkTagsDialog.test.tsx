/**
 * ui#1630: the tags of a selection. The operator picks tags to add and tags to
 * remove, then follows each guest; the tags each one ends with go back to the
 * lists on screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'

import { renderWithProviders, screen, fireEvent } from '@/__tests__/setup/renderWithProviders'
import BulkTagsDialog, { type BulkTagsTarget } from '@/components/BulkTagsDialog'

const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => toast }))
vi.mock('@/contexts/TagColorContext', () => ({ useTagColors: () => ({ getColor: () => ({ bg: '#123456', fg: '#ffffff' }) }) }))

const guest = (vmid: number, tags: string[], connId = 'c1'): BulkTagsTarget => ({ connId, node: 'pve1', type: 'qemu', vmid, name: `g${vmid}`, status: 'running', tags })
const GUESTS = [guest(101, ['old', 'web']), guest(102, ['web', 'prod'])]

const free = { userAllow: 'free', privileged: false, freeform: true, allowedTags: ['db', 'web'], lockedTags: ['prod'] }
let access: Record<string, any>
let writes: Array<{ url: string; body: any }>
let answer: (url: string) => Response

beforeEach(() => {
  access = { c1: free }
  writes = []
  answer = () => new Response(JSON.stringify({ success: true, tags: ['db', 'web'] }), { status: 200 })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const conn = /connections\/([^/]+)\/tag-access/.exec(url)?.[1]
    if (conn) return new Response(JSON.stringify({ data: access[conn] }), { status: 200 })
    if (init?.method === 'PUT') writes.push({ url, body: JSON.parse(String(init.body)) })
    return answer(url)
  }))
  Object.values(toast).forEach(f => f.mockClear())
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** The input alone: an open list carries the same label. */
const field = (name: string) => screen.getByRole('combobox', { name })
const show = async (props: Partial<Parameters<typeof BulkTagsDialog>[0]> = {}) => {
  const view = renderWithProviders(<BulkTagsDialog guests={GUESTS} onClose={vi.fn()} {...props} />)
  await waitFor(() => expect((field('Tags to add') as HTMLInputElement).disabled).toBe(false))
  return view
}
const optionsOf = (label: string) => {
  fireEvent.mouseDown(field(label))
  return screen.queryAllByRole('option').map(o => o.textContent)
}
const confirm = () => screen.getByTestId('bulk-tags-confirm') as HTMLButtonElement

describe('BulkTagsDialog', () => {
  it('offers the tags to add and, counted, the tags to remove, never a locked one', async () => {
    await show()
    expect(screen.getByTestId('bulk-tags-dialog').textContent).toContain('2 guest(s)')
    expect(confirm().disabled).toBe(true)
    expect(optionsOf('Tags to add')).toEqual(['db', 'web'])
    fireEvent.keyDown(field('Tags to add'), { key: 'Escape' })
    expect(optionsOf('Tags to remove')).toEqual(['old (1)', 'web (2)'])
  })

  it('adds and removes tags on every guest, then hands the result to the lists', async () => {
    const onTagsWritten = vi.fn()
    await show({ onTagsWritten })
    optionsOf('Tags to add')
    fireEvent.click(screen.getByRole('option', { name: 'db' }))
    optionsOf('Tags to remove')
    fireEvent.click(screen.getByRole('option', { name: 'old (1)' }))
    await act(async () => { fireEvent.click(confirm()) })

    await waitFor(() => expect(screen.getByTestId('bulk-tags-counts').textContent).toBe('Done: 2'))
    expect(writes.map(w => w.body)).toEqual([{ tags: 'db', baseTags: 'old' }, { tags: 'db', baseTags: 'old' }])
    expect(onTagsWritten.mock.calls).toEqual([['c1', '101', ['db', 'web']], ['c1', '102', ['db', 'web']]])
  })

  it('takes a typed tag without Enter, written the way the datacenter spells it', async () => {
    await show()
    fireEvent.change(field('Tags to add'), { target: { value: 'New Tag' } })
    expect(confirm().disabled).toBe(false)
    await act(async () => { fireEvent.click(confirm()) })
    await waitFor(() => expect(writes).toHaveLength(2))
    expect(writes[0].body).toEqual({ tags: 'new-tag', baseTags: '' })
  })

  it('keeps the case of a typed tag on a case-sensitive datacenter', async () => {
    access = { c1: { ...free, caseSensitive: true } }
    await show()
    const input = field('Tags to add')
    fireEvent.change(input, { target: { value: 'PROD-1' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await act(async () => { fireEvent.click(confirm()) })
    await waitFor(() => expect(writes).toHaveLength(2))
    expect(writes[0].body).toEqual({ tags: 'PROD-1', baseTags: '' })
  })

  it('refuses a new tag where only listed tags may be added', async () => {
    access = { c1: { ...free, userAllow: 'list', freeform: false, allowedTags: ['db'] } }
    await show()
    expect(screen.getByText('Only the tags below can be added (datacenter User Tag Access)')).toBeTruthy()
    fireEvent.change(field('Tags to add'), { target: { value: 'nope' } })
    expect(confirm().disabled).toBe(true)
  })

  it('does not take a typed zone tag reserved to the provider', async () => {
    access = { c1: { ...free, zonePrefix: 'zone-' } }
    await show()
    fireEvent.change(field('Tags to add'), { target: { value: 'zone-db' } })
    expect(screen.getByText('Micro-segmentation zone tag: only your provider can add or remove it')).toBeTruthy()
    expect(confirm().disabled).toBe(true)
  })

  it('is read-only where the datacenter turns tag changes off', async () => {
    access = { c1: { ...free, userAllow: 'none', freeform: false, allowedTags: [] } }
    renderWithProviders(<BulkTagsDialog guests={GUESTS} onClose={vi.fn()} />)
    await screen.findByText('Tag changes are turned off by the datacenter User Tag Access setting')
    expect((field('Tags to add') as HTMLInputElement).disabled).toBe(true)
    expect((field('Tags to remove') as HTMLInputElement).disabled).toBe(true)
  })

  it('names the guest a refusal came from', async () => {
    answer = url => url.includes('/102/')
      ? new Response(JSON.stringify({ error: 'VM is locked' }), { status: 500 })
      : new Response(JSON.stringify({ success: true, tags: [] }), { status: 200 })
    await show()
    fireEvent.change(field('Tags to add'), { target: { value: 'db' } })
    await act(async () => { fireEvent.click(confirm()) })
    await waitFor(() => expect(screen.getByTestId('bulk-tags-counts').textContent).toBe('Done: 1Failed: 1'))

    const [first] = screen.getAllByTestId('bulk-tags-row')
    expect(first.textContent).toContain('g102')
    fireEvent.click(screen.getByLabelText('Show the details'))
    expect(first.textContent).toContain('VM is locked')
  })
})
