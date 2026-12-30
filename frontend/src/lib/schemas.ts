// src/lib/schemas.ts
// Zod validation schemas for API route inputs

import { z } from 'zod'
import { MIGRATION_LIMIT_MAX } from '@/lib/migration/migration-limits'
import { SYNC_INTERVAL_MAX_SEC, SYNC_INTERVAL_MIN_SEC } from './migration/warm/sync-interval'
import { ZERO_RATE_LIMIT_MAX_MBPS, ZERO_RATE_UNLIMITED } from './migration/warm/zero-rate'
import { COPY_RATE_MAX_MBPS, COPY_RATE_UNLIMITED } from './migration/warm/copy-rate'
import { INTEGRITY_REGION_COUNT_MAX, INTEGRITY_REGION_SIZE_MIB_MAX } from './migration/integrity-settings'

import type { BroadcastInput } from '@/lib/broadcast/types'
import { isValidCidr } from '@/lib/net/cidr'
import { CUSTOM_FILE_MAX_LENGTH, CUSTOM_FILE_SLOTS, isValidCustomFile } from '@/lib/templates/cloudInitCustomFile'
import { DEPLOY_BIOS, DEPLOY_DISK_BUSES, DEPLOY_DISPLAYS, DEPLOY_MACHINES } from '@/lib/templates/deployHardware'

// ─── Connections ───────────────────────────────────────────────────────────────

/**
 * A non-empty replication network must be an IPv4 or IPv6 CIDR. A request that
 * disables SSH is exempt: the routes null the field in that case, and a stale
 * value left in the dialog's hidden field must not turn the save into a 400.
 */
function refineReplicationNetwork(data: { sshEnabled?: boolean; replicationNetwork?: string | null }, ctx: z.RefinementCtx) {
  if (data.sshEnabled === false) return
  const value = data.replicationNetwork
  if (value && !isValidCidr(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'replicationNetwork must be a CIDR such as 10.10.50.0/24',
      path: ['replicationNetwork'],
    })
  }
}

/** POST /api/v1/connections — create a Proxmox connection */

const migrationLimitSchema = z.number().int().min(1).max(MIGRATION_LIMIT_MAX).nullable().optional()
const migrationSyncIntervalSchema = z.number().int().min(SYNC_INTERVAL_MIN_SEC).max(SYNC_INTERVAL_MAX_SEC).nullable().optional()
const copyRatePerHostSchema = z.number().int().min(COPY_RATE_UNLIMITED).max(COPY_RATE_MAX_MBPS).nullable().optional()

