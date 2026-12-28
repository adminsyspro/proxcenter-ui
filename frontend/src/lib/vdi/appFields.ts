/**
 * What an application may be, wherever its fields come from: an administrator, or
 * a Start menu. Nothing is imported here: a page can use it too.
 */

export const APP_NAME_MAX = 64
export const PROGRAM_PATH_MAX = 260
export const PROGRAM_ARGS_MAX = 1024

/**
 * A local program, `X:\...\*.exe`. Each part is free of what Windows forbids, and does
 * not end with a dot or a space, which Windows drops: `..` is one of those. No `%NAME%`
 * left to expand. Written the same for .NET: the script that reads a Start menu uses it.
 */
export const PROGRAM_PATH = String.raw`^(?!.*%[^%\\]+%)[A-Za-z]:(?:\\[^\\/:*?"<>|\p{C}]*[^\\/:*?"<>|\p{C}. ])+(?<=[^\\]\.[eE][xX][eE])$`
const programPath = new RegExp(PROGRAM_PATH, 'u')
/** Control characters, those that do not show, and halves of a character. */
const HIDDEN = /\p{C}/u

export const isAppAlias = (alias: string) => /^pxc-[0-9a-f]{12}$/.test(alias)
export const isAppName = (name: string) => name.trim() !== '' && name.trim().length <= APP_NAME_MAX && !HIDDEN.test(name)
export const isProgramPath = (path: string) => path.length <= PROGRAM_PATH_MAX && programPath.test(path)
export const isProgramArgs = (args: string) => args.length <= PROGRAM_ARGS_MAX && !HIDDEN.test(args)
