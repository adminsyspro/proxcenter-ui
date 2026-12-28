/** On a CPU sharp refuses (a VM on the kvm64 CPU type), applications have no icon, and nothing else is lost. */
import { expect, it, vi } from 'vitest'

vi.mock('sharp', () => { throw new Error('Could not load the "sharp" module using the linuxmusl-x64 runtime\nUnsupported CPU') })

// Imported statically on purpose: the module must load even though sharp cannot.
import { appIcon } from './appIcon'

it('is nothing without sharp, which is said once', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  expect([await appIcon(png), await appIcon(png)]).toEqual([null, null])
  expect(warn).toHaveBeenCalledTimes(1)
})
