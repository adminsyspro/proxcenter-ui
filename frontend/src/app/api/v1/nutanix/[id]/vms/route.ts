import { NextResponse } from "next/server"

import { getSessionPrisma } from "@/lib/tenant"
import { decryptSecret } from "@/lib/crypto/secret"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { NutanixClient } from "@/lib/nutanix/client"

export const runtime = "nodejs"

/**
 * GET /api/v1/nutanix/[id]/vms
 * List VMs from Nutanix Prism Central
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const prisma = await getSessionPrisma()
    const { id } = await params
    const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id)
    if (denied) return denied

    const conn = await prisma.connection.findUnique({
      where: { id },
      select: { id: true, name: true, baseUrl: true, apiTokenEnc: true, insecureTLS: true, type: true },
    })

    if (!conn || conn.type !== 'nutanix') {
      return NextResponse.json({ error: "Nutanix connection not found" }, { status: 404 })
    }

    const creds = decryptSecret(conn.apiTokenEnc)
    const colonIdx = creds.indexOf(':')
    const username = colonIdx > 0 ? creds.substring(0, colonIdx) : 'admin'
    const password = colonIdx > 0 ? creds.substring(colonIdx + 1) : creds
    const baseUrl = conn.baseUrl.replace(/\/$/, '')

    const client = new NutanixClient({
      baseUrl,
      username,
      password,
      insecureTLS: conn.insecureTLS,
    })

    const nutanixVms = await client.listVMs()

    // Map to the standard format expected by the frontend
    const vms = nutanixVms.map(vm => ({
      vmid: vm.uuid,
      name: vm.name,
      status: vm.powerState === 'ON' ? 'running' : 'stopped',
      cpu: vm.numCpus || undefined,
      memory_size_MiB: vm.memoryMB || undefined,
      power_state: vm.powerState,
      guest_OS: vm.osType || undefined,
      committed: vm.diskSizeBytes || undefined,
      clusterName: vm.clusterName || undefined,
    }))

    return NextResponse.json({ data: { vms, connectionName: conn.name } })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}
