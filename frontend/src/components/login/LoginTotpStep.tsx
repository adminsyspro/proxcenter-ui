'use client'

import { useCallback, useRef, useState } from 'react'
import type { ClipboardEvent, FormEvent, KeyboardEvent } from 'react'
import {
  Box, Button, CircularProgress, IconButton, Link, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'

import type { LoginTotpStepProps } from './types'

export const TOTP_LENGTH = 6

const RECOVERY_CODE_RE = /^[A-Z2-9]{5}-[A-Z2-9]{5}$/

const onlyDigits = (value: string) => value.replace(/\D/g, '')

// A recovery code is typed or pasted in any case, with or without its dash.
export function normalizeRecoveryCode(value: string): string {
  const chars = value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10)

  return chars.length > 5 ? `${chars.slice(0, 5)}-${chars.slice(5)}` : chars
}

interface DigitsProps {
  disabled: boolean
  invalid: boolean
  onComplete: (code: string) => void
}

// Six boxes, one digit each. Typing moves on, Backspace moves back, a pasted
// or autofilled code spreads over the boxes. The code is sent as soon as the
// sixth digit is in. Remounted (key) after a refused code, so it starts empty.
function TotpDigits({ disabled, invalid, onComplete }: DigitsProps) {
  const t = useTranslations('twoFactor')
  const [digits, setDigits] = useState<string[]>(() => new Array<string>(TOTP_LENGTH).fill(''))
  const inputs = useRef<(HTMLInputElement | null)[]>([])

  const focus = (index: number) => {
    const el = inputs.current[Math.max(0, Math.min(TOTP_LENGTH - 1, index))]

    el?.focus()
    el?.select()
  }

  const fill = useCallback((from: number, typed: string) => {
    const chars = onlyDigits(typed).slice(0, TOTP_LENGTH - from).split('')

    if (chars.length === 0) return
    const next = [...digits]

    chars.forEach((c, i) => { next[from + i] = c })
    setDigits(next)
    const code = next.join('')

    if (code.length === TOTP_LENGTH) {
      inputs.current[TOTP_LENGTH - 1]?.blur()
      onComplete(code)
    } else {
      focus(from + chars.length)
    }
  }, [digits, onComplete])

  const clear = (index: number) => {
    const next = [...digits]

    next[index] = ''
    setDigits(next)
  }

  const onKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault()
      if (digits[index]) clear(index)
      else if (index > 0) { clear(index - 1); focus(index - 1) }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      focus(index - 1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      focus(index + 1)
    }
  }

  const onPaste = (index: number, e: ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault()
    fill(index, e.clipboardData.getData('text'))
  }

  return (
    <Box
      role='group'
      aria-label={t('loginCodeLabel')}
      sx={{ display: 'flex', gap: { xs: 0.75, sm: 1 } }}
    >
      {digits.map((digit, index) => (
        <Box
          key={index}
          component='input'
          ref={(el: HTMLInputElement | null) => { inputs.current[index] = el }}
          value={digit}
          onChange={e => {
            const value = (e.target as HTMLInputElement).value

            // Typing over a filled box without selecting it: keep the new digit only.
            fill(index, digit && value.length === 2 ? value.replace(digit, '') : value)
          }}
          onKeyDown={e => onKeyDown(index, e as KeyboardEvent<HTMLInputElement>)}
          onPaste={e => onPaste(index, e as ClipboardEvent<HTMLInputElement>)}
          onFocus={e => (e.target as HTMLInputElement).select()}
          autoFocus={index === 0}
          disabled={disabled}
          inputMode='numeric'
          pattern='[0-9]*'
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          aria-label={t('loginDigitLabel', { n: index + 1, total: TOTP_LENGTH })}
          aria-invalid={invalid || undefined}
          sx={theme => ({
            flex: 1,
            minWidth: 0,
            height: 60,
            ml: index === TOTP_LENGTH / 2 ? { xs: 1, sm: 2 } : 0,
            p: 0,
            textAlign: 'center',
            fontSize: '1.6rem',
            fontWeight: 600,
            fontFamily: 'inherit',
            fontVariantNumeric: 'tabular-nums',
            color: 'text.primary',
            caretColor: theme.palette.primary.main,
            backgroundColor: 'rgba(231, 234, 243, 0.04)',
            border: '1px solid',
            borderColor: invalid ? 'error.main' : digit ? 'rgba(231, 234, 243, 0.45)' : 'rgba(231, 234, 243, 0.23)',
            borderRadius: `${theme.shape.borderRadius}px`,
            outline: 'none',
            transition: 'border-color 0.15s, box-shadow 0.15s',
            '&:hover:not(:disabled)': { borderColor: invalid ? 'error.main' : 'rgba(231, 234, 243, 0.6)' },
            '&:focus': {
              borderColor: invalid ? 'error.main' : 'primary.main',
              boxShadow: `inset 0 0 0 1px ${invalid ? theme.palette.error.main : theme.palette.primary.main}`,
            },
            '&:disabled': { opacity: 0.5 },
          })}
        />
      ))}
    </Box>
  )
}

