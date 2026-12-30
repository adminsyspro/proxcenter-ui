// src/app/api/v1/connections/[id]/route.ts
import { NextResponse } from "next/server"
import { migrationLimitFields } from "@/lib/migration/migration-limits"

import { getSessionPrisma, getCurrentTenantId } from "@/lib/tenant"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"
import { tenantBaseUrlRefusal } from "@/lib/net/base-url-guard"
import { prisma as globalPrisma } from "@/lib/db/prisma"
import { maskingScope } from "@/lib/tenant/infraScope"
import { resolveCallerInfraScope } from "@/lib/tenant/iaasGuard"
import { iaasConnectionView } from "@/lib/connections/iaasView"
import { cephVisibleTo } from "@/lib/ceph/tenantVisibility"
import { encryptSecret, decryptSecret } from "@/lib/crypto/secret"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { invalidateConnectionCache } from "@/lib/connections/getConnection"
import { invalidateInventoryCache } from "@/lib/cache/inventoryCache"
import { invalidateGuestIpIndex } from "@/lib/cache/guestIpCache"
import { evictGuestCoverage } from "@/lib/firewall/guestCoverage"
import { evictGroupUsage } from "@/lib/firewall/groupUsage"
import { updateConnectionSchema } from "@/lib/schemas"
import { orchestratorFetch } from "@/lib/orchestrator/client"
import { connectionUsage, isBlocked, type ConnectionUsage } from "@/lib/connections/connectionUsage"
import { pveFetch } from "@/lib/proxmox/client"
import { detectCeph } from "@/lib/ceph/cephNode"
import { clearNodeIpCache } from "@/lib/ceph/exporter"
import { discoverNodeIps } from "@/lib/proxmox/discoverNodeIps"
import { TLS_TRUST_SELECT, tlsTrustColumns, tlsTrustFromRow, type TlsTrust } from "@/lib/proxmox/tlsTrust"
import { TlsProbeError, connectionOrigin } from "@/lib/proxmox/tlsCapture"
import { savedSecretDue } from "@/lib/connections/savedSecretDue"
import { secretRetypeBody } from "@/lib/crypto/savedSecret"
import { TlsConfirmationRequired, confirmationResponseBody, confirmingActor, establishTrust } from "@/lib/connections/tlsTrustService"
import { getConnectionOwnerPrisma } from "@/lib/connections/ownerPrisma"
import { xcpngSubTypeOf } from "@/lib/xcpng/source"
import { normalizeXapiBaseUrl } from "@/lib/xcpng/xapi-client"
import { hasServerFeature } from "@/lib/auth/requireEnterprise"
import { Features } from "@/lib/license/features"
import { withAudit } from "@/lib/audit/withAudit"
import { forgetHostKeysOf, hostKeysOwnedBy } from "@/lib/ssh/hostKeyAccess"
import { ABANDON_TX, abandonVdiPools } from "@/lib/vdi/abandonPools"
import { areGivenUp, vdiPoolsGivenUp, VdiPoolsRemainError } from "@/lib/vdi/poolsRemain"

/** Warm migration settings are Enterprise (migration feature). */
const migrationFeatureLicensed = () => hasServerFeature(Features.VMWARE_MIGRATION)

