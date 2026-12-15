/**
 * What the vendored spice-html5 sends for the SPICE console's Ctrl+Alt+Del
 * button (public/spice/console.html). The library keeps the modifier state in
 * module variables, unknown until the first key the user types: this file
 * presses the button before any key, as on a Windows lock screen.
 */
import { describe, expect, it } from 'vitest'

import { handle_keydown, handle_keyup, sendCtrlAltDel } from '../../../vendor/spice-html5/inputs.js'

const KEY_DOWN = 101
const KEY_UP = 102

describe('spice-html5 Ctrl+Alt+Del before any key', () => {
  const sent: [string, string][] = []
  const sc = {
    inputs: {
      state: 'ready',
      send_msg: (msg: { type: number; data: ArrayBuffer }) =>
        sent.push([msg.type === KEY_DOWN ? 'down' : msg.type === KEY_UP ? 'up' : String(msg.type), new DataView(msg.data).getUint32(0, true).toString(16)]),
    },
  }
  const key = (code: string, keyCode: number) => ({ code, keyCode, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, preventDefault() {} })

  it('presses Ctrl, Alt and Delete, then releases all three', () => {
    sendCtrlAltDel(sc)
    expect(sent).toEqual([['down', '1d'], ['down', '38'], ['down', '53'], ['up', 'd3'], ['up', '9d'], ['up', 'b8']])
  })

  it('leaves no modifier held: the next letter reaches the desktop alone', () => {
    sent.length = 0
    handle_keydown.call({ sc }, key('KeyA', 65))
    handle_keyup.call({ sc }, key('KeyA', 65))
    expect(sent).toEqual([['down', '1e'], ['up', '9e']])
  })
})
