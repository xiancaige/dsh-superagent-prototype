/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, localDeployment, resolveDeployment, resolveFeishuBot, resolveWecomBot, workerProbe, type Deployment, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Explicit local mode optionally verifies a configured Feishu bot, without GitHub, shims, or process-wide environment changes.
 * GitHub mode resolves the repository and accounts by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  private feishuRecovery?: Promise<void>
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  wecomProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    const local = host.machine.executionMode === 'local'
    this.path = local ? process.env.PATH ?? '' : withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = local ? {} : agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> {
    return this.host.machine.executionMode === 'local' ? {} : { ...this.variables, PATH: this.path }
  }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Retry only the missing bot, without restarting the runtime or any running assignment. */
  recoverFeishu(settings: Settings, signal?: AbortSignal): Promise<void> {
    if (this.feishuRecovery) return this.feishuRecovery
    const deployment = this.resolved
    const source = settings.sources.feishu
    if (!deployment || deployment.feishu || !source?.enabled || !source.config.cli
      || this.host.lifetime.aborted || signal?.aborted) return Promise.resolve()
    const lifetime = signal ? AbortSignal.any([this.host.lifetime, signal]) : this.host.lifetime
    const recovery = Promise.resolve().then(async () => {
      if (lifetime.aborted) return
      const { context, machine } = this.host
      const probe = workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
      try {
        const feishu = await resolveFeishuBot(machine, source.config, probe)
        if (lifetime.aborted || this.resolved !== deployment) return
        if (feishu) {
          deployment.feishu = feishu
          this.feishuProblem = undefined
          context.logger.info('dsh-superagent recovered Feishu account without restarting workers')
        }
      } catch (error) {
        if (lifetime.aborted) return
        // CLI output can contain credentials. Retain the structured reason, never raw subprocess output.
        const safe = error instanceof SetupError ? new SetupError(error.code) : new SetupError('feishuCliFailed')
        this.feishuProblem = safe.problem
        context.logger.warn('dsh-superagent Feishu account recovery failed (%s); retrying automatically', safe.code)
      }
    }).finally(() => { if (this.feishuRecovery === recovery) this.feishuRecovery = undefined })
    this.feishuRecovery = recovery
    return recovery
  }
  /** Trigger a restart to re-run setup, refusing if setup, Feishu and WeCom are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem && !this.wecomProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    if (machine.executionMode === 'local') {
      if (block === 'source:github') throw new UserError('sourceNotInstalled', { source: 'github' })
      if (block !== 'source:feishu' && block !== 'source:wecom') return
    }
    // The WeCom bot needs no CLI probe: its fields are read from the saved settings and the environment, so a save only validates them.
    const check = block === 'source:wecom' ? Promise.resolve(resolveWecomBot(settings.sources.wecom?.config))
      : block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, (argv, env) => this.probe()(argv, env))
        : resolveDeployment(machine, settings.sources.github?.config, this.probe())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.host.machine.executionMode !== 'local' && this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    // A re-run rereads the WeCom account from what it finds now; a save that fixed it must clear its problem.
    this.wecomProblem = undefined
    this.feishuProblem = undefined
    // Lazily construct the worker probe: unconfigured local deployments need no subprocess service.
    const probe: ReturnType<Setup['probe']> = (argv, env) => this.probe()(argv, env)
    const deployment = machine.executionMode === 'local' ? localDeployment(machine)
      : await resolveDeployment(machine, settings.sources.github?.config, probe)
    // The WeCom account is read from the settings and the environment, never probed by a CLI, and never stops the rest.
    const wecom = await Promise.resolve().then(() => resolveWecomBot(settings.sources.wecom?.config)).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.wecomProblem = error.problem
      context.logger.warn('dsh-superagent leaves WeCom out: %s', error.message)
      return undefined
    })
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}), ...(wecom ? { wecom } : {}) }
    if (machine.executionMode === 'local') return resolved
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}
