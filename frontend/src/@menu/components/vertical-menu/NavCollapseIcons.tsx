'use client'

// Hook Imports
import useVerticalNav from '../../hooks/useVerticalNav'

// Icon Imports
import CloseIcon from '../../svg/Close'
import RadioCircleIcon from '../../svg/RadioCircle'
import RadioCircleMarkedIcon from '../../svg/RadioCircleMarked'

// Type Imports
import type { HTMLAttributes, KeyboardEvent, ReactNode } from 'react'

interface NavCollapseIconsProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'onClick'> {
  closeIcon?: ReactNode
  lockedIcon?: ReactNode
  unlockedIcon?: ReactNode
  /** Accessible name of the button that closes the drawer below the breakpoint. */
  closeLabel?: string
  /** Accessible name of the button that collapses or expands the menu above the breakpoint. */
  layoutLabel?: string
  onClick?: () => void
  onClose?: () => void
}

// A span with role=button gets no keyboard activation from the browser: Enter and Space are wired here.
const activateOnKey = (action: () => void) => (event: KeyboardEvent<HTMLSpanElement>) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    action()
  }
}

const NavCollapseIcons = (props: NavCollapseIconsProps) => {
  // Props
  const { closeIcon, lockedIcon, unlockedIcon, closeLabel, layoutLabel, onClick, onClose, ...rest } = props

  // Hooks
  const { isCollapsed, collapseVerticalNav, isBreakpointReached, toggleVerticalNav } = useVerticalNav()

  // Handle Lock / Unlock Icon Buttons click
  const handleClick = (action: 'lock' | 'unlock') => {
    // Setup the verticalNav to be locked or unlocked
    const collapse = action === 'lock' ? false : true

    // Tell the verticalNav to lock or unlock
    collapseVerticalNav(collapse)

    // Call onClick function if passed
    onClick && onClick()
  }

  // Handle Close button click
  const handleClose = () => {
    // Close verticalNav using toggle verticalNav function
    toggleVerticalNav(false)

    // Call onClose function if passed
    onClose && onClose()
  }

  const renderButton = (action: () => void, label: string | undefined, icon: ReactNode) => (
    <span
      role='button'
      tabIndex={0}
      aria-label={label}
      style={{ display: 'flex', cursor: 'pointer' }}
      onClick={action}
      onKeyDown={activateOnKey(action)}
      {...rest}
    >
      {icon}
    </span>
  )

  if (isBreakpointReached) return renderButton(handleClose, closeLabel, closeIcon ?? <CloseIcon />)

  return isCollapsed
    ? renderButton(() => handleClick('lock'), layoutLabel, unlockedIcon ?? <RadioCircleIcon />)
    : renderButton(() => handleClick('unlock'), layoutLabel, lockedIcon ?? <RadioCircleMarkedIcon />)
}

export default NavCollapseIcons
