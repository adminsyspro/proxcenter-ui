'use client'

// vDC settings, "Showback" section (roadmap#286): what each vDC cost over a
// month, its exports (FOCUS 1.4 for a FinOps tool, CSV for a spreadsheet),
// and the price grid that values the usage history.

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CircularProgress,
  FormControl,
  IconButton,
  InputLabel,
  LinearProgress,
  MenuItem,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TablePagination,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'

import { CURRENCY_CODES, currencyLabel, isCurrencyCode } from '@/lib/currencies'

import { SMALL_SELECT_SX } from './VdcQuotaRow'

type Sku = 'vcpu' | 'ram' | 'storage' | 'vm'
type RateKey = 'vcpuHour' | 'ramGibHour' | 'storageGibMonth' | 'vmHour'
type Rates = Record<RateKey, number | null>

interface Settings {
  currency: string
  providerName: string
  rates: Rates
  storageRates: Array<{ storageId: string; gibMonth: number }>
  vdcRates: Array<{ vdcId: string } & Rates>
}

interface Report {
  currency: string
  total: number
  unpriced: Sku[]
  tenants: Array<{
    tenantId: string
    tenantName: string
    cost: number
    vdcs: Array<{ vdcId: string; vdcName: string; cost: number; lines: Array<{ sku: Sku; storageId: string | null; quantity: number; cost: number }> }>
  }>
}

const RATE_KEYS: RateKey[] = ['vcpuHour', 'ramGibHour', 'storageGibMonth', 'vmHour']
const SKUS: Sku[] = ['vcpu', 'ram', 'storage', 'vm']
const REPORT_URL = '/api/v1/admin/showback'
const SETTINGS_URL = '/api/v1/admin/showback/settings'
const PAGE_SIZE = 10

/** The last 13 months, newest first, as YYYY-MM (UTC). */
export function recentMonths(now = new Date()): string[] {
  return Array.from({ length: 13 }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7))
}

/** A price typed in a field: empty is "not priced" (null), else a number >= 0, or undefined when invalid. */
export function parseRate(raw: string): number | null | undefined {
  if (raw.trim() === '') return null
  const n = Number(raw.replace(',', '.'))
  return Number.isFinite(n) && n >= 0 && n <= 1_000_000 ? n : undefined
}

const rateText = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n))

type RateForm = Record<RateKey, string>
type Form = {
  currency: string
  providerName: string
  rates: RateForm
  storageRates: Array<{ storageId: string; gibMonth: string }>
  vdcRates: Array<{ vdcId: string } & RateForm>
}

function toForm(s: Settings): Form {
  const rates = (r: Rates): RateForm => ({ vcpuHour: rateText(r.vcpuHour), ramGibHour: rateText(r.ramGibHour), storageGibMonth: rateText(r.storageGibMonth), vmHour: rateText(r.vmHour) })
  return {
    currency: s.currency,
    providerName: s.providerName,
    rates: rates(s.rates),
    storageRates: s.storageRates.map(r => ({ storageId: r.storageId, gibMonth: rateText(r.gibMonth) })),
    vdcRates: s.vdcRates.map(r => ({ vdcId: r.vdcId, ...rates(r) })),
  }
}

/** The settings a form holds, or null while one of its values is invalid. */
export function fromForm(f: Form): Settings | null {
  const rates = (r: RateForm): Rates | null => {
    const out = {} as Rates
    for (const k of RATE_KEYS) {
      const v = parseRate(r[k])
      if (v === undefined) return null
      out[k] = v
    }
    return out
  }
  const grid = rates(f.rates)
  const vdcRates = f.vdcRates.filter(r => r.vdcId).map(r => {
    const own = rates(r)
    return own ? { vdcId: r.vdcId, ...own } : null
  })
  const storageRates = f.storageRates.filter(r => r.storageId).map(r => {
    const v = parseRate(r.gibMonth)
    return typeof v === 'number' ? { storageId: r.storageId, gibMonth: v } : null
  })
  if (!grid || !isCurrencyCode(f.currency) || !f.providerName.trim()) return null
  if (vdcRates.includes(null) || storageRates.includes(null)) return null
  return {
    currency: f.currency,
    providerName: f.providerName.trim(),
    rates: grid,
    storageRates: storageRates as Settings['storageRates'],
    vdcRates: vdcRates as Settings['vdcRates'],
  }
}

async function readJson(res: Response): Promise<any> {
  const json = await res.json().catch(() => ({}))
  if (!res.ok || !json?.data) throw new Error(json?.error || `HTTP ${res.status}`)
  return json.data
}

