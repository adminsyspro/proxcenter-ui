#!/usr/bin/env node
// Recover the secure notes of a guest WITHOUT ProxCenter (issue #1596).
//
//   node secure-notes-recover.mjs <file> [--kit <recovery kit>]
//
// <file> is either the guest's config from Proxmox or from a backup
// (/etc/pve/qemu-server/<vmid>.conf, /etc/pve/lxc/<vmid>.conf, the
// qemu-server.conf / pct.conf inside a vzdump or PBS backup), or the notes
// text as copied from the Proxmox GUI. The passphrase is asked on the
// terminal, or read from the first line of stdin. Node 20 or later, nothing
// else: copy this file to any machine. That is why it stays JavaScript, its
// types in JSDoc: an older Node does not run TypeScript.
//
// Which passphrase: the one in use when the note was last saved. After a
// passphrase change, the CURRENT passphrase also opens the earlier notes,
// given the recovery kit downloaded from ProxCenter (--kit): the kit holds
// the earlier keys, each encrypted with the current one.
//
// Format, in the description, one HTML comment:
//   <!-- pxc-secure:v1:<fingerprint>:<salt>:<iterations>:<iv>:<ciphertext> -->
//   key        = first 32 bytes of PBKDF2-HMAC-SHA512(passphrase NFC trimmed, salt, iterations, 64 bytes)
//   proof      = last 32 bytes; fingerprint = first 16 hex digits of SHA-256(proof)
//   ciphertext = AES-256-GCM(key, iv, AAD "pxc-secure:v1:<fingerprint>:<salt>:<iterations>",
//                deflate-raw(UTF-8 text)), 16-byte tag appended
//   salt, iv, ciphertext in base64url without padding.
// Recovery kit, a JSON file:
//   { "format": "pxc-secure-kit:v1", "salt", "iterations",
//     "previousKeys": [{ "fingerprint", "wrappedKey" }] }
//   salt, iterations = those of the current passphrase; with them, the key
//   and fingerprint of the current passphrase are derived as above
//   wrappedKey = base64url(12-byte nonce, then AES-256-GCM(current key, nonce,
//                AAD "pxc-secure-key:v1:<current fingerprint>:<fingerprint>",
//                the 32 bytes of the earlier key), 16-byte tag appended)
// In a .conf file Proxmox stores the description as "#" lines, percent-encoding
// ":" and "%" (PVE::ParseUtils::encode_text); they are decoded first.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { webcrypto as crypto } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'

/** @typedef {{ format: string, salt: string, iterations: number, previousKeys: { fingerprint: string, wrappedKey: string }[] }} RecoveryKit */

const BLOCK = /<!-- pxc-secure:v1:([0-9a-f]{16}):([A-Za-z0-9_-]{22}):(\d{6,8}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]+) -->/

/** @param {string} text */
const fromB64url = text => Buffer.from(text.replaceAll('-', '+').replaceAll('_', '/'), 'base64')

/**
 * The description held in a Proxmox config: its leading "#" lines, decoded.
 * @param {string} text
 */
function descriptionOfConf(text) {
  const lines = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('#')) break
    lines.push(decodeURIComponent(line.slice(1)))
  }
  return lines.join('\n')
}

/** @param {string} text */
const utf8 = text => new TextEncoder().encode(text)

/**
 * Key bytes and fingerprint of a passphrase, for one salt and iteration count.
 * @param {string} passphrase
 * @param {string} salt
 * @param {number} iterations
 */
async function derive(passphrase, salt, iterations) {
  const material = await crypto.subtle.importKey('raw', utf8(passphrase.normalize('NFC').trim()), 'PBKDF2', false, ['deriveBits'])
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-512', salt: fromB64url(salt), iterations }, material, 512))
  const proofHash = Buffer.from(await crypto.subtle.digest('SHA-256', bits.slice(32))).toString('hex')
  return { keyBytes: bits.slice(0, 32), fingerprint: proofHash.slice(0, 16) }
}

/** @param {Uint8Array<ArrayBuffer>} keyBytes */
const aesKey = keyBytes => crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt'])

