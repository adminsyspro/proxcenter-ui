import { NextResponse } from "next/server"

import { orchestratorServiceHeaders } from "@/lib/orchestrator/headers"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { withoutQuantitiesForCaller } from "@/lib/k8s/license/audience"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"


// Default community features when orchestrator is unavailable
const DEFAULT_COMMUNITY_FEATURES = {
  edition: 'community',
  features: [
    { id: 'dashboard', name: 'Dashboard', enabled: true },
    { id: 'inventory', name: 'Inventory', enabled: true },
    { id: 'backups', name: 'Backups', enabled: true },
    { id: 'storage', name: 'Storage', enabled: true },
    { id: 'drs', name: 'DRS', enabled: false },
    { id: 'firewall', name: 'Firewall', enabled: false },
    { id: 'microsegmentation', name: 'Microsegmentation', enabled: false },
    { id: 'rolling_updates', name: 'Rolling Updates', enabled: false },
    { id: 'ai_insights', name: 'AI Insights', enabled: false },
    { id: 'ai_actions', name: 'AI Approved Actions', enabled: false },
    { id: 'predictive_alerts', name: 'Predictive Alerts', enabled: false },
    { id: 'green_metrics', name: 'Green Metrics', enabled: false },
    { id: 'cross_cluster_migration', name: 'Cross Cluster Migration', enabled: false },
    { id: 'ceph_replication', name: 'Ceph Replication', enabled: false },
    { id: 'ldap', name: 'LDAP', enabled: false },
    { id: 'reports', name: 'Reports', enabled: false },
    { id: 'rbac', name: 'RBAC', enabled: false },
    { id: 'task_center', name: 'Task Center', enabled: false },
    { id: 'notifications', name: 'Notifications', enabled: false },
    { id: 'syslog_forwarding', name: 'Syslog / SIEM Forwarding', enabled: false },
    { id: 'platform_status', name: 'Platform Status', enabled: false },
    { id: 'cve_scanner', name: 'CVE Scanner', enabled: false },
    { id: 'white_label', name: 'White Label', enabled: false },
    { id: 'backup_restore_drills', name: 'Backup Restore Drills', enabled: false },
    { id: 'gpu_management', name: 'GPU Management', enabled: false },
    { id: 'showback', name: 'vDC Showback', enabled: false },
    { id: 'key_management', name: 'External KMS', enabled: false },
    { id: 'vdi', name: 'VDI', enabled: false },
  ],
  options: [],
}

export async function GET() {
  try {
    const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/license/features`, {
      headers: orchestratorServiceHeaders(),
      cache: "no-store",
    })

    const data = await res.json()

    if (!res.ok) {
      return NextResponse.json(
        { error: data?.error || `HTTP ${res.status}` },
        { status: res.status }
      )
    }

    // The option quantities (K8S nodes) are installation-wide: the provider side only.
    return NextResponse.json(await withoutQuantitiesForCaller(data))
  } catch (e: any) {
    console.error("License features fetch failed:", e?.message)

    // Return default community features when orchestrator is unavailable
    if (e?.message?.includes('ECONNREFUSED') ||
        e?.message?.includes('fetch failed') ||
        e?.message?.includes('timeout')) {
      return NextResponse.json(DEFAULT_COMMUNITY_FEATURES)
    }

    return NextResponse.json(
      { error: e?.message || "Failed to fetch license features" },
      { status: 500 }
    )
  }
}
