'use client'

// React Imports
import { useEffect, useRef } from 'react'

// Next Imports
import { usePathname } from 'next/navigation'

// MUI Imports
import IconButton from '@mui/material/IconButton'

// Third-party Imports
import { useTranslations } from 'next-intl'

// Hook Imports
import useMediaQuery from '@menu/hooks/useMediaQuery'
import useVerticalNav from '@menu/hooks/useVerticalNav'

// Config Imports
import { defaultBreakpoints } from '@menu/defaultConfigs'

/** Id of the vertical menu, the element this button controls. */
export const VERTICAL_NAV_ID = 'layout-vertical-nav'

const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** True below the width at which the vertical menu leaves the screen (the `lg` breakpoint of VerticalNav). */
export const useVerticalNavBelowBreakpoint = () => useMediaQuery(defaultBreakpoints.lg)

/**
 * Menu button of the vertical layout. Below the breakpoint the side menu sits off screen as a drawer:
 * this button opens it, moves the focus into it, closes it on Escape and after a page change,
 * and takes the focus back when it closes.
 */
const NavDrawerToggle = () => {
  const t = useTranslations()
  const pathname = usePathname()
  const belowBreakpoint = useVerticalNavBelowBreakpoint()
  const { isToggled, toggleVerticalNav } = useVerticalNav()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const wasToggled = useRef(false)
  const open = Boolean(isToggled) && belowBreakpoint

  // A drawer left open above the breakpoint (hidden layout, where the menu unmounts) must not reopen later.
  useEffect(() => {
    if (!belowBreakpoint && isToggled) toggleVerticalNav(false)
  }, [belowBreakpoint, isToggled, toggleVerticalNav])

  // Close after a page change.
  const lastPathname = useRef(pathname)

  useEffect(() => {
    if (pathname === lastPathname.current) return
    lastPathname.current = pathname
    toggleVerticalNav(false)
  }, [pathname, toggleVerticalNav])

  // Focus into the drawer when it opens, back to the button when it closes from inside or from the backdrop.
  useEffect(() => {
    if (open && !wasToggled.current) {
      document.getElementById(VERTICAL_NAV_ID)?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
    } else if (!open && wasToggled.current) {
      const active = document.activeElement
      const nav = document.getElementById(VERTICAL_NAV_ID)

      if (!active || active === document.body || nav?.contains(active)) buttonRef.current?.focus()
    }

    wasToggled.current = open
  }, [open])

  // Escape closes the open drawer.
  useEffect(() => {
    if (!open) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') toggleVerticalNav(false)
    }

    document.addEventListener('keydown', onKeyDown)

    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, toggleVerticalNav])

  if (!belowBreakpoint) return null

  return (
    <IconButton
      ref={buttonRef}
      onClick={() => toggleVerticalNav(!open)}
      aria-label={t(open ? 'navbar.closeNavigation' : 'navbar.openNavigation')}
      aria-controls={VERTICAL_NAV_ID}
      aria-expanded={open}
      sx={{ alignSelf: 'center', flexShrink: 0, width: 44, height: 44, ml: 1, color: 'text.secondary' }}
    >
      <i className='ri-menu-line' style={{ fontSize: 22 }} />
    </IconButton>
  )
}

export default NavDrawerToggle
