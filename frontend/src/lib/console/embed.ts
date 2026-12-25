/**
 * How a console page (public/novnc/console.html, public/spice/console.html)
 * talks to the dashboard window that frames it (the task bar consoles). The
 * pages reach it through window.ConsoleUI.createEmbedBridge (bundle-console.mts).
 *
 * A page is embedded only when it is framed AND its address asks for it
 * (embedded=1): a page opened in its own tab or popup keeps its old behavior.
 * Messages go to the parent at this page's own origin, and only the parent's
 * messages from that origin are read.
 */

export const CONSOLE_SOURCE = 'proxcenter-console'
export const HOST_SOURCE = 'proxcenter-console-host'

export type ConsoleToHost =
  | { source: typeof CONSOLE_SOURCE; type: 'ready' | 'connected' | 'failed' | 'close' }
  | { source: typeof CONSOLE_SOURCE; type: 'status'; name?: string; status?: string }

export type HostToConsole = { source: typeof HOST_SOURCE; type: 'visibility'; visible: boolean }

type ConsoleMessage = ConsoleToHost extends infer M ? (M extends ConsoleToHost ? Omit<M, 'source'> : never) : never

export interface EmbedBridge {
  embedded: boolean
  post(m: ConsoleMessage): void
  /** False while the window is minimized or behind another one: the console must not take the keyboard on its own. */
  isVisible(): boolean
  onVisibilityChange(cb: (visible: boolean) => void): void
}

export function createEmbedBridge(win: Window = window): EmbedBridge {
  const framed = win.parent !== win
  const embedded = framed && new URLSearchParams(win.location.search).get('embedded') === '1'
  const origin = win.location.origin
  const listeners: Array<(visible: boolean) => void> = []
  let visible = true

  if (embedded) {
    // The window around it shows the title: the page hides its own (see console.html).
    win.document.documentElement.classList.add('console-embedded')
    win.addEventListener('message', (e: MessageEvent) => {
      if (e.source !== win.parent || e.origin !== origin) return
      const data = e.data as Partial<HostToConsole> | null

      if (data?.source !== HOST_SOURCE || data.type !== 'visibility' || typeof data.visible !== 'boolean') return
      visible = data.visible
      listeners.forEach(l => l(visible))
    })
  }

  return {
    embedded,
    post(m) {
      if (embedded) win.parent.postMessage({ source: CONSOLE_SOURCE, ...m }, origin)
    },
    isVisible: () => visible,
    onVisibilityChange(cb) {
      listeners.push(cb)
    },
  }
}
