/**
 * Shared VMware ESXi SOAP helpers
 * Used by both the VMware API routes and the migration pipeline
 */

import { retrieveAllPropertiesEx } from "./pagination"
import type { GuestDiskUsage } from "@/lib/migration/guest-space-report"

export interface SoapSession {
  baseUrl: string
  cookie: string
  insecureTLS: boolean
  // Dynamic MORs from ServiceContent (discovered via RetrieveServiceContent)
  sessionManager: string    // "ha-sessionmgr" on ESXi, "SessionManager" on vCenter
  propertyCollector: string  // "ha-property-collector" on ESXi, "propertyCollector" on vCenter
  rootFolder: string         // "ha-folder-root" on ESXi, "group-d1" on vCenter
  isVcenter: boolean         // true if connected to vCenter
  apiVersion: string         // vSphere API version from ServiceContent, e.g. "5.5" or "8.0.3.0" ("" when absent)
  datacenterPath?: string    // datacenter name for vCenter (used in dcPath for file downloads)
}

/** Discover service MORs via RetrieveServiceContent (works on both ESXi and vCenter) */
export async function soapRetrieveServiceContent(
  baseUrl: string,
  insecureTLS: boolean
): Promise<{
  sessionManager: string
  propertyCollector: string
  rootFolder: string
  isVcenter: boolean
  apiVersion: string
}> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrieveServiceContent>
      <urn:_this type="ServiceInstance">ServiceInstance</urn:_this>
    </urn:RetrieveServiceContent>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(baseUrl, body, "", insecureTLS)
  if (result.text.includes("faultstring") && !result.text.includes("returnval")) {
    const fault = /<faultstring>([^<]*)<\/faultstring>/.exec(result.text)?.[1] || "Unknown error"
    throw new Error(`RetrieveServiceContent failed: ${fault}`)
  }

  const sessionManager = /<sessionManager[^>]*>([^<]+)<\/sessionManager>/.exec(result.text)?.[1] || "ha-sessionmgr"
  const propertyCollector = /<propertyCollector[^>]*>([^<]+)<\/propertyCollector>/.exec(result.text)?.[1] || "ha-property-collector"
  const rootFolder = /<rootFolder[^>]*>([^<]+)<\/rootFolder>/.exec(result.text)?.[1] || "ha-folder-root"
  const apiType = /<apiType>([^<]+)<\/apiType>/.exec(result.text)?.[1] || "HostAgent"
  const apiVersion = /<version>([^<]+)<\/version>/.exec(result.text)?.[1] || ""
  const isVcenter = apiType === "VirtualCenter"

  return { sessionManager, propertyCollector, rootFolder, isVcenter, apiVersion }
}

/** Send a SOAP request to the ESXi /sdk endpoint.
 *
 * Uses undici's lower-level `request()` API rather than the WHATWG fetch
 * wrapper. Reason: in node 26-alpine (undici 8.x) the WHATWG Response
 * returned by `fetch()` exposes an EMPTY Headers object whenever a custom
 * `dispatcher` is passed (the path we take for `insecureTLS=true`). The
 * body still parses fine, but Set-Cookie is gone, so the vCenter session
 * cookie never makes it back to the caller and every subsequent SOAP
 * call fails with "The session is not authenticated." (observed live
 * 2026-05-21 on the prod v1.4.1 image). Undici `request()` returns
 * headers as a plain object indexed by lowercased name, and Set-Cookie
 * comes through as a string array, so we read the session cookie
 * directly without going through the broken Headers proxy.
 */
/**
 * Describe a SOAP fault the way vSphere actually reports it.
 *
 * `<faultstring>` alone is a generic vCenter wrapper: the incident in #587 gave
 * us nothing but "A general system error occurred: Undeclared fault", while the
 * concrete fault type sat in the `<detail>` block we were throwing away. Every
 * occurrence then cost another round of reasoning by elimination.
 *
 * Returns the faultstring, followed by the fault type declared in `<detail>` and
 * any localized message found there, so the job log carries what vSphere refused
 * rather than the wrapper around it. Null when the payload holds no fault.
 */
export function describeSoapFault(xml: string): string | null {
  const faultstring = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(xml)?.[1]?.trim()
  const detail = /<detail>([\s\S]*?)<\/detail>/.exec(xml)?.[1]
  if (!faultstring && !detail) return null

  const parts: string[] = []
  if (faultstring) parts.push(faultstring)

  if (detail) {
    // The concrete type is the first child element of <detail>, and vSphere also
    // repeats it in xsi:type. Prefer the element name, it carries the namespace
    // prefix stripped and reads the same as the API reference.
    // `[\s/>]` so a self-closing `<NotSupported/>` is recognised too, which is how
    // vSphere writes most faults that carry no extra fields.
    const type = /<(?:\w+:)?(\w+)[\s/>]/.exec(detail)?.[1]
    const localized = /<localizedMessage>([\s\S]*?)<\/localizedMessage>/.exec(detail)?.[1]?.trim()
    if (type && !["faultcause", "localizedmessage"].includes(type.toLowerCase())) parts.push(`fault type: ${type}`)
    if (localized && localized !== faultstring) parts.push(localized)
  }

  return parts.length ? parts.join(" | ") : null
}

export async function soapRequest(
  baseUrl: string,
  body: string,
  cookie: string,
  insecureTLS: boolean,
  timeoutMs = 30000
): Promise<{ text: string; cookie?: string }> {
  const { request, Agent } = await import("undici")
  const headers: Record<string, string> = {
    "Content-Type": "text/xml; charset=utf-8",
    SOAPAction: '"urn:vim25/8.0"',
    // See header comment on the previous fetch-based version: forcing identity
    // sidesteps brotli decompression edge cases on newer undici.
    "Accept-Encoding": "identity",
  }
  if (cookie) headers.Cookie = cookie
  const res = await request(`${baseUrl}/sdk`, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
    dispatcher: insecureTLS
      ? new Agent({ connect: { rejectUnauthorized: false }, allowH2: false })
      : undefined,
  })
  const text = await res.body.text()
  if (res.statusCode >= 400 && !text.includes("returnval")) {
    const fault = describeSoapFault(text)
    throw new Error(`SOAP error ${res.statusCode}: ${fault || text.substring(0, 500)}`)
  }
  // `request()` returns headers as `Record<string, string | string[]>`
  // keyed by lowercased name. Set-Cookie is the canonical repeating
  // header so it comes through as a string[] when there are multiple.
  const setCookieRaw = res.headers["set-cookie"]
  const setCookieArr = Array.isArray(setCookieRaw)
    ? setCookieRaw
    : typeof setCookieRaw === "string"
      ? [setCookieRaw]
      : []
  const rawCookie = setCookieArr[0] || ""
  return { text, cookie: rawCookie.split(";")[0] || "" }
}

/** Login via SOAP and return a SoapSession */
export async function soapLogin(
  baseUrl: string,
  username: string,
  password: string,
  insecureTLS: boolean
): Promise<SoapSession> {
  // Step 1: Discover MORs via RetrieveServiceContent (no auth needed)
  const serviceContent = await soapRetrieveServiceContent(baseUrl, insecureTLS)

  // Step 2: Login using the discovered SessionManager MOR
  const escUser = username.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  const escPass = password.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

  const loginBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:Login>
      <urn:_this type="SessionManager">${serviceContent.sessionManager}</urn:_this>
      <urn:userName>${escUser}</urn:userName>
      <urn:password>${escPass}</urn:password>
    </urn:Login>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(baseUrl, loginBody, "", insecureTLS)
  if (result.text.includes("InvalidLogin") || (result.text.includes("faultstring") && !result.text.includes("returnval"))) {
    const fault = /<faultstring>([^<]*)<\/faultstring>/.exec(result.text)?.[1] || "Authentication failed"
    throw new Error(`VMware login failed: ${fault}`)
  }
  return {
    baseUrl,
    cookie: result.cookie || "",
    insecureTLS,
    sessionManager: serviceContent.sessionManager,
    propertyCollector: serviceContent.propertyCollector,
    rootFolder: serviceContent.rootFolder,
    isVcenter: serviceContent.isVcenter,
    // Carried on the session so callers do not have to re-query ServiceContent:
    // the warm engine reads it to refuse a source its VDDK cannot read (#946).
    apiVersion: serviceContent.apiVersion,
  }
}

/** Logout the SOAP session */
export async function soapLogout(session: SoapSession): Promise<void> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body><urn:Logout><urn:_this type="SessionManager">${session.sessionManager}</urn:_this></urn:Logout></soapenv:Body>
</soapenv:Envelope>`
  await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS).catch(() => {})
}

/** Extract a property value from SOAP XML (raw: a nested value keeps its child elements) */
export function extractProp(xml: string, propName: string): string {
  const regex = new RegExp(
    `<propSet>\\s*<name>${propName.replaceAll(".", "\\.")}</name>\\s*<val[^>]*>([\\s\\S]*?)</val>\\s*</propSet>`
  )
  return regex.exec(xml)?.[1] || ""
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

/**
 * The text of an XML text node: the five predefined entities and numeric
 * character references are decoded. vSphere escapes `'`, `"`, `&`, `<` and
 * `>` in every name it returns (VM names, datastore paths, labels), so a
 * value read from the answer and then used as a path or shown to the user
 * must go through here, once.
 */
