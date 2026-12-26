/**
 * A small Active Directory over LDAPS for the tests, in this process and on
 * 127.0.0.1: the operations ProxCenter uses, with the result codes and the
 * rules of the trial (names unique in the domain, writing in one OU only). Its
 * CA and certificates are made on the fly.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'

import {
  AddRequest, AndFilter, Attribute, BerReader, BerWriter, BindRequest, EqualityFilter, type Filter, ModifyRequest, NotFilter, PresenceFilter, ProtocolOperation, SearchRequest,
} from 'ldapts'

import { encryptSecret } from '@/lib/crypto/secret'
import { generateRsaKeys, privateKeyPem, randomSerial, RSA_SIGNING, subjectAltNames, x509 } from '@/lib/tls/x509'

import { _impl } from '../directory'

/** In every diagnostic message of the directory: nothing of it may come out. */
export const DIRECTORY_TEXT = '0000052E: DSID-0C090511, comment: corp.test internals'
export const OU = 'OU=VDI,DC=corp,DC=test'
export const BIND_USER = 'svc-vdi@corp.test'
export const BIND_PASSWORD = 'S3rvice-Secret!'
const TREE_DELETE = '1.2.840.113556.1.4.805'

type Authority = { pem: string; keys: CryptoKeyPair; name: string }

const validity = () => ({ notBefore: new Date(Date.now() - 3_600_000), notAfter: new Date(Date.now() + 86_400_000) })

export async function makeAuthority(name: string): Promise<Authority> {
  const keys = await generateRsaKeys()
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(), name: `CN=${name}`, ...validity(), keys, signingAlgorithm: RSA_SIGNING,
    extensions: [new x509.BasicConstraintsExtension(true, undefined, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true)],
  })
  return { pem: cert.toString('pem'), keys, name: cert.subject }
}

export async function makeCertificate(ca: Authority, host: string, over: { notAfter?: Date; notBefore?: Date } = {}) {
  const keys = await generateRsaKeys()
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: randomSerial(), subject: `CN=${host}`, issuer: ca.name, ...validity(), ...over,
    publicKey: keys.publicKey, signingKey: ca.keys.privateKey, signingAlgorithm: RSA_SIGNING,
    extensions: [new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]), subjectAltNames([host])],
  })
  return { cert: cert.toString('pem'), key: await privateKeyPem(keys.privateKey) }
}

type Entry = { dn: string; guid: string; attrs: Record<string, Buffer[]> }

const norm = (dn: string) => dn.split(/(?<!\\),/).map(p => p.trim().toLowerCase()).join(',')
const parent = (dn: string) => norm(dn).split(/(?<!\\),/).slice(1).join(',')
const isUnder = (dn: string, base: string) => norm(dn) === norm(base) || norm(dn).endsWith(`,${norm(base)}`)

export function guidBytes(guid: string): Buffer {
  const b = Buffer.from(guid.replaceAll('-', ''), 'hex')
  return Buffer.concat([b.subarray(0, 4).reverse(), b.subarray(4, 6).reverse(), b.subarray(6, 8).reverse(), b.subarray(8)])
}

/** S-1-5-21-a-b-c-rid. */
export function sidBytes(...parts: number[]): Buffer {
  const b = Buffer.alloc(8 + parts.length * 4)
  b[0] = 1
  b[1] = parts.length
  b[7] = 5
  parts.forEach((p, i) => b.writeUInt32LE(p, 8 + i * 4))
  return b
}

function matches(filter: Filter, e: Entry): boolean {
  if (filter instanceof AndFilter) return filter.filters.every(f => matches(f, e))
  if (filter instanceof NotFilter) return !matches(filter.filter, e)
  // Its attribute is not read back right by the library: the product only asks for objectClass, which every entry has.
  if (filter instanceof PresenceFilter) return true
  if (filter instanceof EqualityFilter) {
    if (filter.attribute.toLowerCase() === 'objectguid') return guidBytes(e.guid).equals(Buffer.from(filter.value as Buffer))
    // As Active Directory compares: without case, and without accents.
    const plain = (v: unknown) => String(v).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    return (e.attrs[filter.attribute.toLowerCase()] ?? []).some(v => plain(v) === plain(filter.value))
  }
  throw new Error(`filter not known here: ${filter.constructor.name}`)
}

type Fault = number | 'mute' | 'cut' | 'cut_after' | undefined

