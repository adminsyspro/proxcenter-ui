/**
 * What a Proxmox node downloads from the Internet while ProxCenter prepares it
 * for migrations (ui#1486), and the two ways a node without direct Internet
 * access still gets it:
 *
 *  - the HTTP proxy declared in Proxmox (Datacenter > Options > HTTP proxy,
 *    `http_proxy` of datacenter.cfg). Proxmox already sends its own apt
 *    traffic through it; ProxCenter hands it to the preparation scripts only,
 *    as environment variables of that one script, so nothing is written on the
 *    node and the rest of root's traffic is left alone;
 *  - a copy of the file dropped in /root/ (or /var/tmp/) beforehand, checked
 *    against the SHA-256 pinned here before it is used.
 *
 * Pure leaf module (no import), so the script builders can use it; the list
 * the migration dialog shows lives in node-download-catalog.ts.
 */

/** The proxy a preparation script goes through. */
export interface NodeDownloadProxy {
  /** http://[user:password@]host[:port], credentials percent-encoded: shell-safe, never log it. */
  url: string
  /** http://host[:port], safe to show and to log. */
  display: string
}

/** Characters left as they are in a user name or password; the rest is percent-encoded. */
const USERINFO_SAFE = /[A-Za-z0-9._~-]/

function encodeUserinfo(raw: string): string {
  let out = ""
  for (const ch of raw) {
    if (USERINFO_SAFE.test(ch)) {
      out += ch
      continue
    }
    for (const byte of new TextEncoder().encode(ch)) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }
  return out
}

/**
 * The shape the orchestrator accepts in front of a relayed script: no quote,
 * space, `;`, `$` or anything else the shell reads, so the URL goes into the
 * command unquoted.
 */
export const NODE_DOWNLOAD_PROXY_URL_RE = /^http:\/\/[A-Za-z0-9._~%:@[\]-]+$/

const HOST_RE = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])$/

/**
 * The `http_proxy` value of a cluster's datacenter.cfg, as a proxy the scripts
 * can use, or null when none is set or it cannot be used safely. Proxmox only
 * accepts an http:// URL there; credentials are re-encoded and any path is
 * dropped; the port is always written out, 80 when Proxmox has none.
 */
export function normalizeNodeDownloadProxy(raw: unknown): NodeDownloadProxy | null {
  if (typeof raw !== "string" || !raw.trim()) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== "http:" || !u.hostname || !HOST_RE.test(u.hostname)) return null

  // Always name the port. URL drops an explicit :80, and a proxy URL without
  // a port means 80 to Proxmox and apt but 1080 to curl.
  const hostPort = `${u.hostname}:${u.port || "80"}`
  let userinfo = ""
  if (u.username || u.password) {
    try {
      userinfo = encodeUserinfo(decodeURIComponent(u.username))
      if (u.password) userinfo += `:${encodeUserinfo(decodeURIComponent(u.password))}`
    } catch {
      return null
    }
    userinfo += "@"
  }
  const url = `http://${userinfo}${hostPort}`
  if (!NODE_DOWNLOAD_PROXY_URL_RE.test(url)) return null
  return { url, display: `http://${hostPort}` }
}

/**
 * Prefix of a preparation script that sends its downloads (curl, wget, apt)
 * through the proxy, or "" without one. Lower-case names only: curl ignores
 * an upper-case HTTP_PROXY, and wget and apt read the lower-case ones.
 */
export function downloadProxyPrefix(proxy: NodeDownloadProxy | null | undefined): string {
  if (!proxy || !NODE_DOWNLOAD_PROXY_URL_RE.test(proxy.url)) return ""
  return `export http_proxy=${proxy.url} https_proxy=${proxy.url}; `
}

/** Where the Proxmox setting lives, for messages. */
export const PROXMOX_PROXY_SETTING = "Datacenter > Options > HTTP proxy"

/** Directories a preparation script looks in for a copy before downloading. */
export const NODE_LOCAL_COPY_DIRS = ["/root", "/var/tmp"] as const

/** A file a preparation downloads, and how an operator supplies it by hand. */
export interface NodeDownload {
  /** File name to copy onto the node. */
  file: string
  url: string
  /** Pinned SHA-256, checked on a local copy; absent when upstream does not pin it. */
  sha256?: string
  /** Where to copy it on the node: one of NODE_LOCAL_COPY_DIRS, or the final path. */
  dest: string
}

// rhsrvany.exe used to ship in guestfs-tools but was dropped from Debian's
// package. virt-v2v still requires it for Windows firstboot scripts, so it
// comes from the Fedora mingw-srvany noarch RPM (official Koji, immutable).
export const MINGW_SRVANY_RPM: NodeDownload = {
  file: "mingw32-srvany-1.1-4.fc38.noarch.rpm",
  url: "https://kojipkgs.fedoraproject.org/packages/mingw-srvany/1.1/4.fc38/noarch/mingw32-srvany-1.1-4.fc38.noarch.rpm",
  sha256: "7f2367d1348648175b7fd3db1c2ed6b9289ade3e4b467bf777b220beb82ec2fd",
  dest: "/root/",
}

export const VIRTIO_WIN_PATH = "/usr/share/virtio-win/virtio-win.iso"

/** The stable virtio-win ISO; not pinned, the preflight only checks it is there. */
export const VIRTIO_WIN_ISO: NodeDownload = {
  file: "virtio-win.iso",
  url: "https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso",
  dest: VIRTIO_WIN_PATH,
}

/**
 * Subshell that puts `d` at `out` (a shell word, quoted by the caller when it
 * holds a variable): from a copy in NODE_LOCAL_COPY_DIRS when there is one,
 * else downloaded. A copy is checked against the pinned SHA-256 once it sits
 * at `out`, so a file swapped in /var/tmp after the check is never the one
 * used. It fails, with a `proxcenter:` reason on stderr, when neither works,
 * so a caller under `set -e` stops there and one in an `if` condition takes
 * its else branch.
 */
export function fetchNodeDownloadCommand(d: NodeDownload, out: string): string {
  const candidates = NODE_LOCAL_COPY_DIRS.map(dir => `${dir}/${d.file}`).join(" ")
  const verify = d.sha256
    ? `echo "${d.sha256}  "${out} | sha256sum -c --quiet - >/dev/null 2>&1 || { rm -f ${out}; echo "proxcenter: $S does not match the SHA-256 ProxCenter pins for ${d.file} (${d.sha256})." >&2; exit 1; }; `
    : ""
  return "( S=\"\"; "
    + `for f in ${candidates}; do if [ -f "$f" ]; then S="$f"; break; fi; done; `
    + `if [ -n "$S" ]; then cp "$S" ${out}; ${verify}`
    + `else curl -fsSL --retry 3 -o ${out} ${d.url} || { echo "proxcenter: Could not download ${d.file} from ${d.url}. On a node without direct Internet access, declare its proxy in ${PROXMOX_PROXY_SETTING}, or copy ${d.file} to /root/ on the node, then try again." >&2; exit 1; }; fi )`
}

/**
 * The reasons a preparation script gave on its `proxcenter:` lines, in order
 * and once each, so a dialog can show them above the apt output they would
 * otherwise sit at the bottom of.
 */
export function scriptReasons(output: string): string[] {
  const reasons = output.split("\n").map(l => /^proxcenter: (.+)$/.exec(l.trim())?.[1]).filter((r): r is string => !!r)
  return [...new Set(reasons)]
}
