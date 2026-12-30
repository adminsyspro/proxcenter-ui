import { describe, it, expect, vi, beforeEach } from 'vitest'

const runMock = vi.fn()
vi.mock('./podExec', () => ({ runInPod: (...a: any[]) => runMock(...a) }))

import { listDirectory, readFile, parseStatLine, sortEntries, MAX_ENTRIES, MAX_DOWNLOAD_BYTES } from './files'

const cred: any = {}
const target = { namespace: 'web', pod: 'shop', container: 'app' }
const ok = (stdout: string, extra = {}) => ({ stdout: Buffer.from(stdout), stderr: '', exitCode: 0, truncated: false, ...extra })

beforeEach(() => runMock.mockReset())

describe('parseStatLine', () => {
  it('reads GNU and BusyBox lines, the name after the fourth slash', () => {
    expect(parseStatLine('directory/4096/1764410000/drwxr-xr-x/conf.d')).toEqual({ name: 'conf.d', type: 'directory', size: 4096, modifiedAt: '2025-11-29T09:53:20.000Z', mode: 'drwxr-xr-x' })
    expect(parseStatLine('regular file/644/1764410000/-rw-r--r--/nginx.conf')?.type).toBe('file')
    expect(parseStatLine('regular empty file/0/0/-rw-r--r--/empty')).toMatchObject({ type: 'file', modifiedAt: null })
    expect(parseStatLine('symbolic link/12/1/lrwxrwxrwx/modules')?.type).toBe('symlink')
    expect(parseStatLine('fifo/0/1/prw-r--r--/pipe')?.type).toBe('other')
    expect(parseStatLine('garbage')).toBeNull()
    expect(parseStatLine('directory/x/1/d/name')).toBeNull()
    expect(parseStatLine('directory/1/1/d/')).toBeNull()
  })
  it('sorts directories first, then by name', () => {
    const e = (name: string, type: any) => ({ name, type, size: 0, modifiedAt: null, mode: '' })
    expect(sortEntries([e('b', 'file'), e('z', 'directory'), e('a', 'file'), e('c', 'directory')]).map(x => x.name)).toEqual(['c', 'z', 'a', 'b'])
  })
})

describe('listDirectory', () => {
  it('runs sh with the path as an argument, never inside the script', async () => {
    runMock.mockResolvedValue(ok('regular file/1/1/-rw/b\ndirectory/1/1/d/a\n'))
    const r = await listDirectory(cred, target, '/etc/$(reboot)')
    expect(r).toMatchObject({ ok: true, truncated: false })
    expect(r.ok && r.entries.map(e => e.name)).toEqual(['a', 'b'])
    const [, , command, opts] = runMock.mock.calls[0]
    expect(command.slice(0, 2)).toEqual(['sh', '-c'])
    expect(command[2]).not.toContain('reboot')
    expect(command.slice(3)).toEqual(['sh', '/etc/$(reboot)'])
    expect(opts.maxBytes).toBeGreaterThan(0)
  })
  it('says the list was cut past the cap', async () => {
    runMock.mockResolvedValue(ok(Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => `regular file/1/1/-rw/f${i}`).join('\n')))
    const r = await listDirectory(cred, target, '/')
    expect(r.ok && r.entries.length).toBe(MAX_ENTRIES)
    expect(r.ok && r.truncated).toBe(true)
  })
  it('maps exit codes and refusals', async () => {
    const cases: [object, string][] = [
      [{ exitCode: 4 }, 'not_found'], [{ exitCode: 3 }, 'not_a_directory'],
      [{ exitCode: -1, failure: 'forbidden' }, 'forbidden'], [{ exitCode: -1, failure: 'blocked' }, 'blocked'], [{ exitCode: -1, failure: 'timeout' }, 'timeout'],
      [{ exitCode: -1, failure: 'HTTP 400' }, 'not_found'], [{ exitCode: -1, failure: 'HTTP 500' }, 'unreachable'], [{ exitCode: -1, failure: 'unreachable' }, 'unreachable'],
      [{ exitCode: -1, failure: 'exec: "sh": executable file not found in $PATH' }, 'no_shell'], [{ exitCode: 1 }, 'failed'],
    ]
    for (const [o, error] of cases) {
      runMock.mockResolvedValueOnce({ stdout: Buffer.alloc(0), stderr: '', truncated: false, ...o })
      expect(await listDirectory(cred, target, '/'), error).toEqual({ ok: false, error })
    }
  })
})

describe('readFile', () => {
  it('returns the content, refuses past 20 MB and what is not a file', async () => {
    runMock.mockResolvedValueOnce(ok('hello'))
    expect(await readFile(cred, target, '/etc/hostname')).toEqual({ ok: true, content: Buffer.from('hello') })
    expect(runMock.mock.calls[0][3].maxBytes).toBe(MAX_DOWNLOAD_BYTES + 1)
    runMock.mockResolvedValueOnce(ok('x', { truncated: true }))
    expect(await readFile(cred, target, '/big')).toEqual({ ok: false, error: 'too_large' })
    runMock.mockResolvedValueOnce({ stdout: Buffer.alloc(0), stderr: '', exitCode: 3, truncated: false })
    expect(await readFile(cred, target, '/etc')).toEqual({ ok: false, error: 'not_a_file' })
  })
})
