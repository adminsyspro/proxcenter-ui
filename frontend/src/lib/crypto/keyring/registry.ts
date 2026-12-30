// Where the frontend's side of the database keeps sealed values (roadmap#311).
//
// Every table of the configuration backup: the backup already opens every
// secret it holds (lib/config-backup), whole columns and values inside a JSON
// document alike, so the migration scans the same tables the same way. The
// columns below hold secrets outside those tables. The orchestrator migrates
// the sealed columns of its own tables that are not in the backup
// (internal/crypto/keyring/registry.go).

import { BACKUP_TABLES } from '@/lib/config-backup/tables'

export interface SealedColumn {
  table: string
  column: string
  /** Seal a value found in clear (a column that predates its encryption). */
  sealPlaintext?: boolean
}

export const EXTRA_SEALED_COLUMNS: SealedColumn[] = [
  { table: 'tls_acme_accounts', column: 'key_encrypted' },
  { table: 'kubernetes_clusters', column: 'credential_enc' },
  { table: 'k8s_metrics_sources', column: 'token_enc' },
  { table: 'k8s_csi_identities', column: 'token_enc' },
  { table: 'container_registries', column: 'secret_enc' },
  { table: 'backup_targets', column: 'secret_key_enc' },
  // VDI (roadmap#285): the Windows accounts, those that join the domains, and the key of the broker.
  { table: 'vdi_desktops', column: 'windows_password_enc' },
  { table: 'vdi_domains', column: 'bind_password_enc' },
  { table: 'vdi_broker_identity', column: 'key_enc' },
  // The OIDC id_token kept for the sign-out hint: personal data, sealed
  // since roadmap#311, read in clear when it predates that.
  { table: 'sessions', column: 'id_token', sealPlaintext: true },
]

/** The backup tables, scanned column by column for sealed values. */
export function scannedTables(): string[] {
  return BACKUP_TABLES.map(t => t.name)
}