export function decodeXmlText(value: string): string {
  if (!value.includes("&")) return value
  return value.replaceAll(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (match, ref: string) => {
    if (ref[0] !== "#") return XML_ENTITIES[ref] ?? match
    const code = ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10)
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
}

/** A text property of the answer, decoded. For leaf values only, never for a nested one. */
export function extractTextProp(xml: string, propName: string): string {
  return decodeXmlText(extractProp(xml, propName))
}

/** Get full VM config via SOAP PropertyCollector */
export async function soapGetVmConfig(session: SoapSession, vmid: string): Promise<string> {
  const retrieveBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet>
          <urn:type>VirtualMachine</urn:type>
          <urn:pathSet>name</urn:pathSet>
          <urn:pathSet>config.guestFullName</urn:pathSet>
          <urn:pathSet>config.guestId</urn:pathSet>
          <urn:pathSet>config.hardware.numCPU</urn:pathSet>
          <urn:pathSet>config.hardware.numCoresPerSocket</urn:pathSet>
          <urn:pathSet>config.hardware.memoryMB</urn:pathSet>
          <urn:pathSet>config.version</urn:pathSet>
          <urn:pathSet>config.uuid</urn:pathSet>
          <urn:pathSet>config.firmware</urn:pathSet>
          <urn:pathSet>config.files.vmPathName</urn:pathSet>
          <urn:pathSet>config.changeTrackingEnabled</urn:pathSet>
          <urn:pathSet>config.hardware.device</urn:pathSet>
          <urn:pathSet>runtime.powerState</urn:pathSet>
          <urn:pathSet>storage.perDatastoreUsage</urn:pathSet>
          <urn:pathSet>snapshot</urn:pathSet>
          <urn:pathSet>guest.toolsStatus</urn:pathSet>
          <urn:pathSet>guest.toolsRunningStatus</urn:pathSet>
          <urn:pathSet>guest.toolsVersionStatus2</urn:pathSet>
          <urn:pathSet>guest.disk</urn:pathSet>
          <urn:pathSet>summary.guest.toolsStatus</urn:pathSet>
          <urn:pathSet>summary.guest.toolsRunningStatus</urn:pathSet>
        </urn:propSet>
        <urn:objectSet>
          <urn:obj type="VirtualMachine">${vmid}</urn:obj>
          <urn:skip>false</urn:skip>
        </urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, retrieveBody, session.cookie, session.insecureTLS)
  if (result.text.includes("ManagedObjectNotFound")) {
    throw new Error("VM not found on ESXi host")
  }
  return result.text
}

/** Power off a VM via SOAP */
export async function soapPowerOffVm(session: SoapSession, vmid: string): Promise<void> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:PowerOffVM_Task>
      <urn:_this type="VirtualMachine">${vmid}</urn:_this>
    </urn:PowerOffVM_Task>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring") && !result.text.includes("InvalidPowerState")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || result.text.substring(0, 500)
    throw new Error(`Failed to power off VM: ${fault}`)
  }

  // Wait for power off (poll power state)
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000))
    const xml = await soapGetVmConfig(session, vmid)
    if (extractProp(xml, "runtime.powerState") === "poweredOff") return
  }
  throw new Error("VM did not power off within 60s")
}

// ── vSphere task polling ────────────────────────────────────────────────────
//
// Every long-running vSphere call hands back a Task MOR that we poll through
// the PropertyCollector. The three snapshot helpers below each carried their
// own copy of that loop, all hardcoded to 60 iterations × 2 s = 120 s. That
// budget is meaningless on real workloads: merging a multi-terabyte delta on
// vSAN genuinely takes hours. Worse, two of the three copies simply *returned*
// when the 120 s elapsed — reporting "removed" while vCenter was still
// consolidating — and the next CreateSnapshot then hit a VM that could not
// take a snapshot and timed out in turn. Field incident: a 3 TB RHEL warm
// migration died on two consecutive 120 s stalls (remove gave up silently,
// then create timed out), leaving an orphan snapshot growing on a production
// VM. One helper, real budgets, and a give-up that is always visible.

/** Poll interval while a vSphere task is running. */
export const SOAP_TASK_POLL_MS = 2000
/** Poll interval used once a task has been running for SOAP_TASK_POLL_BACKOFF_AFTER_MS. */
export const SOAP_TASK_SLOW_POLL_MS = 10_000
/** A task still running after this long is a slow one — stop hammering the API. */
export const SOAP_TASK_POLL_BACKOFF_AFTER_MS = 2 * 60 * 1000
/** Budget for CreateSnapshot_Task (a busy VM can take minutes to quiesce/stun). */
export const SNAPSHOT_CREATE_TIMEOUT_MS = 30 * 60 * 1000
/** Budget for RemoveSnapshot_Task / RemoveAllSnapshots_Task: the delta merge is the slow part. */
export const SNAPSHOT_REMOVE_TIMEOUT_MS = 4 * 60 * 60 * 1000
/**
 * Budget for a removal whose consolidation nothing downstream waits on: the last
 * snapshot of a run, or failure cleanup. The full 4 h above is only justified
 * when a FOLLOWING CreateSnapshot would collide with the merge. Everywhere else
 * the caller is either holding a powered-off source (downtime is ticking) or
 * reporting a job that already failed, and hanging for hours trades one
 * regression for another. The task keeps running on vCenter; we stop waiting.
 */
export const SNAPSHOT_REMOVE_TERMINAL_TIMEOUT_MS = 15 * 60 * 1000
/** Budget for waiting out a consolidation already in flight on a VM. */
export const CONSOLIDATION_TIMEOUT_MS = 4 * 60 * 60 * 1000
/** Poll interval for runtime.consolidationNeeded. */
export const CONSOLIDATION_POLL_MS = 5000

/**
 * Per-call overrides for the task poll loop. Every field is optional and every
 * public helper takes this as a trailing parameter, so existing call sites are
 * unaffected; tests inject tiny values so nothing actually sleeps.
 */
export interface SoapTaskWaitOptions {
  /** Total budget before the helper gives up. */
  timeoutMs?: number
  /** Interval between polls during the first `backoffAfterMs`. */
  pollMs?: number
  /** Interval between polls after `backoffAfterMs` (never shorter than pollMs). */
  slowPollMs?: number
  /** Elapsed time after which the poll interval widens to `slowPollMs`. */
  backoffAfterMs?: number
}

/** Render a budget for an error message: "45s", "30min", "4h", "250ms". Pure. */
export function formatSoapBudget(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}min`
  const h = ms / 3_600_000
  return `${Number.isInteger(h) ? h : h.toFixed(1)}h`
}

/**
 * Poll a vSphere Task until it reports completion, or the budget elapses.
 *
 * Completion detection is deliberately the same loose `includes("success")` /
 * `includes("error")` test the three inlined loops used before: this helper is
 * shared by the warm, v2v and cold pipelines and a parsing change must not ride
 * along with the timeout fix. Callers get the raw response text back and decide
 * what "error" means for them (create throws, the removals just return).
 *
 * Returns the completed task's response text. An elapsed budget always throws,
 * naming the operation, the object and the real budget: giving up quietly is
 * the behaviour that caused the incident above, so this helper cannot do it.
 */
async function waitForSoapTask(
  session: SoapSession,
  taskMor: string,
  opts: SoapTaskWaitOptions & {
    timeoutMs: number
    /** Operation + object, used verbatim in the timeout message. */
    label: string
    /** Task properties to retrieve (defaults to info.state only). */
    paths?: string[]
  },
): Promise<{ text: string }> {
  const pollMs = opts.pollMs ?? SOAP_TASK_POLL_MS
  const slowPollMs = Math.max(pollMs, opts.slowPollMs ?? SOAP_TASK_SLOW_POLL_MS)
  const backoffAfterMs = opts.backoffAfterMs ?? SOAP_TASK_POLL_BACKOFF_AFTER_MS
  const pathTags = (opts.paths ?? ["info.state"]).map(p => `<urn:pathSet>${p}</urn:pathSet>`).join("")
  const statusBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet><urn:type>Task</urn:type>${pathTags}</urn:propSet>
        <urn:objectSet><urn:obj type="Task">${taskMor}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

  const started = Date.now()
  let elapsed = 0
  while (elapsed < opts.timeoutMs) {
    // Sleep first, exactly like the loops this replaces: a task is never ready
    // the instant it is created, and the first poll costs a round trip.
    await new Promise(r => setTimeout(r, elapsed >= backoffAfterMs ? slowPollMs : pollMs))
    const status = await soapRequest(session.baseUrl, statusBody, session.cookie, session.insecureTLS)
    if (status.text.includes("success") || status.text.includes("error")) return { text: status.text }
    elapsed = Date.now() - started
  }
  throw new Error(
    `${opts.label} did not complete within ${formatSoapBudget(opts.timeoutMs)} (vSphere task ${taskMor} is still running). ` +
    `vCenter may still be working on it — check the source VM before retrying.`,
  )
}

/** Create a snapshot on a VM (makes base disks read-only and downloadable while VM runs) */
export async function soapCreateSnapshot(session: SoapSession, vmid: string, name: string, description = "", quiesce = false, opts: SoapTaskWaitOptions = {}): Promise<string> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:CreateSnapshot_Task>
      <urn:_this type="VirtualMachine">${vmid}</urn:_this>
      <urn:name>${name}</urn:name>
      <urn:description>${description}</urn:description>
      <urn:memory>false</urn:memory>
      <urn:quiesce>${quiesce}</urn:quiesce>
    </urn:CreateSnapshot_Task>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || result.text.substring(0, 500)
    throw new Error(`Failed to create snapshot: ${fault}`)
  }

  // Extract task MOR and wait for completion
  const taskMor = /<returnval type="Task">([^<]+)<\/returnval>/.exec(result.text)?.[1]
  if (!taskMor) throw new Error("No task returned from CreateSnapshot_Task")

  const status = await waitForSoapTask(session, taskMor, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? SNAPSHOT_CREATE_TIMEOUT_MS,
    label: `Snapshot creation "${name}" on VM ${vmid}`,
    paths: ["info.state", "info.error", "info.result"],
  })
  if (status.text.includes("success")) {
    // Extract snapshot MOR from result
    return (/<val[^>]*type="VirtualMachineSnapshot"[^>]*>([^<]+)<\/val>/.exec(status.text))?.[1] || ""
  }
  const fault = /<localizedMessage>([^<]*)<\/localizedMessage>/.exec(status.text)?.[1] || "Unknown error"
  throw new Error(`Snapshot creation failed: ${fault}`)
}

/**
 * Remove all snapshots from a VM.
 *
 * Waits for the consolidation to actually finish (SNAPSHOT_REMOVE_TIMEOUT_MS by
 * default) and THROWS when the budget elapses. It used to fall out of a 120 s
 * loop and return as if the removal had succeeded — see the header comment on
 * waitForSoapTask for what that silence cost in the field.
 */
export async function soapRemoveAllSnapshots(session: SoapSession, vmid: string, opts: SoapTaskWaitOptions = {}): Promise<void> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RemoveAllSnapshots_Task>
      <urn:_this type="VirtualMachine">${vmid}</urn:_this>
      <urn:consolidate>true</urn:consolidate>
    </urn:RemoveAllSnapshots_Task>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || ""
    throw new Error(`Failed to remove snapshots: ${fault}`)
  }

  // Wait for task completion
  const taskMor = /<returnval type="Task">([^<]+)<\/returnval>/.exec(result.text)?.[1]
  if (!taskMor) return

  await waitForSoapTask(session, taskMor, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? SNAPSHOT_REMOVE_TIMEOUT_MS,
    label: `Removal of all snapshots on VM ${vmid}`,
  })
}

/**
 * Query whether a snapshot was actually quiesced (= VSS ran successfully in
 * the guest). When soapCreateSnapshot is called with quiesce=true, vCenter
 * silently falls back to a crash-consistent snapshot if VSS can't run (no
 * VMware Tools, broken VSS writers, etc.) and the call still succeeds. The
 * only way to know is to read the `quiesced` property on the resulting
 * snapshot MOR afterwards. Returns true if the snapshot is flagged quiesced,
 * false otherwise (including on query error — defensive).
 */
export async function soapGetSnapshotQuiesced(session: SoapSession, snapshotMor: string): Promise<boolean> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet><urn:type>VirtualMachineSnapshot</urn:type><urn:pathSet>config.quiesced</urn:pathSet></urn:propSet>
        <urn:objectSet><urn:obj type="VirtualMachineSnapshot">${snapshotMor}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`
  try {
    const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
    return /<val[^>]*>true<\/val>/i.test(result.text)
  } catch {
    return false
  }
}

