import { describe, expect, it } from 'vitest'

import { taskExit } from './taskExit'

describe('taskExit', () => {
  it.each([
    ['OK', 'ok'],
    ['WARNINGS: 1', 'warnings'],
    ['WARNINGS: 12', 'warnings'],
    ['migration aborted', 'failed'],
    ['', 'failed'],
    [null, 'failed'],
    [undefined, 'failed'],
  ])('reads %s as %s', (exitstatus, expected) => {
    expect(taskExit(exitstatus)).toBe(expected)
  })
})
