import { describe, expect, it, vi } from 'vitest'

import { CONSOLE_SOURCE, HOST_SOURCE, createEmbedBridge } from './embed'

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void

/** Just what the bridge reads of a window: its parent, its address and its message events. */
function fakeWindow({ framed = true, search = '?connId=c&embedded=1' } = {}) {
  const listeners: Listener[] = []
  const parent = { postMessage: vi.fn() }
  const classes = new Set<string>()
  const win: any = {
    location: { origin: 'https://pc.example', search },
    document: { documentElement: { classList: { add: (c: string) => classes.add(c) } } },
    addEventListener: (type: string, l: Listener) => { if (type === 'message') listeners.push(l) },
  }
  win.parent = framed ? parent : win
  const send = (e: { source: unknown; origin: string; data: unknown }) => listeners.forEach(l => l(e))

  return { win: win as Window, parent, send, classes }
}

describe('console embed bridge', () => {
  it('is inert outside a frame', () => {
    const { win, parent } = fakeWindow({ framed: false })
    const bridge = createEmbedBridge(win)

    bridge.post({ type: 'ready' })
    expect(bridge.embedded).toBe(false)
    expect(parent.postMessage).not.toHaveBeenCalled()
    expect(bridge.isVisible()).toBe(true)
  })

  it('marks the page embedded, so it leaves the title to the window around it', () => {
    const embedded = fakeWindow()
    const popup = fakeWindow({ framed: false })

    createEmbedBridge(embedded.win)
    createEmbedBridge(popup.win)
    expect([...embedded.classes]).toEqual(['console-embedded'])
    expect([...popup.classes]).toEqual([])
  })

  it('is inert in a frame that did not ask for it', () => {
    const { win, parent } = fakeWindow({ search: '?connId=c' })
    const bridge = createEmbedBridge(win)

    bridge.post({ type: 'close' })
    expect(bridge.embedded).toBe(false)
    expect(parent.postMessage).not.toHaveBeenCalled()
  })

  it('posts to the parent with its own origin when embedded', () => {
    const { win, parent } = fakeWindow()
    const bridge = createEmbedBridge(win)

    bridge.post({ type: 'status', name: 'web-01', status: 'running' })
    expect(bridge.embedded).toBe(true)
    expect(parent.postMessage).toHaveBeenCalledWith({ source: CONSOLE_SOURCE, type: 'status', name: 'web-01', status: 'running' }, 'https://pc.example')
  })

  it('ignores visibility messages from another source or origin', () => {
    const { win, parent, send } = fakeWindow()
    const bridge = createEmbedBridge(win)
    const data = { source: HOST_SOURCE, type: 'visibility', visible: false }

    send({ source: {}, origin: 'https://pc.example', data })
    send({ source: parent, origin: 'https://evil.example', data })
    send({ source: parent, origin: 'https://pc.example', data: { ...data, source: 'someone-else' } })
    expect(bridge.isVisible()).toBe(true)
  })

  it('tracks visibility from the host', () => {
    const { win, parent, send } = fakeWindow()
    const bridge = createEmbedBridge(win)
    const seen: boolean[] = []

    bridge.onVisibilityChange(v => seen.push(v))
    send({ source: parent, origin: 'https://pc.example', data: { source: HOST_SOURCE, type: 'visibility', visible: false } })
    expect(bridge.isVisible()).toBe(false)
    send({ source: parent, origin: 'https://pc.example', data: { source: HOST_SOURCE, type: 'visibility', visible: true } })
    expect(bridge.isVisible()).toBe(true)
    expect(seen).toEqual([false, true])
  })
})
