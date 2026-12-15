/**
 * Num Lock and Caps Lock in the SPICE console (public/spice/console.html)
 * follow the user's keyboard, as in noVNC: the desktop reports its lock state
 * on the SPICE inputs channel, and a key typed while the two differ first
 * toggles the desktop's lock. Windows turns Num Lock off at every sign-in
 * screen, so without this the numeric keypad typed nothing after a sign-in.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { handle_keydown, handle_keyup } from '../../../vendor/spice-html5/inputs.js'

const KEY_DOWN = 101
const KEY_UP = 102
const NUM_LOCK = 2
const CAPS_LOCK = 4

function target(modifiers: number | undefined) {
  const sent: [string, string][] = []
  const inputs = {
    state: 'ready',
    keyboard_modifiers: modifiers,
    send_msg: (msg: { type: number; data: ArrayBuffer }) =>
      sent.push([msg.type === KEY_DOWN ? 'down' : msg.type === KEY_UP ? 'up' : String(msg.type), new DataView(msg.data).getUint32(0, true).toString(16)]),
  }
  return { t: { sc: { inputs } }, sent }
}

function key(code: string, locks: { num?: boolean; caps?: boolean }) {
  return {
    code, keyCode: 0, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, preventDefault() {},
    getModifierState: (k: string) => (k === 'NumLock' ? !!locks.num : k === 'CapsLock' ? !!locks.caps : false),
  }
}

function press(t: object, code: string, locks: { num?: boolean; caps?: boolean } = {}) {
  handle_keydown.call(t, key(code, locks))
  handle_keyup.call(t, key(code, locks))
}

afterEach(() => vi.unstubAllGlobals())

describe('spice-html5 lock keys follow the browser', () => {
  it('turns the desktop Num Lock on before a keypad digit when the browser has it on', () => {
    const { t, sent } = target(0)
    press(t, 'Numpad1', { num: true })
    expect(sent).toEqual([['down', '45'], ['up', 'c5'], ['down', '4f'], ['up', 'cf']])
  })

  it('toggles once only until the desktop reports its new state', () => {
    const { t, sent } = target(0)
    press(t, 'Numpad1', { num: true })
    sent.length = 0
    press(t, 'Numpad2', { num: true })
    expect(sent).toEqual([['down', '50'], ['up', 'd0']])
  })

  it('turns the desktop Caps Lock off when the browser has it off', () => {
    const { t, sent } = target(NUM_LOCK | CAPS_LOCK)
    press(t, 'KeyA', { num: true, caps: false })
    expect(sent).toEqual([['down', '3a'], ['up', 'ba'], ['down', '1e'], ['up', '9e']])
  })

  it('sends the Num Lock key the user presses as 0x45, and nothing else', () => {
    const { t, sent } = target(0)
    press(t, 'NumLock', { num: true })
    expect(sent).toEqual([['down', '45'], ['up', 'c5']])
  })

  it('does nothing while the desktop has not reported its state', () => {
    const { t, sent } = target(undefined)
    press(t, 'Numpad1', { num: true })
    expect(sent).toEqual([['down', '4f'], ['up', 'cf']])
  })

  it('leaves Num Lock alone on a Mac, whose browser always reports it off', () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' })
    const { t, sent } = target(NUM_LOCK)
    press(t, 'Numpad1', { num: false })
    expect(sent).toEqual([['down', '4f'], ['up', 'cf']])
  })
})
