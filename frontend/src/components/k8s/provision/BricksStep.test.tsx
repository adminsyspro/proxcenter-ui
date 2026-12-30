import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { BricksStep } from './BricksStep'

afterEach(cleanup)

const off = { csi: true, csiStorages: [], csiDefault: '', metallb: false, metallbRange: '' }

describe('BricksStep', () => {
  it('ticks the CSI driver by default and lets MetalLB be ticked, with its range', () => {
    const onChange = vi.fn()
    const { rerender } = renderWithProviders(<BricksStep bricks={off} onChange={onChange} storages={[{ storage: 'local-lvm' }, { storage: 'ceph' }]} vmDatastore="local-lvm" distro="k3s" />)
    expect((screen.getByRole('checkbox', { name: /Proxmox CSI driver/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByLabelText(/Address range/)).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: /MetalLB/ }))
    expect(onChange).toHaveBeenLastCalledWith({ ...off, metallb: true })
    rerender(<BricksStep bricks={{ ...off, metallb: true }} onChange={onChange} storages={[{ storage: 'local-lvm' }, { storage: 'ceph' }]} vmDatastore="local-lvm" distro="k3s" />)
    fireEvent.change(screen.getByLabelText(/Address range/), { target: { value: '10.0.0.200-10.0.0.210' } })
    expect(onChange).toHaveBeenLastCalledWith({ ...off, metallb: true, metallbRange: '10.0.0.200-10.0.0.210' })
    expect(screen.getByText(/ServiceLB and local-path storage are left out/)).toBeTruthy()
  })

  it('says the VMs\' storage is used when none is picked, and unticks the driver', () => {
    const onChange = vi.fn()
    renderWithProviders(<BricksStep bricks={off} onChange={onChange} storages={[{ storage: 'local-lvm' }]} vmDatastore="local-lvm" distro="talos" />)
    expect(screen.getByText(/None picked: the VMs' storage/)).toBeTruthy()
    expect(screen.queryByText(/ServiceLB/)).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: /Proxmox CSI driver/ }))
    expect(onChange).toHaveBeenLastCalledWith({ ...off, csi: false })
  })

  it('shows each storage with its use and free space, as the target step does', () => {
    const GiB = 1024 ** 3
    renderWithProviders(<BricksStep bricks={off} onChange={vi.fn()} storages={[{ storage: 'ceph', total: 100 * GiB, used: 40 * GiB, avail: 60 * GiB }]} vmDatastore="ceph" distro="k3s" />)
    fireEvent.mouseDown(screen.getAllByRole('combobox')[0])
    const option = screen.getByRole('option', { name: /ceph/ })
    expect(option.textContent).toMatch(/60 GiB free/)
    expect(option.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('40')
  })
})
