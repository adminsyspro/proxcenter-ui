import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

vi.mock('./YamlEditor', () => ({
  YamlEditor: ({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) => (
    <textarea aria-label={label} value={value} onChange={e => onChange(e.target.value)} />
  ),
}))

import { YamlApplyDialog } from './YamlApplyDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const LOADED = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  namespace: shop\nspec:\n  replicas: 2\n'
type Answer = { status: number; body: unknown }

function stub(get: Answer, posts: Answer[]) {
  let n = 0
  const f = vi.fn(async (_url: string, init?: RequestInit) => {
    const a = init?.method === 'POST' ? posts[Math.min(n++, posts.length - 1)] : get
    return { ok: a.status < 400, status: a.status, json: async () => a.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const posted = (f: ReturnType<typeof stub>) => f.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'POST').map(c => JSON.parse(String((c[1] as RequestInit).body)))

describe('YamlApplyDialog', () => {
  it('edits a resource: reads its YAML, reviews the change from a dry run, then applies it', async () => {
    const update = { apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', action: 'update', before: 'spec:\n  replicas: 2\n', after: 'spec:\n  replicas: 3\n' }
    const f = stub({ status: 200, body: { yaml: LOADED } }, [{ status: 200, body: { results: [update] } }, { status: 200, body: { results: [{ ...update, before: undefined, after: undefined }] } }])
    const onApplied = vi.fn()
    renderWithProviders(<YamlApplyDialog clusterId='c1' edit={{ kind: 'deployment', namespace: 'shop', name: 'web' }} onClose={vi.fn()} onApplied={onApplied} />)
    const editor = await screen.findByRole('textbox', { name: 'Edit web' }) as HTMLTextAreaElement
    expect(f.mock.calls[0][0]).toBe('/api/v1/k8s/clusters/c1/manifest?kind=deployment&name=web&namespace=shop')
    const review = screen.getByRole('button', { name: 'Review changes' }) as HTMLButtonElement
    expect(review.disabled).toBe(true)
    fireEvent.change(editor, { target: { value: LOADED.replace('replicas: 2', 'replicas: 3') } })
    fireEvent.click(review)
    const row = await screen.findByTestId('apply-result')
    expect(row.dataset.action).toBe('update')
    expect(within(row).getByText('To change')).toBeTruthy()
    expect(screen.getByTestId('apply-count-update').textContent).toBe('1To change')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(onApplied).toHaveBeenCalled())
    expect(screen.getByText('Applied.')).toBeTruthy()
    expect(posted(f)).toEqual([
      { yaml: expect.stringContaining('replicas: 3'), mode: 'edit', dryRun: true, expect: { kind: 'Deployment', namespace: 'shop', name: 'web' } },
      { yaml: expect.stringContaining('replicas: 3'), mode: 'edit', dryRun: false, expect: { kind: 'Deployment', namespace: 'shop', name: 'web' } },
    ])
  })

  it('says an object changed meanwhile, and does not offer to apply a refused review', async () => {
    stub({ status: 200, body: { yaml: LOADED } }, [{ status: 200, body: { results: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', action: 'failed', error: 'conflict' }] } }])
    renderWithProviders(<YamlApplyDialog clusterId='c1' edit={{ kind: 'deployment', namespace: 'shop', name: 'web' }} onClose={vi.fn()} onApplied={vi.fn()} />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'Edit web' }), { target: { value: `${LOADED}# x\n` } })
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }))
    expect(await screen.findByText(/The object changed since it was opened/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('imports YAML into the namespace given, and says why YAML is refused', async () => {
    const f = stub({ status: 200, body: {} }, [{ status: 400, body: { error: 'invalid_yaml', message: 'bad indentation at line 2' } }])
    renderWithProviders(<YamlApplyDialog clusterId='c1' namespace='shop' onClose={vi.fn()} onApplied={vi.fn()} />)
    expect((screen.getByRole('textbox', { name: 'Namespace' }) as HTMLInputElement).value).toBe('shop')
    fireEvent.change(screen.getByRole('textbox', { name: 'Import YAML' }), { target: { value: 'kind: ConfigMap\n  bad' } })
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }))
    expect(await screen.findByText('The YAML cannot be read: bad indentation at line 2')).toBeTruthy()
    expect(posted(f)[0]).toEqual({ yaml: 'kind: ConfigMap\n  bad', mode: 'import', dryRun: true, namespace: 'shop' })
  })

  it('warns that a Secret is shown in clear', async () => {
    stub({ status: 200, body: { yaml: 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\nstringData:\n  password: x\n' } }, [])
    renderWithProviders(<YamlApplyDialog clusterId='c1' edit={{ kind: 'secret', namespace: 'shop', name: 'db' }} onClose={vi.fn()} onApplied={vi.fn()} />)
    expect(await screen.findByText(/This Secret's values are shown as text/)).toBeTruthy()
  })

  it('opens with YAML written by the deployment form: imported as it is, or reviewed against the object the form read', async () => {
    const created = { apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', action: 'create', before: '', after: 'kind: Deployment\n' }
    const f = stub({ status: 500, body: {} }, [{ status: 200, body: { results: [created] } }])
    renderWithProviders(<YamlApplyDialog clusterId='c1' namespace='shop' initial={{ text: LOADED }} onClose={vi.fn()} onApplied={vi.fn()} />)
    expect((screen.getByRole('textbox', { name: 'Import YAML' }) as HTMLTextAreaElement).value).toBe(LOADED)
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }))
    await screen.findByTestId('apply-result')
    expect(posted(f)[0]).toEqual({ yaml: LOADED, mode: 'import', dryRun: true, namespace: 'shop' })

    cleanup()
    const changed = LOADED.replace('replicas: 2', 'replicas: 5')
    const g = stub({ status: 500, body: {} }, [{ status: 200, body: { results: [{ ...created, action: 'update' }] } }])
    renderWithProviders(<YamlApplyDialog clusterId='c1' edit={{ kind: 'deployment', namespace: 'shop', name: 'web' }} initial={{ text: changed, loaded: LOADED }} onClose={vi.fn()} onApplied={vi.fn()} />)
    // Not read again: the form already read it, and its resourceVersion is the one a conflict is told by.
    expect((screen.getByRole('textbox', { name: 'Edit web' }) as HTMLTextAreaElement).value).toBe(changed)
    expect(g.mock.calls.filter(c => !(c[1] as RequestInit | undefined)?.method)).toEqual([])
    const review = screen.getByRole('button', { name: 'Review changes' }) as HTMLButtonElement
    expect(review.disabled).toBe(false)
    fireEvent.click(review)
    await screen.findByTestId('apply-result')
    expect(posted(g)[0]).toEqual({ yaml: changed, mode: 'edit', dryRun: true, expect: { kind: 'Deployment', namespace: 'shop', name: 'web' } })
  })

  it.each([
    ['impersonation_off', /does not let its users act as themselves/],
    ['read_only_namespace', /your role only reads in the namespace of one of these objects/],
    ['service_type', /does not let the members of its projects expose a Service this way/],
  ])('says why a project member\'s YAML is refused (%s)', async (code, text) => {
    stub({ status: 200, body: {} }, [{ status: 403, body: { error: code } }])
    renderWithProviders(<YamlApplyDialog clusterId='c1' namespace='shop' onClose={vi.fn()} onApplied={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Import YAML' }), { target: { value: LOADED } })
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }))
    expect(await screen.findByText(text)).toBeTruthy()
  })
})
