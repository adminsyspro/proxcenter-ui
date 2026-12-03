import type { ReactNode } from 'react'

/** Translation function as the components of this page receive it. */
export type Translate = (key: string, values?: Record<string, string | number | Date>) => string

/** One archive of a PBS snapshot (`files` of the snapshot list). */
export interface PbsBackupFile {
  filename: string
  'crypt-mode'?: string
  size?: number
}

/** PBS verification record of a snapshot. */
export interface PbsVerification {
  state?: string
  'last-run'?: number
}

/**
 * One snapshot row of GET /api/v1/pbs/[id]/backups. `files` and
 * `verification` are dropped by `slim=1`, and the cache may lose nested
 * fields, hence the optional ones.
 */
export interface PbsBackup {
  id: string
  datastore: string
  namespace: string
  backupType: string
  backupId: string
  vmName: string
  backupTime: number
  backupTimeIso: string
  backupTimeFormatted?: string
  size?: number
  sizeFormatted?: string
  files?: PbsBackupFile[]
  fileCount?: number
  verification?: PbsVerification | null
  verified?: boolean
  verifiedAt?: string | null
  protected?: boolean
  owner?: string
  comment?: string
}

/** (datastore, namespace) to vDC binding of the backups response. */
export interface VdcBinding {
  datastore: string
  namespace: string
  vdcId: string
  vdcName: string
  tenantName?: string
}

export interface VdcInfo {
  vdcName: string
  vdcId?: string
  tenantName?: string
}

export interface BackupCellParams {
  row: PbsBackup
  value: unknown
  field: string
}

/** Column of the backups table, a subset of the DataGrid column it replaced. */
export interface BackupColumn {
  field: string
  headerName: string
  width?: number
  minWidth?: number
  flex?: number
  align?: 'left' | 'center' | 'right'
  headerAlign?: 'left' | 'center' | 'right'
  sortable?: boolean
  valueGetter?: (value: unknown, row: PbsBackup) => unknown
  renderCell?: (params: BackupCellParams) => ReactNode
}

export interface PaginationModel {
  page: number
  pageSize: number
}
