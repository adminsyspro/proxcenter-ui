import type { NextConfig } from 'next'
import createNextIntlPlugin from 'next-intl/plugin'
import { lstatSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts')

/**
 * Turbopack requires its `root` to be absolute and to CONTAIN the real
 * node_modules. In a git worktree we symlink node_modules to the main
 * checkout, which lives outside the worktree directory; Turbopack then
 * aborts with "Symlink node_modules is invalid, it points out of the
 * filesystem root". Detect that case and widen the root to the common
 * ancestor of the worktree and the symlink target, so `npm run dev`
 * keeps using Turbopack inside worktrees. A normal checkout (real
 * node_modules) just uses the current directory, unchanged.
 */
function resolveTurbopackRoot() {
    const cwd = process.cwd()
    try {
        const nm = resolve(cwd, 'node_modules')
        if (lstatSync(nm).isSymbolicLink()) {
            const target = realpathSync(nm)
            const a = cwd.split(sep)
            const b = target.split(sep)
            let i = 0
            while (i < a.length && i < b.length && a[i] === b[i]) i++
            return a.slice(0, i).join(sep) || sep
        }
    } catch {
        // Fall back to the current directory on any fs error.
    }
    return cwd
}

const nextConfig: NextConfig = {
    output: 'standalone',
    basePath: process.env.BASEPATH,
    poweredByHeader: false,
    typescript: {
        // Since 16.3 the build type check covers every file in tsconfig
        // include, tests included; keep the build scope free of them.
        tsconfigPath: 'tsconfig.build.json',
        // The type check needs about 3 GB of heap. Builds from a released
        // tag (LXC install scripts, small build hosts) can skip it: CI has
        // already type checked that commit.
        ignoreBuildErrors: process.env.PROXCENTER_SKIP_TYPECHECK === '1',
    },
    serverExternalPackages: ['ssh2', 'undici', 'exceljs'],
    experimental: {
        // Each request body is held in memory up to this size, before the
        // proxy authenticates anything: MAX_REQUEST_BODY_BYTES in
        // src/lib/http/requestBodyLimit.ts, which the proxy enforces.
        proxyClientMaxBodySize: 100 * 1024 * 1024,
    },
    turbopack: {
        root: resolveTurbopackRoot(),
    },
    headers: async () => [
        {
            source: '/(.*)',
            headers: [
                { key: 'X-Content-Type-Options', value: 'nosniff' },
                { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
                { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
                // No <base> that sends relative addresses elsewhere, and framed
                // by our own pages only (the consoles of the task bar). No
                // script-src: Next and the console pages run inline scripts.
                // No object-src: a browser may show the PDF of the report
                // preview through a plugin element.
                { key: 'Content-Security-Policy', value: "base-uri 'self'; frame-ancestors 'self'" },
                { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
            ],
        },
    ],
    redirects: async () => {
        return [
            {
                source: '/',
                destination: '/home',
                permanent: true,
                locale: false
            }
        ];
    },
    rewrites: async () => [
        {
            // The canonical ACME path. A directory literally named
            // `.well-known` is invisible to the Next router, so the real
            // handler lives under /api and is rewritten onto here.
            source: '/.well-known/acme-challenge/:token',
            destination: '/api/acme/challenge/:token'
        }
    ],
};

export default withNextIntl(nextConfig);
