/**
 * A console closed because its rights were withdrawn (roadmap#298): ws-proxy
 * closes it with this code and a reason the user can read. The pages show the
 * reason and do not reconnect, a new session would be refused anyway.
 */
export const ACCESS_REVOKED_CODE = 4012

/** The reason to show for a close event, or null when it is not a withdrawal. */
export function accessRevokedReason(event: { code?: number; reason?: string } | null | undefined): string | null {
  if (!event || event.code !== ACCESS_REVOKED_CODE) return null
  return event.reason || 'Access withdrawn'
}

/**
 * The cause alone, for the line under the "Access withdrawn" title:
 * "Access withdrawn: your account was disabled" reads "Your account was disabled".
 */
export function accessRevokedDetail(reason: string | null | undefined): string {
  const detail = (reason || '').replace(/^Access withdrawn:?\s*/, '')
  return detail ? detail.charAt(0).toUpperCase() + detail.slice(1) : ''
}

type WebSocketCtor = typeof WebSocket

/**
 * Notes the closes of the console WebSockets a page opens through ws-proxy.
 * noVNC and spice-html5 open their sockets themselves and report a close
 * without its code: wrapping the constructor is how the page learns why.
 * `takeRevokedReason` returns the reason of the last withdrawal, once (a
 * manual reconnection starts clean), null when there was none.
 */
export function watchConsoleSockets(win: { WebSocket: WebSocketCtor }): { takeRevokedReason: () => string | null } {
  let reason: string | null = null
  const Native = win.WebSocket
  const Wrapped = function (this: unknown, url: string | URL, protocols?: string | string[]) {
    const ws = protocols === undefined ? new Native(url) : new Native(url, protocols)
    if (String(url).includes('/api/internal/ws/')) {
      ws.addEventListener('close', (e: CloseEvent) => {
        const revoked = accessRevokedReason(e)
        if (revoked) reason = revoked
      })
    }
    return ws
  } as unknown as WebSocketCtor
  Object.defineProperties(Wrapped, {
    prototype: { value: Native.prototype },
    CONNECTING: { value: Native.CONNECTING },
    OPEN: { value: Native.OPEN },
    CLOSING: { value: Native.CLOSING },
    CLOSED: { value: Native.CLOSED },
  })
  win.WebSocket = Wrapped
  return {
    takeRevokedReason: () => {
      const taken = reason
      reason = null
      return taken
    },
  }
}
