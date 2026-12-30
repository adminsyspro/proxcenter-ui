import { describe, it, expect } from 'vitest'
import { isSensitiveKey, maskOccurrences, maskValue, redactManifest, redactNotes, redactValues } from './redact'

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
  it('masks what a key name does not announce: environment values, connection strings, secret flags', () => {
    const found = new Set<string>()
    const out = redactValues({
      extraEnvVars: [{ name: 'DATABASE_URL', value: 'postgres://app:hunter2@db/app' }, { name: 'LOG_LEVEL', value: 'debug' }, { name: 'FROM', valueFrom: { secretKeyRef: { name: 'db', key: 'url' } } }],
      env: { SMTP_PASS: 'smtp-pass-value', REGION: 'eu' },
      controller: { extraEnv: [{ name: 'API', value: 'api-value-1234' }] },
      externalDatabase: { url: 'mysql://root:rootpw@10.0.0.5:3306/app', host: 'db.internal' },
      args: ['--log-level=info', '--api-key=placeholder-value', '--db=redis://:redispw@cache:6379/0', '--verbose'],
      image: { repository: 'registry.example.com/team/app', tag: '1.2.3' },
      homepage: 'https://user@example.com/docs',
      replicas: 3,
    }, found) as any
    const text = JSON.stringify(out)
    for (const leak of ['hunter2', 'smtp-pass-value', 'api-value-1234', 'rootpw', 'placeholder-value', 'redispw']) expect(text, leak).not.toContain(leak)
    // The names stay, and so does what carries no secret.
    expect(out.extraEnvVars.map((e: any) => e.name)).toEqual(['DATABASE_URL', 'LOG_LEVEL', 'FROM'])
    expect(out.extraEnvVars[2].valueFrom).toBeDefined()
    expect(Object.keys(out.env)).toEqual(['SMTP_PASS', 'REGION'])
    expect(out.externalDatabase.host).toBe('db.internal')
    expect(out.args[0]).toBe('--log-level=info')
    expect(out.args[3]).toBe('--verbose')
    expect(out.image).toEqual({ repository: 'registry.example.com/team/app', tag: '1.2.3' })
    expect(out.homepage).toBe('https://user@example.com/docs')
    expect(out.replicas).toBe(3)
    // Collected, so the same values are masked in the manifest and the notes.
    for (const v of ['postgres://app:hunter2@db/app', 'smtp-pass-value', 'mysql://root:rootpw@10.0.0.5:3306/app', '--api-key=placeholder-value']) expect(found.has(v), v).toBe(true)
  })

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

describe('pentest pass 3: what a read-only role could still read', () => {
  it('masks the keys that hold a secret under another name, keeps those that only name one', () => {
    for (const k of ['adminPass', 'passphrase', 'pass', 'dbPwd', 'licenseKey', 'license', 'kubeconfig', 'sessionCookie']) expect(isSensitiveKey(k), k).toBe(true)
    for (const k of ['secretName', 'existingSecret', 'tokenSecretRef', 'passwordSecretKeyRef', 'authEnabled', 'image', 'replicas']) expect(isSensitiveKey(k), k).toBe(false)
  })

  it('masks a Secret or a ConfigMap wherever the manifest nests it, a List included', () => {
    const manifest = 'apiVersion: v1\nkind: List\nitems:\n  - apiVersion: v1\n    kind: Secret\n    metadata: { name: pt-x }\n    stringData: { k: PT-HELM-MANIFEST-LIST }\n  - apiVersion: v1\n    kind: ConfigMap\n    metadata: { name: cm }\n    data: { conf: PT-HELM-CM-LIST }\n'
    const out = redactManifest(manifest)!
    expect(out).not.toContain('PT-HELM-MANIFEST-LIST')
    expect(out).not.toContain('PT-HELM-CM-LIST')
    expect(out).toContain('name: pt-x')
  })

  it('masks in the notes a value given after a secret word, and the values already found', () => {
    const notes = 'Thank you for installing.\ngenerated admin password: PT-HELM-NOTES-1\nAPI token = PT-HELM-NOTES-2\nRun: kubectl get secret app -o jsonpath="{.data.password}" | base64 -d\nVisit http://app.local\n'
    const out = redactNotes(notes, new Set(['known-secret-value']))
    expect(out).not.toContain('PT-HELM-NOTES-1')
    expect(out).not.toContain('PT-HELM-NOTES-2')
    expect(out).toContain('{.data.password}')
    expect(out).toContain('Visit http://app.local')
    expect(redactNotes('user known-secret-value here', new Set(['known-secret-value']))).not.toContain('known-secret-value')
  })
})

describe('pentest pass 3 replay: what the read-only role still read', () => {
  it('masks keys that end in pw and a key given after a word naming one in the notes', () => {
    for (const k of ['rootPw', 'adminPW', 'db_pw', 'masterKey']) expect(isSensitiveKey(k), k).toBe(true)
    const notes = 'Your cluster is ready.\nmaster key: PT-NOTES-MASTER\nEncryption key = PT-NOTES-ENC\nThe key of the chart is its name.\n'
    const out = redactNotes(notes)
    expect(out).not.toContain('PT-NOTES-MASTER')
    expect(out).not.toContain('PT-NOTES-ENC')
    expect(out).toContain('The key of the chart is its name.')
  })
})

describe('a manifest or notes made to cost', () => {
  it('hides a manifest whose objects hold too many values, and one with too many secrets to look for', () => {
    expect(redactManifest('- a\n'.repeat(600_000))).toBeNull()
    const secrets = Array.from({ length: 20_000 }, (_, i) => `secret-${i}`)
    expect(redactManifest(`a: ${'x'.repeat(1 << 20)}\n`, secrets)).toBeNull()
  })
  it('masks the notes whole when they cannot be searched', () => {
    const secrets = Array.from({ length: 20_000 }, (_, i) => `secret-${i}`)
    expect(redactNotes('x'.repeat(1 << 20), secrets)).toMatch(/^\[redacted:[0-9a-f]{8}\]$/)
  })
  it('gives up when the masks make the text grow without end', () => {
    expect(maskOccurrences('abcd'.repeat(1 << 20), ['abcd'])).toBeNull()
    expect(maskOccurrences('abcd'.repeat(100), ['abcd'])).toContain('[redacted:')
  })
})
