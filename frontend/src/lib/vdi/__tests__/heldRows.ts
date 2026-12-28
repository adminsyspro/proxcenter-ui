/**
 * Two transactions held in place in the test database (roadmap#285), so that what they
 * do to each other is seen every time. Its caller mocks '@/lib/db/prisma' first.
 */
import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'

/** Resolves once `n` queries wait for the transaction of the backend `pid`, or for one that does. */
export async function waitingFor(pid: number, n: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [{ waiters }] = await prismaTest.$queryRaw<{ waiters: number }[]>`
      WITH RECURSIVE w AS (
        SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
        UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid))
      ) SELECT count(*)::int AS waiters FROM w`
    if (waiters >= n) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`no ${n} queries waiting`)
}

/**
 * Runs `end`, which takes the server `desktopId` of the pool p1 away, while an opening on
 * it has marked the place of its account and is about to write its session. Both then go
 * on; answers how each one ended.
 */
export async function endDuringOpening(serverAccount: { id: string; sid: string }, desktopId: string, end: () => Promise<unknown>) {
  const { openServerSessionRow } = await import('../sessionState')
  const both: Promise<unknown>[] = []
  await prismaTest.$transaction(async tx => {
    // No session can be written, any can be read.
    await tx.$executeRawUnsafe(`LOCK TABLE "${testSchema}"."vdi_sessions" IN SHARE MODE`)
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    const run = async (work: () => Promise<unknown>) => {
      const done = work()
      done.catch(() => {})
      both.push(done)
      await waitingFor(pid, both.length)
    }
    await run(() => openServerSessionRow({ poolId: 'p1', sid: serverAccount.sid, vdiUserId: 'alice' }, { id: 'opened', desktopId, vdiUserId: 'alice', protocol: 'rdp', serverAccountId: serverAccount.id }, () => true))
    await run(end)
  }, { timeout: 15_000 })
  return (await Promise.allSettled(both)).map(r => (r.status === 'fulfilled' ? 'done' : String(r.reason)))
}
