#!/usr/bin/env node
/**
 * Bundle xterm.js + the fit addon into a single browser file exposing
 * window.XtermLib, and copy the stylesheet next to it.
 *
 * The node shell pop-out (public/xterm/console.html) is static HTML served
 * outside Next, so it cannot import from src/. It used to pull xterm from
 * jsdelivr, which breaks every air-gapped install; this is the same local
 * bundle treatment noVNC and spice-html5 already get.
 *
 * Usage: node bundle-xterm.mts   (re-run after bumping xterm)
 */
import fs from 'node:fs'
import path from 'node:path'

import esbuild from 'esbuild'

async function bundle() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'node_modules/xterm/package.json'), 'utf8'))

    console.log(`xterm version: ${pkg.version}`)

    await esbuild.build({
      stdin: {
        contents: "export { Terminal } from 'xterm'\nexport { FitAddon } from '@xterm/addon-fit'\n",
        resolveDir: import.meta.dirname,
        sourcefile: 'xterm-entry.js',
        loader: 'js',
      },
      // The bundle names each source by its path from here: keep it the
      // same in CI and in a git worktree whose node_modules is a symlink.
      absWorkingDir: import.meta.dirname,
      preserveSymlinks: true,
      bundle: true,
      outfile: path.join(import.meta.dirname, 'public/xterm/xterm.bundle.js'),
      format: 'iife',
      globalName: 'XtermLib',
      platform: 'browser',
      target: ['es2020'],
      minify: false,
      sourcemap: false,
    })
    console.log('✅ xterm bundled successfully to public/xterm/xterm.bundle.js')

    fs.copyFileSync(
      path.join(import.meta.dirname, 'node_modules/xterm/css/xterm.css'),
      path.join(import.meta.dirname, 'public/xterm/xterm.css')
    )
    console.log('✅ xterm stylesheet copied to public/xterm/xterm.css')
  } catch (error) {
    console.error('❌ Failed to bundle xterm:', error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
bundle()
