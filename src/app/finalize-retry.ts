/** Management-only recovery of an existing completion cleanup; never resumes or rewrites the ticket. */
import { UserError, type Ticket } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { EffectPayloads, Effects } from './effects.ts'
import { dirtyWorkspaceMessage, inspectWorktreeDirty } from './publication.ts'
import type { Store } from './store.ts'

export interface FinalizeRetryOptions {
  readonly discardUncommitted?: boolean
}
export interface FinalizeRetryHost {
  readonly store: Pick<Store, 'atomic' | 'tickets' | 'settings'> & Partial<Pick<Store, 'db'>>
  readonly effects: Pick<Effects, 'pending' | 'enqueue'>
  readonly executor: Pick<DshExecutor, 'workspaceBusy'>
  readonly mounted: Pick<Machine, 'workspaceMode'>
}
export function canFinalizeTicket(ticket: Ticket | undefined, endedAt: string, confirmed?: boolean): boolean {
  const ended = ticket?.ended
  if (!ended || ended.at !== endedAt) return false
  if (ended.outcome === 'completed') return true
  if (ended.outcome === 'stopped') return ended.by === 'human' || !!confirmed
  return ended.outcome === 'dropped' && !!confirmed
}
function pendingFinalize(store: FinalizeRetryHost['store'], id: string): EffectPayloads['finalize'] | undefined {
  const row = store.db?.prepare("SELECT value FROM effect WHERE kind = 'finalize' AND key = ?").get(id) as { value?: unknown } | undefined
  if (typeof row?.value !== 'string') return undefined
  try { return JSON.parse(row.value) as EffectPayloads['finalize'] } catch { return undefined }
}
function refuse(message: string): never {
  const error = new UserError('notRetryable')
  error.message = message
  throw error
}
/**
 * Finalize commands are snapshotted at ticket end: correcting settings does not repair queued payloads.
 * Refresh only an existing pending effect, retaining its completion identity and Effects' generation protection.
 * Do not stat the directory for existence: the finalizer's already-gone case is idempotent, and its script still owns safety checks.
 * Dirty worktrees require explicit human confirmation (`discardUncommitted: true`) after reminding the person.
 */
export function retryFinalize(runtime: FinalizeRetryHost, id: string, options?: FinalizeRetryOptions): { retried: true } {
  return runtime.store.atomic(() => {
    const ticket = runtime.store.tickets.get(id)
    if (!ticket) throw new UserError('unknownTicket')
    if (runtime.mounted.workspaceMode === 'source') refuse('Workspace finalization is disabled in source workspace mode')
    const existing = pendingFinalize(runtime.store, id)
    if (!ticket.ended || !canFinalizeTicket(ticket, ticket.ended.at, existing?.confirmed)) {
      refuse('Only a completed or human-confirmed stopped/dropped ticket can retry workspace finalization')
    }
    if (!runtime.effects.pending('finalize', id)) refuse('No pending workspace finalization to retry')
    if (!ticket.execution?.directory.trim()) refuse('The completed ticket has no workspace directory')
    const command = runtime.store.settings().executor.finalize.trim()
    if (!command) refuse('The current executor.finalize command is empty')
    if (runtime.executor.workspaceBusy(id)) refuse('Workspace finalization is currently running')
    const dirty = inspectWorktreeDirty(ticket.execution.directory)
    if (dirty.dirty && !options?.discardUncommitted) {
      refuse(`Workspace has uncommitted changes (${dirtyWorkspaceMessage(dirty)}). Remind the person and obtain explicit confirmation before reclaiming with discardUncommitted=true.`)
    }
    const discard = dirty.dirty && !!options?.discardUncommitted
    runtime.effects.enqueue('finalize', id, {
      ticketId: id, endedAt: ticket.ended.at, command,
      ...(existing?.confirmed || discard ? { confirmed: true as const } : {}),
      ...(discard ? { discardUncommitted: true as const } : {}),
    })
    return { retried: true }
  })
}
