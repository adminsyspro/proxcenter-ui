/**
 * The second factor is asked inside the login card: six boxes for the
 * authenticator code, sent on the sixth digit, or a recovery code field.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent } from '@testing-library/react'

import { renderWithProviders, screen, userEvent } from '@/__tests__/setup/renderWithProviders'

import LoginTotpStep, { normalizeRecoveryCode } from './LoginTotpStep'

afterEach(() => cleanup())

function step(props: Partial<Parameters<typeof LoginTotpStep>[0]> = {}) {
  const handlers = { onSubmit: vi.fn(), onBack: vi.fn(), onSwitchMode: vi.fn() }
  const all = { account: 'jane@lab.local', attempt: 0, loading: false, error: '', ...handlers, ...props }
  const view = renderWithProviders(<LoginTotpStep {...all} />)

  return { ...handlers, view, all }
}

const box = (n: number) => screen.getByLabelText(`Digit ${n} of 6`)

describe('LoginTotpStep', () => {
  it('shows the account and sends the code on the sixth digit', async () => {
    const { onSubmit } = step()
    expect(screen.getByText('jane@lab.local')).toBeInTheDocument()
    expect(box(1)).toHaveFocus()

    await userEvent.keyboard('12345')
    expect(box(6)).toHaveFocus()
    expect(onSubmit).not.toHaveBeenCalled()

    await userEvent.keyboard('6')
    expect(onSubmit).toHaveBeenCalledWith('123456')
  })

  it('spreads a pasted code over the boxes, digits only', async () => {
    const { onSubmit } = step()
    fireEvent.paste(box(1), { clipboardData: { getData: () => ' 654 321 ' } })
    expect(onSubmit).toHaveBeenCalledWith('654321')
    expect(box(4)).toHaveValue('3')
  })

  it('takes an autofilled code typed into the first box at once', () => {
    const { onSubmit } = step()
    fireEvent.change(box(1), { target: { value: '987654' } })
    expect(onSubmit).toHaveBeenCalledWith('987654')
  })

  it('ignores letters and steps back on Backspace', async () => {
    const { onSubmit } = step()
    await userEvent.keyboard('1a2')
    expect(box(1)).toHaveValue('1')
    expect(box(2)).toHaveValue('2')
    expect(box(3)).toHaveFocus()

    await userEvent.keyboard('{Backspace}')
    expect(box(2)).toHaveValue('')
    expect(box(2)).toHaveFocus()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('replaces a filled box when typed over', async () => {
    step()
    await userEvent.keyboard('12')
    await userEvent.click(box(1))
    await userEvent.keyboard('7')
    expect(box(1)).toHaveValue('7')
    expect(box(2)).toHaveFocus()
  })

  it('moves with the arrow keys', async () => {
    step()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    expect(box(3)).toHaveFocus()
    await userEvent.keyboard('{ArrowLeft}')
    expect(box(2)).toHaveFocus()
  })

  it('shows a refused code and starts empty on the next attempt', async () => {
    const { view, all } = step()
    await userEvent.keyboard('111111')
    view.rerender(<LoginTotpStep {...all} attempt={1} error='Invalid code, try again' />)

    expect(screen.getByRole('alert')).toHaveTextContent('Invalid code, try again')
    expect(box(1)).toHaveValue('')
    expect(box(1)).toHaveFocus()
    expect(box(1)).toHaveAttribute('aria-invalid', 'true')
  })

  it('does not send while a code is being checked', async () => {
    const { onSubmit } = step({ loading: true })
    expect(box(1)).toBeDisabled()
    fireEvent.change(box(1), { target: { value: '123456' } })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('takes a recovery code in any case and sends it formatted', async () => {
    const { onSubmit, onSwitchMode } = step()
    await userEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    expect(onSwitchMode).toHaveBeenCalled()

    const field = screen.getByLabelText('Recovery code')
    const verify = screen.getByRole('button', { name: 'Verify' })
    await userEvent.type(field, 'y4gqt')
    expect(verify).toBeDisabled()

    await userEvent.type(field, '8tt5q')
    expect(field).toHaveValue('Y4GQT-8TT5Q')
    await userEvent.click(verify)
    expect(onSubmit).toHaveBeenCalledWith('Y4GQT-8TT5Q')

    await userEvent.click(screen.getByRole('button', { name: 'Use the authenticator app' }))
    expect(box(1)).toBeInTheDocument()
  })

  it('goes back to the password step', async () => {
    const { onBack } = step()
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onBack).toHaveBeenCalled()
  })
})

describe('normalizeRecoveryCode', () => {
  it('upper-cases, drops stray characters and puts the dash back', () => {
    expect(normalizeRecoveryCode('abcde')).toBe('ABCDE')
    expect(normalizeRecoveryCode('abcde2')).toBe('ABCDE-2')
    expect(normalizeRecoveryCode(' ab cd e-23 45 6 ')).toBe('ABCDE-23456')
    expect(normalizeRecoveryCode('ABCDE-234567')).toBe('ABCDE-23456')
  })
})