function ShowbackReport({ refreshKey }: { refreshKey: number }) {
  const t = useTranslations('vdcShowback')
  const locale = useLocale()
  const months = useMemo(() => recentMonths(), [])
  const [month, setMonth] = useState(months[0])
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [page, setPage] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch(`${REPORT_URL}?month=${month}`, { cache: 'no-store' })
      .then(readJson)
      .then((data: Report) => {
        if (!cancelled) { setReport(data); setError(''); setPage(0) }
      })
      .catch((e: any) => {
        // No figures rather than those of another month under this one.
        if (!cancelled) { setReport(null); setError(e?.message || String(e)) }
      })
    return () => { cancelled = true }
  }, [month, refreshKey])

  const unpriced = report?.unpriced ?? []
  const rows = useMemo(() => (report?.tenants ?? []).flatMap(tn => tn.vdcs.map(v => ({ tenantName: tn.tenantName, ...v }))), [report])
  const money = useMemo(() => new Intl.NumberFormat(locale, { style: 'currency', currency: report?.currency || 'EUR' }), [locale, report?.currency])
  const skuCost = (lines: Report['tenants'][number]['vdcs'][number]['lines'], sku: Sku) => lines.filter(l => l.sku === sku).reduce((s, l) => s + l.cost, 0)
  // A resource without any price reads as a dash, not as free.
  const skuCell = (lines: Report['tenants'][number]['vdcs'][number]['lines'], sku: Sku) =>
    unpriced.includes(sku) && !lines.some(l => l.sku === sku) ? '-' : money.format(skuCost(lines, sku))
  const exportUrl = (format: 'focus' | 'csv') => `${REPORT_URL}/export?month=${month}&format=${format}`

  return (
    <Card>
      <CardContent>
        <Box sx={{ mb: 2 }}>
          <Typography variant="h6">{t('title')}</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('subtitle')}</Typography>
        </Box>

        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', mb: 2, flexWrap: 'wrap', rowGap: 1 }}>
          <FormControl size="small" sx={{ minWidth: 160 }}>
            <InputLabel id="showback-month">{t('month')}</InputLabel>
            <Select labelId="showback-month" label={t('month')} value={month} onChange={e => { setReport(null); setMonth(e.target.value) }} sx={SMALL_SELECT_SX}>
              {months.map(m => <MenuItem key={m} value={m}>{m}</MenuItem>)}
            </Select>
          </FormControl>
          <Button size="small" variant="outlined" href={exportUrl('focus')} startIcon={<i className="ri-download-2-line" />}>
            {t('exportFocus')}
          </Button>
          <Button size="small" variant="outlined" href={exportUrl('csv')} startIcon={<i className="ri-file-excel-2-line" />}>
            {t('exportCsv')}
          </Button>
        </Stack>

        {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
        {unpriced.length > 0 && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            {t('unpriced', { resources: unpriced.map(s => t(`sku.${s}`)).join(', ') })}
          </Alert>
        )}

        {!report && !error ? <LinearProgress /> : null}
        {report && rows.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
        {report && rows.length > 0 && (
          <>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>{t('vdc')}</TableCell>
                  <TableCell>{t('tenant')}</TableCell>
                  {SKUS.map(s => <TableCell key={s} align="right">{t(`sku.${s}`)}</TableCell>)}
                  <TableCell align="right">{t('total')}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(r => (
                  <TableRow key={r.vdcId} hover>
                    <TableCell>
                      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                        <i className="ri-cloud-line" style={{ fontSize: 16, opacity: 0.7 }} />
                        <span>{r.vdcName}</span>
                      </Stack>
                    </TableCell>
                    <TableCell>{r.tenantName}</TableCell>
                    {SKUS.map(s => <TableCell key={s} align="right">{skuCell(r.lines, s)}</TableCell>)}
                    <TableCell align="right" sx={{ fontWeight: 600 }}>{money.format(r.cost)}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell colSpan={2 + SKUS.length} sx={{ fontWeight: 600 }}>{t('total')}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 600 }}>{money.format(report.total)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
            {rows.length > PAGE_SIZE && (
              <TablePagination
                component="div"
                count={rows.length}
                page={page}
                rowsPerPage={PAGE_SIZE}
                rowsPerPageOptions={[PAGE_SIZE]}
                onPageChange={(_, p) => setPage(p)}
              />
            )}
          </>
        )}
        <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 2 }}>
          {t('apiHint')}
        </Typography>
      </CardContent>
    </Card>
  )
}

