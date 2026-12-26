import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { parseMarkdown } from '@/app/(dashboard)/infrastructure/inventory/helpers'

import { sanitizeNoteHtml } from './sanitizeNotes'

function rendered(note: string, options?: Parameters<typeof sanitizeNoteHtml>[1]): HTMLElement {
  const el = document.createElement('div')

  el.innerHTML = sanitizeNoteHtml(parseMarkdown(note), options)

  return el
}

describe('sanitizeNoteHtml', () => {
  it('keeps no form control and no style element', () => {
    const el = rendered('x<form action="/api/v1/x" method="post" enctype="text/plain"><input name="a" value="b"><textarea name="t"></textarea><select><option>o</option></select><button formaction="/y">go</button></form><style>body{display:none}</style><details open><summary>s</summary></details>')

    expect(el.querySelector('form,input,button,textarea,select,option,style,details')).toBeNull()
    expect(el.innerHTML).not.toContain('display:none')
  })

  it.each(['iframe', 'object', 'embed', 'svg', 'math', 'video', 'audio', 'base', 'meta', 'link', 'dialog', 'template'])('drops <%s>', (tag) => {
    expect(rendered(`x<${tag} src="https://a.example/"></${tag}>`).querySelector(tag)).toBeNull()
  })

  it('keeps nothing that places an element over the page or names it', () => {
    const el = rendered('<div style="position:fixed;inset:0" class="fixed inset-0" id="root" name="n" data-x="1" aria-label="l" onclick="a()">t</div>')

    expect(el.innerHTML).toBe('<div>t</div>')
  })

  it('opens a link in its own tab and keeps absolute addresses only', () => {
    const [ok, relative, script] = [...rendered('<a href="https://wiki.example/x" target="_self">a</a> <a href="/api/auth/signout">b</a> <a href="javascript:alert(1)">c</a>').querySelectorAll('a')]

    expect(ok.getAttribute('href')).toBe('https://wiki.example/x')
    expect(ok.getAttribute('target')).toBe('_blank')
    expect(ok.getAttribute('rel')).toBe('noopener noreferrer')
    expect(relative.hasAttribute('href')).toBe(false)
    expect(script.hasAttribute('href')).toBe(false)
  })

  it('still shows an ordinary Proxmox note: headings, table, centred logo, badges', () => {
    const el = rendered("<div align='center'><a href='https://scripts.example'><img src='https://cdn.example/logo.png' alt='Logo' width='81' height='112'/></a>\n\n## Web server\n\n| Port | Use |\n|---|---|\n| 443 | **https** |\n\n- first\n- second\n</div>")

    expect(el.querySelector('div')?.getAttribute('align')).toBe('center')
    const img = el.querySelector('a > img')
    expect(img?.getAttribute('src')).toBe('https://cdn.example/logo.png')
    expect(img?.getAttribute('width')).toBe('81')
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(el.querySelector('h2')?.textContent).toBe('Web server')
    expect(el.querySelector('td strong')?.textContent).toBe('https')
    expect(el.querySelectorAll('li')).toHaveLength(2)
  })

  it('shows no image where none may be fetched', () => {
    expect(rendered('![x](https://cdn.example/a.png) text', { images: false }).innerHTML).not.toContain('<img')
  })
})

describe('call sites', () => {
  // One rule for every note: no component calls the library on its own.
  it('nothing but this module uses DOMPurify', () => {
    const src = join(process.cwd(), 'src')
    const users = (readdirSync(src, { recursive: true }) as string[])
      .filter(f => /\.(tsx?|jsx?)$/.test(f) && !/\.test\./.test(f))
      .filter(f => /from ['"]dompurify['"]/.test(readFileSync(join(src, f), 'utf8')))

    expect(users).toEqual([join('lib', 'html', 'sanitizeNotes.ts')])
  })
})
