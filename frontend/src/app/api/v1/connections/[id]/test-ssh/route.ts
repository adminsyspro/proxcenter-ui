import { NextResponse } from "next/server"

import { decryptSecret } from "@/lib/crypto/secret"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { getConnectionById } from "@/lib/connections/getConnection"
import { getConnectionOwnerPrisma } from "@/lib/connections/ownerPrisma"
import { pveFetch } from "@/lib/proxmox/client"
import { getNodeIp } from "@/lib/ssh/node-ip"
import { buildOrchestratorSshOverrides, normalizeSshAddress, pickNodeSshEndpoint } from "@/lib/ssh/node-endpoint-core"
import { executeSSHDirect } from "@/lib/ssh/exec"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"
import { buildSudoCheckCommand, parseSudoCheck, sudoProfilesFor } from "@/lib/ssh/sudo"
import { loadSudoRules } from "@/lib/ssh/loadSudoRules"
import type { HostKeyRefusal } from "@/lib/ssh/host-key-store"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { HOSTNAME_COMMAND } from '@/lib/ssh/nodeCommands'

/** A refused host key in the orchestrator's wire format, so the dialog reads one shape. */
function hostKeyWire(r: HostKeyRefusal | undefined) {
  return r ? { endpoint: r.endpoint, key_type: r.keyType, fingerprint: r.fingerprint, state: r.state } : undefined
}

export const runtime = "nodejs"


type SshCreds = { user: string, port: number, key?: string, password?: string, passphrase?: string }

/**
 * For a non-root account with sudo, check on every reachable node each rule
 * of the sudoers template of /settings?tab=ssh-commands (`sudo -n -l` on an
 * example of the rule, which runs nothing), so the dialog can name the
 * features that will fail and the rules the node's file lacks. One extra SSH
 * session per node, on the test only; no Proxmox API call.
 */
async function withSudoCheck(result: any, creds: SshCreds, connectionType: string) {
  if (!Array.isArray(result?.nodes)) return result
  const loaded = await loadSudoRules()
  const orchestratorAvailable = loaded.orchestratorAvailable
  // A backup server is asked about its own profile only, a cluster about the others.
  const scope = sudoProfilesFor(connectionType)
  const rules = loaded.rules.filter(r => scope.includes(r.profile))
  const command = buildSudoCheckCommand(rules)
  const nodes = await Promise.all(result.nodes.map(async (n: any) => {
    if (n?.status !== 'ok') return n
    const host = n.host || n.ip

    if (!host) return n
    const probe = await executeSSHDirect({
      op: 'connection.sudo-check', host, port: Number(n.port) > 0 ? Number(n.port) : creds.port, user: creds.user,
      key: creds.key, password: creds.password, passphrase: creds.passphrase, command, timeoutMs: 30_000,
    }).catch(() => null)

    return probe?.output ? { ...n, sudoCheck: parseSudoCheck(probe.output, rules) } : n
  }))

  return { ...result, nodes, sudoRulesPartial: !orchestratorAvailable }
}

function withSudoSkipped(result: any, ignoredForRoot: boolean) {
  return ignoredForRoot && result && typeof result === 'object' ? { ...result, sudoSkipped: 'root' } : result
}

