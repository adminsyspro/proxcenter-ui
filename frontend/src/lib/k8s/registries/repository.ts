import { getTenantPrisma } from '@/lib/tenant'
import { encryptSecret, decryptSecret } from '@/lib/crypto/secret'
import type { RegistryConn, RegistryPublic, RegistryKind } from './types'
import type { RegistryInput } from './validate'

const MAX_CHECK_ERROR = 500

export function toPublicRegistry(row: any): RegistryPublic {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as RegistryKind,
    apiUrl: row.apiUrl,
    registryHost: row.registryHost,
    namespace: row.namespace ?? null,
    username: row.username ?? null,
    hasSecret: !!row.secretEnc,
    hasCa: !!row.caDataPem,
    insecureSkipTlsVerify: !!row.insecureSkipTlsVerify,
    lastCheckAt: row.lastCheckAt ? new Date(row.lastCheckAt).toISOString() : null,
    lastCheckOk: row.lastCheckOk ?? null,
    lastCheckError: row.lastCheckError ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  }
}

export function connOf(row: any): RegistryConn {
  return {
    kind: row.kind as RegistryKind,
    apiUrl: row.apiUrl,
    registryHost: row.registryHost,
    namespace: row.namespace,
    username: row.username,
    secret: row.secretEnc ? decryptSecret(row.secretEnc) : null,
    caDataPem: row.caDataPem,
    insecureSkipTlsVerify: row.insecureSkipTlsVerify,
  }
}

export async function listRegistries(tenantId: string): Promise<RegistryPublic[]> {
  const rows = await getTenantPrisma(tenantId).containerRegistry.findMany({ orderBy: { name: 'asc' } })
  return rows.map(toPublicRegistry)
}

/** The registry row (secret still encrypted), or null when it is not the tenant's. */
export async function findRegistry(tenantId: string, id: string): Promise<any | null> {
  return getTenantPrisma(tenantId).containerRegistry.findUnique({ where: { id } })
}

function dataOf(input: RegistryInput) {
  return {
    name: input.name,
    kind: input.kind,
    apiUrl: input.apiUrl,
    registryHost: input.registryHost,
    namespace: input.namespace,
    username: input.username,
    insecureSkipTlsVerify: input.insecureSkipTlsVerify,
    ...(input.caDataPem === undefined ? {} : { caDataPem: input.caDataPem }),
    ...(input.secret === undefined ? {} : { secretEnc: input.secret ? encryptSecret(input.secret) : null }),
  }
}

export async function createRegistry(tenantId: string, input: RegistryInput, createdBy: string | null): Promise<RegistryPublic> {
  const row = await getTenantPrisma(tenantId).containerRegistry.create({ data: { tenantId, ...dataOf(input), createdBy } })
  return toPublicRegistry(row)
}

/** A change of endpoint or credentials forgets the last check: it no longer says anything. */
export async function updateRegistry(tenantId: string, id: string, input: RegistryInput): Promise<RegistryPublic> {
  const row = await getTenantPrisma(tenantId).containerRegistry.update({
    where: { id },
    data: { ...dataOf(input), lastCheckAt: null, lastCheckOk: null, lastCheckError: null },
  })
  return toPublicRegistry(row)
}

export async function deleteRegistry(tenantId: string, id: string): Promise<void> {
  await getTenantPrisma(tenantId).containerRegistry.delete({ where: { id } })
}

export async function recordCheck(tenantId: string, id: string, ok: boolean, error: string | null): Promise<RegistryPublic> {
  const row = await getTenantPrisma(tenantId).containerRegistry.update({
    where: { id },
    data: { lastCheckAt: new Date(), lastCheckOk: ok, lastCheckError: error ? error.slice(0, MAX_CHECK_ERROR) : null },
  })
  return toPublicRegistry(row)
}

export function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === 'P2002'
}
