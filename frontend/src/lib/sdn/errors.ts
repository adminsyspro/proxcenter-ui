// src/lib/sdn/errors.ts

/** A request the provider SDN routes refuse before calling Proxmox (400). */
export class SdnInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SdnInputError'
  }
}

/** An object ProxCenter manages from another screen (409). */
export class SdnManagedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SdnManagedError'
  }
}

/**
 * The readable part of a Proxmox refusal. pveFetch throws
 * `PVE <status> <path>: <body>`, the body being PVE's JSON
 * (`{"errors":{"zone":"..."},"message":"..."}`) or plain text.
 */
export function pveErrorText(e: unknown): string {
  return withoutPerlLocation(rawPveErrorText(e))
}

/** Proxmox appends where its Perl died (`at /usr/share/perl5/... line 247.`): noise for the user. */
function withoutPerlLocation(text: string): string {
  const at = text.lastIndexOf(' at /usr/share/perl5/')
  return at > 0 && /line \d+\.?$/.test(text) ? text.slice(0, at) + (text.endsWith('.') ? '.' : '') : text
}

function rawPveErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const m = /^PVE \d{3} [^:]*: ([\s\S]*)$/.exec(raw)
  if (!m) return raw
  const body = m[1].trim()
  try {
    const parsed = JSON.parse(body)
    const errors = parsed?.errors && typeof parsed.errors === 'object'
      ? Object.entries(parsed.errors).map(([k, v]) => `${k}: ${String(v).trim()}`)
      : []
    if (errors.length > 0) return errors.join('; ')
    if (typeof parsed?.message === 'string' && parsed.message.trim()) return parsed.message.trim()
  } catch {
    // plain text body
  }
  return body || raw
}
