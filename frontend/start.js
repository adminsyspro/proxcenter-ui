#!/usr/bin/env node
/**
 * The command that starts ProxCenter: `node start.js`, in the image, in the
 * packages and in the service files of installs made by hand. The server is
 * start.mts, which Node runs as it is; only this file is JavaScript, to say so
 * on a Node too old for TypeScript instead of failing on a file extension.
 */
if (!process.features.typescript) {
  console.error(`[start] ProxCenter needs Node.js 24.7 or later, this is ${process.version}`)
  process.exit(1)
}

import('./start.mts')
