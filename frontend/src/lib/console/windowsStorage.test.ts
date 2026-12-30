import { describe, expect, it } from 'vitest'

import { consoleWindows, initialConsoleWindows } from './windows'
import { CONSOLE_WINDOWS_STORAGE_KEY, clearConsoleWindows, loadConsoleWindows, saveConsoleWindows } from './windowsStorage'

/** A Map behind the Storage interface: the node project has no sessionStorage. */
function memoryStorage(): Storage {
  const m = new Map<string, string>()

  return {
    get length() { return m.size },
    clear: () => m.clear(),
    getItem: k => m.get(k) ?? null,
    key: i => [...m.keys()][i] ?? null,
    removeItem: k => { m.delete(k) },
    setItem: (k, v) => { m.set(k, String(v)) },
  }
}

const state = () => [
  { type: 'open' as const, target: { connId: 'c', type: 'qemu' as const, node: 'pve1', vmid: '101', name: 'web-01' }, viewport: { w: 1600, h: 900 } },
  { type: 'open' as const, target: { connId: 'c', type: 'lxc' as const, node: 'pve2', vmid: '200', protocol: 'novnc' as const }, viewport: { w: 1600, h: 900 } },
  { type: 'minimize' as const, key: 'c:lxc:200', now: 5 },
].reduce(consoleWindows, initialConsoleWindows)

const valid = { connId: 'c', type: 'qemu', node: 'pve1', vmid: '101', protocol: 'novnc', x: 1, y: 2, w: 800, h: 600, z: 1, minimized: false, maximized: false }

describe('console windows storage', () => {
  it('round-trips windows without any credential field', () => {
    const storage = memoryStorage()

    saveConsoleWindows(storage, 'u1', state())
    const raw = storage.getItem(CONSOLE_WINDOWS_STORAGE_KEY) ?? ''

    for (const field of ['ticket', 'password', 'wsUrl', 'link', 'session', 'minimizedAt']) expect(raw).not.toContain(field)
    const back = loadConsoleWindows(storage, 'u1')
    expect(back.map(w => [w.vmid, w.type, w.name, w.minimized])).toEqual([['101', 'qemu', 'web-01', false], ['200', 'lxc', undefined, true]])
  })

  it('ignores corrupt JSON, another version and another user', () => {
    const storage = memoryStorage()

    storage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, '{not json')
    expect(loadConsoleWindows(storage, 'u1')).toEqual([])
    storage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, JSON.stringify({ v: 2, user: 'u1', windows: [valid] }))
    expect(loadConsoleWindows(storage, 'u1')).toEqual([])
    storage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, JSON.stringify({ v: 1, user: 'u2', windows: [valid] }))
    expect(loadConsoleWindows(storage, 'u1')).toEqual([])
  })

  it('drops invalid entries and keeps the valid ones', () => {
    const storage = memoryStorage()

    storage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, JSON.stringify({
      v: 1,
      user: 'u1',
      windows: [{ ...valid, type: 'xen' }, { ...valid, vmid: '' }, { ...valid, x: 'NaN' }, { ...valid, protocol: 'rdp' }, null, valid],
    }))

    expect(loadConsoleWindows(storage, 'u1')).toEqual([valid])
  })

  it('an empty list removes the key', () => {
    const storage = memoryStorage()

    saveConsoleWindows(storage, 'u1', state())
    saveConsoleWindows(storage, 'u1', initialConsoleWindows)
    expect(storage.getItem(CONSOLE_WINDOWS_STORAGE_KEY)).toBeNull()
  })

  it('clearConsoleWindows removes the key', () => {
    const storage = memoryStorage()

    saveConsoleWindows(storage, 'u1', state())
    clearConsoleWindows(storage)
    expect(storage.getItem(CONSOLE_WINDOWS_STORAGE_KEY)).toBeNull()
  })

  it('clearConsoleWindows without a browser storage does not throw', () => {
    expect(() => clearConsoleWindows()).not.toThrow()
  })
})

describe('kubectl console windows across a reload', () => {
  it('keeps a kubectl window and its namespace, and the namespace of nothing else', () => {
    const storage = memoryStorage()
    const s = [
      { type: 'open' as const, target: { connId: 'cl-1', type: 'kubectl' as const, node: 'kubectl', vmid: 'cl-1', name: 'prod', namespace: 'shop' }, viewport: { w: 1600, h: 900 } },
      { type: 'open' as const, target: { connId: 'c', type: 'qemu' as const, node: 'pve1', vmid: '101', namespace: 'stray' }, viewport: { w: 1600, h: 900 } },
    ].reduce(consoleWindows, initialConsoleWindows)
    saveConsoleWindows(storage, 'u1', s)
    const back = loadConsoleWindows(storage, 'u1')
    expect(back.map(w => [w.type, w.vmid, w.namespace])).toEqual([['kubectl', 'cl-1', 'shop'], ['qemu', '101', undefined]])
  })
})

