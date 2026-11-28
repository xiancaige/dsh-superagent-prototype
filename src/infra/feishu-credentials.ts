/** Plugin-owned local Feishu credentials. Secrets never enter settings, logs, Git or process argv.
 * The CLI's native file source avoids coupling communication to Windows keychain/DPAPI state.
 * Existing unmanaged CLI configurations are left alone. An identity manifest makes managed
 * config repair possible without guessing an account or changing the selected bot. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const SECRET_FILE = 'app-secret'
export const IDENTITY_FILE = 'superagent-bot.json'
export interface BotCredentialsFile { appId: string; brand: 'feishu' | 'lark' }
export type CredentialState = 'ok' | 'repaired' | 'unmanaged'
export interface CredentialReport { state: CredentialState; detail: string }
const forward = (path: string): string => path.replaceAll('\\', '/')
export const secretPath = (configDir: string): string => join(configDir, SECRET_FILE)
export const configPath = (configDir: string): string => join(configDir, 'config.json')

function atomicWrite(file: string, value: string, privateFile = false): void {
  const temporary = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(temporary, value, { encoding: 'utf8', mode: privateFile ? 0o600 : 0o644, flag: 'wx' })
    if (privateFile && process.platform !== 'win32') chmodSync(temporary, 0o600)
    renameSync(temporary, file)
  } finally { if (existsSync(temporary)) unlinkSync(temporary) }
}
export function readAppSecret(configDir: string): string | undefined {
  try { return readFileSync(secretPath(configDir), 'utf8').trim() || undefined } catch { return undefined }
}
/** Caller must restrict the directory ACL on Windows before importing a secret. */
export function writeAppSecret(configDir: string, secret: string): string {
  const value = secret.trim()
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw new Error('Invalid Feishu app secret format')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  atomicWrite(secretPath(configDir), `${value}\n`, true)
  return secretPath(configDir)
}
function identity(value: unknown): BotCredentialsFile {
  const row = value as Partial<BotCredentialsFile> | null
  if (!row || typeof row.appId !== 'string' || !/^cli_[A-Za-z0-9]+$/.test(row.appId)
    || !['feishu', 'lark'].includes(row.brand ?? '')) throw new Error('Invalid managed Feishu bot identity')
  return row as BotCredentialsFile
}
export function manageCredentials(configDir: string, app: BotCredentialsFile): CredentialReport {
  identity(app)
  if (!readAppSecret(configDir)) throw new Error('Managed Feishu app secret is missing or unreadable')
  atomicWrite(join(configDir, IDENTITY_FILE), `${JSON.stringify(app)}\n`)
  return ensureCredentials(configDir)
}
/** Rebuilds only a manifest-owned config, never adopts a foreign/user/multi-app CLI implicitly. */
export function ensureCredentials(configDir: string): CredentialReport {
  const manifest = join(configDir, IDENTITY_FILE)
  if (!existsSync(manifest)) return { state: 'unmanaged', detail: 'Using the existing unmanaged CLI configuration' }
  let app: BotCredentialsFile
  try { app = identity(JSON.parse(readFileSync(manifest, 'utf8'))) }
  catch { throw new Error('Managed Feishu identity manifest is invalid or unreadable') }
  if (!readAppSecret(configDir)) throw new Error('Managed Feishu app secret is missing or unreadable')
  const next = { strictMode: 'bot', apps: [{ ...app, appSecret: { source: 'file', id: forward(secretPath(configDir)) }, users: [] }] }
  let current: unknown
  try { current = JSON.parse(readFileSync(configPath(configDir), 'utf8')) } catch { /* Repair missing or corrupt managed config. */ }
  if (JSON.stringify(current) === JSON.stringify(next)) return { state: 'ok', detail: 'Managed file credentials are configured' }
  atomicWrite(configPath(configDir), `${JSON.stringify(next, null, 2)}\n`)
  return { state: 'repaired', detail: 'Restored managed bot-only file credential configuration' }
}
export function redactCredentialError(message: string, configDir?: string): string {
  const secret = configDir ? readAppSecret(configDir) : undefined
  return secret ? message.split(secret).join('[REDACTED]') : message
}
