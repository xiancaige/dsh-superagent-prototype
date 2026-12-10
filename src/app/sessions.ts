/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, freezeMessage, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import { renderSkillContent } from '@deepseek-ai/dsh-skill'
import { dirname } from 'node:path'
import { z } from 'zod'
import { advanceBlockedCode, blockedForEnvironment, canAdvanceTicket, key, latestReport, liveTicket, ticketStage, waitsForPerson, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { applyRoleModel, initializeRoleModel } from './role-models.ts'
import type { RoleModel } from '../policy.ts'
import { bundledSkills, supervisorSkill } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'> & { triggers?: Pick<Store['triggers'], 'disposition'> }
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  paused?(): boolean
  /** Whether the main Session still has active/pending evaluations or recoverable timed-out evaluations. */
  hasPendingMasterWork?(): boolean
  advanceLockBlocked?(ticket: Ticket): boolean
  /** Called after the main Session finishes a turn cleanly (`reason.kind === 'completed'`). */
  onMasterTurnCompleted?(): void
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
/** The worker preset of a ticket's `workspaceRole`: the operations worker for tooling and AI files, else the game worker. */
export const OPS_PRESET = 'dsh-superagent-worker-ops'
export const workerPreset = (role?: string): string => role === 'ops' ? OPS_PRESET : WORKER_PRESET
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  'experience_read', 'experience_feedback']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

const RECOVERY_WAKE_PREFIX = 'dsh-superagent:recovery-wake:'
const MAX_EMPTY_WAKE_ATTEMPTS = 24

function isNonRecoveryRelay(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  if (String(event.data.id ?? '').startsWith(RECOVERY_WAKE_PREFIX)) return false
  const source = event.data.source as { kind?: unknown; plugin?: unknown; form?: unknown }
  return (source.kind === 'dsh-superagent' && source.form !== 'notice')
    || (source.kind === 'plugin' && source.plugin === 'dsh-superagent')
}

