/**
 * Speaking to a tenant's Active Directory (roadmap#285): the computers of the
 * desktops and the accounts of their users.
 *
 * LDAPS only, on 636, TLS 1.2 or later, the certificate and the name of the
 * controller always verified. ProxCenter writes in the OU of the domain only,
 * and only on computers it made: known by their GUID and by their description
 * (`computerMarker`).
 *
 * The service account signs in once per call. A controller has to answer before
 * the password is sent, and once it is, no other one gets it, unless this one says
 * that it is busy or not available, and so has not judged it: each try of a
 * wrong password counts towards the lockout of the account.
 *
 * Nothing the directory says leaves this file: an error is a bare code, without
 * its cause, because a cause is printed with the error that carries it.
 */
import tls from 'node:tls'

import type { VdiDomain } from '@prisma/client'
import {
  AndFilter, Attribute, Change, Client, Control, DN, EqualityFilter, type Entry, type Filter, NotFilter, PresenceFilter, ResultCodeError, type SearchOptions,
} from 'ldapts'

import { decryptSecret } from '@/lib/crypto/secret'

/** What it takes to speak to a domain: a stored one, or what a dialog holds. */
export type DirectoryDomain = Pick<VdiDomain, 'dnsName' | 'controllers' | 'caPem' | 'bindUser' | 'bindPasswordEnc' | 'computersOu'>

/** A user of the domain, as Windows knows them. */
export type DomainUser = { guid: string; sid: string; accountName: string; disabled: boolean }

export type DirectoryErrorCode = 'ad_unreachable' | 'ad_certificate' | 'ad_bind_refused' | 'ad_refused' | 'ad_name_taken'

export class DirectoryError extends Error {
  /** `signingIn`: the controller had answered, the sign-in is what failed. `locked`: the account is, whatever its password. */
  constructor(readonly code: DirectoryErrorCode, readonly signingIn = false, readonly locked = false) {
    super(code)
    this.name = 'DirectoryError'
  }
}

/** Indirection for tests (a directory of this process, short waits). */
export const _impl = {
  connect: tls.connect as typeof tls.connect,
  /** Address, connection and TLS. */
  connectTimeout: 5_000,
  /** Each operation, the sign-in included. */
  timeout: 8_000,
}

const PORT = 636
/** Deletes an entry with what is under it. */
const TREE_DELETE = '1.2.840.113556.1.4.805'

const RESULT = { invalidCredentials: 49, busy: 51, unavailable: 52, noSuchObject: 32, notAllowedOnNonLeaf: 66, alreadyExists: 68 }
const WORKSTATION_TRUST_ACCOUNT = '4096'
const ACCOUNT_DISABLED = 0x2
/** Where Active Directory says that the account is locked, in the text of a refused sign-in. */
const LOCKED = /\bdata 775\b/

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Description of the computer of a desktop: says in the directory that it is ours, and whose. */
export const computerMarker = (desktopId: string) => `ProxCenter VDI ${desktopId}`

// ---- names -----------------------------------------------------------------------------

/**
 * A distinguished name as an administrator types it (RFC 4514), or null. What
 * no OU needs is refused: several attributes in one part, quoted values, control
 * characters. Its `toString` escapes every value again, the attributes in capitals.
 */
