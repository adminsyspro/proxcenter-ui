import { describe, expect, it } from 'vitest'

import { SUBSCRIBE_URL, formatAgo, formatDate, formatDateTime, portalAccountUrl } from './format'

const NOW = Date.parse('2030-01-10T12:00:00Z')

describe('formatDate / formatDateTime', () => {
  it('formats a valid date in the locale', () => {
    expect(formatDate('2030-01-10T12:00:00Z', 'en-US')).toBe(new Intl.DateTimeFormat('en-US', { dateStyle: 'short' }).format(new Date(NOW)))
    expect(formatDate(NOW, 'en-US', 'long')).toBe(new Intl.DateTimeFormat('en-US', { dateStyle: 'long' }).format(new Date(NOW)))
    expect(formatDateTime(new Date(NOW), 'fr-FR')).toBe(new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(NOW)))
  })

  it('reads a missing or invalid date as a dash', () => {
    for (const value of [null, undefined, '', 'not-a-date']) {
      expect(formatDate(value, 'en')).toBe('—')
      expect(formatDateTime(value, 'en')).toBe('—')
    }
  })
})

describe('formatAgo', () => {
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

  it('uses the largest unit that is at least 1', () => {
    expect(formatAgo(NOW - 3 * 86400 * 1000, 'en', NOW)).toBe(rtf.format(-3, 'day'))
    expect(formatAgo(NOW - 2 * 3600 * 1000, 'en', NOW)).toBe(rtf.format(-2, 'hour'))
    expect(formatAgo(NOW - 5 * 60 * 1000, 'en', NOW)).toBe(rtf.format(-5, 'minute'))
    expect(formatAgo(NOW + 2 * 3600 * 1000, 'en', NOW)).toBe(rtf.format(2, 'hour'))
  })

  it('reads under a minute as now, and a missing date as a dash', () => {
    expect(formatAgo(NOW - 20 * 1000, 'en', NOW)).toBe(rtf.format(0, 'minute'))
    expect(formatAgo(null, 'en', NOW)).toBe('—')
  })

  it('defaults now to the current time', () => {
    expect(formatAgo(Date.now(), 'en')).toBe(rtf.format(0, 'minute'))
  })
})

describe('portalAccountUrl', () => {
  it('points at the license page of the portal', () => {
    expect(portalAccountUrl('https://portal.example.com/some/path')).toBe('https://portal.example.com/account/license')
  })

  it('falls back to proxcenter.io without a usable portal url', () => {
    expect(portalAccountUrl(undefined)).toBe('https://proxcenter.io/account/license')
    expect(portalAccountUrl('not a url')).toBe('https://proxcenter.io/account/license')
  })

  it('exposes the subscribe page', () => {
    expect(SUBSCRIBE_URL).toBe('https://proxcenter.io/account/subscribe')
  })
})
