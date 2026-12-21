// src/proxy.ts
//
// Was `src/middleware.ts`: Next 16 deprecated the `middleware` filename and
// its named export in favour of `proxy`, to make the network boundary the
// point of the file. The routing logic below is unchanged. One consequence is
// NOT cosmetic: `proxy` always runs on the **nodejs** runtime and that cannot
// be configured, where `middleware` defaulted to edge. Staying free of Prisma
// and of any DB round-trip here is therefore now a deliberate choice (see the
// absolute-cap note below), not a constraint the runtime imposes.
import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"

import { getToken } from "next-auth/jwt"

import { defaultLocale, locales, matchAcceptLanguage } from "@/i18n/config"
import { allowHeaderForPath, matchPublicApiPath } from "@/lib/api-tokens/allowlist"
import { sessionCookieName } from "@/lib/auth/cookies"
import { isPastAbsoluteCap } from "@/lib/auth/durations"
import { keyringUnavailable } from "@/lib/crypto/keyring/state"
import { trustedOriginsFromEnv, writeOriginRefusal } from "@/lib/http/crossOrigin"
import { declaresBodyOver } from "@/lib/http/requestBodyLimit"

const AUTH_SECRET = process.env.NEXTAUTH_SECRET || ""

// HA VIP redirect configuration
const HA_ENABLED = process.env.HA_ENABLED === 'true'
const VIP = process.env.VIP || ''
const HA_REDIRECT_DISABLED = process.env.HA_REDIRECT_DISABLED === 'true'

// Hosts that must never be VIP-redirected: loopback, the preserved external
// URL's host (FQDN / reverse-proxy / OIDC installs keep their URL after
// conversion), plus any explicit override. Parsed ONCE at boot, like the
// flags above: the values only change with the container env.
const REDIRECT_EXEMPT_HOSTS = buildRedirectExemptHosts()

// Where the VIP redirect actually sends the browser. The HOST stays the VIP —
// that is the entire point of this redirect, which exists for IP-only installs
// — but the scheme and the port have to follow what is being served, and
// hard-coding http://VIP:3000 stopped being harmless the day this appliance
// grew its own HTTPS listener:
//
//   - the session silently falls out of TLS;
//   - with the HTTP-to-HTTPS redirect on, it bounces straight back, two extra
//     round trips on every hit that lands on a node's own address;
//   - with HSTS on, the browser rewrites http://VIP:3000 to https://VIP:3000,
//     where nothing listens — HTTPS is on TLS_PORT, not 3000 — and the UI is
//     unreachable for every browser that has ever seen the header.
//
// APP_URL is the source, the same one src/lib/tls/policy.ts reads for the
// public HTTPS port, so the two stay consistent by construction. Anything else
// — no APP_URL, an unparseable one, a plain-http one — keeps today's exact
// target, so a non-TLS HA install behaves as it always has. Parsed ONCE at
// boot, like the flags above.
const HA_REDIRECT_ORIGIN = buildHaRedirectOrigin()

function buildHaRedirectOrigin(): string {
  const legacy = `http://${VIP}:3000`

  try {
    const appUrl = new URL(process.env.APP_URL || '')

    if (appUrl.protocol !== 'https:') return legacy

    // Omit the port when it is the default for the scheme, so the target reads
    // as https://VIP rather than https://VIP:443.
    const port = appUrl.port && appUrl.port !== '443' ? `:${appUrl.port}` : ''

    return `https://${VIP}${port}`
  } catch {
    return legacy
  }
}

function buildRedirectExemptHosts(): Set<string> {
  const hosts = new Set(['localhost', '127.0.0.1'])

  const nextAuthUrl = process.env.NEXTAUTH_URL || ''
  if (nextAuthUrl) {
    try {
      hosts.add(new URL(nextAuthUrl).hostname.toLowerCase())
    } catch {
      // Unparseable NEXTAUTH_URL: nothing extra to exempt; the VIP
      // redirect still behaves like a fresh IP-only install.
    }
  }

  for (const entry of (process.env.HA_REDIRECT_EXEMPT_HOSTS || '').split(',')) {
    const host = entry.trim().toLowerCase()
    if (host) hosts.add(host)
  }

  return hosts
}

