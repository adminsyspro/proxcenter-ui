/**
 * Messages of the /broker/v1 routes (roadmap#285, lot 1a). The routes parse
 * request bodies with these schemas, and scripts/gen-broker-schema.ts turns
 * them into broker-v1.schema.json, which schema.test.ts holds equal to the
 * portal's contract (proxcenter-vdi, contract/broker-v1.schema.json).
 *
 * Only zod is imported here: the generator loads this file with Node alone.
 * Where ProxCenter accepts more than a conforming portal sends, the schema
 * says so (see schema.test.ts, knownDifferences).
 */
import { z } from 'zod'

// ---- Shared ----------------------------------------------------------------

export const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).meta({ description: 'Opaque identifier (UUID today). Safe as a single path segment.' })
/** How a desktop is reached: RDP to its own system. */
export const Protocol = z.enum(['rdp'])
export const PowerAction = z.enum(['start', 'reboot', 'reset', 'logoff'])
export const ErrorCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).meta({ description: 'Bare error code, never a name outside the caller\'s tenant. Known codes: no_token, bad_token, unknown_portal, source_refused, bad_signature, bad_audience, expired, clock_skew, replay, binding_mismatch, feature_required, not_resolved, user_disabled, not_entitled, not_found, desktop_off, desktop_starting, desktop_not_prepared, portal_outdated, session_elsewhere, signed_out, desktop_start_failed, console_unavailable, power_failed, invalid_input, rate_limited, payload_too_large, too_many_favorites, preferences_too_large, agent_unavailable, logoff_unsupported, restart_forbidden, credentials_used, windows_account_failed, pool_networks_missing, address_not_in_pool_networks, realm_not_served, portal_sources_missing, windows_password_required, windows_account_not_found, windows_account_disabled, windows_account_local_twin, windows_domain_unreachable, domain_unavailable, apps_full, apps_unavailable, app_not_ready.' })
/** DNS name of a domain, either case. */
export const dnsName = () => z.string().max(253).regex(/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/)
/** sAMAccountName of a user. */
const domainUsername = () => z.string().min(1).max(20)

export const ErrorBody = z.strictObject({
  error: ErrorCode,
  account: z.strictObject({ username: domainUsername(), domain: dnsName() }).optional().meta({ description: 'Only with windows_password_required: the domain account whose password the portal must ask for.' }),
})
  .refine(b => b.account === undefined || b.error === 'windows_password_required', { message: 'account goes with windows_password_required only', path: ['account'] })
  .meta({ description: 'Body of every 4xx and 5xx response.', dependentSchemas: { account: { properties: { error: { const: 'windows_password_required' } } } } })

const okData = z.strictObject({ ok: z.literal(true) })
const nonNegativeInt = () => z.number().int().min(0)

// ---- status ----------------------------------------------------------------

