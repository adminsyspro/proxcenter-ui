// The text added to ssh2 so its client and server negotiate the hybrid
// post-quantum key exchange mlkem768x25519-sha256 (RFC 10042), the default of
// OpenSSH 10 and so of every Proxmox VE 9 and PBS 4 node. ssh2 1.17.0 does not
// have it (upstream mscdex/ssh2#1471 is still open), and it falls back to
// curve25519-sha256 against such a node.
//
// Each edit inserts its text before an anchor that must occur exactly once in
// the file: apply.mts refuses to touch a file whose anchors moved.

export const MARKER = 'proxcenter-ssh2-pqc'

export const KEX_NAME = 'mlkem768x25519-sha256'

// lib/protocol/constants.js: detect ML-KEM-768 in node:crypto (Node 24.7+),
// and offer the hybrid first, ahead of curve25519-sha256.
const CONSTANTS_DETECT = `// ${MARKER}: ML-KEM-768 + X25519 hybrid key exchange (RFC 10042).
const mlkemSupported = (() => {
  try {
    if (!curve25519Supported
        || typeof crypto.encapsulate !== 'function'
        || typeof crypto.decapsulate !== 'function') {
      return false;
    }
    const keys = crypto.generateKeyPairSync('ml-kem-768');
    const { sharedKey, ciphertext } = crypto.encapsulate(keys.publicKey);
    return crypto.decapsulate(keys.privateKey, ciphertext).equals(sharedKey);
  } catch {
    return false;
  }
})();
if (mlkemSupported)
  DEFAULT_KEX.unshift('${KEX_NAME}');

`

// lib/protocol/kex.js: the exchange itself, inside the createKeyExchange
// closure so it extends ssh2's KeyExchange. Client sends C_INIT = ML-KEM-768
// encapsulation key (1184 bytes) || X25519 public key (32); server answers
// S_REPLY = ML-KEM-768 ciphertext (1088) || X25519 public key (32). The shared
// secret K = SHA-256(K_PQ || K_CL) is a string, never an mpint: returned raw,
// it is hashed and used for key derivation exactly as RFC 10042 says.
const KEX_CLASS = `  // ${MARKER}: mlkem768x25519-sha256 (RFC 10042).
  const MLKEM768_PUBLIC_LEN = 1184;
  const MLKEM768_CIPHERTEXT_LEN = 1088;
  const X25519_LEN = 32;
  // DER SubjectPublicKeyInfo headers, to import a raw key on any Node version
  // that has ML-KEM (24.7+), with no raw key format needed.
  const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
  const MLKEM768_SPKI_PREFIX =
    Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex');
  const rawPublicKey = (keyObject, len) => {
    const der = keyObject.export({ type: 'spki', format: 'der' });
    return der.subarray(der.length - len);
  };
  const importPublicKey = (prefix, raw) => createPublicKey({
    key: Buffer.concat([prefix, raw]),
    type: 'spki',
    format: 'der',
  });

  class MLKEM768X25519Exchange extends KeyExchange {
    constructor(hashName, ...args) {
      super(...args);

      this.type = 'mlkem768x25519';
      this.hashName = hashName;
      this._x25519Keys = null;
      this._mlkemKeys = null;
      this._ciphertext = null;
    }
    generateKeys() {
      if (!this._x25519Keys)
        this._x25519Keys = generateKeyPairSync('x25519');
      if (!this._mlkemKeys && !this._protocol._server)
        this._mlkemKeys = generateKeyPairSync('ml-kem-768');
    }
    getPublicKey() {
      this.generateKeys();

      const x25519 = rawPublicKey(this._x25519Keys.publicKey, X25519_LEN);
      if (!this._protocol._server) {
        const mlkem =
          rawPublicKey(this._mlkemKeys.publicKey, MLKEM768_PUBLIC_LEN);
        return Buffer.concat([mlkem, x25519]);
      }
      // The server knows its ciphertext once computeSecret() ran.
      return Buffer.concat([this._ciphertext, x25519]);
    }
    convertPublicKey(key) {
      return key;
    }
    computeSecret(otherPublicKey) {
      this.generateKeys();

      try {
        const isServer = this._protocol._server;
        const pqLen = (isServer ? MLKEM768_PUBLIC_LEN : MLKEM768_CIPHERTEXT_LEN);
        if (otherPublicKey.length !== pqLen + X25519_LEN) {
          throw new Error(
            \`Invalid \${isServer ? 'C_INIT' : 'S_REPLY'} length: expected \`
              + \`\${pqLen + X25519_LEN}, got \${otherPublicKey.length}\`
          );
        }
        const pq = otherPublicKey.subarray(0, pqLen);
        const classical = otherPublicKey.subarray(pqLen);

        const { encapsulate, decapsulate } = require('crypto');
        let pqSecret;
        if (isServer) {
          const { sharedKey, ciphertext } =
            encapsulate(importPublicKey(MLKEM768_SPKI_PREFIX, pq));
          this._ciphertext = ciphertext;
          pqSecret = sharedKey;
        } else {
          pqSecret = decapsulate(this._mlkemKeys.privateKey, pq);
        }
        const classicalSecret = diffieHellman({
          privateKey: this._x25519Keys.privateKey,
          publicKey: importPublicKey(X25519_SPKI_PREFIX, classical),
        });

        return createHash(this.hashName)
          .update(pqSecret)
          .update(classicalSecret)
          .digest();
      } catch (ex) {
        return ex;
      }
    }
  }

`

const KEX_CASE = `        // ${MARKER}
        case '${KEX_NAME}':
          if (!require('./constants.js').mlkemSupported)
            break;
          return new MLKEM768X25519Exchange('sha256', ...args);

`

/** Text to insert before its anchor. */
export interface Edit { anchor: string; insert: string }

/** file (relative to the ssh2 package) -> edits, each inserted before its anchor. */
export const EDITS: Record<string, Edit[]> = {
  'lib/protocol/constants.js': [
    { anchor: 'const SUPPORTED_KEX = DEFAULT_KEX.concat([', insert: CONSTANTS_DETECT },
    { anchor: '  curve25519Supported,\n', insert: '  mlkemSupported,\n' },
  ],
  'lib/protocol/kex.js': [
    { anchor: '  return (negotiated, ...args) => {', insert: KEX_CLASS },
    { anchor: "        case 'curve25519-sha256':\n", insert: KEX_CASE },
  ],
}
