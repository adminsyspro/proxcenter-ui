import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import KubectlTerminal from './KubectlTerminal'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stub(answers: { status: number; body: unknown }[]) {
  let n = 0
  const f = vi.fn(async () => {
    const a = answers[Math.min(n++, answers.length - 1)]
    return { ok: a.status < 400, status: a.status, json: async () => a.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}

const render = (onReady = vi.fn()) => {
  renderWithProviders(<KubectlTerminal clusterId='c1' clusterName='prod' namespace='shop' active onReady={onReady} />)
  return screen.getByRole('textbox', { name: 'kubectl command on prod' }) as HTMLInputElement
}
const type = (input: HTMLInputElement, text: string) => {
  fireEvent.change(input, { target: { value: text } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

describe('KubectlTerminal', () => {
  it('is ready at once, runs a line in the default namespace and shows its output', async () => {
    const f = stub([{ status: 200, body: { output: 'NAME\nweb\n', exitCode: 0, durationMs: 9 } }])
    const onReady = vi.fn()
    const input = render(onReady)
    expect(onReady).toHaveBeenCalled()
    expect(screen.getByText(/kubectl on prod, default namespace shop/)).toBeTruthy()
    type(input, 'kubectl get pods')
    expect(await screen.findByText(/NAME\s+web/)).toBeTruthy()
    expect(f).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/kubectl', expect.objectContaining({ method: 'POST', body: JSON.stringify({ command: 'get pods', namespace: 'shop' }) }))
    expect(input.value).toBe('')
  })

  it('shows a refusal, a cut output and a timeout as such', async () => {
    stub([
      { status: 400, body: { error: 'not_allowed', message: '"exec" is not available in this console.' } },
      { status: 200, body: { output: 'x', exitCode: 1, truncated: true, durationMs: 9 } },
      { status: 200, body: { output: '', exitCode: 124, timedOut: true, durationMs: 30000 } },
    ])
    const input = render()
    type(input, 'exec web -- sh')
    expect(await screen.findByText('"exec" is not available in this console.')).toBeTruthy()
    await waitFor(() => expect(input.disabled).toBe(false))
    type(input, 'get --raw /openapi/v2')
    expect(await screen.findByText('Output cut at 1 MB.')).toBeTruthy()
    await waitFor(() => expect(input.disabled).toBe(false))
    type(input, 'rollout status deploy/web')
    expect(await screen.findByText('Stopped after 30 seconds.')).toBeTruthy()
  })

  it('says why a user acting as itself is refused, else the generic refusal', async () => {
    stub([
      { status: 403, body: { error: 'impersonation_off' } },
      { status: 502, body: { error: 'bindings_failed' } },
      { status: 403, body: { error: 'Permission denied: k8s.manage' } },
    ])
    const input = render()
    type(input, 'get pods')
    expect(await screen.findByText(/an administrator turns on the kubectl relay/)).toBeTruthy()
    await waitFor(() => expect(input.disabled).toBe(false))
    type(input, 'get pods')
    expect(await screen.findByText('ProxCenter could not prepare your access in the cluster. Try again.')).toBeTruthy()
    await waitFor(() => expect(input.disabled).toBe(false))
    type(input, 'get pods')
    expect(await screen.findByText('You do not have the right to manage this cluster.')).toBeTruthy()
  })

  it('keeps help and clear to itself, and walks the lines typed with the arrows', async () => {
    const f = stub([{ status: 200, body: { output: 'ok\n', exitCode: 0, durationMs: 1 } }])
    const input = render()
    type(input, 'help')
    expect(screen.getByText(/Available: get, describe, logs/)).toBeTruthy()
    type(input, 'get ns')
    await screen.findByText('ok')
    await waitFor(() => expect(input.disabled).toBe(false))
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.value).toBe('get ns')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.value).toBe('help')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.value).toBe('')
    type(input, 'clear')
    expect(screen.queryAllByTestId('kubectl-entry')).toHaveLength(0)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('says ProxCenter does not answer when the call fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const input = render()
    type(input, 'get pods')
    expect(await screen.findByText('ProxCenter does not answer.')).toBeTruthy()
  })
})
