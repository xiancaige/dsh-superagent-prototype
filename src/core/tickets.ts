/** Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs. */
import { key } from './ids.ts'
import { assertTicketValidated } from './validation.ts'
import { UserError, type UserErrorCode } from './errors.ts'
import { ENVIRONMENT_BLOCK, blockedForEnvironment, hasActiveModelFailure, latestAssignment, latestReport, liveTicket, readUntil, runningAssignment, settled, threadKey,
  waitsForPerson } from './model.ts'
import type { Assignment, ChannelRef, Evaluation, Follow, Mandate, OrchestratorDecision, PolicyEffect, ThreadRef, Ticket, TicketEndBy, TicketInput, TicketOutcome,
  Trigger, TriggerDisposition } from './model.ts'
import type { AssessmentOutcome } from './ports.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { canRetry, ticketStage } from './stage.ts'
import { explicitTicketTarget } from './intake.ts'

/** Maximum number of orchestrator advances allowed on an open ticket when reports make no progress. */
const MAX_CONSECUTIVE_ADVANCES_WITHOUT_PROGRESS = 2

const normalizeReportSignature = (text: string): string => text.trim().replace(/\s+/g, ' ').slice(0, 400)

function latestAdvanceProgress(ticket: Ticket): { repeatedUnchanged: boolean; consecutiveSinceHuman: number } {
  const decisions = ticket.orchestratorDecisions ?? []
  if (!decisions.length) return { repeatedUnchanged: false, consecutiveSinceHuman: 0 }
  const latest = latestAssignment(ticket)
  const report = latest?.report
  const currentSignature = ticket.attention?.question
    ? `attention:${normalizeReportSignature(ticket.attention.question)}`
    : report
      ? `${report.state}:${report.completion ?? ''}:${normalizeReportSignature(report.summary)}`
      : undefined
  const lastHumanAt = ticket.inputs
    .filter(input => input.kind === 'trigger' && input.human && !input.context)
    .at(-1)?.at ?? ''
  const sinceHuman = decisions.filter(item => item.at > lastHumanAt)
  if (!sinceHuman.length || !currentSignature) return { repeatedUnchanged: false, consecutiveSinceHuman: 0 }
  // Count consecutive advances since the last human input whose previous recorded report/question matches the current one,
  // or whose decision arrived without changing the worker's report state/content.
  let sameAsLast = false
  const prev = sinceHuman.at(-1)!
  const prevSummary = prev.question
    ? `attention:${normalizeReportSignature(prev.question)}`
    : prev.context
      ? normalizeReportSignature(prev.context)
      : undefined
  const currentSummary = report ? normalizeReportSignature(report.summary) : undefined
  if (prev.question && ticket.attention?.question && normalizeReportSignature(prev.question) === normalizeReportSignature(ticket.attention.question)) {
    sameAsLast = true
  } else if (!prev.question && report && prevSummary && currentSummary) {
    if (report.at <= prev.at || currentSummary.startsWith(prevSummary.slice(0, 200))) sameAsLast = true
  }
  return { repeatedUnchanged: sameAsLast, consecutiveSinceHuman: sinceHuman.length }
}

/**
 * Returns the refusal error code if `ticket` cannot currently be advanced by `advanceTicket`, or `undefined` when it is advanceable.
 */
export function advanceRefusalCode(ticket: Ticket): UserErrorCode | undefined {
  if (!liveTicket(ticket)) return 'ticketEnded'
  if (blockedForEnvironment(ticket)) return 'advanceEnvironmentBlocked'
  const latest = latestAssignment(ticket)
  if (hasActiveModelFailure(latest)) return 'advanceModelFailure'
  if (ticket.designApproval?.required && !ticket.designApproval.approval && latest?.state === 'pending') return 'advanceDesignBlocked'
  if (latest?.report?.state === 'ready' && latest.report.completion !== 'implementation') return 'advanceAlreadyReady'
  const progress = latestAdvanceProgress(ticket)
  if (progress.repeatedUnchanged) return 'advanceStalled'
  if (progress.consecutiveSinceHuman >= MAX_CONSECUTIVE_ADVANCES_WITHOUT_PROGRESS) {
    return 'advanceStalled'
  }
  return undefined
}
/** Active-ticket refusal codes where advancing is prohibited and human notification/intervention is required. */
export type AdvanceBlockCode = 'advanceEnvironmentBlocked' | 'advanceModelFailure' | 'advanceDesignBlocked' | 'advanceStalled'
/** True when `code` is an active-ticket advance prohibition (`advanceEnvironmentBlocked`, `advanceModelFailure`, `advanceDesignBlocked`, or `advanceStalled`). */
export const isAdvanceBlockedCode = (code: unknown): code is AdvanceBlockCode =>
  code === 'advanceEnvironmentBlocked' || code === 'advanceModelFailure' || code === 'advanceDesignBlocked' || code === 'advanceStalled'