// Origins that are ProxCenter's own whatever a request's Host says: its public
// URL (NEXTAUTH_URL, APP_URL). Parsed ONCE at boot, like the flags above.
const TRUSTED_ORIGINS = trustedOriginsFromEnv(process.env)

// NextAuth's own routes are left to it: each of its POSTs carries its CSRF
// token, and an identity provider posts its answer there from its own site.
const NEXTAUTH_PREFIX = "/api/auth"

// A header value in a log line: one line, bounded, whatever the client sent.
function logValue(value: string | null): string {
  return value === null ? "-" : JSON.stringify(value.slice(0, 200))
}

// === WRITES FROM ANOTHER ORIGIN ===
// The session cookie is SameSite=Lax: the browser sends it with a POST made
// by a page of another origin of the same site (a sibling sub-domain, another
// port of the host), which needs no answer to have written. Every write to
// /api therefore says where it comes from (lib/http/crossOrigin.ts), in every
// mode and before anything else reads the request. Two callers are not
// checked: NextAuth's routes, and an API token on a route of the public API,
// which gesture 3 below never lets fall back on the cookie (it stamps the
// request or answers 405) and which a page cannot attach from another origin.
function crossOriginWriteRefusal(request: NextRequest, pathname: string): NextResponse | null {
  if (!pathname.startsWith("/api/")) return null
  if (pathname === NEXTAUTH_PREFIX || pathname.startsWith(`${NEXTAUTH_PREFIX}/`)) return null

  const origin = request.headers.get("origin")
  const secFetchSite = request.headers.get("sec-fetch-site")
  const reason = writeOriginRefusal({
    method: request.method,
    secFetchSite,
    origin,
    host: request.headers.get("host"),
    forwardedHost: request.headers.get("x-forwarded-host"),
    trustedOrigins: TRUSTED_ORIGINS,
  })

  if (!reason) return null
  if ((request.headers.get("authorization") || "").startsWith("Bearer pxc_") && allowHeaderForPath(pathname)) return null

  // What an administrator needs when it is ProxCenter's own page that is refused, behind a reverse proxy.
  const hint = reason === "foreign_origin" ? " (the Origin is neither the request's Host, its X-Forwarded-Host, NEXTAUTH_URL nor APP_URL)" : ""

  console.warn(
    `[proxy] write from another origin refused (${reason}): ${request.method} ${logValue(pathname)} origin=${logValue(origin)} sec-fetch-site=${logValue(secFetchSite)}${hint}`,
  )

  return NextResponse.json({ error: "Cross-origin request refused", code: "CROSS_ORIGIN_REQUEST" }, { status: 403 })
}

// Routes publiques (pas besoin d'être connecté)
const publicRoutes = [
  "/login",
  "/access", // local-login escape hatch (SSO-only mode backdoor)
  "/logout",
  "/setup",
  "/api/auth",
  "/forgot-password",
  "/reset-password",
  "/.well-known/acme-challenge", // a certificate authority fetches this unauthenticated, from the public internet, to validate HTTP-01
  "/key-unavailable", // shown before any login while the data keys cannot be loaded (roadmap#311)
]

// Routes that bypass the 2FA enrollment redirect entirely, even when the
// JWT carries mustEnroll2fa: true. Either the enrollment page itself, the
// routes the wizard calls, or session machinery.
const ENROLL_BYPASS = [
  "/profile/2fa/enrollment",
  "/api/v1/auth/2fa/enroll",
  "/api/v1/auth/me",
  "/api/auth",
  "/login",
  "/logout",
]

function isEnrollBypass(pathname: string): boolean {
  return ENROLL_BYPASS.some((p) => pathname === p || pathname.startsWith(p + "/"))
}