export class FakeDirectory {
  entries: Entry[] = []
  passwords = new Map([[BIND_USER, BIND_PASSWORD]])
  /** Every bind received, by controller. */
  binds: { controller: string; user: string; ok: boolean }[] = []
  /** Every connection whose TLS went through, by controller. */
  connections: string[] = []
  /** Every operation asked once signed in. */
  ops: { controller: string; op: string; dn: string; controls: string[] }[] = []
  unbound = 0
  /** The text of every refusal. */
  said = DIRECTORY_TEXT
  /**
   * Called before an operation ('hello': the rootDSE read before signing in): a
   * number is the result code to answer instead, 'mute' never answers, 'cut'
   * ends the connection, 'cut_after' does it and then ends the connection. The
   * directory waits for a promise before it does anything.
   */
  fault: (op: string, dn: string, controller: string) => Fault | Promise<Fault> = () => undefined
  root: Record<string, string> = { defaultNamingContext: 'DC=corp,DC=test', configurationNamingContext: 'CN=Configuration,DC=corp,DC=test' }
  private servers = new Map<string, net.Server>()
  private sockets = new Set<net.Socket>()
  private ports = new Map<string, number>()
  private real = { ..._impl }

  constructor() {
    this.reset()
  }

  reset() {
    this.binds = []
    this.connections = []
    this.ops = []
    this.unbound = 0
    this.fault = () => undefined
    this.said = DIRECTORY_TEXT
    this.entries = []
    this.put('DC=corp,DC=test', { objectClass: 'domain' })
    this.put(OU, { objectClass: 'organizationalUnit' })
    this.put('OU=Servers,DC=corp,DC=test', { objectClass: 'organizationalUnit' })
    this.put('CN=CORP,CN=Partitions,CN=Configuration,DC=corp,DC=test', { objectClass: 'crossRef', nCName: 'DC=corp,DC=test', dnsRoot: 'corp.test', nETBIOSName: 'CORP' })
    this.put('CN=Enterprise Configuration,CN=Partitions,CN=Configuration,DC=corp,DC=test', { objectClass: 'crossRef', nCName: 'CN=Configuration,DC=corp,DC=test', dnsRoot: 'corp.test' })
  }

  put(dn: string, attrs: Record<string, string | string[] | Buffer>, guid: string = randomUUID()): Entry {
    const e: Entry = { dn, guid, attrs: {} }
    for (const [k, v] of Object.entries(attrs)) e.attrs[k.toLowerCase()] = (Array.isArray(v) ? v : [v]).map(x => Buffer.from(x as string))
    this.entries.push(e)
    return e
  }

  computer(name: string, over: { ou?: string; description?: string } = {}) {
    return this.put(`CN=${name},${over.ou ?? OU}`, { objectClass: ['user', 'computer'], sAMAccountName: `${name}$`, ...(over.description && { description: over.description }) })
  }

  user(accountName: string, upn: string, over: Record<string, string | Buffer> = {}) {
    return this.put(`CN=${accountName},CN=Users,DC=corp,DC=test`, { objectClass: 'user', sAMAccountName: accountName, userPrincipalName: upn, userAccountControl: '512', objectSid: sidBytes(21, 1, 2, 3, 1104), ...over })
  }

  byName = (name: string) => this.entries.find(e => e.attrs.samaccountname?.[0].toString().toLowerCase() === `${name.toLowerCase()}$`)
  passwordOf = (e: Entry | undefined) => e?.attrs.unicodepwd?.[0].toString('utf16le')

  /** A controller; `silent` takes the connection and never says a word. */
  async listen(host: string, tlsOptions: tls.TlsOptions | 'silent') {
    const server = tlsOptions === 'silent'
      ? net.createServer(s => { this.track(s); s.resume() })
      : tls.createServer(tlsOptions, s => { this.track(s); this.connections.push(host); this.serve(host, s) })
    server.on('connection', s => this.track(s))
    server.on('tlsClientError', () => {})
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    this.servers.set(host, server)
    this.ports.set(host, (server.address() as net.AddressInfo).port)
  }

  /** Sends the product's connections here. Only the address changes: the name checked is the one the product asked for. */
  hook(over: Partial<typeof _impl> = {}) {
    Object.assign(_impl, {
      connect: ((port: number, host: string, options: tls.ConnectionOptions) => {
        if (port !== 636) throw new Error(`port ${port}`)
        // OpenSSL itself has given up on the versions before 1.2: let it, so that only the product refuses them.
        const old = host.startsWith('old-tls') && { ciphers: 'DEFAULT@SECLEVEL=0' }
        return tls.connect({ ...options, ...old, port: this.ports.get(host) ?? 1, host: '127.0.0.1' })
      }) as typeof tls.connect,
      ...over,
    })
  }

