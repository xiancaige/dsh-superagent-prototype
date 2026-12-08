/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, ticketAcceptanceProfile, type EngineForPeople, type Ticket } from '../core/index.ts'
import { DELIVERY_LEVELS } from '../core/delivery.ts'
import { ReviewConfigurationRequest, ReviewDecisionRequest } from '../core/review.ts'
import { DesignConfigurationRequest, DesignApprovalRequest } from '../core/design.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { writeSecret } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health, SourceContext } from '../sources/host.ts'
import { LOCAL, LocalConflict, LocalId, localMessages, receiveLocal } from '../sources/local.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import type { EnvironmentExclusivityView } from './environment-exclusive.ts'
import type { LockMonitorReport } from './lock-monitor.ts'
import type { ForceUnlockResponse, SourceLockStatus } from './source-lock.ts'
import { retryFinalize, type FinalizeRetryHost } from './finalize-retry.ts'

export interface HttpHost extends FinalizeRetryHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount' | 'workspaceBusy' | 'confirmReclamation'>
  readonly health: Record<string, Health>
  /** The workspace this plugin mounted; a saved panel choice applies only after it restarts. */
  readonly mounted: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  context(kind: { kind: string; health: readonly string[] }): SourceContext
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  resolveTicketAnalysisSource(input: { ticketId: string; sessionId: string }): import('./ticket-analysis.ts').TicketAnalysisSource | undefined
  extractTicketExperience(ticketId: string, requestId: string): Promise<import('./ticket-analysis.ts').TicketAnalysisResult>
  /** Phase 2 C: the shared TP environment's holder, heartbeat and latest release, as a person sees it. */
  environment(): EnvironmentExclusivityView
  /** Live lock-holding ticket liveness evaluation for tp-environment.lock and tp-source-operation.lock. */
  lockMonitor?(): Promise<LockMonitorReport>
  /** Shared source checkout lock status (`tp-source-operation.lock`). */
  sourceLock?(): SourceLockStatus
  /** Force-unlock the shared source checkout lock and optionally retry tickets blocked by it. */
  unlockSourceLock?(input: { force?: boolean; retryBlocked?: boolean }): ForceUnlockResponse
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof LocalConflict) return [409, { error: error.message }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.mounted), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
/** Panel fields that are written through their own endpoint and never belong in the saved settings. */
const SECRET_FIELDS = ['secret'] as const

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.mounted.promptMaxChars.get() + 4096)
  return {
    'POST local/messages': async ({ body }) => {
      if (!runtime.sources.instance(LOCAL)?.enabled) throw new RouteError(404, 'Local source is not enabled')
      return receiveLocal(runtime.context({ kind: LOCAL, health: [] }), await body())
    },
    'GET local/messages': ({ query }) => {
      if (!runtime.sources.instance(LOCAL)?.enabled) throw new RouteError(404, 'Local source is not enabled')
      const thread = LocalId.parse(query.thread)
      return { thread, messages: localMessages(runtime.context({ kind: LOCAL, health: [] }), thread) }
    },
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem, runtime.sourceLock?.()),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.mounted.stateDir, runtime.mounted),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'GET tickets/:id/experience': ({ params }) => {
      const id = ticket(params.id)
      return { authorized: !!runtime.resolveTicketAnalysisSource({ ticketId: id, sessionId: `worker-${id}` }) }
    },
    'POST tickets/:id/experience': async ({ params, body }) => {
      const input = z.object({ requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), confirmLlm: z.literal(true) }).strict().parse(await body())
      return runtime.extractTicketExperience(ticket(params.id), input.requestId)
    },
    // Management-only transcription; no worker signing tool is registered.
    'GET tickets/:id/review': ({ params }) => ({ review: store.tickets.get(ticket(params.id))!.review ?? null }),
    'PUT tickets/:id/review': async ({ params, body }) => {
      const input = ReviewConfigurationRequest.parse(await body())
      return { review: runtime.engine.configureReview(ticket(params.id), input).review! }
    },
    'POST tickets/:id/review': async ({ params, body }) => {
      const input = ReviewDecisionRequest.parse(await body())
      return { review: runtime.engine.recordReview(ticket(params.id), input).review! }
    },
    'GET tickets/:id/design': ({ params }) => ({ designApproval: store.tickets.get(ticket(params.id))!.designApproval ?? null }),
    'PUT tickets/:id/design': async ({ params, body }) => {
      const input = DesignConfigurationRequest.parse(await body())
      return { designApproval: runtime.engine.configureDesign(ticket(params.id), input).designApproval! }
    },
    'POST tickets/:id/design': async ({ params, body }) => {
      const input = DesignApprovalRequest.parse(await body())
      return { designApproval: runtime.engine.approveDesign(ticket(params.id), input).designApproval! }
    },
    'GET tickets/:id/validation': ({ params }) => {
      const found = store.tickets.get(ticket(params.id))!
      return { validation: found.validation ?? null, acceptance: ticketAcceptanceProfile(found) }
    },
    'PUT tickets/:id/validation': async ({ params, body }) => {
      const input = z.object({ enabled: z.literal(true), contract: z.object({
        adapter: z.literal('cqtest-report'), executable: z.string().min(1), workspace: z.string().min(1),
        requiredTestIds: z.array(z.string().min(1)).min(1), timeoutMs: z.number().int().positive().max(600_000).optional(),
      }).strict().optional() }).strict().parse(await body())
      const updated = runtime.engine.configureValidation(ticket(params.id), input.contract)
      return { validation: updated.validation! }
    },
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/finalize/retry': async ({ params, body }) => {
      let raw: unknown
      try { raw = await body() } catch (error) {
        if ((error instanceof RouteError && error.message === 'The request body is not JSON') || error instanceof TypeError) raw = undefined
        else throw error
      }
      const input = raw === undefined ? {} : z.object({ discardUncommitted: z.boolean().optional() }).strict().parse(raw)
      return input.discardUncommitted ? retryFinalize(runtime, params.id, { discardUncommitted: true }) : retryFinalize(runtime, params.id)
    },
    'POST tickets/:id/finalize/confirm': async ({ params, body }) => {
      const input = z.object({ endedAt: z.string().min(1), discardUncommitted: z.boolean().optional() }).strict().parse(await body())
      return input.discardUncommitted
        ? runtime.executor.confirmReclamation(params.id, input.endedAt, { discardUncommitted: true })
        : runtime.executor.confirmReclamation(params.id, input.endedAt)
    },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'GET tickets/:id/delivery': ({ params }) => runtime.engine.deliveryState(ticket(params.id)),
    'PUT tickets/:id/delivery': async ({ params, body }) => {
      const input = z.object({ level: z.enum(DELIVERY_LEVELS), granted: z.boolean() }).strict().parse(await body())
      return runtime.engine.configureDelivery(ticket(params.id), input.level, input.granted, 'management-panel')
    },
    'POST tickets/:id/delivery': async ({ params, body }) => {
      const input = z.object({ level: z.enum(DELIVERY_LEVELS), assignmentId: z.string().min(1), requestId: z.string().min(1).max(200) }).strict().parse(await body())
      return runtime.engine.deliverTicket(ticket(params.id), input.assignmentId, input.level, input.requestId)
    },
    'GET environment': () => runtime.environment(),
    'GET lock-monitor': () => runtime.lockMonitor ? runtime.lockMonitor() : {
      checkedAt: new Date().toISOString(), status: 'unlocked', locked: false, locks: [], issues: [],
    },
    'GET source-lock': () => runtime.sourceLock ? runtime.sourceLock() : { available: false, locked: false },
    'POST source-lock/unlock': async ({ body }) => {
      if (!runtime.unlockSourceLock) throw new RouteError(404, 'Source lock management is unavailable')
      const raw = await body()
      const input = z.object({ force: z.boolean().optional(), retryBlocked: z.boolean().optional() }).strict().parse(raw ?? {})
      const result = runtime.unlockSourceLock(input)
      runtime.requestPass()
      return result
    },
    'POST tickets/:id/environment/handover': async ({ params, body }) => {
      const id = ticket(params.id)
      // A person's handover is explicit; without a body the tab keeps the ticket running for rework.
      const raw = await body()
      const request = z.object({ stop: z.boolean().optional() }).strict().parse(raw ?? {})
      const result = await runtime.engine.handOverEnvironment(id)
      if (result.handedOver && request.stop) runtime.engine.stopTicket(id, 'the person handed the environment over')
      return result
    },
    'POST tickets/:id/environment/acquire': ({ params }) => runtime.engine.acquireEnvironment(ticket(params.id)),
    'POST tickets/:id/environment/release': ({ params }) => runtime.engine.releaseEndedEnvironment(ticket(params.id)),
    'POST tickets/:id/delivery/reconcile': async ({ params, body }) => {
      const input = z.discriminatedUnion('result', [
        z.object({ operationKey: z.string().min(1), result: z.literal('delivered'), receipt: z.string().min(1) }).strict(),
        z.object({ operationKey: z.string().min(1), result: z.literal('discarded'), reason: z.string().min(1) }).strict(),
      ]).parse(await body())
      const outcome = input.result === 'delivered' ? { result: 'delivered' as const, receipt: input.receipt } : { result: 'discarded' as const, reason: input.reason }
      return { state: runtime.engine.reconcileDelivery(ticket(params.id), input.operationKey, outcome, 'management-panel').state }
    },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      // Write-only secret fields (such as the WeCom bot secret) are posted to their own endpoint and never saved into the
      // settings; drop them here so a form carrying one still saves instead of failing with "Unrecognized key".
      const value = request.value as { config?: Record<string, unknown> } | undefined
      if (value && typeof value === 'object' && value.config && typeof value.config === 'object') {
        const config = { ...value.config }
        for (const field of SECRET_FIELDS) delete config[field]
        return runtime.settings.save(block, { ...value, config }, request.revision, 'panel')
      }
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'PUT source:wecom/secret': async ({ body }) => {
      const input = z.object({
        variable: z.string().trim().regex(/^[A-Z][A-Z0-9_]*$/, 'Environment variable name'),
        secret: z.string().trim().min(1).max(4096),
      }).strict().parse(await body())
      const file = writeSecret(input.variable, input.secret)
      // The running deployment reads the variable on its next setup check, so publish it without a restart.
      process.env[input.variable] = input.secret
      return { saved: true, variable: input.variable, file }
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
