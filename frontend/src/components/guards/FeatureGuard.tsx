'use client'

import { ReactNode } from 'react'
import { Box, Card, CardContent, Typography, Chip } from '@mui/material'
import { useTranslations } from 'next-intl'

import { useLicense } from '@/contexts/LicenseContext'
import { optionDisplayName } from '@/lib/license/features'

interface FeatureGuardProps {
  children: ReactNode
  feature: string
  featureName?: string
  /** The add-on's own mark in place of the puzzle (the Kubernetes logo). */
  icon?: ReactNode
  /**
   * 'page' (default): the framed upsell of a settings page. 'panel': the
   * sober upsell that fills a content panel (the inventory's Kubernetes
   * entry), drawn with the theme's surfaces and divider.
   */
  variant?: 'page' | 'panel'
}

/**
 * Guard component that checks if an add-on option capability is granted by
 * the current license. If not, displays an add-on upsell prompt instead of
 * the children. Unlike EnterpriseGuard, this never claims the feature
 * "requires Enterprise" — add-on options are purchased separately on top of
 * an existing Enterprise license.
 */
export default function FeatureGuard({
  children,
  feature,
  featureName,
  icon,
  variant = 'page'
}: Readonly<FeatureGuardProps>) {
  const { hasFeature, loading } = useLicense()
  const t = useTranslations()

  // Show loading state while checking license
  if (loading) {
    return (
      <Box sx={{
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        minHeight: '50vh'
      }}>
        <Box sx={{ textAlign: 'center' }}>
          <i className='ri-loader-4-line ri-spin' style={{ fontSize: 32, opacity: 0.5 }} />
          <Typography variant='body2' sx={{ mt: 1, opacity: 0.5 }}>
            {t('common.loading')}
          </Typography>
        </Box>
      </Box>
    )
  }

  // If the add-on option is granted, render children
  if (hasFeature(feature)) {
    return <>{children}</>
  }

  const name = featureName || optionDisplayName(feature)

  if (variant === 'panel') {
    return <AddonPanelUpsell name={name} icon={icon} />
  }

  // Add-on option not available - show add-on upsell prompt
  return (
    <Box sx={{
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      minHeight: 'calc(100vh - 200px)',
      p: 3
    }}>
      <Card
        variant='outlined'
        sx={{
          maxWidth: 500,
          textAlign: 'center',
          borderColor: 'warning.main',
          borderWidth: 2
        }}
      >
        <CardContent sx={{ p: 4 }}>
          <Box sx={{
            width: 80,
            height: 80,
            borderRadius: '50%',
            bgcolor: 'primary.lighter',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            mx: 'auto',
            mb: 3
          }}>
            {icon ?? (
              <i
                className='ri-puzzle-line'
                style={{
                  fontSize: 40,
                  color: 'var(--mui-palette-primary-main)'
                }}
              />
            )}
          </Box>

          <Chip
            label={t('license.addonChip')}
            color='primary'
            size='small'
            sx={{ mb: 2, fontWeight: 700 }}
          />

          <Typography variant='h5' sx={{ fontWeight: 700, mb: 1 }}>
            {t('license.optionRestricted')}
          </Typography>

          <Typography variant='body1' sx={{ opacity: 0.7, mb: 3 }}>
            {t('license.featureRequiresOption', { feature: name })}
          </Typography>

          <Box sx={{
            bgcolor: 'action.hover',
            borderRadius: 2,
            p: 2
          }}>
            <Typography variant='body2' sx={{ opacity: 0.8 }}>
              {t('license.optionUpgradeDescription')}
            </Typography>
          </Box>
        </CardContent>
      </Card>
    </Box>
  )
}

/**
 * The add-on upsell inside a content panel: centred both ways in the room it
 * has, on the theme's paper with a divider border (no warning frame), the
 * add-on's mark on top and the add-on chip kept neutral.
 */
function AddonPanelUpsell({ name, icon }: Readonly<{ name: string; icon?: ReactNode }>) {
  const t = useTranslations()

  return (
    <Box
      data-testid='addon-panel-upsell'
      sx={{ flex: 1, width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', p: 3 }}
    >
      <Box
        sx={{
          maxWidth: 520,
          width: '100%',
          textAlign: 'center',
          bgcolor: 'background.paper',
          border: '1px solid',
          borderColor: 'divider',
          borderRadius: 2,
          px: 4,
          py: 4.5
        }}
      >
        <Box sx={{ display: 'flex', justifyContent: 'center', mb: 2.5 }}>
          {icon ?? <i className='ri-puzzle-line' style={{ fontSize: 48, opacity: 0.7 }} />}
        </Box>

        <Chip
          label={t('license.addonChip')}
          icon={<i className='ri-puzzle-line' style={{ fontSize: 14 }} />}
          variant='outlined'
          size='small'
          sx={{ mb: 1.5, fontWeight: 600 }}
        />

        <Typography variant='h6' sx={{ fontWeight: 700, mb: 0.75, fontSize: '1.125rem' }}>
          {t('license.optionRestricted')}
        </Typography>

        <Typography variant='body2' sx={{ color: 'text.secondary', mb: 2.5 }}>
          {t('license.featureRequiresOption', { feature: name })}
        </Typography>

        <Box sx={{ bgcolor: 'action.hover', borderRadius: 1.5, px: 2, py: 1.5 }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>
            {t('license.optionUpgradeDescription')}
          </Typography>
        </Box>
      </Box>
    </Box>
  )
}