function supervisorReports(messages: readonly UserMessage[]): { inject: boolean; ticketIds: string[]; unansweredTicketIds: string[]; actionableAfterAnswer: string[] } {
  let inject = false
  const ticketIds: string[] = []
  const unansweredTicketIds: string[] = []
  const actionableAfterAnswer: string[] = []
  for (const message of messages) {
    const source = message.source as { kind?: unknown; plugin?: unknown }
    if (source.kind !== 'dsh-superagent' && !(source.kind === 'plugin' && source.plugin === 'dsh-superagent')) continue
    for (const block of message.content) {
      if (block.type !== 'text') continue
      try {
        const parsed = JSON.parse(block.text) as { kind?: unknown; state?: unknown; answer_to?: unknown; advance_blocked?: unknown; unanswered_triggers?: unknown; ticket?: { ticket_id?: unknown } }
        if (parsed.kind === 'worker_report' || parsed.kind === 'worker_attention') {
          inject = true
          if (typeof parsed.ticket?.ticket_id === 'string') {
            ticketIds.push(parsed.ticket.ticket_id)
            if (typeof parsed.answer_to === 'string') actionableAfterAnswer.push(parsed.ticket.ticket_id)
            if ((parsed.state === 'failed' || parsed.state === 'blocked' || typeof parsed.advance_blocked === 'string')
              && Array.isArray(parsed.unanswered_triggers) && parsed.unanswered_triggers.length > 0) {
              unansweredTicketIds.push(parsed.ticket.ticket_id)
            }
          }
        } else if (parsed.kind === 'lock_owner_alert' || parsed.kind === 'lock_released') {
          inject = true
          if (typeof parsed.ticket?.ticket_id === 'string') {
            ticketIds.push(parsed.ticket.ticket_id)
            if (parsed.kind === 'lock_released') actionableAfterAnswer.push(parsed.ticket.ticket_id)
          }
        } else if (parsed.kind === 'supervisor_nudge') {
          inject = true
        }
      } catch { /* Non-JSON message: ignore. */ }
    }
  }
  return { inject, ticketIds, unansweredTicketIds, actionableAfterAnswer }
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  private masterWakeTimer?: ReturnType<typeof setTimeout>
  private masterWakeAttempts = 0
  private masterEmptyWakeAttempts = 0
  private masterLastEndError = false
  private masterTurnHasRelay = false
  private masterUncompletedRelay = false
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      if (agent.id === this.host.masterId) this.clearMasterWake()
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
      if (agent.id === this.host.masterId) {
        if (event.type === 'turn/start') {
          this.masterTurnHasRelay = false
        } else if (isNonRecoveryRelay(event)) {
          this.masterTurnHasRelay = true
        } else if (event.type === 'turn/end') {
          if (event.data.reason.kind === 'error') {
            this.masterLastEndError = true
            if (this.masterTurnHasRelay) this.masterUncompletedRelay = true
          } else {
            this.masterLastEndError = false
            this.masterWakeAttempts = 0
            this.masterEmptyWakeAttempts = 0
            this.masterUncompletedRelay = false
            if (event.data.reason.kind === 'completed') {
              queueMicrotask(() => {
                if (this.host.closing()) return
                try { this.host.onMasterTurnCompleted?.() } catch (error) {
                  this.ctx.logger.warn('dsh-superagent onMasterTurnCompleted failed: %s', String(error))
                }
              })
            }
          }
        }
      }
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ticket = ticketId ? this.host.store.tickets.get(ticketId) : undefined
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticket ? workerPreset(ticket.workspaceRole) : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (agent.id === this.host.masterId) {
        if (status === 'running') this.clearMasterWake()
        else if (status === 'idle' && !this.host.closing() && this.masterLastEndError) this.scheduleMasterWake(agent)
      }
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  private clearMasterWake(): void {
    if (!this.masterWakeTimer) return
    clearTimeout(this.masterWakeTimer)
    this.masterWakeTimer = undefined
  }
  /** Re-arms error-turn recovery when new pending/timed-out work arises while the main Session sits idle after an error. */
  kickMasterRecovery(): void {
    const agent = this.ctx.agents.get(this.host.masterId as SessionId)
    if (!agent || agent.status !== 'idle' || !this.masterLastEndError || this.host.closing()) return
    this.masterEmptyWakeAttempts = 0
    this.scheduleMasterWake(agent)
  }
  private scheduleMasterWake(agent: Agent, overrideDelayMs?: number): void {
    if (this.masterWakeTimer || this.host.closing()) return
    if (agent.status !== 'idle') return
    if (typeof agent.inbox.remove !== 'function') return
    const hasInbox = agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0
    const hasPendingWork = (this.host.hasPendingMasterWork?.() ?? false) || this.masterUncompletedRelay
    if (!hasInbox && !hasPendingWork) return
    if (!hasInbox && overrideDelayMs === undefined && this.masterEmptyWakeAttempts >= MAX_EMPTY_WAKE_ATTEMPTS) return
    const delayMs = overrideDelayMs ?? (hasInbox
      ? Math.min(60_000, 5_000 * 2 ** Math.min(this.masterWakeAttempts++, 4))
      : Math.min(300_000, 5_000 * 2 ** Math.min(this.masterEmptyWakeAttempts, 6)))
    this.masterWakeTimer = setTimeout(() => {
      this.masterWakeTimer = undefined
      if (this.host.closing() || agent.status !== 'idle') return
      if (this.ctx.agents.get(agent.id) !== agent) return
      if (this.host.paused?.()) { this.scheduleMasterWake(agent, 30_000); return }
      const message = agent.inbox.nextStep[0] ?? agent.inbox.nextTurn[0]
      if (message) {
        const isNextStep = agent.inbox.nextStep[0] === message
        if (!agent.inbox.remove(message.id)) return
        if (isNextStep) agent.steer(message)
        else agent.followup(message)
        return
      }
      if (!((this.host.hasPendingMasterWork?.() ?? false) || this.masterUncompletedRelay)) return
      if (this.masterEmptyWakeAttempts >= MAX_EMPTY_WAKE_ATTEMPTS) return
      const attempt = ++this.masterEmptyWakeAttempts
      const wakeId = messageId(`recovery-wake:${Date.now()}:${attempt}`)
      agent.steer(freezeMessage({
        id: wakeId,
        role: 'user' as const,
        content: [{ type: 'text' as const, text: JSON.stringify({
          kind: 'recovery_wake',
          attempt,
          reason: 'Previous orchestrator turn ended with an error before completing. Check active candidates, unacted follow-ups/worker reports, or timed-out evaluations via orchestrator_read and finish routing or responding.',
        }) }],
        source: { kind: 'dsh-superagent' as const, form: 'relay' as const },
      }))
    }, delayMs)
    this.masterWakeTimer.unref?.()
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  /**
   * Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools,
   * sets `danger-full-access` permissions, and renames it to `title`. A worker session takes the preset its ticket's
   * `workspaceRole` names (`workerPreset`); an existing session keeps the preset it was created with.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', workspaceRole?: string): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? workerPreset(workspaceRole) : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    if (role === 'worker') {
      // A reclaimed ticket keeps its Session log. Recreate its registration and membership on resume.
      const workspace = await ctx.workspaceRegistry.create(cwd)
      await workspace.attachSession(id as SessionId)
    }
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Apply `model` to the existing main Session without mutating DSH's global default; returns false if the main Session does not exist yet. */
  async selectMasterModel(model: RoleModel): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in result) {
      if (result.error.code === 'session/not-found') return false
      throw result.error
    }
    await applyRoleModel(this.ctx, result.agent, model)
    return true
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** Whether a delivered message was consumed into history, excluding pending inboxes. */
  async consumed(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.consumed(result.agent, key(requestId))
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    if (master) {
      const events = agent.session.snapshotEvents()
      const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
      this.masterLastEndError = lastTurnEnd?.type === 'turn/end' && lastTurnEnd.data.reason.kind === 'error'
      if (this.masterLastEndError && lastTurnEnd) {
        const endIndex = events.lastIndexOf(lastTurnEnd)
        const startIndex = events.slice(0, endIndex).findLastIndex(event => event.type === 'turn/start')
        const turnEvents = events.slice(Math.max(0, startIndex), endIndex)
        this.masterUncompletedRelay = turnEvents.some(isNonRecoveryRelay)
      } else {
        this.masterUncompletedRelay = false
      }
      if (this.masterLastEndError && agent.status === 'idle') this.scheduleMasterWake(agent)
    }
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined,
        current?.workspaceRole)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current(), master)
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    let turnNumber = 0
    let nudgedThisTurn = false
    const turnTickets = new Set<string>()
    const unansweredTickets = new Set<string>()
    const answeredOnlyTickets = new Set<string>()
    const actionableAfterAnswer = new Set<string>()
    const resolvedTickets = new Set<string>()
    const recordAction = (toolName: string, rawArgs: unknown, output: unknown): void => {
      if (!master) return
      const args = (rawArgs ?? {}) as Record<string, unknown>
      if ((toolName === 'orchestrator_ticket_advance' || toolName === 'orchestrator_ticket_retry') && typeof args.ticket_id === 'string') {
        resolvedTickets.add(args.ticket_id)
      } else if (toolName === 'orchestrator_ticket_manage') {
        const results = (output as { results?: Array<{ ok?: unknown; action?: unknown; ticket_id?: unknown }> } | undefined)?.results ?? []
        for (const entry of results) {
          if (entry?.ok === true && entry.action !== 'request_status' && typeof entry.ticket_id === 'string') resolvedTickets.add(entry.ticket_id)
        }
      } else if (toolName === 'orchestrator_reply') {
        const purpose = args.purpose
        const targets = typeof args.ticket_id === 'string'
          ? [args.ticket_id]
          : typeof args.trigger_id === 'string'
            ? (host.store.triggers?.disposition(args.trigger_id)?.fanout ?? []).filter(tid => turnTickets.has(tid))
            : []
        const effective = targets.length ? targets : [...turnTickets]
        if (purpose === 'result' || purpose === 'attention') {
          for (const tid of effective) resolvedTickets.add(tid)
        } else if (purpose === 'answer') {
          for (const tid of effective) answeredOnlyTickets.add(tid)
        }
      } else if (toolName === 'orchestrator_route' && Array.isArray(args.decisions)) {
        const results = (output as { results?: Array<{ decision?: unknown }> } | undefined)?.results ?? []
        for (let i = 0; i < args.decisions.length; i++) {
          const item = args.decisions[i] as { kind?: unknown; ticket_id?: unknown } | undefined
          if (item?.kind === 'stop' && typeof item.ticket_id === 'string' && results[i]?.decision === 'stop') resolvedTickets.add(item.ticket_id)
        }
      }
    }
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, async (args, signal) => {
      const output = await tool.execute(args, signal)
      recordAction(tool.name, args, output)
      return output
    })
    if (master) {
      const parent = scopeParentOf(agent)
      const allow = ['skill', 'bash', 'pwsh', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
        .filter(name => agent.ctx.tools.get(name, parent))
      binding.disposers.push(
        agent.ctx.tools.restrict({ allow }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))),
        // Force-inject the supervisor checklist whenever a worker report or attention arrives on the main Session.
        agent.ctx.on('agent/pre-step', async ({ messages, turn, signal }, next): Promise<PreStepDecision> => {
          const decision = await next()
          if (decision.kind === 'reject') return decision
          if (turn !== turnNumber) {
            turnNumber = turn
            nudgedThisTurn = false
            turnTickets.clear()
            unansweredTickets.clear()
            answeredOnlyTickets.clear()
            actionableAfterAnswer.clear()
            resolvedTickets.clear()
          }
          const reports = supervisorReports(messages)
          for (const tid of reports.ticketIds) turnTickets.add(tid)
          for (const tid of reports.unansweredTicketIds) unansweredTickets.add(tid)
          for (const tid of reports.actionableAfterAnswer) actionableAfterAnswer.add(tid)
          if (!reports.inject) return decision
          if (decision.messages.some(message => message.source.kind === 'skill-invocation' && message.source.name === supervisorSkill.name)) {
            return decision
          }
          signal.throwIfAborted()
          let loaded: { name: string; provider: string; content: string; resourceBase?: { kind: 'directory'; path: string } } = {
            name: supervisorSkill.name, provider: 'runtime', content: supervisorSkill.content,
            resourceBase: { kind: 'directory', path: dirname(supervisorSkill.path) },
          }
          try {
            const workingDirectory = agent.ctx.get('workingDirectory') as { ensure?: (agent: Agent, signal: AbortSignal) => Promise<string> } | undefined
            const skills = agent.ctx.get('skills') as { get?: (name: string, lookup: unknown) => Promise<typeof loaded | undefined> } | undefined
            if (typeof skills?.get === 'function') {
              const cwd = typeof workingDirectory?.ensure === 'function' ? await workingDirectory.ensure(agent, signal) : agent.session.header.cwd
              const found = await skills.get(supervisorSkill.name, { cwd, signal, scope: agent })
              if (found) loaded = found
            }
          } catch { /* Fall back to the packaged supervisor skill if optional services are absent. */ }
          const injected = createUserMessage({
            content: [{ type: 'text', text: renderSkillContent(loaded) }],
            source: { kind: 'skill-invocation', name: supervisorSkill.name, form: 'instructions' },
          })
          return { ...decision, messages: [...decision.messages, injected] }
        }),
        // If the orchestrator tries to end a turn after receiving an advanceable worker report without advancing or escalating, steer once.
        agent.ctx.on('agent/turn-stopping', () => {
          if (nudgedThisTurn || !turnTickets.size) return
          const pending = [...turnTickets].filter(id => {
            if (resolvedTickets.has(id)) return false
            const current = host.store.tickets.get(id)
            if (!current || !canAdvanceTicket(current) || host.advanceLockBlocked?.(current)) return false
            const report = latestReport(current)
            const state = report?.state
            if (state === 'ready' && report?.completion === 'implementation') return true
            // A report explicitly answering a question or a fresh lock release can still carry a next step.
            // Do not re-nudge a previously relayed failure just for answering it.
            if (answeredOnlyTickets.has(id) && !actionableAfterAnswer.has(id)) return false
            return state === 'waiting' || state === 'blocked' || state === 'failed' || ticketStage(current).stage === 'idle'
          })
          if (!pending.length) {
            const unansweredPending = [...unansweredTickets].filter(id => {
              if (resolvedTickets.has(id) || answeredOnlyTickets.has(id)) return false
              const current = host.store.tickets.get(id)
              if (!current || !liveTicket(current)) return false
              if (!waitsForPerson(current) && !current.delivery && !blockedForEnvironment(current) && !advanceBlockedCode(current)) return false
              return current.inputs.some(input => input.kind === 'trigger' && input.human && !input.context
                && input.triggerId !== current.origin.triggerId
                && !current.answered?.includes(input.triggerId) && !current.answers?.includes(input.triggerId))
            })
            if (!unansweredPending.length) return
            nudgedThisTurn = true
            agent.steer(createUserMessage({
              content: [{ type: 'text', text: JSON.stringify({
                kind: 'supervisor_nudge',
                ticket_ids: unansweredPending,
                action: 'Failed/blocked worker report(s) in this turn carry unanswered human follow-up(s) (unanswered_triggers). Reply concisely to each trigger_id via orchestrator_reply purpose=answer so the requester receives the current failure/blocker status.',
              }) }],
              source: { kind: 'dsh-superagent', form: 'relay' },
            }))
            return
          }
          nudgedThisTurn = true
          agent.steer(createUserMessage({
            content: [{ type: 'text', text: JSON.stringify({
              kind: 'supervisor_nudge',
              ticket_ids: pending,
              action: 'Advanceable worker report(s) received in this turn were left unacted (including completion=implementation after only answering a status probe). Apply dsh-superagent-supervisor: call orchestrator_ticket_advance when a concrete next step exists, or escalate/report stalled if blocked with no progress.',
            }) }],
            source: { kind: 'dsh-superagent', form: 'relay' },
          }))
        }),
      )
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const allow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion, master = false): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    if (master) {
      disposers.push(scope.skills.register({ name: supervisorSkill.name, description: supervisorSkill.description, content: supervisorSkill.content,
        source: 'runtime', resourceBase: { kind: 'directory' as const, path: dirname(supervisorSkill.path) } }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version, agent.id === this.host.masterId)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { this.clearMasterWake(); for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
