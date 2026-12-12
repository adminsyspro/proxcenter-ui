// The part of the `ws` client the server code uses (pod exec from the file
// browser, the port-forward to Hubble Relay). The package ships no types and @types/ws is not a dependency;
// ws-proxy, plain JavaScript, needs none.
declare module 'ws' {
  import { EventEmitter } from 'node:events'
  import type { ClientRequest, IncomingMessage } from 'node:http'

  export default class WebSocket extends EventEmitter {
    constructor(address: string, protocols?: string | string[], options?: Record<string, unknown>)
    static readonly OPEN: 1
    readonly readyState: number
    send(data: unknown, cb?: (err?: Error) => void): void
    close(code?: number, reason?: string): void
    terminate(): void
    on(event: 'open', listener: () => void): this
    on(event: 'message', listener: (data: Buffer) => void): this
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this
    on(event: 'error', listener: (err: Error) => void): this
    on(event: 'unexpected-response', listener: (req: ClientRequest, res: IncomingMessage) => void): this
  }
}