/**
 * POST /api/v1/connections/[id]/test-ssh
 *
 * Test SSH connectivity to all nodes in a Proxmox cluster.
 * Tries the orchestrator first; falls back to direct ssh2 if unavailable.
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> | { id: string } }
) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  try {
    const params = await Promise.resolve(ctx.params)
    const id = (params as any)?.id

    if (!id) {
      return NextResponse.json({ error: "Missing params.id" }, { status: 400 })
    }

    // RBAC: Check connection.manage permission
    const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id)
    if (denied) return denied

    const prisma = await getConnectionOwnerPrisma(id, PERMISSIONS.CONNECTION_MANAGE)

    // Optional form overrides: allow testing SSH against unsaved edits in
    // the connection dialog. Missing fields fall back to the stored DB
    // values so users can test without re-entering an already-configured
    // key/password.
    let body: any = null

    try {
      const text = await req.text()

      if (text) body = JSON.parse(text)
    } catch {
      body = null
    }

    // Get connection with SSH credentials from database
    const connection = await prisma.connection.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        type: true,
        baseUrl: true,
        sshEnabled: true,
        sshPort: true,
        sshUser: true,
        sshAuthMethod: true,
        sshKeyEnc: true,
        sshPassEnc: true,
        sshUseSudo: true,
      }
    })

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    const effectiveSshEnabled = typeof body?.sshEnabled === 'boolean' ? body.sshEnabled : connection.sshEnabled
    const effectiveSshPort = Number(body?.sshPort) > 0 ? Number(body.sshPort) : (connection.sshPort || 22)
    const effectiveSshUser = (typeof body?.sshUser === 'string' && body.sshUser.trim()) ? body.sshUser.trim() : (connection.sshUser || 'root')

    const effectiveUseSudo = typeof body?.sshUseSudo === 'boolean' ? body.sshUseSudo : !!connection.sshUseSudo
    const sudoChecked = connection.type === 'pve' || connection.type === 'pbs'
    const probeSudo = effectiveUseSudo && effectiveSshUser !== 'root' && sudoChecked
    // root never goes through sudo, whatever the switch says: say so rather
    // than leave a green test that checked nothing.
    const sudoIgnoredForRoot = effectiveUseSudo && effectiveSshUser === 'root' && sudoChecked

    const effectiveAuthMethod = (body?.sshAuthMethod === 'key' || body?.sshAuthMethod === 'password')
      ? body.sshAuthMethod
      : connection.sshAuthMethod

    if (!effectiveSshEnabled) {
      return NextResponse.json({
        success: false,
        error: "SSH is not enabled for this connection"
      }, { status: 400 })
    }

    // Resolve SSH credentials: prefer form-provided values, fall back to
    // stored (decrypted) values. Only fall back when the stored auth method
    // matches the effective auth method, to avoid feeding a stored
    // passphrase to a password login (or vice versa).
    let sshKey: string | undefined
    let sshPassword: string | undefined
    let sshPassphrase: string | undefined

    const bodyKey = typeof body?.sshKey === 'string' && body.sshKey.trim() ? body.sshKey : undefined
    const bodyPassword = typeof body?.sshPassword === 'string' && body.sshPassword ? body.sshPassword : undefined
    const bodyPassphrase = typeof body?.sshPassphrase === 'string' && body.sshPassphrase ? body.sshPassphrase : undefined

    if (effectiveAuthMethod === 'key') {
      if (bodyKey) {
        sshKey = bodyKey
      } else if (connection.sshKeyEnc && connection.sshAuthMethod === 'key') {
        try {
          sshKey = decryptSecret(connection.sshKeyEnc)
        } catch (e: any) {
          console.error('[test-ssh] Failed to decrypt SSH key:', e)

          return NextResponse.json({
            success: false,
            error: "Failed to decrypt SSH key: " + e.message
          }, { status: 500 })
        }
      }

      if (bodyPassphrase) {
        sshPassphrase = bodyPassphrase
      } else if (!bodyKey && connection.sshPassEnc && connection.sshAuthMethod === 'key') {
        try {
          sshPassphrase = decryptSecret(connection.sshPassEnc)
        } catch (e: any) {
          console.error('[test-ssh] Failed to decrypt SSH passphrase:', e)
        }
      }
    } else if (effectiveAuthMethod === 'password') {
      if (bodyPassword) {
        sshPassword = bodyPassword
      } else if (connection.sshPassEnc && connection.sshAuthMethod === 'password') {
        try {
          sshPassword = decryptSecret(connection.sshPassEnc)
        } catch (e: any) {
          console.error('[test-ssh] Failed to decrypt SSH password:', e)
        }
      }
    }

    if (effectiveAuthMethod === 'key' && !sshKey) {
      return NextResponse.json({
        success: false,
        error: "Missing SSH private key. Enter a key in the form, or save the connection first."
      }, { status: 400 })
    }

    if (effectiveAuthMethod === 'password' && !sshPassword) {
      return NextResponse.json({
        success: false,
        error: "Missing SSH password. Enter a password in the form, or save the connection first."
      }, { status: 400 })
    }

    // Single-host connections (VMware ESXi, XCP-ng, Proxmox Backup Server):
    // test SSH directly to the host of the connection URL.
    if (connection.type !== 'pve') {
      const host = connection.baseUrl.replace(/^https?:\/\//, '').split(/[:/]/)[0]
      const port = effectiveSshPort
      const user = effectiveSshUser

      try {
        const result = await executeSSHDirect({ op: 'connection.test',
          host,
          port,
          user,
          key: sshKey,
          password: sshPassword,
          passphrase: sshPassphrase,
          command: HOSTNAME_COMMAND,
        })

        const single = {
          success: result.success,
          nodes: [{
            node: connection.name,
            ip: host,
            host,
            port,
            status: result.success ? 'ok' : 'error',
            error: result.success ? undefined : result.error,
            host_key: hostKeyWire(result.hostKey),
          }],
        }

        return NextResponse.json(probeSudo
          ? await withSudoCheck(single, { user, port, key: sshKey, password: sshPassword, passphrase: sshPassphrase }, connection.type)
          : withSudoSkipped(single, sudoIgnoredForRoot))
      } catch (e: any) {
        return NextResponse.json({
          success: false,
          nodes: [{
            node: connection.name,
            ip: host,
            status: 'error',
            error: e.message,
          }],
        })
      }
    }

    // Per-node SSH address and port overrides. The orchestrator gets them in
    // the same object form as rolling updates, so the test reaches the exact
    // host:port the other SSH paths use.
    const managedHosts = await prisma.managedHost.findMany({
      where: { connectionId: id },
      select: { node: true, sshAddress: true, sshPort: true },
    })
    const sshOverrides = buildOrchestratorSshOverrides(managedHosts)
    const overrideByNode = new Map(managedHosts.map(h => [h.node, h]))

    // 1. Try orchestrator first (PVE/PBS only)
    try {
      const sshCredentials: Record<string, unknown> = {
        sshEnabled: effectiveSshEnabled,
        sshPort: effectiveSshPort,
        sshUser: effectiveSshUser,
        sshAuthMethod: effectiveAuthMethod,
      }
      if (Object.keys(sshOverrides).length > 0) sshCredentials.ssh_overrides = sshOverrides
      if (sshKey) sshCredentials.sshKey = sshKey
      if (sshPassword) sshCredentials.sshPassword = sshPassword
      if (sshPassphrase) sshCredentials.sshPassphrase = sshPassphrase

      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 120000)

      const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/connections/${id}/test-ssh`, {
        method: 'POST',
        headers: await orchestratorHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(sshCredentials),
        signal: controller.signal,
      })

      clearTimeout(timeoutId)
      const result = await res.json()
      console.log(`[test-ssh] tested via orchestrator`)
      return NextResponse.json(probeSudo
        ? await withSudoCheck(result, { user: effectiveSshUser, port: effectiveSshPort, key: sshKey, password: sshPassword, passphrase: sshPassphrase }, connection.type)
        : withSudoSkipped(result, sudoIgnoredForRoot))
    } catch (fetchError: any) {
      if (fetchError.name === 'AbortError') {
        return NextResponse.json(
          { success: false, error: 'SSH test timeout - took too long' },
          { status: 504 }
        )
      }

      // Orchestrator unavailable – fall through to ssh2 fallback
      console.log(`[test-ssh] orchestrator unavailable, falling back to ssh2`)
    }

    // 2. Fallback: direct ssh2 test on each node
    const conn = await getConnectionById(id)
    if (!conn) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    // Fetch node list from Proxmox API
    let nodes: any[]
    try {
      nodes = await pveFetch<any[]>(conn, '/nodes')
    } catch (e: any) {
      return NextResponse.json({
        success: false,
        error: "Failed to fetch node list from Proxmox: " + e.message
      }, { status: 500 })
    }

    const user = effectiveSshUser

    const results = await Promise.all(
      (nodes || []).map(async (n: any) => {
        const nodeName = n.node || n.name
        if (!nodeName) return null

        const override = overrideByNode.get(nodeName) ?? null
        const reportedHost = normalizeSshAddress(override?.sshAddress)
          ? ''
          : await getNodeIp(conn, nodeName, { skipOverride: true })
        const endpoint = pickNodeSshEndpoint({ reportedHost, connSshPort: effectiveSshPort, override })
        const target = {
          node: nodeName,
          ip: endpoint.host,
          host: endpoint.host,
          port: endpoint.port,
          address_source: endpoint.source,
        }

        try {
          const result = await executeSSHDirect({ op: 'connection.test',
            host: endpoint.host,
            port: endpoint.port,
            user,
            key: sshKey,
            password: sshPassword,
            passphrase: sshPassphrase,
            command: HOSTNAME_COMMAND,
          })

          return {
            ...target,
            status: result.success ? 'ok' as const : 'error' as const,
            error: result.success ? undefined : result.error,
            host_key: hostKeyWire(result.hostKey),
          }
        } catch (e: any) {
          return {
            ...target,
            status: 'error' as const,
            error: e.message,
          }
        }
      })
    )

    const nodeResults = results.filter(Boolean)
    const allOk = nodeResults.every(r => r!.status === 'ok')

    const fallbackResult = { success: allOk, nodes: nodeResults }

    return NextResponse.json(probeSudo
      ? await withSudoCheck(fallbackResult, { user, port: effectiveSshPort, key: sshKey, password: sshPassword, passphrase: sshPassphrase }, connection.type)
      : withSudoSkipped(fallbackResult, sudoIgnoredForRoot))
  } catch (e: any) {
    console.error('[test-ssh] Error:', e)

    return NextResponse.json(
      { error: e?.message || String(e) },
      { status: 500 }
    )
  }
}
