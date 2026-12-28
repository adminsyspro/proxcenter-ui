/** On a CPU sharp refuses, each of its users loses its pictures, and says so once. */
import { expect, it, vi } from 'vitest'

vi.mock('sharp', () => { throw new Error('Could not load the "sharp" module\nUnsupported CPU\nPossible solutions:') })

import { sharpLoader } from './sharpLoader'

it('says once for each user what is lost', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const [one, other] = [sharpLoader('[a] no logo'), sharpLoader('[b] no icon')]
  expect(warn).not.toHaveBeenCalled()
  expect([await one(), await one(), await other()]).toEqual([null, null, null])
  expect(warn.mock.calls.map(([said]) => said.split(':')[0])).toEqual(['[a] no logo, sharp cannot be loaded', '[b] no icon, sharp cannot be loaded'])
})
