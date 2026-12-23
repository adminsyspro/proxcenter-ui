import crypto from "crypto"

import { openPayload, sealPayload } from "./keyring/aead"
import { formatV2, parseSealed } from "./keyring/format"
import { activeKid, keyringKey, requestRefresh } from "./keyring/state"

function getKey() {
  const secret = process.env.APP_SECRET

  if (!secret) throw new Error("APP_SECRET is missing in .env")

  // 32 bytes key (sha256)
  return crypto.createHash("sha256").update(secret).digest()
}

/**
 * AES-256-GCM under the active data key: v2:<kid>:iv.tag.data (base64).
 * While no data key is active yet (first start, before every process holds
 * it), the legacy iv.tag.data under sha256(APP_SECRET).
 */
export function encryptSecret(plain: string) {
  const kid = activeKid()
  const key = kid ? keyringKey(kid) : undefined

  if (kid && key) return formatV2(kid, sealPayload(key, Buffer.from(plain, "utf8")))

  return sealPayload(getKey(), Buffer.from(plain, "utf8"))
}

/**
 * Opens a legacy value (iv.tag.data, under sha256(APP_SECRET)) or a value
 * sealed under a data key (v2:<kid>:iv.tag.data). A data key this process
 * does not hold yet triggers one keyring reload; the call itself fails,
 * naming the key and never the value.
 */
export function decryptSecret(payload: string) {
  const sealed = parseSealed(payload)

  if (sealed?.version === "v2") {
    const key = keyringKey(sealed.kid)

    if (!key) {
      void requestRefresh().catch(() => undefined)
      throw new Error(`unknown key ${sealed.kid}`)
    }

    return openPayload(key, sealed.payload).toString("utf8")
  }

  return openPayload(getKey(), payload).toString("utf8")
}
