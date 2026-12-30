import type { LicenseTableRow, PerLicenseUsage } from "@/lib/license/view"

import { PRIMARY_SCOPE } from "./levels"

/** Which history a Proxmox licence follows: a renewal keeps the series, and the primary has one whatever its key. */
export const proxmoxScope = (license: Pick<PerLicenseUsage, "is_primary" | "series" | "license_id">): string =>
  license.is_primary ? PRIMARY_SCOPE : license.series || license.license_id

/** The same, from a row of the licence page. */
export const rowScope = (row: Pick<LicenseTableRow, "role" | "series" | "licenseId">): string =>
  proxmoxScope({ is_primary: row.role === "primary", series: row.series, license_id: row.licenseId })
