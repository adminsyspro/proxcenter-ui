/**
 * Screenshot of a running QEMU guest, shared by the inventory console preview
 * route and the VDI "My desktops" preview (roadmap#285).
 *
 * `qm monitor ... screendump` runs over SSH on the node and the PPM comes back
 * base64, re-encoded here to a JPEG of ~100 KB. A frame is cached 5 s and the
 * "has a framebuffer" verdict 60 s, so bursts of polls cost one capture.
 *
 * Rights stay with the caller: `mayUseNode` says whether a frame captured on a
 * given node may be served (the guest may have moved since the URL was built).
 */
import { asRoot } from "@/lib/ssh/sudo"
import { ppmToJpeg } from "@/lib/console/ppm"
import { pveFetch } from "@/lib/proxmox/client"
import { locateVmInCluster } from "@/lib/proxmox/locateVm"
import { safeLog } from "@/lib/log/sanitize"
import { executeSSH } from "@/lib/ssh/exec"
import { resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"

const screenshotCache = new Map<string, { jpeg: Buffer; timestamp: number; node: string }>()
const CACHE_TTL = 5_000 // 5 seconds

const hasFramebufferCache = new Map<string, { value: boolean; timestamp: number }>()
const FRAMEBUFFER_TTL = 60_000 // 60 seconds

export function pruneScreenshotCaches(now: number = Date.now()): void {
  for (const [key, val] of screenshotCache) {
    if (now - val.timestamp > CACHE_TTL * 2) screenshotCache.delete(key)
  }
  for (const [key, val] of hasFramebufferCache) {
    if (now - val.timestamp > FRAMEBUFFER_TTL * 2) hasFramebufferCache.delete(key)
  }
}

setInterval(() => pruneScreenshotCaches(), 30_000)

/** Is a frame of this guest cached and still fresh (served without any capture)? */
export function hasFreshScreenshot(connectionId: string, node: string, vmid: string): boolean {
  const cached = screenshotCache.get(`${connectionId}:${node}:${vmid}`)
  return !!cached && Date.now() - cached.timestamp < CACHE_TTL
}

export const NOT_CAPTURED = { data: null, reason: 'ssh_failed', movedTo: null }

type Conn = { id: string; baseUrl: string; apiToken: string; insecureDev?: boolean }
type Capture = { ssh: Awaited<ReturnType<typeof executeSSH>>; node: string; movedTo: string | null }

export type ScreenshotResult =
  | { kind: "jpeg"; jpeg: Buffer; headers?: Record<string, string> }
  | { kind: "json"; body: Record<string, unknown> }

export interface ScreenshotInput {
  conn: Conn
  connectionId: string
  node: string
  /** Already validated by assertVmid. */
  vmid: string
  /** May a frame captured on `node` be served to this caller? */
  mayUseNode: (node: string) => Promise<boolean>
}

/**
 * The monitor call fails when the VM is not on the URL node. Most common
 * cause: an intra-cluster migration moved the VM and the caller still holds
 * the stale source node. Re-resolve it via /cluster/resources and retry once
 * there, if the caller may use that node (roadmap#223); null when it may not.
 */
async function captureOnLocatedNode(input: ScreenshotInput, cmd: string, first: Capture): Promise<Capture | null> {
  const { conn, vmid } = input
  const located = await locateVmInCluster(conn as any, vmid, "qemu")
  if (!located || located.node === first.node) return first
  if (!(await input.mayUseNode(located.node))) return null
  const nodeIp = await resolveNodeSshEndpoint(conn as any, located.node)
  return { ssh: await executeSSH(conn.id, nodeIp, cmd, undefined, { readOnly: true }), node: located.node, movedTo: located.node }
}

export async function captureGuestScreenshot(input: ScreenshotInput): Promise<ScreenshotResult> {
  const { conn, connectionId: id, node, vmid } = input

  // Check cache first
  const cacheKey = `${id}:${node}:${vmid}`
  const cached = screenshotCache.get(cacheKey)

  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    // A frame captured on another node than the URL's: the caller must be
    // allowed there too, as on the capture itself (roadmap#223).
    if (cached.node !== node && !(await input.mayUseNode(cached.node))) {
      return { kind: "json", body: NOT_CAPTURED }
    }
    return { kind: "jpeg", jpeg: cached.jpeg, headers: { "X-Screenshot-Cache": "hit" } }
  }

  // Serial-only / headless VMs (vga: serial0, none, or GPU passthrough) have
  // no graphical framebuffer, so `qm monitor ... screendump` always fails with
  // "There is no console to take a screendump from": no PPM is written and the
  // command exits non-zero. Detect that up front and skip the guaranteed-failing
  // SSH: otherwise the client poll spams the orchestrator ERR log forever and
  // the UI shows a perpetually-black frame. The client uses reason=no_display
  // to render a "serial console" badge and stop polling. The VM config lives in
  // the shared cluster FS, so any reachable node answers regardless of placement.
  const fbKey = `${id}:${node}:${vmid}`
  const fbCached = hasFramebufferCache.get(fbKey)
  if (fbCached && Date.now() - fbCached.timestamp < FRAMEBUFFER_TTL) {
    if (!fbCached.value) return { kind: "json", body: { data: null, reason: "no_display" } }
  } else {
    try {
      const cfg = await pveFetch<{ vga?: string }>(
        conn,
        `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`
      )
      const vga = String(cfg?.vga || "").toLowerCase().trim()
      const hasFramebuffer = !(vga.startsWith("serial") || vga === "none")
      hasFramebufferCache.set(fbKey, { value: hasFramebuffer, timestamp: Date.now() })
      if (!hasFramebuffer) return { kind: "json", body: { data: null, reason: "no_display" } }
    } catch {
      // Config probe failed (node transiently down, etc.): fall through to the
      // normal screendump path rather than hiding a VM that may be capturable.
    }
  }

  try {
    const tmpFile = `/tmp/pxc-screen-${vmid}.ppm`
    // The monitor command is an argument of pvesh, not stdin of `qm monitor`:
    // a sudoers rule can pin an argument, and the here-string `<<<` did not
    // exist in the /bin/sh (dash) that `sudo sh -c` runs, so no screenshot
    // ever came back for a sudo account. QEMU writes the file as root, so its
    // reading and removal are privileged too (0640 root:root); the EXIT trap
    // removes it on every outcome.
    const cmd = `trap '${asRoot(`rm -f ${tmpFile}`)}' EXIT; ${asRoot(`pvesh create /nodes/localhost/qemu/${vmid}/monitor --command 'screendump ${tmpFile}'`)} > /dev/null 2>&1 && ${asRoot(`base64 -w0 ${tmpFile}`)}`
    // The screendump only reads the guest's framebuffer, through a scratch
    // file the same command removes: a cluster outside the license stays
    // visible, pictures included (roadmap#58).
    const readOnly = { readOnly: true }

    // Try the originally-requested node first, then the node the VM runs on.
    let capture: Capture | null = { ssh: await executeSSH(conn.id, await resolveNodeSshEndpoint(conn as any, node), cmd, undefined, readOnly), node, movedTo: null }
    if (!capture.ssh.success) capture = await captureOnLocatedNode(input, cmd, capture)
    if (!capture) return { kind: "json", body: NOT_CAPTURED }
    const { ssh: sshResult, node: resolvedNode, movedTo } = capture

    if (!sshResult.success || !sshResult.output) {
      // The SSH error names the host and port the connection reaches: it
      // stays in the server log, the caller gets the reason code (roadmap#99).
      if (sshResult.error) console.error(`[screenshot] SSH failed on ${safeLog(resolvedNode)}:`, safeLog(sshResult.error))
      return { kind: "json", body: { ...NOT_CAPTURED, movedTo } }
    }

    // The node returns the framebuffer as a base64-encoded PPM (raw RGB bitmap).
    // Re-encode it to JPEG here so the browser-facing payload is ~100 KB instead
    // of several MB. A malformed/partial capture decodes to null; surface that
    // as JSON so the client treats it like any other transient failure.
    const ppmBuffer = Buffer.from(sshResult.output.trim(), "base64")
    const jpeg = ppmToJpeg(ppmBuffer)
    if (!jpeg) {
      return { kind: "json", body: { data: null, reason: "decode_failed", movedTo } }
    }

    // Cache the encoded frame under the resolved node so subsequent calls coming
    // through the stale node URL still hit the cache.
    const now = Date.now()
    screenshotCache.set(`${id}:${resolvedNode}:${vmid}`, { jpeg, timestamp: now, node: resolvedNode })
    if (resolvedNode !== node) {
      screenshotCache.set(cacheKey, { jpeg, timestamp: now, node: resolvedNode })
    }

    return { kind: "jpeg", jpeg, headers: movedTo ? { "X-Screenshot-Moved-To": movedTo } : undefined }
  } catch (e: any) {
    console.error('[screenshot] failed:', e?.message ?? e)
    return { kind: "json", body: { data: null, reason: 'error' } }
  }
}

export function screenshotResponse(result: ScreenshotResult): Response {
  if (result.kind === "json") return Response.json(result.body)
  return new Response(new Uint8Array(result.jpeg), {
    headers: {
      "Content-Type": "image/jpeg",
      // Live frame: never let a cache hand back a stale screen. The 5s in-memory
      // cache above already de-dupes bursts on the server side.
      "Cache-Control": "no-store",
      ...result.headers,
    },
  })
}
