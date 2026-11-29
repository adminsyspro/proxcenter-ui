import type { ThemeSignature } from '@configs/globalThemeSignatures'

const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const

/**
 * Typography fragment of a theme signature, to deepmerge into the core theme.
 * Going through the MUI theme (and not a CSS override) keeps the fonts that a
 * component sets on purpose, such as a monospace log.
 */
interface HeadingStyle {
  fontFamily: string
  fontWeight?: number
  textTransform?: 'uppercase'
  letterSpacing?: string
}

type Heading = (typeof HEADINGS)[number]

export const buildSignatureTypography = (
  signature: ThemeSignature
): { typography: { fontFamily: string } & Record<Heading, HeadingStyle> } => {
  const { body, heading, headingWeight, headingTransform, headingLetterSpacing } = signature.font

  const headingStyle: HeadingStyle = {
    fontFamily: heading ?? body,
    ...(headingWeight && { fontWeight: headingWeight }),
    ...(headingTransform && { textTransform: headingTransform }),
    ...(headingLetterSpacing && { letterSpacing: headingLetterSpacing })
  }

  return {
    typography: {
      fontFamily: body,
      ...(Object.fromEntries(HEADINGS.map(variant => [variant, headingStyle])) as Record<Heading, HeadingStyle>)
    }
  }
}
