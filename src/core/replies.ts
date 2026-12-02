/** The Engine's messages to Channels, each by the rule that allows it. */
import { key } from './ids.ts'
import { assertTicketValidated } from './validation.ts'
import { UserError } from './errors.ts'
import { blockedForEnvironment, latestAssignment, liveTicket, ticketOutcome, waitsForPerson } from './model.ts'
import type { ChannelRef, Ticket, Trigger } from './model.ts'
import type { ReplyStatus } from './ports.ts'
import { EnginePart } from './part.ts'
import { advanceBlockedCode } from './tickets.ts'

/**
 * A message for a Channel, by purpose: an Executor's acknowledgement of a person's request it works on, the answer to a
 * person's question once the worker reported it, the result of a ticket that is `ready`, `completed`, `merged`, or `dropped`,
 * or the ticket's current `question` for a person (`attention`). When `ticketId` is omitted, the ticket that `triggerId` reached is used.
 */
export type ReplyRequest =
  | { purpose: 'acknowledgement'; ticketId: string; triggerId: string; text: string }
  | { purpose: 'answer' | 'result' | 'attention'; ticketId?: string; triggerId?: string; question?: string; text: string }
/** A queued message: its id, whether it went out, and whether an earlier request had queued it already. */
export interface Reply { id: string; status: ReplyStatus; reused: boolean }

/**
 * Replies writes the Engine's messages to Channels through the Outbox port: an acknowledgement, the answer to a person's
 * question, a ticket's result, and its question for a person, each only when its rule allows it, under a deterministic id
 * that keeps it from going out twice (idempotent). The Engine routes `reply` here; Tickets asks it for the acknowledgement
 * an accept carries, and Assignments asks it to withdraw a question a report replaced.
 */
