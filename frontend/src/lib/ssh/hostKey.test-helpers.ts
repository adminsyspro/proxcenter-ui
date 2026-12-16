import { utils } from 'ssh2'

/**
 * A fresh ed25519 host key for an in-process ssh2 Server. About 1 key in 200
 * that ssh2 1.17.0 generates is one its own parser then refuses ("Malformed
 * OpenSSH private key"), which fails the Server at random: draw again.
 */
export function ed25519HostKey(): string {
  for (;;) {
    const { private: key } = utils.generateKeyPairSync('ed25519')
    if (!(utils.parseKey(key) instanceof Error)) return key
  }
}
