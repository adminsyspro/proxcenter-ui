#!/usr/bin/env node
// Adds the mlkem768x25519-sha256 key exchange to the installed ssh2 package
// (edits.mts says why). Run it right after every `npm ci`: installs here use
// --ignore-scripts, so no install hook would ever run it.
//
//   node scripts/ssh2-pqc/apply.mts
//
// Idempotent. Exits non-zero, writing nothing, when an anchor is missing or
// repeated: a new ssh2 release then needs this script looked at again. When
// ssh2 ships the exchange itself, it does nothing.

import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { EDITS, KEX_NAME, MARKER, type Edit } from './edits.mts'

/** How many times `needle` occurs in `text`. */
function occurrences(text: string, needle: string) {
  let count = 0
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count++
  return count
}

/** `text` with every edit inserted before its anchor; throws when an anchor is not unique. */
export function applyEdits(file: string, text: string, edits: Edit[]) {
  let out = text
  for (const { anchor, insert } of edits) {
    const found = occurrences(out, anchor)
    if (found !== 1) {
      throw new Error(`${file}: expected the anchor ${JSON.stringify(anchor)} once, found it ${found} times`)
    }
    out = out.replace(anchor, () => insert + anchor)
  }
  return out
}

/**
 * Patch the ssh2 package in `pkgDir`. Returns what happened: 'applied',
 * 'already' (patched before) or 'native' (ssh2 has the exchange itself).
 */
export function patchSsh2(pkgDir: string): 'applied' | 'already' | 'native' {
  const files = Object.keys(EDITS)
  const texts = Object.fromEntries(files.map(f => [f, readFileSync(join(pkgDir, f), 'utf8')]))

  if (files.every(f => texts[f].includes(MARKER))) return 'already'
  if (files.some(f => texts[f].includes(MARKER))) {
    throw new Error(`${pkgDir}: partly patched, reinstall ssh2 (npm ci) and run again`)
  }
  if (texts['lib/protocol/kex.js'].includes(`'${KEX_NAME}'`)) return 'native'

  // Every file is checked before any is written: all or nothing.
  const patched = Object.fromEntries(files.map(f => [f, applyEdits(f, texts[f], EDITS[f])]))
  for (const f of files) writeFileSync(join(pkgDir, f), patched[f])
  return 'applied'
}

function main() {
  const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'))
  const pkgDir = dirname(require.resolve('ssh2/package.json'))
  const { version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const outcome = patchSsh2(pkgDir)
  const said = {
    applied: `added ${KEX_NAME} to ssh2 ${version}`,
    already: `ssh2 ${version} already has ${KEX_NAME} (patched)`,
    native: `ssh2 ${version} has ${KEX_NAME} itself, nothing to patch`,
  }
  console.log(`[ssh2-pqc] ${said[outcome]}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main()
  } catch (err) {
    console.error(`[ssh2-pqc] ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}