/** Returns the active-ticket advance prohibition code when `ticket` is blocked from advancing, or `undefined` otherwise. */
export const advanceBlockedCode = (ticket: Ticket): AdvanceBlockCode | undefined => {
  const code = advanceRefusalCode(ticket)
  return isAdvanceBlockedCode(code) ? code : undefined
}
/** True when `advanceTicket` can currently push `ticket` forward within its existing Mandate. */
export const canAdvanceTicket = (ticket: Ticket): boolean => advanceRefusalCode(ticket) === undefined

/** Input to advance an open ticket with an orchestrator decision within its existing Mandate. */
export interface AdvanceTicketInput { decision: string; rationale: string }
/** Result returned after recording and queuing an orchestrator decision on a ticket. */
export interface AdvanceTicketResult { ticket: Ticket; decision: OrchestratorDecision; resolvedAttention?: string }

const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b)
/** Whether an Input is a message no person wrote, such as CI's, a bot's, or the main Session's note. */
export const automatic = (input: TicketInput | undefined): boolean => input?.kind === 'note' || (input?.kind === 'trigger' && !input.human)
/**
 * Whether a ticket's worker read a Trigger Input before `until`, its latest report or turn end: its Session took the message
 * into a step before then. One delivered before reads were recorded counts as read once it reached the worker by then.
 */
const readBefore = (input: Extract<TicketInput, { kind: 'trigger' }>, until: string): boolean => input.readAt === undefined
  ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until : !!input.readAt && input.readAt < until
const STATUS_REQUEST = 'Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.'
/**
 * Acceptance order for tickets accepted in the same millisecond: their creation times tie, and a wait for the environment
 * must still go to the one accepted first. The first Assignment's ID ends in its index on the ticket, which is 0 for a first
 * acceptance; a tie that leaves it off counts as the earliest.
 */
const acceptedFirst = (a: Ticket, b: Ticket): number =>
  a.createdAt.localeCompare(b.createdAt) || (a.assignments[0]?.id ?? '').localeCompare(b.assignments[0]?.id ?? '')
/** The block a refused environment leaves on a ticket: the prefix {@link blockedForEnvironment} recognizes, whatever refused it. */
const environmentBlock = (error: unknown): string => `${ENVIRONMENT_BLOCK}${error instanceof Error ? error.message : String(error)}`
/**
 * Migrate a record from before `Ticket.environmentBlock`: the block lived in `validation.blocked` and created
 * `validation: { enabled: true }`, which strict acceptance then read as a requirement nothing could satisfy. Drop the block and,
 * when that left nothing but the auto-enabled flag (no contract, evidence, visual verdict or running marker), the whole record.
 */
function clearLegacyEnvironmentBlock(ticket: Ticket): void {
  const validation = ticket.validation
  if (!validation?.blocked?.startsWith(ENVIRONMENT_BLOCK)) return
  delete validation.blocked
  if (!validation.contract && !validation.evidence && !validation.visual && !validation.running) delete ticket.validation
}

/**
 * Manages each ticket's lifecycle: creates the ticket for an accept decision with its Mandate, Subscriptions, and first
 * Assignment, binds and attaches Threads, adds Inputs, resumes, retries, restarts, and ends tickets, and drops Subscriptions.
 * Coordinates with Replies for the acknowledgement an accept carries and with Executor to start, deliver to, and stop assignments.
 * Intake, Evals, Assignments, and Engine delegate ticket and subscription mutations here.
 */
export class Tickets extends EnginePart {
  constructor(options: EngineOptions, private readonly replies: Replies) { super(options) }

