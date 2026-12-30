/**
 * The secret the broker listener hands to Next beside a verified request
 * (header x-pxc-broker-token). start.mts sets VDI_BROKER_INTERNAL_TOKEN before
 * Next starts; a standalone listener (development) and Next derive the same
 * value from APP_SECRET instead. Keep derivedInternalToken in sync with the
 * one in frontend/broker-listener.mts.
 */
import { createHash } from "node:crypto"

export function brokerInternalToken(): string {
  const set = process.env.VDI_BROKER_INTERNAL_TOKEN
  if (set) return set
  const secret = process.env.APP_SECRET
  if (!secret) return ""
  return createHash("sha256").update("pxc-vdi-broker-internal:" + secret).digest("base64url")
}
