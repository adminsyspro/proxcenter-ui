// A small user agent reader for the session details: browser, major version
// and operating system, enough for a line like "Chrome 131 on Windows". No
// dependency; null when the agent says nothing we recognize.

export type ParsedBrowser = { name: string; version: string; os: string | null }

const BROWSERS: Array<[RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\/(\d+)/, "Edge"],
  [/\bOPR\/(\d+)/, "Opera"],
  [/\bFirefox\/(\d+)/, "Firefox"],
  [/\bFxiOS\/(\d+)/, "Firefox"],
  [/\b(?:Chrome|CriOS)\/(\d+)/, "Chrome"],
  [/\bVersion\/(\d+)[^]*\bSafari\//, "Safari"],
]

const SYSTEMS: Array<[RegExp, string]> = [
  [/Windows/, "Windows"],
  [/Android/, "Android"],
  [/iPhone|iPad|iPod/, "iOS"],
  [/Macintosh|Mac OS X/, "macOS"],
  [/CrOS/, "ChromeOS"],
  [/Linux|X11/, "Linux"],
]

/** A real user agent is far shorter; the rest is client-controlled input the patterns do not need to scan. */
const MAX_USER_AGENT = 512

export function parseUserAgent(raw: string | null | undefined): ParsedBrowser | null {
  if (!raw) return null
  const ua = raw.slice(0, MAX_USER_AGENT)
  for (const [re, name] of BROWSERS) {
    const m = re.exec(ua)
    if (m) return { name, version: m[1], os: SYSTEMS.find(([r]) => r.test(ua))?.[1] ?? null }
  }
  return null
}

/** `Chrome 131 on Windows` (English, neutral); the screens compose their own translated line from parseUserAgent. */
export function browserLabel(ua: string | null | undefined): string | null {
  const b = parseUserAgent(ua)
  return b ? (b.os ? `${b.name} ${b.version} on ${b.os}` : `${b.name} ${b.version}`) : null
}