  /**
   * Create the ticket an accept decided, under `mandate`, with the Channels and Threads of the Eval's Triggers, its first
   * Assignment, and the acknowledgement the accept carries, and queue its launch. Its origin is the admissible Trigger that
   * gave the Eval its strength, or the Eval's last Trigger for an Eval recorded before `primary` existed.
   */
  create(id: string, decisionId: string, mandate: Mandate, evaluation: Pick<Evaluation, 'triggerIds' | 'primary'>,
    outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, at: string): void {
    const { triggerIds } = evaluation
    // Fall back to the last trigger for Evals recorded before `primary` existed.
    const primary = this.repo.triggers.get(evaluation.primary ?? triggerIds.at(-1)!)
    const origin = { triggerId: primary?.id ?? triggerIds[0]!, triggerIds }
    let ticket: Ticket = { id, title: outcome.title, decisionId, mandate, channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: at, updatedAt: at, origin, ...(outcome.roleContext ? { roleContext: outcome.roleContext } : {}) }
    for (const triggerId of triggerIds) {
      const channel = this.repo.triggers.get(triggerId)?.channel
      if (channel && !ticket.channels.some(item => sameChannel(item, channel))) ticket.channels.push(channel)
    }
    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket
    // Phase 2 C: the environment is taken before the ticket's directory is prepared and before any
    // editor may be started; a holder that has it keeps this ticket from starting.
    const environments = this.environments()
    let blocked: string | undefined
    // On-demand environments (a worktree per ticket) take nothing here: only a ticket that asks for the editor takes the lock.
    if (environments && !this.onDemand()) {
      try { environments.acquire(id, ticket.title) } catch (error) {
        blocked = environmentBlock(error)
      }
    }
    const assignment = this.newAssignment(ticket)
    if (blocked) {
      // The ticket is recorded and waits for the environment, queued by the fact that another ticket holds it: it gets no
      // launch now and no other ticket is displaced for it (see `resumeEnvironmentWaiter`).
      ticket.environmentBlock = blocked
      this.repo.tickets.save(ticket)
      for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
      this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
      this.emit('ticket.exclusive', { ticketId: id, action: 'refused', reason: blocked })
      return
    }
    this.repo.tickets.save(ticket)
    for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
    if (outcome.acknowledgement && primary) this.replies.acknowledgeAccepted(id, primary, outcome.acknowledgement)
    this.options.executor.start(this.require(id), assignment)
    if (environments && !this.onDemand()) this.emit('ticket.exclusive', { ticketId: id, action: 'acquired' })
    this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
  }
  acknowledgeSplit(trigger: Trigger, text: string): void { this.replies.acknowledgeAccepted(undefined, trigger, text) }
  /**
   * Whether the environment is why a ticket waits: it was refused the environment, and the Assignment that would start it
   * never started, so the block queues it instead of a person's report, a design approval, or a failed launch. The first
   * Assignment is the one an acceptance refusal leaves queued; a later launch refusal is recorded only while that launch is
   * still pending, so a worker that already started is never a queued launch.
   */
  private blockedForEnvironment(ticket: Ticket): boolean {
    if (!blockedForEnvironment(ticket) || ticket.assignments.length > 1) return false
    const first = ticket.assignments[0]
    return !!first && first.state === 'pending' && !first.startedAt
  }
  /**
   * A launch was refused the environment another holder has: the ticket goes back to waiting for it, so the release
   * that frees the environment starts the same Assignment (see `resumeEnvironmentWaiter`). It is never left with a
   * `failed` report, which would ask a person to retry work nothing was wrong with.
   * @returns the blocked ticket, or undefined when the ticket no longer waits for that Assignment or already holds the environment.
   */
  environmentRefused(ticketId: string, assignmentId: string, error: unknown, reason?: string): Ticket | undefined {
    return this.repo.atomic(() => {
      const ticket = this.repo.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket)) return undefined
      const latest = latestAssignment(ticket)
      if (!latest || latest.id !== assignmentId || latest.state !== 'pending') return undefined
      const block = environmentBlock(error)
      if (ticket.environmentBlock === block) return ticket
      ticket.environmentBlock = block
      clearLegacyEnvironmentBlock(ticket)
      ticket.updatedAt = this.now()
      this.repo.tickets.save(ticket)
      this.emit('ticket.exclusive', { ticketId, action: 'refused', reason: reason ?? block })
      return ticket
    })
  }
  /**
   * The ticket got the environment it was refused: clear the block and start the Assignment that waited for it. A ticket
   * that is waiting for the environment is never waiting for a person, since only a release moves it.
   * @returns whether the ticket now runs; false when it does not wait for the environment or holds nothing.
   */
  resumeBlocked(ticketId: string): boolean {
    const environments = this.environments()
    if (!environments) return false
    return this.repo.atomic(() => {
      const ticket = this.require(ticketId)
      if (!liveTicket(ticket) || !this.blockedForEnvironment(ticket) || !environments.holds(ticketId)) return false
      delete ticket.environmentBlock
      clearLegacyEnvironmentBlock(ticket)
      ticket.updatedAt = this.now()
      this.repo.tickets.save(ticket)
      this.options.executor.start(ticket, latestAssignment(ticket)!)
      return true
    })
  }
  /**
   * After an environment release, hand it to the oldest ticket it kept waiting, in acceptance order. That ticket would have
   * been launched at acceptance had the environment been free, and nothing else would tell it that the holder is gone: it
   * takes the lease `create` would have taken and starts. A refusal, such as for a Session that took the free environment
   * in the meantime, leaves every waiter waiting; the next release asks again. No other ticket is displaced for a waiter.
   * @returns the ID of the ticket that now runs, if one did.
   */
  resumeEnvironmentWaiter(): string | undefined {
    const environments = this.environments()
    if (!environments) return undefined
    // Nothing waits for the environment at acceptance when it is taken on demand: the editor step itself reports who holds it.
    if (this.onDemand()) return undefined
    const waiting = this.repo.tickets.open().filter(ticket => this.blockedForEnvironment(ticket)).sort(acceptedFirst)[0]
    if (!waiting) return undefined
    try {
      this.repo.atomic(() => environments.acquire(waiting.id, waiting.title))
    } catch (error) {
      this.emit('ticket.exclusive', { ticketId: waiting.id, action: 'refused', reason: error instanceof Error ? error.message : String(error) })
      return undefined
    }
    this.emit('ticket.exclusive', { ticketId: waiting.id, action: 'acquired' })
    return this.resumeBlocked(waiting.id) ? waiting.id : undefined
  }
  /**
   * Subscribes an open ticket to `thread` and records it in `ticket.follows` (`own` when opened by the ticket).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bind(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    this.subscribe(ticketId, thread)
    const ticket = this.require(ticketId)
    const followed = threadKey(thread)
    const follow = ticket.follows?.find(item => item.thread === followed)
    // Re-binding a thread reopens it if previously closed; `own` remains true once set.
    if (follow) { follow.own ||= own; delete follow.closed } else ticket.follows = [...ticket.follows ?? [], { thread: followed, own }]
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return ticket
  }
  /**
   * Record that a Thread open tickets follow closed, and end each one done with its Threads (see `followsDone`), unless its
   * work has not finished (see `unfinished`); such work ends the ticket once it reports ready.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    const closed = threadKey(thread)
    for (const ticket of this.repo.tickets.open()) {
      const follow = ticket.follows?.find(item => item.thread === closed && !item.closed)
      if (!follow) continue
      follow.closed = { at, outcome }
      this.repo.tickets.save(ticket)
      const done = this.followsDone(ticket)
      if (!done || this.unfinished(ticket, at)) continue
      // Preserve the source fact even when strict acceptance defers completion. Do not
      // throw and roll back all subscriptions of this thread (including legacy tickets).
      try { assertTicketValidated(ticket) }
      catch (error) {
        const blocked = error instanceof Error ? error.message : String(error)
        if (ticket.designApproval?.required) ticket.designApproval.blocked = blocked
        if (ticket.review?.required) ticket.review.blocked = blocked
        else if (!ticket.validation?.enabled && !ticket.designApproval?.required) throw error
        if (ticket.validation?.enabled) ticket.validation.blocked = blocked
        this.repo.tickets.save(ticket)
        continue
      }
      // Work resumed after the close and finished ends now.
      const resumed = Date.parse(latestAssignment(ticket)?.createdAt ?? '') > Date.parse(at)
      this.end(ticket.id, 'executor', done.outcome, resumed ? this.now() : done.at)
    }
  }
  /**
   * How a ticket that follows Threads is done with them: once no Thread it opened (`own`) is still open, or, when it opened none,
   * once every one it follows closed. It ends as the latest close among those Threads did; undefined while it is not done.
   */
  followsDone(ticket: Ticket): Follow['closed'] {
    const follows = ticket.follows ?? []
    const own = follows.filter(item => item.own)
    const counted = own.length ? own : follows
    if (!counted.length || counted.some(item => !item.closed)) return undefined
    return counted.map(item => item.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  }
  /**
   * The Trigger to attach to a ticket, once the ticket may take it.
   * @throws UserError when the trigger or ticket is unknown, a ticket's worker still decides the trigger, a person stopped the ticket, or an ended ticket's Mandate no longer revalidates.
   */
  attachable(ticketId: string, triggerId: string): Trigger {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // A follow-up that reached a ticket goes elsewhere only once the workers that decide it hand it back.
    this.leftToWorkers(trigger)
    const current = this.require(ticketId)
    if (current.ended?.by === 'human') throw new UserError('ticketStopped')
    if (!liveTicket(current) && explicitTicketTarget(trigger, this.repo.tickets.list()) !== ticketId)
      throw new Error('Ended ticket requires an explicit unique ticket identifier; ask which ticket to resume')
    if (!liveTicket(current) && !this.policy().revalidate(current.mandate)) throw new UserError('mandateRevoked')
    return trigger
  }
  /**
   * Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input, with its note. The ticket's worker
   * then decides it, as it decides a message that reached the ticket on its own Thread; a worker that does not hold the
   * message as its ticket's takes it as a new Input, which wakes an ended ticket as any attached message does.
   */
  attach(ticketId: string, trigger: Trigger, note?: string): void {
    for (const ref of trigger.threads) this.subscribe(ticketId, ref)
    // A person's sending it to Eval, which routed it here, is over, and so is the ticket's reading it for context only.
    const current: TriggerDisposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const { context, requeued, ...disposition } = current
    const followed = context?.filter(id => id !== ticketId)
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: [...new Set([...disposition.fanout, ticketId])],
      ...followed?.length ? { context: followed } : {} })
    const ticket = this.require(ticketId)
    const id = key('input', ticketId, 'trigger', trigger.id)
    const existing = ticket.inputs.find(input => input.id === id)
    const at = this.now()
    const input = (inputId: string): TicketInput => ({ id: inputId, kind: 'trigger', triggerId: trigger.id, at, ...(note ? { note } : {}),
      ...trigger.human ? { human: true } : {} })
    if (existing?.kind !== 'trigger') this.addInput(ticket, input(id))
    else if (note && ticket.undelivered.includes(id)) { existing.note = note; ticket.updatedAt = at; this.repo.tickets.save(ticket) }
    // A person sent it to Eval, or the ticket let it go before its worker took it up, read it for context only, or ended after
    // its worker had it, so the worker gets it again.
    else if (requeued || !current.fanout.includes(ticketId) || context?.includes(ticketId) || !liveTicket(ticket)) {
      this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'attached', at)))
    }
    // The worker has the message already, so the note comes with it again.
    else if (note) this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'note', note)))
  }
  /**
   * Ask a running worker whose latest report is `waiting` for a status report; leaves any other ticket alone.
   * @returns whether the status request input was queued.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket) || runningAssignment(ticket)?.report?.state !== 'waiting') return false
    this.addInput(ticket, { id: `status:${ticketId}:${ticket.updatedAt}`, kind: 'text', text: STATUS_REQUEST, at: this.now() })
    return true
  }
  /**
   * Stops a ticket on behalf of a human, ending any active assignments.
   * @throws UserError when the ticket is unknown.
   */
  stop(ticketId: string, reason?: string): Ticket {
    const wasLive = liveTicket(this.require(ticketId))
    this.end(ticketId, 'human', 'stopped', this.now(), reason)
    const ticket = this.require(ticketId)
    // A stop is a person's fact even when the ticket had already ended: retry releasing any environment it still holds.
    if (!wasLive && ticket.ended?.outcome === 'stopped' && this.environments()) this.endEnvironment(ticketId, { by: 'human', outcome: 'stopped' })
    return ticket
  }
  /**
   * Ends the stalled assignment of a retryable open ticket (`failed`, `blocked`, or failed input delivery) and starts a new one.
   * @throws UserError when the ticket is unknown or not retryable.
   */
  retry(ticketId: string): Ticket {
    const ticket = this.require(ticketId)
    const latest = latestAssignment(ticket)
    if (!canRetry(ticket) || !latest) throw new UserError('notRetryable')
    this.endAssignment(ticket, latest, 'retried')
    this.requeueUntaken(ticket, latest)
    const assignment = this.newAssignment(ticket)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, 'retried')
    this.options.executor.start(ticket, assignment)
    return ticket
  }
  /**
   * Drops a ticket's Subscription to a Thread its worker found unrelated, and hands back, with `reason`, the person's messages there that the ticket decides.
   * @throws UserError when the ticket is unknown, or `thread` is an origin thread, a bound `follows` thread, or not subscribed.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    const ticket = this.require(ticketId)
    if (this.source(ticket)?.threads.some(ref => threadKey(ref) === thread)) throw new UserError('sourceThread')
    if (ticket.follows?.some(item => item.thread === thread)) throw new UserError('followedThread')
    if (!this.repo.threads.get(thread)?.subscriptions.includes(ticketId)) throw new UserError('notFollowing')
    this.dropSubscriptions(thread, 'executor', ticketId, reason)
    // Its worker found the Thread is not its ticket's: it hands back, with its reason, the person's messages there it decides.
    for (const trigger of this.triggersOf(ticket)) {
      if (trigger.threads.some(ref => threadKey(ref) === thread) && this.owners(trigger).includes(ticketId)) this.handBack(ticketId, trigger, reason)
    }
  }
  /**
   * Tell each open ticket a Policy change bears on how it does, oldest first, so their deliveries queue in the order they
   * were accepted; the others are left alone.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect>): void {
    const at = this.now()
    // Iterate tickets oldest first so deliveries queue in acceptance order.
    for (const ticket of this.repo.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const effect = effects.get(ticket.id)
      // Include `at` in the input key so repeated transitions between the same policy versions still record a new input.
      if (effect) this.addInput(ticket, { id: key('input', ticket.id, 'policy', from, to, at), kind: 'policy-changed', from, to, at, effect })
    }
  }
  /**
   * Drop a Thread's Subscriptions, every ticket's or only `ticketId`'s, and say so; false when none dropped. A ticket that
   * followed the Thread follows it no more, so its close no longer ends the ticket. Each ticket keeps deciding the messages
   * it received from the Thread.
   */
  dropSubscriptions(thread: string, by: 'person' | 'executor', ticketId?: string, reason?: string): boolean {
    const current = this.repo.threads.get(thread)
    const tickets = current?.subscriptions.filter(id => ticketId === undefined || id === ticketId) ?? []
    if (!current || !tickets.length) return false
    current.subscriptions = current.subscriptions.filter(id => !tickets.includes(id))
    this.repo.threads.save(current)
    for (const id of tickets) {
      const ticket = this.repo.tickets.get(id)
      if (!ticket?.follows?.some(item => item.thread === thread)) continue
      const { follows: before, ...rest } = ticket
      const follows = before.filter(item => item.thread !== thread)
      this.repo.tickets.save(follows.length ? { ...rest, follows } : rest)
    }
    for (const id of tickets) this.emit('thread.unsubscribed', { threadKey: current.key, ticketId: id, by, ...(reason ? { reason } : {}) })
    return true
  }
  /**
   * Add an Input once (idempotently) and ask the Executor to deliver it, or to launch again a pending Assignment whose launch
   * failed once no person is waited for: a Policy change alone does not launch it again.
   */
  addInput(ticket: Ticket, input: TicketInput): void {
    if (ticket.inputs.some(existing => existing.id === input.id)) return
    ticket.inputs.push(input); ticket.updatedAt = this.now()
    // Hold back automated inputs while the worker is waiting on a person.
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket)
    if (!held) ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    if (!liveTicket(ticket) || held) return
    const running = runningAssignment(ticket), latest = latestAssignment(ticket)
    if (running) this.options.executor.deliver(ticket, running)
    else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.options.executor.start(ticket, latest)
  }
  /**
   * Resume an ended ticket under its unchanged Mandate when a person's message on one of its Threads waits for it: no Eval
   * and no Decision, since nothing new is authorized. One whose Mandate the current Policy no longer holds stays ended and
   * takes nothing (see `refuse`). While processing is paused the message waits, and the first pass after the pause resumes
   * the ticket under the Policy then. Reads the ticket afresh, so it is idempotent and leaves an already-resumed ticket alone.
   */
  wake(ticketId: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket) || ticket.ended?.by === 'human' || !ticket.undelivered.length) return
    if (this.options.workspaceBusy?.(ticketId)) return
    const policy = this.policy()
    if (policy.paused) return
    if (!policy.revalidate(ticket.mandate)) { this.refuse(ticket); return }
    // Only a human's message resumes an ended ticket; bot/CI triggers wait alongside inputs from before the ticket ended.
    const first = ticket.undelivered.map(id => ticket.inputs.find(input => input.id === id)).find(input => input?.kind === 'trigger' && input.human)
    if (first?.kind !== 'trigger') return
    const at = this.now()
    // Also retain results of tickets completed before result receipts were introduced.
    const previous = latestAssignment(ticket)
    const outcome = ticket.ended!.outcome
    if (previous && (outcome === 'completed' || outcome === 'merged' || outcome === 'dropped')) {
      ticket.result = { assignmentId: previous.id, outcome, at: ticket.ended!.at }
    }
    delete ticket.ended; ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // Prepend the resumed marker so it is delivered ahead of the waiting messages.
    const resumed: TicketInput = { id: key('input', ticket.id, 'resumed', first.triggerId), kind: 'resumed', triggerId: first.triggerId, at }
    ticket.inputs.push(resumed); ticket.undelivered.unshift(resumed.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    this.emit('ticket.resumed', { ticketId, triggerId: first.triggerId })
  }
  /** The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are `ids`. */
  private triggersOf(ticket: Ticket, ids?: readonly string[]): Trigger[] {
    return ticket.inputs.flatMap(input => input.kind === 'trigger' && (!ids || ids.includes(input.id))
      ? this.repo.triggers.get(input.triggerId) ?? [] : [])
  }
  /**
   * Whether a ticket's worker took a person's message up, by acknowledging or answering it. A message acknowledged before
   * acknowledgements were recorded on it has only the acknowledgement's message in the outbox.
   */
  private takenUp(ticket: Ticket, trigger: Trigger): boolean {
    const acked = this.repo.triggers.disposition(trigger.id)?.acked
    return acked ? acked.includes(ticket.id) : this.options.outbox.status(key('ack', trigger.id)) !== undefined
  }
  /** The person's messages among a ticket's Inputs `ids` that it decides and its worker did not take up. */
  private untaken(ticket: Ticket, ids: readonly string[]): Trigger[] {
    return this.triggersOf(ticket, ids).filter(trigger => this.owners(trigger).includes(ticket.id) && !this.takenUp(ticket, trigger))
  }
  /**
   * A ticket that ended, or cannot resume, lets go of the messages its worker never received, `waiting`, and of the person's
   * messages it decided but may not have taken up, `left`: it no longer counts as having reached them, and each of `left`
   * that no other ticket decides goes to Eval, as a person's message that reached no ticket does, unless a ticket took it
   * up, a Decision settled it, or it is the message a stop ended this ticket on.
   */
  private letGo(ticketId: string, waiting: readonly Trigger[], left: readonly Trigger[]): void {
    for (const trigger of [...waiting, ...left]) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      if (disposition?.fanout.includes(ticketId)) {
        this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: disposition.fanout.filter(id => id !== ticketId) })
      }
    }
    for (const trigger of left) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      const decision = disposition?.decisionId ? this.repo.decisions.get(disposition.decisionId) : undefined
      // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
      const stopped = decision?.kind === 'stop' && decision.ticketId === ticketId && !disposition?.handbacks?.length
      const decided = !!decision && (settled(decision) || stopped)
      if (!this.owners(trigger).length && !disposition?.acked?.length && !decided) this.queueForEval(trigger)
    }
  }
  /** An ended ticket that cannot resume takes none of the messages that waited for it (see `letGo`). */
  private refuse(ticket: Ticket): void {
    const waiting = this.triggersOf(ticket, ticket.undelivered), left = this.untaken(ticket, ticket.undelivered)
    ticket.undelivered = []
    this.repo.tickets.save(ticket)
    this.letGo(ticket.id, waiting, left)
  }
  /** Replace a ticket's running Assignment with a new one that receives `note` first, and queue it for launch. */
  restart(ticket: Ticket, running: Assignment, reason: string, note: string): void {
    this.endAssignment(ticket, running, reason)
    this.requeueUntaken(ticket, running)
    const assignment = this.newAssignment(ticket)
    const at = this.now()
    const input: TicketInput = { id: key('input', ticket.id, 'restart', assignment.id), kind: 'text', text: note, at }
    ticket.inputs.push(input); ticket.undelivered.push(input.id); ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
  }
  /**
   * Put back, ahead of what waits, the Trigger Inputs delivered to `replaced` that no step of its worker took: a cancel may
   * have dropped them, or a step that claimed them was cut off, and the new Assignment's launch takes a copy still waiting
   * in the Session out, so its delivery is the only one. An earlier end let go of what earlier Assignments left.
   */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const untaken = ticket.inputs.filter(input => input.kind === 'trigger' && input.readAt === null && input.deliveredTo === replaced.id
      && !ticket.undelivered.includes(input.id))
    ticket.undelivered.unshift(...untaken.map(input => input.id))
  }
  /**
   * End a ticket with its outcome. `at` records when the ending fact happened, such as a PR merge, and `reason` says
   * why in words, by default the outcome. The ticket lets go (see `letGo`) of the messages its worker never received, and of
   * the person's messages it decides that its worker did not read before its latest report or turn end, the report that
   * ends the ticket included (see `readBefore`), and neither acknowledged, answered nor handed back: one may have come while
   * the worker wrote the report that ends the ticket, or after its turn ended, and either way it can no longer hand it back.
   */
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at = this.now(), reason?: string): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    if (['completed', 'merged', 'closed'].includes(outcome)
      && latestAssignment(ticket)?.report?.completion === 'implementation') throw new Error('Acceptance pending: implementation is not business completion')
    // Phase 2 C: a completion must be the one the host's own acceptance confirms, never a worker's report: one
    // it cannot confirm is refused here and changes nothing, so the ticket keeps the environment for the rework
    // and a person sees the refusal's reason.
    if (outcome === 'completed' && !this.completion(ticket)) {
      throw new Error('TP environment: the ticket has not passed the acceptance this deployment requires, so it is not completed and keeps the environment for rework')
    }
    // A completion is also the work reaching the remote: uncommitted or unpushed work is not done, and the worker is told why.
    const workflow = ['completed', 'merged', 'closed'].includes(outcome) ? this.options.workflow?.(ticket) : undefined
    if (workflow) throw new Error(workflow)
    const unpublished = outcome === 'completed' ? this.options.publication?.(ticket) : undefined
    if (unpublished) throw new Error(`Completion refused: the ticket's work is not published to the remote. ${unpublished}`)
    const completed = outcome === 'completed'
    // Any ticket end (executor completion/drop/merge/close or human stop, including orchestrator_route stop)
    // releases the environment it holds (see `endEnvironment`).
    const releases = this.environments()
    if (outcome === 'completed' || outcome === 'merged' || outcome === 'closed') assertTicketValidated(ticket)
    const stopping = ticket.assignments.filter(assignment => assignment.state !== 'ended')
    const why = reason && reason !== outcome ? { reason } : {}
    const until = readUntil(ticket)
    const waiting = this.triggersOf(ticket, ticket.undelivered)
    const left = this.untaken(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger'
      && (!readBefore(input, until) || ticket.undelivered.includes(input.id)) ? [input.id] : []))
    // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
    ticket.ended = { at, by, outcome, ...why }; ticket.undelivered = []; ticket.updatedAt = this.now()
    const resultAssignment = latestAssignment(ticket)
    if (resultAssignment && (outcome === 'completed' || outcome === 'merged' || outcome === 'dropped')) {
      ticket.result = { assignmentId: resultAssignment.id, outcome, at }
    }
    delete ticket.attention; delete ticket.delivery
    // The Assignments the end stops end with it; the ticket's end says why.
    for (const assignment of stopping) { assignment.state = 'ended'; assignment.endedAt = at }
    this.repo.tickets.save(ticket)
    this.letGo(ticketId, waiting, left)
    // The host's own confirmation passed above, so a completion is released with that acceptance fact: the editor this
    // ticket started is stopped first, and a failed stop keeps the lock (see `TicketedEnvironment.end`).
    if (releases) this.endEnvironment(ticketId, { by, outcome }, completed)
    this.emit('ticket.ended', { ticketId, by, outcome, ...why })
    for (const assignment of stopping) this.options.executor.stop(ticket, assignment, reason ?? outcome)
  }
  /** The host releases the environment for a ticket that ended by itself; a failure is reported, never retried blindly. */
  private endEnvironment(ticketId: string, ended: { by: TicketEndBy; outcome: TicketOutcome }, acceptancePassed = false): void {
    const environments = this.environments()
    if (!environments?.end) return
    void environments.end(ticketId, ended, acceptancePassed).then(released => { if (released) this.resumeEnvironmentWaiter() },
      error => this.emit('ticket.handover', { ticketId, handedOver: false,
        error: `The environment release failed: ${error instanceof Error ? error.message : String(error)}` }))
  }
  /**
   * Whether a ticket's work has not finished at a close at `at`: its worker took up a person's message the ticket decides and
   * has not reported other than progress, or ended a turn, since its Session took that message into a step, or work resumed
   * after the close, whose Assignment started after it, has no ready report or Input arrived after that report; a Policy
   * change asks for no work.
   */
  private unfinished(ticket: Ticket, at: string): boolean {
    if (latestAssignment(ticket)?.report?.completion === 'implementation') return true
    const until = readUntil(ticket, false)
    const taken = this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && !readBefore(input, until) ? [input.id] : []))
      .some(trigger => this.owners(trigger).includes(ticket.id) && this.takenUp(ticket, trigger))
    const latest = latestAssignment(ticket)
    if (taken || !(Date.parse(latest?.createdAt ?? '') > Date.parse(at))) return taken
    const report = latest?.report
    const later = ticket.inputs.some(input => input.kind !== 'policy-changed' && Date.parse(input.at) > Date.parse(report?.at ?? ''))
    return report?.state !== 'ready' || ticket.undelivered.length > 0 || later
  }
  /** Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket. */
  private newAssignment(ticket: Ticket): Assignment {
    const assignment: Assignment = { id: key('assignment', ticket.id, String(ticket.assignments.length)), state: 'pending', createdAt: this.now() }
    ticket.assignments.push(assignment)
    delete ticket.delivery
    return assignment
  }
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string): void {
    assignment.state = 'ended'; assignment.endedAt = this.now(); assignment.endedReason = reason
    this.emit('assignment.ended', { ticketId: ticket.id, assignmentId: assignment.id, reason })
  }
  /**
   * Give an open ticket's Executor a fact as a note Input, such as what another ticket found; it grants nothing (see `TicketInput`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const at = this.now()
    this.addInput(ticket, { id: key('input', ticketId, 'note', at, text), kind: 'note', text, at })
    return this.require(ticketId)
  }
  /**
   * Record an orchestrator decision or push-forward within an open ticket's existing Mandate, clear any open
   * `ticket.attention` (withdrawing any unsent attention reply), and deliver the decision to wake or steer the worker.
   * Refuses ended tickets, shared-environment lock waits, terminal model failures, design-blocked launches, and already-ready tickets.
   */
  advance(ticketId: string, input: AdvanceTicketInput): AdvanceTicketResult {
    const ticket = this.require(ticketId)
    const refusal = advanceRefusalCode(ticket)
    if (refusal) throw new UserError(refusal)
    const latest = latestAssignment(ticket)
    const decisionText = input.decision.trim(), rationaleText = input.rationale.trim()
    if (!decisionText || !rationaleText) throw new UserError('advanceInvalid')
    const stage = ticketStage(ticket)
    const stageLabel = stage.stage === 'person' ? `${stage.stage}/${stage.action}`
      : stage.stage === 'working' && stage.action ? `${stage.stage}/${stage.action}` : stage.stage
    const previousAttention = ticket.attention
    const context = !previousAttention ? latest?.report?.summary?.trim() : undefined
    if (previousAttention) {
      delete ticket.attention
      this.replies.withdrawAttention(previousAttention.id)
    }
    let at = this.now()
    const reportAt = latest?.report?.at
    if (reportAt && at <= reportAt) {
      const parsed = Date.parse(reportAt)
      at = Number.isFinite(parsed) ? new Date(parsed + 1).toISOString() : `${reportAt}z`
    }
    const seq = (ticket.orchestratorDecisions?.length ?? 0) + 1
    const decisionId = key('orch-decision', ticketId, String(seq), at)
    const inputId = key('input', ticketId, 'orchestrator-decision', String(seq), at)
    const record: OrchestratorDecision = {
      id: decisionId,
      at,
      stage: stageLabel,
      ...(previousAttention ? { attentionId: previousAttention.id, question: previousAttention.question } : {}),
      ...(context ? { context: context.slice(0, 500) } : {}),
      decision: decisionText,
      rationale: rationaleText,
      inputId,
    }
    ticket.orchestratorDecisions = [...ticket.orchestratorDecisions ?? [], record]
    const ticketInput: TicketInput = {
      id: inputId,
      kind: 'orchestrator-decision',
      decision: decisionText,
      rationale: rationaleText,
      ...(previousAttention ? { question: previousAttention.question } : {}),
      at,
    }
    this.addInput(ticket, ticketInput)
    const updated = this.require(ticketId)
    const currentLatest = latestAssignment(updated)
    if (!runningAssignment(updated) && currentLatest?.state !== 'pending') {
      const assignment = this.newAssignment(updated)
      updated.updatedAt = at
      this.repo.tickets.save(updated)
      this.options.executor.start(updated, assignment)
    }
    this.emit('ticket.advanced', { ticketId, decisionId, stage: stageLabel })
    return { ticket: this.require(ticketId), decision: record, ...(previousAttention ? { resolvedAttention: previousAttention.question } : {}) }
  }
  /**
   * Subscribe an open ticket to a Thread its Executor found related, for context: see `Thread.context`.
   * @returns false when the ticket follows the Thread already.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, ref: ThreadRef): boolean {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    if (this.thread(ref).subscriptions.includes(ticketId)) return false
    this.subscribe(ticketId, ref)
    const thread = this.thread(ref)
    thread.context = [...thread.context ?? [], ticketId]
    this.repo.threads.save(thread)
    return true
  }
  /** Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs, as the ticket's own once it was for context. */
  private subscribe(ticketId: string, ref: ThreadRef): void {
    const thread = this.thread(ref)
    if (!thread.subscriptions.includes(ticketId)) { thread.subscriptions.push(ticketId); this.emit('thread.subscribed', { threadKey: thread.key, ticketId }) }
    if (thread.context?.includes(ticketId)) thread.context = thread.context.filter(id => id !== ticketId)
    this.repo.threads.save(thread)
  }
}
