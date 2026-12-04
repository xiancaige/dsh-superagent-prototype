/** Deterministic operator commands run before intake, even when no model has quota.
 * Normal requests still use Passes.receive; this is not a second chat/session bridge.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { readFile, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { resolve, relative, isAbsolute } from 'node:path'
import { key, latestReport, liveTicket, runningAssignment, threadKey, ticketStage, type Ticket,
  type TicketOutcome, type Trigger } from '../core/index.ts'
import { allowedSender, type RoleModel } from '../policy.ts'
import { family } from '../kv.ts'
import { resolveRoleModel } from './role-models.ts'
import { imSummary } from '../infra/text.ts'
import { pullOf } from '../sources/github-pull.ts'
import type { ForceUnlockResponse, SourceLockStatus } from './source-lock.ts'
import type { Store } from './store.ts'
import type { Settings } from './settings.ts'
import type { Sessions } from './sessions.ts'
import type { Outbox } from './outbox.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { ModelCardTarget } from '../sources/feishu-model-card.ts'
import type { EvolvePromotionCandidate, EvolvePromotionCardSendResult, EvolvePromotionDecisionInput, EvolvePromotionDecisionResult } from './ticket-analysis.ts'
import { workerSessionId } from '../executor/dsh.ts'

const MODEL_CARD_MAX = 20
const EVOLVE_PROMOTION_CARD_MAX = 10
const EVOLVE_PROMOTION_CARD_TTL_MS = 7 * 24 * 60 * 60 * 1000
const TICKET_PAGE_SIZE = 5
const TICKET_CARD_PAGE_SIZE = 6
const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended', 'all'] as const
type TicketCommandFilter = typeof TICKET_FILTERS[number]
const FILTER_LABELS: Record<TicketCommandFilter, string> = {
  open: '进行中', person: '待人工', working: '执行中', idle: '空闲', ended: '已结束', all: '全部',
}
const OUTCOME_LABELS: Record<TicketOutcome, string> = {
  completed: '已完成', merged: '已合并', closed: '已关闭', dropped: '已放弃', stopped: '已停止',
}
const STAGE_LABELS: Record<string, string> = {
  'person/answer': '待回答', 'person/review': '待审阅', 'person/blocked': '已阻塞',
  'person/failed': '已失败', 'person/delivery': '投递失败',
  'working/queued': '排队中', working: '执行中', idle: '空闲',
}
const ticketStateText = (ticket: Ticket): string => {
  if (ticket.ended) return OUTCOME_LABELS[ticket.ended.outcome]
  const stage = ticketStage(ticket)
  const keyName = stage.stage === 'person' ? `person/${stage.action}` : stage.stage === 'working' && stage.action ? 'working/queued' : stage.stage
  return STAGE_LABELS[keyName] ?? keyName
}
const singleLine = (text: string, max = 60): string => {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}
const isTicketFilter = (value: string): value is TicketCommandFilter => (TICKET_FILTERS as readonly string[]).includes(value)
const newestTickets = (tickets: readonly Ticket[]): Ticket[] => tickets.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

export type ModelSwitchTarget = 'all' | 'main' | 'worker'
export interface BuildModelCardOptions {
  worker?: RoleModel | null
  target?: ModelSwitchTarget
}
const MODEL_TARGET_LABELS: Record<ModelSwitchTarget, string> = {
  all: '主会话 + Worker',
  main: '仅主会话',
  worker: '仅 Worker',
}
const MODEL_CARD_TITLES: Record<ModelSwitchTarget, string> = {
  all: '一键切换模型（主会话 + Worker）',
  main: '切换主会话模型',
  worker: '切换 Worker 模型',
}
const formatRoleModel = (model?: RoleModel | null): string => model ? `${model.provider}/${model.model}` : '默认'

/** Who a model or management card was sent to: only that person's click counts. A menu click names no chat, so `chatId` may be learned from the click. */
interface CardOwner { actor: string; chatId?: string; direct: boolean; at: number; ttlMs?: number }
const cards = family<CardOwner>('feishu-model-card:')
const callbackSchema = z.object({ token: z.string().min(1), operator: z.object({ open_id: z.string().min(1) }),
  context: z.object({ open_chat_id: z.string(), open_message_id: z.string().optional() }),
  action: z.object({ value: z.discriminatedUnion('cmd', [
    z.object({ cmd: z.literal('model'), request: z.string(), provider: z.string().min(1), model: z.string().min(1),
      target: z.enum(['all', 'main', 'worker']).optional() }).strict(),
    z.object({ cmd: z.literal('model-scope'), request: z.string(), target: z.enum(['all', 'main', 'worker']) }).strict(),
    z.object({ cmd: z.literal('ticket'), request: z.string(),
      action: z.enum(['list', 'detail', 'pause', 'resume']),
      ticketId: z.string().min(1).optional(),
      filter: z.enum(TICKET_FILTERS).optional(),
      page: z.number().int().min(1).optional() }).strict(),
    z.object({ cmd: z.literal('evolve-promote'), request: z.string(),
      action: z.enum(['promote', 'defer', 'delete']),
      experienceId: z.string().min(1),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  ]) }) })
export function buildModelCard(
  catalog: Awaited<ReturnType<FeishuCommandsHost['context']['sessionController']['modelCatalog']>>,
  current?: RoleModel | null,
  request?: string,
  options?: BuildModelCardOptions,
): object {
  const rows = catalog.groups.flatMap(group => group.models.map(model => ({ provider: group.id, model: model.id })))
  const target: ModelSwitchTarget = options?.target ?? 'all'
  const hasWorker = options !== undefined && 'worker' in options
  const mainKey = current ? `${current.provider}/${current.model}` : ''
  const workerKey = hasWorker ? (options.worker ? `${options.worker.provider}/${options.worker.model}` : '') : mainKey
  const headerLines = hasWorker
    ? `主会话：${formatRoleModel(current)} | Worker：${formatRoleModel(options.worker)}\n范围：${MODEL_TARGET_LABELS[target]}，${rows.length} 个模型，点击按钮一键切换`
    : `当前模型：${mainKey || '默认'}\n范围：${MODEL_TARGET_LABELS[target]}，${rows.length} 个模型，点击按钮切换`
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: headerLines }]
  for (const row of rows.slice(0, MODEL_CARD_MAX)) {
    const rowKey = `${row.provider}/${row.model}`
    const selected = target === 'main' ? mainKey === rowKey
      : target === 'worker' ? workerKey === rowKey
      : mainKey === rowKey && (!hasWorker || workerKey === rowKey)
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: `${selected ? '✓ ' : ''}${row.provider} / ${row.model}`.slice(0, 40) },
      type: selected ? 'primary' : 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'model', ...row, ...target !== 'all' ? { target } : {}, ...request ? { request } : {} } }] })
  }
  if (rows.length > MODEL_CARD_MAX) elements.push({ tag: 'markdown', content: `其余 ${rows.length - MODEL_CARD_MAX} 个模型未显示；使用 /model <provider>/<model> 切换` })
  if (request) {
    const scopeButtons: { target: ModelSwitchTarget; label: string }[] = [
      { target: 'all', label: '范围：一键切主会话 + Worker' },
      { target: 'main', label: '范围：仅切主会话' },
      { target: 'worker', label: '范围：仅切 Worker' },
    ]
    for (const item of scopeButtons) {
      if (item.target === target) continue
      elements.push({ tag: 'button', text: { tag: 'plain_text', content: item.label }, type: 'default', width: 'fill',
        behaviors: [{ type: 'callback', value: { cmd: 'model-scope', target: item.target, request } }] })
    }
  }
  return { schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: MODEL_CARD_TITLES[target] } }, body: { elements } }
}
export function buildTicketsCard(all: readonly Ticket[], options: { filter?: TicketCommandFilter; page?: number; paused?: boolean;
  maxWorkers?: number; request?: string } = {}): object {
  const filter = options.filter ?? 'open'
  const sorted = newestTickets(all)
  const filtered = sorted.filter(t => filter === 'all' ? true : filter === 'open' ? liveTicket(t) : ticketStage(t).stage === filter)
  const pages = Math.max(1, Math.ceil(filtered.length / TICKET_CARD_PAGE_SIZE))
  const page = Math.min(Math.max(1, options.page ?? 1), pages)
  const slice = filtered.slice((page - 1) * TICKET_CARD_PAGE_SIZE, page * TICKET_CARD_PAGE_SIZE)
  const openCount = sorted.filter(liveTicket).length
  const req = options.request ? { request: options.request } : {}
  const elements: Record<string, unknown>[] = [{
    tag: 'markdown',
    content: `状态：${options.paused ? '已暂停' : '运行中'} | 进行中 ${openCount} / 全部 ${sorted.length}${options.maxWorkers ? ` | 槽位上限 ${options.maxWorkers}` : ''}\n筛选：${FILTER_LABELS[filter]}（第 ${page}/${pages} 页，共 ${filtered.length} 个）`,
  }]
  if (!slice.length) {
    elements.push({ tag: 'markdown', content: filter === 'open' ? '当前无进行中工单，可点下方查看全部工单。' : '暂无符合条件的工单。' })
  }
  for (const ticket of slice) {
    const report = latestReport(ticket)
    const note = ticket.attention ? `待回答：${singleLine(ticket.attention.question, 40)}`
      : ticket.delivery ? `投递失败：${singleLine(ticket.delivery.error, 40)}`
      : report ? `${report.state}：${singleLine(report.summary, 40)}` : ''
    elements.push({
      tag: 'markdown',
      content: `**${ticket.id.slice(0, 8)}** [${ticketStateText(ticket)}] ${singleLine(ticket.title, 36)}${note ? `\n${note}` : ''}`,
    })
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: `详情 ${ticket.id.slice(0, 8)}`.slice(0, 40) },
      type: 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: 'detail', ticketId: ticket.id, ...req } }],
    })
  }
  if (filter !== 'all') {
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: '查看全部工单' }, type: 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: 'list', filter: 'all', page: 1, ...req } }] })
  } else {
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: '仅看进行中' }, type: 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: 'list', filter: 'open', page: 1, ...req } }] })
  }
  if (page > 1) {
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: '上一页' }, type: 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: 'list', filter, page: page - 1, ...req } }] })
  }
  if (page < pages) {
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: '下一页' }, type: 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: 'list', filter, page: page + 1, ...req } }] })
  }
  elements.push({
    tag: 'button',
    text: { tag: 'plain_text', content: options.paused ? '恢复调度' : '暂停调度' },
    type: options.paused ? 'primary' : 'default', width: 'fill',
    behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: options.paused ? 'resume' : 'pause', ...req } }],
  })
  return { schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: 'Superagent 工单管理' } }, body: { elements } }
}
export function buildTicketDetailCard(ticket: Ticket, request?: string, topicUrl?: string): object {
  const req = request ? { request } : {}
  const report = latestReport(ticket)
  const pr = pullOf(ticket)
  const lines = [
    `**${ticket.id.slice(0, 8)}** [${ticketStateText(ticket)}] ${ticket.title}`,
    `ID：\`${ticket.id}\``,
    ...pr ? [`PR：#${pr}`] : [],
    ...ticket.ended ? [`结束：${OUTCOME_LABELS[ticket.ended.outcome]}（${ticket.ended.by === 'human' ? '人工' : '执行器'}）${ticket.ended.reason && ticket.ended.reason !== ticket.ended.outcome ? `：${ticket.ended.reason}` : ''}`] : [],
    ...ticket.attention ? [`待回答：${singleLine(ticket.attention.question, 100)}`] : [],
    ...ticket.delivery ? [`投递失败：${singleLine(ticket.delivery.error, 100)}`] : [],
    ...report ? [`最新回报（${report.state}）：${singleLine(report.summary, 120)}`] : [],
    `更新：${ticket.updatedAt}`,
  ]
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: lines.join('\n') }]
  if (topicUrl) elements.push({ tag: 'button', text: { tag: 'plain_text', content: '打开话题' }, type: 'default', width: 'fill',
    behaviors: [{ type: 'open_url', default_url: topicUrl }] })
  elements.push({ tag: 'button', text: { tag: 'plain_text', content: '返回工单列表' }, type: 'default', width: 'fill',
    behaviors: [{ type: 'callback', value: { cmd: 'ticket', action: 'list', filter: 'open', page: 1, ...req } }] })
  return { schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: `工单 ${ticket.id.slice(0, 8)}` } }, body: { elements } }
}
export function buildEvolvePromotionCard(candidate: EvolvePromotionCandidate, request: string, day: string): object {
  const lines = [
    `**${candidate.title}**`,
    `ID：\`${candidate.experienceId}\`（版本 \`${candidate.contentHash.slice(0, 8)}\`）${candidate.domain ? ` | 领域：${candidate.domain}` : ''}`,
    `筛选依据：${candidate.reason || `独立读取 ${candidate.distinctReads} 次，观察 ${candidate.observeDays} 天${candidate.verifiedRetests !== undefined ? `，可查证重测通过 ${candidate.verifiedRetests} 次` : ''}无同类错误复发`}`,
    ...candidate.firstStep ? [`建议首步：${singleLine(candidate.firstStep, 180)}`] : [],
    ...candidate.conditions?.length ? [`适用条件：${singleLine(candidate.conditions.join('；'), 180)}`] : [],
    ...candidate.fileRef ? [`知识页：\`${candidate.fileRef}\``] : [],
    `批次日期：${day} · 未选择将于明日回归重发；暂缓 7 天后再提醒`,
  ]
  const button = (label: string, type: 'primary' | 'default' | 'danger', action: 'promote' | 'defer' | 'delete') => ({
    tag: 'column',
    width: 'weighted',
    weight: 1,
    elements: [{
      tag: 'button',
      text: { tag: 'plain_text', content: label },
      type,
      width: 'fill',
      behaviors: [{
        type: 'callback',
        value: {
          cmd: 'evolve-promote',
          request,
          action,
          experienceId: candidate.experienceId,
          contentHash: candidate.contentHash,
        },
      }],
    }],
  })
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: singleLine(`进化晋升候选：${candidate.title}`, 60) },
    },
    body: {
      elements: [
        { tag: 'markdown', content: lines.join('\n') },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          columns: [
            button('晋级', 'primary', 'promote'),
            button('暂缓', 'default', 'defer'),
            button('删除', 'danger', 'delete'),
          ],
        },
      ],
    },
  }
}