export const createConnectionSchema = z.object({
  name: z.string().min(1, 'name is required').transform(s => s.trim()),
  type: z.enum(['pve', 'pbs', 'vmware', 'xcpng', 'hyperv', 'nutanix']).default('pve'),
  // Provider-only: create the connection directly owned by an MSP tenant
  // (omit, or 'default', for the provider pool). Validated in the route.
  ownerTenantId: z.string().optional(),
  baseUrl: z.string().min(1, 'baseUrl is required').transform(s => s.trim().replace(/(?<!\/)\/+$/, '')),
  behindProxy: z.boolean().default(false),
  insecureTLS: z.boolean().default(false),
  // PVE/PBS (roadmap#226): the certificate fingerprint the operator confirmed
  // in the window the first, refused attempt returned (code tls_confirmation_required).
  tlsConfirmFingerprint: z.string().regex(/^[0-9A-Fa-f:]{64,95}$/).optional(),
  hasCeph: z.boolean().default(false),
  cephExporterPort: z.number().int().min(1).max(65535).default(9926),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  locationLabel: z.string().nullable().optional(),
  country: z.string().length(2).regex(/^[A-Za-z]{2}$/).transform(s => s.toUpperCase()).nullable().optional(),
  apiToken: z.string().transform(s => s.trim()).optional().default(''),

  // VMware ESXi fields
  subType: z.enum(['esxi', 'vcenter', 'xo', 'xapi']).optional(),
  vmwareUser: z.string().transform(s => s.trim()).optional().default(''),
  vmwarePassword: z.string().optional().default(''),
  vmwareDatacenter: z.string().transform(s => s.trim()).optional().default(''),

  // Hyper-V fields
  hypervShareName: z.string().transform(s => s.trim()).optional().default('VMs'),

  // SSH fields
  sshEnabled: z.boolean().default(false),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshUser: z.string().transform(s => s.trim()).default('root'),
  sshAuthMethod: z.enum(['key', 'password']).nullable().optional(),
  sshKey: z.nullable(z.string().transform(s => s.trim())).optional(),
  sshPassphrase: z.nullable(z.string().transform(s => s.trim())).optional(),
  sshPassword: z.nullable(z.string().transform(s => s.trim())).optional(),
  sshUseSudo: z.boolean().default(false),
  // Site Recovery replication network (CIDR), PVE only. Empty or null clears it.
  replicationNetwork: z.nullable(z.string().transform(s => s.trim())).optional(),
  // Warm migration zeroing cap (roadmap#45), PVE only: MB/s, 0 = unlimited,
  // null clears it. Ignored without the migration feature (Enterprise).
  warmZeroRateLimitMBps: z.number().int().min(ZERO_RATE_UNLIMITED).max(ZERO_RATE_LIMIT_MAX_MBPS).nullable().optional(),
  // Post-copy integrity check of migrations into this cluster (roadmap#1),
  // PVE only, Enterprise only; null = the default.
  integrityCheckEnabled: z.boolean().nullable().optional(),
  integrityRegionCount: z.number().int().min(0).max(INTEGRITY_REGION_COUNT_MAX).nullable().optional(),
  integrityRegionSizeMiB: z.number().int().min(1).max(INTEGRITY_REGION_SIZE_MIB_MAX).nullable().optional(),
  // Bulk migration limits (ui#1332), Enterprise only; null = the default. The
  // cluster and per-node limits belong to a PVE target, the per-host limit to
  // a VMware source (lib/migration/migration-limits).
  migrationMaxParallel: migrationLimitSchema,
  migrationMaxPerNode: migrationLimitSchema,
  migrationMaxPerSourceHost: migrationLimitSchema,
  // Seconds between two delta passes of a warm migration waiting for a manual
  // cutover, on a VMware or XCP-ng source (lib/migration/warm/sync-interval).
  migrationSyncIntervalSec: migrationSyncIntervalSchema,
  // Cap in MB/s on the warm copies reading from one host of a VMware or XCP-ng
  // source (lib/migration/warm/copy-rate-governor); 0 or null = no cap.
  migrationCopyRateLimitPerHostMBps: copyRatePerHostSchema,
}).superRefine((data, ctx) => {
  // PVE/PBS require apiToken
  if ((data.type === 'pve' || data.type === 'pbs') && !data.apiToken) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'apiToken is required for PVE/PBS connections',
      path: ['apiToken'],
    })
  }
  // VMware requires username + password
  if (data.type === 'vmware') {
    if (!data.vmwareUser) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'vmwareUser is required', path: ['vmwareUser'] })
    }
    if (!data.vmwarePassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'vmwarePassword is required', path: ['vmwarePassword'] })
    }
  }
  // Hyper-V requires username + password
  if (data.type === 'hyperv') {
    if (!data.vmwareUser) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Hyper-V username is required', path: ['vmwareUser'] })
    }
    if (!data.vmwarePassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Hyper-V password is required', path: ['vmwarePassword'] })
    }
  }
  // XCP-ng (XO) requires username + password
  if (data.type === 'xcpng') {
    if (!data.vmwareUser) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'XO username is required', path: ['vmwareUser'] })
    }
    if (!data.vmwarePassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'XO password is required', path: ['vmwarePassword'] })
    }
  }
  if (data.sshEnabled) {
    if (!data.sshAuthMethod) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "sshAuthMethod must be 'key' or 'password' when SSH is enabled",
        path: ['sshAuthMethod'],
      })
    }
    if (data.sshAuthMethod === 'key' && !data.sshKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "sshKey is required when sshAuthMethod is 'key'",
        path: ['sshKey'],
      })
    }
    if (data.sshAuthMethod === 'password' && !data.sshPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "sshPassword is required when sshAuthMethod is 'password'",
        path: ['sshPassword'],
      })
    }
  }
  refineReplicationNetwork(data, ctx)
})

