import { NextResponse } from 'next/server'
import { parseContainerPath, parsePodTarget, type PodTarget } from './target'
import type { FilesError } from './files'

/** Target and path from the query string, or the 400 answer. */
export function filesQuery(req: Request): { ok: true; target: PodTarget; path: string; response?: undefined } | { ok: false; response: Response; target?: undefined; path?: undefined } {
  const sp = new URL(req.url).searchParams
  const target = parsePodTarget({ namespace: sp.get('namespace'), pod: sp.get('pod'), container: sp.get('container') })
  const path = parseContainerPath(sp.get('path') ?? '/')
  if (!target || !path) return { ok: false, response: NextResponse.json({ error: 'invalid_target' }, { status: 400 }) }
  return { ok: true, target, path }
}

const STATUS: Record<FilesError, number> = {
  not_found: 404, not_a_directory: 409, not_a_file: 409, no_shell: 409, too_large: 413,
  forbidden: 403, blocked: 403, unreachable: 502, timeout: 504, failed: 502,
}

export function filesFailure(error: FilesError): Response {
  return NextResponse.json({ error }, { status: STATUS[error] ?? 502 })
}
