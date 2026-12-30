'use client'

// React Imports
import { isValidElement } from 'react'
import type { ReactNode } from 'react'

// MUI Imports
import Chip from '@mui/material/Chip'
import type { ChipProps } from '@mui/material/Chip'

// Type Imports
import type { MenuAdornment, MenuDataItem } from '@menu/types'
import { useMenuAccess } from '@/hooks/useMenuAccess'
import { menuEntryVisible } from '@/lib/menu/access'

// Component Imports
import { SubMenu as HorizontalSubMenu, MenuItem as HorizontalMenuItem } from '@menu/horizontal-menu'
import { SubMenu as VerticalSubMenu, MenuItem as VerticalMenuItem, MenuSection } from '@menu/vertical-menu'

const isChip = (value: MenuAdornment): value is ChipProps & { label: ReactNode } =>
  typeof value === 'object' && value !== null && !isValidElement(value) && 'label' in value && Boolean(value.label)

// A chip description becomes a Chip; anything else is rendered as given.
const renderAdornment = (value: MenuAdornment): ReactNode =>
  isChip(value) ? <Chip size='small' {...value} /> : value

// Generate a menu from the menu data array
export const GenerateVerticalMenu = ({ menuData }: { menuData: MenuDataItem[] }) => {
  const access = useMenuAccess()
  const { hasAnyPermission } = access
  // Fail closed: nothing shows before the rights are known (menuEntryVisible).
  const canView = (item: MenuDataItem) => menuEntryVisible(item, access)

  // Fonction pour filtrer les enfants accessibles (RBAC + licence)
  const filterChildren = (children?: MenuDataItem[]) => {
    if (!children) return []

    return children.filter(child => canView(child))
  }

  const renderMenuItems = (data: MenuDataItem[]): ReactNode[] => {
    return data.map((item, index) => {
      const menuSectionItem = item
      const subMenuItem = item
      const menuItem = item

      // Check if the current item is a section
      if (menuSectionItem.isSection) {
        const { children, isSection, icon, permissions, requiredFeature, prefix, suffix, ...rest } = menuSectionItem

        // Filtrer les enfants accessibles
        const filteredChildren = filterChildren(children)

        // Ne pas afficher la section si elle n'a pas d'enfants accessibles
        if (filteredChildren.length === 0) return null

        // Vérifier aussi les permissions de la section elle-même
        if (permissions && permissions.length > 0 && !hasAnyPermission(permissions)) {
          return null
        }

        const SectionIcon = icon ? <i className={icon} /> : null

        return (
          <MenuSection
            key={index}
            prefix={renderAdornment(prefix)}
            suffix={renderAdornment(suffix)}
            {...rest}
            {...(SectionIcon && { icon: SectionIcon })}
          >
            {renderMenuItems(filteredChildren)}
          </MenuSection>
        )
      }

      // Droits, tenant, vDC et licence (menuEntryVisible)
      if (!canView(item)) return null

      // Check if the current item is a sub menu
      if (subMenuItem.children) {
        const { children, icon, prefix, suffix, permissions, requiredFeature, ...rest } = subMenuItem

        // Filtrer les enfants accessibles
        const filteredChildren = filterChildren(children)

        // Ne pas afficher le sous-menu s'il n'a pas d'enfants accessibles
        if (filteredChildren.length === 0) return null

        const Icon = icon ? <i className={icon} /> : null
        const subMenuPrefix = renderAdornment(prefix)
        const subMenuSuffix = renderAdornment(suffix)

        return (
          <VerticalSubMenu
            key={index}
            prefix={subMenuPrefix}
            suffix={subMenuSuffix}
            {...rest}
            {...(Icon && { icon: Icon })}
          >
            {renderMenuItems(filteredChildren)}
          </VerticalSubMenu>
        )
      }

      // If the current item is neither a section nor a sub menu, return a MenuItem component
      const { label, icon, prefix, suffix, permissions, requiredFeature, requires, orElse, ...rest } = menuItem

      const Icon = icon ? <i className={icon} /> : null
      const menuItemPrefix = renderAdornment(prefix)
      const menuItemSuffix = renderAdornment(suffix)

      return (
        <VerticalMenuItem
          // By its address: the rank of an entry moves when another one appears, and its highlight would stay behind.
          key={menuItem.href ?? index}
          prefix={menuItemPrefix}
          suffix={menuItemSuffix}
          {...rest}
          {...(Icon && { icon: Icon })}
        >
          {label}
        </VerticalMenuItem>
      )
    }).filter(Boolean) // Filtrer les null
  }

  return <>{renderMenuItems(menuData)}</>
}

// Generate a menu from the menu data array
export const GenerateHorizontalMenu = ({ menuData }: { menuData: MenuDataItem[] }) => {
  const access = useMenuAccess()
  const { hasAnyPermission } = access
  // Fail closed: nothing shows before the rights are known (menuEntryVisible).
  const canView = (item: MenuDataItem) => menuEntryVisible(item, access)

  const filterChildren = (children?: MenuDataItem[]) => {
    if (!children) return []

    return children.filter(child => canView(child))
  }

  const renderMenuItems = (data: MenuDataItem[]): ReactNode[] => {
    return data.map((item, index) => {
      const subMenuItem = item
      const menuItem = item

      // Vérifier les permissions
      if (!canView(item)) return null

      // Check if the current item is a sub menu
      if (subMenuItem.children) {
        const { children, icon, prefix, suffix, permissions, requiredFeature, ...rest } = subMenuItem

        const filteredChildren = filterChildren(children)

        if (filteredChildren.length === 0) return null

        const Icon = icon ? <i className={icon} /> : null
        const subMenuPrefix = renderAdornment(prefix)
        const subMenuSuffix = renderAdornment(suffix)

        return (
          <HorizontalSubMenu
            key={index}
            prefix={subMenuPrefix}
            suffix={subMenuSuffix}
            {...rest}
            {...(Icon && { icon: Icon })}
          >
            {renderMenuItems(filteredChildren)}
          </HorizontalSubMenu>
        )
      }

      // If the current item is not a sub menu, return a MenuItem component
      const { label, icon, prefix, suffix, permissions, requiredFeature, requires, orElse, ...rest } = menuItem

      const Icon = icon ? <i className={icon} /> : null
      const menuItemPrefix = renderAdornment(prefix)
      const menuItemSuffix = renderAdornment(suffix)

      return (
        <HorizontalMenuItem
          // By its address: the rank of an entry moves when another one appears, and its highlight would stay behind.
          key={menuItem.href ?? index}
          prefix={menuItemPrefix}
          suffix={menuItemSuffix}
          {...rest}
          {...(Icon && { icon: Icon })}
        >
          {label}
        </HorizontalMenuItem>
      )
    }).filter(Boolean)
  }

  return <>{renderMenuItems(menuData)}</>
}
