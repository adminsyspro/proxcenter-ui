/**
 * What an application may be, wherever its fields come from: an administrator, or
 * a Start menu. Nothing is imported here: a page can use it too.
 */

export const APP_NAME_MAX = 64
export const PROGRAM_PATH_MAX = 260
export const PROGRAM_ARGS_MAX = 1024
export const IDENTITY_MAX = 128

/** For a class of a regular expression: control characters, those that do not show, halves of a character, and the two that break a line. */
export const HIDDEN_CHARS = String.raw`\p{C}\p{Zl}\p{Zp}`
const HIDDEN = new RegExp(`[${HIDDEN_CHARS}]`, 'u')

/**
 * A local program, `X:\...\*.exe`. Each part is free of what Windows forbids, and does
 * not end with a dot or a space, which Windows drops: `..` is one of those. No `%NAME%`
 * left to expand. The script that reads a Start menu uses it too: .NET takes each half
 * of a pair for a \p{C}, and so also refuses what is beyond U+FFFF, which passes here.
 */
export const PROGRAM_PATH = String.raw`^(?!.*%[^%\\]+%)[A-Za-z]:(?:\\[^\\/:*?"<>|${HIDDEN_CHARS}]*[^\\/:*?"<>|${HIDDEN_CHARS}. ])+(?<=[^\\]\.[eE][xX][eE])$`
const programPath = new RegExp(PROGRAM_PATH, 'u')

export const hasHiddenChars = (text: string) => HIDDEN.test(text)
export const isAppAlias = (alias: string) => /^pxc-[0-9a-f]{12}$/.test(alias)
export const isAppName = (name: string) => name.length >= 1 && name.length <= APP_NAME_MAX && name === name.trim() && !HIDDEN.test(name)
/** A System.AppUserModel.ID. */
export const isAppIdentity = (identity: string) => identity.length >= 1 && identity.length <= IDENTITY_MAX && !HIDDEN.test(identity)
export const isProgramPath = (path: string) => path.length <= PROGRAM_PATH_MAX && programPath.test(path)
export const isProgramArgs = (args: string) => args.length <= PROGRAM_ARGS_MAX && !HIDDEN.test(args)