export const StatusResponse = z.strictObject({
  data: z.strictObject({
    apiVersion: z.literal(1),
    minPortalVersion: z.string().max(64),
    serverVersion: z.string().max(64),
    licensed: z.boolean(),
    serverTime: nonNegativeInt(),
    portal: z.strictObject({
      loginMessage: z.string().max(1000).nullable().meta({ description: 'Admin message for the sign-in page, plain text with line breaks. null = none.' }),
      supportText: z.string().max(200).nullable(),
      supportUrl: z.string().max(2048).regex(/^https:\/\//).nullable().meta({ description: 'Support link, https only.' }),
    }).optional().meta({ description: 'Always sent by this broker; optional on the reading side so neighbouring versions understand each other. The settings of the calling portal only, never another portal\'s. Nulls when unset.' }),
  }),
}).meta({ description: 'GET /broker/v1/status. Only route that answers without a licence (licensed: false). serverTime in Unix milliseconds.' })

// ---- me/resolve --------------------------------------------------------------

export const MAX_GROUPS = 500
export const MAX_GROUP_LENGTH = 512

/** Groups past the 500th, empty, over-long or repeated are dropped by the route, not refused. */
export const ResolveRequest = z.strictObject({
  email: z.string().max(320),
  emailVerified: z.boolean().nullable().optional(),
  name: z.string().max(256),
  groups: z.array(z.string().min(1).max(MAX_GROUP_LENGTH)),
}).meta({ description: 'POST /broker/v1/me/resolve. The identity (realm, sub) comes from the usr claim; this body carries the profile from the IdP. emailVerified is what the IdP says of the address, null when it says nothing; absent, the address is not believed. ProxCenter keeps the first 500 distinct groups.' })

export const ResolveResponse = z.strictObject({
  data: z.strictObject({
    vdiUserId: Id,
    tenantId: z.string().min(1).max(128),
    entitledPools: z.number().int().min(1),
  }),
}).meta({ description: 'VdiUser upserted from usr and the profile body. 403 not_entitled when no pool is entitled: a new user is not created, and only the groups of a known one are written.' })

// ---- me/desktops -------------------------------------------------------------

export const DesktopOs = z.strictObject({
  type: z.enum(['windows', 'linux', 'other']),
  name: z.string().max(128).nullable(),
})

export const Desktop = z.strictObject({
  id: Id,
  name: z.string().max(128),
  state: z.enum(['provisioning', 'ready', 'assigned', 'in_use', 'deleting', 'error']),
  power: z.string().regex(/^[a-z_]{1,32}$/),
  lastSessionEndAt: z.string().nullable().meta({ format: 'date-time' }),
  cpu: z.number().min(0).nullable(),
  maxcpu: nonNegativeInt().nullable(),
  mem: nonNegativeInt().nullable(),
  maxmem: nonNegativeInt().nullable(),
  uptime: nonNegativeInt().nullable(),
}).meta({ description: 'The caller\'s desktop of a pool. power comes from the inventory cache. lastSessionEndAt is an ISO 8601 string. Figures are null when the inventory has none.' })

export const DesktopCard = z.strictObject({
  poolId: Id,
  poolName: z.string().max(128),
  protocols: z.array(Protocol).meta({ uniqueItems: true, description: 'Empty: the caller cannot open it. The pool was made before RDP, or the desktop is not prepared yet.' }),
  os: DesktopOs,
  desktop: Desktop.nullable(),
  available: nonNegativeInt(),
  canRestart: z.boolean().optional().meta({ description: 'Whether the caller may restart their desktop of this pool (reboot and reset). Always sent by this broker; absent means yes.' }),
}).meta({ description: 'One entitled pool: the caller\'s desktop (or null) and how many desktops are free and can be opened (0 in a pool made before RDP).' })

export const DesktopsResponse = z.strictObject({ data: z.array(DesktopCard) }).meta({ description: 'GET /broker/v1/me/desktops.' })

// ---- me/pools/{poolId}/connect -------------------------------------------------

/** The rules of a pool that a portal applies itself, and must say it does. */
const enforces = z.array(z.enum(['redirections', 'watermark'])).max(16).default([])

/** start is optional here (default true, plan brief); the contract has a conforming portal always send it. */
export const ConnectRequest = z.strictObject({
  protocol: Protocol,
  start: z.boolean().default(true),
  takeover: z.boolean().default(true),
  replaces: Id.optional(),
  passwordFor: dnsName().nullable().default(null),
  enforces,
}).meta({ description: 'POST /broker/v1/me/pools/{poolId}/connect. passwordFor: DNS name of the domain the portal holds a password for, null or absent when none. start: false is a console reconnecting (409 desktop_off when the desktop is off). start: false is also refused with 409 signed_out when the user\'s session on a Linux desktop was closed, from inside or by logoff, and start: true opens a session again. takeover (default true): close any other open session of the desktop first (4409); false: 409 session_elsewhere while another session of the desktop is open. replaces: the vdiSessionId the console held, closed when it is the caller\'s and never counted as open elsewhere. enforces: the rules this portal applies itself; a pool that has one it does not name answers 409 portal_outdated.' })

export const DesktopRef = z.strictObject({ id: Id, name: z.string().max(128) })

/** A literal IPv4 or IPv6 address, never a name. */
const literalIp = () =>
  z.string().max(45)
    .refine(v => z.ipv4().safeParse(v).success || z.ipv6().safeParse(v).success, { message: 'a literal IP address' })
    .meta({ anyOf: [{ format: 'ipv4' }, { format: 'ipv6' }] })

/** A published application, by the name shown. */
const appRef = () => z.strictObject({ id: Id, name: z.string().min(1).max(120) })

export const RdpTicketData = z.strictObject({
  protocol: z.literal('rdp'),
  vdiSessionId: Id,
  host: literalIp(),
  port: z.number().int().min(1).max(65535),
  remoteApp: z.strictObject({
    program: z.string().min(1).max(260).nullable(),
    args: z.string().min(0).max(1024).nullable(),
    dir: z.string().min(1).max(260).nullable(),
  }).nullable(),
  certFingerprint: z.string().regex(/^sha256:([0-9a-f]{2}:){31}[0-9a-f]{2}$/),
  expiresAt: nonNegativeInt(),
  desktop: DesktopRef,
  app: appRef().nullable(),
  idleMinutes: z.number().int().min(1).max(1440).nullable(),
  redirections: z.strictObject({
    clipboardToDesktop: z.boolean(),
    clipboardFromDesktop: z.boolean(),
    filesToDesktop: z.boolean(),
    filesFromDesktop: z.boolean(),
    printing: z.boolean(),
  }),
  watermark: z.strictObject({ user: z.string().min(1).max(256).nullable(), machine: z.string().min(1).max(128).nullable(), address: z.boolean(), date: z.boolean() }).nullable(),
}).meta({ description: 'What a connect answers: the portal reaches the desktop at host:port (a literal IP address, never a name) and speaks RDP. No account and no password here: the portal fetches them once with POST .../credentials. certFingerprint is the server certificate the connection must present. remoteApp is null for a full desktop, and never on a pool of applications: program is then what opens app. program is null only together with app: null, to resume what is open without starting anything: a portal never opens it as a full desktop. On such a pool, desktop.name is the name of the pool. idleMinutes: the portal cuts the session after that long without any input of the user, null for never; it is read at each opening. redirections: what may go in and out of the session, each way; the portal holds the session to it itself, whatever the page or the client asks, and refuses to open one it cannot hold. Files travel through the clipboard, and are never allowed a way it is not. watermark: what the portal writes over the session, null for nothing: user and machine as they are given, null to leave them out, and with address and date the address of the user\'s device and the moment of the opening, as the portal knows them.' })

export const ConnectResponse = z.strictObject({ data: RdpTicketData }).meta({
  description: 'POST /broker/v1/me/pools/{poolId}/connect, and POST /broker/v1/me/app-pools/{poolId}/connect, where one session is of one person on the pool. expiresAt in Unix milliseconds. vdiSessionId is the VdiSession this connect opened, as listed by GET /broker/v1/me/sessions. One session per desktop: before opening, the broker ends any other open session of the same desktop, whichever device or portal holds it, with closeReason \'replaced\', and the portal that relays it closes it (4409), unless the request says takeover: false (then 409 session_elsewhere). A session lives while the portal sends heartbeats (every 30 s); the broker ends it after 90 s without one.',
})

// ---- me/apps, me/app-pools/{poolId}/connect, me/sessions/{sessionId}/launch ----------

/** `program`: the bare file name, never where it is. */
export const App = z.strictObject({
  id: Id,
  name: z.string().min(1).max(120),
  poolId: Id,
  poolName: z.string().max(128),
  icon: z.string().max(8192).regex(/^[A-Za-z0-9+/]+={0,2}$/).nullable(),
  program: z.string().min(1).max(260).regex(/^[^\\/:]+$/),
  identity: z.string().min(1).max(128).nullable(),
  ready: z.boolean(),
}).meta({ description: 'One published application the caller may open. icon: a PNG of 64 px in base64, null when it has none or when the answer would be too long. program (file name, lower case) and identity (System.AppUserModel.ID) tell which window belongs to it. ready: by what ProxCenter last saw, a server would open it for the caller, full or not: one that is open to new people, or the one the caller is on, even in maintenance. False while the server the caller is on is missing.' })

export const AppsResponse = z.strictObject({ data: z.array(App) }).meta({ description: 'GET /broker/v1/me/apps: by name, 900 KiB at most. Past that, the icons left are null.' })

export const AppConnectRequest = z.strictObject({
  appId: Id.optional(),
  takeover: z.boolean().default(true),
  replaces: Id.optional(),
  passwordFor: dnsName().nullable().default(null),
  enforces,
}).meta({ description: 'POST /broker/v1/me/app-pools/{poolId}/connect. appId: the application to open; absent, what the caller has open there is resumed, and nothing is started (409 signed_out when nothing is left). takeover (default true): close any other open session of the same person on this pool first; false: 409 session_elsewhere while there is one. replaces, passwordFor and enforces as in ConnectRequest. 409 apps_full (no place left), apps_unavailable (no server for it), app_not_ready (not on the server yet), desktop_starting (ask again).' })

export const LaunchRequest = z.strictObject({ appId: Id }).meta({ description: 'POST /broker/v1/me/sessions/{sessionId}/launch. One more application, of the same pool, in an open session of the caller that this portal relays. 409 app_not_ready when its server does not have it. 30 per minute per VdiUser.' })

export const LaunchResponse = z.strictObject({
  data: z.strictObject({ app: appRef(), program: z.string().min(1).max(260) }),
}).meta({ description: 'program is what the session starts, as in remoteApp of RdpTicketData.' })

// ---- me/sessions/{sessionId}/credentials ------------------------------------------------

const ManagedCredentials = z.strictObject({ kind: z.literal('managed'), username: z.string().min(1).max(20), password: z.string().min(1).max(128) })
/** No password: the portal holds the user's own, ProxCenter never sees it. */
const DomainCredentials = z.strictObject({ kind: z.literal('domain'), username: domainUsername(), domain: dnsName(), netbios: z.string().min(1).max(15) })

export const CredentialsResponse = z.strictObject({
  data: z.discriminatedUnion('kind', [ManagedCredentials, DomainCredentials]),
}).meta({ description: 'POST /broker/v1/me/sessions/{sessionId}/credentials (empty body). The account the portal opens an rdp session of the caller with, once per session; the password never reaches the browser. kind managed: a local account ProxCenter created on the desktop. kind domain: the user\'s own account of the domain the desktop joined, without its password, which the portal holds. A portal refuses a kind it does not know. 404 not_found when the session is not the caller\'s or not open, 409 credentials_used when already fetched.' })

// ---- me/sessions/{sessionId}/end (sessions a portal relays) ----------------------------

export const END_REASONS = ['closed', 'exit', 'replaced', 'auth_failed', 'unreachable', 'logout', 'shutdown'] as const
export const EndRequest = z.strictObject({ reason: z.enum(END_REASONS) }).meta({
  description: 'POST /broker/v1/me/sessions/{sessionId}/end. The portal reports that a session it relayed itself (rdp) has ended, and why; the broker closes the VdiSession with that closeReason. 204 on success (also when it was already ended), 404 not_found for a session that is not the caller\'s.',
  examples: [{ reason: 'exit' }, { reason: 'unreachable' }],
})

// ---- me/desktops/{desktopId}/power ------------------------------------------------

export const PowerRequest = z.strictObject({ action: PowerAction }).meta({ description: 'POST /broker/v1/me/desktops/{desktopId}/power. A reboot of a stopped desktop becomes a start. reset (hard reset) of a stopped desktop is 409 desktop_off. logoff signs the user out of the desktop (QEMU guest agent), on Windows desktops and on Linux desktops prepared for RDP; the desktop stays on and assigned; its open sessions end (4410, closeReason logged_off). 409 logoff_unsupported on any other desktop, 409 desktop_off when it is off, 409 agent_unavailable when the guest agent does not answer. 409 desktop_not_prepared to start, reboot and reset when the caller cannot open the desktop (its card has no protocol). reboot and reset are 403 restart_forbidden in a pool that does not allow them (canRestart false).' })

export const PowerResponse = z.strictObject({
  data: z.strictObject({ action: PowerAction, upid: z.string().max(256).nullable() }),
})

// ---- audit -----------------------------------------------------------------------

export const AuditRequest = z.strictObject({
  event: z.enum(['login_failed', 'logout']),
  realm: z.string().min(1).max(128),
  sub: z.string().max(256).optional(),
  email: z.string().max(320).optional(),
  reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
}).meta({ description: 'POST /broker/v1/audit. usr is optional (login_failed has none). 30 per minute per portal.' })

export const AuditResponse = z.strictObject({ data: okData })

// ---- me/preferences, me/sessions -------------------------------------------------

export const MAX_FAVORITES = 50
export const MAX_PREFERENCES_BYTES = 4096

export const KEYBOARD_LAYOUTS = ['en-us', 'en-gb', 'fr-fr', 'fr-be', 'fr-ch', 'de-de', 'de-ch', 'es-es', 'ko-kr', 'zh-cn'] as const

export const Preferences = z.strictObject({
  version: z.literal(1),
  favorites: z.array(Id).max(MAX_FAVORITES).refine(a => new Set(a).size === a.length, 'favorites must be unique').meta({ uniqueItems: true }),
  view: z.enum(['detailed', 'dense', 'compact', 'tiles']),
  theme: z.enum(['light', 'dark', 'system']),
  locale: z.enum(['en', 'fr', 'de', 'es', 'ko', 'zh-CN']).nullable(),
  highResolution: z.boolean().optional().meta({ description: 'High resolution mode: the desktop is shown sharp on high density screens (the user sets the scaling on the desktop). Optional: absent means false.' }),
  autoConnect: z.boolean().optional().meta({ description: 'Open the desktop on its own at sign-in when the user has a single one. Optional: absent means false.' }),
  keyboardLayout: z.enum(KEYBOARD_LAYOUTS).nullable().optional().meta({ description: 'Keyboard layout of RDP desktops. Optional: absent or null means automatic.' }),
}).meta({ description: 'The user\'s portal settings, stored by ProxCenter on the VdiUser so they follow the user across devices. favorites are pool ids. locale null = browser language.' })

export const PreferencesRequest = z.object(Preferences.shape).meta({ description: 'PUT /broker/v1/me/preferences. Replaces everything (last writer wins). Keys this broker does not know are ignored and not stored, so a newer portal can save its preferences here. 400 invalid_input, 400 too_many_favorites (more than 50, tested first), 413 preferences_too_large (body over 4 KiB); pool ids the user is no longer entitled to are dropped. 30 writes per minute per VdiUser.' })

export const PreferencesResponse = z.strictObject({ data: Preferences }).meta({ description: 'GET /broker/v1/me/preferences (the defaults when nothing is stored) and PUT /broker/v1/me/preferences (the object actually stored, favorites filtered).' })

/** How many names of applications a session keeps. */
export const MAX_SESSION_APPS = 20

export const SessionInfo = z.strictObject({
  id: Id,
  desktopId: Id,
  desktopName: z.string().max(128),
  poolId: Id,
  poolName: z.string().max(128),
  protocol: Protocol,
  startedAt: nonNegativeInt(),
  clientIp: z.string().max(64),
  apps: z.array(z.string().min(1).max(120)).max(MAX_SESSION_APPS).optional(),
}).meta({ description: 'One open VdiSession of the calling VdiUser, opened from any device or portal. id is the vdiSessionId of the connect answer. startedAt in Unix milliseconds. apps: only on a pool of applications, the names of the last ones opened from a portal, in order, maybe none; desktopName is then the name of the pool.' })

export const SessionsResponse = z.strictObject({ data: z.array(SessionInfo) }).meta({ description: 'GET /broker/v1/me/sessions: the caller\'s open sessions, most recent first.' })

export const DisconnectResponse = z.strictObject({ data: okData }).meta({ description: 'POST /broker/v1/me/sessions/{sessionId}/disconnect (empty body). Ends the session (closeReason disconnected), whichever device or portal holds it: the portal that relays it finds it closed at its next heartbeat. The desktop is not touched. Not the caller\'s or no longer open: bare 404 not_found.' })

// ---- Document --------------------------------------------------------------------

/** Messages of broker-v1.schema.json, in document order. */
export const BROKER_DEFS = {
  Id, Protocol, PowerAction, ErrorCode, ErrorBody,
  StatusResponse,
  ResolveRequest, ResolveResponse,
  DesktopOs, Desktop, DesktopCard, DesktopsResponse,
  ConnectRequest, DesktopRef, RdpTicketData, ConnectResponse, CredentialsResponse,
  App, AppsResponse, AppConnectRequest, LaunchRequest, LaunchResponse,
  EndRequest,
  PowerRequest, PowerResponse,
  AuditRequest, AuditResponse,
  Preferences, PreferencesRequest, PreferencesResponse,
  SessionInfo, SessionsResponse, DisconnectResponse,
}

/** Routes ProxCenter serves (lot 1a, first pass), with their messages. */
export const BROKER_ROUTES = {
  'GET /broker/v1/status': { usr: 'absent', response: 'StatusResponse' },
  'POST /broker/v1/me/resolve': { usr: 'required', request: 'ResolveRequest', response: 'ResolveResponse' },
  'POST /broker/v1/me/signout': { usr: 'required', response: '204 no content', description: 'Empty body. The browser session of the usr claim was signed out: from then on every call for it is 401 not_resolved, but this one and the end of a session. 204 also when it was signed out before, 400 invalid_input when the claim names no session.' },
  'GET /broker/v1/me/desktops': { usr: 'required', response: 'DesktopsResponse' },
  'POST /broker/v1/me/pools/{poolId}/connect': { usr: 'required', request: 'ConnectRequest', response: 'ConnectResponse' },
  'POST /broker/v1/me/desktops/{desktopId}/power': { usr: 'required', request: 'PowerRequest', response: 'PowerResponse' },
  'POST /broker/v1/audit': { usr: 'optional', request: 'AuditRequest', response: 'AuditResponse' },
  'GET /broker/v1/me/preferences': { usr: 'required', response: 'PreferencesResponse' },
  'PUT /broker/v1/me/preferences': { usr: 'required', request: 'PreferencesRequest', response: 'PreferencesResponse' },
  'GET /broker/v1/me/sessions': { usr: 'required', response: 'SessionsResponse' },
  'POST /broker/v1/me/sessions/{sessionId}/disconnect': { usr: 'required', response: 'DisconnectResponse' },
  'POST /broker/v1/me/sessions/{sessionId}/heartbeat': { usr: 'required', response: '204 no content', description: 'Empty body. The portal tells the broker that a session it relays itself (rdp) is alive: once when the console socket opens, before the desktop is dialled, then every 30 s; the broker ends a session after 90 s without one. 204 on success, 409 session_elsewhere when the session was closed because another one took the desktop over, 404 not_found when it is not the caller\'s or no longer open.' },
  'POST /broker/v1/me/sessions/{sessionId}/end': { usr: 'required', request: 'EndRequest', response: '204 no content' },
  'POST /broker/v1/me/sessions/{sessionId}/credentials': { usr: 'required', response: 'CredentialsResponse' },
  'GET /broker/v1/me/apps': { usr: 'required', response: 'AppsResponse' },
  'POST /broker/v1/me/app-pools/{poolId}/connect': { usr: 'required', request: 'AppConnectRequest', response: 'ConnectResponse' },
  'POST /broker/v1/me/sessions/{sessionId}/launch': { usr: 'required', request: 'LaunchRequest', response: 'LaunchResponse' },
  'any error': { response: 'ErrorBody' },
}
