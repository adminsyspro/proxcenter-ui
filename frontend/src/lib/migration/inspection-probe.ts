import { shellEscape } from "@/lib/ssh/exec"
import { diskFormatOf } from "./disk-format"

/**
 * Why virt-v2v found no operating system (#1602).
 *
 * "No root device found in this operating system image" comes out of
 * libguestfs's inspection without a word on the cause, and the inspection only
 * gives up silently in a few places (libguestfs 1.54, daemon/inspect_fs.ml and
 * inspect_fs_windows.ml):
 * - the filesystem does not mount;
 * - it is taken for a piece of Linux before Windows is even looked for: the
 *   Linux layouts are tested first, so a C: drive with `etc`, `bin` and `share`
 *   at its root is a "Linux /usr/local" (lab 19/12), one with `log`, `run` and
 *   `spool` a "Linux /var", one with `grub/grub.conf` a "/boot";
 * - `Windows`, `System32` or `System32/config` is not a directory, or
 *   `System32/cmd.exe` not a regular file, as ntfs-3g shows them (a reparse
 *   point is a link to it), or one of those folders cannot be listed: the
 *   case-insensitive lookup swallows the error.
 *
 * The probe looks at exactly those, read-only, on the disks virt-v2v was given,
 * and the job log says which one it is. It only runs once the inspection has
 * failed: one libguestfs appliance, a few seconds on the node, no Proxmox API
 * call.
 */

/** virt-v2v's own words when the inspection found no operating system. */
export const INSPECTION_FAILURE_PATTERN = "No root device found in this operating system image|inspection could not detect the source guest"

export function isInspectionFailure(log: string): boolean {
  return new RegExp(INSPECTION_FAILURE_PATTERN, "i").test(log)
}

/** Top-level folders and files libguestfs tests for Linux layouts before Windows. */
const SIGNATURE_DIRS = ["etc", "bin", "share", "local", "src", "log", "run", "spool"]
const SIGNATURE_FILES = ["etc/fstab", "etc/hosts", "grub/menu.lst", "grub/grub.conf", "grub2/grub.cfg"]
/** What makes a filesystem a Windows system root for libguestfs, in the order it checks. */
const WINDOWS_PATHS = ["/windows", "/windows/system32", "/windows/system32/config", "/windows/system32/cmd.exe"]

/** Seconds any one guestfish call may take before the probe moves on. */
const CALL_TIMEOUT_SEC = 60

/**
 * Bash lines that print the probe's report on stdout, one fact per line:
 * `fs <dev>`, `mount <dev> failed <message>`, `root <dev> <names, /-separated>`,
 * `dir <dev> /<name>`, `file <dev> /<path>`, and
 * `path <dev> <asked> <found> <dir|file|missing|link <target>|other>` or
 * `path <dev> <asked> error <message>`, then `end`. `error <message>` when
 * the appliance does not start. The disks are only ever opened read-only, in
 * `format`, or without it in the format their name gives (diskFormatOf).
 */
export function inspectionProbeScript(disks: string[], format?: "qcow2"): string {
  const q = shellEscape
  // --format holds for the -a options after it: one for all, or each disk its own.
  const adds = disks.map(d => (format ? "" : `--format=${diskFormatOf(d)} `) + `-a ${q(d)}`).join(" ")
  const fmt = format ? ` --format=${format}` : ""
  return [
    "(",
    "export LIBGUESTFS_BACKEND=direct",
    `g() { timeout ${CALL_TIMEOUT_SEC} guestfish --remote -- "$@" 2>&1; }`,
    "one() { tr '\\n' ' ' | cut -c1-300; }",
    `if ! eval "$(timeout ${CALL_TIMEOUT_SEC} guestfish --listen --ro${fmt} ${adds} 2>/dev/null)" || [ -z "$GUESTFISH_PID" ]; then echo "error the libguestfs appliance could not be opened"; exit 0; fi`,
    'if ! out=$(g run); then echo "error $(echo "$out" | one)"; g exit >/dev/null; exit 0; fi',
    `fses=$(g list-filesystems | awk -F': ' '$2=="ntfs"{print $1}')`,
    "for dev in $fses; do",
    '  echo "fs $dev"',
    '  if ! out=$(g mount-ro "$dev" /); then echo "mount $dev failed $(echo "$out" | one)"; continue; fi',
    `  echo "root $dev $(g ls / | head -n 80 | tr '\\n' '/')"`,
    `  for n in ${SIGNATURE_DIRS.join(" ")}; do [ "$(g is-dir "/$n")" = true ] && echo "dir $dev /$n"; done`,
    `  for f in ${SIGNATURE_FILES.join(" ")}; do [ "$(g is-file "/$f")" = true ] && echo "file $dev /$f"; done`,
    `  for p in ${WINDOWS_PATHS.join(" ")}; do`,
    '    if ! r=$(g case-sensitive-path "$p"); then echo "path $dev $p error $(echo "$r" | one)"; continue; fi',
    '    if [ "$(g is-dir "$r")" = true ]; then t=dir',
    '    elif [ "$(g is-file "$r")" = true ]; then t=file',
    '    elif [ "$(g is-symlink "$r")" = true ]; then t="link $(g readlink "$r" | one)"',
    '    elif [ "$(g exists "$r")" = true ]; then t=other',
    "    else t=missing; fi",
    '    echo "path $dev $p $r $t"',
    "  done",
    "  g umount-all >/dev/null",
    "done",
    "echo end",
    "g exit >/dev/null",
    ")",
  ].join("\n")
}

