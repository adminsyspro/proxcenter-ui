import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { checkMigrationTunnel, tunnelTooOldMessage } from "@/lib/migration/tunnelVersion"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { assertVmid, assertNodeName } from "@/lib/ssh/validate"
import { getCurrentTenantId } from "@/lib/tenant"
import { getTenantInfrastructureScope, canMigrateConnections } from "@/lib/tenant/infraScope"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"

import { captureReplicationJobs, findHaRulesForSid, findSiteRecoveryJobsForGuest } from '@/lib/migration/ccm-prereqs'
import { inspectGuestConf } from '@/lib/migration/sharedHandover/guestConf'
import { handoverPreflightIssues } from '@/lib/migration/sharedHandover/preflightIssues'
import { configToText, sshReady } from '@/lib/migration/sharedHandover/server'
import { hasPrivilegeAt, type PvePermissions } from '@/lib/connections/check/privilegeMap'
import { findVdcByPool } from '@/lib/vdc/move/context'
import { offlineCopyFormatMismatch } from '@/lib/migration/storageCopyFormats'
import type { SiteRecoveryJobRef } from '@/lib/migration/ccm-prereqs.types'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

export const runtime = "nodejs"

type RemediationHint =
  | { kind: 'ha'; sid: string; state?: string; group?: string; reversible: true }
  | {
      kind: 'replication'
      jobs: { id: string; target: string; schedule?: string }[]
      reversible: true
    }
  | { kind: 'snapshots'; names: string[]; reversible: false }
  | { kind: 'shutdown'; reversible: true }

type ValidationIssue = {
  type: 'error' | 'warning'
  code: string
  message: string
  details?: string
  /**
   * Values behind the message, so a row can show them under its own label
   * instead of repeating it ("VMID" + "VMID 102 already exists...") and in the
   * reader's language. `message` stays the English fallback and the tooltip.
   */
  context?: Record<string, string | number>
  /** Present only when ProxCenter can clear this blocker itself. */
  remediation?: RemediationHint
  /** The Site Recovery job covering this guest, rendered client-side. */
  siteRecovery?: SiteRecoveryJobRef
}

