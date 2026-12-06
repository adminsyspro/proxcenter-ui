/**
 * Slots of the Kubernetes side panels (resource, application, Helm release,
 * GitOps object, vulnerability report). The page behind keeps its own colours:
 * the backdrop still closes the panel on a click outside but is not drawn, and
 * a divider line sets the panel off instead.
 */
export function sidePanelSlots(width: number, paper: Record<string, unknown> = {}) {
  return {
    backdrop: { invisible: true },
    paper: {
      ...paper,
      sx: {
        width, maxWidth: '100vw', p: 2, height: 'calc(100% - var(--taskbar-height, 0px))',
        borderLeft: '1px solid', borderColor: 'divider',
      },
    },
  }
}

/**
 * A row of buttons in a side panel: they share the whole width, each at least
 * as wide as its label, and wrap to a new line when the panel is too narrow.
 */
export const SIDE_PANEL_ACTIONS = {
  display: 'flex', gap: 1, flexWrap: 'wrap',
  '& > .MuiButton-root': { flex: '1 1 0', minWidth: 'max-content' },
} as const

/**
 * A tall dialog stays above the task bar: its container ends where the bar
 * begins, so the paper (centred, capped to the container) never slides under it.
 */
export const ABOVE_TASKBAR_DIALOG = {
  '& .MuiDialog-container': { height: 'calc(100% - var(--taskbar-height, 0px))' },
} as const

/**
 * DialogContent that hosts a chart sheet: the sheet scrolls its own body and
 * keeps its buttons in view, so the content itself does not scroll.
 */
export const SHEET_HOST_SX = { display: 'flex', flexDirection: 'column', overflow: 'hidden' } as const
