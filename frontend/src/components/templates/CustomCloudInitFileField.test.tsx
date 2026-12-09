import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen, userEvent } from '@/__tests__/setup/renderWithProviders'

import type { CustomFileSlot } from '@/lib/templates/cloudInitCustomFile'
import CustomCloudInitFileField from './CustomCloudInitFileField'

afterEach(cleanup)

function Harness({ initial = '', available = null, loading = false, onChange = () => {} }: {
  initial?: string
  available?: string[] | null
  loading?: boolean
  onChange?: (file: string, slot: CustomFileSlot) => void
}) {
  const [file, setFile] = useState(initial)
  const [slot, setSlot] = useState<CustomFileSlot>('vendor')
  return (
    <CustomCloudInitFileField
      file={file}
      slot={slot}
      available={available}
      loading={loading}
      onChange={(f, s) => { setFile(f); setSlot(s); onChange(f, s) }}
    />
  )
}

const fileInput = () => screen.getByRole('combobox', { name: 'Custom cloud-init file' })
const slotSelect = () => screen.getByRole('combobox', { name: 'Use of the file' })

describe('CustomCloudInitFileField (roadmap#289)', () => {
  it('shows the help and keeps the slot disabled while no file is set', () => {
    renderWithProviders(<Harness />)
    expect(screen.getByText(/ProxCenter does not write it/)).toBeInTheDocument()
    expect(slotSelect()).toHaveAttribute('aria-disabled', 'true')
  })

  it('flags a value that is not storage:snippets/file', async () => {
    renderWithProviders(<Harness />)
    await userEvent.type(fileInput(), 'local:iso/base.yaml')
    expect(screen.getByText(/Expected storage:snippets\/file/)).toBeInTheDocument()
    expect(fileInput()).toHaveAttribute('aria-invalid', 'true')
  })

  it('flags a file missing from the snippets of the node, not while they load', () => {
    const view = renderWithProviders(<Harness initial="local:snippets/gone.yaml" available={['local:snippets/base.yaml']} />)
    expect(screen.getByText(/not on the target node/)).toBeInTheDocument()
    view.unmount()
    renderWithProviders(<Harness initial="local:snippets/gone.yaml" available={[]} loading />)
    expect(screen.queryByText(/not on the target node/)).toBeNull()
  })

  it('says when the node has no snippet at all, and stays quiet when the list is unknown', () => {
    const view = renderWithProviders(<Harness available={[]} />)
    expect(screen.getByText('No snippet file on this node.')).toBeInTheDocument()
    view.unmount()
    renderWithProviders(<Harness initial="other:snippets/x.yaml" available={null} />)
    expect(screen.queryByText(/not on the target node/)).toBeNull()
    expect(fileInput()).not.toHaveAttribute('aria-invalid', 'true')
  })

  it('offers the files of the node and reports the chosen file and slot', async () => {
    const onChange = vi.fn()
    renderWithProviders(<Harness available={['local:snippets/base.yaml', 'local:snippets/edr.yaml']} onChange={onChange} />)
    await userEvent.click(fileInput())
    await userEvent.click(await screen.findByRole('option', { name: 'local:snippets/edr.yaml' }))
    expect(onChange).toHaveBeenLastCalledWith('local:snippets/edr.yaml', 'vendor')
    expect(slotSelect()).not.toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(slotSelect())
    await userEvent.click(await screen.findByRole('option', { name: 'Replaces the generated settings' }))
    expect(onChange).toHaveBeenLastCalledWith('local:snippets/edr.yaml', 'user')
  })
})
