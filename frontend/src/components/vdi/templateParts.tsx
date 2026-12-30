'use client'

import { useTranslations } from 'next-intl'
import { Box, Typography } from '@mui/material'

import GuestOsLogo from '@/components/ui/GuestOsLogo'

import { hasFailed } from './BuildFailure'
import type { VdiTemplateRow } from './types'

const SYSTEMS = ['windows', 'windows_server', 'linux'] as const

export const sizeKey = (type: string | undefined) => (type === 'apps' ? 'templates.sizes.apps' : 'templates.sizes.persistent') as 'templates.sizes.apps'

/** What there is to say of the state of a template: a preparation under way or failed, a VM that is gone; null for one that is there. */
export function useTemplateState() {
  const t = useTranslations('vdi')

  return ({ build, presence }: VdiTemplateRow): { text: string; tone: 'error' | 'warning' | 'progress' } | null => {
    if (build && hasFailed(build)) return { text: t('templates.steps.error'), tone: 'error' }
    // A step this screen does not know yet is still something under way.
    if (build && build.step !== 'done') return { text: t.has(`templates.steps.${build.step}` as any) ? t(`templates.steps.${build.step}` as any) : t('templates.inProgress'), tone: 'progress' }
    return presence === 'gone' ? { text: t('templates.gone'), tone: 'warning' } : null
  }
}

export const STATE_ICONS = { error: ['ri-error-warning-line', 'error.main'], warning: ['ri-alert-line', 'warning.main'], progress: ['ri-loader-4-line', 'text.secondary'] } as const

/** `iconOnly`: beside a name, where the words have no room. */
export function TemplateState({ template, iconOnly }: { template: VdiTemplateRow; iconOnly?: boolean }) {
  const state = useTemplateState()(template)
  if (!state) return null
  const [icon, color] = STATE_ICONS[state.tone]

  return (
    <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1.5, minWidth: 0, maxWidth: '100%', flexShrink: iconOnly ? 0 : 1 }}>
      <Box component='i' className={icon} title={iconOnly ? state.text : undefined} {...(iconOnly ? { role: 'img', 'aria-label': state.text } : { 'aria-hidden': true })} sx={{ fontSize: 16, color, flexShrink: 0 }} />
      {!iconOnly && <Typography component='span' variant='body2' noWrap title={state.text}>{state.text}</Typography>}
    </Box>
  )
}

export function useSystemText() {
  const t = useTranslations('vdi')

  return (system: string | null) => {
    const known = SYSTEMS.find(s => s === system)
    return known ? t(`templates.types.${known}`) : '-'
  }
}

export function SystemCell({ system }: { system: string | null }) {
  const text = useSystemText()(system)

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
      {system && <GuestOsLogo guestOs={system} />}
      <Typography variant='body2' noWrap>{text}</Typography>
    </Box>
  )
}

export interface TemplateAction { id: 'edit' | 'pool' | 'delete'; label: string; icon: string; disabled?: boolean; /** Why it is disabled. */ hint?: string; run: () => void }

/** What can be done with a template, for the buttons of its sheet and the menu of its row. */
export function useTemplateActions(ask: (action: TemplateAction['id'], template: VdiTemplateRow) => void) {
  const t = useTranslations('vdi')

  return (template: VdiTemplateRow): TemplateAction[] => {
    const { build, presence } = template
    const done = build?.step === 'done'
    const used = done && template.pools.length > 0
    const actions: Array<TemplateAction | false> = [
      !!build && { id: 'delete', label: t(done ? 'templates.forget' : 'templates.delete'), icon: 'ri-delete-bin-line', disabled: used || build.step === 'deleting', hint: used ? t('errors.template_in_use') : undefined, run: () => ask('delete', template) },
      done && { id: 'edit', label: t('templates.edit'), icon: 'ri-edit-line', run: () => ask('edit', template) },
      (!build || done) && { id: 'pool', label: t('templates.createPool'), icon: 'ri-add-line', disabled: presence !== 'there', run: () => ask('pool', template) },
    ]
    return actions.filter((a): a is TemplateAction => !!a)
  }
}