// Strips every inbound x-pxc-* header from a forwarded-request Headers
// object. These are internal signals set ONLY by this proxy (gesture 3
// below), never legitimate client input: forwarding a client-supplied
// x-pxc-entry/-path/-method would let a request forge the allowlist
// decision that getPrincipal() trusts blindly. Two call sites: the demo-mode
// branch (which bypasses the normal-mode strip entirely) and gesture 1 in
// normal mode.
function stripPxcHeaders(headers: Headers): void {
  for (const name of Array.from(headers.keys())) {
    if (name.toLowerCase().startsWith('x-pxc-')) headers.delete(name)
  }
}

// Routes API publiques
const publicApiRoutes = [
  "/api/auth",
  "/api/health",
  "/api/v1/auth/setup",
  "/api/v1/auth/providers",
  "/api/v1/app/status",
  "/api/v1/settings/branding/public", // Branding pour login page
  "/api/v1/settings/branding/uploads", // Logos/favicons pour login page
  "/api/v1/settings/login-background", // Background custom login page
  "/api/v1/settings/login-background/serve", // Serving des images background
  "/api/internal", // API internes (proxy WS, etc.)
  "/api/acme/challenge", // rewritten target of /.well-known/acme-challenge; same unauthenticated CA fetch, reached directly too
]

// Extensions that make a NON-API path a static file (see isAsset). Anchored at
// the end of the path on purpose: only the last segment can be a file name.
// Covers what public/ actually ships: the static console pages (.html), the
// logos and backgrounds, the worker bundles, plus the usual font and media
// types a browser asks for directly.
const STATIC_FILE_EXT =
  /\.(?:js|mjs|css|map|svg|png|jpe?g|gif|webp|avif|ico|html|json|ya?ml|txt|xml|pdf|woff2?|ttf|otf|eot|wasm|webmanifest|mp4)$/i

// Detect locale from Accept-Language header
function getLocaleFromHeader(request: NextRequest): string {
  return matchAcceptLanguage(request.headers.get('accept-language')) ?? defaultLocale
}

// Get locale from cookie or header
function getLocale(request: NextRequest): string {
  // Check cookie first
  const localeCookie = request.cookies.get('NEXT_LOCALE')?.value

  if (localeCookie && (locales as readonly string[]).includes(localeCookie)) {
    return localeCookie
  }

  // Fallback to Accept-Language header
  return getLocaleFromHeader(request)
}

const KEY_UNAVAILABLE_PAGE = '/key-unavailable'
/** Still reachable while the keys cannot be loaded: signing in, and the route the key-unavailable page uses to recover the keys. */
const KEY_RECOVER_ROUTE = '/api/v1/settings/encryption/recover'
const KEY_RECOVERY_PATHS = ['/login', '/api/auth/', KEY_RECOVER_ROUTE]

/**
 * While the data keys cannot be loaded (key-encrypting key missing or
 * unreachable, roadmap#311), every page shows one state page and every API
 * answers 503, instead of failing on each secret it touches. The cause stays
 * in the server log. Health checks and assets go through.
 */
function keyUnavailableResponse(request: NextRequest, pathname: string): NextResponse | null {
  if (!keyringUnavailable()) return pathname === KEY_UNAVAILABLE_PAGE ? NextResponse.redirect(new URL('/home', request.url)) : null
  if (pathname === '/api/health' || pathname.startsWith('/api/health/') || pathname === KEY_UNAVAILABLE_PAGE) return null
  if (KEY_RECOVERY_PATHS.some(p => pathname === p || pathname.startsWith(p.endsWith('/') ? p : `${p}/`))) return null
  if (pathname.startsWith('/_next/') || STATIC_FILE_EXT.test(pathname)) return null
  if (pathname.startsWith('/api/')) return NextResponse.json({ error: 'key_unavailable' }, { status: 503 })
  return NextResponse.redirect(new URL(KEY_UNAVAILABLE_PAGE, request.url))
}