/**
 * The bytes of the key with this fingerprint, taken from the kit with the current passphrase.
 * @param {Partial<RecoveryKit> | undefined} kit
 * @param {string} passphrase
 * @param {string} fingerprint
 */
async function keyFromKit(kit, passphrase, fingerprint) {
  if (kit?.format !== 'pxc-secure-kit:v1' || typeof kit.salt !== 'string' || typeof kit.iterations !== 'number' || !Number.isInteger(kit.iterations) || !Array.isArray(kit.previousKeys)) {
    throw new Error('not a recovery kit')
  }
  const entry = kit.previousKeys.find(k => k?.fingerprint === fingerprint)
  if (!entry) throw new Error('wrong passphrase, and the recovery kit holds no key for this note')
  const current = await derive(passphrase, kit.salt, kit.iterations)
  const wrapped = fromB64url(String(entry.wrappedKey))
  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wrapped.subarray(0, 12), additionalData: utf8(`pxc-secure-key:v1:${current.fingerprint}:${fingerprint}`) },
      await aesKey(current.keyBytes), wrapped.subarray(12)))
  } catch {
    throw new Error('wrong passphrase')
  }
}

/**
 * The secure notes held in `text`. `passphrase` is the one the note was
 * written with or, given the recovery `kit` (the parsed JSON), the current one.
 * @param {string} text
 * @param {string} passphrase
 * @param {Partial<RecoveryKit>} [kit]
 */
export async function recoverSecureNote(text, passphrase, kit) {
  const m = BLOCK.exec(text) ?? BLOCK.exec(descriptionOfConf(text))
  if (!m) throw new Error('no secure notes block found')
  const [, fingerprint, salt, iterationsText, iv, ciphertext] = m
  const iterations = Number(iterationsText)

  const own = await derive(passphrase, salt, iterations)
  let keyBytes = own.keyBytes
  if (own.fingerprint !== fingerprint) {
    if (!kit) throw new Error('wrong passphrase')
    keyBytes = await keyFromKit(kit, passphrase, fingerprint)
  }

  let packed
  try {
    packed = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64url(iv), additionalData: utf8(`pxc-secure:v1:${fingerprint}:${salt}:${iterations}`) },
      await aesKey(keyBytes), fromB64url(ciphertext))
  } catch {
    throw new Error('the block was altered or damaged')
  }
  return inflateRawSync(Buffer.from(packed)).toString('utf8')
}

/**
 * Hidden prompt on a terminal, first line of stdin otherwise.
 * @returns {Promise<string>}
 */
async function readPassphrase() {
  const { stdin, stderr } = process
  if (!stdin.isTTY) {
    let data = ''
    for await (const chunk of stdin) data += chunk
    return data.split('\n')[0]
  }
  stderr.write('Passphrase: ')
  stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  return new Promise(resolve => {
    let value = ''
    /** @param {string} ch */
    const onData = ch => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false)
        stdin.removeListener('data', onData)
        stdin.pause()
        stderr.write('\n')
        resolve(value)
      } else if (ch === '\u0003') {
        process.exit(130)
      } else if (ch === '\u007f') {
        value = value.slice(0, -1)
      } else {
        value += ch
      }
    }
    stdin.on('data', onData)
  })
}

async function main() {
  const args = process.argv.slice(2)
  const kitAt = args.indexOf('--kit')
  const kitFile = kitAt === -1 ? null : args.splice(kitAt, 2)[1]
  const file = args[0]
  if (!file || args.length !== 1 || (kitAt !== -1 && !kitFile)) {
    process.stderr.write('usage: node secure-notes-recover.mjs <guest .conf or notes text file> [--kit <recovery kit .json>]\n')
    process.exit(2)
  }
  try {
    const text = readFileSync(file, 'utf8')
    let kit
    if (kitFile) {
      try {
        kit = JSON.parse(readFileSync(kitFile, 'utf8'))
      } catch {
        throw new Error('not a recovery kit')
      }
    }
    process.stdout.write(`${await recoverSecureNote(text, await readPassphrase(), kit)}\n`)
  } catch (e) {
    process.stderr.write(`secure-notes-recover: ${e instanceof Error ? e.message : e}\n`)
    process.exit(1)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