/** PATCH /api/v1/connections/[id] — update a connection (all fields optional) */
export const updateConnectionSchema = z.object({
  name: z.string().min(1).transform(s => s.trim()).optional(),
  type: z.enum(['pve', 'pbs', 'vmware', 'xcpng', 'hyperv', 'nutanix']).optional(),
  baseUrl: z.string().min(1).transform(s => s.trim().replace(/(?<!\/)\/+$/, '')).optional(),
  behindProxy: z.boolean().optional(),
  insecureTLS: z.boolean().optional(),
  tlsConfirmFingerprint: z.string().regex(/^[0-9A-Fa-f:]{64,95}$/).optional(),
  hasCeph: z.boolean().optional(),
  cephExporterPort: z.number().int().min(1).max(65535).optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  locationLabel: z.string().nullable().optional(),
  country: z.string().length(2).regex(/^[A-Za-z]{2}$/).transform(s => s.toUpperCase()).nullable().optional(),
  tags: z.string().nullable().optional(),
  apiToken: z.string().transform(s => s.trim()).optional(),

  // VMware ESXi fields
  subType: z.enum(['esxi', 'vcenter', 'xo', 'xapi']).nullable().optional(),
  vmwareUser: z.string().transform(s => s.trim()).optional(),
  vmwarePassword: z.string().optional(),
  vmwareDatacenter: z.string().transform(s => s.trim()).nullable().optional(),

  // SSH fields
  sshEnabled: z.boolean().optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().transform(s => s.trim()).optional(),
  sshAuthMethod: z.enum(['key', 'password']).nullable().optional(),
  sshKey: z.nullable(z.string().transform(s => s.trim())).optional(),
  sshPassphrase: z.nullable(z.string().transform(s => s.trim())).optional(),
  sshPassword: z.nullable(z.string().transform(s => s.trim())).optional(),
  sshUseSudo: z.boolean().optional(),
  replicationNetwork: z.nullable(z.string().transform(s => s.trim())).optional(),
  // Warm migration zeroing cap (roadmap#45), PVE only: MB/s, 0 = unlimited,
  // null clears it. Ignored without the migration feature (Enterprise).
  warmZeroRateLimitMBps: z.number().int().min(ZERO_RATE_UNLIMITED).max(ZERO_RATE_LIMIT_MAX_MBPS).nullable().optional(),
  // Post-copy integrity check of migrations into this cluster (roadmap#1),
  // PVE only, Enterprise only; null = the default.
  integrityCheckEnabled: z.boolean().nullable().optional(),
  integrityRegionCount: z.number().int().min(0).max(INTEGRITY_REGION_COUNT_MAX).nullable().optional(),
  integrityRegionSizeMiB: z.number().int().min(1).max(INTEGRITY_REGION_SIZE_MIB_MAX).nullable().optional(),
  // Bulk migration limits (ui#1332), Enterprise only; null = the default. The
  // cluster and per-node limits belong to a PVE target, the per-host limit to
  // a VMware source (lib/migration/migration-limits).
  migrationMaxParallel: migrationLimitSchema,
  migrationMaxPerNode: migrationLimitSchema,
  migrationMaxPerSourceHost: migrationLimitSchema,
  // Seconds between two delta passes of a warm migration waiting for a manual
  // cutover, on a VMware or XCP-ng source (lib/migration/warm/sync-interval).
  migrationSyncIntervalSec: migrationSyncIntervalSchema,
  // Cap in MB/s on the warm copies reading from one host of a VMware or XCP-ng
  // source (lib/migration/warm/copy-rate-governor); 0 or null = no cap.
  migrationCopyRateLimitPerHostMBps: copyRatePerHostSchema,
}).superRefine((data, ctx) => {
  refineReplicationNetwork(data, ctx)
})

// ─── Alerts ────────────────────────────────────────────────────────────────────

/** POST /api/v1/alerts — create / upsert an alert */
export const createAlertSchema = z.object({
  severity: z.string().min(1, 'severity is required'),
  message: z.string().min(1, 'message is required'),
  source: z.string().min(1, 'source is required'),
  sourceType: z.string().optional(),
  entityType: z.string().nullable().optional(),
  entityId: z.string().nullable().optional(),
  entityName: z.string().nullable().optional(),
  metric: z.string().nullable().optional(),
  currentValue: z.number().nullable().optional(),
  threshold: z.number().nullable().optional(),
})

