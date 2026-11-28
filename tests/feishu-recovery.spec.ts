import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, machineOf, workerProbe } from '../src/deployment.ts'
import { Setup, type SetupHost } from '../src/app/setup.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import { waitForFeishuAccount } from '../src/sources/feishu-loops.ts'
import type { SourceContext } from '../src/sources/host.ts'

vi.mock('../src/deployment.ts', async original => ({
  ...await original<typeof import('../src/deployment.ts')>(), workerProbe: vi.fn(),
}))
const bot = { cli: process.execPath, appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot', name: 'Bot' }
const settings = (enabled = true, cli = process.execPath) => SettingsSchema.parse({ sources: { feishu: { enabled, config: { cli } } } })
const make = () => {
  let broken = true
  const controller = new AbortController()
  const probe = vi.fn(async (argv: string[]) => {
    if (broken) throw new SetupError('feishuCliFailed', { output: 'DO-NOT-LOG-SECRET' })
    if (argv[1] === 'auth') return JSON.stringify({ appId: bot.appId, brand: bot.brand, identities: { bot: { status: 'ready' } } })
    if (argv[1] === 'config') return 'strict-mode: bot'
    return JSON.stringify({ bot: { open_id: bot.botId, app_name: bot.name } })
  })
  vi.mocked(workerProbe).mockReturnValue(probe)
  const host = { context: { subprocess: {}, logger: { info: vi.fn(), warn: vi.fn() } },
    machine: machineOf(Config({ stateDir: 'F:\\trial\\superagent', executionMode: 'local' })),
    lifetime: controller.signal, restart: vi.fn() } as unknown as SetupHost
  return { setup: new Setup(host), host, controller, probe, fix: () => { broken = false } }
}
beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.useRealTimers())

describe('Feishu account recovery without restarting workers', () => {
  it('recovers the existing deployment after startup failure and clears the account problem', async () => {
    const f = make()
    expect(await f.setup.run(settings())).toBe(true)
    const deployment = f.setup.deployment
    expect(deployment.feishu).toBeUndefined()
    expect(f.setup.feishuProblem).toBeDefined()
    f.fix()
    await f.setup.recoverFeishu(settings())
    expect(f.setup.deployment).toBe(deployment)
    expect(deployment.feishu).toEqual(bot)
    expect(f.setup.feishuProblem).toBeUndefined()
    expect(f.host.restart).not.toHaveBeenCalled()
  })
  it('shares one in-flight probe and retains only safe diagnostics on failure', async () => {
    const f = make()
    await f.setup.run(settings())
    f.probe.mockClear()
    vi.mocked(f.host.context.logger.warn).mockClear()
    const first = f.setup.recoverFeishu(settings())
    expect(f.setup.recoverFeishu(settings())).toBe(first)
    await first
    expect(f.probe).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(f.setup.feishuProblem)).not.toContain('DO-NOT-LOG-SECRET')
    expect(JSON.stringify(vi.mocked(f.host.context.logger.warn).mock.calls)).not.toContain('DO-NOT-LOG-SECRET')
  })
  it('does not probe disabled, unconfigured, healthy or aborted accounts', async () => {
    const f = make()
    await f.setup.run(settings())
    f.probe.mockClear()
    await f.setup.recoverFeishu(settings(false))
    await f.setup.recoverFeishu(settings(true, ''))
    await f.setup.recoverFeishu(settings(), AbortSignal.abort())
    expect(f.probe).not.toHaveBeenCalled()
    f.fix()
    await f.setup.recoverFeishu(settings())
    f.probe.mockClear()
    await f.setup.recoverFeishu(settings())
    expect(f.probe).not.toHaveBeenCalled()
  })
})

const gate = () => {
  let active = true
  const deployment = { feishu: undefined as unknown }
  const recoverAccount = vi.fn(async (_signal?: AbortSignal) => {})
  const report = vi.fn()
  const ctx = { ready: Promise.resolve(), deployment, configured: () => true,
    config: () => active ? { cli: process.execPath } : undefined, recoverAccount, report,
    problem: new SetupError('feishuCliFailed').problem } as unknown as SourceContext
  return { ctx, deployment, recoverAccount, report, disable: () => { active = false } }
}
describe('one recovery gate for all Feishu loops', () => {
  it('retries until fixed so all loops can start together', async () => {
    const f = gate()
    f.recoverAccount.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => { f.deployment.feishu = bot })
    expect(await waitForFeishuAccount(f.ctx, new AbortController().signal, 1)).toBe(true)
    expect(f.recoverAccount).toHaveBeenCalledTimes(2)
    expect(f.report).toHaveBeenCalledWith('feishu', expect.objectContaining({ state: 'error' }))
  })
  it('makes no probes while disabled and exits promptly on abort', async () => {
    const f = gate()
    f.disable()
    const controller = new AbortController()
    const running = waitForFeishuAccount(f.ctx, controller.signal)
    await Promise.resolve()
    controller.abort()
    expect(await running).toBe(false)
    expect(f.recoverAccount).not.toHaveBeenCalled()
  })
  it('abort stops waiting even when a recovery hook is slow', async () => {
    const f = gate()
    f.recoverAccount.mockImplementation(() => new Promise(() => {}))
    const controller = new AbortController()
    const running = waitForFeishuAccount(f.ctx, controller.signal)
    await vi.waitFor(() => expect(f.recoverAccount).toHaveBeenCalledOnce())
    controller.abort()
    expect(await running).toBe(false)
    expect(f.recoverAccount.mock.calls[0]?.[0]?.aborted).toBe(true)
  })
  it('cancels an in-flight probe when its source is turned off', async () => {
    const f = gate()
    let signal: AbortSignal | undefined
    f.recoverAccount.mockImplementation(s => new Promise(resolve => {
      signal = s
      s?.addEventListener('abort', () => resolve(), { once: true })
    }))
    const controller = new AbortController()
    const running = waitForFeishuAccount(f.ctx, controller.signal)
    await vi.waitFor(() => expect(f.recoverAccount).toHaveBeenCalledOnce())
    f.disable()
    await vi.waitFor(() => expect(signal?.aborted).toBe(true), { timeout: 2000 })
    controller.abort()
    expect(await running).toBe(false)
    expect(f.recoverAccount).toHaveBeenCalledOnce()
  })
  it('keeps legacy contexts without the optional hook on their original path', async () => {
    const f = gate()
    delete f.ctx.recoverAccount
    expect(await waitForFeishuAccount(f.ctx, new AbortController().signal)).toBe(true)
    expect(await waitForFeishuAccount(f.ctx, AbortSignal.abort())).toBe(true)
  })
})