function RateFields({ value, onChange, inherit }: { value: RateForm; onChange: (v: RateForm) => void; inherit?: boolean }) {
  const t = useTranslations('vdcShowback')
  return (
    <>
      {RATE_KEYS.map(k => (
        <TextField
          key={k}
          size="small"
          label={t(`rate.${k}`)}
          value={value[k]}
          onChange={e => onChange({ ...value, [k]: e.target.value })}
          error={parseRate(value[k]) === undefined}
          placeholder={inherit ? t('inherit') : t('notPriced')}
          sx={{ flex: 1, minWidth: 120 }}
          slotProps={{ htmlInput: { inputMode: 'decimal' } }}
        />
      ))}
    </>
  )
}

function ShowbackGrid({ onSaved }: { onSaved: () => void }) {
  const t = useTranslations('vdcShowback')
  const tc = useTranslations('common')
  const locale = useLocale()
  const [form, setForm] = useState<Form | null>(null)
  const [vdcs, setVdcs] = useState<Array<{ id: string; name: string; tenantName: string }>>([])
  const [storages, setStorages] = useState<string[]>([])
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [vdcPage, setVdcPage] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch(SETTINGS_URL, { cache: 'no-store' })
      .then(readJson)
      .then(data => {
        if (cancelled) return
        setForm(toForm(data.settings))
        setVdcs(data.vdcs ?? [])
        setStorages(data.storages ?? [])
      })
      .catch((e: any) => {
        if (!cancelled) setError(e?.message || String(e))
      })
    return () => { cancelled = true }
  }, [])

  const settings = form ? fromForm(form) : null

  const save = async () => {
    if (!settings) return
    setSaving(true)
    setSaved(false)
    try {
      const data = await readJson(await fetch(SETTINGS_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) }))
      setForm(toForm(data))
      setSaved(true)
      setError('')
      onSaved()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const update = (patch: Partial<Form>) => setForm(f => (f ? { ...f, ...patch } : f))
  // A deleted row can empty the last page: show the last one that has rows.
  const shownVdcPage = Math.min(vdcPage, Math.max(0, Math.ceil((form?.vdcRates.length ?? 0) / PAGE_SIZE) - 1))
  const emptyRates: RateForm = { vcpuHour: '', ramGibHour: '', storageGibMonth: '', vmHour: '' }
  const vdcLabel = (id: string) => {
    const v = vdcs.find(x => x.id === id)
    if (!v) return id
    return v.tenantName ? `${v.tenantName} / ${v.name}` : v.name
  }

  return (
    <Card sx={{ mt: 2 }}>
      <CardContent>
        <Box sx={{ mb: 2 }}>
          <Typography variant="h6">{t('gridTitle')}</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('gridSubtitle')}</Typography>
        </Box>
        {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
        {saved && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setSaved(false)}>{t('saved')}</Alert>}
        {!form ? (!error && <LinearProgress />) : (
          <Stack spacing={2.5}>
            <Stack direction="row" spacing={1.5}>
              <FormControl size="small" sx={{ width: 260 }}>
                <InputLabel id="showback-currency">{t('currency')}</InputLabel>
                <Select labelId="showback-currency" label={t('currency')} value={form.currency} onChange={e => update({ currency: e.target.value })} sx={SMALL_SELECT_SX}>
                  {CURRENCY_CODES.map(c => <MenuItem key={c} value={c}>{currencyLabel(c, locale)}</MenuItem>)}
                </Select>
              </FormControl>
              <TextField
                size="small"
                label={t('providerName')}
                value={form.providerName}
                onChange={e => update({ providerName: e.target.value })}
                error={!form.providerName.trim()}
                helperText={t('providerNameHelp')}
                sx={{ flex: 1 }}
              />
            </Stack>

            <Box>
              <Typography variant="subtitle2" sx={{ mb: 1 }}>{t('gridRates')}</Typography>
              <Stack direction="row" spacing={1.5}>
                <RateFields value={form.rates} onChange={rates => update({ rates })} />
              </Stack>
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 0.5 }}>{t('ratesHelp')}</Typography>
            </Box>

            <Box>
              <Typography variant="subtitle2" sx={{ mb: 1 }}>{t('storageRates')}</Typography>
              <Stack spacing={1.5}>
                {form.storageRates.map((r, i) => (
                  <Stack key={i} direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                    <FormControl size="small" sx={{ flex: 1 }}>
                      <InputLabel id={`showback-storage-${i}`}>{t('storage')}</InputLabel>
                      <Select
                        labelId={`showback-storage-${i}`}
                        label={t('storage')}
                        value={r.storageId}
                        onChange={e => update({ storageRates: form.storageRates.map((x, j) => (j === i ? { ...x, storageId: e.target.value } : x)) })}
                        sx={SMALL_SELECT_SX}
                      >
                        {[...new Set([...storages, r.storageId].filter(Boolean))].map(s => <MenuItem key={s} value={s}>{s}</MenuItem>)}
                      </Select>
                    </FormControl>
                    <TextField
                      size="small"
                      label={t('rate.storageGibMonth')}
                      value={r.gibMonth}
                      onChange={e => update({ storageRates: form.storageRates.map((x, j) => (j === i ? { ...x, gibMonth: e.target.value } : x)) })}
                      error={typeof parseRate(r.gibMonth) !== 'number'}
                      sx={{ flex: 1 }}
                      slotProps={{ htmlInput: { inputMode: 'decimal' } }}
                    />
                    <Tooltip title={tc('delete')}>
                      <IconButton aria-label={tc('delete')} onClick={() => update({ storageRates: form.storageRates.filter((_, j) => j !== i) })}>
                        <i className="ri-delete-bin-line" />
                      </IconButton>
                    </Tooltip>
                  </Stack>
                ))}
              </Stack>
              <Button size="small" sx={{ mt: 1 }} startIcon={<i className="ri-add-line" />} disabled={storages.length === 0} onClick={() => update({ storageRates: [...form.storageRates, { storageId: '', gibMonth: '' }] })}>
                {t('addStorageRate')}
              </Button>
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 0.5 }}>{t('storageRatesHelp')}</Typography>
            </Box>

            <Box>
              <Typography variant="subtitle2" sx={{ mb: 1 }}>{t('vdcRates')}</Typography>
              <Stack spacing={1.5}>
                {form.vdcRates.slice(shownVdcPage * PAGE_SIZE, (shownVdcPage + 1) * PAGE_SIZE).map((r, k) => {
                  const i = shownVdcPage * PAGE_SIZE + k
                  const set = (patch: Partial<Form['vdcRates'][number]>) => update({ vdcRates: form.vdcRates.map((x, j) => (j === i ? { ...x, ...patch } : x)) })
                  return (
                    <Stack key={i} direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                      <FormControl size="small" sx={{ flex: 1.5, minWidth: 180 }}>
                        <InputLabel id={`showback-vdc-${i}`}>{t('vdc')}</InputLabel>
                        <Select labelId={`showback-vdc-${i}`} label={t('vdc')} value={r.vdcId} onChange={e => set({ vdcId: e.target.value })} sx={SMALL_SELECT_SX}>
                          {[...new Set([...vdcs.map(v => v.id), r.vdcId].filter(Boolean))].map(id => <MenuItem key={id} value={id}>{vdcLabel(id)}</MenuItem>)}
                        </Select>
                      </FormControl>
                      <RateFields value={r} onChange={rates => set(rates)} inherit />
                      <Tooltip title={tc('delete')}>
                        <IconButton aria-label={tc('delete')} onClick={() => update({ vdcRates: form.vdcRates.filter((_, j) => j !== i) })}>
                          <i className="ri-delete-bin-line" />
                        </IconButton>
                      </Tooltip>
                    </Stack>
                  )
                })}
              </Stack>
              {form.vdcRates.length > PAGE_SIZE && (
                <TablePagination
                  component="div"
                  count={form.vdcRates.length}
                  page={shownVdcPage}
                  rowsPerPage={PAGE_SIZE}
                  rowsPerPageOptions={[PAGE_SIZE]}
                  onPageChange={(_, p) => setVdcPage(p)}
                />
              )}
              <Button size="small" sx={{ mt: 1 }} startIcon={<i className="ri-add-line" />} onClick={() => { setVdcPage(Math.floor(form.vdcRates.length / PAGE_SIZE)); update({ vdcRates: [...form.vdcRates, { vdcId: '', ...emptyRates }] }) }}>
                {t('addVdcRate')}
              </Button>
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 0.5 }}>{t('vdcRatesHelp')}</Typography>
            </Box>

            <Box>
              <Button
                variant="contained"
                onClick={() => void save()}
                disabled={saving || !settings}
                startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <i className="ri-save-line" />}
              >
                {tc('save')}
              </Button>
            </Box>
          </Stack>
        )}
      </CardContent>
    </Card>
  )
}

export default function VdcShowbackSection() {
  const [refreshKey, setRefreshKey] = useState(0)
  return (
    <>
      <ShowbackReport refreshKey={refreshKey} />
      <ShowbackGrid onSaved={() => setRefreshKey(k => k + 1)} />
    </>
  )
}
