import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { locales } from '@/i18n/config'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const messagesByLocale: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

function flatten(node: any, prefix = '', out = new Map<string, unknown>()): Map<string, unknown> {
  for (const [key, value] of Object.entries(node)) {
    const full = prefix ? `${prefix}.${key}` : key

    if (value && typeof value === 'object') flatten(value, full, out)
    else out.set(full, value)
  }

  return out
}

/** Top-level ICU argument names of a message: {name} and {name, plural, ...}. */
function argumentNames(message: string): Set<string> {
  const names = new Set<string>()
  let depth = 0

  for (let i = 0; i < message.length; i++) {
    const char = message[i]

    // ICU quoting: '{' or '<' after an apostrophe opens a literal run.
    if (char === "'" && '{}<'.includes(message[i + 1] ?? '')) {
      const end = message.indexOf("'", i + 1)

      i = end === -1 ? message.length : end
      continue
    }

    if (char === '{') {
      const match = /^\{\s*(\w+)\s*[,}]/.exec(message.slice(i))

      // Even depth = outside any plural/select branch body.
      if (match && depth % 2 === 0) names.add(match[1])
      depth++
    } else if (char === '}') {
      depth--
    }
  }

  return names
}

const enKeys = flatten(en)

// The UI never shows a raw key because a locale lags behind en: every served
// locale carries exactly the keys of en. A missing key fell back to its id on
// screen (455 German keys were missing before this test existed).
describe('every served locale carries exactly the keys of en', () => {
  it('tests every locale the UI serves', () => {
    expect(Object.keys(messagesByLocale).sort()).toEqual([...locales].sort())
  })

  for (const [locale, messages] of Object.entries(messagesByLocale)) {
    it(`${locale} has no missing and no extra key`, () => {
      const keys = flatten(messages)

      expect([...enKeys.keys()].filter(key => !keys.has(key)), `${locale}: missing`).toEqual([])
      expect([...keys.keys()].filter(key => !enKeys.has(key)), `${locale}: extra`).toEqual([])
    })
  }
})

// Callers pass the arguments en declares, plus count where a locale needs a
// plural en does without. A translation that reads any other argument renders
// a formatting error instead of text.
const extraArgumentsPassedByCallers: Record<string, string[]> = {
  'ceph.osdFlagOnHost': ['count'],
  'ceph.osdFlagOnOsd': ['count'],
}

describe('no translation reads an argument its caller does not pass', () => {
  for (const [locale, messages] of Object.entries(messagesByLocale)) {
    it(`${locale} only uses arguments of the en message`, () => {
      const keys = flatten(messages)
      const offenders: string[] = []

      for (const [key, source] of enKeys) {
        const translated = keys.get(key)

        if (typeof source !== 'string' || typeof translated !== 'string') continue

        const allowed = new Set([...argumentNames(source), ...(extraArgumentsPassedByCallers[key] ?? [])])
        const unknown = [...argumentNames(translated)].filter(name => !allowed.has(name))

        if (unknown.length) offenders.push(`${key}: {${unknown.join('}, {')}}`)
      }

      expect(offenders).toEqual([])
    })
  }
})

const srcRoot = path.resolve(__dirname, '..')

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)

    if (statSync(full).isDirectory()) {
      if (entry !== 'node_modules' && entry !== '__tests__') sourceFiles(full, out)
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(full)
    }
  }

  return out
}

// A translator resolves its literal keys under its namespace, or as full
// keys when taken without one. Four keys read without namespace (common.clear,
// common.group, errors.genericError, inventory.comment) and errors.generic
// existed in no locale at all, so the screen showed the key itself.
describe('keys read through a single-namespace translator exist in en', () => {
  it('every literal t("key") of such a file resolves', () => {
    const groups = new Set([...enKeys.keys()].flatMap(key => key.split('.').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('.'))))
    const declaration = /const t = (?:await )?(?:useTranslations|getTranslations)\((?:\s*'([\w.-]+)')?\s*\)/g
    const unresolved: string[] = []

    for (const file of sourceFiles(srcRoot)) {
      const source = readFileSync(file, 'utf8')
      const namespaces = new Set([...source.matchAll(declaration)].map(match => match[1] ?? ''))

      // Several namespaces for t in one file, or an options object, are out of
      // reach of a text scan.
      if (namespaces.size !== 1 || /const t = (?:await )?(?:useTranslations|getTranslations)\(\s*[{"]/.test(source)) continue

      const [namespace] = namespaces

      for (const match of source.matchAll(/(?<![\w.])t(?:\.rich|\.raw|\.markup)?\(\s*'([a-zA-Z][\w-]*(?:\.[\w-]+)*)'/g)) {
        const key = namespace ? `${namespace}.${match[1]}` : match[1]

        if (!enKeys.has(key) && !groups.has(key)) unresolved.push(`${path.relative(srcRoot, file)}: ${key}`)
      }
    }

    expect(unresolved).toEqual([])
  })
})
