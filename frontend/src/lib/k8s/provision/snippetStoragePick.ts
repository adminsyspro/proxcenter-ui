// Which storages may hold the cloud-init snippets (join tokens): node-local
// only. Shared by the deployment wizard (browser) and the provision route.

export interface SnippetStorageCandidate {
  storage: string
  content?: string
  shared?: number
  enabled?: number
}

/** A storage whose content types include snippets. */
export function takesSnippets(s: SnippetStorageCandidate): boolean {
  return (s.content ?? '').split(',').map(c => c.trim()).includes('snippets')
}

/** An enabled, node-local storage that takes snippets. */
export function isLocalSnippetStorage(s: SnippetStorageCandidate): boolean {
  return s.enabled !== 0 && s.shared !== 1 && takesSnippets(s)
}