interface PathFact { found?: string; kind?: string; error?: string }

interface FsReport {
  dev: string
  mountError?: string
  root: string[]
  dirs: Set<string>
  files: Set<string>
  paths: Map<string, PathFact>
}

/** The report of inspectionProbeScript, per NTFS filesystem. */
export function parseInspectionProbe(report: string): { error?: string; finished: boolean; fses: FsReport[] } {
  const fses: FsReport[] = []
  const byDev = new Map<string, FsReport>()
  const fs = (dev: string) => {
    let f = byDev.get(dev)
    if (!f) {
      f = { dev, root: [], dirs: new Set(), files: new Set(), paths: new Map() }
      byDev.set(dev, f)
      fses.push(f)
    }
    return f
  }
  let error: string | undefined
  let finished = false
  for (const raw of report.split("\n")) {
    const line = raw.trim()
    const [tag, dev = "", ...rest] = line.split(" ")
    if (tag === "error") { error = line.slice("error ".length).trim(); continue }
    if (line === "end") { finished = true; continue }
    if (!dev.startsWith("/dev/")) continue
    const f = fs(dev)
    if (tag === "mount") f.mountError = rest.slice(1).join(" ").trim()
    else if (tag === "root") f.root = rest.join(" ").split("/").map(s => s.trim()).filter(Boolean)
    else if (tag === "dir") f.dirs.add(rest[0]?.replace(/^\//, "") ?? "")
    else if (tag === "file") f.files.add(rest[0]?.replace(/^\//, "") ?? "")
    else if (tag === "path" && rest[0]) {
      const [asked, second = "", ...more] = rest
      f.paths.set(asked, second === "error" ? { error: more.join(" ").trim() } : { found: second, kind: more.join(" ").trim() })
    }
  }
  return { ...(error && { error }), finished, fses }
}

/** The Windows path as the guest names it, from the path libguestfs found ("/Windows/System32" → "C:\Windows\System32"). */
const winPath = (p: string) => `C:${p.replaceAll("/", "\\")}`

/** What libguestfs takes this filesystem for before it looks for Windows, in its order; null when it reaches the Windows test. */
function linuxLookalike(f: FsReport): string | null {
  const d = (n: string) => f.dirs.has(n)
  const file = (n: string) => f.files.has(n)
  const grub = ["grub/menu.lst", "grub/grub.conf", "grub2/grub.cfg"].find(file)
  if (grub) return `${winPath(`/${grub}`)} exists, which libguestfs takes for a Linux /boot`
  if (d("etc") && d("bin") && (file("etc/fstab") || file("etc/hosts"))) {
    return `the root of C: holds the folders etc and bin and the file ${file("etc/fstab") ? "etc\\fstab" : "etc\\hosts"}, which libguestfs takes for a Linux system`
  }
  if (d("etc") && d("bin") && d("share") && !d("local") && !file("etc/fstab")) {
    return "the root of C: holds the folders etc, bin and share, which libguestfs takes for a Linux /usr/local"
  }
  if (d("bin") && d("local") && d("share") && d("src") && !file("etc/fstab")) {
    return "the root of C: holds the folders bin, local, share and src, which libguestfs takes for a Linux /usr"
  }
  if (d("log") && d("run") && d("spool")) {
    return "the root of C: holds the folders log, run and spool, which libguestfs takes for a Linux /var"
  }
  return null
}

/** The first Windows system path libguestfs refuses, or null when all four are what it wants. */
function windowsPathProblem(f: FsReport): string | null {
  for (const asked of WINDOWS_PATHS) {
    const fact = f.paths.get(asked)
    if (!fact) return null
    const shown = winPath(fact.found && fact.found !== "error" ? fact.found : asked)
    if (fact.error) return `${shown} cannot be read (${fact.error})`
    const wanted = asked.endsWith(".exe") ? "file" : "dir"
    if (fact.kind === wanted) continue
    if (fact.kind === "missing") return `${shown} is missing`
    if (fact.kind?.startsWith("link")) {
      const target = fact.kind.slice("link".length).trim()
      return `${shown} is a reparse point${target ? ` (${target})` : ""}, not a ${wanted === "file" ? "plain file" : "folder"}`
    }
    return `${shown} is not a ${wanted === "file" ? "plain file" : "folder"}`
  }
  return null
}

/**
 * The job log line that says why no operating system was found, from the
 * probe's report. Names the first filesystem that holds a Windows folder (the
 * system partition), else every NTFS filesystem seen. `subject` starts the
 * line ("Guest inspection", or the warm pipeline's "Guest conversion: the
 * inspection").
 */
export function describeInspectionProbe(report: string, subject = "Guest inspection"): string {
  const { error, finished, fses } = parseInspectionProbe(report)
  const head = `${subject} found no operating system`
  if (error) return `${head}, and the disks could not be examined: ${error}`
  if (fses.length === 0) return finished ? `${head}: no NTFS filesystem on the disks` : `${head}, and the examination of the disks stopped before it could say why`
  // A Windows folder, or a root that could not even be listed to look for one.
  const withWindows = fses.filter(f => {
    const w = f.paths.get("/windows")
    return w && (w.error || w.kind !== "missing")
  })
  const mountFailed = fses.filter(f => f.mountError)
  if (withWindows.length === 0) {
    if (mountFailed.length > 0) {
      return `${head}: ${mountFailed.map(f => `${f.dev} could not be mounted (${f.mountError})`).join("; ")}`
    }
    const seen = fses.map(f => `${f.dev} (${f.root.slice(0, 12).join(", ") || "empty"})`).join("; ")
    return `${head}: none of the NTFS filesystems holds a Windows folder: ${seen}`
  }
  const f = withWindows[0]
  const lookalike = linuxLookalike(f)
  if (lookalike) {
    return `${head}: on ${f.dev}, ${lookalike}, so it never looks for Windows there. Rename or move them in the source guest, then migrate again`
  }
  const problem = windowsPathProblem(f)
  if (problem) return `${head}: on ${f.dev}, ${problem}, and libguestfs only recognises Windows when the folders and cmd.exe are plain ones`
  return `${head}, though ${f.dev} holds a Windows folder that looks right (C:\\Windows\\System32, its config folder and cmd.exe are all there). Root of ${f.dev}: ${f.root.slice(0, 40).join(", ")}`
}

/** How long the detached probe may run, and how often it is polled. */
const PROBE_TIMEOUT_MS = 3 * 60 * 1000
const PROBE_POLL_MS = 3000

export type NodeShell = (cmd: string) => Promise<{ success?: boolean; output?: string }>

/**
 * Run a probe script detached on the node (a minute of appliance would outlast
 * the orchestrator's 30 s relay), wait for it, and return what it printed; null
 * when it could not be run or did not finish. Its two files in `workDir`, named
 * after `name`, are removed afterwards.
 */
export async function runDetachedProbe(ssh: NodeShell, workDir: string, name: string, script: string, opts: { pollMs?: number; timeoutMs?: number } = {}): Promise<string | null> {
  const q = shellEscape
  const out = `${workDir}/${name}.txt`
  const done = `${workDir}/${name}.done`
  const files = `${q(out)} ${q(done)}`
  const job = `${script} > ${q(out)} 2>&1; echo done > ${q(done)}`
  try {
    const started = await ssh(`mkdir -p ${q(workDir)} && rm -f ${files} && nohup bash -c ${q(job)} > /dev/null 2>&1 &`)
    if (started.success === false) return null
    const t0 = Date.now()
    while (Date.now() - t0 < (opts.timeoutMs ?? PROBE_TIMEOUT_MS)) {
      await new Promise(r => setTimeout(r, opts.pollMs ?? PROBE_POLL_MS))
      const r = await ssh(`cat ${q(done)} 2>/dev/null || echo RUNNING`)
      if ((r.output || "").trim() !== "done") continue
      const report = await ssh(`cat ${q(out)} 2>/dev/null`)
      return report.success === false ? null : report.output || ""
    }
    return null
  } catch {
    return null
  } finally {
    await ssh(`rm -f ${files}`).catch(() => {})
  }
}

/** Run the inspection probe on the node and return its log line, null when it gave none. For the cold pipeline, whose virt-v2v reads local disks. */
export async function runInspectionProbe(ssh: NodeShell, workDir: string, disks: string[], opts: { pollMs?: number; timeoutMs?: number } = {}): Promise<string | null> {
  if (disks.length === 0) return null
  const report = await runDetachedProbe(ssh, workDir, "inspect-probe", inspectionProbeScript(disks), opts)

  return report === null ? null : describeInspectionProbe(report)
}