  /** Ends every connection. */
  drop() {
    for (const s of this.sockets) s.destroy()
  }

  async close() {
    Object.assign(_impl, this.real)
    this.drop()
    await Promise.all([...this.servers.values()].map(s => new Promise(r => s.close(r))))
  }

  private track(s: net.Socket) {
    this.sockets.add(s)
    s.on('error', () => {})
    s.on('close', () => this.sockets.delete(s))
  }

  private serve(controller: string, socket: net.Socket) {
    let pending = Buffer.alloc(0)
    let bound = false
    const answer = (id: number, tag: number, body: (w: BerWriter) => void) => {
      const w = new BerWriter()
      w.startSequence()
      w.writeInt(id)
      w.startSequence(tag)
      body(w)
      w.endSequence()
      w.endSequence()
      socket.write(w.buffer)
    }
    const result = (id: number, tag: number, status: number) => answer(id, tag, w => {
      w.writeEnumeration(status)
      w.writeString('')
      w.writeString(status === 0 ? '' : this.said)
    })

    const handle = async (message: Buffer) => {
      const r = new BerReader(message)
      r.readSequence()
      const id = r.readInt()!
      const op = r.readSequence()!
      const opEnd = r.offset + r.length

      if (op === ProtocolOperation.LDAP_REQ_UNBIND) {
        this.unbound++
        socket.end()
        return
      }
      if (op === ProtocolOperation.LDAP_REQ_BIND) {
        const m = new BindRequest({ messageId: id })
        m.parseMessage(r)
        const ok = m.password !== '' && this.passwords.get(m.dn) === m.password
        this.binds.push({ controller, user: m.dn, ok })
        const forced = await this.fault('bind', m.dn, controller)
        if (forced === 'mute') return
        if (forced === 'cut') return void socket.destroy()
        bound = ok && forced === undefined
        result(id, ProtocolOperation.LDAP_RES_BIND, typeof forced === 'number' ? forced : ok ? 0 : 49)
        return
      }

      const [name, dn, tag, run] = this.read(op, id, r, answer)
      r.offset = opEnd
      const controls: string[] = []
      if (r.peek() === ProtocolOperation.LDAP_CONTROLS) {
        r.readSequence()
        while (r.remain > 0) {
          r.readSequence()
          const controlEnd = r.offset + r.length
          controls.push(r.readString()!)
          r.offset = controlEnd
        }
      }
      const hello = !bound && name === 'search' && dn === ''
      if (!hello) this.ops.push({ controller, op: name, dn, controls })
      const forced = await this.fault(hello ? 'hello' : name, dn, controller)
      if (forced === 'mute') return
      if (forced === 'cut') return void socket.destroy()
      const status = typeof forced === 'number' ? forced : bound || hello ? run(controls) : 1
      if (forced === 'cut_after') return void socket.destroy()
      result(id, tag, status)
    }
    let turn = Promise.resolve()
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      for (;;) {
        const outer = new BerReader(pending)
        if (outer.readSequence() === null || outer.remain < outer.length) return
        const end = outer.offset + outer.length
        const message = pending.subarray(0, end)
        pending = pending.subarray(end)
        turn = turn.then(() => handle(message))
      }
    })
  }

  private find(dn: string): Entry | undefined {
    const guid = /^<GUID=([0-9a-f-]{36})>$/i.exec(dn)?.[1].toLowerCase()
    return this.entries.find(e => (guid ? e.guid === guid : norm(e.dn) === norm(dn)))
  }

  private read(op: number, id: number, r: BerReader, answer: (id: number, tag: number, body: (w: BerWriter) => void) => void): [string, string, number, (controls: string[]) => number] {
    if (op === ProtocolOperation.LDAP_REQ_SEARCH) {
      const m = new SearchRequest({ messageId: id, filter: new PresenceFilter({ attribute: 'objectclass' }) })
      m.parseMessage(r)
      return ['search', m.baseDN, ProtocolOperation.LDAP_RES_SEARCH, () => this.search(m, id, answer)]
    }
    if (op === ProtocolOperation.LDAP_REQ_ADD) {
      const m = new AddRequest({ messageId: id, dn: '' })
      m.parseMessage(r)
      return ['add', m.dn, ProtocolOperation.LDAP_RES_ADD, () => this.add(m)]
    }
    if (op === ProtocolOperation.LDAP_REQ_MODIFY) {
      const m = new ModifyRequest({ messageId: id })
      m.parseMessage(r)
      return ['modify', m.dn, ProtocolOperation.LDAP_RES_MODIFY, () => {
        const e = this.find(m.dn)
        if (!e) return 32
        if (!isUnder(e.dn, OU)) return 50
        for (const c of m.changes) {
          if (c.modification.type === 'unicodePwd' && !passwordFits(c.modification.parsedBuffers[0])) return 53
          e.attrs[c.modification.type.toLowerCase()] = c.modification.parsedBuffers
        }
        return 0
      }]
    }
    if (op === ProtocolOperation.LDAP_REQ_DELETE) {
      const dn = r.buffer.subarray(r.offset, r.offset + r.length).toString()
      return ['delete', dn, ProtocolOperation.LDAP_RES_DELETE, controls => {
        const e = this.find(dn)
        if (!e) return 32
        if (!isUnder(e.dn, OU)) return 50
        const below = this.entries.filter(o => o !== e && isUnder(o.dn, e.dn))
        if (below.length && !controls.includes(TREE_DELETE)) return 66
        this.entries = this.entries.filter(o => o !== e && !below.includes(o))
        return 0
      }]
    }
    throw new Error(`operation not known here: ${op}`)
  }

  private add(m: AddRequest): number {
    const attrs = Object.fromEntries(m.attributes.map(a => [a.type.toLowerCase(), a.parsedBuffers]))
    const name = attrs.samaccountname?.[0].toString().toLowerCase()
    if (this.find(m.dn) || this.entries.some(e => e.attrs.samaccountname?.[0].toString().toLowerCase() === name)) return 68
    if (parent(m.dn) !== norm(OU)) return 50
    if (attrs.unicodepwd && !passwordFits(attrs.unicodepwd[0])) return 53
    this.entries.push({ dn: m.dn, guid: randomUUID(), attrs })
    return 0
  }

  private search(m: SearchRequest, id: number, answer: (id: number, tag: number, body: (w: BerWriter) => void) => void): number {
    const send = (dn: string, attrs: Record<string, Buffer[]>) => answer(id, ProtocolOperation.LDAP_RES_SEARCH_ENTRY, w => {
      w.writeString(dn)
      w.startSequence()
      const wanted = Object.keys(attrs).length ? m.attributes : []
      for (const type of wanted) {
        const values = attrs[type.toLowerCase()]
        if (values) new Attribute({ type: CASE[type.toLowerCase()], values }).write(w)
      }
      w.endSequence()
    })
    if (m.baseDN === '') {
      send('', Object.fromEntries(Object.entries(this.root).map(([k, v]) => [k.toLowerCase(), [Buffer.from(v)]])))
      return 0
    }
    const base = this.find(m.baseDN)
    // The configuration container has no entry of its own here.
    if (!base && !this.entries.some(e => isUnder(e.dn, m.baseDN))) return 32
    const found = this.entries.filter(e => (m.scope === 'base' ? e === base : isUnder(e.dn, base?.dn ?? m.baseDN)) && matches(m.filter, e))
    const limited = m.sizeLimit > 0 ? found.slice(0, m.sizeLimit) : found
    for (const e of limited) send(e.dn, { ...e.attrs, objectguid: [guidBytes(e.guid)] })
    if (m.scope === 'sub' && norm(m.baseDN) === 'dc=corp,dc=test') {
      answer(id, ProtocolOperation.LDAP_RES_SEARCH_REF, w => w.writeString('ldap://ForestDnsZones.corp.test/DC=ForestDnsZones,DC=corp,DC=test'))
    }
    return limited.length < found.length ? 4 : 0
  }
}

/** The schema's own spelling, which a directory answers with. */
const CASE = Object.fromEntries([
  'objectGUID', 'objectSid', 'objectClass', 'sAMAccountName', 'userAccountControl', 'userPrincipalName', 'description', 'dnsRoot', 'nETBIOSName', 'defaultNamingContext', 'configurationNamingContext',
].map(type => [type.toLowerCase(), type]))
/** Quoted, in UTF-16: anything else is refused by a real directory. */
const passwordFits = (b: Buffer | undefined) => /^".{8,}"$/.test(b?.toString('utf16le') ?? '')

export const testDomain = (caPem: string | null, over: Record<string, unknown> = {}) => ({
  dnsName: 'corp.test', controllers: ['dc1.corp.test'], caPem, bindUser: BIND_USER, bindPasswordEnc: encryptSecret(BIND_PASSWORD), computersOu: OU, ...over,
})

export const oneTime = () => `Aa1.${randomBytes(12).toString('hex')}`
