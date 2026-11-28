import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configPath, ensureCredentials, IDENTITY_FILE, manageCredentials, readAppSecret, redactCredentialError, secretPath, writeAppSecret } from '../src/infra/feishu-credentials.ts'
import { feishuEnvironment } from '../src/infra/feishu-environment.ts'
const dirs: string[] = []
const directory = () => { const d = mkdtempSync(join(tmpdir(), 'feishu-credentials-')); dirs.push(d); return d }
const app = { appId: 'cli_test', brand: 'feishu' as const }
const secret = 'test_secret_not_a_real_secret_1234'
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
describe('plugin-owned Feishu credentials', () => {
  it('leaves unmanaged credentials and bot identity policy untouched', () => {
    const d = directory(); writeFileSync(configPath(d), '{"strictMode":"off","apps":[]}')
    expect(ensureCredentials(d).state).toBe('unmanaged')
    expect(readFileSync(configPath(d), 'utf8')).toContain('off')
  })
  it('writes only a local secret file and a non-secret identity manifest', () => {
    const d = directory(); writeAppSecret(d, secret); manageCredentials(d, app)
    expect(readAppSecret(d)).toBe(secret)
    expect(readFileSync(join(d, IDENTITY_FILE), 'utf8')).not.toContain(secret)
    const config = JSON.parse(readFileSync(configPath(d), 'utf8'))
    expect(config.strictMode).toBe('bot')
    expect(config.apps).toEqual([{ ...app, appSecret: { source: 'file', id: secretPath(d).replaceAll('\\', '/') }, users: [] }])
    expect(readFileSync(configPath(d), 'utf8')).not.toContain(secret)
    expect(ensureCredentials(d).state).toBe('ok')
  })
  it('repairs missing config, bad JSON, keychain reversion and wrong account from the manifest', () => {
    const d = directory(); writeAppSecret(d, secret); manageCredentials(d, app)
    for (const content of [undefined, '{broken', '{"strictMode":"off","apps":[{"appId":"cli_other","appSecret":{"source":"keychain","id":"bad"}}]}']) {
      if (content === undefined) unlinkSync(configPath(d)); else writeFileSync(configPath(d), content)
      expect(ensureCredentials(d).state).toBe('repaired')
      expect(JSON.parse(readFileSync(configPath(d), 'utf8')).apps[0].appId).toBe(app.appId)
    }
  })
  it('repairs overwritten managed config at command/reconnect boundaries, while diagnostics stay read-only', () => {
    const d = directory(); writeAppSecret(d, secret); manageCredentials(d, app)
    writeFileSync(configPath(d), '{broken')
    feishuEnvironment(d, {}, false)
    expect(readFileSync(configPath(d), 'utf8')).toBe('{broken')
    expect(feishuEnvironment(d).LARKSUITE_CLI_CONFIG_DIR).toBe(d)
    expect(JSON.parse(readFileSync(configPath(d), 'utf8')).apps[0].appSecret.source).toBe('file')
  })
  it('fails closed on missing secret or broken manifest, without falling back to the legacy plugin', () => {
    const d = directory(); writeAppSecret(d, secret); manageCredentials(d, app)
    unlinkSync(secretPath(d)); expect(() => ensureCredentials(d)).toThrow('missing or unreadable')
    writeAppSecret(d, secret); writeFileSync(join(d, IDENTITY_FILE), '{}')
    expect(() => ensureCredentials(d)).toThrow('manifest')
  })
  it('redacts the secret from CLI diagnostics and rejects invalid values', () => {
    const d = directory(); writeAppSecret(d, secret)
    expect(redactCredentialError(`failed ${secret}`, d)).toBe('failed [REDACTED]')
    expect(() => writeAppSecret(d, 'bad\nvalue')).toThrow('format')
    expect(readAppSecret(d)).toBe(secret)
  })
})
