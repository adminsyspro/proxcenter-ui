#!/usr/bin/env node
/**
 * Bundle spice-html5 into a single browser file exposing window.SpiceMainConn.
 * Vendored from https://gitlab.freedesktop.org/spice/spice-html5 @ fea5c028b0e9ec2d2845fb766e8f91e40df94a47.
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
