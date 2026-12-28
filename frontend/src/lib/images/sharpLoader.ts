type Sharp = typeof import('sharp').default

/**
 * sharp, loaded on first use, never when a module is imported: its prebuilt
 * Linux x64 binaries refuse a CPU without x86-64-v2 (a Proxmox VM left on the
 * kvm64 CPU type), and a static import took the whole server boot down with
 * it. Null then, and `lost` is said once: what its caller does without.
 */
export function sharpLoader(lost: string): () => Promise<Sharp | null> {
  let load: Promise<Sharp | null> | undefined

  return () => {
    load ??= import('sharp').then(
      mod => mod.default,
      err => {
        const reason = err instanceof Error ? err.message.split('\n').slice(0, 2).join(' ') : String(err)

        console.warn(`${lost}, sharp cannot be loaded: ${reason}`)

        return null
      },
    )

    return load
  }
}
