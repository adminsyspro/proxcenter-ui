// The kubectl client of a session, read from its User-Agent:
// "kubectl/v1.37.4 (linux/amd64) kubernetes/1a2b3c4" reads "kubectl 1.37.4".

const PRODUCT = /^([A-Za-z][\w.-]{0,40})\/v?(\d[\w.+-]{0,30})/

export function clientLabel(userAgent: string | null | undefined): string | null {
  const ua = (userAgent ?? '').trim()
  if (!ua) return null
  const m = PRODUCT.exec(ua)
  if (m) return `${m[1]} ${m[2]}`
  return ua.split(/\s/)[0].slice(0, 40)
}
