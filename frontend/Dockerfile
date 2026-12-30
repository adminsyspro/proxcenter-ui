# syntax=docker/dockerfile:1

# ========================================
# Stage 1: Dependencies
# ========================================
FROM node:26-alpine AS deps

WORKDIR /app

# Copy package files (including lock file for reproducible builds)
COPY package.json package-lock.json ./

# Install dependencies WITHOUT running postinstall (source files not yet
# available). No native modules left to compile since better-sqlite3 was
# dropped (post-step-2.7 cleanup), so we skip python/make/g++ entirely.
RUN npm ci --legacy-peer-deps --ignore-scripts

# ========================================
# Stage 2: Builder
# ========================================
FROM node:26-alpine AS builder

WORKDIR /app

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules

# Copy source code
COPY . .

# Generate icon CSS bundle
RUN npm run build:icons

# Generate Prisma client
RUN npx prisma generate

# Build Next.js application
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# Git commit SHA for version display (injected by CI)
ARG GIT_SHA=""
ENV NEXT_PUBLIC_GIT_SHA=${GIT_SHA}

# App version for display (injected by CI on tagged releases)
ARG APP_VERSION=dev
ENV NEXT_PUBLIC_APP_VERSION=$APP_VERSION

# Demo mode (set to "true" for demo builds — inlined at build time)
ARG DEMO_MODE=""
ENV DEMO_MODE=${DEMO_MODE}
ENV NEXT_PUBLIC_DEMO_MODE=${DEMO_MODE}

# Create data directory (used at runtime for branding logo uploads, etc.)
RUN mkdir -p /app/data

RUN npm run build

# Bundle the Prisma seed script to a self-contained CommonJS file so the
# runner stage can execute it via plain `node` (no tsx / esbuild at runtime).
# @prisma/client and @prisma/adapter-pg stay external — they are copied into
# the runner stage from node_modules below.
RUN npx esbuild prisma/seed.ts \
    --bundle \
    --platform=node \
    --target=node22 \
    --format=cjs \
    --outfile=prisma/seed.js \
    --external:@prisma/client \
    --external:@prisma/adapter-pg

# Strip dev dependencies from node_modules so the runner stage can adopt the
# whole tree as-is. Production deps include the prisma CLI + its transitive
# graph (pathe, hono, @electric-sql/pglite, …), which would otherwise need
# dozens of selective COPY lines to assemble correctly.
#
# The `rm -rf` strips packages that .next/standalone bundles its own (lean,
# trace-driven) copy of, so the final image doesn't carry both. @swc is a
# build-time compiler and is never imported at runtime — also dropped.
# Doing this here, in the same RUN layer, means the runner-stage COPY of
# /app/node_modules pulls the slim tree directly (~480 MB saved versus
# pruning in the runner where Docker layers preserve the heavier original).
RUN npm prune --omit=dev --legacy-peer-deps --ignore-scripts && \
    rm -rf node_modules/next node_modules/@next node_modules/@swc

# ========================================
# Stage 3: Runner
# ========================================
FROM node:26-alpine AS runner

ARG GIT_SHA=""

WORKDIR /app

# Upgrade every Alpine package to the fixes published since the
# node:26-alpine base was built (OpenSSL, zlib, busybox...), so the
# runtime image does not wait for the base image's rebuild cadence. A
# fixed list of packages kept missing the next one (busybox
# CVE-2026-140044), the HA images already upgrade them all. Runs as root,
# before the USER switch further down.
# PACKAGES_REFRESH (the UTC day, passed by the CI) is only there to change
# the cache key: a layer restored from the build cache would otherwise keep
# the packages of the day it was first built, whatever Alpine fixed since.
ARG PACKAGES_REFRESH
RUN apk upgrade --no-cache

# Remove npm/npx from the runtime image. The app never invokes them at
# run time (docker-entrypoint.sh runs the Prisma CLI via `node
# node_modules/prisma/build/index.js` directly, and start.js spawns no
# npm), so the global npm under /usr/local/lib only contributes its
# bundled dependencies (undici, tar, ...) to the Trivy attack surface
# without being reachable. Dropping it clears those findings at the
# source instead of chasing each npm bundle bump, and trims the image.
RUN rm -rf /usr/local/lib/node_modules/npm \
    /usr/local/bin/npm /usr/local/bin/npx

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV GIT_SHA=${GIT_SHA}

