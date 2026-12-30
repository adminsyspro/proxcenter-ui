// src/i18n/request.ts
import { cookies, headers } from 'next/headers'

import { getRequestConfig } from 'next-intl/server'

import { defaultLocale, locales, matchAcceptLanguage, type Locale } from './config'

export default getRequestConfig(async () => {
  // Try to get locale from cookie first
  const cookieStore = await cookies()
  let locale = cookieStore.get('NEXT_LOCALE')?.value as Locale | undefined

  // If no cookie, try Accept-Language header
  if (!locale) {
    const headerStore = await headers()

    locale = matchAcceptLanguage(headerStore.get('accept-language'))
  }

  // Fallback to default locale
  if (!locale || !locales.includes(locale)) {
    locale = defaultLocale
  }

  return {
    locale,
    messages: (await import(`@/messages/${locale}.json`)).default
  }
})