/** PATCH /api/v1/alerts — batch update alert statuses */
/** Alert ids sent by a client: strings, at most 500 per request (roadmap#223). */
const alertIdsField = z.array(z.string().min(1)).min(1, 'ids array is required').max(500, 'at most 500 ids')

export const patchAlertsSchema = z.object({
  ids: alertIdsField,
  action: z.enum(['acknowledge', 'resolve', 'reopen']),
  /** Ignored unless it is the session's own name or e-mail: the acknowledger is the session's. */
  userId: z.string().optional(),
})

/** DELETE /api/v1/alerts/batch */
export const deleteAlertsBatchSchema = z.object({ ids: alertIdsField })

/** POST /api/v1/alerts/silence — mute an alert */
export const silenceAlertSchema = z.object({
  fingerprint: z.string().min(1, 'fingerprint is required'),
  duration: z.enum(['1h', '6h', '24h', '7d', 'indefinite']),
  reason: z.string().optional(),
})

/** Single alert item inside the sync array */
const syncAlertItemSchema = z.object({
  severity: z.string().min(1),
  message: z.string().min(1),
  source: z.string().min(1),
  sourceType: z.string().optional(),
  entityType: z.string().nullable().optional(),
  entityId: z.string().nullable().optional(),
  entityName: z.string().nullable().optional(),
  metric: z.string().nullable().optional(),
  currentValue: z.number().nullable().optional(),
  threshold: z.number().nullable().optional(),
})

/** POST /api/v1/alerts/sync — bulk sync alerts */
export const syncAlertsSchema = z.object({
  alerts: z.array(syncAlertItemSchema),
})

// ─── VM / CT operations ────────────────────────────────────────────────────────

/** POST .../clone — clone a VM or container */
export const cloneVmSchema = z.object({
  newid: z.union([z.number().int().min(100), z.string().min(1)])
    .transform(v => Number(v)),
  // All other Proxmox clone params are optional and passed through
  name: z.string().optional(),
  description: z.string().optional(),
  pool: z.string().optional(),
  snapname: z.string().optional(),
  storage: z.string().optional(),
  format: z.enum(['raw', 'qcow2', 'vmdk']).optional(),
  full: z.union([z.boolean(), z.number()]).optional(),
  target: z.string().optional(),
  // ProxCenter-only: register the clone as an HA resource once PVE finished
  // cloning (#181). Never forwarded to the PVE clone call.
  ha: z.boolean().optional(),
}).passthrough() // allow extra Proxmox params to pass through

/** POST .../migrate — migrate a VM or container */
export const migrateVmSchema = z.object({
  target: z.string().min(1, 'Target node is required'),
  online: z.boolean().default(true),
  targetstorage: z.string().optional(),
  withLocalDisks: z.boolean().optional(),
})

/** POST .../disk/resize — resize a disk */
export const resizeDiskSchema = z.object({
  disk: z.string().min(1, 'Disk name is required (e.g., scsi0)'),
  size: z.string().min(1, 'Size is required (e.g., +10G)'),
})

/** POST .../disk/move — move a disk to another storage */
export const moveDiskSchema = z.object({
  disk: z.string().min(1, 'Disk name is required (e.g., scsi0)'),
  storage: z.string().min(1, 'Target storage is required'),
  deleteSource: z.boolean().default(true),
  format: z.string().optional(),
})

// ─── Custom Images ──────────────────────────────────────────────────────────

/** One more cluster holding a copy of a volume-mode custom image (#44). */
const customImageLocationSchema = z.object({
  connectionId: z.string().min(1).max(200),
  node: z.string().min(1).max(200),
  volumeId: z.string().min(1).max(200),
})

