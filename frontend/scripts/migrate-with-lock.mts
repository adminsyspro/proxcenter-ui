import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

import pg from 'pg';

// The app's own source, loaded through Node type stripping, so the
// lock connection and the app share one TLS derivation. The runner image
// copies that single source file to /app/src/lib/db/ (see Dockerfile).
const { buildPoolConfig } = createRequire(import.meta.url)('../src/lib/db/connectionConfig.ts') as typeof import('../src/lib/db/connectionConfig.ts');

export const LOCK_ID = 0x50524D49; // ASCII "PRMI" - distinct from leader lock 0x50524F58

export function pgDsn(url: string): string {
  const u = new URL(url);
  for (const key of ['connection_limit', 'pool_timeout']) u.searchParams.delete(key);
  return u.toString();
}

if (import.meta.main) {
  (async () => {
    const dsn = process.env.DATABASE_URL;
    if (!dsn) {
      console.error('[migrate-with-lock] DATABASE_URL is not set');
      process.exit(1);
    }

    const client = new pg.Client(buildPoolConfig(pgDsn(dsn)));
    await client.connect();
    console.log('[migrate-with-lock] Acquiring migration lock...');
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    console.log('[migrate-with-lock] Lock acquired, running migrations...');
    try {
      execFileSync('node', ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
        stdio: 'inherit',
      });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
      await client.end();
      console.log('[migrate-with-lock] Lock released.');
    }
  })().catch((err) => {
    console.error('[migrate-with-lock] Fatal:', err instanceof Error ? err.message || err : err);
    process.exit(1);
  });
}
