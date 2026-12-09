// Formatting and colour helpers several dashboard widgets used to carry each
// in their own copy. Moved here as they were: the thresholds and the output
// strings are what the widgets already showed.

/** Red from 90 %, orange from 75 %, green below. */
export function getGaugeColor(value: number): string {
  if (value >= 90) return '#f44336'
  if (value >= 75) return '#ff9800'

  return '#4caf50'
}

/** Green from a score of 80, orange from 50, red below. */
export function getScoreColor(score: number): string {
  if (score >= 80) return '#4caf50'
  if (score >= 50) return '#ff9800'

  return '#f44336'
}

/** A byte rate, '-' when the series has no value. */
export function formatRate(bytes: number | null | undefined): string {
  if (bytes == null) return '-'
  if (bytes < 1024) return `${Math.round(bytes)} B/s`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB/s`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB/s`

  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB/s`
}

/** A size in MB, GB or TB, '0' when there is none. */
export function formatSize(bytes: number | null | undefined): string {
  if (!bytes) return '0'
  const gb = bytes / (1024 * 1024 * 1024)

  if (gb >= 1024) return `${(gb / 1024).toFixed(1)} TB`
  if (gb >= 1) return `${gb.toFixed(1)} GB`

  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
}

type TimeAgoTranslate = (key: string, values?: Record<string, number>) => string

/** How long ago a Unix timestamp in seconds was, '' without one. */
export function secondsTimeAgo(ts: number | null | undefined, t: TimeAgoTranslate, nowMs: number = Date.now()): string {
  if (!ts) return ''
  const now = nowMs / 1000
  const diff = Math.floor(now - ts)

  if (diff < 60) return t('time.justNow')
  if (diff < 3600) return t('time.minutesAgo', { count: Math.floor(diff / 60) })
  if (diff < 86400) return t('time.hoursAgo', { count: Math.floor(diff / 3600) })

  return t('time.daysAgo', { count: Math.floor(diff / 86400) })
}
