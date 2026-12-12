import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { useState } from 'react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { ValuesEditor } from './ValuesEditor'

afterEach(() => cleanup())

const DEFAULTS = '# Grafana\nreplicas: 1\nservice:\n  type: ClusterIP\n'

function Harness({ initial, defaults, onChange }: { initial: string; defaults: string; onChange?: (v: string) => void }) {
  const [value, setValue] = useState(initial)
  return <ValuesEditor value={value} defaults={defaults} onChange={v => { setValue(v); onChange?.(v) }} />
}
const field = () => screen.getByRole('textbox', { name: 'Values (YAML)' }) as HTMLTextAreaElement

describe('ValuesEditor', () => {
  it('shows the YAML error with its line, and still hands the text over', () => {
    const onChange = vi.fn()
    renderWithProviders(<Harness initial={DEFAULTS} defaults={DEFAULTS} onChange={onChange} />)
    expect(field().style.fontFamily || getComputedStyle(field()).fontFamily).toMatch(/monospace/)
    fireEvent.change(field(), { target: { value: 'replicas: 1\nservice: [\n' } })
    expect(onChange).toHaveBeenLastCalledWith('replicas: 1\nservice: [\n')
    expect(screen.getByText(/Invalid YAML at line \d+/)).toBeTruthy()
    fireEvent.change(field(), { target: { value: 'replicas: 2\n' } })
    expect(screen.queryByText(/Invalid YAML/)).toBeNull()
  })

  it('resets to the defaults', () => {
    const onChange = vi.fn()
    renderWithProviders(<Harness initial={'replicas: 3\n'} defaults={DEFAULTS} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(onChange).toHaveBeenLastCalledWith(DEFAULTS)
    expect(field().value).toBe(DEFAULTS)
  })

  it('shows the differences with the defaults on demand', () => {
    renderWithProviders(<Harness initial={DEFAULTS.replace('replicas: 1', 'replicas: 3')} defaults={DEFAULTS} />)
    expect(screen.queryByText('1 line differs.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Differences' }))
    expect(screen.getByText('1 line differs.')).toBeTruthy()
    expect(screen.getByText('replicas: 3')).toBeTruthy()
    expect(screen.getByText('Default values')).toBeTruthy()
  })

  it('says so when the chart has no default values', () => {
    renderWithProviders(<Harness initial="" defaults="" />)
    expect(field().value).toBe('')
    expect(screen.getByText('This chart offers no default values.')).toBeTruthy()
  })

  it('shows the check its host made instead of parsing again', () => {
    renderWithProviders(<ValuesEditor value={'a: 1\n'} defaults="" problem={{ line: 7, reason: 'bad indent' }} onChange={() => {}} />)
    expect(screen.getByText('Invalid YAML at line 7: bad indent')).toBeTruthy()
    cleanup()
    renderWithProviders(<ValuesEditor value={'a: ['} defaults="a: 1\n" problem={null} onChange={() => {}} />)
    expect(screen.queryByText(/Invalid YAML/)).toBeNull()
  })

  it('says the values must be a mapping', () => {
    renderWithProviders(<ValuesEditor value={'- 1\n'} defaults="a: 1\n" onChange={() => {}} />)
    expect(screen.getByText('The values must be a mapping (key: value).')).toBeTruthy()
  })

  it('locks the field when disabled', () => {
    renderWithProviders(<ValuesEditor value={DEFAULTS} defaults={DEFAULTS} onChange={() => {}} disabled />)
    expect(field().disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
