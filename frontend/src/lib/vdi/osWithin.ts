import { templateOs, UNKNOWN_OS, type DesktopOs } from "./templateOs"

/** A hung PVE never holds the answer longer than this. */
const OS_TIMEOUT_MS = 4_000

/** templateOs, or unknown when it is too slow. */
export async function osWithin(pool: Parameters<typeof templateOs>[0]): Promise<DesktopOs> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<DesktopOs>(resolve => { timer = setTimeout(() => resolve(UNKNOWN_OS), OS_TIMEOUT_MS) })
  try {
    return await Promise.race([templateOs(pool), timeout])
  } finally {
    clearTimeout(timer)
  }
}
