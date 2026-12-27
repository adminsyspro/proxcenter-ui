/** What the API answers when a user gains a place on the provider side (see accountHandover). */
export type CredentialsAnswer = { credentials_reset?: boolean; password_required?: boolean } | null | undefined

/** The notice to show the administrator, or null when the account kept its credentials. */
export function credentialsResetNotice(
  answer: CredentialsAnswer,
  user: string,
  t: (key: string, values?: Record<string, string>) => string,
): string | null {
  if (!answer?.credentials_reset) return null
  return t(answer.password_required ? 'usersPage.credentialsResetPassword' : 'usersPage.credentialsResetSso', { user })
}
