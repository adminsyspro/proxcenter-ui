// src/app/api/v1/connections/route.ts
import { NextResponse } from "next/server"
import { migrationLimitFields } from "@/lib/migration/migration-limits"

import { getSessionPrisma, getCurrentTenantId, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { prisma as globalPrisma } from "@/lib/db/prisma"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { resolveCallerInfraScope } from "@/lib/tenant/iaasGuard"
import { iaasConnectionView } from "@/lib/connections/iaasView"
import { cephVisibleTo } from "@/lib/ceph/tenantVisibility"
import { encryptSecret, decryptSecret } from "@/lib/crypto/secret"
import { checkPermission, PERMISSIONS, getRBACContext, getRbacInfraScope, filterVisibleConnections, getGuestVisibleConnectionIds } from "@/lib/rbac"
import { createConnectionSchema } from "@/lib/schemas"
import { tenantBaseUrlRefusal } from "@/lib/net/base-url-guard"
import { pbsFetch } from "@/lib/proxmox/pbs-client"
import { pveFetch } from "@/lib/proxmox/client"
import { orchestratorFetch } from "@/lib/orchestrator/client"
import { discoverNodeIps } from "@/lib/proxmox/discoverNodeIps"
import { captureFingerprint } from "@/lib/proxmox/pbsFingerprint"
import { tlsTrustColumns, type TlsTrust } from "@/lib/proxmox/tlsTrust"
import { TlsProbeError } from "@/lib/proxmox/tlsCapture"
import { TlsConfirmationRequired, confirmationResponseBody, confirmingActor, establishTrust } from "@/lib/connections/tlsTrustService"
import { testXcpngConnection, xcpngDefaultUser, xcpngSubTypeOf, type XcpngSubType } from "@/lib/xcpng/source"
import { normalizeXapiBaseUrl } from "@/lib/xcpng/xapi-client"
import { hasServerFeature } from "@/lib/auth/requireEnterprise"
import { Features } from "@/lib/license/features"
import { withAudit } from "@/lib/audit/withAudit"

/** Warm migration settings are Enterprise (migration feature). */
const migrationFeatureLicensed = () => hasServerFeature(Features.VMWARE_MIGRATION)

export const runtime = "nodejs"

// Liste des connexions (sans jamais renvoyer le token ni les secrets SSH)
// ?type=pve|pbs pour filtrer par type
// ?hasCeph=true pour filtrer les connexions avec Ceph
export async function GET(req: Request) {
  try {
    // RBAC: Check connection.view permission
    const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW)

    if (denied) return denied

    const url = new URL(req.url)
    const typeFilter = url.searchParams.get('type') // 'pve' | 'pbs' | null
    // Provisioning wizards ask for the guest-derived perimeter on top of the
    // strict one (see the widening below).
    const guestScoped = url.searchParams.get('includeGuestScoped') === '1'
    const hasCephFilter = url.searchParams.get('hasCeph') // 'true' | null

    const where: any = {}

    if (typeFilter) where.type = typeFilter
    if (hasCephFilter === 'true') where.hasCeph = true

    // Tenant scope: provider sees all; iaas sees its vDC-referenced connections;
    // msp sees the connections it directly owns (Connection.tenant_id). Taken
    // from the tenant the principal carries, never getCurrentTenantId() and
    // its silent fallback to the provider tenant.
    const caller = await resolveCallerInfraScope({ ignoreVdcContext: false })
    if (caller.ok === false) return caller.response
    const infra = caller.infra

    // RBAC infra-scope: resolve once before the query so post-fetch filtering
    // is O(1). Null means unrestricted (admin or global-scope grant).
    const rbacCtx = await getRBACContext()
    const rbacScope = rbacCtx && !rbacCtx.isAdmin
      ? await getRbacInfraScope(rbacCtx.userId, rbacCtx.tenantId)
      : null

    let prisma: typeof globalPrisma | Awaited<ReturnType<typeof getSessionPrisma>>
    if (infra.kind === "provider") {
      prisma = globalPrisma
    } else if (infra.kind === "msp") {
      prisma = await getSessionPrisma()
    } else {
      prisma = globalPrisma
      const pveIds = [...infra.vdcScope.connectionIds]
      const pbsIds = [...infra.vdcScope.pbsConnectionIds]
      where.id = {
        in: typeFilter === "pbs" ? pbsIds : typeFilter === "pve" ? pveIds : [...pveIds, ...pbsIds],
      }
    }

    // `prisma` is a union type (global | session); passing it directly to the
    // deeply-overloaded findMany generic trips TS2589. The concrete row type
    // is declared here so downstream mapping is fully typed without relying on
    // Prisma's generic inference across the union.
    interface ConnectionRow {
      id: string
      name: string
      type: string
      subType: string | null
      tenantId: string | null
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
      tlsConfirmedAt: Date | null
      sshEnabled: boolean
      sshPort: number
      sshUser: string
      sshAuthMethod: string | null
      sshUseSudo: boolean
      replicationNetwork: string | null
      warmZeroRateLimitMBps: number | null
      integrityCheckEnabled: boolean | null
      integrityRegionCount: number | null
      integrityRegionSizeMiB: number | null
      apiTokenEnc: string | null
      sshKeyEnc: string | null
      sshPassEnc: string | null
      createdAt: Date
      updatedAt: Date
      hosts: { id: string; node: string; ip: string | null; enabled: boolean }[]
    }

    // Delegate to globalPrisma for the type signature (both clients share the
    // same schema); the union assignability check itself hits TS2589, so we
    // suppress it here. The cast is safe: both union members are PrismaClient
    // instances with identical connection model signatures.
    // @ts-expect-error TS2589: union assignability exceeds TS instantiation depth
    const typedPrisma: typeof globalPrisma = prisma
    const connections: ConnectionRow[] = await typedPrisma.connection.findMany({
      where: Object.keys(where).length > 0 ? where : undefined,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        type: true,
        subType: true,
        tenantId: true,
        baseUrl: true,
        behindProxy: true,
        insecureTLS: true,
        hasCeph: true,
        cephExporterPort: true,
        latitude: true,
        longitude: true,
        locationLabel: true,
        country: true,
        fingerprint: true,
        // Certificate trust for the list's lock icon (roadmap#226), never the PEM.
        tlsTrustKind: true,
        tlsTrustFingerprint: true,
        tlsCheckName: true,
        tlsConfirmedBy: true,
        tlsConfirmedAt: true,
        sshEnabled: true,
        sshPort: true,
        sshUser: true,
        sshAuthMethod: true,
        sshUseSudo: true,
        replicationNetwork: true,
        warmZeroRateLimitMBps: true,
        integrityCheckEnabled: true,
        integrityRegionCount: true,
        integrityRegionSizeMiB: true,
        migrationMaxParallel: true,
        migrationMaxPerNode: true,
        migrationMaxPerSourceHost: true, migrationSyncIntervalSec: true, migrationCopyRateLimitPerHostMBps: true,
        apiTokenEnc: true,
        sshKeyEnc: true,
        sshPassEnc: true,
        createdAt: true,
        updatedAt: true,
        hosts: {
          select: { id: true, node: true, ip: true, enabled: true },
          orderBy: { node: 'asc' },
        },
      },
    })

    // RBAC post-query filter: applied in memory after the prisma query so the
    // provider branch where clause is not touched (preserves existing behaviour
    // for admin/null scope). filterVisibleConnections is a no-op when rbacScope
    // is null (admin or unrestricted user).
    const visibleIds = new Set(filterVisibleConnections(connections, rbacScope).map(c => c.id))

    // Opt-in widening for the provisioning wizards (issue #262). A flat-scoped
    // caller (vm/tag/pool) is deliberately absent from this list: they get no
    // topology (issue #633). But Create VM / Create LXC cannot offer a
    // placement target without a cluster, so when the caller asks for it we add
    // back the connections that already host one of their guests. The inventory
    // stream reveals exactly that much to them, so nothing new leaks here.
    if (guestScoped && rbacScope?.guestDerived && rbacCtx?.userId) {
      const guestConnIds = await getGuestVisibleConnectionIds(rbacCtx.userId, rbacCtx.tenantId)
      for (const connId of guestConnIds) visibleIds.add(connId)
    }

    // Ceph is a whole-cluster object: for an IaaS tenant (vDC slice of a
    // provider cluster) every connection reads as having no Ceph, so a
    // ?hasCeph=true listing is empty.
    const cephVisible = cephVisibleTo(infra)
    const visibleConnections = connections
      .filter(c => visibleIds.has(c.id))
      .filter(() => cephVisible || hasCephFilter !== 'true')
      .map(c => {
        if (cephVisible) return c
        const { cephExporterPort: _port, ...noCeph } = c
        return { ...noCeph, hasCeph: false }
      })

    // Calculer sshConfigured en mémoire sans N+1 queries
    // External hypervisors keep their credentials as "user:password" inside
    // apiTokenEnc. The edit dialog needs the user back, otherwise it prefills
    // the type default and saving rewrites the stored user. Only the part
    // before the first colon is ever exposed; the password never leaves here,
    // and the encrypted columns stay out of the response.
    const externalHypervisorTypes = new Set(['vmware', 'xcpng', 'hyperv', 'nutanix'])
    const connectionsWithSSHStatus = visibleConnections.map((conn) => {
      const { apiTokenEnc, sshKeyEnc, sshPassEnc, ...rest } = conn

      let apiUser: string | null = null
      if (externalHypervisorTypes.has(conn.type) && apiTokenEnc) {
        try {
          const creds = decryptSecret(apiTokenEnc)
          const colonIdx = creds.indexOf(':')
          if (colonIdx > 0) apiUser = creds.substring(0, colonIdx)
        } catch {
          // Unreadable secret (rotated key): the dialog falls back to the default
        }
      }

      return {
        ...rest,
        apiUser,
        sshConfigured: !!(sshKeyEnc || sshPassEnc),
        sshKeyConfigured: !!sshKeyEnc,
        sshPassConfigured: !!sshPassEnc,
      }
    })

    // An IaaS tenant rents a vDC slice of these provider clusters: it gets
    // their name and type, never their address, nodes or SSH settings.
    if (infra.kind === "iaas") {
      return NextResponse.json({ data: connectionsWithSSHStatus.map(c => iaasConnectionView(c)) })
    }

    return NextResponse.json({ data: connectionsWithSSHStatus })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

// Création d'une connexion
async function handlePost(req: Request) {
  try {
    // RBAC: Check connection.manage permission
    const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE)

    if (denied) return denied

    const rawBody = await req.json().catch(() => null)

    if (!rawBody) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })

    const parseResult = createConnectionSchema.safeParse(rawBody)

    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const {
      name, type, baseUrl, behindProxy, insecureTLS, hasCeph, cephExporterPort, apiToken,
      subType, vmwareUser, vmwarePassword, vmwareDatacenter, hypervShareName,
      latitude, longitude, locationLabel, country,
      sshEnabled, sshPort, sshUser, sshAuthMethod,
      sshKey, sshPassphrase, sshPassword, sshUseSudo, replicationNetwork,
      warmZeroRateLimitMBps,
      integrityCheckEnabled, integrityRegionCount, integrityRegionSizeMiB,
      ownerTenantId, tlsConfirmFingerprint,
    } = parseResult.data

    // Create-with-owner (provider-only): the NOC can create a connection
    // directly owned by an MSP client tenant instead of creating it in the
    // pool and reassigning afterwards. Anyone else may only create for
    // themselves (the session tenant).
    const sessionTenantId = await getCurrentTenantId()
    let ownerTenant = sessionTenantId

    if (ownerTenantId && ownerTenantId !== sessionTenantId) {
      const infra = await getTenantInfrastructureScope(sessionTenantId)
      if (infra.kind !== 'provider') {
        return NextResponse.json(
          { error: "Only the provider can create a connection for another tenant" },
          { status: 403 }
        )
      }
      if (type !== 'pve' && type !== 'pbs') {
        return NextResponse.json(
          { error: "Only PVE and PBS connections can be owned by an MSP tenant" },
          { status: 400 }
        )
      }
      const target = await globalPrisma.tenant.findUnique({
        where: { id: ownerTenantId },
        select: { operatingModel: true, enabled: true },
      })
      if (!target) {
        return NextResponse.json({ error: `Unknown tenant: ${ownerTenantId}` }, { status: 400 })
      }
      if (target.operatingModel !== 'msp') {
        return NextResponse.json(
          { error: "The owner tenant must be an MSP tenant (or omit ownerTenantId for the provider pool)" },
          { status: 400 }
        )
      }
      // Mirrors the owner-reassign endpoint: no new connections for a tenant
      // that cannot log in or operate.
      if (!target.enabled) {
        return NextResponse.json(
          { error: `Tenant ${ownerTenantId} is disabled` },
          { status: 400 }
        )
      }
      ownerTenant = ownerTenantId
    }

    // The server itself opens this URL: a customer tenant may not point it at
    // this host, the metadata range or the unspecified address. The provider
    // keeps today's freedom (its admins point at internal hosts on purpose).
    if (sessionTenantId !== DEFAULT_TENANT_ID) {
      const refusal = await tenantBaseUrlRefusal(baseUrl)
      if (refusal) return NextResponse.json({ error: refusal }, { status: 400 })
    }

    // Préparer les données
    const data: any = {
      name,
      type,
      baseUrl,
      behindProxy,
      insecureTLS,
      hasCeph: false,
      latitude: latitude ?? null,
      longitude: longitude ?? null,
      locationLabel: locationLabel ?? null,
      country: country ?? null,
    }

    // Certificate trust of a verified PVE/PBS connection (roadmap#226). Read
    // before anything is sent: until the operator has confirmed the
    // certificate the server presented, the token stays here and the answer
    // is 409 with what the confirmation window shows.
    let tlsTrust: TlsTrust | null = null
    if ((type === 'pve' || type === 'pbs') && !insecureTLS) {
      if (!apiToken) return NextResponse.json({ error: "API token is required" }, { status: 400 })
      try {
        tlsTrust = await establishTrust({ type, baseUrl, apiToken, confirmFingerprint: tlsConfirmFingerprint })
      } catch (e) {
        if (e instanceof TlsConfirmationRequired) return NextResponse.json(confirmationResponseBody(e), { status: 409 })
        if (e instanceof TlsProbeError) return NextResponse.json({ error: e.message }, { status: 400 })
        throw e
      }
      Object.assign(data, tlsTrustColumns(tlsTrust, tlsTrust ? await confirmingActor() : null))
    }
    const transport = { baseUrl, apiToken, insecureDev: insecureTLS, tls: tlsTrust }

    // ceph-exporter port: PVE only; the column default (9926) covers the rest.
    if (type === 'pve') data.cephExporterPort = cephExporterPort

    // XCP-ng mode: "xapi" (direct pool master) or "xo" (Xen Orchestra, the legacy default).
    // The schema types subType after the VMware enum, hence the widening.
    const xcpngMode: XcpngSubType | null = type === 'xcpng' ? xcpngSubTypeOf({ subType: subType as string | undefined }) : null

    if (type === 'vmware' || type === 'xcpng' || type === 'hyperv' || type === 'nutanix') {
      // VMware/XCP-ng/Hyper-V/Nutanix: store "user:password" in apiTokenEnc
      const defaultUser = xcpngMode ? xcpngDefaultUser(xcpngMode) : type === 'hyperv' ? 'Administrator' : type === 'nutanix' ? 'admin' : 'root'
      data.apiTokenEnc = encryptSecret(`${vmwareUser || defaultUser}:${vmwarePassword || ''}`)
      if (type === 'vmware') {
        data.subType = subType || 'esxi'
        data.vmwareDatacenter = vmwareDatacenter || null
      }
      if (xcpngMode) {
        data.subType = xcpngMode
        // A pool master is entered as an IP or hostname; store the https URL XAPI is reached on.
        if (xcpngMode === 'xapi') data.baseUrl = normalizeXapiBaseUrl(baseUrl)
      }
      if (type === 'hyperv') {
        data.hypervShareName = hypervShareName || 'VMs'
      }
      if (type === 'xcpng' || type === 'hyperv' || type === 'nutanix') {
        data.sshEnabled = false
      }
    } else {
      data.apiTokenEnc = encryptSecret(apiToken || '')
    }

    // Warm migration zeroing cap (roadmap#45): a PVE target setting, kept only
    // with the migration feature (Enterprise); Community never stores one.
    if (type === 'pve' && typeof warmZeroRateLimitMBps === 'number' && await migrationFeatureLicensed()) {
      data.warmZeroRateLimitMBps = warmZeroRateLimitMBps
    }
    // Post-copy integrity check (roadmap#1): same gate, null keeps the default.
    if (type === 'pve' && await migrationFeatureLicensed()) {
      if (typeof integrityCheckEnabled === 'boolean') data.integrityCheckEnabled = integrityCheckEnabled
      if (typeof integrityRegionCount === 'number') data.integrityRegionCount = integrityRegionCount
      if (typeof integrityRegionSizeMiB === 'number') data.integrityRegionSizeMiB = integrityRegionSizeMiB
    }
    // Bulk migration limits (ui#1332): same gate; the cluster and per-node
    // limits of a PVE target, the per-host limit of a VMware source.
    const limitFields = migrationLimitFields(type, parseResult.data)
    if (Object.keys(limitFields).length && await migrationFeatureLicensed()) Object.assign(data, limitFields)

    // SSH config (PVE + VMware)
    if (type !== 'xcpng' && type !== 'hyperv' && type !== 'nutanix') {
      data.sshEnabled = sshEnabled
      data.sshPort = sshPort
      data.sshUser = sshUser
      data.sshAuthMethod = sshEnabled ? sshAuthMethod : null
      data.sshUseSudo = sshEnabled ? sshUseSudo : false
      // Site Recovery replication network: PVE only, meaningless without SSH
      data.replicationNetwork = (type === 'pve' && sshEnabled && replicationNetwork) ? replicationNetwork : null

      // Chiffrer les secrets SSH si fournis
      if (sshEnabled && sshAuthMethod === 'key' && sshKey) {
        data.sshKeyEnc = encryptSecret(sshKey)
        if (sshPassphrase) {
          data.sshPassEnc = encryptSecret(sshPassphrase)
        }
      } else if (sshEnabled && sshAuthMethod === 'password' && sshPassword) {
        data.sshPassEnc = encryptSecret(sshPassword)
      }
    }

    // Validate PVE credentials before saving + auto-detect Ceph
    if (type === 'pve') {
      try {
        await pveFetch(transport, "/version")
      } catch (e: any) {
        return NextResponse.json(
          { error: `PVE authentication failed: ${e?.message || 'Unable to connect'}` },
          { status: 400 }
        )
      }

      // Auto-detect Ceph: probe the first online node
      try {
        const nodes = await pveFetch<any[]>(transport, "/nodes")
        const onlineNode = nodes?.find((n: any) => n.status === 'online') || nodes?.[0]

        if (onlineNode) {
          const cephStatus = await pveFetch<any>(
            transport,
            `/nodes/${encodeURIComponent(onlineNode.node)}/ceph/status`
          ).catch((e: any) => {
            console.log(`[ceph-detect] Ceph probe failed on ${onlineNode.node}: ${e?.message || 'unknown error'}`)
            return null
          })

          data.hasCeph = !!(cephStatus?.health)
          console.log(`[ceph-detect] Ceph detection result: ${data.hasCeph} (node: ${onlineNode.node})`)
        } else {
          console.log('[ceph-detect] No online node found for Ceph probe')
        }
      } catch (e: any) {
        // If probe fails, leave hasCeph as false
        console.log(`[ceph-detect] Ceph detection failed: ${e?.message || 'unknown error'}`)
        data.hasCeph = false
      }
    }

    // Validate PBS credentials before saving
    if (type === 'pbs') {
      try {
        await pbsFetch(transport, "/version")
      } catch (e: any) {
        return NextResponse.json(
          { error: `PBS authentication failed: ${e?.message || 'Unable to connect'}` },
          { status: 400 }
        )
      }
    }

    // Validate VMware ESXi connectivity
    if (type === 'vmware') {
      try {
        const esxiUrl = baseUrl.replace(/\/$/, '')
        const fetchOpts: any = {
          signal: AbortSignal.timeout(10000),
        }
        // ESXi almost always uses self-signed certs — use undici Agent to bypass TLS
        if (insecureTLS) {
          fetchOpts.dispatcher = new (await import('undici')).Agent({ connect: { rejectUnauthorized: false }, allowH2: false })
        }
        // Try /sdk/vimServiceVersions.xml first, fallback to / — accept any response (even 4xx) as proof of reachability
        const res = await fetch(`${esxiUrl}/sdk/vimServiceVersions.xml`, fetchOpts).catch(() => null)
          || await fetch(`${esxiUrl}/`, { ...fetchOpts, signal: AbortSignal.timeout(10000) }).catch(() => null)
        if (!res) {
          throw new Error('Unable to connect to ESXi host')
        }
      } catch (e: any) {
        return NextResponse.json(
          { error: `ESXi connection failed: ${e?.message || 'Unable to connect'}. Verify the host IP/hostname and network connectivity.` },
          { status: 400 }
        )
      }
    }

    // Validate XCP-ng connectivity (XO REST or direct XAPI login + host listing)
    if (xcpngMode) {
      const backend = xcpngMode === 'xapi' ? 'the pool master' : 'XO server'
      const t = await testXcpngConnection({
        subType: xcpngMode,
        baseUrl: data.baseUrl,
        user: vmwareUser || xcpngDefaultUser(xcpngMode),
        password: vmwarePassword || '',
        insecureTLS,
      })
      if (t.ok === false) {
        console.error(`[xcpng] ${xcpngMode} connection to ${data.baseUrl} failed:`, t.error)
        const reason = /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|TimeoutError|aborted/i.test(t.error)
          ? `Unable to connect to ${backend}`
          : t.error
        const hint = xcpngMode === 'xapi'
          ? 'Verify the pool master address and the root credentials.'
          : 'Verify the XO URL and credentials.'
        return NextResponse.json(
          { error: `XCP-ng ${xcpngMode === 'xapi' ? 'pool' : 'XO'} connection failed: ${reason}. ${hint}` },
          { status: 400 }
        )
      }
    }

    // Best-effort PBS TLS fingerprint capture at create time. Without it,
    // the vDC binding selector hides the connection in auto-mode (which
    // needs the fingerprint to authenticate the API calls that
    // provision the namespace, sub-token and ACL on PBS). If the host
    // is unreachable or the cert probe fails, the connection is still
    // saved with fingerprint=null and the user can re-capture later via
    // ConnectionDialog → "Capture fingerprint".
    if (type === 'pbs' && tlsTrust?.kind === 'certificate') {
      // The certificate the operator confirmed: no second, unverified read.
      data.fingerprint = tlsTrust.fingerprint
    } else if (type === 'pbs') {
      try {
        data.fingerprint = await captureFingerprint(baseUrl)
      } catch (e: any) {
        console.warn(`[connections] PBS fingerprint capture failed for ${baseUrl}: ${e?.message ?? e}`)
      }
    }

    // v1.5: create the connection and (for provider-owned PVE) its
    // provider_connections row atomically. The pool-sync trigger is DEFERRABLE
    // INITIALLY DEFERRED and validates at COMMIT, so both rows must land in one
    // transaction. Use the GLOBAL client (provider_connections has no tenant_id
    // column) and set tenant_id explicitly instead of relying on the
    // tenant-scoped client's injection. An MSP-owned connection gets NO pool
    // row (the connection_tenant_model_check trigger validates the owner).
    const tenantId = ownerTenant
    const created = await globalPrisma.$transaction(async (tx) => {
      const conn = await tx.connection.create({
        data: { ...data, tenantId },
        select: {
          id: true, name: true, type: true, baseUrl: true, behindProxy: true,
          insecureTLS: true, hasCeph: true, cephExporterPort: true, latitude: true, longitude: true,
          locationLabel: true, country: true, sshEnabled: true, sshPort: true,
          sshUser: true, sshAuthMethod: true, sshUseSudo: true, replicationNetwork: true,
          warmZeroRateLimitMBps: true,
          integrityCheckEnabled: true, integrityRegionCount: true, integrityRegionSizeMiB: true,
          migrationMaxParallel: true, migrationMaxPerNode: true, migrationMaxPerSourceHost: true, migrationSyncIntervalSec: true, migrationCopyRateLimitPerHostMBps: true,
          createdAt: true, updatedAt: true,
        },
      })
      if (conn.type === 'pve' && tenantId === DEFAULT_TENANT_ID) {
        await tx.providerConnection.create({ data: { connectionId: conn.id } })
      }
      return conn
    })

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "create",
      category: "connections",
      resourceType: "connection",
      resourceId: created.id,
      resourceName: name,
      details: { 
        type, 
        baseUrl, 
        insecureTLS, 
        tlsTrust: tlsTrust ? { kind: tlsTrust.kind, fingerprint: tlsTrust.fingerprint, checkName: tlsTrust.checkName } : null,
        hasCeph,
        sshEnabled,
        sshPort: sshEnabled ? sshPort : undefined,
        sshUser: sshEnabled ? sshUser : undefined,
        sshAuthMethod: sshEnabled ? sshAuthMethod : undefined,
      },
      status: "success",
    })

    // Notify orchestrator to reload connections immediately
    if (type === 'pve') {
      orchestratorFetch('/connections/reload', { method: 'POST' }).catch(() => {})
    }

    // Discover node IPs for failover (non-blocking, after connection is saved)
    if (type === 'pve') {
      discoverNodeIps(
        { ...transport, id: created.id },
        created.id
      ).catch(() => {})
    }

    return NextResponse.json({
      data: {
        ...created,
        sshConfigured: sshEnabled && !!(sshKey || sshPassword)
      }
    }, { status: 201 })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "connections", resourceType: "connection" }, handlePost)