const receipts = family<{ text: string }>('feishu-command:')
/** Maximum age for a natural-language status/progress query to hit the fast-path; older backfilled messages must not be re-answered. */
export const FAST_STATUS_MAX_AGE_MS = 5 * 60_000
const STATUS_PROBE_RE = /^(?:(?:看下?|查下?|查一下|查询|看看|当前|现在|目前)?(?:进度|状态|工单进度|工单状态|任务进度|任务状态|进展|情况)(?:如何|怎么样|怎样|咋样|了)?|结束(?:成功)?了吗|完成了吗|搞定了吗|好了吗|跑完了吗|status|progress)$/i
const STATUS_PREFIX_TARGET_RE = /^(?:(?:看下?|查下?|查一下|查询|看看)?(?:进度|状态|工单进度|工单状态|进展|status|progress))\s+([0-9a-f]{6,64})$/i
const STATUS_SUFFIX_TARGET_RE = /^([0-9a-f]{6,64})\s+(?:(?:的)?(?:进度|状态|进展|情况)(?:如何|怎么样|怎样|咋样|了)?|结束(?:成功)?了吗|完成了吗|搞定了吗|好了吗|跑完了吗|status|progress)$/i
/** Recognizes unambiguous short read-only status/progress queries eligible for the deterministic Feishu fast-path. */
export function parseFastStatusQuery(raw: string): { target?: string } | undefined {
  const cleaned = raw.trim().replace(/[？?！!。.,，\s]+$/u, '').trim()
  if (!cleaned || cleaned.length > 80) return undefined
  if (STATUS_PROBE_RE.test(cleaned)) return {}
  const prefix = STATUS_PREFIX_TARGET_RE.exec(cleaned)
  if (prefix) return { target: prefix[1]! }
  const suffix = STATUS_SUFFIX_TARGET_RE.exec(cleaned)
  if (suffix) return { target: suffix[1]! }
  return undefined
}
const QUICK_MODEL_RE = /^(?:一键)?(?:切换模型|切模型|换模型)(?:\s+([\s\S]+))?$/
const QUICK_MODEL_ARGS_RE = /^[\w.:/-]+(?:\s+[\w.:/-]+){0,2}$/
/** Recognizes deterministic Chinese quick model-switch commands without intercepting ordinary natural-language tasks. */
export function parseQuickModelCommand(raw: string): { rawArgs: string } | undefined {
  const cleaned = raw.trim().replace(/[？?！!。.,，\s]+$/u, '').trim()
  const match = QUICK_MODEL_RE.exec(cleaned)
  if (!match) return undefined
  const rawArgs = (match[1] ?? '').trim()
  if (!rawArgs) return { rawArgs: '' }
  return QUICK_MODEL_ARGS_RE.test(rawArgs) ? { rawArgs } : undefined
}
const MODEL_COMMANDS = new Set(['/model', '/mode', '/models', '/switch-model', '/switchmodel'])
const HELP = '工单：/tickets [筛选] [页] 列表；/ticket <ID> 状态。控制：/status 总览；/pause|/resume 暂停恢复；/unlock [force] 解锁源工程；/sync 名单；/todo [编号]；/model [provider/model] 或 切换模型 一键切主/Worker模型。'
export interface FeishuCommandsHost {
  context: Context
  store: Store
  settings: Settings
  sessions: Sessions
  outbox: Outbox
  sources: SourceRegistry
  masterId: string
  /** Explicit project root; never infer a random workspace from the host registry. */
  root?: string
  sendModelCard?(target: ModelCardTarget, card: object): Promise<void>
  handleEvolvePromotionDecision?(input: EvolvePromotionDecisionInput): EvolvePromotionDecisionResult | Promise<EvolvePromotionDecisionResult>
  topicLink?(trigger: Trigger): Promise<string | undefined>
  sourceLock?(): SourceLockStatus
  unlockSourceLock?(input: { force?: boolean; retryBlocked?: boolean }): ForceUnlockResponse
}

