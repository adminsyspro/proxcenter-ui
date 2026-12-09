import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { NumberRow } from './provisionUi'

/*
   ui#1450: a number of the Ceph forms (pool size, DB size, target ratio) takes
   digits only. Firefox lets letters into an <input type=number> and reads them
   as an empty value, which leaves "gg" on screen.
*/

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function row(step?: number, value = '', max?: number, min = 1) {
  const onChange = vi.fn()
  renderWithProviders(<NumberRow label='Size' value={value} onChange={onChange} min={min} max={max} step={step} />)
  return { input: screen.getByRole('textbox', { name: 'Size' }), onChange }
}

describe('NumberRow', () => {
  it('keeps the digits of what is typed and drops the rest', () => {
    const { input, onChange } = row()
    fireEvent.change(input, { target: { value: 'gg' } })
    expect(onChange).toHaveBeenLastCalledWith('')
    fireEvent.change(input, { target: { value: '1a2' } })
    expect(onChange).toHaveBeenLastCalledWith('12')
    fireEvent.change(input, { target: { value: '-3.5' } })
    expect(onChange).toHaveBeenLastCalledWith('35')
    expect(input).toHaveAttribute('inputmode', 'numeric')
  })

  it('takes one decimal separator when the step is a fraction, a comma read as a dot', () => {
    const { input, onChange } = row(0.05)
    fireEvent.change(input, { target: { value: '0,5x' } })
    expect(onChange).toHaveBeenLastCalledWith('0.5')
    fireEvent.change(input, { target: { value: '0.5.2' } })
    expect(onChange).toHaveBeenLastCalledWith('0.52')
    expect(input).toHaveAttribute('inputmode', 'decimal')
  })

  it('steps with the arrow keys, between its bounds, as a number field does', () => {
    const { input, onChange } = row(undefined, '3', 4)
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(onChange).toHaveBeenLastCalledWith('4')
    cleanup()
    const top = row(undefined, '4', 4)
    fireEvent.keyDown(top.input, { key: 'ArrowUp' })
    expect(top.onChange).not.toHaveBeenCalled()
    cleanup()
    const ratio = row(0.05, '0.1', 1, 0)
    fireEvent.keyDown(ratio.input, { key: 'ArrowDown' })
    expect(ratio.onChange).toHaveBeenLastCalledWith('0.05')
    cleanup()
    const empty = row()
    fireEvent.keyDown(empty.input, { key: 'ArrowDown' })
    expect(empty.onChange).toHaveBeenLastCalledWith('1')
  })
})
