import { describe, it, expect } from 'vitest'

import en from './en.json'
import fr from './fr.json'
import de from './de.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'
import ko from './ko.json'
import es from './es.json'

type Messages = Record<string, unknown>

function keyPaths(obj: Messages, prefix = ''): string[] {
  const out: string[] = []
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object') {
      out.push(...keyPaths(value as Messages, path))
    } else {
      out.push(path)
    }
  }
  return out.sort()
}

const locales: Array<[string, Messages]> = [
  ['fr', fr as Messages],
  ['de', de as Messages],
  ['zh-CN', zhCN as Messages], ['zh-TW', zhTW as Messages],
  ['ko', ko as Messages],
  ['es', es as Messages],
]

describe('alerts message namespace', () => {
  const reference = keyPaths((en as Messages).alerts as Messages)

  it('en defines the full alerts key inventory', () => {
    for (const required of [
      'title',
      'thresholdsConfig',
      'resourceUsage',
      'metricsInterval',
      'metricsIntervalDesc',
      'metricsIntervalHelp',
      'snapshots',
      'collectionRecovery',
      'detail.title',
      'detail.currentValue',
      'messages.nodeOffline',
      'snapshotAge',
      'snapshotDisabled',
      // Discussion #875: exclude Veeam replicas from the stale-snapshot check.
      'snapshotExclude',
      'snapshotExcludeDesc',
      'recoveryTitle',
      'recoveryMargin',
      'recoveryConfirmations',
      // #721: Ceph OSD latency and replication RPO thresholds.
      'performanceReplication',
      'osdLatency',
      'osdLatencyDesc',
      'osdLatencyWarning',
      'osdLatencyCritical',
      'replicationRpo',
      'replicationRpoDesc',
      'replicationRpoGrace',
      // #881: guest disk latency thresholds and sustained-latency window.
      'diskLatency',
      'diskLatencyDesc',
      'diskLatencyWindow',
      // #881 follow-up: the peak check next to the average one.
      'diskLatencyPeak',
      'diskLatencyPeakDesc',
      'diskLatencyPeakInterval',
      // ui#1164: per-host Ceph noout left set, or set without a maintenance.
      'cephNooutMaxHours',
      'cephNooutMaxHoursDesc',
      'cephNooutOrphan',
      'cephNooutOrphanDesc',
      'cephNooutHoursUnit',
      'cephNooutMinutesUnit',
    ]) {
      expect(reference).toContain(required)
    }
  })

  for (const [name, messages] of locales) {
    it(`${name} has exactly the same alerts keys as en`, () => {
      expect(messages.alerts, `${name}.json is missing the top-level "alerts" section`).toBeDefined()
      expect(keyPaths(messages.alerts as Messages)).toEqual(reference)
    })
  }
})
