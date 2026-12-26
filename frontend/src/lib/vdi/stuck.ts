// Desktops being deleted whose VM is gone and whose computer the domain still has
// (roadmap#285). Apart from what speaks to a directory: the lists read it too.
import type { Prisma, VdiDesktop } from "@prisma/client"

/** What `leaveDomain` writes in such a desktop, and nobody else in one being deleted. An administrator may forget it (forgetComputers.ts). */
export const WAITS_FOR_DIRECTORY = ["ad_unreachable", "ad_refused"]

/** Those whose computer could not be removed at the last try. */
export const STUCK = { state: "deleting", error: { in: WAITS_FOR_DIRECTORY } } satisfies Prisma.VdiDesktopWhereInput

export const isStuck = (d: Pick<VdiDesktop, "state" | "error">) => d.state === STUCK.state && WAITS_FOR_DIRECTORY.includes(d.error ?? "")