/** POST /api/v1/templates/custom-images — create a custom image */
export const createCustomImageSchema = z.object({
  name: z.string().min(1, 'name is required').max(100).transform(s => s.trim()),
  vendor: z.string().max(50).default('custom').transform(s => s.trim()),
  version: z.string().max(50).default('').transform(s => s.trim()),
  arch: z.string().max(20).default('amd64').transform(s => s.trim()),
  format: z.enum(['qcow2', 'raw', 'vmdk', 'img', 'iso']).default('qcow2'),
  sourceType: z.enum(['url', 'volume']),
  downloadUrl: z.string().url().nullable().optional(),
  checksumUrl: z.string().url().nullable().optional(),
  // Only for an internal server with a self-signed certificate: the node then
  // downloads the image without verifying who answers.
  insecureTls: z.boolean().default(false),
  volumeId: z.string().max(200).nullable().optional(),
  sourceConnectionId: z.string().min(1).max(200).nullable().optional(),
  sourceNode: z.string().min(1).max(200).nullable().optional(),
  extraLocations: z.array(customImageLocationSchema).max(32).default([]),
  defaultDiskSize: z.string().regex(/^\d+G$/, 'Must be like "20G"').default('20G'),
  minMemory: z.number().int().min(128).max(1048576).default(512),
  recommendedMemory: z.number().int().min(128).max(1048576).default(2048),
  minCores: z.number().int().min(1).max(128).default(1),
  recommendedCores: z.number().int().min(1).max(128).default(2),
  ostype: z.string().max(20).default('l26'),
  tags: z.string().max(200).nullable().optional(),
  // Provider-only flag: if true and the caller is on the 'default' tenant,
  // the image becomes part of the shared catalogue visible to every tenant.
  // The route enforces the provider check; here we just accept the input.
  isShared: z.boolean().default(false),
  grantTenantIds: z.array(z.string().min(1).max(64)).max(500).optional(),
}).superRefine((data, ctx) => {
  if (data.sourceType === 'url' && !data.downloadUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'downloadUrl is required when sourceType is "url"',
      path: ['downloadUrl'],
    })
  }
  if (data.sourceType === 'volume' && !data.volumeId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'volumeId is required when sourceType is "volume"',
      path: ['volumeId'],
    })
  }
})

/** PUT /api/v1/templates/custom-images/[id] — update a custom image */
export const updateCustomImageSchema = z.object({
  name: z.string().min(1).max(100).transform(s => s.trim()).optional(),
  vendor: z.string().max(50).transform(s => s.trim()).optional(),
  version: z.string().max(50).transform(s => s.trim()).optional(),
  arch: z.string().max(20).transform(s => s.trim()).optional(),
  format: z.enum(['qcow2', 'raw', 'vmdk', 'img', 'iso']).optional(),
  sourceType: z.enum(['url', 'volume']).optional(),
  downloadUrl: z.string().url().nullable().optional(),
  checksumUrl: z.string().url().nullable().optional(),
  insecureTls: z.boolean().optional(),
  volumeId: z.string().max(200).nullable().optional(),
  sourceConnectionId: z.string().min(1).max(200).nullable().optional(),
  sourceNode: z.string().min(1).max(200).nullable().optional(),
  extraLocations: z.array(customImageLocationSchema).max(32).optional(),
  defaultDiskSize: z.string().regex(/^\d+G$/).optional(),
  minMemory: z.number().int().min(128).max(1048576).optional(),
  recommendedMemory: z.number().int().min(128).max(1048576).optional(),
  minCores: z.number().int().min(1).max(128).optional(),
  recommendedCores: z.number().int().min(1).max(128).optional(),
  ostype: z.string().max(20).optional(),
  tags: z.string().max(200).nullable().optional(),
  isShared: z.boolean().optional(),
  // Provider-only (#903): tenants this entry is granted to, replacing the
  // current per-tenant grants. Per-vDC grants live on the vDC (admin/vdcs).
  grantTenantIds: z.array(z.string().min(1).max(64)).max(500).optional(),
})

// ─── Templates / Blueprints ──────────────────────────────────────────────────

/** Firmware, machine, TPM, disk bus and display of a deployed VM (#181). */
const deployFirmwareShape = {
  bios: z.enum(DEPLOY_BIOS).optional(),
  machine: z.enum(DEPLOY_MACHINES).optional(),
  tpm: z.boolean().optional(),
  diskBus: z.enum(DEPLOY_DISK_BUSES).optional(),
  vga: z.enum(DEPLOY_DISPLAYS).optional(),
}

// Custom cloud-init file (roadmap#289): a snippet the administrator placed on
// a storage, `<storage>:snippets/<file>`, handed over as vendor-data (default)
// or as the whole user-data. An empty field means none.
const cloudInitCustomFileShape = {
  customFile: z.string().trim().max(CUSTOM_FILE_MAX_LENGTH)
    .refine(v => v === '' || isValidCustomFile(v), 'customFile must be like "local:snippets/base.yaml"')
    .optional()
    .transform(v => v || undefined),
  customFileSlot: z.enum(CUSTOM_FILE_SLOTS).optional(),
}