export function parseDn(text: string): DN | null {
  const dn = new DN()
  let rest = text
  for (;;) {
    const part = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=\s*((?:[^\\,+"<>;\u0000-\u001f\u007f]|\\[0-9A-Fa-f]{2}|\\[ "#+,;<=>\\])+)(,|$)/.exec(rest)
    if (!part) return null
    const value = unescapeDn(part[2])
    if (!value) return null
    dn.addPairRDN(part[1].toUpperCase(), value)
    if (part[3] === '') return dn
    rest = rest.slice(part[0].length)
  }
}

/** The value written in a DN, null when its bytes are no text. */
function unescapeDn(raw: string): string | null {
  // Spaces around a value mean nothing, unless the last one is escaped.
  const text = raw.replace(/((?:^|[^\\])(?:\\\\)*)\s+$/, '$1')
  const bytes = Buffer.concat([...text.matchAll(/\\([0-9A-Fa-f]{2})|\\(.)|([^\\]+)/g)].map(([, hex, char, plain]) => (hex ? Buffer.from(hex, 'hex') : Buffer.from(char ?? plain))))
  try {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /[\u0000-\u001f\u007f]/.test(value) ? null : value
  } catch {
    return null
  }
}

/** `corp.example.com` as DC=corp,DC=example,DC=com. */
export function domainDn(dnsName: string): DN {
  const dn = new DN()
  for (const label of dnsName.split('.')) dn.addPairRDN('DC', label)
  return dn
}

/** Is this OU, or container, inside this very domain, and not in one below it? */
export function ouInDomain(ou: string, dnsName: string): boolean {
  const parts = parseDn(ou)?.getRDNs() ?? []
  const labels = dnsName.toLowerCase().split('.')
  const own = parts.length - labels.length
  return own > 0
    && parts.slice(0, own).every(p => p.get('DC') === undefined)
    && labels.every((label, i) => parts[own + i].get('DC')?.toLowerCase() === label)
}

function guidDn(guid: string): string {
  if (!GUID.test(guid)) throw new DirectoryError('ad_refused')
  return `<GUID=${guid.toLowerCase()}>`
}

// ---- values ----------------------------------------------------------------------------

/** The first value of an attribute; the library answers [] for one that is absent. */
const first = (entry: Entry, name: string): string | Buffer | null => {
  const value = entry[name]
  return (Array.isArray(value) ? value[0] : value) ?? null
}

const text = (entry: Entry, name: string): string | null => first(entry, name)?.toString() ?? null

function bytes(entry: Entry, name: string): Buffer {
  const value = first(entry, name)
  if (!Buffer.isBuffer(value)) throw new DirectoryError('ad_refused')
  return value
}

/** The first three groups of a GUID are little-endian: the same change reads and writes it. */
function swapGuid(b: Buffer): Buffer {
  const group = (start: number, end: number) => Buffer.from(b.subarray(start, end)).reverse()
  return Buffer.concat([group(0, 4), group(4, 6), group(6, 8), b.subarray(8)])
}

function readGuid(b: Buffer): string {
  if (b.length !== 16) throw new DirectoryError('ad_refused')
  return swapGuid(b).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

const writeGuid = (guid: string) => swapGuid(Buffer.from(guid.replaceAll('-', ''), 'hex'))

function readSid(b: Buffer): string {
  if (b.length < 8 || b.length !== 8 + b[1] * 4) throw new DirectoryError('ad_refused')
  const parts = Array.from({ length: b[1] }, (_, i) => b.readUInt32LE(8 + i * 4))
  return ['S', b[0], b.readUIntBE(2, 6), ...parts].join('-')
}

/** Windows wants it quoted, in UTF-16. */
const unicodePwd = (password: string) => new Attribute({ type: 'unicodePwd', values: [Buffer.from(`"${password}"`, 'utf16le')] })

const equal = (attribute: string, value: string) => new EqualityFilter({ attribute, value })
/** Addresses that differ by their accents only. */
const ALIKE_MAX = 20
/** What two addresses of one person have in common: they are the same when it is. */
export const sameAddress = (address: string) => address.normalize('NFC').toLowerCase()

/**
 * May the address of a user find their account? An administrator said so of the realm, and
 * its provider does not say the contrary of this address: people choose theirs in many of them.
 */
export const knownByAddress = (user: { emailVerified: boolean | null; realm: { emailsVerified: boolean } }) => user.realm.emailsVerified && user.emailVerified !== false
const anything = new PresenceFilter({ attribute: 'objectClass' })
/** A computer is a user too for the directory. */
const isUser = [equal('objectClass', 'user'), new NotFilter({ filter: equal('objectClass', 'computer') })]

// ---- errors ----------------------------------------------------------------------------

const answered = (e: unknown, code: number) => e instanceof ResultCodeError && e.code === code
const unavailable = (e: unknown) => answered(e, RESULT.busy) || answered(e, RESULT.unavailable)

/** Of an operation. Whatever is no answer of the directory is a connection that ended or a wait that was too long. */
function operationError(e: unknown): DirectoryError {
  if (e instanceof DirectoryError) return e
  return new DirectoryError(e instanceof ResultCodeError && !unavailable(e) ? 'ad_refused' : 'ad_unreachable')
}

/**
 * Of a controller that is not ready to take a password. Node names a refused certificate after
 * OpenSSL (CERT_HAS_EXPIRED, UNABLE_TO_VERIFY_LEAF_SIGNATURE), and a network
 * failure after the system (ECONNREFUSED, EAI_AGAIN, with the call that failed).
 */
function connectError(e: unknown): DirectoryError {
  if (e instanceof ResultCodeError) return new DirectoryError('ad_unreachable')
  const { code, syscall } = (e ?? {}) as { code?: unknown; syscall?: unknown }
  const certificate = code === 'ERR_TLS_CERT_ALTNAME_INVALID' || (typeof code === 'string' && !syscall && /^(?!ERR_)[A-Z]+(_[A-Z]+)+$/.test(code))
  return new DirectoryError(certificate ? 'ad_certificate' : 'ad_unreachable')
}

/** Of the sign-in itself: the controller has the password. Only `invalidCredentials` says something of it. */
function signInError(e: unknown): DirectoryError {
  if (!answered(e, RESULT.invalidCredentials)) return new DirectoryError('ad_unreachable', true)
  return new DirectoryError('ad_bind_refused', true, LOCKED.test((e as ResultCodeError).message))
}

// ---- connection ------------------------------------------------------------------------

let systemContext: tls.SecureContext | undefined

/** For a domain without a CA of its own: what Node trusts, and what the system does. Read once, as Node does. */
function systemCas(): tls.SecureContext {
  systemContext ??= tls.createSecureContext({ minVersion: 'TLSv1.2', ca: [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])] })
  return systemContext
}

function newClient(domain: DirectoryDomain, controller: string): Client {
  return new Client({
    url: `ldaps://${controller}:${PORT}`,
    connectTimeout: _impl.connectTimeout,
    timeout: _impl.timeout,
    // `<GUID=...>` is a name for Active Directory only.
    strictDN: false,
    createSecureConnection: _impl.connect,
    tlsOptions: {
      ...(domain.caPem ? { ca: domain.caPem, minVersion: 'TLSv1.2' as const } : { secureContext: systemCas() }),
      servername: controller,
      // Said here: NODE_TLS_REJECT_UNAUTHORIZED only changes the default.
      rejectUnauthorized: true,
    },
  })
}

/** An unreadable password (APP_SECRET changed) has to be typed again, like a refused one. */
function servicePassword(domain: DirectoryDomain): string {
  let password = ''
  try {
    password = decryptSecret(domain.bindPasswordEnc)
  } catch {
    // Refused below.
  }
  // A sign-in without a password succeeds, as nobody.
  if (!password) throw new DirectoryError('ad_bind_refused', true)
  return password
}

/** What a sign-in came to when another controller may still be asked: this one did not judge the password, or never got it. */
type NotSignedIn = DirectoryError | 'ended'
/** Runs `bind`, which sends the password, when its turn comes: see directorySignIn.ts. */
type SignIn = (bind: () => Promise<NotSignedIn | null>) => Promise<NotSignedIn | null>
/** Told of each controller that was asked: why nobody signs in there, or null for who did. */
type OnTried = (controller: string, error: DirectoryError | null) => void

/**
 * Signs in to the first controller that answers, and gives `work` the directory.
 * With `controller`, that one only; it must still be one of the domain's, since
 * it receives the password. Once the password is sent, silence or a connection
 * that ends moves nothing to another controller: one that is only slow to refuse
 * it would make a call cost several tries, and later `work` may have written.
 */
export async function withDirectory<T>(domain: DirectoryDomain, work: (d: Directory) => Promise<T>, options: { controller?: string; signIn?: SignIn; onTried?: OnTried } = {}): Promise<T> {
  const { controller: only, signIn = bind => bind(), onTried } = options
  const controllers = only === undefined ? domain.controllers : domain.controllers.filter(c => c === only)
  const password = servicePassword(domain)

  let refused = new DirectoryError('ad_unreachable')
  for (const controller of controllers) {
    const client = newClient(domain, controller)
    try {
      try {
        // What a directory says of itself to anyone: this one answers.
        await client.search('', { scope: 'base', filter: anything, attributes: ['defaultNamingContext'] })
      } catch (e) {
        // A certificate to look at says more than a controller that is busy, and that one more than one that is off.
        const error = connectError(e)
        onTried?.(controller, error)
        if (refused.code === 'ad_unreachable' && (error.code === 'ad_certificate' || !refused.signingIn)) refused = error
        continue
      }
      const failed = await signIn(async () => {
        // `bind` would open a connection of its own if this one had ended. It sends
        // the password without waiting for anything: nothing ends in between.
        if (!client.isConnected) return 'ended'
        try {
          await client.bind(domain.bindUser, password)
          onTried?.(controller, null)
          return null
        } catch (e) {
          const error = signInError(e)
          onTried?.(controller, error)
          if (!unavailable(e)) throw error
          return error
        }
      })
      if (failed) {
        if (failed !== 'ended' && refused.code === 'ad_unreachable') refused = failed
        continue
      }
      return await work(new Directory(client, controller, domain))
    } finally {
      await client.unbind().catch(() => {})
    }
  }
  throw refused
}

// ---- operations ------------------------------------------------------------------------

export class Directory {
  constructor(private readonly client: Client, readonly controller: string, private readonly domain: DirectoryDomain) {}

  /** One operation. The library would open a new connection for it, not signed in, if this one had ended. */
  private async run<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.client.isBound) throw new DirectoryError('ad_unreachable')
    return operation()
  }

  private async search(base: DN | string, filter: Filter, attributes: string[], options: SearchOptions = {}): Promise<Entry[]> {
    try {
      const found = await this.run(() => this.client.search(base, { scope: 'sub', filter, attributes, explicitBufferAttributes: ['objectGUID', 'objectSid'], ...options }))
      return found.searchEntries
    } catch (e) {
      // One entry asked for by its name, and there is none. A search under a base that does not exist is a wrong setting.
      if (options.scope === 'base' && answered(e, RESULT.noSuchObject)) return []
      throw operationError(e)
    }
  }

  private async read(base: DN | string, filter: Filter, attributes: string[]): Promise<Entry | null> {
    return (await this.search(base, filter, attributes, { scope: 'base' }))[0] ?? null
  }

  /** The OU of the desktops, escaped anew. */
  private ou(): DN {
    const ou = parseDn(this.domain.computersOu)
    if (!ou) throw new DirectoryError('ad_refused')
    return ou
  }

  /** What has this GUID in the OU. The directory looks: it compares names better than their text would. */
  private async inOu(guid: string): Promise<{ marker: string | null } | null> {
    const [found] = await this.search(this.ou(), new EqualityFilter({ attribute: 'objectGUID', value: writeGuid(guid) }), ['description'])
    return found ? { marker: text(found, 'description') } : null
  }

  async createComputer(name: string, marker: string, password: string): Promise<{ guid: string }> {
    const dn = new DN().addPairRDN('CN', name).addRDNs(this.ou())
    const attribute = (type: string, ...values: string[]) => new Attribute({ type, values })
    const dnsHostName = `${name}.${this.domain.dnsName}`
    try {
      await this.run(() => this.client.add(dn, [
        attribute('objectClass', 'computer'),
        attribute('sAMAccountName', `${name}$`),
        attribute('userAccountControl', WORKSTATION_TRUST_ACCOUNT),
        attribute('dNSHostName', dnsHostName),
        // Windows writes these itself when it joins with a user's account, not with the password of
        // the computer alone. A Microsoft domain finds no computer to sign in to without them.
        attribute('servicePrincipalName', ...['HOST', 'RestrictedKrbHost'].flatMap(service => [`${service}/${name}`, `${service}/${dnsHostName}`])),
        attribute('description', marker),
        unicodePwd(password),
      ]))
    } catch (e) {
      throw answered(e, RESULT.alreadyExists) ? new DirectoryError('ad_name_taken') : operationError(e)
    }
    const made = await this.read(dn, anything, ['objectGUID'])
    if (!made) throw new DirectoryError('ad_refused')
    return { guid: readGuid(bytes(made, 'objectGUID')) }
  }

  /** Whoever holds this computer name, anywhere in the domain: it is unique there. */
  async findComputer(name: string): Promise<{ guid: string; marker: string | null } | null> {
    const [holder] = await this.search(domainDn(this.domain.dnsName), equal('sAMAccountName', `${name}$`), ['objectGUID', 'description'])
    if (!holder) return null
    return { guid: readGuid(bytes(holder, 'objectGUID')), marker: text(holder, 'description') }
  }

  /** Only when the GUID and the marker are both ours, in our OU: `ad_refused` for any other. */
  async setComputerPassword(guid: string, marker: string, password: string): Promise<void> {
    const dn = guidDn(guid)
    if ((await this.inOu(guid))?.marker !== marker) throw new DirectoryError('ad_refused')
    try {
      await this.run(() => this.client.modify(dn, new Change({ operation: 'replace', modification: unicodePwd(password) })))
    } catch (e) {
      throw operationError(e)
    }
  }

  /** Only when the GUID and the marker are both ours, in our OU, read right before on this connection. */
  async deleteComputer(guid: string, marker: string): Promise<'deleted' | 'gone' | 'not_ours'> {
    const dn = guidDn(guid)
    const found = await this.inOu(guid)
    if (!found) return (await this.read(dn, anything, ['description'])) ? 'not_ours' : 'gone'
    if (found.marker !== marker) return 'not_ours'
    try {
      try {
        await this.run(() => this.client.del(dn))
      } catch (e) {
        if (!answered(e, RESULT.notAllowedOnNonLeaf)) throw e
        // Something was put under it. Not asked for at first: it takes a right
        // of its own, which a service account may not have.
        await this.run(() => this.client.del(dn, new Control(TREE_DELETE, { critical: true })))
      }
    } catch (e) {
      if (answered(e, RESULT.noSuchObject)) return 'gone'
      throw operationError(e)
    }
    return 'deleted'
  }

  /**
   * By GUID, which survives a rename and a move, or by address. The directory compares
   * addresses without their accents: only the very address counts, in any case. Two
   * people for one count as nobody.
   */
  async findUser(by: { guid: string } | { upn: string }): Promise<DomainUser | null> {
    const attributes = ['objectGUID', 'objectSid', 'sAMAccountName', 'userAccountControl', 'userPrincipalName']
    let found: Entry[]
    if ('guid' in by) {
      if (!GUID.test(by.guid)) return null
      found = await this.search(guidDn(by.guid), new AndFilter({ filters: isUser }), attributes, { scope: 'base' })
    } else {
      if (!by.upn) return null
      const alike = await this.search(domainDn(this.domain.dnsName), new AndFilter({ filters: [...isUser, equal('userPrincipalName', by.upn)] }), attributes, { sizeLimit: ALIKE_MAX })
      found = alike.filter(e => sameAddress(text(e, 'userPrincipalName') ?? '') === sameAddress(by.upn))
    }
    if (found.length !== 1) return null
    const [user] = found
    const accountName = text(user, 'sAMAccountName')
    const flags = Number(text(user, 'userAccountControl') ?? Number.NaN)
    // Without its flags, nobody can say the account is enabled.
    if (!accountName || !Number.isInteger(flags)) throw new DirectoryError('ad_refused')
    return { guid: readGuid(bytes(user, 'objectGUID')), sid: readSid(bytes(user, 'objectSid')), accountName, disabled: (flags & ACCOUNT_DISABLED) !== 0 }
  }

  /** The names the domain gives itself. */
  async names(): Promise<{ dnsName: string; netbiosName: string }> {
    const root = await this.read('', anything, ['defaultNamingContext', 'configurationNamingContext'])
    const domain = root && text(root, 'defaultNamingContext')
    const configuration = root && text(root, 'configurationNamingContext')
    if (!domain || !configuration) throw new DirectoryError('ad_refused')
    const [reference] = await this.search(configuration, new AndFilter({ filters: [equal('objectClass', 'crossRef'), equal('nCName', domain)] }), ['dnsRoot', 'nETBIOSName'])
    const dnsName = reference && text(reference, 'dnsRoot')
    const netbiosName = reference && text(reference, 'nETBIOSName')
    if (!dnsName || !netbiosName) throw new DirectoryError('ad_refused')
    return { dnsName: dnsName.toLowerCase(), netbiosName }
  }

  async hasComputersOu(): Promise<boolean> {
    return (await this.read(this.ou(), anything, ['objectGUID'])) !== null
  }
}