export default function LoginTotpStep({ account, attempt, loading, error, onSubmit, onBack, onSwitchMode }: LoginTotpStepProps) {
  const t = useTranslations('twoFactor')
  const [useRecovery, setUseRecovery] = useState(false)
  const [recoveryCode, setRecoveryCode] = useState('')

  const recoveryValid = RECOVERY_CODE_RE.test(recoveryCode)

  const submitRecovery = (e: FormEvent) => {
    e.preventDefault()
    if (recoveryValid && !loading) onSubmit(recoveryCode)
  }

  const onDigitsComplete = useCallback((code: string) => {
    if (!loading) onSubmit(code)
  }, [loading, onSubmit])

  return (
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 3, ml: -1 }}>
        <Tooltip title={t('loginBack')}>
          <span>
            <IconButton size='small' onClick={onBack} disabled={loading} aria-label={t('loginBack')}>
              <i className='ri-arrow-left-line' />
            </IconButton>
          </span>
        </Tooltip>
        <Typography variant='body2' sx={{ opacity: 0.75, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {account}
        </Typography>
      </Box>

      <Typography variant='h6' component='h1' sx={{ fontWeight: 600, fontSize: '1.2rem', mb: 1 }}>
        {t('loginStepTitle')}
      </Typography>
      <Typography variant='body2' sx={{ opacity: 0.7, mb: 3, lineHeight: 1.5 }}>
        {useRecovery ? t('loginRecoveryDesc') : t('loginStepDesc')}
      </Typography>

      {useRecovery ? (
        <Box component='form' onSubmit={submitRecovery} noValidate>
          <TextField
            fullWidth
            autoFocus
            label={t('loginRecoveryLabel')}
            value={recoveryCode}
            onChange={e => setRecoveryCode(normalizeRecoveryCode(e.target.value))}
            placeholder='XXXXX-XXXXX'
            disabled={loading}
            error={!!error}
            slotProps={{ htmlInput: {
              autoComplete: 'off',
              autoCapitalize: 'characters',
              spellCheck: false,
              maxLength: 11,
              style: { letterSpacing: '0.15em', fontVariantNumeric: 'tabular-nums' },
            } }}
          />
          {error && (
            <Typography role='alert' variant='body2' sx={{ color: 'error.main', mt: 1.5 }}>
              {error}
            </Typography>
          )}
          <Button
            fullWidth
            type='submit'
            variant='contained'
            size='large'
            disabled={!recoveryValid || loading}
            sx={{ py: 1.5, fontWeight: 600, mt: 3 }}
          >
            {loading ? <CircularProgress size={20} color='inherit' /> : t('wizardVerify')}
          </Button>
        </Box>
      ) : (
        <Box>
          <TotpDigits key={attempt} disabled={loading} invalid={!!error} onComplete={onDigitsComplete} />
          <Box sx={{ minHeight: 28, mt: 1.5, display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
            {loading ? (
              <CircularProgress size={18} aria-label={t('loginVerifying')} />
            ) : error ? (
              <Typography role='alert' variant='body2' sx={{ color: 'error.main', textAlign: 'center' }}>
                {error}
              </Typography>
            ) : null}
          </Box>
        </Box>
      )}

      <Box sx={{ mt: 3, textAlign: 'center' }}>
        <Link
          component='button'
          type='button'
          variant='body2'
          underline='hover'
          disabled={loading}
          onClick={() => { setUseRecovery(v => !v); onSwitchMode() }}
          sx={{ color: 'text.secondary', '&:hover': { color: 'text.primary' } }}
        >
          {useRecovery ? t('loginUseApp') : t('loginUseRecovery')}
        </Link>
      </Box>
    </Box>
  )
}
