'use client'

import { useMemo, useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  Collapse,
  FormControlLabel,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'

import { buildProfileSudoersTemplate, buildInstallCommand, MIGRATIONS_CAMPAIGN_BASH, profileRules, ruleWhyKey, SETUP_BASH } from './sudoersTemplate'
import { SUDO_PROFILES, SUDO_PROFILE_I18N } from '@/lib/ssh/sudo'
import type { SudoProfile, SudoRule } from '@/lib/ssh/sudo'
import type { LoadedSudoRules } from '@/lib/ssh/loadSudoRules'
import { copyToClipboard } from '@/lib/clipboard'

import { fetchJson } from './fetchJson'

function CodeBlock({ text, onCopy }: { text: string; onCopy: () => unknown }) {
  const t = useTranslations()

  return (
    <Box sx={{ position: 'relative', mt: 1 }}>
      <Box
        component='pre'
        sx={{
          fontFamily: 'JetBrains Mono, monospace',
          fontSize: '0.8rem',
          backgroundColor: 'action.hover',
          p: 1.5,
          borderRadius: 1,
          overflow: 'auto',
          maxHeight: 280,
          m: 0
        }}
      >
        {text}
      </Box>
      <Button
        size='small'
        variant='outlined'
        onClick={onCopy}
        sx={{ position: 'absolute', top: 8, right: 8 }}
        startIcon={<i className='ri-file-copy-line' />}
      >
        {t('common.copy')}
      </Button>
    </Box>
  )
}

// The details of a profile, on demand: what it serves and, rule by rule, what
// a stolen key could do with it.
function DetailsTip({ lines, label }: { lines: string[]; label: string }) {
  return (
    <Tooltip
      arrow
      slotProps={{
        tooltip: { sx: { bgcolor: 'background.paper', color: 'text.primary', border: 1, borderColor: 'divider', boxShadow: 3, maxWidth: 420 } },
        arrow: { sx: { color: 'background.paper' } },
      }}
      title={
        <Box sx={{ p: 0.5 }}>
          {lines.map((line, i) => (
            <Typography key={i} variant='caption' sx={{ color: i ? 'text.secondary' : 'text.primary', display: 'block', mt: i ? 0.75 : 0, fontWeight: i ? 400 : 500 }}>{line}</Typography>
          ))}
        </Box>
      }
    >
      <Box component='i' className='ri-information-line' aria-label={label} sx={{ fontSize: 15, color: 'text.secondary', cursor: 'help' }} />
    </Tooltip>
  )
}

// The migrations profile is never part of the file: it amounts to root and is
// granted for a migration campaign only, in a file of its own.
const FILE_PROFILES = SUDO_PROFILES.filter(p => p !== 'migrations')

export default function SecurityRecommendationsCard() {
  const t = useTranslations()
  const { data } = useSWR<Partial<LoadedSudoRules>>('/api/v1/ssh/sudo-rules', fetchJson)
  const [copied, setCopied] = useState('')
  const [profiles, setProfiles] = useState<SudoProfile[]>(['node-ops', 'site-recovery'])
  const [showFile, setShowFile] = useState(false)
  const [showCampaign, setShowCampaign] = useState(false)

  const rules = useMemo(() => data?.rules ?? [], [data])

  const templateBody = useMemo(
    () => (rules.length > 0 && profiles.length > 0 ? buildProfileSudoersTemplate(rules, FILE_PROFILES.filter(p => profiles.includes(p))) : ''),
    [rules, profiles]
  )

  const toggleProfile = (p: SudoProfile, on: boolean) => setProfiles(prev => (on ? [...new Set([...prev, p])] : prev.filter(x => x !== p)))

  const installCommand = useMemo(
    () => (templateBody ? buildInstallCommand(templateBody) : ''),
    [templateBody]
  )

  const whyText = (r: SudoRule) => {
    const key = ruleWhyKey(r.id)

    return key && t.has(`settings.sshCommands.ruleWhy.${key}`) ? t(`settings.sshCommands.ruleWhy.${key}`) : r.why
  }

  const profileText = (p: SudoProfile, field: 'label' | 'features') => t(`settings.sshCommands.profiles.${SUDO_PROFILE_I18N[p]}.${field}`)
  const isRootEquivalent = (p: SudoProfile) => profileRules(rules, p).some(r => r.rootEquivalent)

  // What the profile serves, then each rule that amounts to root or that a
  // stolen key could misuse, with why.
  const profileDetails = (p: SudoProfile) => [
    profileText(p, 'features'),
    ...profileRules(rules, p).filter(r => r.rootEquivalent || r.sensitive).map(r => `${r.path} : ${whyText(r)}`),
  ]

  const copy = async (label: string, text: string) => {
    const ok = await copyToClipboard(text)
    setCopied(ok ? label : 'error')
    setTimeout(() => setCopied(''), 2000)
  }

  return (
    <Card variant='outlined'>
      <CardContent>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }} gutterBottom>
          {t('settings.sshCommands.recs.heading')}
        </Typography>
        <Typography variant='body2' sx={{ color: 'text.secondary', mb: 2 }}>
          {t('settings.sshCommands.recs.intro')}
        </Typography>

        <Accordion disableGutters variant='outlined' sx={{ mb: 1 }}>
          <AccordionSummary expandIcon={<i className='ri-arrow-down-s-line' />}>
            <Typography variant='body1' sx={{ fontWeight: 600 }}>
              1. {t('settings.sshCommands.recs.step1Title')}
            </Typography>
          </AccordionSummary>
          <AccordionDetails>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>
              {t('settings.sshCommands.recs.step1Hint')}
            </Typography>
            <CodeBlock text={SETUP_BASH} onCopy={() => copy('setup', SETUP_BASH)} />
          </AccordionDetails>
        </Accordion>

        <Accordion disableGutters variant='outlined' sx={{ mb: 1 }}>
          <AccordionSummary expandIcon={<i className='ri-arrow-down-s-line' />}>
            <Typography variant='body1' sx={{ fontWeight: 600 }}>
              2. {t('settings.sshCommands.recs.step2Title')}
            </Typography>
          </AccordionSummary>
          <AccordionDetails>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>
              {t('settings.sshCommands.recs.step2Hint')}
            </Typography>

            <Stack sx={{ mt: 1 }}>
              {FILE_PROFILES.map(p => (
                <Stack key={p} direction='row' spacing={1} sx={{ alignItems: 'center', minHeight: 34 }}>
                  <FormControlLabel
                    sx={{ mr: 0 }}
                    control={<Checkbox size='small' checked={profiles.includes(p)} onChange={e => toggleProfile(p, e.target.checked)} />}
                    label={<Typography variant='body2'>{profileText(p, 'label')}</Typography>}
                  />
                  <DetailsTip lines={profileDetails(p)} label={t('settings.sshCommands.recs.profileDetails')} />
                  {isRootEquivalent(p) && (
                    <Chip size='small' variant='outlined' color='warning' label={t('settings.sshCommands.recs.rootEquivalentBadge')} sx={{ height: 20, fontSize: '0.7rem' }} />
                  )}
                </Stack>
              ))}
            </Stack>

            {profiles.includes('node-ops') && data?.sflowCollector && (
              <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mt: 1.5 }}>
                {t('settings.sshCommands.recs.sflowPinned', { target: data.sflowCollector })}
              </Typography>
            )}

            {data && data.orchestratorAvailable === false && (
              <Alert severity='info' sx={{ mt: 1.5 }} icon={<i className='ri-information-line' />}>
                {t('settings.sshCommands.recs.orchestratorRulesMissing')}
              </Alert>
            )}

            <Stack direction='row' spacing={1} sx={{ alignItems: 'center', mt: 1.5, mb: 1, flexWrap: 'wrap' }}>
              <Button
                variant='contained'
                size='small'
                startIcon={<i className='ri-terminal-line' />}
                onClick={() => copy('install', installCommand)}
                disabled={!installCommand}
              >
                {t('settings.sshCommands.recs.copyInstall')}
              </Button>
              <Button
                variant='outlined'
                size='small'
                startIcon={<i className='ri-file-copy-line' />}
                onClick={() => copy('template', templateBody)}
                disabled={!templateBody}
              >
                {t('settings.sshCommands.recs.copyTemplate')}
              </Button>
              <Button
                size='small'
                onClick={() => setShowFile(v => !v)}
                disabled={!templateBody}
                endIcon={<i className={showFile ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />}
              >
                {t(showFile ? 'settings.sshCommands.recs.hideFile' : 'settings.sshCommands.recs.showFile')}
              </Button>
              {copied && copied !== 'error' && (
                <Typography variant='caption' sx={{ color: 'success.main', alignSelf: 'center' }}>
                  {t('settings.sshCommands.recs.copied')}
                </Typography>
              )}
              {copied === 'error' && (
                <Typography variant='caption' sx={{ color: 'error.main', alignSelf: 'center' }}>
                  {t('settings.sshCommands.errors.clipboardFailed')}
                </Typography>
              )}
            </Stack>

            <Collapse in={showFile && !!templateBody} unmountOnExit>
              <CodeBlock text={templateBody} onCopy={() => copy('template', templateBody)} />
            </Collapse>

            <Stack direction='row' spacing={1} sx={{ alignItems: 'center', mt: 2, flexWrap: 'wrap' }}>
              <Typography variant='body2'>
                <strong>{profileText('migrations', 'label')}</strong> : {t('settings.sshCommands.recs.migrationsLine')}
              </Typography>
              <DetailsTip lines={[profileText('migrations', 'features'), t('settings.sshCommands.recs.migrationsWarning')]} label={t('settings.sshCommands.recs.profileDetails')} />
              <Button
                size='small'
                onClick={() => setShowCampaign(v => !v)}
                endIcon={<i className={showCampaign ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />}
              >
                {t(showCampaign ? 'settings.sshCommands.recs.hideCommands' : 'settings.sshCommands.recs.showCommands')}
              </Button>
            </Stack>
            <Collapse in={showCampaign} unmountOnExit>
              <CodeBlock text={MIGRATIONS_CAMPAIGN_BASH} onCopy={() => copy('campaign', MIGRATIONS_CAMPAIGN_BASH)} />
            </Collapse>
          </AccordionDetails>
        </Accordion>

        <Accordion disableGutters variant='outlined' sx={{ mb: 1 }}>
          <AccordionSummary expandIcon={<i className='ri-arrow-down-s-line' />}>
            <Typography variant='body1' sx={{ fontWeight: 600 }}>
              3. {t('settings.sshCommands.recs.step3Title')}
            </Typography>
          </AccordionSummary>
          <AccordionDetails>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>
              {t('settings.sshCommands.recs.step3Hint')}
            </Typography>
          </AccordionDetails>
        </Accordion>

        <Alert severity='info' sx={{ mt: 2 }} icon={<i className='ri-information-line' />}>
          {t('settings.sshCommands.recs.disclaimer')}
        </Alert>
      </CardContent>
    </Card>
  )
}
