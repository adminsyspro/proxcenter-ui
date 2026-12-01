import type { Criterion, CriterionField, CriterionOp } from '@/lib/microseg/types'

export const CRITERION_FIELDS: readonly CriterionField[] = ['name', 'tag', 'pool', 'node', 'type', 'os']
export const CRITERION_OPS: readonly CriterionOp[] = ['equals', 'starts_with', 'contains', 'regex']

/** The orchestrator's bounds: 1 to 8 criteria per rule, a value of 1 to 128 characters. */
export const MAX_CRITERIA = 8
export const MAX_CRITERION_VALUE = 128

/** The families of the `os` field; a raw Proxmox ostype (l26, win11, debian...) is also accepted as typed. */
export const OS_FAMILIES = ['windows', 'linux', 'other'] as const
export const TYPE_VALUES = ['qemu', 'lxc'] as const

export const emptyCriterion = (): Criterion => ({ field: 'name', op: 'starts_with', value: '' })

type Translate = (key: string, values?: Record<string, string | number>) => string

/**
 * The errors of a rule's criteria by index, as i18n keys of the microsegPilot catalogue. The server is authoritative
 * (its regular expressions are RE2): the JavaScript RegExp is a best effort that catches the plain mistakes early.
 */
export function validateCriteria(criteria: readonly Criterion[], tagPrefix: string): Record<number, string> {
  const errors: Record<number, string> = {}
  criteria.forEach((cr, i) => {
    const value = cr.value.trim()
    if (value === '') errors[i] = 'rules.errors.valueRequired'
    else if (cr.value.length > MAX_CRITERION_VALUE) errors[i] = 'rules.errors.valueTooLong'
    else if (cr.op === 'regex' && !compiles(cr.value)) errors[i] = 'rules.errors.regexInvalid'
    else if (cr.field === 'tag' && tagPrefix !== '' && value.toLowerCase().startsWith(tagPrefix.toLowerCase())) errors[i] = 'rules.errors.tagPrefix'
  })
  return errors
}

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern)
    return true
  } catch {
    return false
  }
}

/** The error of the list itself (none, or more than the maximum), or null. */
export function criteriaListError(criteria: readonly unknown[]): string | null {
  if (criteria.length === 0) return 'rules.errors.none'
  return criteria.length > MAX_CRITERIA ? 'rules.errors.tooMany' : null
}

/** True when the rule may be sent: the list and every criterion are valid. */
export function criteriaValid(criteria: readonly Criterion[], tagPrefix: string): boolean {
  return criteriaListError(criteria) === null && Object.keys(validateCriteria(criteria, tagPrefix)).length === 0
}

/**
 * "name starts with web- and OS = Windows": computed for display only, nothing is evaluated here (the preview comes
 * from the orchestrator). `t` reads the `microsegPilot.rules` namespace.
 */
export function summarizeCriteria(criteria: readonly Criterion[], t: Translate): string {
  const parts = criteria.map(cr => {
    const family = cr.field === 'os' && (OS_FAMILIES as readonly string[]).includes(cr.value)
    return t('summary.criterion', { field: t(`summary.field.${cr.field}`), op: t(`summary.op.${cr.op}`), value: family ? t(`osFamily.${cr.value}`) : cr.value })
  })
  return parts.join(` ${t('summary.and')} `)
}