/**
 * POST /api/v1/connections/{id}/guests/{type}/{node}/{vmid}/remote-migrate/check
 * 
 * Valide la compatibilité d'une VM ou d'un conteneur pour une migration cross-cluster AVANT de la lancer.
 * Retourne une liste de problèmes potentiels (erreurs bloquantes et avertissements).
 * 
 * Body params:
 * - targetConnectionId: string - ID de la connexion cible
 * - targetNode: string - Nom du nœud cible
 * - targetStorage: string - Stockage cible (absent du mode handover)
 * - targetBridge: string - Bridge réseau cible
 * - handover?: boolean - Déplacement sans copie (ui#1460) : le guest arrêté
 *   garde ses disques sur un stockage partagé et son VMID ; LXC accepté. Les
 *   contrôles propres à la copie (tunnel 9.3, snapshots, cloud-init, CPU host
 *   en live, stockage cible) sont sautés.
 * - deleteSource?: boolean - La source sera supprimée : sans SSH sur la
 *   connexion source c'est la tâche Proxmox qui la supprime, et le jeton doit
 *   pouvoir modifier les jobs de sauvegarde (Sys.Modify sur /) pour que le
 *   VMID en soit retiré.
 *
 * Un conteneur ne migre jamais à chaud : en marche, il est arrêté, copié puis
 * redémarré sur la cible. Tout ce que Proxmox refuserait après cet arrêt
 * (snapshot, point de montage lié au nœud, format de stockage) est signalé
 * ici, avant la coupure.
 */
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  try {
    const { id, type, node, vmid } = await ctx.params
    const issues: ValidationIssue[] = []
    const body = await req.json().catch(() => null)
    const handover = !!body && typeof body === 'object' && !Array.isArray(body) && body.handover === true

    if (type !== 'qemu' && type !== 'lxc') {
      return NextResponse.json({ error: "Unsupported guest type" }, { status: 400 })
    }
    const kind: 'qemu' | 'lxc' = type
    const isContainer = kind === 'lxc'

    // Same guards as the sibling POST routes (../route.ts, ../prepare): the
    // identifiers are constrained before they reach a Proxmox path, the
    // caller holds vm.migrate on the source guest AND on the target cluster,
    // its tenant may migrate both connections, and a vDC session cannot read
    // a guest outside its pools.
    let safeVmid: string
    let safeNode: string
    try {
      safeVmid = assertVmid(vmid)
      safeNode = assertNodeName(node)
    } catch {
      return NextResponse.json({ error: "Invalid node name or vmid" }, { status: 400 })
    }

    // RBAC
    const resourceId = buildVmResourceId(id, safeNode, type, safeVmid)
    const denied = await checkPermission(PERMISSIONS.VM_MIGRATE, "vm", resourceId)
    if (denied) return denied

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }
    const { targetConnectionId, targetNode, targetStorage, targetBridge } = body
    // The ID the guest will take on the target, when the dialog overrides it.
    // Anything that is not a plain PVE VMID falls back to the source VMID.
    const requestedTargetVmid = Number(body.targetVmid)
    // Without copy the guest keeps its VMID, whatever the dialog holds.
    const landingVmid = !handover && Number.isInteger(requestedTargetVmid) && requestedTargetVmid >= 100 && requestedTargetVmid <= 999999999
      ? requestedTargetVmid
      : Number.parseInt(vmid)
    const vmSid = (type === 'lxc' ? 'ct:' : 'vm:') + safeVmid

    if (!targetConnectionId || !targetNode || (!handover && !targetStorage) || !targetBridge) {
      return NextResponse.json({ error: "Missing required parameters" }, { status: 400 })
    }
    if (typeof targetConnectionId !== 'string' || (!handover && typeof targetStorage !== 'string') || typeof targetBridge !== 'string') {
      return NextResponse.json({ error: "Invalid target parameters" }, { status: 400 })
    }
    let safeTargetNode: string
    try {
      safeTargetNode = assertNodeName(targetNode)
    } catch {
      return NextResponse.json({ error: "Invalid target node name" }, { status: 400 })
    }

    // The guest lands on the TARGET cluster: vm.migrate is checked there too.
    const targetDenied = await checkPermission(PERMISSIONS.VM_MIGRATE, "connection", targetConnectionId)
    if (targetDenied) return targetDenied

    // VM placement is a whole-cluster operation: the provider may migrate any
    // cluster it manages, an MSP tenant within the clusters it owns, and a
    // vDC tenant cannot migrate at all.
    const tenantId = await getCurrentTenantId()
    const infra = await getTenantInfrastructureScope(tenantId)
    if (!canMigrateConnections(infra, id, targetConnectionId)) {
      return NextResponse.json(
        { error: 'Migration is restricted to the provider or the MSP tenant that owns both connections' },
        { status: 403 },
      )
    }

    // Récupérer les connexions
    const sourceConn = await getConnectionById(id)
    const targetConn = await getConnectionById(targetConnectionId)

    const scopeDenied = await guardSessionGuest({ connectionId: id, conn: sourceConn, type, node: safeNode, vmid: safeVmid })
    if (scopeDenied) return scopeDenied

    // 0. Proxmox VE 9.3 migration tunnel: a 9.3 source refuses a target that
    // is not on it yet, but only once the task runs, after the prerequisites
    // (snapshots included) were cleared for nothing.
    // The tunnel comes with qemu-server for a VM, pve-container for a container.
    // Without copy nothing goes through the tunnel.
    const tunnel = handover ? null : await checkMigrationTunnel(
      kind,
      { conn: sourceConn, node: safeNode },
      { conn: targetConn, node: safeTargetNode },
    )
    if (tunnel) {
      issues.push({
        type: 'error',
        code: 'TARGET_TUNNEL_TOO_OLD',
        message: 'The target cluster must be upgraded to Proxmox VE 9.3 first',
        details: tunnelTooOldMessage(tunnel),
        context: { pkg: tunnel.pkg, source: tunnel.sourceVersion, target: tunnel.targetVersion, required: tunnel.required },
      })
    }

    // ========== VÉRIFICATIONS SOURCE ==========
    
    // 1. Récupérer la config de la VM source
    let vmConfig: any = {}
    try {
      vmConfig = await pveFetch<any>(sourceConn, `/nodes/${encodeURIComponent(safeNode)}/${type}/${safeVmid}/config`)
    } catch (e: any) {
      issues.push({
        type: 'error',
        code: 'SOURCE_VM_NOT_FOUND',
        message: 'Cannot retrieve source VM configuration',
        context: {},
        details: e.message
      })
      return NextResponse.json({ valid: false, issues })
    }

    // 1b. Déplacement sans copie : guest arrêté, SSH des deux côtés, guest
    // portable, image ISO éjectée, pool non reporté.
    if (handover) {
      issues.push(...await handoverPreflightIssues({
        sourceConn,
        sourceConnectionId: id,
        targetConnectionId,
        node: safeNode,
        type,
        vmid: safeVmid,
        config: vmConfig,
      }))
    }

    // 2. Vérifier HA
    try {
      const haResources = await pveFetch<any[]>(sourceConn, '/cluster/ha/resources')
      const haResource = haResources?.find((r: any) => r.sid === vmSid)
      if (haResource) {
        issues.push({
          type: 'error',
          code: 'HA_ENABLED',
          message: 'VM is managed by High Availability (HA)',
          details: `State: ${haResource.state || 'unknown'}. Remove from HA before migration.`,
          remediation: {
            kind: 'ha',
            sid: vmSid,
            state: haResource.state ? String(haResource.state) : undefined,
            group: haResource.group ? String(haResource.group) : undefined,
            reversible: true,
          },
        })

        const affectedRules = await findHaRulesForSid(sourceConn, vmSid)
        if (affectedRules.length > 0) {
          issues.push({
            type: 'warning',
            code: 'HA_RULES_NOT_PORTABLE',
            message: `${affectedRules.length} HA rule(s) reference this VM and will not be recreated on the target`,
            context: { count: affectedRules.length },
            details: `Rules: ${affectedRules.join(', ')}. HA rules point at nodes and resources of the source cluster, so they stay behind.`,
          })
        }
      }
    } catch {
      // HA check failed, continue anyway
    }

    // 2a. Réplication PVE — bloquant pour remote-migrate.
    // PVE/API2/Qemu.pm remote_migrate_vm : die "cannot remote-migrate replicated VM"
    // dès que ReplicationConfig::check_for_existing_jobs trouve UN job pour ce vmid,
    // y compris un job déjà marqué pour suppression.
    try {
      const replicationJobs = await captureReplicationJobs(sourceConn, safeVmid)
      if (replicationJobs.length > 0) {
        issues.push({
          type: 'error',
          code: 'REPLICATION_CONFIGURED',
          message: `VM has ${replicationJobs.length} replication job(s) that must be removed before cross-cluster migration`,
          details: `Jobs: ${replicationJobs.map(j => `${j.id} to ${j.target}`).join(', ')}. Proxmox refuses to remote-migrate a replicated guest.`,
          remediation: {
            kind: 'replication',
            jobs: replicationJobs.map(j => ({ id: j.id, target: j.target, schedule: j.schedule })),
            reversible: true,
          },
        })
      }
    } catch (e: any) {
      issues.push({
        type: 'warning',
        code: 'REPLICATION_CHECK_FAILED',
        message: 'Could not verify PVE replication jobs on the source VM',
        context: {},
        details: e?.message || String(e),
      })
    }

    // 2c. Jobs de réplication ProxCenter (Site Recovery) couvrant cet invité.
    // ⚠️ AVERTISSEMENT, jamais un blocage, et surtout aucune remédiation
    // automatique : contrairement à un job pvesr que PVE lie à UN seul invité,
    // un job Site Recovery porte une LISTE de VMID ou un jeu de tags. Le
    // supprimer pour débloquer cet invité arrêterait la réplication de tous les
    // autres. L'édition du job reste à un humain.
    const siteRecoveryJobs = await findSiteRecoveryJobsForGuest(id, safeVmid)
    for (const job of siteRecoveryJobs) {
      const shared = job.otherVmids.length
      issues.push({
        type: 'warning',
        code: 'SITE_RECOVERY_JOB',
        message: `VM is covered by ProxCenter replication job "${job.name}"`,
        siteRecovery: job,
        details: shared > 0
          ? `That job also replicates ${shared} other guest(s) (${job.otherVmids.join(', ')}), so it must NOT be deleted to unblock this migration. The guest is leaving this cluster: remove it from the job, or retarget the job, after the migration.`
          : `${job.byTag ? 'The job selects its guests by tag, so this guest will silently stop matching once it leaves this cluster. ' : ''}The guest is leaving this cluster: remove it from the job, or retarget the job, after the migration.`,
      })
    }

    // 2b. Vérifier les snapshots — bloquant pour remote-migrate (qm remote-migrate
    // ne supporte pas les VMs avec snapshots). Sans copie, ils suivent le guest :
    // leurs sections restent dans le fichier et leurs données dans les volumes.
    if (!handover) {
      try {
        const snaps = await pveFetch<any[]>(sourceConn, `/nodes/${encodeURIComponent(safeNode)}/${kind}/${safeVmid}/snapshot`)
        const realSnaps = (snaps || []).filter((s: any) => s?.name !== 'current')
        if (realSnaps.length > 0) {
          issues.push({
            type: 'error',
            code: 'SNAPSHOTS_PRESENT',
            message: `${isContainer ? 'Container' : 'VM'} has ${realSnaps.length} snapshot(s) that must be removed before cross-cluster migration`,
            details: isContainer
              ? "Proxmox refuses to copy a container with snapshots, and only after it stopped it. Delete them from the container's Snapshots tab then retry the migration."
              : "Cross-cluster migration does not support VMs with snapshots. Delete them from the VM's Snapshots tab then retry the migration.",
            remediation: {
              kind: 'snapshots',
              names: realSnaps.map((s: any) => String(s?.name)).filter(Boolean),
              reversible: false,
            },
          })
        }
      } catch (e: any) {
        issues.push({
          type: 'warning',
          code: 'SNAPSHOTS_CHECK_FAILED',
          message: 'Could not verify snapshots on the source VM',
          context: {},
          details: e?.message || String(e),
        })
      }
    }

    // 2d. Conteneur : un point de montage lié au nœud (bind, device) n'existe
    // pas sur l'autre cluster. Proxmox refuse le bind non partagé tout de
    // suite, mais copie tout avant de refuser un bind partagé (lab 09/12).
    const containerConf = isContainer ? inspectGuestConf(configToText(vmConfig), 'lxc') : null
    if (containerConf && !handover && containerConf.blockers.length > 0) {
      const keys = containerConf.blockers.map(b => b.key).join(', ')
      issues.push({
        type: 'error',
        code: 'NOT_PORTABLE',
        message: `The container is bound to its node or locked (${keys})`,
        details: 'Bind mounts and host devices do not exist on another cluster, even marked shared, and a lock means a task still holds the container. Remove them, or move the data to a volume on a Proxmox storage, then retry.',
        context: { keys },
      })
    }

    // 2e. Sans copie (`handover`) le déplacement relève de ui#1460. Avec
    // copie, un conteneur de vDC arriverait hors de tout vDC : seules les VM
    // rejoignent le vDC du tenant sur la cible (#1335).
    let sourceStatus: string | undefined
    if (!handover) {
      const resources = await pveFetch<any[]>(sourceConn, '/cluster/resources?type=vm').catch(() => [])
      const entry = (Array.isArray(resources) ? resources : []).find((r: any) => String(r?.vmid) === safeVmid)
      // /cluster/resources lags a few seconds behind a start: the container's
      // own status decides whether it will be restarted.
      sourceStatus = isContainer
        ? (await pveFetch<any>(sourceConn, `/nodes/${encodeURIComponent(safeNode)}/lxc/${safeVmid}/status/current`).catch(() => null))?.status
        : undefined
      const vdc = isContainer && entry?.pool ? await findVdcByPool(id, String(entry.pool)) : null
      if (vdc) {
        issues.push({
          type: 'error',
          code: 'CONTAINER_IN_VDC',
          message: `The container belongs to vDC "${vdc.name}": only virtual machines join the vDC on the target cluster`,
          details: 'Moving it would land it outside any vDC on the target. Move it within its cluster, or recreate it in the vDC on the target.',
          context: { vdc: vdc.name },
        })
      }
    }

    // 2f. Conteneur en marche : Proxmox l'arrête, copie ses volumes en entier
    // (hors ZFS vers ZFS), puis le démarre sur la cible.
    if (containerConf && !handover && sourceStatus === 'running') {
      const gib = provisionedGib(vmConfig)
      issues.push({
        type: 'warning',
        code: 'CONTAINER_RESTART',
        message: `The container will be stopped, copied${gib ? ` (${gib} GiB)` : ''}, then started on the target`,
        details: 'Containers do not move live. The downtime lasts the shutdown, the copy of every volume (the whole provisioned size, except ZFS to ZFS) and the start.',
        context: { size: gib || '?' },
      })
    }

    // 2f bis. Supprimer la source détruit un invité : le lancement exige
    // vm.delete en plus de vm.migrate, le contrôle le dit avant.
    if (body.deleteSource === true && (await checkPermission(PERMISSIONS.VM_DELETE, 'vm', resourceId))) {
      issues.push({
        type: 'error',
        code: 'DELETE_NOT_ALLOWED',
        message: 'You are not allowed to delete this guest, so the source cannot be deleted after the migration',
        details: 'Deleting the source needs the vm.delete permission on the guest, on top of vm.migrate. Untick the source deletion, or ask for that permission.',
        context: { permission: 'vm.delete' },
      })
    }

    // 2g. Suppression de la source sans SSH : la tâche Proxmox la supprime, et
    // ProxCenter retire ensuite le VMID du pool, des ACL, du pare-feu et des
    // jobs de sauvegarde. Ces derniers exigent Sys.Modify sur / ; sans SSH ni
    // suppression, la source reste verrouillée (`lock: migrate`).
    if (!handover && !(await sshReady(id))) {
      if (body.deleteSource === true) {
        const permissions = await pveFetch<PvePermissions>(sourceConn, '/access/permissions?path=%2F').catch(() => null)
        if (permissions && !hasPrivilegeAt(permissions, '/', 'Sys.Modify')) {
          issues.push({
            type: 'warning',
            code: 'BACKUP_JOBS_NOT_CLEANED',
            message: 'The source connection token cannot edit backup jobs: the VMID will stay in them',
            details: 'Without SSH, Proxmox deletes the source itself and ProxCenter then removes the VMID from its pool, ACLs, firewall and backup jobs. Editing backup jobs needs Sys.Modify on /. Remove the VMID from the backup jobs by hand after the migration, or grant that privilege.',
            context: { privilege: 'Sys.Modify' },
          })
        }
      } else {
        issues.push({
          type: 'warning',
          code: 'SOURCE_STAYS_LOCKED',
          message: 'Without SSH on the source connection, the source stays locked after the migration',
          details: `Proxmox keeps the source stopped with the "migrate" lock. Release it on the node with "${isContainer ? 'pct' : 'qm'} unlock ${safeVmid}", enable SSH on the connection, or delete the source with the migration.`,
          context: { command: `${isContainer ? 'pct' : 'qm'} unlock ${safeVmid}` },
        })
      }
    }

    // 3. Extraire les infos réseau de la VM source
    const vmNetworks: { id: string; bridge: string; mtu?: number }[] = []
    for (const [key, value] of Object.entries(vmConfig)) {
      if (/^net\d+$/.test(key) && typeof value === 'string') {
        const bridgeMatch = /bridge=([^,]+)/.exec(value)
        const mtuMatch = /mtu=(\d+)/.exec(value)
        if (bridgeMatch) {
          vmNetworks.push({
            id: key,
            bridge: bridgeMatch[1],
            mtu: mtuMatch ? Number.parseInt(mtuMatch[1]) : undefined
          })
        }
      }
    }

    // 4. Vérifier cloud-init (peut causer des problèmes à l'export)
    if (!handover) {
      for (const [key, value] of Object.entries(vmConfig)) {
        if (typeof value === 'string' && value.includes('cloudinit')) {
          issues.push({
            type: 'warning',
            code: 'CLOUD_INIT_DRIVE',
            message: `Cloud-init drive detected on ${key}`,
            context: { drive: key },
            details: 'Cloud-init drives may cause "no export formats" errors. Consider removing before migration.'
          })
        }
      }
    }

    // 5. Vérifier CPU type host / max — live-migration cross-CPU crash le guest
    // Quand le cputype est "host" (ou "max"), qemu expose le CPU physique réel
    // de l'hôte au guest. En live migration vers un host de modèle CPU différent,
    // le contrat CPUID change au moment du state handover et qemu exit proprement
    // sur la cible (même symptôme qu'un vMotion sans EVC). La seule vraie parade
    // est un cputype nommé portable (ex: x86-64-v3).
    const cpuTypeRaw = (vmConfig.cpu ? String(vmConfig.cpu).split(',')[0] : '').trim().toLowerCase()
    // Sans copie le guest redémarre à froid : aucun état CPU ne passe d'un hôte à l'autre.
    if (!handover && (cpuTypeRaw === 'host' || cpuTypeRaw === 'max')) {
      let sourceCpuModel: string | undefined
      let targetCpuModel: string | undefined
      try {
        const srcStatus = await pveFetch<any>(sourceConn, `/nodes/${encodeURIComponent(safeNode)}/status`)
        sourceCpuModel = srcStatus?.cpuinfo?.model?.trim()
      } catch {
        // can't read source status — degrade to a warning below
      }
      try {
        const tgtStatus = await pveFetch<any>(targetConn, `/nodes/${encodeURIComponent(safeTargetNode)}/status`)
        targetCpuModel = tgtStatus?.cpuinfo?.model?.trim()
      } catch {
        // can't read target status — degrade to a warning below
      }

      if (sourceCpuModel && targetCpuModel && sourceCpuModel !== targetCpuModel) {
        issues.push({
          type: 'error',
          code: 'CPU_HOST_MISMATCH',
          message: `VM uses CPU type "${cpuTypeRaw}" and source/target CPU models differ`,
          context: { cpu: cpuTypeRaw },
          details: `Source: ${sourceCpuModel} — Target: ${targetCpuModel}. Live migration will crash the VM on the target right after state transfer (same mechanism as vMotion without EVC). Set the VM CPU type to a portable named type (e.g. "x86-64-v3") on the source and cold-reboot the VM, then retry the migration.`
        })
      } else {
        const matchDetail = sourceCpuModel && targetCpuModel
          ? `Source and target CPUs match (${sourceCpuModel}), so live migration should work — but any difference in microcode, flags or errata between the two hosts can still crash the guest at handover.`
          : `Could not verify source or target CPU model to compare them. Live migration will crash the VM if the physical CPUs differ.`
        issues.push({
          type: 'warning',
          code: 'CPU_HOST',
          message: `VM uses CPU type "${cpuTypeRaw}"`,
          context: { cpu: cpuTypeRaw },
          details: `${matchDetail} Consider switching the VM CPU type to a portable named type like "x86-64-v3" before migrating.`
        })
      }
    }

    // 5b. Type CPU nommé (builtin ou custom-*) : vérifier qu'il existe sur la
    // cible. Les modèles custom vivent dans /etc/pve/virtual-guest/cpu-models.conf
    // de chaque cluster ; absent de la cible, remote-migrate échoue après coup (#665).
    if (cpuTypeRaw && cpuTypeRaw !== 'host' && cpuTypeRaw !== 'max') {
      const cpuTypeName = String(vmConfig.cpu).split(',')[0].trim()
      try {
        const targetCpus = await pveFetch<any[]>(targetConn, `/nodes/${encodeURIComponent(safeTargetNode)}/capabilities/qemu/cpu`)
        const available = new Set((Array.isArray(targetCpus) ? targetCpus : []).map((c: any) => String(c?.name || '').toLowerCase()))
        if (available.size > 0 && !available.has(cpuTypeRaw)) {
          issues.push({
            type: 'error',
            code: 'CPU_TYPE_NOT_ON_TARGET',
            message: `CPU type "${cpuTypeName}" is not available on target node "${targetNode}"`,
            context: { cpu: cpuTypeName, node: targetNode },
            details: cpuTypeRaw.startsWith('custom-')
              ? `"${cpuTypeName}" is a custom CPU model defined on the source cluster (/etc/pve/virtual-guest/cpu-models.conf). Define the same model on the target cluster before migrating, or switch the VM to a built-in CPU type.`
              : `The target node does not report this CPU type in its QEMU capabilities. Switch the VM to a CPU type available on the target (e.g. "x86-64-v2-AES") before migrating.`
          })
        }
      } catch (e: any) {
        issues.push({
          type: 'warning',
          code: 'CPU_TYPE_CHECK_FAILED',
          message: `Could not verify that CPU type "${cpuTypeName}" is available on the target`,
          context: { cpu: cpuTypeName },
          details: e?.message || String(e)
        })
      }
    }

    // ========== VÉRIFICATIONS CIBLE ==========

    // 6. Vérifier que le nœud cible existe et est online
    try {
      const targetNodes = await pveFetch<any[]>(targetConn, '/nodes')
      const targetNodeInfo = targetNodes?.find((n: any) => n.node === targetNode)
      if (!targetNodeInfo) {
        issues.push({
          type: 'error',
          code: 'TARGET_NODE_NOT_FOUND',
          message: `Target node "${targetNode}" not found`,
          context: { node: targetNode },
          details: 'The specified target node does not exist on the target cluster'
        })
      } else if (targetNodeInfo.status !== 'online') {
        issues.push({
          type: 'error',
          code: 'TARGET_NODE_OFFLINE',
          message: `Target node "${targetNode}" is offline`,
          context: { node: targetNode },
          details: `Current status: ${targetNodeInfo.status}`
        })
      }
    } catch (e: any) {
      issues.push({
        type: 'error',
        code: 'TARGET_CLUSTER_UNREACHABLE',
        message: 'Cannot connect to target cluster',
        context: {},
        details: e.message
      })
      return NextResponse.json({ valid: false, issues })
    }

    // 7. Vérifier le stockage cible (sans copie, la preuve de stockage partagé
    // de remote-migrate/shared-storage en tient lieu)
    if (!handover) {
      try {
        const targetStorages = await pveFetch<any[]>(targetConn, `/nodes/${encodeURIComponent(safeTargetNode)}/storage`)
        const storageInfo = targetStorages?.find((s: any) => s.storage === targetStorage)
        if (!storageInfo) {
          issues.push({
            type: 'error',
            code: 'TARGET_STORAGE_NOT_FOUND',
            message: `Target storage "${targetStorage}" not found`,
            context: { storage: targetStorage },
            details: `Storage not available on node ${targetNode}`
          })
        } else {
          // Un conteneur s'installe sur un stockage `rootdir`, une VM sur `images`.
          if (isContainer && storageInfo.content && !String(storageInfo.content).split(',').includes('rootdir')) {
            issues.push({
              type: 'error',
              code: 'TARGET_STORAGE_NO_ROOTDIR',
              message: `Target storage "${targetStorage}" cannot store containers`,
              context: { storage: targetStorage },
              details: `Content types: ${storageInfo.content}`
            })
          }
          if (!isContainer && storageInfo.content && !storageInfo.content.includes('images')) {
            issues.push({
              type: 'error',
              code: 'TARGET_STORAGE_NO_IMAGES',
              message: `Target storage "${targetStorage}" cannot store VM images`,
              context: { storage: targetStorage },
              details: `Content types: ${storageInfo.content}`
            })
          }
          // Copie à froid : Proxmox exporte chaque disque dans un format que le
          // stockage cible doit importer (un pool ZFS ne parle que `zfs`). Une
          // migration à chaud de VM passe par NBD et n'est pas concernée ; un
          // conteneur est toujours copié à froid, même en marche (lab 09/12 :
          // lvmthin vers zfspool refusé 7 s après son arrêt).
          const status = isContainer ? null : await pveFetch<any>(sourceConn, `/nodes/${encodeURIComponent(safeNode)}/qemu/${safeVmid}/status/current`).catch(() => null)
          if (isContainer || status?.status !== 'running') {
            const sourceStorages = await pveFetch<any[]>(sourceConn, '/storage').catch(() => [])
            const types = new Map((Array.isArray(sourceStorages) ? sourceStorages : []).map((s: any) => [String(s?.storage), String(s?.type)]))
            const sourceType = (containerConf ?? inspectGuestConf(configToText(vmConfig), 'qemu')).storages
              .map(storage => types.get(storage))
              .find(type => offlineCopyFormatMismatch(type, storageInfo.type))
            if (sourceType) {
              issues.push({
                type: 'error',
                code: 'STORAGE_FORMAT_MISMATCH',
                message: `Proxmox cannot copy a ${sourceType} disk to the ${storageInfo.type} storage "${targetStorage}" offline`,
                context: { storage: targetStorage, sourceType, targetType: String(storageInfo.type) },
                details: isContainer
                  ? 'A container is copied volume by volume in a format both storages support: pick a target storage of a compatible type.'
                  : 'A stopped VM is copied disk by disk in a format both storages support: pick a target storage of a compatible type, or migrate the VM live.',
              })
            }
          }
          // Vérifier l'espace disponible
          if (storageInfo.avail !== undefined && storageInfo.avail < 1024 * 1024 * 1024) { // < 1GB
            issues.push({
              type: 'warning',
              code: 'TARGET_STORAGE_LOW_SPACE',
              message: `Target storage "${targetStorage}" has low available space`,
              context: { storage: targetStorage, free: (storageInfo.avail / (1024 * 1024 * 1024)).toFixed(2) },
              details: `Available: ${(storageInfo.avail / (1024 * 1024 * 1024)).toFixed(2)} GB`
            })
          }
        }
      } catch (e: any) {
        issues.push({
          type: 'warning',
          code: 'TARGET_STORAGE_CHECK_FAILED',
          message: 'Could not verify target storage',
          context: {},
          details: e.message
        })
      }
    }

    // 8. Vérifier le bridge cible et son MTU
    try {
      const targetNetwork = await pveFetch<any[]>(targetConn, `/nodes/${encodeURIComponent(safeTargetNode)}/network`)
      const bridgeInfo = targetNetwork?.find((n: any) => n.iface === targetBridge)
      
      if (!bridgeInfo) {
        issues.push({
          type: 'error',
          code: 'TARGET_BRIDGE_NOT_FOUND',
          message: `Target bridge "${targetBridge}" not found`,
          context: { bridge: targetBridge },
          details: `Bridge not available on node ${targetNode}`
        })
      } else {
        // Vérifier le type (doit être un bridge)
        if (bridgeInfo.type !== 'bridge' && bridgeInfo.type !== 'OVSBridge') {
          issues.push({
            type: 'warning',
            code: 'TARGET_NOT_A_BRIDGE',
            message: `"${targetBridge}" is not a bridge interface`,
            context: { bridge: targetBridge, kind: String(bridgeInfo.type) },
            details: `Type: ${bridgeInfo.type}`
          })
        }

        // Vérifier MTU
        const targetMtu = bridgeInfo.mtu || 1500
        for (const net of vmNetworks) {
          const vmMtu = net.mtu || 1500
          if (vmMtu > targetMtu) {
            issues.push({
              type: 'error',
              code: 'MTU_MISMATCH',
              message: `MTU mismatch: VM ${net.id} has MTU ${vmMtu}, target bridge has MTU ${targetMtu}`,
              context: { iface: net.id, vmMtu, targetMtu },
              details: `Reduce VM's ${net.id} MTU to ${targetMtu} or less, or increase target bridge MTU`
            })
          }
        }
      }
    } catch (e: any) {
      issues.push({
        type: 'warning',
        code: 'TARGET_NETWORK_CHECK_FAILED',
        message: 'Could not verify target network configuration',
        context: {},
        details: e.message
      })
    }

    // 9. Vérifier si le VMID est déjà utilisé sur la cible
    try {
      const targetVms = await pveFetch<any[]>(targetConn, '/cluster/resources?type=vm')
      const existingVm = targetVms?.find((v: any) => v.vmid === landingVmid)
      if (existingVm) {
        issues.push({
          // Sans copie les disques s'appellent vm-<VMID>-… : le guest ne peut pas en changer.
          type: handover ? 'error' : 'warning',
          code: 'VMID_EXISTS_ON_TARGET',
          message: `VMID ${landingVmid} already exists on target cluster`,
          context: { vmid: String(landingVmid), node: String(existingVm.node || '') },
          details: handover
            ? `Existing VM: ${existingVm.name || 'unnamed'} on ${existingVm.node}. Without copy the guest keeps its VMID, the one its disks are named after.`
            : `Existing VM: ${existingVm.name || 'unnamed'} on ${existingVm.node}. Use a different target VMID.`
        })
      }
    } catch {
      // Non-blocking check
    }

    // 10. Vérifier les ressources du nœud cible (CPU/RAM)
    try {
      const targetNodeStatus = await pveFetch<any>(targetConn, `/nodes/${encodeURIComponent(safeTargetNode)}/status`)
      const vmCores = vmConfig.cores || 1
      const vmSockets = vmConfig.sockets || 1
      const vmMemory = vmConfig.memory || 512

      // Vérifier CPU
      const targetMaxCpu = targetNodeStatus.cpuinfo?.cpus || 0
      if (vmCores * vmSockets > targetMaxCpu) {
        issues.push({
          type: 'warning',
          code: 'INSUFFICIENT_CPU',
          message: `VM requires ${vmCores * vmSockets} vCPUs, target has ${targetMaxCpu}`,
          context: { needed: vmCores * vmSockets, available: targetMaxCpu },
          details: 'VM may have performance issues'
        })
      }

      // Vérifier RAM disponible
      const targetFreeMemory = (targetNodeStatus.memory?.free || 0) / (1024 * 1024) // En MB
      if (vmMemory > targetFreeMemory) {
        issues.push({
          type: 'warning',
          code: 'INSUFFICIENT_MEMORY',
          message: `VM requires ${vmMemory} MB RAM, target has ${Math.round(targetFreeMemory)} MB free`,
          context: { needed: vmMemory, available: Math.round(targetFreeMemory) },
          details: 'Consider freeing up memory on target node'
        })
      }
    } catch {
      // Non-blocking check
    }

    // Déterminer si la migration est valide (pas d'erreurs bloquantes)
    const hasErrors = issues.some(i => i.type === 'error')

    return NextResponse.json({
      valid: !hasErrors,
      issues,
      summary: {
        errors: issues.filter(i => i.type === 'error').length,
        warnings: issues.filter(i => i.type === 'warning').length
      }
    })

  } catch (e: any) {
    console.error('[remote-migrate/check] Error:', String(e?.message || e).replace(/[\r\n]/g, ''))
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

/**
 * The provisioned size of a container's volumes in GiB, from the `size=` of
 * `rootfs` and every `mpN` on a storage. Proxmox copies all of it, used or
 * not, unless both ends are ZFS. 0 when no size can be read.
 */
function provisionedGib(config: Record<string, unknown>): number {
  let bytes = 0
  const unit: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
  for (const [key, value] of Object.entries(config || {})) {
    if (!/^(rootfs|mp\d+)$/.test(key) || typeof value !== 'string' || value.startsWith('/')) continue
    const size = /(?:^|,)size=(\d+(?:\.\d+)?)([KMGT])?/.exec(value)
    if (size) bytes += Number(size[1]) * (unit[size[2] ?? ''] ?? 1)
  }

  return Math.round((bytes / 1024 ** 3) * 10) / 10
}

export const POST = withPublicApiGuard("vm-remote-migrate-check", handler)
