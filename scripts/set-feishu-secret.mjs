#!/usr/bin/env node
/** Import/rotate a Feishu secret via stdin only. Node 24+ (native TS stripping).
 * node scripts/set-feishu-secret.mjs <absolute-config-dir> <app-id> [feishu|lark]
 * Directory is plugin-private runtime state, NEVER the plugin checkout. */
import { isAbsolute, resolve } from 'node:path'
import { mkdirSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { manageCredentials, writeAppSecret } from '../src/infra/feishu-credentials.ts'
const [dir, appId, brand = 'feishu'] = process.argv.slice(2)
if (!dir || !isAbsolute(dir) || !/^cli_[A-Za-z0-9]+$/.test(appId ?? '') || !['feishu', 'lark'].includes(brand)) {
  console.error('Usage: node scripts/set-feishu-secret.mjs <absolute-config-dir> <app-id> [feishu|lark]; secret on stdin'); process.exit(2)
}
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
mkdirSync(dir, { recursive: true, mode: 0o700 })
const target = realpathSync(dir)
if (target.toLowerCase().startsWith(root.toLowerCase())) { console.error('Refusing credentials in plugin source tree'); process.exit(2) }
if (process.platform === 'win32') {
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
  // No secret in argv. Disable inherited broad grants before creating the secret.
  const acl = spawnSync('icacls.exe', [target, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'inherit' })
  if (acl.status !== 0) { console.error('Cannot restrict credential directory ACL; import stopped'); process.exit(1) }
}
let input = ''
for await (const chunk of process.stdin) { input += chunk; if (input.length > 512) throw new Error('Secret input is too large') }
try {
  writeAppSecret(target, input)
  const report = manageCredentials(target, { appId, brand })
  console.log(JSON.stringify({ state: report.state, appId, brand, strictMode: 'bot', source: 'file' }))
} catch { console.error('Secret import failed; no credential contents are logged'); process.exitCode = 1 }
input = ''
