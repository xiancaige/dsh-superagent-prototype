import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildModelCard, FeishuCommands, parseQuickModelCommand, type FeishuCommandsHost } from '../src/app/feishu-commands.ts'
import { receive } from '../src/sources/feishu-loops.ts'
import { modelCardAction, modelMenuAction, sendModelCard as sendCard } from '../src/sources/feishu-model-card.ts'
import { sendFeishu } from '../src/sources/feishu-channel.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuTrigger } from '../src/sources/feishu-trigger.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Trigger, OutboundMessage } from '../src/core/index.ts'
import { sourceTopicLink, type LinkHost } from '../src/app/links.ts'
import { TextCache } from '../src/app/cache.ts'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
function fixture() {
  const values = new Map(), replies: { text: string }[] = []
  let settings = SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_operator' }] } } } })
  const cancel = vi.fn(), prompt = vi.fn(), selectModel = vi.fn(), resolveCallConfig = vi.fn(async (model: object) => model)
  const save = vi.fn(async (block: 'eval' | 'executor', value) => { settings = { ...settings, [block]: value } })
  const host = {
    context: { llm: { resolveCallConfig }, sessionController: {
      modelCatalog: vi.fn(async () => ({ groups: [{ id: 'provider', models: [{ id: 'model' }] }], default: { provider: 'provider', model: 'default' } })),
      resolveAgent: vi.fn(async () => ({ agent: { cancel } })), selectModel,
    } },
    store: { get: (key: string) => values.get(key), set: (key: string, value: unknown) => values.set(key, value), atomic: <T>(work: () => T) => work(), settings: () => settings,
      tickets: { open: () => [{ id: 'ticket' }], get: (id: string) => id === 'ticket' ? { id } : undefined } },
    sources: { scope: () => ({ listened: true }) },
    settings: { block: (block: 'eval' | 'executor') => ({ value: settings[block], revision: 0 }), save },
    sessions: { modelRetry: () => ({}), prompt }, outbox: { send: (reply: OutboundMessage) => replies.push(reply) }, masterId: 'master',
  } as unknown as FeishuCommandsHost
  const trigger = (text: string, id = 'om_one') => feishuTrigger({ message_id: id, chat_id: 'oc_chat', chat_type: 'p2p', sender_id: 'ou_operator',
    sender_type: 'user', content: text, create_time: '1794140000000' }, 'ou_bot', 'cli_bot')!
  return { host, trigger, replies, save, cancel, selectModel, resolveCallConfig, prompt, values }
}
it('renders an interactive JSON 2.0 model-selection card with provider/model callback values', () => {
  const card = buildModelCard({ groups: [{ id: 'provider', name: 'Provider', models: [{ id: 'model', name: 'Model' }] }], default: { provider: 'provider', model: 'model' }, routableProviders: [], failures: [] }, { provider: 'provider', model: 'model' }) as { schema: string; body: { elements: { tag: string; type?: string; text?: { content: string }; behaviors?: { value: unknown }[] }[] } }
  expect(card.schema).toBe('2.0')
  const button = card.body.elements.find(element => element.tag === 'button')!
  expect(button.type).toBe('primary')
  expect(button.text?.content).toContain('provider / model')
  expect(button.behaviors?.[0]?.value).toEqual({ cmd: 'model', provider: 'provider', model: 'model' })
})
it('does not advertise unavailable operators in help or ticket cards and makes old card actions inert', async () => {
  const { host, trigger, replies } = fixture()
  const ticket = { id: 'ticket', title: 'Example', updatedAt: '2026-12-01', assignments: [], inputs: [], threads: [] }
  host.store.tickets.list = () => [ticket as never]
  const cards: any[] = []
  host.sendModelCard = async (_target, card) => { cards.push(card) }
  const commands = new FeishuCommands(host)
  await commands.receive(trigger('/help', 'om_help'))
  expect(replies[0]!.text).toContain('/model')
  expect(replies[0]!.text).toContain('/resume')
  expect(replies[0]!.text).not.toMatch(/\/(stop|retry|ask|note|env)\b/)
  for (const name of ['stop', 'end', 'retry', 'ask', 'ping', 'note', 'env']) {
    const op = trigger(`/${name} ticket`, `om_${name}`)
    expect(await commands.receive(op)).toBe(true)
    expect(replies.at(-1)!.text).toContain('已下线')
  }
  await commands.receive(trigger('/tickets card', 'om_list'))
  await commands.receive(trigger('/ticket ticket card', 'om_detail'))
  expect(replies).toHaveLength(8)
  expect(cards).toHaveLength(2)
  for (const card of cards) {
    const actions = card.body.elements.flatMap((el: any) => el.behaviors?.map((b: any) => b.value) ?? [])
    expect(actions.length).toBeGreaterThan(0)
    expect(actions.some((value: any) => ['stop', 'retry', 'ask'].includes(value.action))).toBe(false)
    const prior = actions[0]
    expect(await commands.cardAction(modelCardAction({ type: 'card.action.trigger', operator_id: 'ou_operator',
      chat_id: 'oc_chat', token: prior.action, action_value: JSON.stringify({ ...prior, action: 'stop', ticketId: 'ticket' }) }))).toBe(false)
  }
})
it('opens the ticket’s original Feishu topic from its detail card, not the chat showing the list', async () => {
  const { host, trigger, replies } = fixture()
  const origin = feishuTrigger({ message_id: 'om_source', chat_id: 'oc_source', chat_type: 'group', sender_id: 'ou_operator',
    sender_type: 'user', content: 'Original request', create_time: '1794140000000' }, 'ou_bot', 'cli_bot')!
  const ticket = { id: 'ticket', title: 'Example', updatedAt: '2026-12-01', assignments: [], inputs: [], threads: [], origin: { triggerId: origin.id, triggerIds: [origin.id] } }
  host.store.tickets.list = () => [ticket as never]
  Object.assign(host.store, { triggers: { get: (id: string) => id === origin.id ? origin : undefined } })
  const url = 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_source&open_thread_id=omt_topic'
  origin.url = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_source&position=42'
  const lark = vi.fn(async () => ({ messages: [{ message_id: 'om_source', chat_id: 'oc_source', message_app_link: url }] }))
  const linkHost = { links: new TextCache(1_000), lifetime: new AbortController().signal,
    sources: { instance: () => undefined }, commands: { withSignal: () => ({ lark }) } } as unknown as LinkHost
  host.topicLink = source => sourceTopicLink(linkHost, source)
  const cards: any[] = []
  host.sendModelCard = async (_target, card) => { cards.push(card) }
  const commands = new FeishuCommands(host)
  await commands.receive(trigger('/tickets card', 'om_list'))
  const value = cards[0]!.body.elements.find((el: any) => el.behaviors?.[0]?.value?.action === 'detail').behaviors[0].value
  const click = (token: string) => modelCardAction({ type: 'card.action.trigger', operator_id: 'ou_operator',
    chat_id: 'oc_chat', token, action_value: JSON.stringify(value) })
  expect(await commands.cardAction(click('detail'))).toBe(true)
  const elements = cards[1]!.body.elements
  expect(elements[1]).toMatchObject({ tag: 'button', text: { content: '打开话题' } })
  expect(elements[1].behaviors).toEqual([{ type: 'open_url', default_url: url }])
  expect(elements[2].text.content).toBe('返回工单列表')
  expect(replies).toHaveLength(0)

  await commands.receive(trigger('/ticket ticket card', 'om_detail'))
  expect(cards[2]!.body.elements[1]).toEqual(elements[1])
  ticket.origin.triggerId = 'unavailable'
  expect(await commands.cardAction(click('detail-without-origin'))).toBe(true)
  expect(cards[3]!.body.elements[1].text.content).toBe('返回工单列表')
  expect(lark).toHaveBeenCalledExactlyOnceWith(['im', '+messages-mget', '--message-ids', 'om_source', '--no-reactions'])

  ticket.origin.triggerId = origin.id
  linkHost.links.set('oc_source:om_source', origin.url)
  lark.mockResolvedValueOnce({ messages: [{ message_id: 'om_source', chat_id: 'oc_source', message_app_link: origin.url }] })
  expect(await commands.cardAction(click('detail-with-chat-only'))).toBe(true)
  expect(cards[4]!.body.elements[1].text.content).toBe('返回工单列表')
})