/** POST /api/v1/templates/blueprints — create a blueprint */
export const createBlueprintSchema = z.object({
  name: z.string().min(1, 'name is required').max(100).transform(s => s.trim()),
  description: z.string().max(500).nullable().optional(),
  imageSlug: z.string().min(1, 'imageSlug is required'),
  hardware: z.object({
    cores: z.number().int().min(1).max(128).default(2),
    sockets: z.number().int().min(1).max(4).default(1),
    memory: z.number().int().min(128).max(1048576).default(2048),
    diskSize: z.string().regex(/^\d+G$/, 'diskSize must be like "20G"').default('20G'),
    scsihw: z.string().default('virtio-scsi-single'),
    networkModel: z.string().default('virtio'),
    networkBridge: z.string().default('vmbr0'),
    vlanTag: z.number().int().min(1).max(4094).nullable().optional(),
    ostype: z.string().default('l26'),
    agent: z.boolean().default(true),
    cpu: z.string().default('host'),
    // Firmware and bus a deployment from this blueprint reuses (#181).
    ...deployFirmwareShape,
  }),
  cloudInit: z.object({
    ciuser: z.string().optional(),
    sshKeys: z.string().optional(),
    ipconfig0: z.string().default('ip=dhcp'),
    nameserver: z.string().optional(),
    searchdomain: z.string().optional(),
    ...cloudInitCustomFileShape,
  }).nullable().optional(),
  tags: z.string().max(200).nullable().optional(),
  isPublic: z.boolean().default(true),
  // Provider-only (#903), same contract as a custom image: `isShared` opens
  // the blueprint to every tenant, `grantTenantIds` to the listed ones.
  isShared: z.boolean().optional(),
  grantTenantIds: z.array(z.string().min(1).max(64)).max(500).optional(),
})

/** POST /api/v1/templates/deploy — deploy a VM from image/blueprint */
export const deploySchema = z.object({
  connectionId: z.string().min(1, 'connectionId is required'),
  node: z.string().min(1, 'node is required'),
  storage: z.string().min(1, 'storage is required'),
  // ISO-mode only: separate storage that holds the boot ISO. Required when
  // the resolved image is an install-media ISO (image.format === 'iso').
  isoStorage: z.string().optional(),
  vmid: z.number().int().min(100).max(999999999),
  // Proxmox VM names follow DNS-hostname rules (RFC 1123): a label may start
  // with a digit, so names like "2604-kdcs-002" are valid (see issue #522).
  vmName: z.string().max(63).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Invalid VM name').optional(),
  imageSlug: z.string().min(1, 'imageSlug is required'),
  blueprintId: z.string().optional(),
  hardware: z.object({
    cores: z.number().int().min(1).max(128).default(2),
    sockets: z.number().int().min(1).max(4).default(1),
    memory: z.number().int().min(128).max(1048576).default(2048),
    diskSize: z.string().regex(/^\d+G$/, 'diskSize must be like "20G"').default('20G'),
    scsihw: z.string().default('virtio-scsi-single'),
    networkModel: z.string().default('virtio'),
    networkBridge: z.string().default('vmbr0'),
    vlanTag: z.number().int().min(1).max(4094).nullable().optional(),
    ostype: z.string().default('l26'),
    agent: z.boolean().default(true),
    cpu: z.string().default('host'),
    // UEFI (ovmf + efidisk0 with pre-enrolled-keys=1) is required for
    // Windows 10/11/Server 2025, ISO installs and disk images alike (#181).
    // Unset fields keep the pipeline defaults (deployHardware.ts).
    ...deployFirmwareShape,
  }),
  // Register the new VM as an HA resource once created (#181). Needs
  // node.manage on the connection and a shared target storage.
  ha: z.boolean().optional(),
  // Start the VM once deployed (the wizard's behaviour). `false` leaves it
  // stopped, for an API client that still has disks and NICs to add
  // (roadmap#265). An ISO deployment always stays stopped.
  start: z.boolean().default(true),
  cloudInit: z.object({
    ciuser: z.string().optional(),
    cipassword: z.string().optional(),
    sshKeys: z.string().optional(),
    ipconfig0: z.string().default('ip=dhcp'),
    nameserver: z.string().optional(),
    searchdomain: z.string().optional(),
    ...cloudInitCustomFileShape,
  }).nullable().optional(),
  // ISO-mode network reservation: tenant pre-declares the IP/MAC the OS
  // installer will configure manually (no cloud-init = PVE can't push
  // ipconfigN). When the chosen bridge is an IPAM-managed VNet, both
  // fields are required so the IPAM stays in sync with what the tenant
  // will type in the installer. Ignored outside ISO mode.
  staticIp: z.string().optional(),
  staticMac: z.string().regex(/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/).optional(),
  saveAsBlueprint: z.boolean().default(false),
  blueprintName: z.string().max(100).optional(),
  // Provider only: deploy into this tenant vDC instead of the provider's own
  // infrastructure (roadmap#65). Authorised by the route, not here.
  targetVdcId: z.string().min(1).optional(),
})