/**
 * Remove a SPECIFIC snapshot by its MOR (not RemoveAllSnapshots). Used by the
 * live migration path so we don't destroy pre-existing snapshots the user had
 * on the source VM, only the one ProxCenter created for the NFC export.
 * removeChildren=true consolidates any child snapshots into the parent.
 *
 * Waits up to SNAPSHOT_REMOVE_TIMEOUT_MS (overridable) for the merge to finish
 * and THROWS when the budget elapses, instead of the old 120 s loop that
 * returned as if the snapshot were gone while vCenter was still consolidating.
 * Callers that treat a removal failure as non-fatal already wrap this in a
 * `.catch()`; they now get a warning line instead of silence.
 */
export async function soapRemoveSnapshot(session: SoapSession, snapshotMor: string, removeChildren = true, opts: SoapTaskWaitOptions = {}): Promise<void> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RemoveSnapshot_Task>
      <urn:_this type="VirtualMachineSnapshot">${snapshotMor}</urn:_this>
      <urn:removeChildren>${removeChildren}</urn:removeChildren>
      <urn:consolidate>true</urn:consolidate>
    </urn:RemoveSnapshot_Task>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || ""
    throw new Error(`Failed to remove snapshot ${snapshotMor}: ${fault}`)
  }

  // Wait for task completion: merging a multi-terabyte delta takes hours, not
  // the 2 min this used to allow before returning as if it had worked.
  const taskMor = /<returnval type="Task">([^<]+)<\/returnval>/.exec(result.text)?.[1]
  if (!taskMor) return

  await waitForSoapTask(session, taskMor, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? SNAPSHOT_REMOVE_TIMEOUT_MS,
    label: `Removal of snapshot ${snapshotMor}`,
  })
}

/**
 * Wait until the VM has no pending snapshot consolidation.
 *
 * RemoveSnapshot_Task reaching "success" does NOT mean the datastore is done:
 * vCenter can still be merging the delta, and it flags that on the VM as
 * runtime.consolidationNeeded. Asking for a new snapshot during that window
 * produces a CreateSnapshot task that never completes — the exact double stall
 * that killed a 3 TB warm migration in the field.
 *
 * FAIL-OPEN by contract: it never throws and never blocks forever. A VM whose
 * consolidation flag is set for an unrelated, pre-existing reason must stay
 * migratable, so the budget elapsing returns false and the caller is expected
 * to log a warning and carry on. A query error is also treated as "can't tell,
 * proceed" (returns true) rather than stalling the migration on a blip.
 *
 * `onWaitStart` fires once, the first time consolidation is observed pending,
 * so the caller can log BEFORE a potentially long wait rather than after it.
 */
export async function soapWaitForConsolidation(
  session: SoapSession,
  vmid: string,
  timeoutMs: number = CONSOLIDATION_TIMEOUT_MS,
  pollMs: number = CONSOLIDATION_POLL_MS,
  onWaitStart?: () => void,
): Promise<boolean> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet><urn:type>VirtualMachine</urn:type><urn:pathSet>runtime.consolidationNeeded</urn:pathSet></urn:propSet>
        <urn:objectSet><urn:obj type="VirtualMachine">${vmid}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

  const started = Date.now()
  let announced = false
  do {
    let pending: boolean
    try {
      const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
      // Absent property (older/ESXi hosts, VM without snapshots) reads as "".
      pending = extractProp(result.text, "runtime.consolidationNeeded").trim() === "true"
    } catch {
      // Can't tell — never turn a transient query failure into a stalled migration.
      return true
    }
    if (!pending) return true
    if (!announced) { announced = true; onWaitStart?.() }
    await new Promise(r => setTimeout(r, pollMs))
  } while (Date.now() - started < timeoutMs)
  return false
}

/**
 * Consolidate the disks of a VM whose runtime.consolidationNeeded is set
 * (ConsolidateVMDisks_Task). A snapshot removed while its disks were still
 * held open (a copy killed by a server restart) can leave the delta merge
 * pending: until it runs, the next warm run of the VM waits on it.
 */
export async function soapConsolidateVmDisks(session: SoapSession, vmid: string, opts: SoapTaskWaitOptions = {}): Promise<void> {
  const taskMor = await soapStartConsolidateVmDisks(session, vmid)
  if (!taskMor) return
  await waitForSoapTask(session, taskMor, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? SNAPSHOT_REMOVE_TIMEOUT_MS,
    label: `Disk consolidation of ${vmid}`,
  })
}

/**
 * Start ConsolidateVMDisks_Task and return its task MOR without waiting for it.
 * For a caller that already polls runtime.consolidationNeeded in short slices so
 * a cancel stays responsive: a multi-terabyte merge can take hours, and waiting
 * on the task would hold the job that long. Throws on a SOAP fault, which is
 * what vSphere answers when a merge is already running on the VM.
 */
export async function soapStartConsolidateVmDisks(session: SoapSession, vmid: string): Promise<string | undefined> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:ConsolidateVMDisks_Task>
      <urn:_this type="VirtualMachine">${vmid}</urn:_this>
    </urn:ConsolidateVMDisks_Task>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || ""
    throw new Error(`Failed to consolidate the disks of ${vmid}: ${fault}`)
  }
  return (/<returnval type="Task">([^<]+)<\/returnval>/.exec(result.text))?.[1]
}

/**
 * Flatten a VirtualMachine `snapshot` property payload into {name, mor} pairs.
 *
 * The payload nests VirtualMachineSnapshotTree entries: each carries its own
 * `<snapshot type="VirtualMachineSnapshot">snapshot-NNN</snapshot>` followed by
 * `<name>`, and children hang off `<childSnapshotList>` inside their parent. The
 * MOR always precedes the name within a node, so one linear scan that pairs each
 * snapshot reference with the next name walks the whole tree, depth included,
 * without parsing the nesting. `<currentSnapshot>` is a different element and is
 * intentionally not matched. Pure — unit-tested.
 */
export function parseSnapshotList(snapshotXml: string): Array<{ name: string; mor: string }> {
  const out: Array<{ name: string; mor: string }> = []
  if (!snapshotXml) return out
  // `<snapshot …>` only — `<currentSnapshot>` starts with a different tag name
  // and is skipped. Attributes are matched loosely so an extra xsi:type or a
  // different attribute order does not silently disable the orphan recovery.
  const tokenRe = /<snapshot\b[^>]*type="VirtualMachineSnapshot"[^>]*>([^<]*)<\/snapshot>|<name>([\s\S]*?)<\/name>/g
  let pendingMor: string | null = null
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(snapshotXml)) !== null) {
    if (m[1] !== undefined) {
      pendingMor = m[1].trim()
    } else if (pendingMor) {
      out.push({ name: m[2].trim(), mor: pendingMor })
      pendingMor = null
    }
  }
  return out
}

/**
 * List the VM's snapshots whose name starts with `prefix`.
 *
 * Used to recover from a CreateSnapshot that timed out: vCenter may still land
 * the snapshot after we gave up waiting, and without its MOR failure cleanup
 * cannot remove it (the customer is left with a growing orphan delta on a
 * production VM). Resolving by name is the only handle we have at that point.
 */
export async function soapFindSnapshotsByNamePrefix(
  session: SoapSession,
  vmid: string,
  prefix: string,
): Promise<Array<{ name: string; mor: string }>> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet><urn:type>VirtualMachine</urn:type><urn:pathSet>snapshot</urn:pathSet></urn:propSet>
        <urn:objectSet><urn:obj type="VirtualMachine">${vmid}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  return parseSnapshotList(extractProp(result.text, "snapshot")).filter(s => s.name.startsWith(prefix))
}

// ── HttpNfcLease (Export VM) — for downloading disks when snapshots are active ──

export interface NfcLeaseDeviceUrl {
  key: string
  url: string
  fileSize: number
  disk: boolean
  targetId: string
}

/** Initiate a VM export via HttpNfcLease — returns the lease MOR */
export async function soapExportVm(session: SoapSession, vmid: string): Promise<string> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:ExportVm>
      <urn:_this type="VirtualMachine">${vmid}</urn:_this>
    </urn:ExportVm>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || result.text.substring(0, 500)
    throw new Error(`ExportVm failed: ${fault}`)
  }
  const leaseMor = /<returnval type="HttpNfcLease">([^<]+)<\/returnval>/.exec(result.text)?.[1]
  if (!leaseMor) throw new Error("ExportVm did not return an NFC lease")
  return leaseMor
}

