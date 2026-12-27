import DOMPurify from 'dompurify'

/**
 * The one sanitiser for the HTML of a note or description read from a
 * guest, a node, a cluster or a tenant (Proxmox notes hold Markdown and HTML).
 *
 * Text formatting, tables, links and images only. No form control, no style
 * element, no style, class or id: a note lays out its own text, never the
 * page around it, and nothing in it acts for the reader. Links and images are
 * absolute http(s) addresses; a link opens in its own tab.
 */
const ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'div', 'span', 'center',
  'b', 'i', 'u', 's', 'del', 'strong', 'em', 'small', 'sup', 'sub', 'a',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'code',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]
const ALLOWED_ATTR = ['href', 'title', 'align', 'colspan', 'rowspan']
const IMAGE_ATTR = ['src', 'alt', 'width', 'height']

// Attributes that hold no address, so ALLOWED_URI does not apply to them.
const PLAIN_ATTR = ['align', 'colspan', 'rowspan', 'width', 'height']
const ALLOWED_URI = /^(?:https?:\/\/|mailto:)/i

export interface NoteHtmlOptions {
  /** Off where showing the note must reach no other host (secure notes). */
  images?: boolean
}

let purifier: ReturnType<typeof DOMPurify> | null = null

/** An instance of our own: its hook applies to notes only. Null outside a browser. */
function notePurifier(): ReturnType<typeof DOMPurify> | null {
  if (typeof window === 'undefined') return null
  if (!purifier) {
    purifier = DOMPurify(window)
    purifier.addHook('afterSanitizeAttributes', node => {
      if (node.nodeName === 'A' && node.hasAttribute('href')) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
      }
      if (node.nodeName === 'IMG') node.setAttribute('referrerpolicy', 'no-referrer')
    })
  }

  return purifier
}

export function sanitizeNoteHtml(html: string, { images = true }: NoteHtmlOptions = {}): string {
  return notePurifier()?.sanitize(html, {
    ALLOWED_TAGS: images ? [...ALLOWED_TAGS, 'img'] : ALLOWED_TAGS,
    ALLOWED_ATTR: images ? [...ALLOWED_ATTR, ...IMAGE_ATTR] : ALLOWED_ATTR,
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    ADD_URI_SAFE_ATTR: PLAIN_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  }) ?? ''
}