# Demo mode (runtime — middleware checks this)
ARG DEMO_MODE=""
ENV DEMO_MODE=${DEMO_MODE}

# Create non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Create data directory (used by the app for branding logo uploads, etc.)
RUN mkdir -p /app/data && chown nextjs:nodejs /app/data

# Copy public assets
COPY --from=builder /app/public ./public

# Pruned production node_modules from the builder (already trimmed of
# next/@next/@swc — see the prune step above). Carries the Prisma CLI +
# its full transitive graph, @prisma/client, adapter-pg, pg.
# --chmod=0555 makes the application code read+execute only, preventing
# in-container tampering by a compromised process (defense in depth on
# top of running as the non-root `nextjs` user).
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/node_modules ./node_modules

# Standalone Next.js bundle: server.js, lean traced node_modules
# (re-adds next + @next entries the prune dropped) and the compiled
# .next/ tree.
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/.next/static ./.next/static

# Prisma schema, migrations and pre-bundled seed.js (built by esbuild above).
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/prisma ./prisma
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/prisma.config.ts ./prisma.config.ts

# Migration script with advisory lock (serializes Prisma migrate deploy across HA nodes).
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/scripts/migrate-with-lock.mts ./scripts/migrate-with-lock.mts

# DATABASE_URL to per-consumer TLS settings, shared by prisma.config.ts (Prisma
# CLI) and migrate-with-lock.mts (loaded through Node type stripping). The app
# bundle and seed.js carry their own compiled copy.
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/src/lib/db/connectionConfig.ts ./src/lib/db/connectionConfig.ts

# Unified server entry point (start.js, which loads start.mts) + WebSocket
# proxy: TypeScript that Node runs as it is.
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/start.js ./start.js
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/start.mts ./start.mts
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/ws-proxy.mts ./ws-proxy.mts
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/ws-k8s-exec.mts ./ws-k8s-exec.mts
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/ws-console-rights.mts ./ws-console-rights.mts
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/k8s-relay.mts ./k8s-relay.mts
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/proxy-relay.mts ./proxy-relay.mts

# VDI broker listener (roadmap#285), imported by start.mts.
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/broker-listener.mts ./broker-listener.mts
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/broker-verify.mts ./broker-verify.mts

# Package metadata (used by the startup banner for the version label).
COPY --from=builder --chown=nextjs:nodejs --chmod=0555 /app/package.json ./package.json

# No extra runtime dependencies — start.js runs as single process

# Next.js writes its runtime cache (ISR / data / image optimisation) under
# .next/cache. The standalone tree is copied read-only (chmod 0555) and the
# app runs as the non-root `nextjs` user, so pre-create a writable cache dir
# owned by that user. Without it Next floods the logs with
# "EACCES: permission denied, mkdir '/app/.next/cache'" and serves every
# route uncached (re-rendered on each request).
RUN mkdir -p /app/.next/cache && chown -R nextjs:nodejs /app/.next/cache

# Switch to non-root user
USER nextjs

# Expose ports (unified HTTP + WebSocket, and built-in HTTPS)
EXPOSE 3000
EXPOSE 8443

# Environment variables (can be overridden)
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
# Default the PDF report renderer to the bundled WeasyPrint sidecar so the
# Compliance > Frameworks PDF export works out of the box. Override
# PROXCENTER_REPORTING_URL (compose / env) to point at a different renderer.
ENV PROXCENTER_REPORTING_URL=http://weasyprint:5000
# DATABASE_URL has no default on purpose — the entrypoint refuses to boot
# without it. The bundled docker-compose stack injects the right Postgres
# connection string.

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/api/health || exit 1

# Copy entrypoint
COPY --from=builder --chown=nextjs:nodejs /app/docker-entrypoint.sh ./docker-entrypoint.sh

# Start: entrypoint inits DB, CMD starts unified server
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "start.js"]