/**
 * Initiate a snapshot export via HttpNfcLease. VirtualMachine.ExportVm() only
 * works on powered-off VMs (InvalidPowerState on running VMs), so live
 * migration paths must target the snapshot directly. The snapshot's VMDKs are
 * immutable, so vCenter is fine serving them even while the parent VM writes
 * to its delta. Returns the lease MOR (same shape as soapExportVm).
 */
export async function soapExportSnapshot(session: SoapSession, snapshotMor: string): Promise<string> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:ExportSnapshot>
      <urn:_this type="VirtualMachineSnapshot">${snapshotMor}</urn:_this>
    </urn:ExportSnapshot>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
  if (result.text.includes("faultstring")) {
    const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(result.text)?.[1] || result.text.substring(0, 500)
    throw new Error(`ExportSnapshot failed: ${fault}`)
  }
  const leaseMor = /<returnval type="HttpNfcLease">([^<]+)<\/returnval>/.exec(result.text)?.[1]
  if (!leaseMor) throw new Error("ExportSnapshot did not return an NFC lease")
  return leaseMor
}

/** Wait for an NFC lease to become ready and return device download URLs */
export async function soapWaitForNfcLease(session: SoapSession, leaseMor: string): Promise<NfcLeaseDeviceUrl[]> {
  const host = session.baseUrl.replace(/^https?:\/\//, "").split("/")[0]

  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000))
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet>
          <urn:type>HttpNfcLease</urn:type>
          <urn:pathSet>state</urn:pathSet>
          <urn:pathSet>info</urn:pathSet>
          <urn:pathSet>error</urn:pathSet>
        </urn:propSet>
        <urn:objectSet>
          <urn:obj type="HttpNfcLease">${leaseMor}</urn:obj>
          <urn:skip>false</urn:skip>
        </urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

    const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)
    const stateMatch = /<name>state<\/name>\s*<val[^>]*>([^<]+)<\/val>/.exec(result.text)
    const state = stateMatch?.[1] || ""

    if (state === "error") {
      const errorMsg = /<localizedMessage>([^<]*)<\/localizedMessage>/.exec(result.text)?.[1] || "Unknown lease error"
      throw new Error(`NFC lease error: ${errorMsg}`)
    }

    if (state === "ready") {
      // Parse deviceUrl entries from info
      const devices: NfcLeaseDeviceUrl[] = []
      const infoXml = result.text
      const deviceRegex = /<deviceUrl>([\s\S]*?)<\/deviceUrl>/g
      let match
      while ((match = deviceRegex.exec(infoXml)) !== null) {
        const d = match[1]
        const url = d.match(/<url>([^<]*)<\/url>/)?.[1] || ""
        const key = d.match(/<key>([^<]*)<\/key>/)?.[1] || ""
        const fileSize = Number.parseInt(d.match(/<fileSize>([^<]*)<\/fileSize>/)?.[1] || "0", 10)
        const disk = d.includes("<disk>true</disk>")
        const targetId = d.match(/<targetId>([^<]*)<\/targetId>/)?.[1] || ""

        if (url) {
          // ESXi returns URLs with * as hostname — replace with actual host
          devices.push({
            key,
            url: url.replace(/https:\/\/\*\//, `https://${host}/`),
            fileSize,
            disk,
            targetId,
          })
        }
      }
      return devices
    }
    // state === "initializing" — keep polling
  }
  throw new Error("NFC lease did not become ready within 60s")
}

/** Send progress keepalive to prevent NFC lease timeout (default lease timeout is 5 min) */
export async function soapNfcLeaseProgress(session: SoapSession, leaseMor: string, percent: number): Promise<void> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:HttpNfcLeaseProgress>
      <urn:_this type="HttpNfcLease">${leaseMor}</urn:_this>
      <urn:percent>${Math.min(99, Math.max(0, Math.round(percent)))}</urn:percent>
    </urn:HttpNfcLeaseProgress>
  </soapenv:Body>
</soapenv:Envelope>`
  await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS).catch(() => {})
}

/** Complete an NFC lease (signals successful download) */
export async function soapNfcLeaseComplete(session: SoapSession, leaseMor: string): Promise<void> {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:HttpNfcLeaseComplete>
      <urn:_this type="HttpNfcLease">${leaseMor}</urn:_this>
    </urn:HttpNfcLeaseComplete>
  </soapenv:Body>
</soapenv:Envelope>`
  await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS).catch(() => {})
}

/**
 * Abort an NFC lease (on error, cancellation, or after a pre-flight test).
 * `fault` is a LocalizedMethodFault: a MethodFault (SystemError carries a
 * reason) plus the message vCenter shows on the export task. A bare
 * `<faultMessage>` there is not part of the schema: vCenter refused the whole
 * call (InvalidRequestFault) and every lease stayed open until it timed out.
 * Without a reason the lease is aborted with no fault ("canceled by a user").
 */
export async function soapNfcLeaseAbort(session: SoapSession, leaseMor: string, reason?: string): Promise<void> {
  const fault = reason
    ? `<urn:fault><urn:fault xsi:type="urn:SystemError" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><urn:reason>${xmlEscape(reason.slice(0, 500))}</urn:reason></urn:fault>` +
      `<urn:localizedMessage>${xmlEscape(reason.slice(0, 500))}</urn:localizedMessage></urn:fault>`
    : ""
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:HttpNfcLeaseAbort>
      <urn:_this type="HttpNfcLease">${xmlEscape(leaseMor)}</urn:_this>
      ${fault}
    </urn:HttpNfcLeaseAbort>
  </soapenv:Body>
</soapenv:Envelope>`
  await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS).catch(() => {})
}

export interface EsxiDiskInfo {
  label: string
  fileName: string // e.g. "[datastore1] vmname/vmname.vmdk"
  capacityBytes: number
  thinProvisioned: boolean
  datastoreName: string
  relativePath: string
  controllerType?: string // "scsi" | "sata" | "ide" — derived from controllerKey
  /** vSphere device key of the controller (IDE 200-201, SCSI 1000-1003, SATA 15000-15003); with unitNumber, the disk's exact bus position. */
  controllerKey?: number
  unitNumber?: number
  // CBT-relevant fields (warm migration), populated by parseVmConfig via parseDiskCbtFields.
  deviceKey?: number
  diskMode?: string
  sharing?: string
  changeId?: string
}

/** Extract CBT-relevant fields from one <VirtualDisk> block of config.hardware.device. */
export function parseDiskCbtFields(d: string): { deviceKey: number; diskMode: string; sharing: string; changeId: string } {
  return {
    deviceKey: Number.parseInt(/<key>(\d+)<\/key>/.exec(d)?.[1] || "0", 10),
    diskMode: /<diskMode>([^<]*)<\/diskMode>/.exec(d)?.[1] || "",
    sharing: /<sharing>([^<]*)<\/sharing>/.exec(d)?.[1] || "",
    changeId: /<changeId>([^<]*)<\/changeId>/.exec(d)?.[1] || "",
  }
}

export interface EsxiNicInfo {
  label: string
  type: string // Vmxnet3, E1000, etc.
  macAddress: string
  network: string
  /** `pciSlotNumber` of the adapter: a Linux guest names it `ens<slot>` (ens160, ens192, ...). */
  pciSlot?: number
  /**
   * Distributed port group of an adapter on a vSphere Distributed Switch: its
   * `summary` only names the switch, so `network` gets the port group's name
   * from soapNameDistributedNics (ui#1333).
   */
  portgroupKey?: string
}

export interface EsxiVmConfig {
  name: string
  guestOS: string
  guestId: string
  numCPU: number
  numCoresPerSocket: number
  sockets: number
  memoryMB: number
  firmware: string // "bios" | "efi"
  uuid: string
  vmxVersion: string
  /**
   * VMX file path as stored by vSphere. Format: "[Datastore] folder/VmName.vmx".
   * Used by the direct-ESXi virt-v2v pipeline (`-i vmx -it ssh`) to locate the
   * VM's metadata file on the source host without guessing the folder layout.
   */
  vmPathName: string
  powerState: string
  committed: number
  disks: EsxiDiskInfo[]
  nics: EsxiNicInfo[]
  snapshotCount: number
  /**
   * VMware Tools status as reported by vCenter. Used to preflight live
   * migrations of Windows guests: without running Tools, VSS can't quiesce
   * the snapshot and virt-v2v will fail on a dirty NTFS.
   * Possible values: "toolsOk", "toolsOld", "toolsNotRunning", "toolsNotInstalled".
   */
  toolsStatus?: string
  /** "guestToolsRunning" | "guestToolsNotRunning" | "guestToolsExecutingScripts". */
  toolsRunningStatus?: string
  /**
   * Changed Block Tracking state before we touch the VM. A warm migration only
   * switches CBT back off when it was the one turning it on: a backup product
   * (Veeam & co) relies on CBT the customer enabled.
   */
  changeTrackingEnabled?: boolean
  /**
   * The source carries a virtual TPM (a `VirtualTPM` device). Its state is
   * never copied; the pipelines warn and create an empty tpmstate0 (roadmap#1).
   */
  hasVtpm?: boolean
  /** Free space inside the guest, as VMware Tools last reported it; empty when they never did. */
  guestDisks?: GuestDiskUsage[]
}

/** A disk read from vSphere: parseVmConfig always fills its device key (0 when the block carries none). */
export interface ParsedEsxiDiskInfo extends EsxiDiskInfo {
  deviceKey: number
}

export interface ParsedEsxiVmConfig extends EsxiVmConfig {
  disks: ParsedEsxiDiskInfo[]
}

/** Is there a `VirtualTPM` device in a `config.hardware.device` property? */
export function hasVirtualTpm(devicesXml: string): boolean {
  return /xsi:type="VirtualTPM"/.test(devicesXml || "")
}

/**
 * VMware Tools state as the pipelines need it. "unknown" when vCenter reported
 * neither property (a property collector answer without the guest block), so a
 * caller never mistakes a missing answer for absent Tools.
 */
export function vmwareToolsState(c: Pick<EsxiVmConfig, "toolsStatus" | "toolsRunningStatus">): "running" | "not-running" | "not-installed" | "unknown" {
  if (c.toolsStatus === "toolsNotInstalled") return "not-installed"
  if (c.toolsRunningStatus === "guestToolsRunning" || c.toolsRunningStatus === "guestToolsExecutingScripts") return "running"
  if (c.toolsRunningStatus === "guestToolsNotRunning" || c.toolsStatus === "toolsNotRunning") return "not-running"
  if (c.toolsStatus === "toolsOk" || c.toolsStatus === "toolsOld") return "running"
  return "unknown"
}

/**
 * Every subtype of VirtualEthernetCard in the vSphere API, `PCNet32` being the
 * "Flexible" adapter. An adapter missing from this list is invisible to the
 * migration: its MAC is lost and the next adapters shift to a lower netN.
 */
export const VMWARE_NIC_TYPES = ["Vmxnet3Vrdma", "Vmxnet3", "Vmxnet2", "Vmxnet", "E1000e", "E1000", "PCNet32", "SriovEthernetCard"] as const

/**
 * One match per network adapter of a `config.hardware.device` property:
 * group 1 is the model (a VMWARE_NIC_TYPES entry), group 2 the device body.
 * The closing quote makes the model exact (VirtualVmxnet3 is not
 * VirtualVmxnet3Vrdma), and the element may carry more attributes than its type.
 */
export function nicDeviceRegex(): RegExp {
  return new RegExp(`xsi:type="Virtual(${VMWARE_NIC_TYPES.join("|")})"[^>]*>([\\s\\S]*?)(?=<VirtualDevice|$)`, "g")
}

/**
 * Network adapters of a `config.hardware.device` property, in device order.
 *
 * Device order is what vSphere shows as "Network adapter 1, 2, ...", and it is
 * the order the migration dialog and the mappers index NICs by (#317): the
 * review step's row N is the mapper's `netN`. The former per-type passes
 * (every Vmxnet3 first, then every E1000) reordered mixed-model guests.
 */
export function parseNicDevices(devicesXml: string): EsxiNicInfo[] {
  const nics: EsxiNicInfo[] = []
  const nicRegex = nicDeviceRegex()
  let nicMatch
  while ((nicMatch = nicRegex.exec(devicesXml)) !== null) {
    const n = nicMatch[2]
    const slot = Number(n.match(/<pciSlotNumber>(\d+)<\/pciSlotNumber>/)?.[1])
    const portgroupKey = n.match(/<portgroupKey>([^<]+)<\/portgroupKey>/)?.[1]
    nics.push({
      label: decodeXmlText(n.match(/<label>([^<]*)<\/label>/)?.[1] || ""),
      type: nicMatch[1],
      macAddress: n.match(/<macAddress>([^<]*)<\/macAddress>/)?.[1] || "",
      network: decodeXmlText(n.match(/<summary>([^<]*)<\/summary>/)?.[1] || ""),
      ...(Number.isInteger(slot) && slot > 0 && { pciSlot: slot }),
      ...(portgroupKey && { portgroupKey: decodeXmlText(portgroupKey) }),
    })
  }
  return nics
}

/** A managed object id as vSphere writes them (`dvportgroup-42`, `vm-1001`). */
const MOID_RE = /^[A-Za-z0-9_.:-]+$/

/** Names of distributed port groups by key (the key is the port group's object id). */
export async function soapResolvePortgroupNames(session: SoapSession, keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const ids = [...new Set(keys.filter(k => MOID_RE.test(k)))]
  if (ids.length === 0) return out
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet><urn:type>DistributedVirtualPortgroup</urn:type><urn:pathSet>name</urn:pathSet></urn:propSet>
${ids.map(id => `        <urn:objectSet><urn:obj type="DistributedVirtualPortgroup">${id}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>`).join("\n")}
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`
  const text = await retrieveAllPropertiesEx(b => soapRequest(session.baseUrl, b, session.cookie, session.insecureTLS), body, session.propertyCollector)
  for (const m of text.matchAll(/<objects>([\s\S]*?)<\/objects>/g)) {
    const key = /<obj type="DistributedVirtualPortgroup">([^<]+)<\/obj>/.exec(m[1])?.[1]
    const name = /<name>name<\/name>\s*<val[^>]*>([^<]*)<\/val>/.exec(m[1])?.[1]
    if (key && name) out.set(key, decodeXmlText(name))
  }
  return out
}

