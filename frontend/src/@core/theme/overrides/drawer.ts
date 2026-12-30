import type { Skin } from '@configs/themeConfig'
import type { ThemeComponents } from '../types'

const drawer = (skin: Skin): ThemeComponents => ({
  MuiDrawer: {
    defaultProps: {
      ...(skin === 'bordered' && {
        slotProps: {
          paper: {
            elevation: 0
          }
        }
      })
    },
    styleOverrides: {
      paper: {
        ...(skin !== 'bordered' && {
          boxShadow: 'var(--mui-customShadows-lg)'
        })
      }
    }
  }
})

export default drawer
