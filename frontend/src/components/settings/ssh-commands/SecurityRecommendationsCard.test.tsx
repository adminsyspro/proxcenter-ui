/**
 * The sudoers recommendations of Settings > SSH Commands: the profiles picked
 * shape the generated file, and the card says which rules stay root
 * equivalent, which a stolen key could still misuse, and where the sFlow rule
 * is pinned.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { FRONTEND_SUDO_RULES, pinSFlowCollector } from '@/lib/ssh/sudo'

const swr = vi.hoisted(() => ({ data: undefined as unknown }))
const clipboard = vi.hoisted(() => ({ copy: vi.fn(async (_text: string) => true) }))

vi.mock('@/lib/clipboard', () => ({ copyToClipboard: clipboard.copy }))

vi.mock('swr', async importOriginal => ({
  ...(await importOriginal<typeof import('swr')>()),
  default: () => ({ data: swr.data }),
}))

import SecurityRecommendationsCard from './SecurityRecommendationsCard'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  clipboard.copy.mockReset()
  clipboard.copy.mockResolvedValue(true)
})

// The steps sit in collapsed accordions, whose content has no accessible name.
const expandSteps = () => {
  for (const summary of screen.getAllByRole('button', { expanded: false })) fireEvent.click(summary)
}

const ROOT_RULE = { id: 'sr-conf-tee', profile: 'site-recovery', path: '/usr/bin/tee', args: '^x$', usedBy: 'Replication', rootEquivalent: true, why: 'Writes a guest configuration as root.' }

describe('SecurityRecommendationsCard', () => {
  it('warns about the open sFlow rule and the root-equivalent ones while no collector is saved', () => {
    swr.data = { rules: [...FRONTEND_SUDO_RULES, ROOT_RULE], orchestratorAvailable: true, sflowCollector: null }
    renderWithProviders(<SecurityRecommendationsCard />)

    expect(screen.getByText(/stay equivalent to root/)).toBeTruthy()
    expect(screen.getByText(/Writes a guest configuration as root/)).toBeTruthy()
    expect(screen.getByText(/a stolen key could still misuse them/)).toBeTruthy()
    expect(screen.queryByText(/the sFlow rule only lets the nodes send to/)).toBeNull()
  })

  it('names the pinned collector and drops the sFlow warning once a collector is saved', () => {
    swr.data = { rules: pinSFlowCollector(FRONTEND_SUDO_RULES, '10.42.0.250:6343'), orchestratorAvailable: false, sflowCollector: '10.42.0.250:6343' }
    renderWithProviders(<SecurityRecommendationsCard />)

    expect(screen.getByText(/only lets the nodes send to 10\.42\.0\.250:6343/)).toBeTruthy()
    expect(screen.queryByText(/a stolen key could still misuse them/)).toBeNull()
    expect(screen.getByText(/proxcenter ALL=\(root\) NOPASSWD: PXC_NODE_OPS/)).toBeTruthy()
  })

  it('warns that the migrations profile grants everything when it is picked', () => {
    swr.data = { rules: FRONTEND_SUDO_RULES, orchestratorAvailable: true, sflowCollector: null }
    renderWithProviders(<SecurityRecommendationsCard />)
    fireEvent.click(screen.getByLabelText('Migrations'))

    expect(screen.getAllByText(/NOPASSWD: ALL/).length).toBeGreaterThan(0)
  })

  it('copies the setup script, the template and the install command, then clears the note', async () => {
    vi.useFakeTimers()
    swr.data = { rules: FRONTEND_SUDO_RULES, orchestratorAvailable: true, sflowCollector: null }
    renderWithProviders(<SecurityRecommendationsCard />)
    expandSteps()

    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Copy' })[0]) })
    expect(clipboard.copy).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Copied to clipboard')).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy sudoers template' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy install command' })) })
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Copy' })[1]) })
    expect(clipboard.copy).toHaveBeenCalledTimes(4)
    expect(clipboard.copy.mock.calls[1][0]).toContain('PXC_NODE_OPS')
    expect(clipboard.copy.mock.calls[2][0]).toContain('visudo')
    expect(clipboard.copy.mock.calls[3][0]).toBe(clipboard.copy.mock.calls[1][0])

    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(screen.queryByText('Copied to clipboard')).toBeNull()
  })

  it('says when the clipboard refused the copy', async () => {
    clipboard.copy.mockResolvedValue(false)
    swr.data = { rules: FRONTEND_SUDO_RULES, orchestratorAvailable: true, sflowCollector: null }
    renderWithProviders(<SecurityRecommendationsCard />)
    expandSteps()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy sudoers template' })) })

    expect(screen.getByText('Could not copy to clipboard.')).toBeTruthy()
    expect(screen.queryByText('Copied to clipboard')).toBeNull()
  })

  it('offers nothing to copy once every profile is unticked', () => {
    swr.data = { rules: FRONTEND_SUDO_RULES, orchestratorAvailable: true, sflowCollector: '10.42.0.250:6343' }
    renderWithProviders(<SecurityRecommendationsCard />)
    expandSteps()

    fireEvent.click(screen.getByLabelText('Node operations'))
    fireEvent.click(screen.getByLabelText('Site Recovery'))

    expect((screen.getByRole('button', { name: 'Copy sudoers template' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Copy install command' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByText(/only lets the nodes send to/)).toBeNull()
  })

  it('waits for the rules before building a template', () => {
    swr.data = undefined
    renderWithProviders(<SecurityRecommendationsCard />)
    expandSteps()

    expect((screen.getByRole('button', { name: 'Copy sudoers template' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
