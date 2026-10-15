'use client'

import Box from '@mui/material/Box'

// Same palette as the dashboard's Guests per Node widget, so a guest reads the
// same in every list of the product.
const GUEST_STATUS_COLORS: Record<string, string> = { running: '#4caf50', stopped: '#f44336', paused: '#ff9800', suspended: '#ff9800' }

export const guestStatusColor = (status?: string) => GUEST_STATUS_COLORS[status || ''] || '#616161'

/** The type icon of a guest, for a row that draws its own dot (a replication state rather than a power state). */
export const guestIconClass = (type?: string) => (type === 'lxc' ? 'ri-instance-line' : 'ri-computer-line')

/** How PVE names a guest that has no name: "CT 101" for a container, "VM 100" otherwise. */
export const guestFallbackName = (type: string | undefined, vmid: number) => `${type === 'lxc' ? 'CT' : 'VM'} ${vmid}`

/** Guest glyph: type icon with the status dot, as in every guest list of the product. */
export const GuestGlyph = ({ type, status, dotBorder }: Readonly<{ type?: string; status?: string; dotBorder: string }>) => (
  <Box sx={{ position: 'relative', width: 16, height: 16, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    <i className={guestIconClass(type)} style={{ fontSize: '0.9286rem', opacity: 0.8 }} />
    <Box sx={{ position: 'absolute', bottom: -1, right: -2, width: 6, height: 6, borderRadius: '50%', bgcolor: guestStatusColor(status), border: `1px solid ${dotBorder}` }} />
  </Box>
)
