import { describe, it, expect } from 'vitest'

import { formatRate, formatSize, getGaugeColor, getScoreColor, secondsTimeAgo } from './widgetFormat'

const t = (key: string, values?: Record<string, number>) => (values ? `${key}:${values.count}` : key)

describe('getGaugeColor', () => {
  it('turns orange at 75 % and red at 90 %', () => {
    expect(getGaugeColor(74.9)).toBe('#4caf50')
    expect(getGaugeColor(75)).toBe('#ff9800')
    expect(getGaugeColor(89.9)).toBe('#ff9800')
    expect(getGaugeColor(90)).toBe('#f44336')
  })

  it('keeps a missing figure green', () => {
    expect(getGaugeColor(Number.NaN)).toBe('#4caf50')
  })
})

describe('getScoreColor', () => {
  it('turns orange under 80 and red under 50', () => {
    expect(getScoreColor(80)).toBe('#4caf50')
    expect(getScoreColor(79)).toBe('#ff9800')
    expect(getScoreColor(50)).toBe('#ff9800')
    expect(getScoreColor(49)).toBe('#f44336')
  })
})

describe('formatRate', () => {
  it('shows a dash for a missing value', () => {
    expect(formatRate(null)).toBe('-')
    expect(formatRate(undefined)).toBe('-')
  })

  it('picks the unit by magnitude', () => {
    expect(formatRate(0)).toBe('0 B/s')
    expect(formatRate(512.4)).toBe('512 B/s')
    expect(formatRate(1536)).toBe('1.5 KB/s')
    expect(formatRate(3 * 1024 * 1024)).toBe('3.0 MB/s')
    expect(formatRate(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB/s')
  })
})

describe('formatSize', () => {
  it('reads 0 without a size', () => {
    expect(formatSize(0)).toBe('0')
    expect(formatSize(undefined)).toBe('0')
  })

  it('picks MB, GB or TB', () => {
    expect(formatSize(512 * 1024 * 1024)).toBe('512 MB')
    expect(formatSize(1.5 * 1024 * 1024 * 1024)).toBe('1.5 GB')
    expect(formatSize(2 * 1024 * 1024 * 1024 * 1024)).toBe('2.0 TB')
  })
})

describe('secondsTimeAgo', () => {
  const now = 1_000_000 * 1000

  it('is empty without a timestamp', () => {
    expect(secondsTimeAgo(0, t, now)).toBe('')
    expect(secondsTimeAgo(undefined, t, now)).toBe('')
  })

  it('counts minutes, hours then days', () => {
    expect(secondsTimeAgo(1_000_000 - 30, t, now)).toBe('time.justNow')
    expect(secondsTimeAgo(1_000_000 - 125, t, now)).toBe('time.minutesAgo:2')
    expect(secondsTimeAgo(1_000_000 - 7200, t, now)).toBe('time.hoursAgo:2')
    expect(secondsTimeAgo(1_000_000 - 3 * 86400, t, now)).toBe('time.daysAgo:3')
  })
})
