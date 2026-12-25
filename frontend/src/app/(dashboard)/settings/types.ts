import type { ComponentType } from 'react'

import type { ConnectionDialogProps } from '@/components/settings/ConnectionDialog'
import type { SettingsNavTab } from '@/components/settings/SettingsNav'
import type { GatedTab } from '@/lib/settings/tabGating'

export type ConnectionType = ConnectionDialogProps['type']

/** One row of GET /api/v1/connections, as a provider reads it. */
export interface ConnectionRow {
  id: string
  name: string
  type: ConnectionType
  subType: string | null
  tenantId: string
  baseUrl: string
  behindProxy: boolean
  insecureTLS: boolean
  hasCeph: boolean
  cephExporterPort: number
  latitude: number | null
  longitude: number | null
  locationLabel: string | null
  country: string | null
  fingerprint: string | null
  tlsTrustKind: string | null
  tlsTrustFingerprint: string | null
  tlsCheckName: boolean
  tlsConfirmedBy: string | null
  tlsConfirmedAt: string | null
  sshEnabled: boolean
  sshPort: number
  sshUser: string
  sshAuthMethod: 'key' | 'password' | null
  sshUseSudo: boolean
  replicationNetwork: string | null
  warmZeroRateLimitMBps: number | null
  integrityCheckEnabled: boolean | null
  integrityRegionCount: number | null
  integrityRegionSizeMiB: number | null
  migrationMaxParallel: number | null
  migrationMaxPerNode: number | null
  migrationMaxPerSourceHost: number | null
  migrationSyncIntervalSec: number | null
  migrationCopyRateLimitPerHostMBps: number | null
  createdAt: string
  updatedAt: string
  hosts: { id: string; node: string; ip: string | null; enabled: boolean }[]
  /** User of an external hypervisor, never its password. */
  apiUser: string | null
  sshConfigured: boolean
  sshKeyConfigured: boolean
  sshPassConfigured: boolean
}

/** Error body of the API: a message, and the Zod errors by field when the input was refused. */
export interface ApiErrorBody {
  error?: string
  details?: { fieldErrors?: Record<string, string[] | undefined> }
}

/** One vDC placed on a connection. */
export interface ConnectionVdc {
  vdcName: string
  tenantId: string
}

/** The connection waiting for its delete confirmation. */
export interface PendingConnectionDelete {
  id: string
  type: ConnectionType
  typeName: string
}

/** One tab of the page: its navigation entry, its gates and the panel it shows. */
export type SettingsTab = SettingsNavTab & GatedTab & { component: ComponentType }