export async function proxy(request: NextRequest) {
  // Past proxyClientMaxBodySize the route would get a truncated body without
  // an error: refuse a body declared larger than that up front.
  if (declaresBodyOver(request.headers)) {
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 })
  }

  const { pathname } = request.nextUrl

  const refused = crossOriginWriteRefusal(request, pathname)
  if (refused) return refused

  const keyGate = keyUnavailableResponse(request, pathname)
  if (keyGate) return keyGate

  const isDemoMode = process.env.DEMO_MODE === 'true'

  // === DEMO MODE: bypass auth, mock API routes ===
  if (isDemoMode) {
    const { demoResponse } = await import("@/lib/demo/demo-api")
    // /login and /setup always redirect to /home in demo mode
    if (pathname === '/login' || pathname.startsWith('/login') || pathname === '/setup' || pathname.startsWith('/setup')) {
      return NextResponse.redirect(new URL('/home', request.url))
    }

    // API routes: intercept with mock responses (bypass all route handlers)
    if (pathname.startsWith('/api/')) {
      // Mock NextAuth session endpoint (used by useSession() client-side)
      if (pathname === '/api/auth/session') {
        return NextResponse.json({
          user: { id: 'demo-user', name: 'Admin Demo', email: 'admin@demo.proxcenter.io', role: 'super_admin', image: null },
          expires: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        })
      }

      // For /api/v1/* routes, return mock data directly from the interceptor
      const mockResponse = demoResponse(request)
      if (mockResponse) return mockResponse

      // For non-v1 API routes, pass through with demo header. This branch
      // returns before the normal-mode strip below ever runs, and a demo
      // build has real route handlers behind it (the /api/v1/public/*
      // routes this task adds) — so the resolver must not be the only
      // thing standing between a forged x-pxc-* header and a handler.
      const requestHeaders = new Headers(request.headers)
      stripPxcHeaders(requestHeaders)
      requestHeaders.set('x-demo-mode', 'true')

      return NextResponse.next({
        request: { headers: requestHeaders },
      })
    }

    // Page routes: skip all auth checks, just handle locale
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/_next') && !pathname.startsWith('/images') && !pathname.startsWith('/favicon') && !pathname.includes('.')) {
      const locale = getLocale(request)
      const response = NextResponse.next()

      if (!request.cookies.get('NEXT_LOCALE')) {
        response.cookies.set('NEXT_LOCALE', locale, {
          path: '/',
          maxAge: 60 * 60 * 24 * 365,
          sameSite: 'lax'
        })
      }

      return response
    }

    // Static assets etc. — pass through
    return NextResponse.next()
  }

  // === HA VIP REDIRECT ===
  // Loop guard: the VIP host itself and every exempt host pass through, so
  // a redirected request can never be redirected again (Ch2 regression I1).
  // Not while the keys are unavailable: every orchestrator then stops, the
  // VIP goes with them, and a node address serves the recovery itself.
  if (HA_ENABLED && !HA_REDIRECT_DISABLED && VIP && !keyringUnavailable()) {
    const rawHost = request.headers.get('host') || ''
    const host = rawHost.replace(/:\d+$/, '').toLowerCase()

    if (host !== VIP && !REDIRECT_EXEMPT_HOSTS.has(host)) {
      // The ACME HTTP-01 challenge is exempt for a reason the health routes
      // do not share: the CA fetches it from the public internet, on the name
      // being certified, which is generally NOT the NEXTAUTH_URL host the
      // exempt list above covers. Redirected, it lands on the VIP -- private
      // on most installs, so unreachable from outside, and over HTTPS it would
      // first have to get past the self-signed certificate this very challenge
      // exists to replace. Both spellings: the path a CA fetches and the route
      // next.config.mjs rewrites it onto.
      const isExemptPath = pathname === '/api/health'
        || pathname.startsWith('/api/health/')
        || pathname.startsWith('/api/v1/ha/')
        || pathname.startsWith('/.well-known/acme-challenge/')
        || pathname.startsWith('/api/acme/challenge/')
      if (!isExemptPath) {
        const search = request.nextUrl.search || ''
        return NextResponse.redirect(`${HA_REDIRECT_ORIGIN}${pathname}${search}`, 302)
      }
    }
  }

  // === NORMAL MODE (existing behavior) ===

  const isApiPath = pathname.startsWith('/api/')

  // API tokens, gesture 1 (spec section 6): strip EVERY inbound x-pxc-*
  // header, FIRST instruction of the normal-mode API path. Absolute rule: no
  // NextResponse.next() on any /api/* path is ever emitted with unsanitized
  // client headers. Trusted values are re-set below only by the bounded
  // derogation.
  const requestHeaders = new Headers(request.headers)
  if (isApiPath) {
    stripPxcHeaders(requestHeaders)
  }

  // No early return for the storage upload route any more (GHSA-hh9f-5mj2-8jfp).
  // It used to leave here, before the session read, on a substring test that
  // other routes could spell through their dynamic segments, so the 2FA
  // enrollment gate below never applied to it. The shortcut bought nothing: an
  // upload goes in 5 MB chunks, far under the size the proxy buffers, and the
  // session read below only decodes the cookie.

  // Vérifier si c'est une route publique
  const isPublicRoute = publicRoutes.some(route => pathname.startsWith(route))
  // While the keys are unavailable, signing in may itself need sealed secrets
  // (TOTP seed, LDAP or OIDC secret): the recovery route checks the recovery
  // key itself, so it is reached without a session (roadmap#311).
  const isPublicApiRoute = publicApiRoutes.some(route => pathname.startsWith(route))
    || (pathname === KEY_RECOVER_ROUTE && keyringUnavailable())

  // Assets et fichiers statiques.
  //
  // The extension rule used to be a bare pathname.includes("."), which made a
  // dot ANYWHERE in the path enough to be called an asset, including in an
  // /api path, which then rode the early return below and reached its route
  // handler without ever passing the JWT check (GHSA-79j6-v2r5-5pw5). Dots in
  // an API path are ordinary here, not exotic: Proxmox node names accept them
  // (assertNodeName, lib/ssh/validate.ts) and the guest routes carry the node
  // name inside their connId:type:node:vmid segment. Two things changed: /api
  // is never an asset, and elsewhere only a real trailing file extension from
  // the list below counts, so a dotted dynamic segment cannot pose as a file.
  const isAsset = pathname.startsWith("/_next") ||
                  pathname.startsWith("/images") ||
                  pathname.startsWith("/favicon") ||
                  (!isApiPath && STATIC_FILE_EXT.test(pathname))

  // Handle locale detection for non-API routes
  if (!pathname.startsWith("/api/") && !isAsset) {
    const locale = getLocale(request)
    const response = NextResponse.next()

    // Set locale cookie if not present
    if (!request.cookies.get('NEXT_LOCALE')) {
      response.cookies.set('NEXT_LOCALE', locale, {
        path: '/',
        maxAge: 60 * 60 * 24 * 365, // 1 year
        sameSite: 'lax'
      })
    }

    // Continue to auth check below, but with the response that has the cookie
    if (isPublicRoute) {
      return response
    }

    // Vérifier le token JWT
    const token = await getToken({
      req: request,
      secret: AUTH_SECRET,
      cookieName: sessionCookieName()
    })

    // Si pas de token, rediriger vers login
    if (!token) {
      const loginUrl = new URL("/login", request.url)

      loginUrl.searchParams.set("callbackUrl", pathname)

      return NextResponse.redirect(loginUrl)
    }

    // Absolute cap, checked here so it also holds for page navigation. getToken
    // only decodes the JWT (jwt/index.js:118) — no callbacks, so the read-path
    // validation never runs for the proxy. authAt makes the one deadline
    // that matters against a stolen cookie enforceable with pure arithmetic,
    // keeping this file Prisma-free. isPastAbsoluteCap is the
    // same predicate lib/auth/sessions.ts:evaluateSession uses for the DB-backed
    // row's createdAt, so the two never drift into separately-worded copies of
    // one rule.
    //
    // A token without authAt is left alone: the read path refuses it anyway,
    // and redirecting here as well risks a loop. This code only runs past the
    // isPublicRoute early-return above, so /login itself can never be
    // redirected by this check.
    if (token.authAt && isPastAbsoluteCap(Number(token.authAt))) {
      const url = request.nextUrl.clone()

      url.pathname = "/login"
      url.search = ""

      return NextResponse.redirect(url)
    }

    if (token.mustEnroll2fa && !isEnrollBypass(pathname)) {
      return NextResponse.redirect(new URL("/profile/2fa/enrollment", request.url))
    }

    return response
  }

  // Gesture 3: bounded API-token derogation, kept BEFORE the early return
  // below so the OPTIONS 405 and the header stamping always win over it. The
  // proxy never validates the token (no DB round-trip here, by design): it only
  // matches the path via the shared matcher and stamps the internal headers;
  // hash, license, tenant, scopes and quota live in getPrincipal().
  const hasApiTokenBearer =
    isApiPath && (request.headers.get('authorization') || '').startsWith('Bearer pxc_')
  if (isApiPath) {
    const allow = allowHeaderForPath(pathname)
    if (allow) {
      // Server-to-server only (spec section 8): explicit 405 to any OPTIONS
      // on the exposed surface, answered by the proxy itself.
      if (request.method === 'OPTIONS') {
        return NextResponse.json(
          { error: 'Preflight not supported: API tokens are server to server', method: 'OPTIONS' },
          { status: 405, headers: { Allow: allow } },
        )
      }
      if (hasApiTokenBearer) {
        const matched = matchPublicApiPath(pathname, request.method)
        if (!matched.ok) {
          return NextResponse.json(
            { error: 'Method not allowed for this API token route', method: request.method },
            { status: 405, headers: { Allow: allow } },
          )
        }
        // Precedent for request-header injection in this file: demo mode
        // (lines 153-158). Neither the cookie 401 nor the 2FA enrollment
        // gate applies to this branch.
        requestHeaders.set('x-pxc-method', request.method)
        requestHeaders.set('x-pxc-path', pathname)
        requestHeaders.set('x-pxc-entry', matched.entryId as string)
        return NextResponse.next({ request: { headers: requestHeaders } })
      }
    }
  }

  // A Bearer pxc_ outside the allowlist derogates to NOTHING: it falls through
  // to the JWT check below and gets the same cookie 401 as anyone else. It no
  // longer needs to be excluded from the asset branch by hand either: isAsset
  // and isApiPath are now mutually exclusive by construction, so no /api path
  // can be rescued as a file.
  if (isPublicRoute || isPublicApiRoute || isAsset) {
    return NextResponse.next(isApiPath ? { request: { headers: requestHeaders } } : undefined)
  }

  // Vérifier le token JWT pour les API
  const token = await getToken({
    req: request,
    secret: AUTH_SECRET,
    cookieName: sessionCookieName()
  })

  // Si pas de token, retourner 401 pour les API
  if (!token) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Not authenticated" },
        { status: 401 }
      )
    }

    const loginUrl = new URL("/login", request.url)

    loginUrl.searchParams.set("callbackUrl", pathname)

    return NextResponse.redirect(loginUrl)
  }

  if (token.mustEnroll2fa && !isEnrollBypass(pathname)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "ENROLLMENT_REQUIRED", redirect: "/profile/2fa/enrollment" },
        { status: 403 }
      )
    }
    return NextResponse.redirect(new URL("/profile/2fa/enrollment", request.url))
  }

  // Utilisateur authentifié, continuer (sanitized headers on API paths)
  return NextResponse.next(isApiPath ? { request: { headers: requestHeaders } } : undefined)
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public files (images, etc.)
     */
    "/((?!_next/static|_next/image|favicon.ico|images/).*)",
  ],
}
