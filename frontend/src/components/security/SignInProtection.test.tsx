import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, userEvent, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import { AccountLockCell, SignInProtectionButton, useAccountLocks } from './SignInProtection'

const showToastMock = vi.fn()
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({ showToast: showToastMock }) }))

const LOCKS = '*/api/v1/compliance/login-lockouts'
const POLICIES = '*/api/v1/compliance/policies'
const LOCK = { kind: 'account', key: 'jean@exemple.fr', lockedUntil: '2026-12-14T14:32:00.000Z', failedCount: 5 }

afterEach(() => {
  cleanup()
  showToastMock.mockReset()
})

describe('AccountLockCell', () => {
  it('shows until when the account is locked and lifts the lock of that account only', async () => {
    const onUnlocked = vi.fn()
    let asked: string | null = null
    server.use(http.delete(LOCKS, ({ request }) => {
      asked = new URL(request.url).search
      return HttpResponse.json({ data: { kind: 'account', key: LOCK.key } })
    }))
    renderWithProviders(<AccountLockCell lock={LOCK} onUnlocked={onUnlocked} />)
    expect(screen.getByText(/^Locked until /)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1))
    expect(asked).toBe('?kind=account&key=jean%40exemple.fr')
    expect(showToastMock).toHaveBeenCalledWith('jean@exemple.fr can sign in again', 'success')
  })

  it('treats a lock that expired in the meantime as lifted', async () => {
    const onUnlocked = vi.fn()
    server.use(http.delete(LOCKS, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })))
    renderWithProviders(<AccountLockCell lock={LOCK} onUnlocked={onUnlocked} />)
    await userEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1))
  })

  it('says why when the unlock is refused, and leaves the row as it is', async () => {
    const onUnlocked = vi.fn()
    server.use(http.delete(LOCKS, () => HttpResponse.json({ error: 'Forbidden' }, { status: 403 })))
    renderWithProviders(<AccountLockCell lock={LOCK} onUnlocked={onUnlocked} />)
    await userEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith('Could not unlock: Forbidden', 'error'))
    expect(onUnlocked).not.toHaveBeenCalled()
  })
})

describe('useAccountLocks', () => {
  function Probe({ enabled }: { enabled: boolean }) {
    const { locks } = useAccountLocks(enabled)

    return <span data-testid='keys'>{[...locks.keys()].join(',') || 'none'}</span>
  }

  it('keeps the account locks, by lower-cased identifier, and drops the IP and second factor ones', async () => {
    server.use(http.get(LOCKS, () => HttpResponse.json({ data: [
      { ...LOCK, key: 'Jean@Exemple.fr' },
      { kind: 'ip', key: '10.0.0.7', lockedUntil: LOCK.lockedUntil },
      { kind: 'totp', key: 'user-1', lockedUntil: LOCK.lockedUntil },
    ] })))
    renderWithProviders(<Probe enabled />)
    await waitFor(() => expect(screen.getByTestId('keys')).toHaveTextContent('jean@exemple.fr'))
  })

  it('asks nothing when the caller cannot manage the lockout', async () => {
    let calls = 0
    server.use(http.get(LOCKS, () => { calls += 1; return HttpResponse.json({ data: [LOCK] }) }))
    renderWithProviders(<Probe enabled={false} />)
    await new Promise(r => setTimeout(r, 50))
    expect(calls).toBe(0)
    expect(screen.getByTestId('keys')).toHaveTextContent('none')
  })
})

describe('SignInProtectionButton', () => {
  const policies = (extra: Record<string, unknown> = {}) => ({ data: { login_max_failed_attempts: 5, login_lockout_duration_minutes: 15, password_min_length: 8, ...extra } })

  it('shows the current thresholds and saves only those two fields', async () => {
    let saved: unknown = null
    server.use(
      http.get(POLICIES, () => HttpResponse.json(policies())),
      http.put(POLICIES, async ({ request }) => { saved = await request.json(); return HttpResponse.json(policies()) }),
    )
    renderWithProviders(<SignInProtectionButton />)
    await userEvent.click(screen.getByRole('button', { name: 'Sign-in protection' }))
    const attempts = await screen.findByLabelText('Failed attempts before lockout')
    expect(attempts).toHaveValue(5)
    expect(screen.getByLabelText('Lockout duration (minutes)')).toHaveValue(15)
    await userEvent.clear(attempts)
    await userEvent.type(attempts, '8')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toEqual({ login_max_failed_attempts: 8, login_lockout_duration_minutes: 15 }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(showToastMock).toHaveBeenCalledWith('Sign-in protection saved', 'success')
  })

  it('warns that passwords can be tried without limit when the lockout is set to 0', async () => {
    server.use(http.get(POLICIES, () => HttpResponse.json(policies({ login_max_failed_attempts: 0 }))))
    renderWithProviders(<SignInProtectionButton />)
    await userEvent.click(screen.getByRole('button', { name: 'Sign-in protection' }))
    expect(await screen.findByText(/passwords can be tried without limit/)).toBeInTheDocument()
  })

  it('keeps the dialog open with the reason when the save is refused', async () => {
    server.use(
      http.get(POLICIES, () => HttpResponse.json(policies())),
      http.put(POLICIES, () => HttpResponse.json({ error: 'Forbidden' }, { status: 403 })),
    )
    renderWithProviders(<SignInProtectionButton />)
    await userEvent.click(screen.getByRole('button', { name: 'Sign-in protection' }))
    await screen.findByLabelText('Failed attempts before lockout')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Could not save: Forbidden')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('says so when the current settings cannot be read', async () => {
    server.use(http.get(POLICIES, () => HttpResponse.json({ error: 'boom' }, { status: 500 })))
    renderWithProviders(<SignInProtectionButton />)
    await userEvent.click(screen.getByRole('button', { name: 'Sign-in protection' }))
    expect(await screen.findByText('Could not read the current settings: boom')).toBeInTheDocument()
  })
})
