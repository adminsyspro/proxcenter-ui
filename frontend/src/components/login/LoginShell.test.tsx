import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@components/LoginBackground', () => ({ default: () => null }))
vi.mock('./LoginFormPanel', () => ({ default: () => <input aria-label="Email" /> }))

import LoginShell from './LoginShell'

describe('LoginShell', () => {
  // The browser paints autofilled fields after the page's color-scheme: left
  // to a light saved skin, Chrome and Edge fill them white on the dark page.
  it('tells the browser the page is dark, whatever the saved skin', () => {
    const { container } = render(<LoginShell {...({} as any)} />)
    const shell = container.querySelector('[data-mui-color-scheme="dark"]') as HTMLElement
    const rules = [...document.querySelectorAll('style')].map(s => s.textContent ?? '').join('\n')
    const shellClass = [...shell.classList].find(c => c.startsWith('css-'))
    expect(shellClass).toBeDefined()
    const rule = new RegExp(`\\.${shellClass}\\{[^}]*color-scheme:dark`)
    expect(rules).toMatch(rule)
  })
})
