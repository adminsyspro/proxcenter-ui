/**
 * The close of a console whose rights were withdrawn (roadmap#298), as the
 * console pages read it: code 4012 and its reason, kept from the WebSocket
 * noVNC and spice-html5 open themselves.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'

import { ACCESS_REVOKED_CODE, accessRevokedDetail, accessRevokedReason, watchConsoleSockets } from './accessRevoked'

class FakeSocket extends EventEmitter {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static made: { url: string; protocols?: unknown }[] = []
  constructor(public url: string, public protocols?: unknown) {
    super()
    FakeSocket.made.push({ url, protocols })
  }
  addEventListener(type: string, fn: (e: unknown) => void) { this.on(type, fn) }
  fire(code: number, reason = '') { this.emit('close', { code, reason }) }
}

function page() {
  const win = { WebSocket: FakeSocket as unknown as typeof WebSocket }
  return { win, watch: watchConsoleSockets(win) }
}

describe('accessRevokedReason', () => {
  it('reads code 4012 as a withdrawal, with its reason or a default one', () => {
    expect(ACCESS_REVOKED_CODE).toBe(4012)
    expect(accessRevokedReason({ code: 4012, reason: 'Access withdrawn: your account was disabled' })).toBe('Access withdrawn: your account was disabled')
    expect(accessRevokedReason({ code: 4012, reason: '' })).toBe('Access withdrawn')
    expect(accessRevokedReason({ code: 1000, reason: 'bye' })).toBeNull()
    expect(accessRevokedReason(null)).toBeNull()
  })
})

describe('accessRevokedDetail', () => {
  it('keeps the cause alone, as a sentence', () => {
    expect(accessRevokedDetail('Access withdrawn: your account was disabled')).toBe('Your account was disabled')
    expect(accessRevokedDetail('Access withdrawn')).toBe('')
    expect(accessRevokedDetail(null)).toBe('')
    expect(accessRevokedDetail('something else')).toBe('Something else')
  })
})

describe('watchConsoleSockets', () => {
  it('keeps the reason of a console socket closed for its rights, once', () => {
    const { win, watch } = page()
    const ws = new win.WebSocket('wss://pc/api/internal/ws/console/abc', ['binary']) as unknown as FakeSocket
    expect(FakeSocket.made.at(-1)).toEqual({ url: 'wss://pc/api/internal/ws/console/abc', protocols: ['binary'] })
    ws.fire(4012, 'Access withdrawn: your permission was removed')
    expect(watch.takeRevokedReason()).toBe('Access withdrawn: your permission was removed')
    expect(watch.takeRevokedReason()).toBeNull()
  })

  it('ignores other closes and sockets that are not consoles', () => {
    const { win, watch } = page()
    ;(new win.WebSocket('wss://pc/api/internal/ws/spice/abc') as unknown as FakeSocket).fire(1006)
    ;(new win.WebSocket('wss://elsewhere/socket') as unknown as FakeSocket).fire(4012, 'x')
    expect(watch.takeRevokedReason()).toBeNull()
  })

  it('keeps the constructor usable as WebSocket', () => {
    const { win } = page()
    expect(win.WebSocket.OPEN).toBe(1)
    expect(win.WebSocket.CLOSED).toBe(3)
    expect(new win.WebSocket('wss://pc/api/internal/ws/shell/x')).toBeInstanceOf(FakeSocket)
  })
})