/**
 * TP operator commands of the Feishu Source, run before ordinary intake so they work even when no model has quota.
 * Only a listed operator in a listened chat may run one, and a receipt keyed by the callback keeps a replayed event from
 * running it twice. Ordinary requests never reach this class; they keep the usual intake path.
 */
export class FeishuCommands {
  private chain: Promise<unknown> = Promise.resolve()
  constructor(private readonly host: FeishuCommandsHost) {}
  /** Serialize live/history copies so a message executes at most once in this host. */
  receive(trigger: Trigger): Promise<boolean> {
    const run = this.chain.then(() => this.handle(trigger))
    this.chain = run.catch(() => {})
    return run
  }
  /** CLI normalizes the SDK callback; serialize clicks with text commands and reuse their selection path. */
  cardAction(input: unknown): Promise<boolean> {
    const run = this.chain.then(async () => {
      const parsed = callbackSchema.safeParse(input)
      if (!parsed.success) return false
      const event = parsed.data, value = event.action.value, { store, sources } = this.host
      const owner = store.get(cards(value.request))
      const actor = { source: 'feishu', id: event.operator.open_id }
      if (!owner || Date.now() - owner.at > (owner.ttlMs ?? 24 * 60 * 60 * 1000)) return false
      // Only the person the card was sent to may use it, in the chat it was sent to, and only while still allowed and listened to.
      if (event.operator.open_id !== owner.actor || owner.chatId && event.context.open_chat_id !== owner.chatId
        || !allowedSender(store.settings(), actor) || !sources.scope({ source: 'feishu', meta: { chatId: event.context.open_chat_id, direct: owner.direct } }).listened) return false
      if (value.cmd === 'model') {
        const catalog = await this.host.context.sessionController.modelCatalog()
        if (!catalog.groups.some(group => group.id === value.provider && group.models.some(model => model.id === value.model))) return false
      }
      const receipt = receipts(key('card-action', event.token))
      if (store.get(receipt)) return true
      const chatAddress = { chatId: event.context.open_chat_id, delivery: 'chat', ...owner.direct ? { direct: 'true' } : {} }
      const chatChannel = { source: 'feishu', thread: `feishu:${event.context.open_chat_id}`, address: chatAddress }
      if (value.cmd === 'evolve-promote') {
        let text: string
        try {
          const handler = this.host.handleEvolvePromotionDecision
            ?? this.host.context.get('evolveReflect')?.handlePromotionDecision
          if (!handler) {
            text = '进化插件审批服务暂不可用，请稍后重试。'
          } else {
            const result = await handler({
              experienceId: value.experienceId,
              contentHash: value.contentHash,
              action: value.action,
              actorId: event.operator.open_id,
            })
            text = imSummary(result?.message || (result?.ok ? '已处理进化晋升审批。' : `审批未完成：${result?.reasonCode ?? '未知原因'}。`))
          }
        } catch (error) {
          text = imSummary(`进化晋升审批失败：${error instanceof Error ? error.message.slice(0, 120) : '执行失败'}。`)
        }
        store.atomic(() => {
          store.set(receipt, { text })
          this.host.outbox.send({ id: key('feishu-evolve-promote', event.token), kind: 'reply', text, channel: chatChannel })
        })
        return true
      }
      if (value.cmd === 'model-scope' && this.host.sendModelCard) {
        try {
          const request = randomUUID()
          const catalog = await this.host.context.sessionController.modelCatalog()
          const currentSettings = store.settings()
          const card = buildModelCard(catalog, currentSettings.eval.model ?? catalog.default, request, {
            worker: currentSettings.executor.model ?? catalog.default,
            target: value.target,
          })
          store.set(cards(request), { actor: event.operator.open_id, chatId: event.context.open_chat_id, direct: owner.direct, at: Date.now() })
          await this.host.sendModelCard({ id: event.token, chatId: event.context.open_chat_id }, card)
          store.set(receipt, { text: 'card sent' })
        } catch (error) {
          const text = imSummary(`模型卡片发送失败：${error instanceof Error ? error.message.slice(0, 120) : '执行失败'}`)
          store.atomic(() => {
            store.set(receipt, { text })
            this.host.outbox.send({ id: key('feishu-model-choice', event.token), kind: 'reply', text, channel: chatChannel })
          })
        }
        return true
      }
      if (value.cmd === 'ticket' && (value.action === 'list' || value.action === 'detail') && this.host.sendModelCard) {
        try {
          const request = randomUUID()
          let card: object
          if (value.action === 'list') {
            card = this.ticketsCard({ filter: value.filter ?? 'open', page: value.page ?? 1 }, request)
          } else {
            if (!value.ticketId) return false
            card = await this.ticketDetailCard(value.ticketId, request)
          }
          store.set(cards(request), { actor: event.operator.open_id, chatId: event.context.open_chat_id, direct: owner.direct, at: Date.now() })
          await this.host.sendModelCard({ id: event.token, chatId: event.context.open_chat_id }, card)
          store.set(receipt, { text: 'card sent' })
        } catch (error) {
          const text = imSummary(`卡片操作失败：${error instanceof Error ? error.message.slice(0, 120) : '执行失败'}`)
          store.atomic(() => {
            store.set(receipt, { text })
            this.host.outbox.send({ id: key('feishu-ticket-choice', event.token), kind: 'reply', text, channel: chatChannel })
          })
        }
        return true
      }
      let text: string
      try {
        text = imSummary(value.cmd === 'model'
          ? await this.model([value.provider, value.model, value.target ?? 'all'], event.token)
          : value.cmd === 'model-scope'
          ? '当前部署未启用模型卡片。'
          : await this.ticketCardAction(value))
      } catch (error) {
        const hint = value.cmd === 'model' || value.cmd === 'model-scope' ? '可重新点击或发 /model 重试。' : '可发 /tickets 重试。'
        text = imSummary(`命令未完成：${error instanceof Error ? error.message.slice(0, 120) : '执行失败'}。${hint}`)
      }
      store.atomic(() => {
        store.set(receipt, { text })
        this.host.outbox.send({
          id: key(value.cmd === 'model' || value.cmd === 'model-scope' ? 'feishu-model-choice' : 'feishu-ticket-choice', event.token),
          kind: 'reply', text, channel: chatChannel,
        })
      })
      return true
    })
    this.chain = run.catch(() => {})
    return run
  }
  /**
   * A bot-menu click (`event_key` `model`, `tickets`, `status`, or `overview`). It names the person but no chat, so the card
   * goes to their own bot chat. Same allowlist and listening rules as a typed command: a stranger, or direct messages being off, gets nothing.
   */
  menuAction(input: { key: string; operator: string; id: string }): Promise<boolean> {
    const run = this.chain.then(async () => {
      const actionKey = input.key.trim().toLowerCase()
      if (!['model', 'tickets', 'status', 'overview'].includes(actionKey) || !this.host.sendModelCard) return false
      const { store, sources } = this.host
      if (!allowedSender(store.settings(), { source: 'feishu', id: input.operator })
        || !sources.scope({ source: 'feishu', meta: { direct: true } }).listened) return false
      const receipt = receipts(key('menu-action', input.id))
      if (store.get(receipt)) return true
      const request = randomUUID()
      let card: object
      if (actionKey === 'model') {
        const catalog = await this.host.context.sessionController.modelCatalog()
        const currentSettings = store.settings()
        card = buildModelCard(catalog, currentSettings.eval.model ?? catalog.default, request, {
          worker: currentSettings.executor.model ?? catalog.default,
          target: 'all',
        })
      } else {
        card = this.ticketsCard({ filter: 'open', page: 1 }, request)
      }
      store.set(cards(request), { actor: input.operator, direct: true, at: Date.now() })
      try {
        await this.host.sendModelCard({ id: input.id, userId: input.operator }, card)
        store.set(receipt, { text: 'card sent' })
      } catch (error) {
        // No chat id is known, so the failure cannot be shown to the person; keep it out of any topic and log it for the operator.
        throw new Error(`${actionKey} menu card failed: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown'}`)
      }
      return true
    })
    this.chain = run.catch(() => {})
    return run
  }
  /** Proactively sends an interactive model switch card to a Feishu chat (e.g. after consecutive model failures), deduplicated by `requestKey`. */
  sendModelSwitchCard(options: { chatId: string; actorId: string; direct: boolean; requestKey: string }): Promise<boolean> {
    const run = this.chain.then(async () => {
      if (!this.host.sendModelCard) return false
      const { store, sources } = this.host
      if (!allowedSender(store.settings(), { source: 'feishu', id: options.actorId })
        || !sources.scope({ source: 'feishu', meta: { chatId: options.chatId, direct: options.direct } }).listened) return false
      const receipt = receipts(key('auto-model-card', options.requestKey))
      if (store.get(receipt)) return false
      const catalog = await this.host.context.sessionController.modelCatalog()
      const currentSettings = store.settings()
      const request = randomUUID()
      store.set(cards(request), { actor: options.actorId, chatId: options.chatId, direct: options.direct, at: Date.now() })
      await this.host.sendModelCard({ id: options.requestKey, chatId: options.chatId },
        buildModelCard(catalog, currentSettings.eval.model ?? catalog.default, request, {
          worker: currentSettings.executor.model ?? catalog.default,
          target: 'all',
        }))
      store.set(receipt, { text: 'card sent' })
      return true
    })
    this.chain = run.catch(() => {})
    return run
  }
  /** Sends daily evolution promotion approval cards (one card per candidate) to allowlisted Feishu operators, deduplicated per day. */
  sendEvolvePromotionCards(input: { day: string; candidates: readonly EvolvePromotionCandidate[]; recipients?: readonly string[] }): Promise<EvolvePromotionCardSendResult> {
    const run = this.chain.then(async (): Promise<EvolvePromotionCardSendResult> => {
      if (!this.host.sendModelCard) return { ok: false, sent: 0, skipped: 0, failed: 0, errors: [], reason: 'card-sender-unavailable' }
      const { store, sources } = this.host
      if (!sources.scope({ source: 'feishu', meta: { direct: true } }).listened) {
        return { ok: false, sent: 0, skipped: 0, failed: 0, errors: [], reason: 'feishu-direct-not-listened' }
      }
      const settings = store.settings()
      const allowedIds = (settings.policy.sources.feishu?.allowed ?? [])
        .map(entry => entry.id)
        .filter(id => /^ou_[A-Za-z0-9]+$/.test(id))
      const recipients = input.recipients?.length
        ? input.recipients.filter(id => /^ou_[A-Za-z0-9]+$/.test(id) && allowedSender(settings, { source: 'feishu', id }))
        : allowedIds
      const uniqueRecipients = [...new Set(recipients)]
      if (!uniqueRecipients.length) {
        return { ok: false, sent: 0, skipped: 0, failed: 0, errors: [], reason: 'no-feishu-recipients' }
      }
      let sent = 0, skipped = 0, failed = 0
      const errors: string[] = []
      const batch = input.candidates.slice(0, EVOLVE_PROMOTION_CARD_MAX)
      for (const recipient of uniqueRecipients) {
        for (const candidate of batch) {
          const dedupKey = `evolve-promote:${input.day}:${recipient}:${candidate.experienceId}:${candidate.contentHash}`
          const receipt = receipts(key('evolve-promote-card', dedupKey))
          if (store.get(receipt)) { skipped++; continue }
          const request = randomUUID()
          store.set(cards(request), { actor: recipient, direct: true, at: Date.now(), ttlMs: EVOLVE_PROMOTION_CARD_TTL_MS })
          try {
            await this.host.sendModelCard({ id: dedupKey, userId: recipient }, buildEvolvePromotionCard(candidate, request, input.day))
            store.set(receipt, { text: 'card sent' })
            sent++
          } catch (error) {
            failed++
            errors.push(`${candidate.experienceId}: ${error instanceof Error ? error.message.slice(0, 120) : 'send-failed'}`)
          }
        }
      }
      return { ok: failed === 0, sent, skipped, failed, errors }
    })
    this.chain = run.catch(() => {})
    return run
  }
  private async handle(trigger: Trigger): Promise<boolean> {
    if (trigger.source !== 'feishu') return false
    // Feishu puts the bot mention before the command. Do not strip arbitrary quoted text.
    const text = trigger.text.trim().replace(trigger.addressed === 'mention' ? /^@\S+\s+/ : /$^/, '')
    const match = /^(\/?todo|\/models?|\/mode|\/switch-?model|\/tickets?|\/status|\/overview|\/stop|\/end|\/retry|\/ask|\/ping|\/note|\/pause|\/resume|\/env|\/unlock|\/sync|\/h|\/help)(?:\s+([\s\S]*))?$/i.exec(text)
    const quickModel = match ? undefined : parseQuickModelCommand(text)
    if (!match && !quickModel) {
      const fastStatus = parseFastStatusQuery(text)
      if (!fastStatus) return false
      const { store, sources, outbox } = this.host
      if (!trigger.human || !allowedSender(store.settings(), trigger.actor) || !trigger.addressed || !sources.scope(trigger).listened) return false
      if (!trigger.channel) return false
      // Never re-answer historical status queries replayed by backfill/polling after a restart.
      if (store.triggers.get(trigger.id)) return false
      const triggerAtMs = Date.parse(trigger.at)
      if (Number.isFinite(triggerAtMs) && Date.now() - triggerAtMs > FAST_STATUS_MAX_AGE_MS) return false
      const receipt = receipts(trigger.id)
      if (store.get(receipt)?.text === undefined) {
        let response: string
        try {
          response = this.fastStatusReply(trigger, fastStatus.target)
        } catch (error) {
          response = `查询未完成：${error instanceof Error ? error.message.slice(0, 120) : '执行失败'}。`
        }
        response = imSummary(response)
        store.atomic(() => {
          store.set(receipt, { text: response })
          outbox.send({ id: key('feishu-command', trigger.id), channel: trigger.channel!, text: response, kind: 'reply' })
        })
      }
      return true
    }
    const { store, sources, outbox } = this.host
    // Thread subscriptions do NOT grant command privileges. Bots, unlisted people and unaddressed group messages cannot act.
    if (!trigger.human || !allowedSender(store.settings(), trigger.actor) || !trigger.addressed || !sources.scope(trigger).listened) return true
    if (!trigger.channel) return true
    const rawCommand = match ? match[1]!.toLowerCase() : '/model'
    const rawArgs = match ? (match[2] ?? '').trim() : quickModel!.rawArgs
    const args = rawArgs.split(/\s+/).filter(Boolean)
    if (MODEL_COMMANDS.has(rawCommand) && !rawArgs && this.host.sendModelCard) {
      try {
        if (store.get(receipts(trigger.id))) return true
        const catalog = await this.host.context.sessionController.modelCatalog(), request = randomUUID()
        const currentSettings = store.settings()
        const chatId = String(trigger.meta.chatId)
        store.set(cards(request), { actor: trigger.actor.id, chatId, direct: trigger.meta.direct === true, at: Date.now() })
        await this.host.sendModelCard({ id: trigger.id, chatId }, buildModelCard(
          catalog,
          currentSettings.eval.model ?? catalog.default,
          request,
          { worker: currentSettings.executor.model ?? catalog.default, target: 'all' },
        ))
        store.set(receipts(trigger.id), { text: 'card sent' })
      } catch (error) {
        this.host.outbox.send({ id: key('feishu-model-card-error', trigger.id), channel: { ...trigger.channel, address: { ...trigger.channel.address, delivery: 'chat' } },
          text: imSummary(`模型卡片发送失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}`), kind: 'reply' })
      }
      return true
    }
    if ((rawCommand === '/tickets' || rawCommand === '/ticket') && args.at(-1)?.toLowerCase() === 'card' && this.host.sendModelCard) {
      try {
        if (store.get(receipts(trigger.id))) return true
        const cardArgs = args.slice(0, -1)
        const request = randomUUID()
        const card = rawCommand === '/ticket' && cardArgs.length === 1
          ? await this.ticketDetailCard(cardArgs[0]!, request)
          : this.ticketsCard(this.parseTicketsArgs(cardArgs), request)
        const chatId = String(trigger.meta.chatId)
        store.set(cards(request), { actor: trigger.actor.id, chatId, direct: trigger.meta.direct === true, at: Date.now() })
        await this.host.sendModelCard({ id: trigger.id, chatId }, card)
        store.set(receipts(trigger.id), { text: 'card sent' })
      } catch (error) {
        this.host.outbox.send({ id: key('feishu-ticket-card-error', trigger.id), channel: { ...trigger.channel, address: { ...trigger.channel.address, delivery: 'chat' } },
          text: imSummary(`工单卡片发送失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}`), kind: 'reply' })
      }
      return true
    }
    const receipt = receipts(trigger.id)
    let response = store.get(receipt)?.text
    if (response === undefined) {
      try {
        response = await this.dispatch(rawCommand, args, trigger.id)
      } catch (error) {
        // Errors are not silently converted into successful selections. No secrets or CLI diagnostics in IM.
        response = `命令未完成：${error instanceof Error ? error.message.slice(0, 180) : '执行失败'}。可重发命令重试。`
      }
      response = imSummary(response)
      store.atomic(() => {
        store.set(receipt, { text: response! })
        outbox.send({ id: key('feishu-command', trigger.id), channel: trigger.channel!, text: response!, kind: 'reply' })
      })
    }
    return true
  }
  private async dispatch(command: string, args: string[], triggerId: string): Promise<string> {
    if (command.replace(/^\//, '') === 'todo') return this.todo(args)
    if (command === '/h' || command === '/help') return HELP
    if (MODEL_COMMANDS.has(command)) return this.model(args, triggerId)
    if (command === '/tickets') return this.tickets(args)
    if (command === '/ticket') return args.length ? this.ticketDetail(args) : this.tickets([])
    if (command === '/status') return args.length ? this.ticketDetail(args) : this.overview()
    if (command === '/overview') return this.overview()
    if (command === '/pause') return this.pause(true)
    if (command === '/resume') return this.pause(false)
    if (command === '/unlock') return this.unlock(args)
    if (command === '/sync') return this.sync(args)
    // Consume retired operator commands rather than sending them to ordinary LLM intake.
    return '该飞书命令已下线。发 /help 查看可用命令。'
  }
  private fastStatusReply(trigger: Trigger, explicitTarget?: string): string {
    const ticket = explicitTarget
      ? this.resolveTicket(explicitTarget)
      : this.contextTicketForStatus(trigger)
    if (ticket) return this.fastTicketStatus(ticket)
    const all = this.allTickets()
    const open = all.filter(liveTicket)
    if (!open.length) {
      const latest = all[0]
      if (!latest) return '当前无进行中工单。'
      const report = latestReport(latest)
      const tail = report ? `（${singleLine(report.summary, 36)}）` : ''
      return `当前无进行中工单。最近工单：${latest.id.slice(0, 8)} [${ticketStateText(latest)}] ${singleLine(latest.title, 22)}${tail}`
    }
    const rows = open.slice(0, 4).map(item =>
      `${item.id.slice(0, 8)} [${ticketStateText(item)}] ${singleLine(item.title, 20)}`)
    const more = open.length > 4 ? ` 等共 ${open.length} 个` : ''
    return `进行中工单（${open.length} 个${more}）：\n${rows.join('\n')}\n发 /ticket <ID> 看详情。`
  }
  private contextTicketForStatus(trigger: Trigger): Ticket | undefined {
    const { store } = this.host
    const quoted = typeof trigger.meta.quotedTicket === 'string' && trigger.meta.quotedTicket ? trigger.meta.quotedTicket : undefined
    if (quoted) {
      const exact = store.tickets.get(quoted)
      if (exact) return exact
    }
    const primary = trigger.threads[0] ? store.threads.get(threadKey(trigger.threads[0])) : undefined
    if (!primary?.subscriptions.length) return undefined
    const subs = primary.subscriptions.flatMap(id => {
      const item = store.tickets.get(id)
      return item ? [item] : []
    })
    const liveSubs = subs.filter(liveTicket)
    if (liveSubs.length === 1) return liveSubs[0]
    if (!liveSubs.length && subs.length === 1) return subs[0]
    return undefined
  }
  private fastTicketStatus(ticket: Ticket): string {
    const report = latestReport(ticket)
    const running = runningAssignment(ticket)
    const elapsedMin = running?.startedAt ? Math.max(1, Math.round((Date.now() - Date.parse(running.startedAt)) / 60_000)) : undefined
    const timing = liveTicket(ticket) && elapsedMin && Number.isFinite(elapsedMin) ? `，已运行 ${elapsedMin} 分钟` : ''
    const detail = ticket.attention ? `待回答：${singleLine(ticket.attention.question, 42)}`
      : ticket.delivery ? `投递失败：${singleLine(ticket.delivery.error, 42)}`
      : report ? `${report.state}：${singleLine(report.summary, 48)}`
      : ticket.ended ? `结果：${OUTCOME_LABELS[ticket.ended.outcome]}` : '暂无阶段汇报'
    return `工单 ${ticket.id.slice(0, 8)} [${ticketStateText(ticket)}${timing}] ${singleLine(ticket.title, 28)}\n${detail}`
  }
  private allTickets(): Ticket[] {
    const { tickets } = this.host.store
    const list = typeof tickets.list === 'function' ? tickets.list() : tickets.open()
    return newestTickets(list)
  }
  private resolveTicket(target: string): Ticket {
    const list = this.allTickets()
    const exact = list.find(ticket => ticket.id === target)
    if (exact) return exact
    const needle = target.toLowerCase()
    if (needle.length < 4) throw new Error(`工单前缀 ${target} 过短，至少提供 4 位`)
    const matches = list.filter(ticket => ticket.id.toLowerCase().startsWith(needle))
    if (!matches.length) throw new Error(`未找到工单 ${target}`)
    if (matches.length > 1) {
      const candidates = matches.slice(0, 4).map(ticket => ticket.id.slice(0, 8)).join('、')
      throw new Error(`前缀 ${target} 匹配到 ${matches.length} 个工单（${candidates}），请提供更长前缀`)
    }
    return matches[0]!
  }
  private async ticketDetailCard(target: string, request: string): Promise<object> {
    const { store, sources, topicLink } = this.host
    const ticket = this.resolveTicket(target)
    const origin = topicLink && store.triggers.get(ticket.origin.triggerId)
    const topicUrl = origin && origin.source === 'feishu' && sources.scope(origin).listened
      ? await topicLink?.(origin) : undefined
    return buildTicketDetailCard(ticket, request, topicUrl)
  }
  private parseTicketsArgs(args: string[]): { filter: TicketCommandFilter; page: number } {
    let filter: TicketCommandFilter = 'open', page = 1
    for (const arg of args) {
      const lower = arg.toLowerCase()
      if (isTicketFilter(lower)) filter = lower
      else if (/^\d+$/.test(arg)) page = Math.max(1, Number(arg))
      else throw new Error('用法：/tickets [open|person|working|idle|ended|all] [页码]')
    }
    return { filter, page }
  }
  private ticketsCard(options: { filter: TicketCommandFilter; page: number }, request: string): object {
    const settings = this.host.store.settings()
    return buildTicketsCard(this.allTickets(), {
      ...options, paused: settings.paused, maxWorkers: settings.executor.maxWorkers,
      request,
    })
  }
  private async ticketCardAction(value: Extract<z.infer<typeof callbackSchema>['action']['value'], { cmd: 'ticket' }>): Promise<string> {
    if (value.action === 'pause') return this.pause(true)
    if (value.action === 'resume') return this.pause(false)
    if (value.action === 'list') return this.tickets([value.filter ?? 'open', String(value.page ?? 1)])
    if (!value.ticketId) throw new Error('缺少工单ID')
    if (value.action === 'detail') return this.ticketDetail([value.ticketId])
    return HELP
  }
  private tickets(args: string[]): string {
    const { filter, page } = this.parseTicketsArgs(args)
    const all = this.allTickets()
    const filtered = all.filter(ticket => filter === 'all' ? true : filter === 'open' ? liveTicket(ticket) : ticketStage(ticket).stage === filter)
    if (!filtered.length) {
      if (filter === 'open' && all.length) return `当前无进行中工单（已结束 ${all.length} 个），发 /tickets all 查看全部。`
      return `暂无${FILTER_LABELS[filter]}工单。`
    }
    const pages = Math.max(1, Math.ceil(filtered.length / TICKET_PAGE_SIZE))
    const current = Math.min(page, pages)
    const items = filtered.slice((current - 1) * TICKET_PAGE_SIZE, current * TICKET_PAGE_SIZE)
    const rows = items.map((ticket, index) =>
      `${(current - 1) * TICKET_PAGE_SIZE + index + 1}. ${ticket.id.slice(0, 8)} [${ticketStateText(ticket)}] ${singleLine(ticket.title, 20)}`)
    return `工单列表(${FILTER_LABELS[filter]}) ${current}/${pages} 共${filtered.length}个\n${rows.join('\n')}\n详情：/ticket <ID>`
  }
  private ticketDetail(args: string[]): string {
    if (args.length !== 1) return '用法：/ticket <工单ID或前缀>'
    const ticket = this.resolveTicket(args[0]!)
    const pr = pullOf(ticket), report = latestReport(ticket)
    const lines = [
      `工单 ${ticket.id.slice(0, 8)} [${ticketStateText(ticket)}] ${singleLine(ticket.title, 40)}`,
      `ID：${ticket.id}`,
      ...pr ? [`PR：#${pr}`] : [],
      ...ticket.ended ? [`结束：${OUTCOME_LABELS[ticket.ended.outcome]}（${ticket.ended.by === 'human' ? '人工' : '执行器'}）${ticket.ended.reason && ticket.ended.reason !== ticket.ended.outcome ? ` ${singleLine(ticket.ended.reason, 40)}` : ''}`] : [],
      ...ticket.attention ? [`待回答：${singleLine(ticket.attention.question, 50)}`] : [],
      ...ticket.delivery ? [`投递失败：${singleLine(ticket.delivery.error, 50)}`] : [],
      ...report ? [`回报(${report.state})：${singleLine(report.summary, 50)}`] : [],
    ]
    return lines.join('\n')
  }
  private overview(): string {
    const settings = this.host.store.settings()
    const all = this.allTickets(), open = all.filter(liveTicket)
    let working = 0, queued = 0, person = 0, idle = 0
    for (const ticket of open) {
      const stage = ticketStage(ticket)
      if (stage.stage === 'person') person++
      else if (stage.stage === 'idle') idle++
      else if (stage.stage === 'working' && stage.action === 'queued') queued++
      else working++
    }
    const lock = this.host.sourceLock?.()
    const lockLine = lock?.locked
      ? `源工程锁：${lock.holder?.op ?? '未知'} PID ${lock.holder?.pid ?? '?'}${lock.pidAlive === false ? '（进程已结束）' : ''}，可用 /unlock force 解锁`
      : undefined
    return [
      `Superagent：${settings.paused ? '已暂停' : '运行中'} | 槽位上限 ${settings.executor.maxWorkers}`,
      `工单：进行中 ${open.length}（执行 ${working}/排队 ${queued}/待人工 ${person}/空闲 ${idle}），已结束 ${all.length - open.length}`,
      ...lockLine ? [lockLine] : [],
      `列表：/tickets；暂停：${settings.paused ? '/resume' : '/pause'}`,
    ].join('\n')
  }
  private async pause(paused: boolean): Promise<string> {
    await this.host.settings.pause(paused, 'tool')
    return paused ? '已暂停 Superagent 调度（停止新评估、派工与回复发送，仍接收消息）。发 /resume 恢复。'
      : '已恢复 Superagent 调度。'
  }
  private unlock(args: string[]): string {
    if (args.length > 1 || (args[0] && args[0] !== 'force' && args[0] !== '--force' && args[0] !== 'status')) {
      return '用法：/unlock [force|status]'
    }
    if (args[0] === 'status') {
      if (!this.host.sourceLock) return '当前部署未配置源工程锁检查。'
      const status = this.host.sourceLock()
      if (!status.available) return `源工程锁不可用：${status.error ?? '未配置源工程路径'}`
      if (!status.locked) return '源工程锁当前空闲。'
      return `源工程锁占用中：PID ${status.holder?.pid ?? '?'}（${status.pidAlive === false ? '已退出' : status.pidAlive ? '运行中' : '未知状态'}），操作 ${status.holder?.op ?? '未知'}，工单 ${status.holder?.ticket?.slice(0, 8) || '无'}，时间 ${status.holder?.at ?? '未知'}。发 /unlock force 强制解锁。`
    }
    if (!this.host.unlockSourceLock) return '当前部署未配置源工程解锁。'
    const force = args[0] === 'force' || args[0] === '--force'
    const result = this.host.unlockSourceLock({ force, retryBlocked: true })
    if (!result.unlocked) return '源工程当前无锁，无需解锁。'
    const retryNote = result.retriedTickets.length
      ? `；已重试受阻工单 ${result.retriedTickets.map(id => id.slice(0, 8)).join('、')}`
      : ''
    return `已${result.forced ? '强制' : ''}解除源工程锁（原持有 PID ${result.holder?.pid ?? '?'}）${retryNote}。`
  }
  private async sync(args: string[]): Promise<string> {
    if (args.length > 1) return '用法：/sync [来源，默认 feishu]'
    const source = args[0] ?? 'feishu'
    const part = await this.host.settings.sync(source) as { allowed?: unknown[] }
    return `已同步 ${source} 授权名单，当前共 ${part.allowed?.length ?? 0} 人。`
  }
  private async todo(args: string[]): Promise<string> {
    if (args.length > 1 || args[0] && !/^\d+$/.test(args[0])) return '用法：/todo 或 /todo <编号>'
    if (!this.host.root) throw new Error('未配置项目 sourceRoot，无法读取项目 TODO')
    const plans = await realpath(resolve(this.host.root, '.dsh', 'plugins', 'tp-planboard', 'data')) // TODO data is self-contained in the planboard plugin
    const index = await readFile(resolve(plans, 'TODO.md'), 'utf8')
    // The index can have blank gaps; only numbered Markdown rows are entries, not analysis records.
    const rows = [...index.matchAll(/^\|\s*(\d+)\s*\|\s*(.*?)\s*\|[^\n]*?\[[^\]]*\]\(([^)]+)\)/gm)]
    if (!args.length) return `TODO 列表：\n${rows.map(row => `#${row[1]} ${row[2]}`).join('\n')}\n发 /todo <编号> 看详情；完整列表见计划板。`
    const row = rows.find(row => Number(row[1]) === Number(args[0]))
    if (!row) return `未找到 TODO #${args[0]}`
    // realpath also rejects symlink escapes, not just ../ traversal.
    const file = await realpath(resolve(plans, row[3]!)), path = relative(plans, file)
    if (isAbsolute(path) || path === '..' || path.startsWith('../') || path.startsWith('..\\')) throw new Error('TODO 详情路径越界')
    const body = (await readFile(file, 'utf8')).replace(/<!--\s*walk-checkpoint\b[\s\S]*?-->/gi, '')
    return `TODO #${row[1]}\n${body}`
  }
  private async parseModelArgs(args: string[]): Promise<{ provider: string; model: string; target: string }> {
    const first = args[0]!
    const slash = first.indexOf('/')
    if (slash > 0 && slash < first.length - 1) {
      if (args.length > 2) throw new Error('用法：/model <provider>/<model> [all|main|worker|工单ID]')
      return { provider: first.slice(0, slash), model: first.slice(slash + 1), target: args[1] ?? 'all' }
    }
    if (args.length === 1 || (args.length === 2 && ['all', 'main', 'worker'].includes(args[1]!.toLowerCase()))) {
      const catalog = await this.host.context.sessionController.modelCatalog()
      const needle = first.toLowerCase()
      const matches = catalog.groups.flatMap(group =>
        group.models.filter(item => item.id.toLowerCase() === needle).map(item => ({ provider: group.id, model: item.id })),
      )
      if (matches.length === 1) return { ...matches[0]!, target: args[1]?.toLowerCase() ?? 'all' }
      if (matches.length > 1) {
        const candidates = matches.slice(0, 4).map(item => `${item.provider}/${item.model}`).join('、')
        throw new Error(`模型 ${first} 匹配多个提供方（${candidates}），请用 /model <provider>/<model> 指定`)
      }
      if (args.length === 1) throw new Error(`未在模型目录中找到 ${first}，请发 /model 查看可用模型或使用 /model <provider>/<model>`)
    }
    if (args.length < 2 || args.length > 3) throw new Error('用法：/model <provider>/<model> [all|main|worker|工单ID]')
    return { provider: args[0]!, model: args[1]!, target: args[2] ?? 'all' }
  }
  private async model(args: string[], commandId: string): Promise<string> {
    const { context, store, settings, sessions, masterId } = this.host
    if (!args.length || args.length === 1 && /^\d+$/.test(args[0]!)) {
      const catalog = await context.sessionController.modelCatalog()
      const rows = catalog.groups.flatMap(group => group.models.map(model => `${group.id} ${model.id}`))
      const page = Math.max(1, Number(args[0] ?? 1)), size = 5
      return `模型目录 ${page}/${Math.max(1, Math.ceil(rows.length / size))}\n${rows.slice((page - 1) * size, page * size).join('\n') || '无模型'}\n主会话：${formatRoleModel(store.settings().eval.model ?? catalog.default)}\nWorker：${formatRoleModel(store.settings().executor.model ?? catalog.default)}\n一键切换：/model <provider>/<model> [all|main|worker|工单ID]；翻页：/model <页码>`
    }
    const { provider, model, target: rawTarget } = await this.parseModelArgs(args)
    const target = ['all', 'main', 'worker'].includes(rawTarget.toLowerCase()) ? rawTarget.toLowerCase() : rawTarget
    const chosen: RoleModel = { provider, model }
    // Validate locally via the provider configuration, never send a paid generation to test quota.
    await resolveRoleModel(context, chosen)
    const ticket = ['all', 'main', 'worker'].includes(target) ? undefined : store.tickets.get(target)
    if (!['all', 'main', 'worker'].includes(target) && (!ticket || ticket.ended)) throw new Error('目标须为 all、main、worker 或未结束的完整工单ID')
    const ids = ticket ? [workerSessionId(ticket.id)] : [
      ...target === 'all' || target === 'main' ? [masterId] : [],
      ...target === 'all' || target === 'worker' ? store.tickets.open().map(ticket => workerSessionId(ticket.id)) : [],
    ]
    // Defaults cover future Sessions; existing managed Sessions require explicit selection as well.
    for (const block of ticket ? [] : target === 'all' ? ['eval', 'executor'] as const : [target === 'main' ? 'eval' : 'executor'] as const) {
      const current = settings.block(block)
      await settings.save(block, { ...(current.value as object), model: chosen }, current.revision, 'tool')
    }
    let masterApplied = 0, workerApplied = 0
    for (const id of ids) {
      const resolved = await context.sessionController.resolveAgent(id as SessionId)
      if ('error' in resolved) {
        if (resolved.error.code === 'session/not-found') continue // not dispatched yet: uses the saved default
        throw new Error(`Session ${id} 无法切换；默认模型可能已保存`)
      }
      await context.sessionController.selectModel({ sessionId: id as SessionId, ...chosen })
      if (id === masterId) masterApplied++
      else workerApplied++
      // SelectModel changes the next request. A budget backoff cannot observe it until its current wait ends.
      // Only a known budget retry is interrupted; productive turns/tools are never cancelled.
      if (sessions.modelRetry(id).model_retry) {
        resolved.agent.cancel({ kind: 'user' }, { keepInbox: true })
        await sessions.prompt(id, `model-command:${key(commandId, id)}`,
          '操作者已切换模型，请从现有上下文继续未完成的工作；不要重复已经完成的副作用。', 'queue')
      }
    }
    const applied = masterApplied + workerApplied
    if (target === 'all') {
      return `已切换主会话与 Worker 为 ${provider}/${model}（一键同步；默认已保存，主会话 ${masterApplied} 个、Worker ${workerApplied} 个）；新请求生效，额度等待中的会话已请求继续。`
    }
    const label = ticket ? `工单 ${ticket.id.slice(0, 8)}` : target === 'main' ? '主会话' : 'Worker'
    return `已切换 ${label} 为 ${provider}/${model}，已应用 ${applied} 个会话；新请求使用新模型，额度等待中的会话已请求继续。`
  }
}
