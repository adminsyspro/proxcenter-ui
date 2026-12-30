'use client'

import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Paper,
  Skeleton,
  Stack,
  Typography,
  useTheme,
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'

import type { GreenMetrics } from '../types'
import { COLORS } from '../constants'
import {
  EnergySavingsLeafIcon, ElectricBoltIcon, Co2Icon, ParkIcon,
  DirectionsCarIcon, MoneyIcon, BoltIcon, CloudIcon,
} from './icons'

const CURRENCY_SYMBOLS: Record<string, string> = {
  EUR: '€', USD: '$', GBP: '£', CHF: 'CHF', CAD: 'CA$', AUD: 'A$',
  JPY: '¥', CNY: '¥', SEK: 'kr', NOK: 'kr', DKK: 'kr', PLN: 'zł',
  CZK: 'Kč', HUF: 'Ft', RON: 'lei', BGN: 'лв', HRK: 'kn',
  BRL: 'R$', INR: '₹', KRW: '₩', TRY: '₺', ZAR: 'R', MXN: 'MX$',
}

function getCurrencySymbol(code: string): string {
  return CURRENCY_SYMBOLS[code] || code
}

export default function GreenMetricsCard({ green, greenConfigured = true, loading }: { green: GreenMetrics | null; greenConfigured?: boolean; loading?: boolean }) {
  const theme = useTheme()
  const t = useTranslations()
  const router = useRouter()

  const greenColor = '#22c55e'

  if (!greenConfigured && !loading) {
    return (
      <Card sx={{ background: `linear-gradient(135deg, ${alpha(greenColor, 0.05)} 0%, ${alpha(theme.palette.background.paper, 0.98)} 100%)`, border: '1px solid', borderColor: alpha(greenColor, 0.2) }}>
        <CardContent sx={{ p: 4, textAlign: 'center' }}>
          <Box sx={{ p: 1.5, borderRadius: 3, bgcolor: alpha(greenColor, 0.1), color: greenColor, display: 'inline-flex', mb: 2 }}>
            <EnergySavingsLeafIcon sx={{ fontSize: 32 }} />
          </Box>
          <Typography variant="h6" sx={{ fontWeight: 700, mb: 1 }}>{t('resources.greenNotConfiguredTitle')}</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary', mb: 3, maxWidth: 480, mx: 'auto' }}>
            {t('resources.greenNotConfiguredDesc')}
          </Typography>
          <Button
            variant="contained"
            startIcon={<i className="ri-settings-3-line" style={{ fontSize: 18 }} />}
            onClick={() => router.push('/settings?tab=green')}
            sx={{ bgcolor: greenColor, '&:hover': { bgcolor: alpha(greenColor, 0.85) } }}
          >
            {t('resources.configureGreenIt')}
          </Button>
        </CardContent>
      </Card>
    )
  }

  if (loading || !green) {
    return (
      <Card sx={{ background: `linear-gradient(135deg, ${alpha(greenColor, 0.08)} 0%, ${alpha(theme.palette.background.paper, 0.98)} 100%)`, border: '1px solid', borderColor: alpha(greenColor, 0.2) }}>
        <CardContent sx={{ p: 3 }}>
          <Skeleton variant="text" width="40%" height={32} sx={{ mb: 2 }} />
          <Stack direction="row" spacing={2}>
            {[1, 2, 3, 4].map(i => <Skeleton key={i} variant="rectangular" width="25%" height={120} sx={{ borderRadius: 2 }} />)}
          </Stack>
        </CardContent>
      </Card>
    )
  }

  const scoreColor = green.efficiency.score >= 70 ? greenColor : green.efficiency.score >= 50 ? COLORS.warning : COLORS.error

  return (
    <Card sx={{ background: `linear-gradient(135deg, ${alpha(greenColor, 0.05)} 0%, ${alpha(theme.palette.background.paper, 0.98)} 50%, ${alpha(greenColor, 0.02)} 100%)`, border: '1px solid', borderColor: alpha(greenColor, 0.25), overflow: 'hidden', position: 'relative' }}>
      <Box sx={{ position: 'absolute', top: -30, right: -30, width: 150, height: 150, borderRadius: '50%', background: `radial-gradient(circle, ${alpha(greenColor, 0.08)} 0%, transparent 70%)`, pointerEvents: 'none' }} />
      <CardContent sx={{ p: 3, position: 'relative' }}>
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', mb: 2.5 }}>
          <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1.5}>
            <Box sx={{ p: 1, borderRadius: 2, bgcolor: alpha(greenColor, 0.1), color: greenColor, display: 'flex' }}><EnergySavingsLeafIcon /></Box>
            <Box>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>{t('resources.environmentalImpact')}</Typography>
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                {green.power.measuredNodes
                  ? t('resources.greenMeasuredNodes', { measured: green.power.measuredNodes, total: green.power.totalNodes ?? green.power.measuredNodes })
                  : t('resources.estimationsBasedOnInfra')}
              </Typography>
            </Box>
          </Stack>
          <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1}>
            <Box sx={{ position: 'relative', display: 'inline-flex' }}>
              <CircularProgress variant="determinate" value={100} size={56} thickness={4} sx={{ color: alpha(scoreColor, 0.15) }} />
              <CircularProgress variant="determinate" value={green.efficiency.score} size={56} thickness={4} sx={{ color: scoreColor, position: 'absolute', left: 0 }} />
              <Box sx={{ top: 0, left: 0, bottom: 0, right: 0, position: 'absolute', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Typography variant="body2" sx={{ fontWeight: 800, color: scoreColor }}>{green.efficiency.score}</Typography>
              </Box>
            </Box>
            <Box>
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', lineHeight: 1.2 }}>{t('resources.greenScoreLabel')}</Typography>
              <Typography variant="caption" sx={{ fontWeight: 700, color: scoreColor }}>{t('resources.greenLabel')}</Typography>
            </Box>
          </Stack>
        </Stack>

        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
          <Paper sx={{ flex: 1, p: 2, bgcolor: alpha(COLORS.warning, 0.04), border: '1px solid', borderColor: alpha(COLORS.warning, 0.15), borderRadius: 2 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
              <ElectricBoltIcon sx={{ fontSize: 18, color: COLORS.warning }} />
              <Typography variant="caption" sx={{ fontWeight: 600, color: 'text.secondary' }}>{t('resources.consumption')}</Typography>
            </Stack>
            <Typography variant="h5" sx={{ fontWeight: 800, color: COLORS.warning }}>{green.power.current.toLocaleString()} W</Typography>
            <Stack direction="row" spacing={2} sx={{ mt: 1 }}>
              <Box>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.monthly')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{green.power.monthly.toLocaleString()} kWh</Typography>
              </Box>
              <Box>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.yearly')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{green.power.yearly.toLocaleString()} kWh</Typography>
              </Box>
            </Stack>
          </Paper>

          <Paper sx={{ flex: 1, p: 2, bgcolor: alpha('#64748b', 0.04), border: '1px solid', borderColor: alpha('#64748b', 0.15), borderRadius: 2 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
              <Co2Icon sx={{ fontSize: 18, color: '#64748b' }} />
              <Typography variant="caption" sx={{ fontWeight: 600, color: 'text.secondary' }}>{t('resources.co2Emissions')}</Typography>
            </Stack>
            <Typography variant="h5" sx={{ fontWeight: 800, color: '#64748b' }}>{green.co2.yearly.toLocaleString()} kg/{t('resources.year')}</Typography>
            <Stack direction="row" spacing={2} sx={{ mt: 1 }}>
              <Box>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.perDay')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{green.co2.daily} kg</Typography>
              </Box>
              <Box>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.factor')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{green.co2.factor} kg/kWh</Typography>
              </Box>
            </Stack>
          </Paper>

          <Paper sx={{ flex: 1, p: 2, bgcolor: alpha(greenColor, 0.04), border: '1px solid', borderColor: alpha(greenColor, 0.15), borderRadius: 2 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
              <ParkIcon sx={{ fontSize: 18, color: greenColor }} />
              <Typography variant="caption" sx={{ fontWeight: 600, color: 'text.secondary' }}>{t('resources.equivalentsPerYear')}</Typography>
            </Stack>
            <Stack spacing={1}>
              <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1}>
                <DirectionsCarIcon sx={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2"><strong>{green.co2.equivalentKmCar.toLocaleString()}</strong> {t('resources.kmByCar')}</Typography>
              </Stack>
              <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1}>
                <ParkIcon sx={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2"><strong>{green.co2.equivalentTrees}</strong> {t('resources.treesToCompensate')}</Typography>
              </Stack>
            </Stack>
          </Paper>

          <Paper sx={{ flex: 1, p: 2, bgcolor: alpha(COLORS.info, 0.04), border: '1px solid', borderColor: alpha(COLORS.info, 0.15), borderRadius: 2 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
              <MoneyIcon currency={green.cost.currency} sx={{ fontSize: 18, color: COLORS.info }} />
              <Typography variant="caption" sx={{ fontWeight: 600, color: 'text.secondary' }}>{t('resources.energyCost')}</Typography>
            </Stack>
            <Typography variant="h5" sx={{ fontWeight: 800, color: COLORS.info }}>{green.cost.yearly.toLocaleString()} {getCurrencySymbol(green.cost.currency)}/{t('resources.year')}</Typography>
            <Stack direction="row" spacing={2} sx={{ mt: 1 }}>
              <Box>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.monthly')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{green.cost.monthly} {getCurrencySymbol(green.cost.currency)}</Typography>
              </Box>
              <Box>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.priceKwh')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{green.cost.pricePerKwh} {getCurrencySymbol(green.cost.currency)}</Typography>
              </Box>
            </Stack>
          </Paper>
        </Stack>

        <Stack direction="row" spacing={3} sx={{ mt: 2, pt: 2, borderTop: '1px solid', borderColor: 'divider' }}>
          <Chip size="small" icon={<BoltIcon sx={{ fontSize: 14 }} />} label={`PUE: ${green.efficiency.pue}`} sx={{ bgcolor: alpha(COLORS.warning, 0.1), color: COLORS.warning }} />
          <Chip size="small" icon={<CloudIcon sx={{ fontSize: 14 }} />} label={`${green.efficiency.vmPerKw} VMs/kW`} sx={{ bgcolor: alpha(COLORS.info, 0.1), color: COLORS.info }} />
          <Typography variant="caption" sx={{ color: 'text.secondary', ml: 'auto' }}>{t('resources.optimizeScore')}</Typography>
        </Stack>
      </CardContent>
    </Card>
  )
}
