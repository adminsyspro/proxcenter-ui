// Component Imports
import LayoutNavbar from '@layouts/components/vertical/Navbar'
import NavbarContent from './NavbarContent'
import NavDrawerToggle from './NavDrawerToggle'

const Navbar = () => {
  return (
    <LayoutNavbar>
      <NavDrawerToggle />
      <NavbarContent />
    </LayoutNavbar>
  )
}

export default Navbar
