import { SECRET_RETYPE_CODE, SSH_SECRET_RETYPE_CODE } from './savedSecret'

/** The localized text of a refusal that asks for a saved secret again, null for any other answer. */
export function secretRetypeText(body: unknown, t: (key: string) => string): string | null {
  const code = (body as { code?: unknown } | null | undefined)?.code
  if (code === SECRET_RETYPE_CODE) return t('common.secretRetypeRequired')
  if (code === SSH_SECRET_RETYPE_CODE) return t('common.sshSecretRetypeRequired')
  return null
}
