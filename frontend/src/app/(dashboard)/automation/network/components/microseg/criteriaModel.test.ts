import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'

import en from '@/messages/en.json'
import fr from '@/messages/fr.json'
import type { Criterion } from '@/lib/microseg/types'

import { criteriaListError, MAX_CRITERIA, MAX_CRITERION_VALUE, summarizeCriteria, validateCriteria } from './criteriaModel'

const c = (field: Criterion['field'], op: Criterion['op'], value: string): Criterion => ({ field, op, value })
const translator = (locale: 'en' | 'fr') => createTranslator({ locale, messages: (locale === 'en' ? en : fr) as never, namespace: 'microsegPilot.rules' as never }) as unknown as (key: string, values?: Record<string, string | number>) => string

describe('validateCriteria', () => {
  it('accepts a well formed list', () => {
    expect(validateCriteria([c('name', 'starts_with', 'web-'), c('os', 'equals', 'windows')], 'pcz_')).toEqual({})
  })

  it('refuses an empty value and a value of more than 128 characters, accepts exactly 128', () => {
    expect(validateCriteria([c('name', 'equals', '  ')], 'pcz_')).toEqual({ 0: 'rules.errors.valueRequired' })
    expect(validateCriteria([c('name', 'equals', 'a'.repeat(MAX_CRITERION_VALUE + 1))], 'pcz_')).toEqual({ 0: 'rules.errors.valueTooLong' })
    expect(validateCriteria([c('name', 'equals', 'a'.repeat(MAX_CRITERION_VALUE))], 'pcz_')).toEqual({})
  })

  it('refuses a regular expression that does not compile, only for the regex operator', () => {
    expect(validateCriteria([c('name', 'regex', '(web')], 'pcz_')).toEqual({ 0: 'rules.errors.regexInvalid' })
    expect(validateCriteria([c('name', 'regex', '^web-[0-9]+$')], 'pcz_')).toEqual({})
    expect(validateCriteria([c('name', 'contains', '(web')], 'pcz_')).toEqual({})
  })

  it('refuses a tag value that starts with the tag prefix of the policy, for the tag field only', () => {
    expect(validateCriteria([c('name', 'equals', 'a'), c('tag', 'equals', 'pcz_web')], 'pcz_')).toEqual({ 1: 'rules.errors.tagPrefix' })
    expect(validateCriteria([c('name', 'equals', 'pcz_web')], 'pcz_')).toEqual({})
    expect(validateCriteria([c('tag', 'equals', 'prod')], '')).toEqual({})
  })
})

describe('criteriaListError', () => {
  it('needs 1 to 8 criteria', () => {
    expect(criteriaListError([])).toBe('rules.errors.none')
    expect(criteriaListError(Array.from({ length: MAX_CRITERIA }, () => c('name', 'equals', 'a')))).toBeNull()
    expect(criteriaListError(Array.from({ length: MAX_CRITERIA + 1 }, () => c('name', 'equals', 'a')))).toBe('rules.errors.tooMany')
  })
})

describe('summarizeCriteria', () => {
  const list = [c('name', 'starts_with', 'web-'), c('os', 'equals', 'windows')]

  it('reads in English', () => {
    expect(summarizeCriteria(list, translator('en'))).toBe('name starts with web- and OS = Windows')
  })

  it('reads in French', () => {
    expect(summarizeCriteria(list, translator('fr'))).toBe('nom commence par web- et OS = Windows')
  })

  it('shows a raw OS type as typed and every other operator', () => {
    expect(summarizeCriteria([c('os', 'equals', 'l26'), c('tag', 'contains', 'prod'), c('pool', 'regex', '^db')], translator('en'))).toBe('OS = l26 and tag contains prod and pool matches ^db')
  })
})
