#!/usr/bin/env node
/** Read-only communication health check. Does not start a second event consumer.
 * node scripts/check-feishu.mjs <absolute-cli> <absolute-config-dir> [state-dir]
 * Outputs ONLY health, counters and IDs, never credentials or message content. */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { feishuEnvironment } from '../src/infra/feishu-environment.ts'
import { IDENTITY_FILE, readAppSecret, configPath } from '../src/infra/feishu-credentials.ts'
const [cli, dir, state] = process.argv.slice(2)
if (!cli || !dir || !isAbsolute(cli) || !isAbsolute(dir)) { console.error('Usage: node scripts/check-feishu.mjs <absolute-cli> <absolute-config-dir> [state-dir]'); process.exit(2) }
const env = feishuEnvironment(dir, process.env, false)
async function command(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let text = ''; let excessive = false
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')) }, 20000)
    child.stdout.on('data', chunk => { text += chunk; if (text.length > 1048576) { excessive = true; child.kill() } })
    child.stderr.resume() // Never log arbitrary CLI diagnostics or tokens.
    child.once('error', () => { clearTimeout(timer); reject(new Error('spawn failed')) })
    child.once('close', code => { clearTimeout(timer); if (code !== 0 || excessive) reject(new Error('CLI failed')); else { try { resolve(JSON.parse(text)) } catch { reject(new Error('invalid response')) } } })
  })
}
const result = { at: new Date().toISOString(), managedCredentials: false, botOnly: false, api: false, eventBus: false, messageConsumer: false, consumers: 0, pending: null, profileBootFilesPresent: false }
try {
  const config = JSON.parse(readFileSync(configPath(dir), 'utf8'))
  result.managedCredentials = existsSync(join(dir, IDENTITY_FILE)) && !!readAppSecret(dir) && config.apps?.[0]?.appSecret?.source === 'file'
  result.botOnly = config.strictMode === 'bot' && config.apps?.length === 1 && config.apps[0].users?.length === 0
} catch { /* Failed check remains false. */ }
try { const response = await command(['im', '+chat-list', '--as', 'bot', '--page-size', '1']); result.api = response.ok === true } catch { /* No sensitive diagnostics. */ }
try {
  const response = await command(['event', 'status', '--json'])
  const app = response.apps?.find(row => row.running)
  result.eventBus = !!app
  result.consumers = app?.active_consumers ?? 0
  result.messageConsumer = !!app?.consumers?.some(row => row.event_key === 'im.message.receive_v1')
} catch { /* No sensitive diagnostics. */ }
if (state) {
  let db
  try { db = new DatabaseSync(join(state, 'orchestrator.sqlite'), { readOnly: true }); result.pending = db.prepare("select count(*) n from outbox where json_extract(value,'$.status')='pending'").get().n } catch { /* Show unknown rather than success. */ } finally { db?.close() }
}
const profile = process.env.DSH_PROFILE_DIR
result.profileBootFilesPresent = !!profile && ['package.json', 'cordis.patch.yml'].every(name => existsSync(join(profile, name)))
console.log(JSON.stringify(result, null, 2))
process.exitCode = result.managedCredentials && result.botOnly && result.api && result.eventBus && result.messageConsumer && result.profileBootFilesPresent ? 0 : 1