/**
 * Give each adapter on a distributed switch its port group name as `network`
 * (ui#1333), in place. Best effort: a lookup that fails leaves the vSphere
 * summary, so the NIC falls back to the default bridge.
 */
export async function soapNameDistributedNics(session: SoapSession, nics: EsxiNicInfo[]): Promise<void> {
  const keys = nics.flatMap(n => (n.portgroupKey ? [n.portgroupKey] : []))
  if (keys.length === 0) return
  const names = await soapResolvePortgroupNames(session, keys).catch(() => new Map<string, string>())
  for (const n of nics) {
    const name = n.portgroupKey ? names.get(n.portgroupKey) : undefined
    if (name) n.network = name
  }
}

/**
 * The network adapters of several VMs in one read (ui#1333, bulk dialog),
 * named as the pipelines name them: the port group of each adapter, distributed
 * ones included. VMs that do not answer are left out.
 */
export async function soapGetVmsNics(session: SoapSession, moIds: string[]): Promise<Map<string, EsxiNicInfo[]>> {
  const out = new Map<string, EsxiNicInfo[]>()
  const ids = [...new Set(moIds.filter(id => MOID_RE.test(id)))]
  if (ids.length === 0) return out
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet><urn:type>VirtualMachine</urn:type><urn:pathSet>config.hardware.device</urn:pathSet></urn:propSet>
${ids.map(id => `        <urn:objectSet><urn:obj type="VirtualMachine">${id}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>`).join("\n")}
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`
  const text = await retrieveAllPropertiesEx(b => soapRequest(session.baseUrl, b, session.cookie, session.insecureTLS), body, session.propertyCollector)
  const all: EsxiNicInfo[] = []
  for (const m of text.matchAll(/<objects>([\s\S]*?)<\/objects>/g)) {
    const moId = /<obj type="VirtualMachine">([^<]+)<\/obj>/.exec(m[1])?.[1]
    if (!moId) continue
    const nics = parseNicDevices(m[1])
    out.set(moId, nics)
    all.push(...nics)
  }
  await soapNameDistributedNics(session, all)
  return out
}

/** Parse full VM config from SOAP XML */
/** `guest.disk`: the free space of each filesystem VMware Tools reported, kept by vSphere once the VM is off. */
export function parseGuestDisks(xml: string): GuestDiskUsage[] {
  return [...extractProp(xml, "guest.disk").matchAll(/<GuestDiskInfo\b[^>]*>([\s\S]*?)<\/GuestDiskInfo>/g)].flatMap(([, d]) => {
    const path = /<diskPath>([^<]+)<\/diskPath>/.exec(d)?.[1]
    const free = /<freeSpace>(\d+)<\/freeSpace>/.exec(d)?.[1]
    return path && free ? [{ path: decodeXmlText(path), freeBytes: Number(free) }] : []
  })
}

export function parseVmConfig(xml: string): ParsedEsxiVmConfig {
  const name = extractTextProp(xml, "name")
  const guestOS = extractTextProp(xml, "config.guestFullName")
  const guestId = extractTextProp(xml, "config.guestId")
  const numCPU = Number.parseInt(extractProp(xml, "config.hardware.numCPU"), 10) || 1
  const numCoresPerSocket = Number.parseInt(extractProp(xml, "config.hardware.numCoresPerSocket"), 10) || 1
  const memoryMB = Number.parseInt(extractProp(xml, "config.hardware.memoryMB"), 10) || 512
  const firmware = extractProp(xml, "config.firmware") || "bios"
  const uuid = extractTextProp(xml, "config.uuid")
  const vmxVersion = extractProp(xml, "config.version")
  const vmPathName = extractTextProp(xml, "config.files.vmPathName")
  const powerState = extractProp(xml, "runtime.powerState")

  // Storage
  const storageXml = extractProp(xml, "storage.perDatastoreUsage")
  const committedMatch = /<committed>(\d+)<\/committed>/.exec(storageXml)
  const committed = committedMatch ? Number.parseInt(committedMatch[1], 10) : 0

  // Disks
  const devicesXml = extractProp(xml, "config.hardware.device")

  // Build controllerKey -> type map from controller devices in the XML
  // ESXi controller keys: 1000-1003 = SCSI, 15000-15003 = SATA, 200-201 = IDE
  const controllerKeyMap = new Map<number, string>()
  const scsiCtrlRegex = /xsi:type="Virtual(?:LSILogic|BusLogic|ParaVirtual|LSILogicSAS)(?:Controller)?">([\s\S]*?)(?=<VirtualDevice|$)/g
  let ctrlMatch
  while ((ctrlMatch = scsiCtrlRegex.exec(devicesXml)) !== null) {
    const key = Number.parseInt(ctrlMatch[1].match(/<key>(\d+)<\/key>/)?.[1] || "0", 10)
    if (key) controllerKeyMap.set(key, "scsi")
  }
  const sataCtrlRegex = /xsi:type="VirtualAHCIController">([\s\S]*?)(?=<VirtualDevice|$)/g
  while ((ctrlMatch = sataCtrlRegex.exec(devicesXml)) !== null) {
    const key = Number.parseInt(ctrlMatch[1].match(/<key>(\d+)<\/key>/)?.[1] || "0", 10)
    if (key) controllerKeyMap.set(key, "sata")
  }
  const ideCtrlRegex = /xsi:type="VirtualIDEController">([\s\S]*?)(?=<VirtualDevice|$)/g
  while ((ctrlMatch = ideCtrlRegex.exec(devicesXml)) !== null) {
    const key = Number.parseInt(ctrlMatch[1].match(/<key>(\d+)<\/key>/)?.[1] || "0", 10)
    if (key) controllerKeyMap.set(key, "ide")
  }

  const disks: ParsedEsxiDiskInfo[] = []
  const diskRegex = /xsi:type="VirtualDisk">([\s\S]*?)(?=<VirtualDevice|$)/g
  let diskMatch
  while ((diskMatch = diskRegex.exec(devicesXml)) !== null) {
    const d = diskMatch[1]
    const label = decodeXmlText(d.match(/<label>([^<]*)<\/label>/)?.[1] || "")
    const capacityBytes = Number.parseInt(d.match(/<capacityInBytes>(\d+)<\/capacityInBytes>/)?.[1] || "0", 10) ||
      (Number.parseInt(d.match(/<capacityInKB>(\d+)<\/capacityInKB>/)?.[1] || "0", 10) * 1024)
    const fileName = decodeXmlText(d.match(/<fileName>([^<]*)<\/fileName>/)?.[1] || "")
    const thinProvisioned = d.includes("<thinProvisioned>true</thinProvisioned>")

    // Parse "[datastoreName] relative/path.vmdk"
    const dsMatch = /^\[([^\]]+)\]\s+(\S.*)$/.exec(fileName)
    const datastoreName = dsMatch?.[1] || ""
    const relativePath = dsMatch?.[2] || ""

    // Resolve controller type from controllerKey
    const controllerKey = Number.parseInt(d.match(/<controllerKey>(\d+)<\/controllerKey>/)?.[1] || "0", 10)
    const controllerType = controllerKeyMap.get(controllerKey) || (controllerKey >= 1000 && controllerKey < 2000 ? "scsi" : controllerKey >= 15000 ? "sata" : controllerKey >= 200 && controllerKey < 300 ? "ide" : undefined)
    const unitMatch = d.match(/<unitNumber>(\d+)<\/unitNumber>/)
    const unitNumber = unitMatch ? Number.parseInt(unitMatch[1], 10) : undefined

    disks.push({ label, fileName, capacityBytes, thinProvisioned, datastoreName, relativePath, controllerType, controllerKey: controllerKey || undefined, unitNumber, ...parseDiskCbtFields(d) })
  }

  // NICs
  const nics = parseNicDevices(devicesXml)

  // Snapshots
  const snapshotXml = extractProp(xml, "snapshot")
  const snapshotCount = (snapshotXml.match(/<snapshot type="VirtualMachineSnapshot"/g) || []).length

  const sockets = numCPU > 0 && numCoresPerSocket > 0 ? Math.ceil(numCPU / numCoresPerSocket) : 1

  // VMware Tools status. Empty string when vCenter hasn't populated the
  // property (e.g. VM freshly created or tools never installed). Some vCenter
  // versions populate the shortcut summary.guest.* path instead of the
  // direct guest.* property, so fall back to the summary variant.
  const toolsStatus =
    extractProp(xml, "guest.toolsStatus") ||
    extractProp(xml, "summary.guest.toolsStatus") ||
    undefined
  const toolsRunningStatus =
    extractProp(xml, "guest.toolsRunningStatus") ||
    extractProp(xml, "summary.guest.toolsRunningStatus") ||
    undefined

  const cbt = extractProp(xml, "config.changeTrackingEnabled")

  return {
    name, guestOS, guestId, numCPU, numCoresPerSocket, sockets, memoryMB,
    firmware, uuid, vmxVersion, vmPathName, powerState, committed, disks, nics, snapshotCount,
    toolsStatus, toolsRunningStatus,
    changeTrackingEnabled: cbt === "true" ? true : cbt === "false" ? false : undefined,
    hasVtpm: hasVirtualTpm(devicesXml),
    guestDisks: parseGuestDisks(xml),
  }
}

/**
 * Build HTTPS URLs to download a VMDK from ESXi/vCenter datastore browser.
 * ESXi exposes files at: https://host/folder/<path>?dcPath=ha-datacenter&dsName=<datastore>
 * vCenter uses the actual datacenter name for dcPath.
 *
 * The dcPath parameter defaults to "ha-datacenter" (ESXi) but can be overridden
 * via session.datacenterPath for vCenter connections.
 *
 * Returns the -flat.vmdk URL (raw disk data, standard for split VMDK).
 */
export function buildVmdkDownloadUrl(esxiBaseUrl: string, disk: EsxiDiskInfo, dcPath = "ha-datacenter"): string {
  const host = esxiBaseUrl.replace(/^https?:\/\//, "").split("/")[0]
  const flatPath = disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
  return `https://${host}/folder/${encodeURIComponent(flatPath).replaceAll("%2F", "/")}?dcPath=${encodeURIComponent(dcPath)}&dsName=${encodeURIComponent(disk.datastoreName)}`
}

