// src/lib/proxmox/tlsTestKit.ts
//
// Test-only: a throwaway PKI shaped like a Proxmox cluster (roadmap#226), built
// in memory at test time so no key ever lands in the repository. A cluster
// authority "PVE Cluster Manager CA", node certificates it signs, a foreign
// authority, and a self-signed certificate like the one of a PBS server.
import https from 'node:https'
import type { AddressInfo } from 'node:net'

import { generateRsaKeys, privateKeyPem, randomSerial, RSA_SIGNING, subjectAltNames, x509 } from '@/lib/tls/x509'

export type TestCert = { certPem: string; keyPem: string }

const DAY = 86_400_000

export async function makeAuthority(clusterId = '8e5ba621-68b4-4c32-bc58-46b38687fd72') {
  const keys = await generateRsaKeys()
  const name = `CN=Proxmox Virtual Environment, OU=${clusterId}, O=PVE Cluster Manager CA`
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(),
    name,
    notBefore: new Date(Date.now() - DAY),
    notAfter: new Date(Date.now() + 30 * DAY),
    keys,
    signingAlgorithm: RSA_SIGNING,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  })
  return { cert, keys, name, pem: cert.toString('pem') }
}

type Authority = Awaited<ReturnType<typeof makeAuthority>>

/** A node certificate signed by `ca`, naming `names` (IP or DNS). */
export async function makeNodeCert(ca: Authority, commonName: string, names: string[]): Promise<TestCert> {
  const keys = await generateRsaKeys()
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: randomSerial(),
    subject: `CN=${commonName}, OU=PVE Cluster Node, O=Proxmox Virtual Environment`,
    issuer: ca.cert.subject,
    notBefore: new Date(Date.now() - DAY),
    notAfter: new Date(Date.now() + 30 * DAY),
    signingKey: ca.keys.privateKey,
    publicKey: keys.publicKey,
    signingAlgorithm: RSA_SIGNING,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      await x509.AuthorityKeyIdentifierExtension.create(ca.keys.publicKey),
      subjectAltNames(names),
    ],
  })
  return { certPem: cert.toString('pem'), keyPem: await privateKeyPem(keys.privateKey) }
}

/** A self-signed server certificate (a PBS server), naming `names` only. */
export async function makeSelfSigned(commonName: string, names: string[]): Promise<TestCert> {
  const keys = await generateRsaKeys()
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(),
    name: `CN=${commonName}, O=Proxmox Backup Server`,
    notBefore: new Date(Date.now() - DAY),
    notAfter: new Date(Date.now() + 30 * DAY),
    keys,
    signingAlgorithm: RSA_SIGNING,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      subjectAltNames(names),
    ],
  })
  return { certPem: cert.toString('pem'), keyPem: await privateKeyPem(keys.privateKey) }
}

/** An HTTPS server on 127.0.0.1 presenting `cert`; answers `handler` or 200 "ok". */
export async function serveTls(
  cert: TestCert,
  handler?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
): Promise<{ url: string; port: number; close: () => Promise<void>; seen: string[] }> {
  const seen: string[] = []
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
    seen.push(`${req.method} ${req.url} auth=${req.headers.authorization ? 'yes' : 'no'}`)
    if (handler) return handler(req, res)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: { ok: true } }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    seen,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
