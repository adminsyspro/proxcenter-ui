// src/lib/alerts/localRuleScope.ts
//
// What a rule of ProxCenter's own table (/api/v1/alert-rules) watches, against
// the caller's perimeter: its target starts with a connection id
// (connection, or connection:node...), and a rule on 'all' watches every cluster.

import type { ConnectionReach } from '@/lib/rbac/connectionReach'

export interface LocalRuleScope {
  scopeType?: string | null
  scopeTarget?: string | null
}

export const watchesEveryCluster = (rule: LocalRuleScope): boolean => (rule.scopeType || 'all') === 'all'

/** Whether the caller holds the permission on what the rule watches. */
export function isLocalRuleReached(rule: LocalRuleScope, reach: ConnectionReach): boolean {
  if (reach.all) return true
  return !watchesEveryCluster(rule) && reach.has(String(rule.scopeTarget ?? '').trim().split(':')[0])
}

export const LOCAL_RULE_REFUSED = 'This rule needs alerts.manage on its cluster, or on every cluster for a rule on all of them'
