'use client'

import { useTranslations } from 'next-intl'

/** Sizes in the words of the reader. */
export function useSpecs() {
  const t = useTranslations('templates.specs')
  const megabytes = (mb: number) => (mb >= 1024 ? t('gb', { value: Math.round(mb / 102.4) / 10 }) : t('mb', { value: Math.round(mb) }))

  return {
    label: t('label'),
    cpuLabel: t('cpu'),
    memoryLabel: t('memory'),
    cpu: (cores: number) => t('cores', { count: cores }),
    megabytes,
    /** Null when neither is known. */
    of: (cores: number | null, mb: number | null) =>
      [cores !== null && t('cores', { count: cores }), mb !== null && megabytes(mb)].filter(Boolean).join(', ') || null,
    /** A disk size of the catalogue, as `20G`; anything else as it is written. */
    disk: (size: string) => {
      const [, value, unit] = /^(\d+)\s*([GM])B?$/i.exec(size ?? '') ?? []

      return value ? t(unit.toUpperCase() === 'G' ? 'gb' : 'mb', { value: Number(value) }) : size
    },
  }
}
