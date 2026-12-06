import { describe, expect, it } from 'vitest'
import { sourceOfChart } from './sourceMatch'

const grafana = { type: 'artifacthub' as const, repo: 'grafana-community', chart: 'grafana' }

describe('sourceOfChart', () => {
  it('keeps a recorded source of the chart the release runs', () => {
    expect(sourceOfChart(grafana, 'grafana')).toBe(grafana)
  })
  it('drops a recorded source of another chart, or when the revision names none', () => {
    expect(sourceOfChart({ type: 'artifacthub', repo: 'bitnami', chart: 'nginx' }, 'grafana')).toBeNull()
    expect(sourceOfChart(grafana, '')).toBeNull()
  })
  it('nothing recorded: null', () => {
    expect(sourceOfChart(null, 'grafana')).toBeNull()
  })
})