it('uses the legacy callback shape and preserves owner checks before model selection', async () => {
  const { host, trigger, selectModel, save } = fixture()
  const command = new FeishuCommands(host)
  await command.receive(trigger('/model provider model'))
  expect(save).toHaveBeenCalledTimes(2)
  expect(selectModel).toHaveBeenCalledWith({ sessionId: 'master', provider: 'provider', model: 'model' })
})
it('routes ordinary requests unchanged and consumes commands before mirrored-thread rewriting', async () => {
  const { host, trigger } = fixture(), commands = new FeishuCommands(host)
  expect(await commands.receive(trigger('实现新功能'))).toBe(false)
  const context = { command: (t: Trigger) => commands.receive(t), receive: vi.fn(), state: { get: vi.fn() } } as unknown as SourceContext
  await receive(context, trigger('/model'))
  expect(context.receive).not.toHaveBeenCalled()
  expect(context.state.get).not.toHaveBeenCalled()
})
it('sends /model cards directly in the triggering chat', async () => {
  const { host, trigger, replies } = fixture(), sendModelCard = vi.fn(async () => {})
  host.sendModelCard = sendModelCard
  await new FeishuCommands(host).receive(trigger('/model'))
  expect(sendModelCard).toHaveBeenCalledOnce()
  expect(sendModelCard).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_chat' }), expect.any(Object))
  expect(replies).toHaveLength(0)
})
it('normalizes real CLI clicks, survives restart, deduplicates clicks and checks operator/chat/catalog/scope', async () => {
  const { host, trigger, save, selectModel, replies } = fixture()
  let card: any
  host.sendModelCard = async (_trigger, value) => { card = value }
  const commands = new FeishuCommands(host)
  await commands.receive(trigger('/model'))
  await commands.receive(trigger('/model'))
  const value = card.body.elements.find((element: any) => element.tag === 'button').behaviors[0].value
  expect(value.request).toEqual(expect.any(String))
  const event = { type: 'card.action.trigger', operator_id: 'ou_operator', chat_id: 'oc_chat', token: 'click1', action_value: JSON.stringify(value) }
  const resumed = new FeishuCommands(host)
  expect(await resumed.cardAction(modelCardAction({ ...event, operator_id: 'ou_stranger' }))).toBe(false)
  expect(await resumed.cardAction(modelCardAction({ ...event, chat_id: 'oc_else' }))).toBe(false)
  expect(await resumed.cardAction(modelCardAction({ ...event, action_value: JSON.stringify({ ...value, model: 'missing' }) }))).toBe(false)
  expect(await resumed.cardAction(modelCardAction({ ...event, action_value: '{' }))).toBe(false)
  expect(save).not.toHaveBeenCalled()
  expect(await resumed.cardAction(modelCardAction(event))).toBe(true)
  expect(await resumed.cardAction(modelCardAction(event))).toBe(true)
  expect(save).toHaveBeenCalledTimes(2)
  expect(selectModel).toHaveBeenCalledTimes(2)
  expect(replies).toHaveLength(1)
  expect((replies[0] as OutboundMessage).channel.address.delivery).toBe('chat')
  host.sources.scope = () => ({ listened: false, reason: 'off' })
  expect(await resumed.cardAction(modelCardAction({ ...event, token: 'click2' }))).toBe(false)
})
it('normalizes the real CLI bot-menu event, which names the operator but no chat', () => {
  const event = { type: 'application.bot.menu_v6', event_key: 'model', operator_id: 'ou_operator', event_id: 'ev1', operator_name: 'x' }
  expect(modelMenuAction(event)).toEqual({ key: 'model', operator: 'ou_operator', id: 'ev1' })
  expect(modelMenuAction({ ...event, type: 'card.action.trigger' })).toBeUndefined()
  expect(modelMenuAction({ ...event, operator_id: '' })).toBeUndefined()
})
it('answers the /model menu with a card to the operator, and lets only that person use it', async () => {
  const { host, selectModel, save, replies } = fixture()
  let sent: { target: any; card: any } | undefined
  host.sendModelCard = async (target, card) => { sent = { target, card } }
  const commands = new FeishuCommands(host)
  const menu = { key: 'model', operator: 'ou_operator', id: 'ev1' }
  // A stranger, another key, or direct messages being off get nothing.
  expect(await commands.menuAction({ ...menu, operator: 'ou_stranger' })).toBe(false)
  expect(await commands.menuAction({ ...menu, key: 'todo' })).toBe(false)
  host.sources.scope = () => ({ listened: false, reason: 'direct_messages_not_allowed' })
  expect(await commands.menuAction(menu)).toBe(false)
  expect(sent).toBeUndefined()
  host.sources.scope = () => ({ listened: true, observed: false })
  expect(await commands.menuAction(menu)).toBe(true)
  expect(await commands.menuAction(menu)).toBe(true) // the same event delivered twice sends one card
  expect(sent!.target).toEqual({ id: 'ev1', userId: 'ou_operator' })
  const value = sent!.card.body.elements.find((e: any) => e.tag === 'button').behaviors[0].value
  const click = (operator_id: string, token: string, chat_id = 'oc_dm') => modelCardAction({ type: 'card.action.trigger', operator_id, chat_id, token, action_value: JSON.stringify(value) })
  // The menu names no chat, so the click's own chat is accepted — but only from the person the card was sent to.
  expect(await commands.cardAction(click('ou_stranger', 't0'))).toBe(false)
  expect(save).not.toHaveBeenCalled()
  expect(await commands.cardAction(click('ou_operator', 't1'))).toBe(true)
  expect(selectModel).toHaveBeenCalled()
  expect((replies.at(-1) as OutboundMessage).channel.address).toMatchObject({ chatId: 'oc_dm', delivery: 'chat', direct: 'true' })
})
it('starts a bot-menu consumer only where the host handles menu clicks', async () => {
  const { runFeishu } = await import('../src/sources/feishu-loops.ts')
  const reports: number[] = []
  for (const menuAction of [undefined, async () => true]) {
    const ctx = { ready: Promise.resolve(), configured: () => false, report: vi.fn(), problem: undefined, deployment: {}, config: () => undefined, state: { get: vi.fn(), set: vi.fn() }, ...menuAction ? { menuAction } : {} } as unknown as SourceContext
    const controller = new AbortController(); controller.abort()
    await runFeishu(ctx, controller.signal)
    reports.push((ctx.report as ReturnType<typeof vi.fn>).mock.calls.filter(call => call[0] === 'feishu').length)
  }
  expect(reports[1]! - reports[0]!).toBe(1)
})
it('sends a card to a chat, or to a user when only the operator is known', async () => {
  const lark = vi.fn(async (_args: string[]) => ({}))
  await sendCard({ lark } as never, { id: 'a', chatId: 'oc_x' }, { c: 1 })
  await sendCard({ lark } as never, { id: 'b', userId: 'ou_x' }, { c: 1 })
  expect(lark.mock.calls[0]![0]).toEqual(expect.arrayContaining(['--chat-id', 'oc_x', '--msg-type', 'interactive']))
  expect(lark.mock.calls[1]![0]).toEqual(expect.arrayContaining(['--user-id', 'ou_x', '--msg-type', 'interactive']))
  await expect(sendCard({ lark } as never, { id: 'c' }, {})).rejects.toThrow('Missing model card target')
})
it('reports a rejected selection into the chat and keeps the card usable', async () => {
  const { host, trigger, replies, resolveCallConfig } = fixture()
  let card: any
  host.sendModelCard = async (_t, value) => { card = value }
  const commands = new FeishuCommands(host)
  await commands.receive(trigger('/model'))
  const value = card.body.elements.find((e: any) => e.tag === 'button').behaviors[0].value
  const click = (token: string) => modelCardAction({ type: 'card.action.trigger', operator_id: 'ou_operator', chat_id: 'oc_chat', token, action_value: JSON.stringify(value) })
  resolveCallConfig.mockRejectedValueOnce(new Error('unavailable'))
  expect(await commands.cardAction(click('bad'))).toBe(true)
  expect(replies.at(-1)!.text).toContain('命令未完成')
  expect(await commands.cardAction(click('good'))).toBe(true)
  expect(replies.at(-1)!.text).toContain('已切换')
})
it('does not start a card consumer unless the host handles card actions', async () => {
  const { runFeishu } = await import('../src/sources/feishu-loops.ts')
  const ready = Promise.resolve()
  const reports: number[] = []
  for (const cardAction of [undefined, async () => true]) {
    const ctx = { ready, configured: () => false, report: vi.fn(), problem: undefined, deployment: {}, config: () => undefined, state: { get: vi.fn(), set: vi.fn() }, ...cardAction ? { cardAction } : {} } as unknown as SourceContext
    const controller = new AbortController(); controller.abort()
    await runFeishu(ctx, controller.signal)
    reports.push((ctx.report as ReturnType<typeof vi.fn>).mock.calls.filter(call => call[0] === 'feishu').length)
  }
  // Without a handler no extra consumer exists; with one, exactly one more consumer loop starts.
  expect(reports[1]! - reports[0]!).toBe(1)
})
it('sends failures and selection confirmations to the chat, not a new topic', async () => {
  const { host, trigger, replies } = fixture()
  host.sendModelCard = async () => { throw new Error('rejected') }
  await new FeishuCommands(host).receive(trigger('/model'))
  const lark = vi.fn(async (_args: string[]) => ({}))
  await sendFeishu({ commands: { lark } } as never, replies[0] as OutboundMessage)
  expect(lark).toHaveBeenCalledWith(expect.arrayContaining(['+messages-send', '--chat-id', 'oc_chat']))
  expect(lark.mock.calls[0]?.[0]).not.toContain('--reply-in-thread')
})
it('requires a listed human, addressed message, and listened scope even on subscribed threads', async () => {
  const { host, trigger, selectModel, replies } = fixture(), commands = new FeishuCommands(host), good = trigger('/model p m')
  for (const bad of [{ ...good, human: false }, { ...good, actor: { source: 'feishu', id: 'ou_stranger' } }, { ...good, addressed: undefined }]) {
    expect(await commands.receive(bad)).toBe(true)
  }
  host.sources.scope = () => ({ listened: false, reason: 'off' })
  expect(await commands.receive(good)).toBe(true)
  expect(selectModel).not.toHaveBeenCalled(); expect(replies).toHaveLength(0)
})
it('lists catalog without any generation and supports /mode alias and duplicate delivery', async () => {
  const { host, trigger, replies, save, selectModel, cancel } = fixture(), commands = new FeishuCommands(host)
  await commands.receive(trigger('/model'))
  expect(replies[0]!.text).toContain('provider model')
  const change = trigger('/mode other new-model', 'om_change')
  await Promise.all([commands.receive(change), commands.receive(change)])
  expect(save).toHaveBeenCalledTimes(2)
  expect(selectModel.mock.calls.map(call => call[0].sessionId)).toEqual(['master', 'worker-ticket'])
  expect(replies).toHaveLength(2)
  expect(cancel).not.toHaveBeenCalled()
  await new FeishuCommands(host).receive(change)
  expect(save).toHaveBeenCalledTimes(2)
})
it('switches only the specified ticket, and resumes quota waiting but never productive work', async () => {
  const { host, trigger, save, cancel, prompt, selectModel } = fixture()
  host.sessions.modelRetry = () => ({ model_retry: {} }) as never
  await new FeishuCommands(host).receive(trigger('/model p m ticket'))
  expect(save).not.toHaveBeenCalled()
  expect(selectModel).toHaveBeenCalledWith({ sessionId: 'worker-ticket', provider: 'p', model: 'm' })
  expect(cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
  expect(prompt).toHaveBeenCalledTimes(1)
})
it('rejects unavailable models and invalid targets without saving or selecting', async () => {
  const { host, trigger, save, selectModel, resolveCallConfig, replies } = fixture(), commands = new FeishuCommands(host)
  resolveCallConfig.mockRejectedValueOnce(new Error('unavailable'))
  await commands.receive(trigger('/model bad missing'))
  await commands.receive(trigger('/model p m unknown', 'om_unknown'))
  expect(save).not.toHaveBeenCalled(); expect(selectModel).not.toHaveBeenCalled()
  expect(replies.every(reply => reply.text.includes('命令未完成'))).toBe(true)
})
it('reads TODO details across blank index gaps, strips checkpoints, rejects traversal and symlinks', async () => {
  const { host, trigger, replies } = fixture(), root = await mkdtemp(join(tmpdir(), 'feishu-commands-'))
  roots.push(root); host.root = root
  await mkdir(join(root, '.dsh', 'plugins', 'tp-planboard', 'data', 'todo'), { recursive: true })
  await writeFile(join(root, '.dsh', 'plugins', 'tp-planboard', 'data', 'TODO.md'), '| 1 | First | [one](todo/one.md) |\n\n| 2 | Second | [two](todo/two.md) |\n| 3 | Escape | [x](../secret.md) |')
  await writeFile(join(root, '.dsh', 'plugins', 'tp-planboard', 'data', 'todo', 'two.md'), '# Second\nDetails\n<!-- walk-checkpoint hidden -->')
  await writeFile(join(root, '.dsh', 'plugins', 'tp-planboard', 'secret.md'), 'secret') // '../secret.md' from the data dir
  const commands = new FeishuCommands(host)
  await commands.receive(trigger('/todo'))
  expect(replies.at(-1)!.text).toContain('#2 Second')
  await commands.receive(trigger('todo 2', 'om_two'))
  expect(replies.at(-1)!.text).toContain('Details'); expect(replies.at(-1)!.text).not.toContain('hidden')
  await commands.receive(trigger('/todo 3', 'om_three'))
  expect(replies.at(-1)!.text).toContain('越界'); expect(replies.at(-1)!.text).not.toContain('secret')
  await symlink(join(root, '.dsh', 'plugins', 'tp-planboard', 'secret.md'), join(root, '.dsh', 'plugins', 'tp-planboard', 'data', 'todo', 'link.md'))
  await writeFile(join(root, '.dsh', 'plugins', 'tp-planboard', 'data', 'TODO.md'), '| 4 | Link | [link](todo/link.md) |')
  await commands.receive(trigger('/todo 4', 'om_four'))
  expect(replies.at(-1)!.text).toContain('越界')
})
it('supports one-click provider/model, unique model shorthand, /switch-model and Chinese quick commands without LLM', async () => {
  const { host, trigger, replies, save, selectModel } = fixture()
  ;(host.context.sessionController.modelCatalog as ReturnType<typeof vi.fn>).mockResolvedValue({
    groups: [
      { id: 'deepseek', models: [{ id: 'deepseek-chat' }, { id: 'shared-model' }] },
      { id: 'openai', models: [{ id: 'gpt-5' }, { id: 'shared-model' }] },
    ],
    default: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const commands = new FeishuCommands(host)

  // provider/model one-click switches both main (eval) and worker (executor) sessions
  expect(await commands.receive(trigger('/model deepseek/deepseek-chat', 'om_slash'))).toBe(true)
  expect(save).toHaveBeenCalledWith('eval', expect.objectContaining({ model: { provider: 'deepseek', model: 'deepseek-chat' } }), 0, 'tool')
  expect(save).toHaveBeenCalledWith('executor', expect.objectContaining({ model: { provider: 'deepseek', model: 'deepseek-chat' } }), 0, 'tool')
  expect(selectModel.mock.calls.map(call => call[0])).toEqual([
    { sessionId: 'master', provider: 'deepseek', model: 'deepseek-chat' },
    { sessionId: 'worker-ticket', provider: 'deepseek', model: 'deepseek-chat' },
  ])
  expect(replies.at(-1)!.text).toContain('已切换主会话与 Worker')

  // /switch-model with unique model name resolves provider automatically
  save.mockClear(); selectModel.mockClear()
  expect(await commands.receive(trigger('/switch-model gpt-5', 'om_short'))).toBe(true)
  expect(save).toHaveBeenCalledTimes(2)
  expect(selectModel.mock.calls.map(call => call[0])).toEqual([
    { sessionId: 'master', provider: 'openai', model: 'gpt-5' },
    { sessionId: 'worker-ticket', provider: 'openai', model: 'gpt-5' },
  ])

  // Chinese quick command switches main + worker directly without entering LLM intake
  save.mockClear(); selectModel.mockClear()
  expect(await commands.receive(trigger('一键切换模型 deepseek/deepseek-chat', 'om_zh_direct'))).toBe(true)
  expect(save).toHaveBeenCalledTimes(2)
  expect(selectModel).toHaveBeenCalledTimes(2)

  // Ambiguous model shorthand across multiple providers is rejected cleanly without saving
  save.mockClear(); selectModel.mockClear()
  expect(await commands.receive(trigger('切换模型 shared-model', 'om_ambig'))).toBe(true)
  expect(save).not.toHaveBeenCalled(); expect(selectModel).not.toHaveBeenCalled()
  expect(replies.at(-1)!.text).toContain('匹配多个提供方')

  // Natural-language tasks mentioning model switching must NOT be intercepted
  expect(parseQuickModelCommand('切换模型逻辑有问题帮我修一下')).toBeUndefined()
  expect(await commands.receive(trigger('切换模型逻辑有问题帮我修一下', 'om_task'))).toBe(false)
})
it('renders main + worker current models on the interactive card and supports scope switching', async () => {
  const { host, trigger, save, selectModel } = fixture()
  const sentCards: any[] = []
  host.sendModelCard = async (_target, card) => { sentCards.push(card) }
  const commands = new FeishuCommands(host)

  // Chinese trigger opens the one-click card directly
  expect(await commands.receive(trigger('切换模型', 'om_card_zh'))).toBe(true)
  expect(sentCards).toHaveLength(1)
  const firstCard = sentCards[0]!
  expect(firstCard.header.title.content).toContain('主会话 + Worker')
  expect(firstCard.body.elements[0].content).toContain('主会话：')
  expect(firstCard.body.elements[0].content).toContain('Worker：')

  // Clicking the scope button sends a main-only card
  const mainScopeBtn = firstCard.body.elements.find((el: any) => el.tag === 'button' && el.behaviors?.[0]?.value?.cmd === 'model-scope' && el.behaviors[0].value.target === 'main')
  expect(mainScopeBtn).toBeTruthy()
  const scopeClick = modelCardAction({
    type: 'card.action.trigger',
    operator_id: 'ou_operator',
    chat_id: 'oc_chat',
    token: 'tok_scope',
    action_value: JSON.stringify(mainScopeBtn.behaviors[0].value),
  })
  expect(await commands.cardAction(scopeClick)).toBe(true)
  expect(sentCards).toHaveLength(2)
  const mainCard = sentCards[1]!
  expect(mainCard.header.title.content).toContain('主会话')

  // Clicking a model button on the main-only card updates only eval & master session
  const modelBtn = mainCard.body.elements.find((el: any) => el.tag === 'button' && el.behaviors?.[0]?.value?.cmd === 'model')
  expect(modelBtn.behaviors[0].value.target).toBe('main')
  const modelClick = modelCardAction({
    type: 'card.action.trigger',
    operator_id: 'ou_operator',
    chat_id: 'oc_chat',
    token: 'tok_main_pick',
    action_value: JSON.stringify(modelBtn.behaviors[0].value),
  })
  expect(await commands.cardAction(modelClick)).toBe(true)
  expect(save).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith('eval', expect.objectContaining({ model: { provider: 'provider', model: 'model' } }), 0, 'tool')
  expect(selectModel.mock.calls.map(call => call[0].sessionId)).toEqual(['master'])
})
it('sends daily evolution promotion cards with promote/defer/delete buttons, resends next day, and routes operator clicks', async () => {
  const { host, replies } = fixture()
  const sentCards: { target: { id: string; userId?: string; chatId?: string }; card: any }[] = []
  const decisions: any[] = []
  host.sendModelCard = async (target, card) => { sentCards.push({ target, card }) }
  host.handleEvolvePromotionDecision = async input => {
    decisions.push(input)
    return { ok: true, decision: input.action === 'promote' ? 'promoted' : input.action === 'defer' ? 'deferred' : 'deleted', message: `已执行 ${input.action}：${input.experienceId}` }
  }
  const commands = new FeishuCommands(host)
  const hash = 'a'.repeat(64)
  const candidate = {
    experienceId: 'exp_demo_1',
    contentHash: hash,
    title: '强制选技测试不能代表肉鸽全流程',
    domain: 'game-test',
    firstStep: '先运行自然选技路径',
    conditions: ['肉鸽自动化测试'],
    fileRef: 'knowledge/experiences/exp_demo_1.md',
    reads: 5,
    distinctReads: 5,
    observeDays: 9,
  }

  // Day 1 send
  const r1 = await commands.sendEvolvePromotionCards({ day: '2026-12-04', candidates: [candidate] })
  expect(r1).toEqual({ ok: true, sent: 1, skipped: 0, failed: 0, errors: [] })
  expect(sentCards).toHaveLength(1)
  expect(sentCards[0]!.target.userId).toBe('ou_operator')
  const cols = sentCards[0]!.card.body.elements[1].columns
  expect(cols.map((c: any) => c.elements[0].text.content)).toEqual(['晋级', '暂缓', '删除'])
  expect(cols.map((c: any) => c.elements[0].behaviors[0].value.action)).toEqual(['promote', 'defer', 'delete'])

  // Same-day rerun is deduplicated
  const r1Dup = await commands.sendEvolvePromotionCards({ day: '2026-12-04', candidates: [candidate] })
  expect(r1Dup).toEqual({ ok: true, sent: 0, skipped: 1, failed: 0, errors: [] })

  // Next-day send resends when unselected
  const r2 = await commands.sendEvolvePromotionCards({ day: '2026-12-05', candidates: [candidate] })
  expect(r2).toEqual({ ok: true, sent: 1, skipped: 0, failed: 0, errors: [] })
  expect(sentCards).toHaveLength(2)

  // Another person clicking the card is rejected
  const promoteValue = cols[0].elements[0].behaviors[0].value
  const strangerClick = modelCardAction({
    type: 'card.action.trigger',
    operator_id: 'ou_stranger',
    chat_id: 'oc_dm',
    token: 'tok_stranger',
    action_value: JSON.stringify(promoteValue),
  })
  expect(await commands.cardAction(strangerClick)).toBe(false)
  expect(decisions).toHaveLength(0)

  // The allowlisted owner clicking "晋级" routes to handleEvolvePromotionDecision and replies
  const ownerClick = modelCardAction({
    type: 'card.action.trigger',
    operator_id: 'ou_operator',
    chat_id: 'oc_dm',
    token: 'tok_promote_1',
    action_value: JSON.stringify(promoteValue),
  })
  expect(await commands.cardAction(ownerClick)).toBe(true)
  expect(decisions).toEqual([{ experienceId: 'exp_demo_1', contentHash: hash, action: 'promote', actorId: 'ou_operator' }])
  expect(replies.at(-1)?.text).toContain('已执行 promote：exp_demo_1')

  // Replayed callback token is deduplicated
  expect(await commands.cardAction(ownerClick)).toBe(true)
  expect(decisions).toHaveLength(1)
})
