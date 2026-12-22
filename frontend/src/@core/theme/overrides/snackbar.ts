import type { Skin } from '@configs/themeConfig'
import type { ThemeComponents } from '../types'

const snackbar = (skin: Skin): ThemeComponents => ({
  MuiSnackbarContent: {
    styleOverrides: {
      root: ({ theme }) => ({
        padding: theme.spacing(0, 4),
        backgroundColor: theme.palette.mode === 'light' ? '#323232' : undefined,
        color: theme.palette.mode === 'light' ? '#fff' : undefined,
        ...(skin !== 'bordered'
          ? {
              boxShadow: 'var(--mui-customShadows-xs)'
            }
          : {
              boxShadow: 'none'
            }),
        '& .MuiSnackbarContent-message': {
          paddingBlock: theme.spacing(3)
        }
      })
    }
  },
  MuiSnackbar: {
    styleOverrides: {
      root: ({ theme }) => ({
        '& .MuiAlert-root': {
          color: '#fff !important',
          '& .MuiAlert-icon': {
            color: '#fff !important',
            backgroundColor: 'transparent !important',
            boxShadow: 'none !important',
          },
          '& .MuiAlert-icon svg': { fill: '#fff !important' },
          '& .MuiAlert-icon i': { color: '#fff !important' },
          '& .MuiAlert-action .MuiIconButton-root': { color: '#fff !important' },
        },
        '& .MuiAlert-standard, & .MuiAlert-filled': {
          backgroundImage: 'none',
          '&.MuiAlert-colorSuccess': {
            backgroundColor: theme.palette.mode === 'light' ? '#2e7d32' : 'var(--mui-palette-success-main)',
          },
          '&.MuiAlert-colorError': {
            backgroundColor: theme.palette.mode === 'light' ? '#c62828' : 'var(--mui-palette-error-main)',
          },
          '&.MuiAlert-colorWarning': {
            backgroundColor: theme.palette.mode === 'light' ? '#e65100' : 'var(--mui-palette-warning-main)',
          },
          '&.MuiAlert-colorInfo': {
            backgroundColor: theme.palette.mode === 'light' ? '#1565c0' : 'var(--mui-palette-info-main)',
          }
        }
      })
    }
  }
})

export default snackbar
