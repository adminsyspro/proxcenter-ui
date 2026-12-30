import { SECRET_RETYPE_CODE, SSH_SECRET_RETYPE_CODE } from '@/lib/crypto/savedSecret'
import { connectionOrigin } from '@/lib/proxmox/tlsCapture'

interface StoredConnection {
  type: string
  baseUrl: string
  insecureTLS: boolean
  apiTokenEnc: string | null
  sshAuthMethod: string | null
  sshPassEnc: string | null
}

const hostOf = (baseUrl: string) => baseUrl.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[:/]/)[0]

/**
 * Which saved secret an edit must type again, null when none: it only goes to
 * the server it was saved for. PVE and PBS have their own rule for the API
 * token (roadmap#226), this covers the account of the other hypervisors. An SSH
 * key never leaves this server, an SSH password does.
 */
export function savedSecretDue(
  stored: StoredConnection,
  data: Record<string, unknown>,
  secretTyped: boolean,
): typeof SECRET_RETYPE_CODE | typeof SSH_SECRET_RETYPE_CODE | null {
  const nextUrl = typeof data.baseUrl === 'string' ? data.baseUrl : stored.baseUrl

  if (stored.type !== 'pve' && stored.type !== 'pbs' && stored.apiTokenEnc && !secretTyped) {
    const moved = connectionOrigin(nextUrl) !== connectionOrigin(stored.baseUrl)
    if (moved || (data.insecureTLS === true && !stored.insecureTLS)) return SECRET_RETYPE_CODE
  }

  // `data.sshPassEnc` is set when the password is typed or cleared. With a key,
  // the same column holds its passphrase.
  const method = data.sshAuthMethod === undefined ? stored.sshAuthMethod : data.sshAuthMethod
  const keepsPassword = method !== 'key' && !!stored.sshPassEnc && data.sshPassEnc === undefined
  if (keepsPassword && hostOf(nextUrl) !== hostOf(stored.baseUrl)) return SSH_SECRET_RETYPE_CODE

  return null
}
