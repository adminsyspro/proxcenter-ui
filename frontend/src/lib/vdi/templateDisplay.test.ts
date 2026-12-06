/**
 * roadmap#285: display and sound of a template, read from its PVE config for
 * the pool dialog (SPICE needs a QXL display and a sound card), cached.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pveFetch = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))

import { clearTemplateDisplayCache, readTemplateDisplay, TEMPLATE_DISPLAY_FAILURE_TTL_MS, TEMPLATE_DISPLAY_TIMEOUT_MS } from './templateDisplay'

beforeEach(() => { pveFetch.mockReset(); clearTemplateDisplayCache() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('readTemplateDisplay', () => {
  it('reads vga and audio0 from the template config, once', async () => {
    pveFetch.mockResolvedValue({ vga: 'qxl,memory=64', audio0: 'device=ich9-intel-hda,driver=spice', ostype: 'win11' })
    const want = { vga: 'qxl,memory=64', audio0: 'device=ich9-intel-hda,driver=spice' }
    expect(await readTemplateDisplay('c1', 'pve1', 28600)).toEqual(want)
    expect(await readTemplateDisplay('c1', 'pve1', 28600)).toEqual(want)
    expect(pveFetch).toHaveBeenCalledTimes(1)
    expect(pveFetch.mock.calls[0][1]).toBe('/nodes/pve1/qemu/28600/config')
  })

  it('answers null for what the config does not set', async () => {
    pveFetch.mockResolvedValue({ ostype: 'l26' })
    expect(await readTemplateDisplay('c1', 'pve1', 1)).toEqual({ vga: null, audio0: null })
  })

  it('logs a failing read once and does not call PVE again during the negative TTL', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    pveFetch.mockRejectedValue(new Error('down'))
    expect(await readTemplateDisplay('c1', 'pve1', 2)).toBeNull()
    expect(await readTemplateDisplay('c1', 'pve1', 2)).toBeNull()
    expect(pveFetch).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('c1/pve1/2')
    // After the negative TTL the read is tried again, and a success is served.
    vi.advanceTimersByTime(TEMPLATE_DISPLAY_FAILURE_TTL_MS + 1)
    pveFetch.mockResolvedValue({ vga: 'std' })
    expect(await readTemplateDisplay('c1', 'pve1', 2)).toEqual({ vga: 'std', audio0: null })
    expect(pveFetch).toHaveBeenCalledTimes(2)
  })

  it('does not wait on a hung PVE call past the timeout, and caches that failure too', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    pveFetch.mockImplementation(() => new Promise(() => {}))
    const pending = readTemplateDisplay('c1', 'pve1', 3)
    await vi.advanceTimersByTimeAsync(TEMPLATE_DISPLAY_TIMEOUT_MS + 1)
    expect(await pending).toBeNull()
    expect(await readTemplateDisplay('c1', 'pve1', 3)).toBeNull()
    expect(pveFetch).toHaveBeenCalledTimes(1)
  })
})
