'use client'

import { useTranslations } from 'next-intl'
import { Box, CircularProgress, Typography } from '@mui/material'

import GuestOsLogo from '@/components/ui/GuestOsLogo'

import { hasFailed } from './BuildFailure'
import type { VdiPoolUpdate, VdiTemplateBuildRow, VdiTemplatePool, VdiTemplateRow, VdiTemplateVersion } from './types'

const SYSTEMS = ['windows', 'windows_server', 'linux'] as const

export const sizeKey = (type: string | undefined) => (type === 'apps' ? 'templates.sizes.apps' : 'templates.sizes.persistent') as 'templates.sizes.apps'

/** What a preparation is at, or the deletion of a version. */
export function useStepText() {
  const t = useTranslations('vdi')

  return (build: VdiTemplateBuildRow) => {
    if (hasFailed(build)) return t('templates.steps.error')
    // Not a copy any more: it was ready.
    if (build.step === 'deleting' && build.finishedAt) return t('pools.deleting')
    // A step this screen does not know yet is still something under way.
    return t.has(`templates.steps.${build.step}` as any) ? t(`templates.steps.${build.step}` as any) : t('templates.inProgress')
  }
}

/** Its update is planned or under way: there is nothing else to ask for. */
export const isUpdating = ({ update }: VdiTemplatePool) => update?.state === 'scheduled' || update?.state === 'running'

/** Its date has come. */
export const hasStarted = (u: VdiPoolUpdate) => u.state !== 'scheduled' || new Date(u.startAt).getTime() <= Date.now()

/** Something of it is being prepared, replaced or deleted now. */
export const isMoving = (template: VdiTemplateRow) =>
  [template.build, ...template.versions].some(b => !!b && b.step !== 'done' && !hasFailed(b as VdiTemplateBuildRow)) || template.pools.some(p => !!p.update && isUpdating(p) && hasStarted(p.update))

/** On another version than the last one, or with machines that an update left behind. */
export const isBehind = (template: VdiTemplateRow, pool: VdiTemplatePool) =>
  template.version !== null && pool.version !== null && !isUpdating(pool) && (pool.version < template.version || pool.older > 0)

export const behindCount = (template: VdiTemplateRow) => template.pools.filter(p => isBehind(template, p)).length

/** The versions a pool can be given, the newest first; its own only when some of its machines are left to replace. */
export const versionsFor = (template: VdiTemplateRow, pool: VdiTemplatePool): VdiTemplateVersion[] =>
  template.versions.filter(v => v.step === 'done' && v.presence !== 'gone' && (v.version !== pool.version || pool.older > 0))

/** `n` pools have a newer version waiting for them. */
export function BehindBadge({ template }: { template: VdiTemplateRow }) {
  const t = useTranslations('vdi')
  const count = behindCount(template)
  if (count === 0) return null
  const text = t('templates.toUpdate', { count })

  return (
    <Box component='span' role='img' aria-label={text} title={text} sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, flexShrink: 0, color: 'warning.main' }}>
      <i className='ri-arrow-up-circle-line' aria-hidden style={{ fontSize: 16 }} />
      <Typography component='span' variant='body2' aria-hidden sx={{ color: 'inherit', fontWeight: 600 }}>{count}</Typography>
    </Box>
  )
}

/** What there is to say of the state of a template: a preparation under way or failed, a VM that is gone; null for one that is there. */
export function useTemplateState() {
  const t = useTranslations('vdi')
  const stepText = useStepText()

  return ({ build, presence }: Pick<VdiTemplateRow, 'build' | 'presence'>): { text: string; tone: 'error' | 'warning' | 'progress' } | null => {
    if (build && hasFailed(build)) return { text: stepText(build), tone: 'error' }
    if (build && build.step !== 'done') return { text: stepText(build), tone: 'progress' }
    return presence === 'gone' ? { text: t('templates.gone'), tone: 'warning' } : null
  }
}

const STATE_ICONS = { error: ['ri-error-warning-line', 'error.main'], warning: ['ri-alert-line', 'warning.main'] } as const

/** Turns while something is under way. `label`: when nothing beside it says the state. */
export function StateIcon({ tone, label }: { tone: 'error' | 'warning' | 'progress'; label?: string }) {
  const said = label ? { role: tone === 'progress' ? 'progressbar' : 'img', 'aria-label': label, title: label } : { 'aria-hidden': true }
  if (tone === 'progress') return <CircularProgress size={16} {...said} sx={{ flexShrink: 0 }} />
  const [icon, color] = STATE_ICONS[tone]

  return <Box component='i' className={icon} {...said} sx={{ fontSize: 16, color, flexShrink: 0 }} />
}

/** `iconOnly`: beside a name, where the words have no room. */
export function TemplateState({ template, iconOnly }: { template: VdiTemplateRow; iconOnly?: boolean }) {
  const state = useTemplateState()(template)
  if (!state) return null

  return (
    <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1.5, minWidth: 0, maxWidth: '100%', flexShrink: iconOnly ? 0 : 1 }}>
      <StateIcon tone={state.tone} label={iconOnly ? state.text : undefined} />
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

export function SystemCell({ system, name }: { system: string | null; name: string | null }) {
  const known = useSystemText()(system)
  const text = name ?? known

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
      {system && <GuestOsLogo guestOs={system} />}
      <Typography variant='body2' noWrap title={text}>{text}</Typography>
    </Box>
  )
}

export interface TemplateAction { id: 'edit' | 'pool' | 'delete'; label: string; icon: string; disabled?: boolean; /** Why it is disabled. */ hint?: string; run: () => void }

/** What can be done with a template, for the buttons of its sheet and the menu of its row. */
export function useTemplateActions(ask: (action: TemplateAction['id'], template: VdiTemplateRow) => void) {
  const t = useTranslations('vdi')

  return (template: VdiTemplateRow): TemplateAction[] => {
    const { build, presence, versions } = template
    const ready = template.version !== null
    const used = template.pools.length > 0 || versions.some(v => v.desktops > 0)
    const actions: Array<TemplateAction | false> = [
      !!build && { id: 'delete', label: t('templates.delete'), icon: 'ri-delete-bin-line', disabled: used || versions.every(v => v.step === 'deleting'), hint: used ? t('errors.template_in_use') : undefined, run: () => ask('delete', template) },
      ready && { id: 'edit', label: t('templates.edit'), icon: 'ri-edit-line', run: () => ask('edit', template) },
      (!build || ready) && { id: 'pool', label: t('templates.createPool'), icon: 'ri-add-line', disabled: presence !== 'there', run: () => ask('pool', template) },
    ]
    return actions.filter((a): a is TemplateAction => !!a)
  }
}