export function buildVmdkDescriptorUrl(esxiBaseUrl: string, disk: EsxiDiskInfo, dcPath = "ha-datacenter"): string {
  const host = esxiBaseUrl.replace(/^https?:\/\//, "").split("/")[0]
  return `https://${host}/folder/${encodeURIComponent(disk.relativePath).replaceAll("%2F", "/")}?dcPath=${encodeURIComponent(dcPath)}&dsName=${encodeURIComponent(disk.datastoreName)}`
}

// -- VM listing via SOAP (works on both ESXi and vCenter) --

export interface VmwareVmSummary {
  moId: string
  name: string
  powerState: string
  guestId: string
  guestOS: string
  cpu: number
  memoryMB: number
  committedStorage: number
  uncommittedStorage: number
  template: boolean
  /**
   * vCenter only: ManagedObjectReference of the HostSystem currently running this VM.
   * Empty string on standalone ESXi (no inventory hierarchy above the host).
   * Used by soapResolveHostInventoryPaths() to compute the libvirt vpx URI for virt-v2v.
   */
  hostMor: string
  /**
   * VMware Tools install + running state, when reported by vCenter.
   * Used by the migration modal to preflight Live migrations: VSS quiesce
   * (required for a clean NTFS capture on Windows live snapshots) only
   * works if Tools is installed AND running in the guest.
   */
  toolsStatus?: string
  toolsRunningStatus?: string
}

/**
 * Resolved inventory path for a single ESXi host inside a vCenter.
 * Used to build the libvirt vpx URI: vpx://USER@VCENTER/{datacenter}/host[/cluster]/{host}
 */
export interface VmwareHostInventoryPath {
  /** Datacenter name (vCenter inventory). */
  datacenter: string
  /** Cluster name when the host is part of a ClusterComputeResource; null for standalone hosts. */
  cluster: string | null
  /** ESX/ESXi hostname as registered in vCenter (typically the FQDN). */
  host: string
  /**
   * Runtime health aggregate for the host, derived from its connectionState
   * and powerState. Used by the UI to render a status pastille in the tree:
   *   - "ok":   connected + poweredOn (normal operating state)
   *   - "warn": notResponding, standby, or an unknown combination
   *   - "crit": disconnected or poweredOff (host unreachable/halted)
   * "unknown" is returned when vCenter didn't expose the fields.
   */
  status: "ok" | "warn" | "crit" | "unknown"
  /** Raw connectionState from vCenter (connected, notResponding, disconnected). */
  connectionState?: string
  /** Raw powerState from vCenter (poweredOn, poweredOff, standby). */
  powerState?: string
}

/**
 * What the guest itself told vSphere (#1000, EL10 detection), per VM: the
 * Tools-reported guest id and name, and the detailed data carrying the
 * distribution and its version ("distroName='AlmaLinux' distroVersion='10.1'").
 * The live `guest.guestDetailedData` is cleared when the guest shuts itself
 * down (seen on the lab), while ESXi keeps the same string in the VMX as
 * `guestInfo.detailed.data`, so `config.extraConfig` is read too and wins when
 * the live one is empty. `guest.guestDetailedData` only exists from vSphere
 * 8.0 U2: an older server refuses the whole request with InvalidProperty, so
 * the read is retried without it, and any failure returns what is known so
 * far. Never throws, it only refines a default.
 */
export async function soapGetGuestIdentities(
  session: SoapSession,
  moIds: string[],
): Promise<Map<string, { guestId: string; guestOS: string; detailedData: string }>> {
  const out = new Map<string, { guestId: string; guestOS: string; detailedData: string }>()
  const ids = [...new Set(moIds.filter(id => /^[A-Za-z0-9_-]+$/.test(id)))]
  if (ids.length === 0) return out
  const body = (paths: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet>
          <urn:type>VirtualMachine</urn:type>
${paths.map(p => `          <urn:pathSet>${p}</urn:pathSet>`).join("\n")}
        </urn:propSet>
${ids.map(id => `        <urn:objectSet><urn:obj type="VirtualMachine">${id}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>`).join("\n")}
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`
  const sendReq = (b: string) => soapRequest(session.baseUrl, b, session.cookie, session.insecureTLS)
  let text = ""
  for (const paths of [["guest.guestId", "guest.guestFullName", "config.extraConfig", "guest.guestDetailedData"], ["guest.guestId", "guest.guestFullName", "config.extraConfig"]]) {
    try {
      text = await retrieveAllPropertiesEx(sendReq, body(paths), session.propertyCollector)
      break
    } catch { /* InvalidProperty on vSphere < 8.0 U2: retry without the detailed data */ }
  }
  const unescape = (v: string) => v.replaceAll("&apos;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
  for (const m of text.matchAll(/<objects>([\s\S]*?)<\/objects>/g)) {
    const block = m[1]
    const moId = /<obj type="VirtualMachine">([^<]+)<\/obj>/.exec(block)?.[1]
    if (!moId) continue
    const prop = (name: string) => unescape(new RegExp(`<name>${name.replaceAll(".", "\\.")}</name>\\s*<val[^>]*>([\\s\\S]*?)</val>`).exec(block)?.[1] ?? "")
    const fromVmx = /<key>guestInfo\.detailed\.data<\/key>\s*<value[^>]*>([^<]*)<\/value>/.exec(block)?.[1] ?? ""
    out.set(moId, { guestId: prop("guest.guestId"), guestOS: prop("guest.guestFullName"), detailedData: prop("guest.guestDetailedData") || unescape(fromVmx) })
  }
  return out
}

/** The static IPv4 configuration a running guest reports for one NIC (VMware Tools). */
export interface GuestStaticIpv4 { mac: string; address: string; prefixLength: number; gateway?: string; dns: string[]; extraAddresses: number }

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const isIpv4 = (v: string) => IPV4_RE.test(v) && v.split(".").every(o => Number(o) <= 255)
const tagValues = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map(m => m[1])
/** Top-level `<tag>...</tag>` blocks of an array property, in order. */
const blocks = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map(m => m[1])

/**
 * The NICs a guest configured by hand, from `guest.net` and `guest.ipStack`:
 * DHCP off for IPv4 and a manual IPv4 address. The default gateway is the
 * 0.0.0.0/0 route whose `device` is the NIC's index in `guest.net`; DNS comes
 * from the NIC, else from the stack. A NIC on DHCP, without a MAC or without a
 * manual IPv4 is left out: there is nothing to restore for it.
 */
export function parseGuestStaticIpv4(xml: string): GuestStaticIpv4[] {
  const prop = (name: string) => new RegExp(`<name>${name.replaceAll(".", "\\.")}</name>\\s*<val[^>]*>([\\s\\S]*?)</val>`).exec(xml || "")?.[1] ?? ""
  const stacks = blocks(prop("guest.ipStack"), "GuestStackInfo")
  const routes = stacks.flatMap(st => blocks(st, "ipRoute"))
  const stackDns = stacks.flatMap(st => tagValues(blocks(st, "dnsConfig")[0] ?? "", "ipAddress")).filter(isIpv4)
  const out: GuestStaticIpv4[] = []
  for (const [index, nic] of blocks(prop("guest.net"), "GuestNicInfo").entries()) {
    const mac = tagValues(nic, "macAddress")[0]?.toLowerCase() ?? ""
    const ipConfig = blocks(nic, "ipConfig")[0] ?? ""
    const dhcp4 = /<ipv4>\s*<enable>([^<]*)<\/enable>/.exec(ipConfig)?.[1]
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || dhcp4 !== "false") continue
    // NetIpConfigInfoIpAddress nests a same-named <ipAddress> inside each <ipAddress>.
    const manual = [...ipConfig.matchAll(/<ipAddress>\s*<ipAddress>([^<]*)<\/ipAddress>\s*<prefixLength>(\d+)<\/prefixLength>\s*(?:<origin>([^<]*)<\/origin>)?/g)]
      .map(m => ({ address: m[1], prefixLength: Number(m[2]), origin: m[3] ?? "" }))
      .filter(a => isIpv4(a.address) && a.origin === "manual" && a.prefixLength > 0 && a.prefixLength <= 32)
    if (manual.length === 0) continue
    const gateway = routes
      .filter(r => tagValues(r, "network")[0] === "0.0.0.0" && tagValues(r, "prefixLength")[0] === "0" && tagValues(r, "device")[0] === String(index))
      .map(r => tagValues(r, "ipAddress")[0] ?? "").find(isIpv4)
    const nicDns = tagValues(blocks(nic, "dnsConfig")[0] ?? "", "ipAddress").filter(isIpv4)
    out.push({ mac, address: manual[0].address, prefixLength: manual[0].prefixLength, ...(gateway && { gateway }), dns: nicDns.length > 0 ? nicDns : stackDns, extraAddresses: manual.length - 1 })
  }
  return out
}

/**
 * The static IPv4 configuration of a running guest, read through VMware
 * Tools before the cutover shuts it down: a Windows guest loses it on
 * Proxmox, where it sees a new network adapter. Empty when Tools do not
 * report the network (not running, too old) or on any error.
 */
export async function soapGetGuestStaticIpv4(session: SoapSession, moId: string): Promise<GuestStaticIpv4[]> {
  if (!/^[A-Za-z0-9_-]+$/.test(moId)) return []
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet>
          <urn:type>VirtualMachine</urn:type>
          <urn:pathSet>guest.net</urn:pathSet>
          <urn:pathSet>guest.ipStack</urn:pathSet>
        </urn:propSet>
        <urn:objectSet><urn:obj type="VirtualMachine">${moId}</urn:obj><urn:skip>false</urn:skip></urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`
  try {
    const text = await retrieveAllPropertiesEx(b => soapRequest(session.baseUrl, b, session.cookie, session.insecureTLS), body, session.propertyCollector)
    return parseGuestStaticIpv4(text)
  } catch {
    return []
  }
}

/**
 * List all VMs using CreateContainerView + RetrievePropertiesEx.
 * Works on both ESXi (rootFolder = ha-folder-root) and vCenter (rootFolder = group-d1).
 * Optionally accepts a rootFolder override for datacenter-specific queries on vCenter.
 */
export async function soapListVMs(
  session: SoapSession,
  rootFolder?: string
): Promise<VmwareVmSummary[]> {
  const folder = rootFolder || session.rootFolder

  // Step 1: CreateContainerView for all VirtualMachine objects
  const createViewBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:CreateContainerView>
      <urn:_this type="ViewManager">ViewManager</urn:_this>
      <urn:container type="Folder">${folder}</urn:container>
      <urn:type>VirtualMachine</urn:type>
      <urn:recursive>true</urn:recursive>
    </urn:CreateContainerView>
  </soapenv:Body>
</soapenv:Envelope>`

  const viewResult = await soapRequest(session.baseUrl, createViewBody, session.cookie, session.insecureTLS)
  const viewRef = /<returnval type="ContainerView">([^<]+)<\/returnval>/.exec(viewResult.text)?.[1]
  if (!viewRef) return []

  // Step 2: RetrievePropertiesEx with TraversalSpec through the ContainerView
  const retrieveBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet>
          <urn:type>VirtualMachine</urn:type>
          <urn:pathSet>name</urn:pathSet>
          <urn:pathSet>runtime.powerState</urn:pathSet>
          <urn:pathSet>config.guestId</urn:pathSet>
          <urn:pathSet>config.guestFullName</urn:pathSet>
          <urn:pathSet>config.hardware.numCPU</urn:pathSet>
          <urn:pathSet>config.hardware.memoryMB</urn:pathSet>
          <urn:pathSet>config.template</urn:pathSet>
          <urn:pathSet>storage.perDatastoreUsage</urn:pathSet>
          <urn:pathSet>runtime.host</urn:pathSet>
          <urn:pathSet>guest.toolsStatus</urn:pathSet>
          <urn:pathSet>guest.toolsRunningStatus</urn:pathSet>
          <urn:pathSet>summary.guest.toolsStatus</urn:pathSet>
          <urn:pathSet>summary.guest.toolsRunningStatus</urn:pathSet>
        </urn:propSet>
        <urn:objectSet>
          <urn:obj type="ContainerView">${viewRef}</urn:obj>
          <urn:skip>true</urn:skip>
          <urn:selectSet xsi:type="urn:TraversalSpec" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
            <urn:name>traverseEntities</urn:name>
            <urn:type>ContainerView</urn:type>
            <urn:path>view</urn:path>
            <urn:skip>false</urn:skip>
          </urn:selectSet>
        </urn:objectSet>
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

  const sendReq = (body: string) =>
    soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)

  const responseText = await retrieveAllPropertiesEx(
    sendReq,
    retrieveBody,
    session.propertyCollector,
  )

  const propsResult = { text: responseText }

  // Destroy the ContainerView (fire and forget)
  const destroyBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:DestroyView>
      <urn:_this type="ContainerView">${viewRef}</urn:_this>
    </urn:DestroyView>
  </soapenv:Body>
</soapenv:Envelope>`
  soapRequest(session.baseUrl, destroyBody, session.cookie, session.insecureTLS).catch(() => {})

  // Step 3: Parse the response into VM summaries
  const vms: VmwareVmSummary[] = []
  const objRegex = /<objects>([\s\S]*?)<\/objects>/g
  let match: RegExpExecArray | null

  while ((match = objRegex.exec(propsResult.text)) !== null) {
    const block = match[1]
    const moId = /<obj type="VirtualMachine">([^<]+)<\/obj>/.exec(block)?.[1] || ""
    if (!moId) continue

    let name = ""
    let powerState = ""
    let guestId = ""
    let guestOS = ""
    let cpu = 0
    let memoryMB = 0
    let template = false
    let committedStorage = 0
    let uncommittedStorage = 0
    let hostMor = ""
    let toolsStatus = ""
    let toolsRunningStatus = ""

    const propRegex = /<propSet>\s*<name>([^<]+)<\/name>\s*<val[^>]*>([\s\S]*?)<\/val>\s*<\/propSet>/g
    let propMatch: RegExpExecArray | null

    while ((propMatch = propRegex.exec(block)) !== null) {
      const propName = propMatch[1]
      const propVal = propMatch[2]

      switch (propName) {
        case "name": name = decodeXmlText(propVal); break
        case "runtime.powerState": powerState = propVal; break
        case "config.guestId": guestId = decodeXmlText(propVal); break
        case "config.guestFullName": guestOS = decodeXmlText(propVal); break
        case "config.hardware.numCPU": cpu = Number.parseInt(propVal, 10) || 0; break
        case "config.hardware.memoryMB": memoryMB = Number.parseInt(propVal, 10) || 0; break
        case "config.template": template = propVal === "true"; break
        case "storage.perDatastoreUsage": {
          const c = /<committed>(\d+)<\/committed>/.exec(propVal)
          const u = /<uncommitted>(\d+)<\/uncommitted>/.exec(propVal)
          if (c) committedStorage += Number.parseInt(c[1], 10) || 0
          if (u) uncommittedStorage += Number.parseInt(u[1], 10) || 0
          break
        }
        case "runtime.host": {
          // <val type="HostSystem">host-22</val>; the inner text IS the MOR id.
          // Standalone ESXi sessions return an empty/"ha-host" value which we ignore later.
          hostMor = propVal.trim()
          break
        }
        case "guest.toolsStatus":
        case "summary.guest.toolsStatus":
          if (!toolsStatus) toolsStatus = propVal
          break
        case "guest.toolsRunningStatus":
        case "summary.guest.toolsRunningStatus":
          if (!toolsRunningStatus) toolsRunningStatus = propVal
          break
      }
    }

    vms.push({
      moId,
      name: name || moId,
      powerState,
      guestId,
      guestOS,
      cpu,
      memoryMB,
      committedStorage,
      uncommittedStorage,
      template,
      hostMor,
      toolsStatus: toolsStatus || undefined,
      toolsRunningStatus: toolsRunningStatus || undefined,
    })
  }

  return vms
}

// -- vCenter inventory path resolution (HostSystem MOR -> {datacenter, cluster?, host}) --
// Used to build virt-v2v's libvirt vpx URI: vpx://USER@VCENTER/{datacenter}/host[/cluster]/{host}

/** XML-escape a value safely embedded in a SOAP body. */
function xmlEscape(s: string): string {
  return s.replaceAll(/[<>&"']/g, c => (
    c === "<" ? "&lt;" :
    c === ">" ? "&gt;" :
    c === "&" ? "&amp;" :
    c === '"' ? "&quot;" :
    "&apos;"
  ))
}

interface PropValue {
  /** Inner text of <val>...</val>, trimmed. */
  value: string
  /** The xsi:type-style attribute on the val element (present for ManagedObjectReference values). */
  refType?: string
}

/**
 * Bulk-fetch a fixed set of property paths for a list of MORs of the same base type.
 *
 * Uses PropertyCollector.RetrievePropertiesEx with one PropertyFilterSpec containing
 * one propSet (the requested paths) and one objectSet per MOR. The base type drives
 * which propSet applies; subtypes are honored automatically (e.g. requesting type
 * "ComputeResource" returns ClusterComputeResource objects with the cluster name too).
 */
async function soapBatchProps(
  session: SoapSession,
  baseType: string,
  mors: string[],
  paths: string[],
): Promise<Map<string, Record<string, PropValue>>> {
  const out = new Map<string, Record<string, PropValue>>()
  if (mors.length === 0) return out

  const objSpecs = mors
    .map(mor => `<urn:objectSet><urn:obj type="${xmlEscape(baseType)}">${xmlEscape(mor)}</urn:obj></urn:objectSet>`)
    .join("")
  const pathTags = paths.map(p => `<urn:pathSet>${xmlEscape(p)}</urn:pathSet>`).join("")

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25">
  <soapenv:Body>
    <urn:RetrievePropertiesEx>
      <urn:_this type="PropertyCollector">${session.propertyCollector}</urn:_this>
      <urn:specSet>
        <urn:propSet>
          <urn:type>${xmlEscape(baseType)}</urn:type>
          ${pathTags}
        </urn:propSet>
        ${objSpecs}
      </urn:specSet>
      <urn:options/>
    </urn:RetrievePropertiesEx>
  </soapenv:Body>
</soapenv:Envelope>`

  const result = await soapRequest(session.baseUrl, body, session.cookie, session.insecureTLS)

  // Parse <objects> blocks. We accept any actual subtype on the <obj> tag, since
  // RetrievePropertiesEx returns objects with their concrete type even when the
  // request specifies a base type (this is how we detect ClusterComputeResource).
  for (const objBlock of result.text.matchAll(/<objects>([\s\S]*?)<\/objects>/g)) {
    const block = objBlock[1]
    const morMatch = /<obj\b[^>]*>([^<]+)<\/obj>/.exec(block)
    if (!morMatch) continue
    const mor = morMatch[1].trim()

    const props: Record<string, PropValue> = {}
    for (const pm of block.matchAll(/<propSet>\s*<name>([^<]+)<\/name>\s*<val\b([^>]*)>([\s\S]*?)<\/val>\s*<\/propSet>/g)) {
      const name = pm[1]
      const attrs = pm[2] || ""
      const value = pm[3].trim()
      // ManagedObjectReference vals carry BOTH xsi:type="ManagedObjectReference"
      // (the schema type) and type="HostSystem" (the MOR target type). We want the
      // latter, so the lookbehind skips colon-prefixed attribute names like xsi:type.
      const typeAttr = /(?<![\w:])type=(?:"([^"]*)"|'([^']*)')/.exec(attrs)
      props[name] = { value, refType: typeAttr ? (typeAttr[1] || typeAttr[2]) : undefined }
    }
    out.set(mor, props)
  }
  return out
}

/**
 * Resolve a list of HostSystem MORs (from VirtualMachine.runtime.host) to their
 * vCenter inventory path: datacenter name, cluster name (if any), host name.
 *
 * Returns an empty map for non-vCenter sessions or when the input list is empty.
 * Hosts that cannot be fully resolved (orphaned, partial inventory, etc.) are
 * silently omitted from the result; callers should treat a missing entry as
 * "unknown, surface a manual-entry fallback to the user".
 *
 * Walks the inventory hierarchy in 4 batched calls (regardless of how many VMs
 * share a given host), so cost is O(unique hosts), not O(VMs).
 */
export async function soapResolveHostInventoryPaths(
  session: SoapSession,
  hostMors: string[],
): Promise<Map<string, VmwareHostInventoryPath>> {
  const out = new Map<string, VmwareHostInventoryPath>()
  if (!session.isVcenter) return out

  const uniqueHosts = [...new Set(hostMors.filter(m => m && m !== "ha-host"))]
  if (uniqueHosts.length === 0) return out

  // Step 1: HostSystem -> { name, parent (CR or CCR), connectionState, powerState }.
  // We also fetch the runtime state here so the UI can render a health pastille
  // on each host row in the inventory tree without an additional SOAP round-trip.
  const hostProps = await soapBatchProps(session, "HostSystem", uniqueHosts, [
    "name",
    "parent",
    "runtime.connectionState",
    "runtime.powerState",
  ])
  console.log(`[soapResolveHostInventoryPaths] step1 HostSystem (${uniqueHosts.length} unique hosts requested):`,
    JSON.stringify([...hostProps.entries()].map(([k, v]) => [k, { name: v.name?.value, parent: v.parent }])))

  // Step 2: deduplicate parent MORs and resolve their { name, parent (HostFolder) }.
  // ClusterComputeResource extends ComputeResource, so a single query against the
  // base type returns both kinds; the actual subtype lives on the <obj> element and
  // is preserved in the parent PropValue.refType from step 1.
  const parentByHost = new Map<string, { mor: string; type: string }>()
  for (const [hostMor, props] of hostProps) {
    const p = props["parent"]
    if (p?.value && p.refType) parentByHost.set(hostMor, { mor: p.value, type: p.refType })
  }
  const uniqueParents = [...new Set([...parentByHost.values()].map(p => p.mor))]
  const parentProps = await soapBatchProps(session, "ComputeResource", uniqueParents, ["name", "parent"])
  console.log(`[soapResolveHostInventoryPaths] step2 ComputeResource (${uniqueParents.length} unique parents):`,
    JSON.stringify([...parentProps.entries()].map(([k, v]) => [k, { name: v.name?.value, parent: v.parent }])))

  // Step 3: deduplicate host-folder MORs and resolve their parent (Datacenter).
  // We assume the folder's parent IS the datacenter; nested host folders are uncommon
  // in practice. If we hit one we'll return a partial path and skip the host.
  const folderByParent = new Map<string, string>()
  for (const [parentMor, props] of parentProps) {
    const p = props["parent"]
    if (p?.value) folderByParent.set(parentMor, p.value)
  }
  const uniqueFolders = [...new Set(folderByParent.values())]
  const folderProps = await soapBatchProps(session, "Folder", uniqueFolders, ["parent"])
  console.log(`[soapResolveHostInventoryPaths] step3 Folder (${uniqueFolders.length} unique folders):`,
    JSON.stringify([...folderProps.entries()].map(([k, v]) => [k, { parent: v.parent }])))

  const dcByFolder = new Map<string, string>()
  for (const [folderMor, props] of folderProps) {
    const p = props["parent"]
    if (p?.value && p.refType === "Datacenter") dcByFolder.set(folderMor, p.value)
  }

  // Step 4: resolve datacenter names.
  const uniqueDcs = [...new Set(dcByFolder.values())]
  const dcProps = await soapBatchProps(session, "Datacenter", uniqueDcs, ["name"])
  console.log(`[soapResolveHostInventoryPaths] step4 Datacenter (${uniqueDcs.length} unique DCs):`,
    JSON.stringify([...dcProps.entries()].map(([k, v]) => [k, { name: v.name?.value }])))

  // Step 5: assemble the path for each requested host.
  for (const hostMor of uniqueHosts) {
    const hp = hostProps.get(hostMor)
    const hostName = hp?.["name"]?.value
    if (!hostName) continue

    const parentInfo = parentByHost.get(hostMor)
    if (!parentInfo) continue
    const pp = parentProps.get(parentInfo.mor)
    if (!pp) continue
    const isCluster = parentInfo.type === "ClusterComputeResource"
    const clusterName = pp["name"]?.value || null

    const folderMor = folderByParent.get(parentInfo.mor)
    if (!folderMor) continue
    const dcMor = dcByFolder.get(folderMor)
    if (!dcMor) continue
    const dcName = dcProps.get(dcMor)?.["name"]?.value
    if (!dcName) continue

    // Derive an aggregate health status from vCenter's connection + power state.
    // Both properties return simple enum strings on HostSystem.runtime; the
    // values are documented in vSphere's vim API reference.
    const connectionState = hp?.["runtime.connectionState"]?.value
    const powerState = hp?.["runtime.powerState"]?.value
    let status: "ok" | "warn" | "crit" | "unknown"
    if (!connectionState && !powerState) {
      status = "unknown"
    } else if (connectionState === "disconnected" || powerState === "poweredOff") {
      status = "crit"
    } else if (connectionState === "connected" && powerState === "poweredOn") {
      status = "ok"
    } else {
      // notResponding, standby, or any state mid-transition.
      status = "warn"
    }

    out.set(hostMor, {
      datacenter: dcName,
      cluster: isCluster ? clusterName : null,
      host: hostName,
      status,
      connectionState,
      powerState,
    })
  }

  return out
}
