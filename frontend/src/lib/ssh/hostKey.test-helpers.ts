import { utils } from 'ssh2'

/** A fresh ed25519 host key for an in-process ssh2 Server. */
export function ed25519HostKey(): string {
  return utils.generateKeyPairSync('ed25519').private
}
