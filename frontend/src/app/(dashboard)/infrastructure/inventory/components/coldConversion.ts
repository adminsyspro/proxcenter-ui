/**
 * Guest conversion of an offline migration from VMware (#1575).
 *
 * On by default: virt-v2v installs the VirtIO drivers (vCenter, and a Windows
 * guest from a direct ESXi host). Switched off, the disks are imported as they
 * are and virt-v2v never runs, so the dialog neither requires its packages on
 * the node nor warns about the Windows releases it cannot convert.
 */

/**
 * Offline migrations that run virt-v2v offer the switch: every one from a
 * vCenter, and a Windows guest from a direct ESXi host (a Linux guest from
 * there never goes through virt-v2v). Warm migrations have their own (#1000).
 */
export function coldConversionApplies(hostType: string | undefined, migType: string, windowsGuest: boolean): boolean {
  if (migType !== 'cold') return false
  return hostType === 'vcenter' || (hostType === 'vmware' && windowsGuest)
}

/** True when the offline migration runs without virt-v2v because the switch is off. */
export function coldSkipsConversion(hostType: string | undefined, migType: string, windowsGuest: boolean, convertGuest: boolean): boolean {
  return coldConversionApplies(hostType, migType, windowsGuest) && !convertGuest
}

/** The node packages of the virt-v2v preflight, as the migration dialogs read them. */
export interface V2vDepsPreflight {
  virtV2vInstalled: boolean
  nbdkitInstalled: boolean
  nbdcopyInstalled: boolean
  guestfsToolsInstalled: boolean
  ovmfInstalled: boolean
  ntfsCompressionPluginInstalled: boolean
  virtioWinInstalled: boolean
}

/**
 * A package virt-v2v needs is missing on the node. virtio-win only counts for
 * a Windows guest: without it the converted VM would likely stop on
 * INACCESSIBLE_BOOT_DEVICE.
 */
export function v2vDepsMissing(pf: V2vDepsPreflight, windowsGuest: boolean): boolean {
  return !pf.virtV2vInstalled || !pf.nbdkitInstalled || !pf.nbdcopyInstalled || !pf.guestfsToolsInstalled
    || !pf.ovmfInstalled || !pf.ntfsCompressionPluginInstalled || (windowsGuest && !pf.virtioWinInstalled)
}
