/**
 * The broker's TLS identity (roadmap#285): one self-signed certificate, created
 * at the first call that needs it and kept in VdiBrokerIdentity with its key
 * encrypted. Portals pin its fingerprint.
 */
import { X509Certificate, createHash } from "node:crypto"

import { encryptSecret } from "@/lib/crypto/secret"
import { prisma } from "@/lib/db/prisma"
import { defaultSelfSignedNames, generateSelfSigned } from "@/lib/tls/selfSigned"

/** SHA-256 of the DER certificate, lowercase hex: what a portal pins. */
function fingerprintOf(certPem: string): string {
  return createHash("sha256").update(new X509Certificate(certPem).raw).digest("hex")
}

export async function brokerIdentity() {
  const existing = await prisma.vdiBrokerIdentity.findUnique({ where: { id: "default" } })
  if (existing) return existing

  const { certPem, keyPem } = await generateSelfSigned(defaultSelfSignedNames())
  // Two first calls at once: the loser's row is skipped and both read the winner's.
  await prisma.vdiBrokerIdentity.createMany({
    data: [{ id: "default", certPem, keyEnc: encryptSecret(keyPem), fingerprint: fingerprintOf(certPem) }],
    skipDuplicates: true,
  })

  return prisma.vdiBrokerIdentity.findUniqueOrThrow({ where: { id: "default" } })
}