// ─── Broadcast banner ────────────────────────────────────────────────────────

/** Anchored, no nested quantifiers: keeps Sonar S5852 quiet. */
const HEX_COLOUR = /^#[0-9a-fA-F]{6}$/

/** Anchored, fixed reps, no nested quantifier: S5852-safe. */
const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/

/**
 * `new Date()` silently rolls an impossible calendar date forward instead of
 * rejecting it (2026-02-30 becomes 2026-03-02), so a direct API caller could
 * silently schedule a window on a different day than requested. A browser
 * datetime-local field cannot produce such a string, but this closes the
 * hole for any string that looks like an ISO date. Anything else (a Date
 * instance, a non-ISO-looking string) is left to the existing NaN check.
 */
function isRoundTrippableDate(raw: string): boolean {
  const match = ISO_DATE_PREFIX.exec(raw)
  if (!match) return true
  const [, year, month, day] = match
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) return true
  return (
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() + 1 === Number(month) &&
    parsed.getUTCDate() === Number(day)
  )
}

const optionalDate = z
  .union([z.string(), z.date()])
  .nullish()
  .refine(v => typeof v !== 'string' || v === '' || isRoundTrippableDate(v), 'Invalid date')
  .transform(v => (v === null || v === undefined || v === '' ? null : new Date(v)))
  .refine(v => v === null || !Number.isNaN(v.getTime()), 'Invalid date')

/** POST/PUT /api/v1/settings/broadcast — create or update a broadcast banner */
export const broadcastMessageSchema = z
  .object({
    message: z.string().transform(s => s.trim()).refine(s => s.length >= 1, 'message is required').refine(s => s.length <= 500, 'message is too long'),
    bgColor: z.string().regex(HEX_COLOUR, 'bgColor must be #rrggbb'),
    fgColor: z.string().regex(HEX_COLOUR, 'fgColor must be #rrggbb'),
    dismissible: z.boolean().default(true),
    enabled: z.boolean().default(true),
    startsAt: optionalDate,
    endsAt: optionalDate,
    targetKind: z.enum(['all', 'tenants', 'roles']),
    targetIds: z.array(z.string().min(1)).default([]),
  })
  .superRefine((data, ctx) => {
    if (data.targetKind !== 'all' && data.targetIds.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'targetIds is required for this target', path: ['targetIds'] })
    }
    if (data.startsAt && data.endsAt && data.endsAt.getTime() <= data.startsAt.getTime()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'endsAt must be after startsAt', path: ['endsAt'] })
    }
  })
  .transform((data): BroadcastInput => ({
    // zod v4 infers the transform-bearing fields as optional and drops `null`
    // from their output types, although each is always present after a
    // successful parse (verified for minimal input, explicit nulls, empty
    // strings and a fully populated payload). Pinning the contract here, once,
    // keeps every consumer cast-free — and listing the fields explicitly means
    // a new column added to the model cannot silently widen this payload.
    message: data.message as string,
    bgColor: data.bgColor,
    fgColor: data.fgColor,
    dismissible: data.dismissible,
    enabled: data.enabled,
    startsAt: data.startsAt ?? null,
    endsAt: data.endsAt ?? null,
    targetKind: data.targetKind,
    targetIds: data.targetKind === 'all' ? [] : data.targetIds,
  }))
