import { describe, it, expect } from 'vitest'
import { isSensitiveKey, maskOccurrences, maskValue, redactManifest, redactValues } from './redact'

const MASK = /^\[redacted:[0-9a-f]{8}\]$/

describe('isSensitiveKey', () => {
  it('flags keys that look like secrets', () => {
    for (const k of ['password', 'adminPassword', 'db_passwd', 'clientSecret', 'apiToken', 'api-key', 'accessKey', 'tls.key', 'privateKey', 'auth', 'credentials', 'jwt', 'caCert', 'dsn']) {
      expect(isSensitiveKey(k), k).toBe(true)
    }
  })
  it('leaves ordinary keys', () => {
    for (const k of ['replicaCount', 'image', 'tag', 'enabled', 'certManager', 'keyboard', 'message']) expect(isSensitiveKey(k), k).toBe(false)
  })
})

describe('maskValue', () => {
  it('masks a value the same way each time, and two values apart', () => {
    expect(maskValue('s3cret')).toMatch(MASK)
    expect(maskValue('s3cret')).toBe(maskValue('s3cret'))
    expect(maskValue('s3cret')).not.toBe(maskValue('other'))
  })
})

describe('redactValues', () => {
  it('masks strings and numbers under a sensitive key at any depth, and collects them', () => {
    const found = new Set<string>()
    const out = redactValues({ auth: { username: 'admin', enabled: true, port: 5432 }, password: 'pw-1', image: { tag: '1.27' }, list: [{ token: 'abcd' }], empty: { secret: '' } }, found) as any
    expect(out.auth.username).toMatch(MASK)
    expect(out.auth.enabled).toBe(true)
    expect(out.auth.port).toMatch(MASK)
    expect(out.password).toMatch(MASK)
    expect(out.image.tag).toBe('1.27')
    expect(out.list[0].token).toMatch(MASK)
    expect(out.empty.secret).toBe('')
    expect([...found].sort()).toEqual(['5432', 'abcd', 'admin', 'pw-1'])
  })
})

describe('maskOccurrences', () => {
  it('masks every occurrence, longest first, ignoring very short values', () => {
    const text = 'user admin, password admin123, pin 42'
    const out = maskOccurrences(text, ['admin', 'admin123', '42'])
    expect(out).not.toContain('admin')
    expect(out).toContain('pin 42')
    expect(out).toContain(maskValue('admin123'))
  })
})

describe('redactManifest', () => {
  const manifest = `---
# Source: demo/templates/secret.yaml
apiVersion: v1
kind: Secret
metadata:
  name: auth
stringData:
  password: "hunter22"
data:
  token: aHVudGVy
---
# Source: demo/templates/cm.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: cfg
data:
  message: hello
---
# Source: demo/templates/deploy.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  annotations:
    note: "uses hunter22"
spec:
  template:
    spec:
      containers:
        - name: web
          image: nginx
          env:
            - name: MESSAGE
              value: hello
            - name: FROM_SECRET
              valueFrom:
                secretKeyRef: { name: auth, key: password }
`
  it('masks Secret and ConfigMap data, env values and the known secrets, keeping the source comments', () => {
    const out = redactManifest(manifest, ['hunter22'])!
    expect(out).not.toContain('hunter22')
    expect(out).not.toContain('aHVudGVy')
    expect(out).not.toContain('value: hello')
    expect(out).not.toMatch(/message: hello/)
    expect(out).toContain('# Source: demo/templates/deploy.yaml')
    expect(out).toContain('image: nginx')
    expect(out).toContain('secretKeyRef')
    expect(out.split('\n---\n').length + (out.startsWith('---') ? 0 : 1)).toBeGreaterThanOrEqual(3)
  })
  it('hides a manifest that does not parse, and keeps an empty one empty', () => {
    expect(redactManifest('a: [unclosed\nkind: Secret')).toBeNull()
    expect(redactManifest('')).toBe('')
  })
})
