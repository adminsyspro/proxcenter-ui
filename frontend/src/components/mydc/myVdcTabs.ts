// The open tab of My vDC: in the URL (?tab=compute) so a link opens it, and
// remembered per browser for the next visit.

export const MY_VDC_TABS = ['overview', 'compute', 'network', 'storage', 'rse'] as const
export type MyVdcTab = (typeof MY_VDC_TABS)[number]

const STORAGE_KEY = 'myVdc.tab'

const isTab = (v: unknown): v is MyVdcTab => typeof v === 'string' && (MY_VDC_TABS as readonly string[]).includes(v)

/** The tab to open: the URL's, else the last one opened, else the overview. */
export function readTab(): MyVdcTab {
  if (typeof window === 'undefined') return 'overview'
  const fromUrl = new URLSearchParams(window.location.search).get('tab')
  if (isTab(fromUrl)) return fromUrl
  const stored = window.localStorage.getItem(STORAGE_KEY)
  return isTab(stored) ? stored : 'overview'
}

/** Remember `tab` and show it in the URL without a navigation. */
export function writeTab(tab: MyVdcTab): void {
  window.localStorage.setItem(STORAGE_KEY, tab)
  const url = new URL(window.location.href)
  url.searchParams.set('tab', tab)
  window.history.replaceState(window.history.state, '', url)
}
