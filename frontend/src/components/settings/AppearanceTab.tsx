'use client'

import { useState, useMemo } from 'react'
import type { ChangeEvent, MouseEvent } from 'react'
import { useTranslations } from 'next-intl'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Collapse,
  Divider,
  FormControl,
  FormControlLabel,
  IconButton,
  InputLabel,
  MenuItem,
  Select,
  Slider,
  Switch,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
  alpha,
  useTheme
} from '@mui/material'

import { useSettings } from '@core/hooks/useSettings'
import { LogoIcon } from '@components/layout/shared/Logo'
import globalThemesConfig, {
  themeCategories,
  densityConfig,
  borderRadiusPresets,
  getGlobalTheme
} from '@configs/globalThemesConfig'
import type { DensityName, GlobalTheme } from '@configs/globalThemesConfig'
import lightBackgroundConfig from '@configs/lightBackgroundConfig'
import { INVENTORY_TAG_STYLE_OPTIONS, DEFAULT_INVENTORY_TAG_STYLE } from '@configs/inventoryTagStyleConfig'
import type { InventoryTagStyle } from '@configs/inventoryTagStyleConfig'
import type { Layout, ThemeMode } from '@configs/themeConfig'
import BasemapCard from '@components/settings/BasemapCard'
import { tagColorFallback } from '@/contexts/TagColorContext'

/* ==================== Theme Preview Card ==================== */

interface ThemePreviewCardProps {
  themeConfig: GlobalTheme
  selected: string
  onSelect: (themeId: string) => void
}

