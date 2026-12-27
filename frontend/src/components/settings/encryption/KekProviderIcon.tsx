'use client'

// The logo of what holds the key-encrypting key: a KMS on a tile of its
// colour, readable in both themes, or a key for the installation's own.

const LOGOS = new Set(['vault', 'ovh', 'scaleway'])

export default function KekProviderIcon({ kind, size = 20 }: Readonly<{ kind: string; size?: number }>) {
  if (!LOGOS.has(kind)) return <i className='ri-key-2-line' aria-hidden style={{ fontSize: size, lineHeight: 1, flexShrink: 0 }} />
  return <img src={`/images/kms/${kind}.svg`} alt='' width={size} height={size} style={{ flexShrink: 0 }} />
}
