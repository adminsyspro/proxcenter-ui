'use client'

import { Box, ButtonBase, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { poolTolerance, ruleFailureDomain, type CrushBucket, type CrushRule, type CrushStep, type Tolerance } from '@/lib/ceph/crushRules'

import { Tag, TABULAR } from './ui'
import type { Pool } from './PoolParts'

/*
   Rules half of the CRUSH tab. A rule in use says first what its pools survive, then which pools:
   those with the same answer share a line. Where the copies go fits in one line, the steps as the
   map writes them are in its tooltip. The rules no pool uses come last. Read only.
*/

const DOMAINS = ['osd', 'host', 'chassis', 'rack', 'row', 'pdu', 'pod', 'room', 'datacenter', 'zone', 'region', 'root']
const STEP_KEYS = ['take', 'emit', 'choose_firstn', 'choose_indep', 'chooseleaf_firstn', 'chooseleaf_indep']

/** The name of a bucket type for `count` of them ("2 racks"); an unknown type is shown as the map writes it. */
export function useDomainLabel() {
  const t = useTranslations('cephCockpit')

  return (type: string, count: number) => (DOMAINS.includes(type) ? t(`crush.domain.${type}`, { count }) : type)
}

function stepKey(op: string): string {
  if (STEP_KEYS.includes(op)) return op

  return op.startsWith('set_') ? 'set' : 'other'
}

/** `num` of a choose step: 0 = one per replica, negative = all replicas but |num|, positive = that many. */
function stepKind(step: CrushStep): { kind: 'all' | 'less' | 'count'; num: number } {
  const n = step.num ?? 0

  if (n === 0) return { kind: 'all', num: 0 }

  return n < 0 ? { kind: 'less', num: -n } : { kind: 'count', num: n }
}

function StepText({ step }: { step: CrushStep }) {
  const t = useTranslations('cephCockpit')
  const domain = useDomainLabel()
  const key = stepKey(step.op)

  if (key === 'take') return <>{t('crush.step.take', { item: step.item ?? '', class: step.deviceClass ?? 'none' })}</>
  if (key === 'emit') return <>{t('crush.step.emit')}</>
  if (key === 'set' || key === 'other') return <>{t(`crush.step.${key}`, { op: step.op })}</>

  const { kind, num } = stepKind(step)

  return <>{t(`crush.step.${key}`, { kind, num, type: domain(step.type ?? 'osd', kind === 'count' ? num : 1) })}</>
}

const TONE: Record<Tolerance['level'], { icon: string; color: string }> = {
  tolerates: { icon: 'ri-checkbox-circle-fill', color: 'success.main' },
  blocks: { icon: 'ri-alert-fill', color: 'warning.main' },
  insufficient: { icon: 'ri-close-circle-fill', color: 'error.main' },
  unknown: { icon: 'ri-question-line', color: 'text.disabled' },
}

function toleranceText(t: ReturnType<typeof useTranslations>, domain: ReturnType<typeof useDomainLabel>, tol: Tolerance): string {
  if (tol.lost) return t('crush.tolerance.lost', { lost: tol.lost, lostDomain: domain(tol.domain, tol.lost), left: tol.tolerated })

  switch (tol.level) {
    case 'tolerates':
      return t('crush.tolerance.tolerates', { count: tol.tolerated, domain: domain(tol.domain, tol.tolerated) })
    case 'blocks':
      return t('crush.tolerance.blocks', { needed: tol.needed, domains: tol.domains, domain: domain(tol.domain, 1) })
    case 'insufficient':
      return t('crush.tolerance.insufficient', { needed: tol.needed, domains: tol.domains, domain: domain(tol.domain, tol.needed) })
    default:
      return t('crush.tolerance.unknown')
  }
}

/** Where the copies go, from the widest domain to the OSD: "datacenter → 2 × hosts → OSD". */
function Placement({ rule }: Readonly<{ rule: CrushRule }>) {
  const t = useTranslations('cephCockpit')
  const domain = useDomainLabel()
  const path = rule.steps.filter(s => s.op.startsWith('choose')).flatMap(s => {
    const { kind, num } = stepKind(s)
    const type = s.type ?? 'osd'
    const level = kind === 'count' ? `${num} × ${domain(type, num)}` : domain(type, 1)

    return s.op.startsWith('chooseleaf') && type !== 'osd' ? [level, domain('osd', 1)] : [level]
  })

  if (path.length === 0) return null

  // The same step can come twice in a rule: its rank is part of what it is.
  const steps = rule.steps.map((step, rank) => ({ step, id: `${rank}-${step.op}` }))

  return (
    <Tooltip
      describeChild
      title={(
        <Box component='ol' data-testid='crush-steps' sx={{ m: 0, pl: 4 }}>
          {steps.map(({ step, id }) => <li key={id} data-testid={`crush-step-${step.op}`}><StepText step={step} /></li>)}
        </Box>
      )}
    >
      <Typography component='span' variant='caption' tabIndex={0} data-testid='crush-placement' aria-label={t('crush.rules.placement', { path: path.join(', ') })} sx={{ ...TABULAR, color: 'text.secondary', cursor: 'help', ml: 'auto' }}>
        {path.join(' → ')}
      </Typography>
    </Tooltip>
  )
}

function RuleHead({ rule }: Readonly<{ rule: CrushRule }>) {
  const t = useTranslations('cephCockpit')
  const { deviceClass } = ruleFailureDomain(rule)

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', columnGap: 1, flexWrap: 'wrap' }}>
      <Typography component='span' sx={{ fontSize: 13, fontWeight: 700 }}>{rule.name}</Typography>
      {rule.type === 'erasure' && <Tag>{t('crush.rules.type.erasure')}</Tag>}
      {deviceClass && <Tag>{t('crush.rules.class', { class: deviceClass })}</Tag>}
      <Placement rule={rule} />
    </Box>
  )
}

