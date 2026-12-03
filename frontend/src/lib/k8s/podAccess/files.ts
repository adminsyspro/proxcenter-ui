import type { SanitizedCredential } from '../types'
import { runInPod } from './podExec'
import type { PodTarget } from './target'

// The files of a container, read only, through exec: a directory is listed
// with `stat -c` on each entry (GNU coreutils and BusyBox both read the same
// format), a file is read with `cat`. Nothing is written in the container.

export const MAX_ENTRIES = 1000
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
const LIST_OUTPUT_BYTES = 512 * 1024

export type EntryType = 'directory' | 'file' | 'symlink' | 'other'

export interface FileEntry {
  name: string
  type: EntryType
  size: number
  modifiedAt: string | null
  mode: string
}

export type FilesError = 'not_found' | 'not_a_directory' | 'not_a_file' | 'no_shell' | 'too_large' | 'forbidden' | 'unreachable' | 'blocked' | 'timeout' | 'failed'

// `cd` refuses what is not a directory (exit 3); every entry, dotfiles
// included, goes through stat; one line more than the cap tells the list was cut.
const LIST_SCRIPT = [
  '[ -e "$1" ] || exit 4',
  'cd -- "$1" 2>/dev/null || exit 3',
  `for f in .[!.]* ..?* *; do [ -e "$f" ] || [ -L "$f" ] || continue; stat -c '%F/%s/%Y/%A/%n' -- "$f" 2>/dev/null; done | head -n ${MAX_ENTRIES + 1}`,
].join('; ')

const READ_SCRIPT = '[ -e "$1" ] || exit 4; [ -f "$1" ] || exit 3; exec cat -- "$1"'

function typeOf(kind: string): EntryType {
  if (kind === 'directory') return 'directory'
  if (kind.startsWith('regular')) return 'file'
  if (kind === 'symbolic link') return 'symlink'
  return 'other'
}

/** One line of the listing: type/size/mtime/mode/name, the name being everything after the fourth slash. */
export function parseStatLine(line: string): FileEntry | null {
  const parts = line.split('/')
  if (parts.length < 5) return null
  const [kind, size, mtime, mode] = parts
  const name = parts.slice(4).join('/')
  const seconds = Number(mtime)
  if (!name || !/^\d+$/.test(size)) return null
  return {
    name,
    type: typeOf(kind),
    size: Number(size),
    modifiedAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null,
    mode,
  }
}

/** Directories first, then by name. */
export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name))
}

function failureOf(o: { exitCode: number; failure?: string }, refusedCode: FilesError): FilesError {
  if (o.exitCode === 4) return 'not_found'
  if (o.exitCode === 3) return refusedCode
  const f = o.failure ?? ''
  if (f === 'forbidden' || f === 'blocked' || f === 'timeout') return f
  if (f === 'HTTP 400' || f === 'HTTP 404') return 'not_found'
  if (f === 'unreachable' || f.startsWith('HTTP')) return 'unreachable'
  // The runtime could not start sh: a distroless image.
  if (/executable file not found|no such file or directory|exec format error/i.test(f)) return 'no_shell'
  return 'failed'
}

export async function listDirectory(cred: SanitizedCredential, target: PodTarget, path: string): Promise<{ ok: true; entries: FileEntry[]; truncated: boolean; error?: undefined } | { ok: false; error: FilesError; entries?: undefined; truncated?: undefined }> {
  const o = await runInPod(cred, target, ['sh', '-c', LIST_SCRIPT, 'sh', path], { maxBytes: LIST_OUTPUT_BYTES })
  if (o.exitCode !== 0) return { ok: false, error: failureOf(o, 'not_a_directory') }
  const entries = o.stdout.toString('utf8').split('\n').map(parseStatLine).filter((e): e is FileEntry => e !== null)
  return { ok: true, entries: sortEntries(entries.slice(0, MAX_ENTRIES)), truncated: entries.length > MAX_ENTRIES || o.truncated }
}

export async function readFile(cred: SanitizedCredential, target: PodTarget, path: string): Promise<{ ok: true; content: Buffer; error?: undefined } | { ok: false; error: FilesError; content?: undefined }> {
  const o = await runInPod(cred, target, ['sh', '-c', READ_SCRIPT, 'sh', path], { maxBytes: MAX_DOWNLOAD_BYTES + 1, timeoutMs: 60_000 })
  if (o.truncated) return { ok: false, error: 'too_large' }
  if (o.exitCode !== 0) return { ok: false, error: failureOf(o, 'not_a_file') }
  return { ok: true, content: o.stdout }
}