function ThemePreviewCard({ themeConfig, selected, onSelect }: Readonly<ThemePreviewCardProps>) {
  const muiTheme = useTheme()
  const isSelected = selected === themeConfig.id
  const styles = themeConfig.styles

  return (
    <Card
      variant='outlined'
      onClick={() => onSelect(themeConfig.id)}
      sx={{
        cursor: 'pointer',
        position: 'relative',
        transition: 'all 0.25s ease-in-out',
        border: isSelected ? '2px solid' : '1px solid',
        borderColor: isSelected ? 'primary.main' : 'divider',
        backgroundColor: isSelected ? alpha(muiTheme.palette.primary.main, 0.04) : 'background.paper',
        overflow: 'hidden',
        '&:hover': {
          borderColor: 'primary.main',
          transform: 'translateY(-2px)',
          boxShadow: `0 8px 24px ${alpha(muiTheme.palette.primary.main, 0.2)}`
        }
      }}
    >
      {isSelected && (
        <Box sx={{ position: 'absolute', top: 6, right: 6, width: 20, height: 20, borderRadius: '50%', backgroundColor: 'primary.main', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2 }}>
          <i className='ri-check-line' style={{ color: 'var(--mui-palette-primary-contrastText)', fontSize: 12 }} />
        </Box>
      )}

      <Box sx={{ height: 80, background: themeConfig.preview.cardBg, position: 'relative', p: 1, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        <Box sx={{ flex: 1, borderRadius: `${styles.card.borderRadius}px`, background: styles.card.background === 'var(--mui-palette-background-paper)' ? 'rgba(255,255,255,0.1)' : styles.card.background, backdropFilter: styles.card.backdropFilter !== 'none' ? styles.card.backdropFilter : undefined, border: styles.card.border !== 'none' ? styles.card.border : '1px solid rgba(255,255,255,0.1)', boxShadow: styles.card.boxShadow, p: 0.75, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
            <Box sx={{ width: 6, height: 6, borderRadius: '50%', backgroundColor: 'primary.main' }} />
            <Box sx={{ height: 4, flex: 1, backgroundColor: 'rgba(255,255,255,0.3)', borderRadius: 1 }} />
          </Box>
          <Box sx={{ height: 3, width: '80%', backgroundColor: 'rgba(255,255,255,0.15)', borderRadius: 1 }} />
          <Box sx={{ height: 3, width: '60%', backgroundColor: 'rgba(255,255,255,0.15)', borderRadius: 1 }} />
        </Box>

        <Box sx={{ display: 'flex', gap: 0.75 }}>
          <Box sx={{ height: 16, px: 1, borderRadius: `${styles.button.borderRadius}px`, backgroundColor: 'primary.main', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Typography sx={{ fontSize: 7, color: 'primary.contrastText', fontWeight: styles.button.fontWeight, textTransform: styles.button.textTransform }}>Button</Typography>
          </Box>
          <Box sx={{ height: 16, px: 1, borderRadius: `${styles.button.borderRadius}px`, border: 1, borderColor: 'primary.main', display: 'flex', alignItems: 'center' }}>
            <Typography sx={{ fontSize: 7, color: 'primary.main', fontWeight: styles.button.fontWeight, textTransform: styles.button.textTransform }}>Outlined</Typography>
          </Box>
        </Box>
      </Box>

      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Box sx={{ width: 28, height: 28, borderRadius: 1.5, backgroundColor: alpha(themeConfig.preview.accent, 0.15), display: 'flex', alignItems: 'center', justifyContent: 'center', color: themeConfig.preview.accent, flexShrink: 0 }}>
            {themeConfig.icon === 'proxcenter-logo' ? (
              <Box sx={{ color: muiTheme.palette.text.primary, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <LogoIcon size={16} accentColor={themeConfig.preview.accent} />
              </Box>
            ) : (
              <i className={themeConfig.icon} style={{ fontSize: 15 }} />
            )}
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant='body2' sx={{ fontWeight: 600 }} noWrap>{themeConfig.name}</Typography>
          </Box>
        </Box>
      </CardContent>
    </Card>
  )
}

/* ==================== Inventory Tag Style Preview ==================== */

// Two sample tags drawn the way the inventory draws them, so the shape is read
// off the button itself rather than off its label. Sizes are copied from the
// tree rows in inventory/components/VmItem.tsx.
const SAMPLE_TAGS = ['prod', 'web']

function TagStylePreview({ shape }: Readonly<{ shape: InventoryTagStyle }>) {
  const iconFor = shape === 'auto' ? 'ri-server-line' : shape === 'none' ? 'ri-eye-off-line' : null

  return (
    <Box sx={{ height: 18, display: 'flex', alignItems: 'center', gap: 0.5, pointerEvents: 'none' }}>
      {iconFor ? (
        <i className={iconFor} style={{ fontSize: 15, opacity: 0.7 }} />
      ) : (
        SAMPLE_TAGS.map(tag => {
          const bg = tagColorFallback(tag)

          if (shape === 'circle') return <Box key={tag} sx={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: bg }} />

          if (shape === 'dense') return <Box key={tag} sx={{ width: 12, height: 8, backgroundColor: bg }} />

          return (
            <Chip
              key={tag}
              label={tag}
              size='small'
              sx={{ height: 16, fontSize: 9, borderRadius: 0.5, backgroundColor: bg, color: '#fff', fontWeight: 600, '& .MuiChip-label': { px: 0.5 } }}
            />
          )
        })
      )}
    </Box>
  )
}

/* ==================== Main AppearanceTab Component ==================== */

interface FeedbackMessage {
  type: 'success' | 'info'
  text: string
}

// The stored density is a plain string: an unknown one simply has no entry.
const densityByName: Record<string, { descriptionKey: string } | undefined> = densityConfig

export default function AppearanceTab() {
  const theme = useTheme()
  const t = useTranslations()
  const { settings, updateSettings, resetSettings } = useSettings()
  const [message, setMessage] = useState<FeedbackMessage | null>(null)
  const [selectedCategory, setSelectedCategory] = useState('all')
  const [showAdvanced, setShowAdvanced] = useState(false)

  // Filter themes by category
  const filteredThemes = useMemo(() => {
    if (selectedCategory === 'all') return globalThemesConfig
    
return globalThemesConfig.filter(t => t.category === selectedCategory)
  }, [selectedCategory])

  // Get current theme config
  const currentThemeConfig = useMemo(() => {
    return getGlobalTheme(settings.globalTheme || 'default')
  }, [settings.globalTheme])

  const showMessage = (type: FeedbackMessage['type'], text: string) => { setMessage({ type, text }); setTimeout(() => setMessage(null), 3000) }

  // Handlers - all changes are automatically persisted via updateSettings
  const handleModeChange = (e: MouseEvent<HTMLElement>, newMode: ThemeMode | null) => {
    if (newMode !== null) {
      updateSettings({ mode: newMode })
      showMessage('success', t('settings.savedSuccess'))
    }
  }

  const handleGlobalThemeChange = (themeId: string) => {
    updateSettings({ globalTheme: themeId })
    showMessage('success', t('settings.savedSuccess'))
  }

  const handleLayoutChange = (e: MouseEvent<HTMLElement>, newLayout: Layout | null) => {
    if (newLayout !== null) updateSettings({ layout: newLayout })
  }

  const handleSemiDarkChange = (e: ChangeEvent<HTMLInputElement>) => {
    updateSettings({ semiDark: e.target.checked })
  }

  const handleLightBackgroundChange = (bgId: string) => {
    updateSettings({ lightBackground: bgId })
    showMessage('success', t('settings.savedSuccess'))
  }

  const handleDensityChange = (e: MouseEvent<HTMLElement>, newDensity: DensityName | null) => {
    if (newDensity !== null) {
      updateSettings({ density: newDensity })
      showMessage('success', t('settings.savedSuccess'))
    }
  }

  const handleCustomBorderRadiusChange = (e: Event, newValue: number) => {
    updateSettings({ customBorderRadius: newValue })
  }

  const handleBlurIntensityChange = (e: Event, newValue: number) => {
    updateSettings({ blurIntensity: newValue })
  }

  const handleInventoryTagStyleChange = (e: MouseEvent<HTMLElement>, newStyle: InventoryTagStyle | null) => {
    if (newStyle !== null) {
      updateSettings({ inventoryTagStyle: newStyle })
      showMessage('success', t('settings.savedSuccess'))
    }
  }

  const handleReset = () => {
    resetSettings()
    showMessage('info', t('common.reset'))
  }

  const currentDensity = densityByName[settings.density || 'comfortable']

  return (
    <Box>
      <Typography variant='body2' sx={{ opacity: 0.7, mb: 3 }}>
        {t('settings.appearanceDesc')}
      </Typography>

      {message && <Alert severity={message.type} sx={{ mb: 3 }} onClose={() => setMessage(null)}>{message.text}</Alert>}

      {/* Section: Mode d'affichage */}
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-contrast-2-line' style={{ color: theme.palette.primary.main }} />
            {t('settings.displayMode')}
          </Typography>

          <ToggleButtonGroup value={settings.mode} exclusive onChange={handleModeChange} sx={{ mb: 1 }}>
            <ToggleButton value='light' sx={{ px: 3 }}><Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><i className='ri-sun-line' /><span>{t('settings.light')}</span></Box></ToggleButton>
            <ToggleButton value='dark' sx={{ px: 3 }}><Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><i className='ri-moon-line' /><span>{t('settings.dark')}</span></Box></ToggleButton>
            <ToggleButton value='system' sx={{ px: 3 }}><Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><i className='ri-computer-line' /><span>{t('settings.system')}</span></Box></ToggleButton>
          </ToggleButtonGroup>

          <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.systemModeDesc')}</Typography>
        </CardContent>
      </Card>

      {/* Section: Data Refresh */}
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 0.5, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-refresh-line' style={{ color: theme.palette.primary.main }} />
            {t('settings.dataRefresh')}
          </Typography>
          <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mb: 2 }}>{t('settings.dataRefreshDescription')}</Typography>

          <FormControl size='small' sx={{ minWidth: 200 }}>
            <InputLabel>{t('settings.dataRefresh')}</InputLabel>
            <Select
              value={settings.refreshInterval ?? 30}
              label={t('settings.dataRefresh')}
              onChange={(e) => {
                updateSettings({ refreshInterval: e.target.value })
                showMessage('success', t('settings.savedSuccess'))
              }}
            >
              <MenuItem value={5}>5s</MenuItem>
              <MenuItem value={10}>10s</MenuItem>
              <MenuItem value={30}>30s {t('settings.refreshDefault')}</MenuItem>
              <MenuItem value={60}>1 min</MenuItem>
              <MenuItem value={300}>5 min</MenuItem>
              <MenuItem value={0}>{t('settings.refreshOff')}</MenuItem>
            </Select>
          </FormControl>
        </CardContent>
      </Card>

      {/* Section: Tags de l'inventaire */}
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 0.5, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-price-tag-3-line' style={{ color: theme.palette.primary.main }} />
            {t('settings.inventoryTagStyle.title')}
          </Typography>
          <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mb: 2 }}>{t('settings.inventoryTagStyle.desc')}</Typography>

          <ToggleButtonGroup
            value={settings.inventoryTagStyle || DEFAULT_INVENTORY_TAG_STYLE}
            exclusive
            onChange={handleInventoryTagStyleChange}
            sx={{ flexWrap: 'wrap' }}
          >
            {INVENTORY_TAG_STYLE_OPTIONS.map(option => (
              <ToggleButton key={option.id} value={option.id} sx={{ px: 2.5, flexDirection: 'column', gap: 0.75 }}>
                <TagStylePreview shape={option.id} />
                <span>{t(option.labelKey)}</span>
              </ToggleButton>
            ))}
          </ToggleButtonGroup>

          <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mt: 1.5 }}>{t('settings.inventoryTagStyle.autoHint')}</Typography>
        </CardContent>
      </Card>

      {/* Section: Teinte du fond (ProxCenter theme only: the other themes bring their own background) */}
      {(settings.globalTheme || 'default') === 'default' && (
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 0.5, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-drop-line' style={{ color: theme.palette.primary.main }} />
            {t('settings.backgroundTint')}
            <Chip label={t('settings.lightModeOnly')} size='small' sx={{ ml: 1, height: 20, fontSize: 10 }} />
          </Typography>
          <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mb: 2 }}>{t('settings.backgroundTintDesc')}</Typography>

          <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
            {lightBackgroundConfig.map((bg) => {
              const isSelected = (settings.lightBackground || 'neutral') === bg.id

              
return (
                <Box key={bg.id} onClick={() => handleLightBackgroundChange(bg.id)} sx={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.5, p: 1, borderRadius: 2, border: '2px solid', borderColor: isSelected ? 'primary.main' : 'transparent', backgroundColor: isSelected ? alpha(theme.palette.primary.main, 0.04) : 'transparent', transition: 'all 0.2s', '&:hover': { backgroundColor: alpha(theme.palette.primary.main, 0.08) } }}>
                  <Box sx={{ width: 48, height: 48, borderRadius: 2, border: '1px solid', borderColor: 'divider', overflow: 'hidden', position: 'relative', boxShadow: isSelected ? `0 0 0 2px ${theme.palette.primary.main}` : 'none' }}>
                    <Box sx={{ position: 'absolute', inset: 0, backgroundColor: bg.preview.bg }} />
                    <Box sx={{ position: 'absolute', top: 8, left: 6, right: 6, bottom: 4, backgroundColor: bg.preview.card, borderRadius: 0.5, boxShadow: '0 1px 3px rgba(0,0,0,0.1)' }} />
                  </Box>
                  <Typography variant='caption' sx={{ fontWeight: isSelected ? 600 : 400, color: isSelected ? 'primary.main' : 'text.secondary', fontSize: 11 }}>{t(bg.nameKey)}</Typography>
                </Box>
              )
            })}
          </Box>
        </CardContent>
      </Card>
      )}

      {/* Section: Style visuel */}
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 2, flexWrap: 'wrap', gap: 1 }}>
            <Typography variant='subtitle1' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className='ri-palette-line' style={{ color: theme.palette.primary.main }} />
              {t('settings.visualStyle')}
            </Typography>
            <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
              {themeCategories.map((cat) => (
                <Chip key={cat.id} label={t(cat.nameKey)} size='small' variant={selectedCategory === cat.id ? 'filled' : 'outlined'} color={selectedCategory === cat.id ? 'primary' : 'default'} onClick={() => setSelectedCategory(cat.id)} sx={{ cursor: 'pointer' }} />
              ))}
            </Box>
          </Box>

          <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mb: 3 }}>{t('settings.visualStyleDesc')}</Typography>

          <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
            {filteredThemes.map((themeConf) => (
              <Box key={themeConf.id} sx={{ width: 180, flexShrink: 0 }}>
                <ThemePreviewCard themeConfig={themeConf} selected={settings.globalTheme || 'default'} onSelect={handleGlobalThemeChange} />
              </Box>
            ))}
          </Box>
        </CardContent>
      </Card>

      {/* Section: Advanced Customization */}
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }} onClick={() => setShowAdvanced(!showAdvanced)}>
            <Typography variant='subtitle1' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className='ri-settings-4-line' style={{ color: theme.palette.primary.main }} />
              {t('settings.advancedCustomization')}
            </Typography>
            <IconButton size='small'><i className={showAdvanced ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} /></IconButton>
          </Box>

          <Collapse in={showAdvanced}>
            <Box sx={{ mt: 3 }}>
              {/* Taille de police */}
              <Box sx={{ mb: 3 }}>
                <Typography variant='body2' sx={{ fontWeight: 500, mb: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className='ri-font-size' style={{ fontSize: 16 }} />
                  {t('settings.fontSize')}
                </Typography>
                <Box sx={{ px: 1 }}>
                  <Slider 
                    value={settings.fontSize ?? 14} 
                    onChange={(e, v) => updateSettings({ fontSize: v })} 
                    min={12} 
                    max={18} 
                    step={1} 
                    marks={[
                      { value: 12, label: '12' },
                      { value: 14, label: '14' },
                      { value: 16, label: '16' },
                      { value: 18, label: '18' }
                    ]} 
                    valueLabelDisplay='auto' 
                    valueLabelFormat={(v) => `${v}px`} 
                  />
                </Box>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1 }}>
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.fontSizeSmall')}</Typography>
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.fontSizeLarge')}</Typography>
                </Box>
              </Box>

              <Divider sx={{ my: 2 }} />

              {/* UI Scale */}
              <Box sx={{ mb: 3 }}>
                <Typography variant='body2' sx={{ fontWeight: 500, mb: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className='ri-aspect-ratio-line' style={{ fontSize: 16 }} />
                  {t('settings.uiScale')}
                </Typography>
                <Box sx={{ px: 1 }}>
                  <Slider 
                    value={settings.uiScale ?? 100} 
                    onChange={(e, v) => updateSettings({ uiScale: v })} 
                    min={80} 
                    max={120} 
                    step={5} 
                    marks={[
                      { value: 80, label: '80%' },
                      { value: 100, label: '100%' },
                      { value: 120, label: '120%' }
                    ]} 
                    valueLabelDisplay='auto' 
                    valueLabelFormat={(v) => `${v}%`} 
                  />
                </Box>
                <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.uiScaleDesc')}</Typography>
              </Box>

              <Divider sx={{ my: 2 }} />

              {/* Density */}
              <Box sx={{ mb: 3 }}>
                <Typography variant='body2' sx={{ fontWeight: 500, mb: 1.5 }}>{t('settings.interfaceDensity')}</Typography>
                <ToggleButtonGroup value={settings.density || 'comfortable'} exclusive onChange={handleDensityChange} size='small'>
                  {Object.entries(densityConfig).map(([key, config]) => (
                    <ToggleButton key={key} value={key} sx={{ px: 2 }}>
                      <Typography variant='caption' sx={{ fontWeight: 500 }}>{t(config.labelKey)}</Typography>
                    </ToggleButton>
                  ))}
                </ToggleButtonGroup>
                <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mt: 1 }}>{currentDensity && t(currentDensity.descriptionKey)}</Typography>
              </Box>

              <Divider sx={{ my: 2 }} />

              {/* Border radius */}
              <Box sx={{ mb: 3 }}>
                <Typography variant='body2' sx={{ fontWeight: 500, mb: 1.5 }}>{t('settings.borderRadiusGlobal')}</Typography>
                <Box sx={{ px: 1 }}>
                  <Slider 
                    value={settings.customBorderRadius ?? currentThemeConfig.styles.card.borderRadius} 
                    onChange={handleCustomBorderRadiusChange} 
                    min={0} 
                    max={24} 
                    step={1} 
                    marks={borderRadiusPresets.map(p => ({ value: p.value, label: p.value === 0 || p.value === 24 ? `${p.value}px` : '' }))} 
                    valueLabelDisplay='auto' 
                    valueLabelFormat={(v) => `${v}px`} 
                  />
                </Box>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1 }}>
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.borderRadiusSquare')}</Typography>
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.borderRadiusRounded')}</Typography>
                </Box>
              </Box>

              {/* Blur intensity (for Glassmorphism) */}
              {(settings.globalTheme === 'glassmorphism') && (
                <>
                  <Divider sx={{ my: 2 }} />
                  <Box sx={{ mb: 3 }}>
                    {/* component='div': body2 renders a <p>, which cannot legally hold the
                        Chip's <div>. The browser closes the paragraph early and the markup
                        stops matching what the server sent, which React reports as a
                        hydration error. */}
                    <Typography variant='body2' component='div' sx={{ fontWeight: 500, mb: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
                      {t('settings.blurIntensity')}
                      <Chip label='Glassmorphism' size='small' color='info' sx={{ height: 18, fontSize: 10 }} />
                    </Typography>
                    <Box sx={{ px: 1 }}>
                      <Slider 
                        value={settings.blurIntensity ?? 12} 
                        onChange={handleBlurIntensityChange} 
                        min={0} 
                        max={24} 
                        step={1} 
                        marks={[{ value: 0, label: '0' }, { value: 12, label: '12' }, { value: 24, label: '24' }]} 
                        valueLabelDisplay='auto' 
                        valueLabelFormat={(v) => `${v}px`} 
                      />
                    </Box>
                    <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.blurIntensityDesc')}</Typography>
                  </Box>
                </>
              )}
            </Box>
          </Collapse>
        </CardContent>
      </Card>

      {/* Section: Disposition */}
      <Card variant='outlined' sx={{ mb: 3 }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-layout-line' style={{ color: theme.palette.primary.main }} />
            {t('settings.layout')}
          </Typography>

          <Box sx={{ mb: 2 }}>
            <Typography variant='body2' sx={{ mb: 1 }}>{t('settings.sidebarMenu')}</Typography>
            <ToggleButtonGroup value={settings.layout} exclusive onChange={handleLayoutChange} size='small'>
              <ToggleButton value='vertical'><Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}><i className='ri-layout-left-line' /><span>{t('settings.expanded')}</span></Box></ToggleButton>
              <ToggleButton value='collapsed'><Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}><i className='ri-layout-left-2-line' /><span>{t('settings.collapsed')}</span></Box></ToggleButton>
              <ToggleButton value='horizontal'><Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}><i className='ri-layout-top-line' /><span>{t('settings.horizontal')}</span></Box></ToggleButton>
            </ToggleButtonGroup>
          </Box>

          <FormControlLabel control={<Switch checked={settings.semiDark || false} onChange={handleSemiDarkChange} />} label={<Box><Typography variant='body2'>{t('settings.semiDarkMenu')}</Typography><Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.semiDarkMenuDesc')}</Typography></Box>} />
        </CardContent>
      </Card>

      {/* Section: Fond de carte (issue #960) */}
      <BasemapCard />

      {/* Reset */}
      <Card variant='outlined'>
        <CardContent sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Box>
            <Typography variant='body2' sx={{ fontWeight: 500 }}>{t('settings.resetSettings')}</Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('settings.resetSettingsDesc')}</Typography>
          </Box>
          <Button variant='outlined' color='error' size='small' startIcon={<i className='ri-refresh-line' />} onClick={handleReset}>{t('common.reset')}</Button>
        </CardContent>
      </Card>
    </Box>
  )
}