interface Outcome {
  level: Tolerance['level']
  text: string
  protection: string
  pools: Pool[]
}

/** What the pools of a rule survive, those with the same protection and the same answer together. */
function useOutcomes() {
  const t = useTranslations('cephCockpit')
  const domain = useDomainLabel()

  return (pools: Pool[], rule: CrushRule, buckets: CrushBucket[], upOsds?: ReadonlySet<number>): Outcome[] => {
    const out = new Map<string, Outcome>()

    for (const pool of pools) {
      const tol = poolTolerance(pool, rule, buckets, upOsds)
      const text = toleranceText(t, domain, tol)
      const protection = t('pools.protection', { size: pool.size, min: pool.minSize })
      const key = JSON.stringify([text, protection])
      const same = out.get(key)

      if (same) same.pools.push(pool)
      else out.set(key, { level: tol.level, text, protection, pools: [pool] })
    }

    return [...out.values()]
  }
}

function OutcomeLine({ outcome, onPool }: Readonly<{ outcome: Outcome; onPool: (name: string) => void }>) {
  const t = useTranslations('cephCockpit')
  const tone = TONE[outcome.level]

  return (
    <Box data-testid='crush-tolerance' data-level={outcome.level} sx={{ display: 'grid', gridTemplateColumns: '16px minmax(0, 1fr)', columnGap: 1.5, mt: 1.5 }}>
      <Box component='i' className={tone.icon} aria-hidden sx={{ fontSize: 16, lineHeight: '19px', color: tone.color }} />
      <Box sx={{ fontSize: 13, lineHeight: '19px', '&::first-letter': { textTransform: 'uppercase' } }}>{outcome.text}</Box>
      <Box sx={{ gridColumn: 2, display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 2, mt: 0.5, fontSize: 12 }}>
        {outcome.pools.map(p => (
          <ButtonBase
            key={p.name}
            aria-label={t('crush.rules.openPool', { name: p.name })}
            onClick={() => onPool(p.name)}
            sx={{ fontSize: 12, fontWeight: 600, color: 'primary.main', borderRadius: 0.5, '&:hover': { textDecoration: 'underline' }, '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}
          >
            {p.name}
          </ButtonBase>
        ))}
        <Box component='span' sx={{ ...TABULAR, color: 'text.secondary' }}>{outcome.protection}</Box>
      </Box>
    </Box>
  )
}

export function poolsOfRule(pools: Pool[], rule: CrushRule): Pool[] {
  return pools.filter(p => (p.crushRuleName ? p.crushRuleName === rule.name : p.crushRule === rule.id))
}

export default function CrushRules({ rules, buckets, pools, upOsds, onPool }: Readonly<{
  rules: CrushRule[]
  buckets: CrushBucket[]
  pools: Pool[]
  /** The OSDs that are up: a failure domain with none left is counted as already lost. */
  upOsds?: ReadonlySet<number>
  onPool: (name: string) => void
}>) {
  const t = useTranslations('cephCockpit')
  const outcomesOf = useOutcomes()

  if (rules.length === 0) return <Typography sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>{t('crush.rules.empty')}</Typography>

  const usage = rules.map(rule => ({ rule, pools: poolsOfRule(pools, rule) }))
  const used = usage.filter(u => u.pools.length > 0)
  const unused = usage.filter(u => u.pools.length === 0)

  return (
    <Box data-testid='crush-rules'>
      {used.map((u, i) => (
        <Box key={u.rule.id} data-testid='crush-rule' data-rule={u.rule.name} sx={{ px: 1.5, py: 2.5, borderTop: i === 0 ? 'none' : '1px solid', borderColor: 'divider' }}>
          <RuleHead rule={u.rule} />
          {outcomesOf(u.pools, u.rule, buckets, upOsds).map(o => <OutcomeLine key={o.pools[0].name} outcome={o} onPool={onPool} />)}
        </Box>
      ))}
      {unused.length > 0 && (
        <Box data-testid='crush-unused' sx={{ px: 1.5, py: 2.5, borderTop: used.length === 0 ? 'none' : '1px solid', borderColor: 'divider' }}>
          <Typography component='h4' sx={{ fontSize: 12, fontWeight: 600, color: 'text.secondary' }}>{t('crush.rules.unused')}</Typography>
          {unused.map(u => (
            <Box key={u.rule.id} data-testid='crush-rule' data-rule={u.rule.name} sx={{ pt: 1.5 }}><RuleHead rule={u.rule} /></Box>
          ))}
        </Box>
      )}
    </Box>
  )
}
