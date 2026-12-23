// Runs the migration of stored secrets to the active data key (roadmap#311)
// every minute while values are left under another key, then one minute in
// ten, to catch values an older process may still write; at once when the
// active key changes.
import { migrateOnce, UNREADABLE } from './migrate'
import { activeKid } from './state'

const TICK_MS = 60_000
const IDLE_EVERY = 10

let idleTicks = 0
let lastActive: string | undefined

export function resetMigrationTicks(): void {
  idleTicks = 0
  lastActive = undefined
}

export async function migrationTick(): Promise<void> {
  // A new active key (a rotation) leaves every value to move: run at once.
  const active = activeKid()
  if (active !== lastActive) idleTicks = 0
  lastActive = active
  if (idleTicks > 0 && idleTicks % IDLE_EVERY !== 0) {
    idleTicks++
    return
  }
  try {
    const { resealed, remaining } = await migrateOnce()
    const left = Object.entries(remaining).filter(([kid]) => kid !== UNREADABLE).reduce((sum, [, n]) => sum + n, 0)
    if (resealed > 0) console.log(`[keyring] ${resealed} secret(s) moved to the active data key, ${left} left`)
    idleTicks = resealed === 0 && left === 0 ? idleTicks + 1 : 0
  } catch (err) {
    console.error('[keyring] secret migration failed:', (err as Error).message)
  }
}

export function startKeyMigration(): void {
  setInterval(() => void migrationTick(), TICK_MS).unref()
}
