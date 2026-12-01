// The command Settings > Platform status hands the administrator to build a
// support bundle on the ProxCenter host (ui#1490). The UI cannot build it
// itself: container logs, restart counts and the Compose files are only
// readable from the host, and no container is given the Docker socket.

/** The script on main: always the latest masking rules, on any install and on each HA node. */
export const SUPPORT_BUNDLE_URL = 'https://raw.githubusercontent.com/adminsyspro/proxcenter-ui/main/proxcenter-support-bundle.sh'

/** The copy the Enterprise and air-gapped installers put next to the compose file. */
export const SUPPORT_BUNDLE_PATH = '/opt/proxcenter/proxcenter-support-bundle.sh'

export const SUPPORT_BUNDLE_RANGES = ['24h', '72h', '7d'] as const
export type SupportBundleRange = (typeof SUPPORT_BUNDLE_RANGES)[number]

export interface SupportBundleOptions {
  /** Air-gapped instance: nothing to download, run the installed copy. */
  offline: boolean
  since: SupportBundleRange
  anonymize: boolean
}

export function supportBundleCommand({ offline, since, anonymize }: SupportBundleOptions): string {
  const args = [`--since ${since}`, ...(anonymize ? ['--anonymize'] : [])].join(' ')

  return offline ? `sudo ${SUPPORT_BUNDLE_PATH} ${args}` : `curl -fsSL ${SUPPORT_BUNDLE_URL} | sudo bash -s -- ${args}`
}
