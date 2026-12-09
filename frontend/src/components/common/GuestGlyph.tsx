'use client'

// The guest glyph itself lives in ui/glyphs; this module adds what the guest
// lists that draw their own row need on top of it.
export { GuestGlyph, guestStatusColor } from '@/components/ui/glyphs'

/** The type icon of a guest, for a row that draws its own dot (a replication state rather than a power state). */
export const guestIconClass = (type?: string) => (type === 'lxc' ? 'ri-instance-line' : 'ri-computer-line')

/** How PVE names a guest that has no name: "CT 101" for a container, "VM 100" otherwise. */
export const guestFallbackName = (type: string | undefined, vmid: number) => `${type === 'lxc' ? 'CT' : 'VM'} ${vmid}`
