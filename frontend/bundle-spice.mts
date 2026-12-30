#!/usr/bin/env node
/**
 * Bundle spice-html5 into a single browser file exposing window.SpiceMainConn.
 * Vendored from https://gitlab.freedesktop.org/spice/spice-html5 @ fea5c028b0e9ec2d2845fb766e8f91e40df94a47.
 * Local change: vendor/spice-html5/inputs.js sendCtrlAltDel releases Delete with its break code and
 * releases Ctrl and Alt unless the user holds them; Num Lock and Caps Lock follow the browser, as in
 * noVNC; and vendor/spice-html5/code_to_scancode.js sends Num Lock as 0x45, not 0xE0 0x45 (each change
 * marked "ProxCenter local change").
 * Usage: node bundle-spice.mts
 */
import path from 'node:path'
import esbuild from 'esbuild'

async function bundle() {
  try {
    await esbuild.build({
      entryPoints: [path.join(import.meta.dirname, 'vendor/spice-html5/main.js')],
      // The bundle names each source by its path from here: keep it the
      // same in CI and in a git worktree whose node_modules is a symlink.
      absWorkingDir: import.meta.dirname,
      preserveSymlinks: true,
      bundle: true,
      outfile: path.join(import.meta.dirname, 'public/spice/spice.bundle.js'),
      format: 'iife',
      globalName: 'SpiceHtml5',
      platform: 'browser',
      target: ['es2020'],
      minify: false,
      sourcemap: false,
      footer: { js: 'window.SpiceMainConn = SpiceHtml5.SpiceMainConn;' },
    })
    console.log('✅ spice-html5 bundled to public/spice/spice.bundle.js')
  } catch (err) {
    console.error('❌ Failed to bundle spice-html5:', err instanceof Error ? err.message : err)
    process.exit(1)
  }
}
bundle()
