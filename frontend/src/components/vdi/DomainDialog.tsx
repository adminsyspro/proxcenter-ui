'use client'

import { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material'

import { busySx, CheckList, signalSx, type CheckChoice } from './PortalFields'
import { domainFailureText, type VdiDomainReport, type VdiDomainRow } from './types'

/** `pools`: names of those in the way. `fields`: those the API does not take. */
export type DomainRefusal = { code: string; pools?: string[]; fields?: string[] }
export type DomainTestResult = { ok: true; report: VdiDomainReport } | ({ ok: false } & DomainRefusal)

/** What a test takes; `id` and an empty password: with the stored one. */
export interface DomainTestBody {
  id?: string
  dnsName: string
  controllers: string[]
  caPem: string | null
  bindUser: string
  bindPassword: string
  computersOu: string
  netbiosName: string
}

/** `tenantIds` for a new domain; the loans of another one as what is added and what ends. */
export type DomainBody = Partial<Omit<DomainTestBody, 'id'> & { name: string; tenantIds: string[]; lendTo: string[]; withdrawFrom: string[] }>

interface Props {
  open: boolean
  /** Null to describe a new one. */
  domain: VdiDomainRow | null
  tenants: CheckChoice[]
  tenantsMissing: 'loading' | 'error' | null
  onClose: () => void
  /** Resolves to why it was refused, or null once saved. */
  onSave: (body: DomainBody) => Promise<DomainRefusal | null>
  onTest: (body: DomainTestBody) => Promise<DomainTestResult>
}

const FIELDS = ['name', 'dnsName', 'controllers', 'caPem', 'computersOu', 'bindUser', 'bindPassword', 'netbiosName'] as const
type Field = (typeof FIELDS)[number]
type Values = Record<Field, string>

const EMPTY: Values = { name: '', dnsName: '', controllers: '', caPem: '', computersOu: '', bindUser: '', bindPassword: '', netbiosName: '' }

/** The password is not in what the server gives, so it is always empty here. */
const valuesOf = (d: VdiDomainRow): Values => ({
  name: d.name, dnsName: d.dnsName, controllers: d.controllers.join('\n'), caPem: d.caPem ?? '', computersOu: d.computersOu, bindUser: d.bindUser,
  bindPassword: '', netbiosName: d.netbiosName,
})

const controllersOf = (text: string) => [...new Set(text.toLowerCase().split(/[\s,;]+/).filter(Boolean))]
const pemOf = (text: string | null) => (text ?? '').replace(/\r\n/g, '\n').trim() || null

/** The refusals that are about one field. */
const FIELD_OF: Record<string, Field> = { name_taken: 'name', password_required: 'bindPassword', ou_outside_domain: 'computersOu' }

const needsMore = (v: Values, fields: readonly Field[]) => fields.some(f => v[f].trim() === '')

/** Describe an Active Directory (roadmap#285), try it as it is typed, and lend it to tenants. */
export default function DomainDialog({ open, domain, tenants, tenantsMissing, onClose, onSave, onTest }: Props) {
  const t = useTranslations('vdi')
  const [values, setValues] = useState<Values>(EMPTY)
  const [tenantIds, setTenantIds] = useState<string[]>([])
  const [refusal, setRefusal] = useState<(DomainRefusal & { by: 'save' | 'test' }) | null>(null)
  /** Fields refused as they are, until they change. */
  const [wrong, setWrong] = useState<Field[]>([])
  const [report, setReport] = useState<VdiDomainReport | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  /** The server wants the password though nothing here says why. */
  const [passwordAsked, setPasswordAsked] = useState(false)
  const inputs = useRef<Partial<Record<Field, HTMLInputElement | null>>>({})
  const alert = useRef<HTMLDivElement>(null)
  /** The NetBIOS name came from the test, not from the user. */
  const filledIn = useRef(false)
  /** The answer to a test of other values, or for a dialog closed, is dropped. */
  const testTurn = useRef(0)

  const dropTest = () => {
    testTurn.current++
    setTesting(false)
    setReport(null)
    setRefusal(r => (r?.by === 'test' ? null : r))
  }

  useEffect(() => {
    if (!open) return
    setValues(domain ? valuesOf(domain) : EMPTY)
    setTenantIds(domain?.tenants.map(x => x.id) ?? [])
    setRefusal(null)
    setWrong([])
    setReport(null)
    setTesting(false)
    setSaving(false)
    setPasswordAsked(false)
    filledIn.current = false

    return () => { testTurn.current++ }
    // The list is read again after each change: what is typed stays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, domain?.id])

  // The top of a long form may be out of sight.
  useEffect(() => { if (refusal?.by === 'save' && wrong.length === 0) alert.current?.scrollIntoView?.({ block: 'nearest' }) }, [refusal, wrong])

  const set = (field: Field, value: string) => {
    const forget = field === 'dnsName' && filledIn.current
    setValues(v => ({ ...v, [field]: value, ...(forget && { netbiosName: '' }) }))
    setWrong(w => w.filter(f => f !== field))
    if (field === 'netbiosName' || field === 'dnsName') filledIn.current = false
    if (field !== 'name') dropTest()
  }

  const controllers = controllersOf(values.controllers)
  const caPem = pemOf(values.caPem)
  const bindUser = values.bindUser.trim()
  /** The rule of the server (reachChanged in lib/vdi/domains.ts): the stored password goes nowhere else than where it was typed for. */
  const passwordAgain = !!domain && (controllers.join() !== domain.controllers.join() || caPem !== pemOf(domain.caPem) || bindUser !== domain.bindUser)
  const passwordMissing = values.bindPassword === '' && (!domain || passwordAgain)

  const mark = (fields: Field[]) => {
    setWrong(fields)
    const first = FIELDS.find(f => fields.includes(f))
    if (first) inputs.current[first]?.focus()
  }
  const refuse = (r: DomainRefusal, by: 'save' | 'test') => {
    setRefusal({ code: r.code, pools: r.pools, by })
    if (r.code === 'password_required') setPasswordAsked(true)
    mark(r.fields ? FIELDS.filter(f => r.fields!.includes(f)) : FIELD_OF[r.code] ? [FIELD_OF[r.code]] : [])
  }

  const connection = {
    dnsName: values.dnsName.trim().toLowerCase(), controllers, caPem, bindUser, bindPassword: values.bindPassword, computersOu: values.computersOu.trim(),
    netbiosName: values.netbiosName.trim(),
  }

  const test = async () => {
    if (testing) return
    if (passwordMissing) return mark(['bindPassword'])
    dropTest()
    const mine = testTurn.current
    setTesting(true)
    const r = await onTest({ ...(domain && { id: domain.id }), ...connection })
    if (mine !== testTurn.current) return
    setTesting(false)
    if (r.ok === false) return refuse(r, 'test')
    setReport(r.report)
    const { names } = r.report
    if (names && names.dnsName === connection.dnsName && !connection.netbiosName) {
      filledIn.current = true
      setValues(v => ({ ...v, netbiosName: names.netbiosName }))
      setWrong(w => w.filter(f => f !== 'netbiosName'))
    }
  }

  const changes = (): DomainBody => {
    const all = { name: values.name.trim(), ...connection }
    if (!domain) return { ...all, tenantIds }
    const { bindPassword, ...rest } = all
    const stored = { ...domain, caPem: pemOf(domain.caPem) }
    const lent = domain.tenants.map(x => x.id)
    const lendTo = tenantIds.filter(id => !lent.includes(id))
    const withdrawFrom = lent.filter(id => !tenantIds.includes(id))
    return {
      ...Object.fromEntries(Object.entries(rest).filter(([key, value]) => String(value) !== String(stored[key as keyof typeof rest]))),
      ...(bindPassword && { bindPassword }),
      ...(lendTo.length > 0 && { lendTo }),
      ...(withdrawFrom.length > 0 && { withdrawFrom }),
    }
  }

  const save = async () => {
    if (saving) return
    if (passwordMissing) return mark(['bindPassword'])
    setSaving(true)
    setRefusal(null)
    const refused = await onSave(changes())
    setSaving(false)
    if (refused) refuse(refused, 'save')
    else onClose()
  }

  /** Not while it is saved: a refusal has to be seen. */
  const close = () => { if (!saving) onClose() }

  const refusalText = ({ code, pools }: DomainRefusal) => (t.has(`domains.errors.${code}` as any)
    ? t(`domains.errors.${code}` as any, { pools: (pools ?? []).join(', ') })
    : domainFailureText(t as any, code))

  const field = (key: Field, help?: string, more: Partial<React.ComponentProps<typeof TextField>> = {}) => (
    <TextField
      size='small' fullWidth label={t(`domains.${key}`)} value={values[key]} onChange={e => set(key, e.target.value)}
      error={wrong.includes(key)} helperText={wrong.includes(key) && key !== 'bindPassword' ? t(`domains.invalid.${key}`) : help}
      inputRef={(el: HTMLInputElement | null) => { inputs.current[key] = el }}
      slotProps={{ htmlInput: { spellCheck: false, autoComplete: 'off' } }}
      {...more}
    />
  )

  const choices = [...tenants, ...(domain?.tenants ?? []).filter(x => !tenants.some(c => c.id === x.id)).map(x => ({ id: x.id, label: x.name }))]
  // They are tried in order, up to the one that lets the service account in.
  const answered = report?.controller ? controllers.indexOf(report.controller) : -1
  const testedWith = report?.controller && [
    t('domains.testedWith', { controller: report.controller }),
    answered > 0 && t('domains.signInFailed', { names: controllers.slice(0, answered).join(', ') }),
    answered >= 0 && answered < controllers.length - 1 && t('domains.notTried', { names: controllers.slice(answered + 1).join(', ') }),
  ].filter(Boolean).join(' ')
  /** The stored account was refused as the desktops and the users use it, not another password nor another domain. */
  const storedRefused = !!domain && !passwordAgain && values.bindPassword === '' && connection.dnsName === domain.dnsName && connection.computersOu === domain.computersOu
    && report?.steps.some(s => s.step === 'sign_in' && s.code === 'ad_bind_refused')

  return (
    <Dialog open={open} onClose={close} maxWidth='sm' fullWidth>
      <DialogTitle>{domain ? t('domains.editTitle', { name: domain.name }) : t('domains.createTitle')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={4}>
          {refusal?.by === 'save' && <Alert severity='error' ref={alert} sx={{ overflowWrap: 'anywhere' }}>{refusalText(refusal)}</Alert>}

          {field('name', t('domains.nameHelp'))}
          {field('dnsName', t('domains.dnsNameHelp'))}
          {field('controllers', t('domains.controllersHelp'), { multiline: true, minRows: 2, maxRows: 5 })}
          {field('caPem', t('domains.caPemHelp'), {
            multiline: true, minRows: 2, maxRows: 5, placeholder: '-----BEGIN CERTIFICATE-----', sx: { '& textarea': { fontFamily: 'monospace', fontSize: '0.75rem' } },
          })}
          {field('computersOu', t('domains.computersOuHelp'))}
          {field('bindUser', t('domains.bindUserHelp'))}
          {field('bindPassword', domain ? t(passwordAgain || passwordAsked ? 'domains.passwordAgain' : 'domains.passwordKept') : undefined, {
            type: 'password', slotProps: { htmlInput: { autoComplete: 'new-password' } },
          })}

          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 3 }}>
              <Button
                variant='outlined' size='small' onClick={test} aria-disabled={testing || undefined} disabled={needsMore(values, ['dnsName', 'controllers', 'computersOu', 'bindUser'])}
                startIcon={testing ? <CircularProgress size={14} color='inherit' aria-hidden /> : <i className='ri-pulse-line' />} sx={{ flexShrink: 0, ...busySx }}
              >
                {t('domains.test')}
              </Button>
              <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('domains.testHelp')}</Typography>
            </Box>
            {/* Always there: a screen reader only announces what changes in it. */}
            <Box role='status' sx={{ overflowWrap: 'anywhere', '& > *': { mt: 2 } }}>
              {testing && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('domains.testing')}</Typography>}
              {refusal?.by === 'test' && <Typography variant='body2' sx={signalSx('error')}>{refusalText(refusal)}</Typography>}
              {report && (
                <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 3 }}>
                  <Typography variant='body2' sx={{ fontWeight: 600 }}>{t(report.ok ? 'domains.testPassed' : 'domains.testFailed')}</Typography>
                  <Box component='ul' sx={{ listStyle: 'none', p: 0, m: 0, mt: 2, display: 'flex', flexDirection: 'column', gap: 1 }}>
                    {report.steps.map(s => (
                      <Box component='li' key={s.step} sx={{ display: 'flex', gap: 2 }}>
                        <Box
                          component='i' aria-hidden className={s.ok ? 'ri-checkbox-circle-line' : 'ri-close-circle-line'}
                          sx={[{ fontSize: 18, lineHeight: '20px', flexShrink: 0 }, s.ok ? { color: 'success.main' } : signalSx('error')]}
                        />
                        <Typography variant='body2' sx={{ minWidth: 0 }}>{s.ok ? t(`domains.steps.${s.step}` as any) : domainFailureText(t as any, s.code, s.step)}</Typography>
                      </Box>
                    ))}
                  </Box>
                  {report.names && !report.ok && report.steps.at(-1)?.step === 'names' && <Typography variant='body2' sx={{ mt: 2 }}>{t('domains.itsNames', report.names)}</Typography>}
                  {report.leftover && <Typography variant='body2' sx={[{ mt: 2 }, signalSx('warning')]}>{t('domains.leftover', { name: report.leftover })}</Typography>}
                  {storedRefused && <Typography variant='body2' sx={{ mt: 2 }}>{t('domains.refusalKept')}</Typography>}
                  {testedWith && <Typography variant='caption' sx={{ display: 'block', mt: 2, color: 'text.secondary' }}>{testedWith}</Typography>}
                </Box>
              )}
            </Box>
          </Box>

          {field('netbiosName', t('domains.netbiosNameHelp'))}

          <CheckList
            legend={t('domains.tenants')} choices={choices} missing={tenantsMissing} value={tenantIds} onChange={setTenantIds}
            loading={t('domains.tenantsLoading')} failed={t('domains.tenantsError')} none={t('domains.notLent')}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={saving}>{t('common.cancel')}</Button>
        <Button
          variant='contained' onClick={save} aria-disabled={saving || undefined} sx={busySx}
          disabled={needsMore(values, ['name', 'dnsName', 'controllers', 'computersOu', 'bindUser', 'netbiosName'])}
        >
          {t('common.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
