// The part of jsdom the tests drive directly (a page served from public/, run
// in its own window). The package ships no types and @types/jsdom is not a dependency.
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: { url?: string; runScripts?: 'dangerously' | 'outside-only' })
    readonly window: Window & typeof globalThis
  }
}
