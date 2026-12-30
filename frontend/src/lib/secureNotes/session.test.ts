import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { SecureKey } from "./crypto"
import { IDLE_MS, forgetKeys, keyFor, onKeysForgotten, rememberKey, sealingKeyFor } from "./session"

const key = (fingerprint: string) => ({ fingerprint, key: {} as CryptoKey, proofHash: "", salt: "", iterations: 0 }) as SecureKey

beforeEach(() => {
  vi.useFakeTimers()
  forgetKeys()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("secure notes session keys", () => {
  it("gives back an unlocked key by its fingerprint", () => {
    const k = key("aaaaaaaaaaaaaaaa")
    rememberKey(k)
    expect(keyFor("aaaaaaaaaaaaaaaa")).toBe(k)
  })

  it("has nothing for a fingerprint never unlocked", () => {
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    expect(keyFor("bbbbbbbbbbbbbbbb")).toBeNull()
  })

  it("keeps several keys, the tenant's and an older one", () => {
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    rememberKey(key("bbbbbbbbbbbbbbbb"))
    expect(keyFor("aaaaaaaaaaaaaaaa")).not.toBeNull()
    expect(keyFor("bbbbbbbbbbbbbbbb")).not.toBeNull()
  })

  it("forgets every key after the idle delay", () => {
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    vi.advanceTimersByTime(IDLE_MS + 1)
    expect(keyFor("aaaaaaaaaaaaaaaa")).toBeNull()
  })

  it("restarts the idle delay each time a key is used", () => {
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    vi.advanceTimersByTime(IDLE_MS - 1000)
    expect(keyFor("aaaaaaaaaaaaaaaa")).not.toBeNull()
    vi.advanceTimersByTime(IDLE_MS - 1000)
    expect(keyFor("aaaaaaaaaaaaaaaa")).not.toBeNull()
  })

  it("forgets every key on demand (lock, sign-out)", () => {
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    forgetKeys()
    expect(keyFor("aaaaaaaaaaaaaaaa")).toBeNull()
  })

  it("tells listeners when the keys are forgotten, so open notes lock", () => {
    const listener = vi.fn()
    const stop = onKeysForgotten(listener)
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    vi.advanceTimersByTime(IDLE_MS + 1)
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
    rememberKey(key("aaaaaaaaaaaaaaaa"))
    forgetKeys()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("seals with a key derived from a passphrase", () => {
    const k = key("aaaaaaaaaaaaaaaa")
    rememberKey(k)
    expect(sealingKeyFor("aaaaaaaaaaaaaaaa")).toBe(k)
  })

  it("opens with an earlier key of the tenant but never seals with it", () => {
    const earlier = { fingerprint: "bbbbbbbbbbbbbbbb", key: {} as CryptoKey }
    rememberKey(earlier)
    expect(keyFor("bbbbbbbbbbbbbbbb")).toBe(earlier)
    expect(sealingKeyFor("bbbbbbbbbbbbbbbb")).toBeNull()
  })
})