export const runtime = "nodejs"

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const params = await Promise.resolve(ctx.params)
    const id = (params as any)?.id

    if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

    // RBAC: Check connection.view permission
    const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id)

    if (denied) return denied

    // Read access spans the caller's own tenant connections AND any
    // provider-owned connection referenced by their vDC scope (PVE via
    // vdcs.connection_id, PBS via vdc_pbs_namespaces). Mutations stay
    // in the tenant that owns the connection (PATCH/DELETE below).
    // Object route (design ruling §5): full union — a deep link to another
    // vDC's resource must keep working in any view context. The scope is the
    // one of the tenant the principal carries (lib/tenant/iaasGuard).
    const caller = await resolveCallerInfraScope()
    if (caller.ok === false) return caller.response
    const { infra, tenantId } = caller
    const vdcScope = maskingScope(infra)

    const connection = await globalPrisma.connection.findUnique({
      where: { id },
    })

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    const ownsConnection = (connection as any).tenantId === tenantId
    const allowedByVdc = !!vdcScope && (vdcScope.connectionIds.has(id) || vdcScope.pbsConnectionIds.has(id))
    const allowedByProvider = infra.kind === 'provider'
    if (!ownsConnection && !allowedByVdc && !allowedByProvider) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    // An IaaS tenant reaches this provider connection through its vDC: it
    // gets the name and type, never the address or the SSH settings.
    if (infra.kind === "iaas") {
      return NextResponse.json({ data: iaasConnectionView(connection as any) })
    }

    const { sshKeyEnc, sshPassEnc, apiTokenEnc, tlsTrustPem: _tlsTrustPem, ...rest } = connection as any
    // Ceph is a whole-cluster object: for an IaaS tenant (vDC slice of a
    // provider cluster) the connection reads as having no Ceph at all.
    if (!cephVisibleTo(infra)) {
      rest.hasCeph = false
      delete rest.cephExporterPort
    }

    return NextResponse.json({
      data: {
        ...rest,
        sshKeyConfigured: !!sshKeyEnc,
        sshPassConfigured: !!sshPassEnc,
        sshConfigured: !!(sshKeyEnc || sshPassEnc)
      }
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

async function handlePatch(req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const params = await Promise.resolve(ctx.params)
    const id = (params as any)?.id

    if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

    // RBAC: Check connection.manage permission
    const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id)

    if (denied) return denied

    const prisma = await getConnectionOwnerPrisma(id, PERMISSIONS.CONNECTION_MANAGE)

    const rawBody = await req.json().catch(() => null)

    if (!rawBody) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })

    const parseResult = updateConnectionSchema.safeParse(rawBody)

    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const body = parseResult.data
    const data: any = {}

    // The server itself opens this URL: a customer tenant may not point it at
    // this host, the metadata range or the unspecified address. The provider
    // keeps today's freedom (its admins point at internal hosts on purpose).
    if (body.baseUrl !== undefined && (await getCurrentTenantId()) !== DEFAULT_TENANT_ID) {
      const refusal = await tenantBaseUrlRefusal(body.baseUrl)
      if (refusal) return NextResponse.json({ error: refusal }, { status: 400 })
    }

    // v1.5: Connection.type is immutable post-create (changing pve<->pbs would
    // invalidate the provider-pool invariant). The DB trigger is the backstop;
    // return a clean 400 here.
    if (body.type !== undefined) {
      const existingType = await prisma.connection.findUnique({ where: { id }, select: { type: true } })
      if (existingType && existingType.type !== body.type) {
        return NextResponse.json(
          { error: 'Connection type is immutable; create a new connection instead' },
          { status: 400 },
        )
      }
      // type unchanged → no-op, leave data.type unset
    }

    // Champs de base
    if (body.name !== undefined) data.name = body.name
    if (body.baseUrl !== undefined) data.baseUrl = body.baseUrl
    if (body.behindProxy !== undefined) data.behindProxy = !!body.behindProxy
    if (body.insecureTLS !== undefined) data.insecureTLS = body.insecureTLS
    if (body.cephExporterPort !== undefined) {
      // PVE only, like the create: the exporter runs on Ceph nodes.
      const row = await prisma.connection.findUnique({ where: { id }, select: { type: true } })
      if (row?.type === 'pve') data.cephExporterPort = body.cephExporterPort
    }
    if (body.latitude !== undefined) data.latitude = body.latitude
    if (body.longitude !== undefined) data.longitude = body.longitude
    if (body.locationLabel !== undefined) data.locationLabel = body.locationLabel || null
    if (body.country !== undefined) data.country = body.country ? String(body.country).toUpperCase() : null
    if (body.tags !== undefined) data.tags = body.tags || null

    if (body.subType !== undefined) data.subType = body.subType
    if (body.vmwareDatacenter !== undefined) data.vmwareDatacenter = body.vmwareDatacenter || null

    // XCP-ng: the mode lives in subType ("xapi" direct pool, "xo" Xen Orchestra) and a
    // pool master is entered as an IP or hostname, so a direct connection stores the
    // https URL XAPI is reached on. The mode can change in the same request, hence the
    // normalization against the effective mode, and a null subType is coerced to "xo".
    if (body.subType !== undefined || body.baseUrl !== undefined) {
      const row = await prisma.connection.findUnique({ where: { id }, select: { type: true, subType: true, baseUrl: true } })
      if (row?.type === 'xcpng') {
        const mode = xcpngSubTypeOf({ subType: body.subType ?? row.subType })
        if (body.subType !== undefined) data.subType = mode
        if (mode === 'xapi') data.baseUrl = normalizeXapiBaseUrl(body.baseUrl ?? row.baseUrl)
      }
    }

    if (body.apiToken !== undefined && body.apiToken) {
      data.apiTokenEnc = encryptSecret(body.apiToken)
    }

    // VMware credentials
    if (body.vmwareUser !== undefined || body.vmwarePassword !== undefined) {
      // Need current credentials to merge
      const current = await prisma.connection.findUnique({
        where: { id },
        select: { apiTokenEnc: true },
      })
      let currentUser = 'root'
      let currentPass = ''
      if (current?.apiTokenEnc) {
        try {
          const creds = decryptSecret(current.apiTokenEnc)
          const colonIdx = creds.indexOf(':')
          if (colonIdx > 0) {
            currentUser = creds.substring(0, colonIdx)
            currentPass = creds.substring(colonIdx + 1)
          }
        } catch { /* ignore */ }
      }
      const newUser = body.vmwareUser || currentUser
      const newPass = body.vmwarePassword || currentPass
      data.apiTokenEnc = encryptSecret(`${newUser}:${newPass}`)
    }

    // Champs SSH
    if (body.sshEnabled !== undefined) {
      data.sshEnabled = body.sshEnabled

      // Si on désactive SSH, nettoyer les credentials
      if (!body.sshEnabled) {
        data.sshAuthMethod = null
        data.sshKeyEnc = null
        data.sshPassEnc = null
        data.replicationNetwork = null
      }
    }

    if (body.sshPort !== undefined) data.sshPort = body.sshPort
    if (body.sshUser !== undefined) data.sshUser = body.sshUser || 'root'
    if (body.sshUseSudo !== undefined) data.sshUseSudo = body.sshUseSudo
    // Site Recovery replication network: an empty string clears it, and
    // disabling SSH in the same request wins over any value sent along.
    if (body.replicationNetwork !== undefined && body.sshEnabled !== false) {
      data.replicationNetwork = body.replicationNetwork || null
    }
    // Warm migration zeroing cap (roadmap#45): PVE only, Enterprise only; null
    // clears it. A Community server ignores it rather than failing the save.
    // The post-copy integrity settings (roadmap#1) follow the same gate; null
    // puts a value back to its default.
    // The bulk migration limits (ui#1332) follow the same gate: the cluster
    // and per-node limits of a PVE target, the per-host limit of a VMware source.
    const migrationFields = ['warmZeroRateLimitMBps', 'integrityCheckEnabled', 'integrityRegionCount', 'integrityRegionSizeMiB'] as const
    const limitFieldSent = ([body.migrationMaxParallel, body.migrationMaxPerNode, body.migrationMaxPerSourceHost, body.migrationSyncIntervalSec, body.migrationCopyRateLimitPerHostMBps] as const).some(v => v !== undefined)
    if ((migrationFields.some(f => body[f] !== undefined) || limitFieldSent) && await migrationFeatureLicensed()) {
      const current = await prisma.connection.findUnique({ where: { id }, select: { type: true } })
      if (current?.type === 'pve') {
        for (const f of migrationFields) if (body[f] !== undefined) data[f] = body[f]
      }
      Object.assign(data, migrationLimitFields(current?.type, body))
    }
    if (body.sshAuthMethod !== undefined) {
      data.sshAuthMethod = body.sshAuthMethod || null

      // Clear old credentials when switching auth method
      if (body.sshAuthMethod === 'password') {
        data.sshKeyEnc = null
      } else if (body.sshAuthMethod === 'key') {
        // Only clear password if no passphrase provided (password field reused for passphrase)
        if (!body.sshPassphrase) {
          data.sshPassEnc = null
        }
      }
    }

    // Mise à jour de la clé SSH
    if (body.sshKey !== undefined) {
      if (body.sshKey) {
        data.sshKeyEnc = encryptSecret(body.sshKey)
      } else {
        data.sshKeyEnc = null
      }
    }

    // Mise à jour de la passphrase ou du mot de passe SSH
    if (body.sshPassphrase !== undefined || body.sshPassword !== undefined) {
      const secret = body.sshPassphrase || body.sshPassword

      if (secret) {
        data.sshPassEnc = encryptSecret(secret)
      } else {
        data.sshPassEnc = null
      }
    }

    // Certificate trust of a PVE/PBS connection (roadmap#226). The stored
    // token is bound to the address it was confirmed for: a new address, or
    // turning verification off, never sends it unverified (F53). A verified
    // connection that moves needs the new certificate confirmed; one that
    // stays or becomes unverified needs the token typed again.
    let tlsTrust: TlsTrust | null = null
    const tlsRow = await prisma.connection.findUnique({
      where: { id },
      select: { type: true, baseUrl: true, insecureTLS: true, apiTokenEnc: true, sshAuthMethod: true, sshPassEnc: true, ...TLS_TRUST_SELECT },
    })
    if (tlsRow && typeof tlsRow.baseUrl === 'string') {
      // The passphrase of a key does not become a password.
      if (data.sshAuthMethod === 'password' && tlsRow.sshAuthMethod === 'key' && data.sshPassEnc === undefined) data.sshPassEnc = null
      const due = savedSecretDue(tlsRow, data, !!(body.apiToken || body.vmwarePassword))
      if (due) return NextResponse.json(secretRetypeBody(due), { status: 400 })
    }
    if (tlsRow && (tlsRow.type === 'pve' || tlsRow.type === 'pbs') && typeof tlsRow.baseUrl === 'string') {
      tlsTrust = tlsTrustFromRow(tlsRow)
      const nextBaseUrl = data.baseUrl ?? tlsRow.baseUrl
      const nextInsecure = data.insecureTLS ?? tlsRow.insecureTLS
      const addressChanged = connectionOrigin(nextBaseUrl) !== connectionOrigin(tlsRow.baseUrl)
      const newToken = !!body.apiToken
      if (nextInsecure) {
        const turningInsecure = !tlsRow.insecureTLS
        if ((addressChanged || turningInsecure) && !newToken) {
          return NextResponse.json({
            code: 'tls_token_required',
            error: addressChanged
              ? 'The address changed: type the API token again, or turn certificate verification on, so the stored token is not sent to an unverified server'
              : 'Turning certificate verification off needs the API token typed again',
          }, { status: 400 })
        }
        if (addressChanged || turningInsecure) {
          Object.assign(data, tlsTrustColumns(null, null))
          tlsTrust = null
        }
      } else if (addressChanged || tlsRow.insecureTLS || body.tlsConfirmFingerprint) {
        const apiToken = body.apiToken || decryptSecret(tlsRow.apiTokenEnc!)
        try {
          tlsTrust = await establishTrust({
            type: tlsRow.type,
            baseUrl: nextBaseUrl,
            apiToken,
            confirmFingerprint: body.tlsConfirmFingerprint,
            // Same address, unverified until now: the token already reaches
            // this server, the window can show the cluster authority.
            tokenAlreadyInUse: !addressChanged && tlsRow.insecureTLS,
            previousFingerprint: tlsRow.tlsTrustFingerprint,
          })
        } catch (e) {
          if (e instanceof TlsConfirmationRequired) return NextResponse.json(confirmationResponseBody(e), { status: 409 })
          if (e instanceof TlsProbeError) return NextResponse.json({ error: e.message }, { status: 400 })
          throw e
        }
        data.insecureTLS = false
        Object.assign(data, tlsTrustColumns(tlsTrust, tlsTrust ? await confirmingActor() : null))
        if (tlsRow.type === 'pbs' && tlsTrust?.kind === 'certificate') data.fingerprint = tlsTrust.fingerprint
      }
    }

    // Re-detect Ceph when connection details change (baseUrl, apiToken, insecureTLS)
    if (data.baseUrl !== undefined || data.apiTokenEnc !== undefined || data.insecureTLS !== undefined) {
      const existing = await prisma.connection.findUnique({
        where: { id },
        select: { type: true, baseUrl: true, apiTokenEnc: true, insecureTLS: true },
      })

      if (existing?.type === 'pve') {
        const baseUrl = data.baseUrl || existing.baseUrl
        const apiToken = data.apiTokenEnc ? decryptSecret(data.apiTokenEnc) : decryptSecret(existing.apiTokenEnc!)
        const insecureTLS = data.insecureTLS ?? existing.insecureTLS

        // On a node that has ceph-mon, not on a Ceph client node (ui#1617). If the
        // nodes cannot be listed, or none can be asked, don't change hasCeph.
        const ceph = await detectCeph({ baseUrl, apiToken, insecureDev: insecureTLS, tls: tlsTrust })

        if (ceph?.node) data.hasCeph = ceph.hasCeph

        // Re-discover node IPs for failover (non-blocking)
        discoverNodeIps(
          { baseUrl, apiToken, insecureDev: insecureTLS, tls: tlsTrust, id },
          id
        ).catch(() => {})
      }
    }

    const updated = await prisma.connection.update({
      where: { id },
      data,
    })

    // Invalidate caches after update
    invalidateConnectionCache(id)
    clearNodeIpCache(id)
    invalidateInventoryCache()
    invalidateGuestIpIndex(id)

    // Audit
    const { audit } = await import("@/lib/audit")
    const changes: Record<string, any> = { ...data }

    // Ne pas logger les secrets
    if (changes.apiTokenEnc) {
      changes.apiTokenChanged = true
      delete changes.apiTokenEnc
    }

    // The trust anchor goes to the journal as its fingerprint, not its PEM.
    if (changes.tlsTrustPem !== undefined) delete changes.tlsTrustPem

    if (changes.sshKeyEnc) {
      changes.sshKeyChanged = true
      delete changes.sshKeyEnc
    }

    if (changes.sshPassEnc) {
      changes.sshPassChanged = true
      delete changes.sshPassEnc
    }
    
    await audit({
      action: "update",
      category: "connections",
      resourceType: "connection",
      resourceId: id,
      resourceName: updated.name,
      details: changes,
      status: "success",
    })

    // Notify orchestrator to reload connections immediately
    orchestratorFetch('/connections/reload', { method: 'POST' }).catch(() => {})

    // Retourner sans les secrets
    const { sshKeyEnc, sshPassEnc, apiTokenEnc, tlsTrustPem: _tlsTrustPem, ...rest } = updated as any

    return NextResponse.json({
      data: {
        ...rest,
        sshKeyConfigured: !!sshKeyEnc,
        sshPassConfigured: !!sshPassEnc,
        sshConfigured: !!(sshKeyEnc || sshPassEnc)
      }
    })
  } catch (e: any) {
    // The tenant client's answer to a write on a row it does not own.
    if (e?.message === "Record not found") return NextResponse.json({ error: "Connection not found" }, { status: 404 })

    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

const inUse = (usage: ConnectionUsage) =>
  NextResponse.json({ error: "This connection is still in use: remove the links listed first.", code: "CONNECTION_IN_USE", usage }, { status: 409 })

/** ?abandonVdiPools=<id>,<id>: its VDI pools go with it, their desktops left as they are. */
async function handleDelete(req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const prisma = await getSessionPrisma()
    const params = await Promise.resolve(ctx.params)
    const id = (params as any)?.id

    if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

    // RBAC: Check connection.manage permission
    const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id)

    if (denied) return denied

    // Récupérer le nom avant suppression pour l'audit
    const connection = await prisma.connection.findUnique({
      where: { id },
      select: { name: true, type: true, baseUrl: true, tenantId: true },
    })

    // Whatever still names this connection by id (a vDC, a tenant that owns
    // it, Site Recovery, micro-segmentation, a running migration...) would be
    // left stranded, or would make the delete fail half way (ui#1394). Refuse
    // until those links are removed; the dialog lists them by name. A PBS that
    // vDCs back up to is refused too, instead of being unbound behind the
    // tenant's back.
    // The provider's session reaches pool connections only: one an MSP tenant
    // owns is read globally, so the answer names that tenant instead of a raw
    // "Record not found".
    const callerTenantId = await getCurrentTenantId()
    const checked = connection ?? (callerTenantId === DEFAULT_TENANT_ID
      ? await globalPrisma.connection.findUnique({ where: { id }, select: { name: true, type: true, baseUrl: true, tenantId: true } })
      : null)

    const givenUp = vdiPoolsGivenUp(req)
    let abandonedVdiPools: string[] = []

    if (checked) {
      const usage = await connectionUsage(id, checked, { callerTenantId })
      const pools = usage.vdiPools ?? []
      // Whatever else uses it still keeps it.
      const rest = pools.length > 0 && areGivenUp(pools, givenUp) ? { ...usage, blocking: { ...usage.blocking, vdiPools: [] } } : usage

      if (isBlocked(rest)) return inUse(usage)
      abandonedVdiPools = pools.map(p => p.name)
    }

    // Host keys only this connection used, read while its nodes are still known.
    const hostKeyHosts = await hostKeysOwnedBy(id).catch(() => [] as string[])

    if (checked && abandonedVdiPools.length > 0) {
      try {
        // The pools may be of another tenant, which the client of the session would not reach.
        await globalPrisma.$transaction(async tx => {
          await abandonVdiPools(tx, "this connection", { connectionId: id }, givenUp)
          await tx.managedHost.deleteMany({ where: { connectionId: id, tenantId: callerTenantId } })
          await tx.connection.delete({ where: { id, tenantId: callerTenantId } })
        }, ABANDON_TX)
      } catch (e) {
        if (!(e instanceof VdiPoolsRemainError)) throw e
        return inUse(await connectionUsage(id, checked, { callerTenantId }))
      }
    } else {
      // Option: supprime aussi les hosts gérés liés
      await prisma.managedHost.deleteMany({ where: { connectionId: id } }).catch(() => {})
      await prisma.connection.delete({ where: { id } })
    }

    // A host reinstalled and registered again must not meet the old key.
    await forgetHostKeysOf(hostKeyHosts).catch((e: any) => {
      console.error(`[connections] host key cleanup after deleting ${id} failed:`, e?.message || e)
    })

    // Invalidate caches after deletion
    invalidateConnectionCache(id)
    clearNodeIpCache(id)
    invalidateInventoryCache()
    invalidateGuestIpIndex(id)
    evictGuestCoverage(id)
    evictGroupUsage(id)

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "delete",
      category: "connections",
      resourceType: "connection",
      resourceId: id,
      resourceName: connection?.name,
      details: { type: connection?.type, baseUrl: connection?.baseUrl, ...(abandonedVdiPools.length > 0 && { abandonedVdiPools }) },
      status: "success",
    })

    // Notify orchestrator to reload connections immediately
    orchestratorFetch('/connections/reload', { method: 'POST' }).catch(() => {})

    return NextResponse.json({ ok: true })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const PATCH = withAudit({ category: "connections", resourceType: "connection", resourceParam: "id" }, handlePatch)
export const DELETE = withAudit({ category: "connections", resourceType: "connection", resourceParam: "id" }, handleDelete)