export class Replies extends EnginePart {
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where that person's message was
   * written, attention where the message that raised the question was (or to the ticket's starting conversation), and a
   * result to the conversation where the ticket started (`result` is allowed only for a ticket in `ready`, `completed`,
   * `merged`, or `dropped`). Each message is queued at most once (idempotent). An acknowledgement, even one already queued,
   * records that the ticket's worker took the message up.
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket
   * that is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply {
    return request.purpose === 'acknowledgement' ? this.acknowledge(request) : this.answer(request)
  }
  /**
   * Queue the acknowledgement an accept carries where the message that started the ticket was written, if it has a Channel
   * and a person wrote it.
   */
  acknowledgeAccepted(ticketId: string | undefined, trigger: Trigger, text: string): void {
    // A split acknowledgement belongs to the whole request, not either ticket's dedicated topic.
    if (trigger.channel && trigger.human) this.options.outbox.send({ id: key('ack', trigger.id), channel: trigger.channel, text,
      kind: 'acknowledgement', ...(ticketId ? { ticketId } : {}) })
  }
  /** Withdraw a ticket's question for a person from the outbox, unless it went out already. */
  withdrawAttention(attentionId: string): void { this.options.outbox.withdraw(key('attention-reply', attentionId)) }
  private acknowledge(request: Extract<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const ticket = this.require(request.ticketId)
    if (!liveTicket(ticket)) throw new UserError('ackEnded')
    const trigger = this.repo.triggers.get(request.triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // Context-only threads are read-only and cannot receive acknowledgements.
    if (!this.reaches(ticket, trigger, false)) throw new UserError('notReached')
    if (!trigger.channel) throw new UserError('ackNoChannel')
    const id = key('ack', trigger.id)
    const existing = this.options.outbox.status(id)
    if (!existing && !trigger.human) throw new UserError('ackNotPerson')
    // Preserve the automatic or first queued acknowledgement.
    if (!existing) this.options.outbox.send({ id, channel: trigger.channel, text: request.text, kind: 'acknowledgement', ticketId: ticket.id })
    this.takeUp(ticket.id, trigger.id)
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  private answer(request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const trigger = request.triggerId ? this.repo.triggers.get(request.triggerId) : undefined
    if (request.triggerId && !trigger) throw new UserError('unknownTrigger')
    const ticket = request.ticketId ? this.require(request.ticketId)
      : trigger ? this.ownedTicket(trigger, request.purpose) : undefined
    if (request.purpose === 'result') {
      const outcome = ticket && ticketOutcome(ticket)
      const report = ticket && liveTicket(ticket) ? latestAssignment(ticket)?.report : undefined
      const implementationPending = report?.state === 'ready' && report.completion === 'implementation'
      const reported = !!report && report.state === 'ready' && report.completion !== 'implementation'
      const resultIndex = ticket?.result ? ticket.assignments.findIndex(item => item.id === ticket.result!.assignmentId) : -1
      const retained = outcome !== 'stopped' && outcome !== 'closed' && resultIndex >= 0 && !implementationPending
      const ready = outcome === 'merged' || outcome === 'completed' || outcome === 'dropped' || reported || retained
      if (!ticket || !ready) throw new UserError('notReady')
      // Validate a delayed finished result against its original assignment, not the follow-up's new one.
      // Keep all current acceptance requirements and workspace checks; this is not approval of the resumed work.
      const validationTicket = retained && !reported && !ticket.ended
        ? { ...ticket, assignments: ticket.assignments.slice(0, resultIndex! + 1) } : ticket
      assertTicketValidated(validationTicket)
    }
    const attention = request.purpose === 'attention' ? ticket?.attention : undefined
    // Attention replies must match the ticket's currently open question text.
    if (request.purpose === 'attention' && (!attention || attention.question !== request.question)) throw new UserError('notAttention')
    if (request.purpose === 'answer' && !trigger?.human) throw new UserError('notQuestion')
    const id = attention ? key('attention-reply', attention.id) : key('reply', trigger?.id ?? ticket?.id ?? '', request.text)
    const existing = this.options.outbox.status(id)
    const reachedForAnswer = !!ticket && !!trigger && (
      ticket.origin.triggerId === trigger.id
      || ticket.origin.triggerIds.includes(trigger.id)
      || ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && !input.context)
    )
    const stalled = !!ticket && liveTicket(ticket) && (waitsForPerson(ticket) || !!ticket.delivery || blockedForEnvironment(ticket) || !!advanceBlockedCode(ticket))
    const fallbackReady = stalled && reachedForAnswer && !ticket.answered?.includes(trigger.id)
    const ready = !ticket || !trigger || ticket.answers?.includes(trigger.id) || fallbackReady
    if (request.purpose === 'answer' && !ready && !existing) throw new UserError('noAnswer')
    const asker = attention?.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    const channel = request.purpose === 'answer' ? trigger!.channel : asker?.channel ?? (ticket ? this.sourceChannel(ticket) : undefined)
    if (!channel) throw new UserError('noChannel')
    this.options.outbox.send({ id, channel, text: request.text, kind: 'reply', ...ticket ? { ticketId: ticket.id } : {} })
    if (request.purpose === 'answer' && ticket && trigger) {
      const hadAnswer = ticket.answers?.includes(trigger.id)
      const needAnswered = !ticket.answered?.includes(trigger.id)
      if (hadAnswer || needAnswered) {
        if (hadAnswer) ticket.answers = ticket.answers!.filter(item => item !== trigger.id)
        if (needAnswered) ticket.answered = [...ticket.answered ?? [], trigger.id]
        this.repo.tickets.save(ticket)
      }
    }
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  /** The conversation a ticket started in: its origin Trigger's Channel, else its first Channel. */
  private sourceChannel(ticket: Ticket): ChannelRef | undefined { return this.source(ticket)?.channel ?? ticket.channels[0] }
  /**
   * Resolves the ticket owning `trigger` when `ticketId` is omitted: for `answer`, only a ticket that answered it,
   * currently decides it (`owners`), or is live and started from it (ignoring ended/stopped/context/handed-back links).
   */
  private ownedTicket(trigger: Trigger, purpose: Exclude<ReplyRequest['purpose'], 'acknowledgement'>): Ticket | undefined {
    const tickets = this.repo.tickets.list()
    if (purpose !== 'answer') return tickets.find(item => this.reaches(item, trigger, false))
    const owners = new Set(this.owners(trigger))
    return tickets.find(item => item.answers?.includes(trigger.id))
      ?? tickets.find(item => owners.has(item.id) || (liveTicket(item) && item.origin.triggerId === trigger.id))
  }
}
