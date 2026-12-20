import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

import AiModelSelect from './AiModelSelect'

afterEach(cleanup)

const text = {
  label: 'Model',
  notOfferedLabel: 'no longer offered',
  notOfferedHelp: 'The provider no longer lists this model.',
}

const FALLBACK = [
  ['gpt-6-luna', 'GPT-6 Luna (fast)'],
  ['gpt-6.2-sol', 'GPT-6.2 Sol (powerful)'],
] as const

function openMenu() {
  fireEvent.mouseDown(screen.getByRole('combobox'))

  return within(screen.getByRole('listbox'))
}

describe('AiModelSelect (#1606)', () => {
  it('offers the fallback labels until the provider list loads', () => {
    render(<AiModelSelect {...text} value='gpt-6-luna' onChange={vi.fn()} listed={[]} fallback={FALLBACK} helperText='Pick one.' />)

    expect(screen.getByRole('combobox').textContent).toContain('GPT-6 Luna (fast)')
    expect(openMenu().getByText('GPT-6.2 Sol (powerful)')).toBeTruthy()
    expect(screen.getByText('Pick one.')).toBeTruthy()
  })

  it('keeps a saved model outside the fallback list visible, without a warning', () => {
    render(<AiModelSelect {...text} value='gpt-5.6-luna' onChange={vi.fn()} listed={[]} fallback={FALLBACK} />)

    expect(screen.getByRole('combobox').textContent).toContain('gpt-5.6-luna')
    expect(screen.queryByText(text.notOfferedHelp)).toBeNull()
  })

  it('flags the saved model once the provider list loaded without it', () => {
    render(
      <AiModelSelect {...text} value='gpt-4.1-nano' onChange={vi.fn()} listed={['gpt-6-luna']} fallback={FALLBACK} helperText='Pick one.' />,
    )

    expect(screen.getByRole('combobox').textContent).toContain('gpt-4.1-nano (no longer offered)')
    expect(screen.getByText(text.notOfferedHelp)).toBeTruthy()
    expect(screen.queryByText('Pick one.')).toBeNull()
  })

  it('labels the provider models with listedLabel, or their ID', () => {
    const { unmount } = render(
      <AiModelSelect {...text} value='m1' onChange={vi.fn()} listed={['m1', 'm2']} fallback={FALLBACK} listedLabel={m => `${m} (recommended)`} />,
    )

    expect(openMenu().getByText('m2 (recommended)')).toBeTruthy()
    unmount()

    render(<AiModelSelect {...text} value='m1' onChange={vi.fn()} listed={['m1', 'm2']} fallback={FALLBACK} />)
    expect(openMenu().getByText('m2')).toBeTruthy()
  })

  it('reports the picked model', () => {
    const onChange = vi.fn()

    render(<AiModelSelect {...text} value='gpt-6-luna' onChange={onChange} listed={[]} fallback={FALLBACK} />)
    fireEvent.click(openMenu().getByText('GPT-6.2 Sol (powerful)'))

    expect(onChange).toHaveBeenCalledWith('gpt-6.2-sol')
  })

  it('renders an empty selection when nothing is saved', () => {
    render(<AiModelSelect {...text} value={undefined} onChange={vi.fn()} listed={[]} fallback={FALLBACK} />)

    expect(screen.getByRole('combobox').textContent).not.toContain('GPT-6')
  })
})
