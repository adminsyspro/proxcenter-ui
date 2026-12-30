// The handlers the lock tests drive (src/lib/console/spice*.test.ts).
type Handler = (this: unknown, event: any) => void
export const handle_keydown: Handler
export const handle_keyup: Handler
export function sendCtrlAltDel(sc: any): void
