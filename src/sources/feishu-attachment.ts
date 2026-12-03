/** Sends a ticket artifact via the same verified bot and threaded reply transport as host text. */
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { key, type Ticket, type Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { feishuRef } from './feishu-trigger.ts'

const path = z.string().min(1).max(4096)
export const FeishuAttachmentSchema = z.object({
  type: z.enum(['image', 'file', 'video']), path,
  cover: path.optional().describe('Workspace-relative cover path, required for video only'),
  delivery_key: z.string().trim().min(1).max(100),
}).strict().refine(input => (input.type === 'video') === (input.cover !== undefined), 'A cover is required for video only')

async function artifact(cwd: string, path: string): Promise<string> {
  const invalid = 'Use a workspace-relative attachment path without parent traversal'
  if (isAbsolute(path) || /^[a-z]:/i.test(path) || path.startsWith('\\') || path.split(/[/\\]/).includes('..')) throw new Error(invalid)
  const file = await realpath(resolve(cwd, path))
  const child = relative(cwd, file)
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error(invalid)
  if (!(await stat(file)).isFile()) throw new Error('Attachment must be a regular file')
  // An explicit ./ prefix also prevents the CLI interpreting a filename as a file key or URL.
  return `./${child.split(sep).join('/')}`
}

export async function sendFeishuAttachment(commands: Commands, ticket: Ticket, origin: Trigger,
  input: z.infer<typeof FeishuAttachmentSchema>): Promise<{ message_id: string }> {
  const ref = feishuRef(origin)
  if (!origin.human || origin.id !== ticket.origin.triggerId || !ref || !/^om_[a-zA-Z0-9_-]+$/.test(ref.messageId)) {
    throw new Error('No original human Feishu message for this ticket')
  }
  if (!ticket.execution?.directory) throw new Error('No ticket workspace for the attachment')
  const cwd = await realpath(ticket.execution.directory)
  const media = [`--${input.type}`, await artifact(cwd, input.path)]
  if (input.cover !== undefined) media.push('--video-cover', await artifact(cwd, input.cover))
  const reply = await commands.lark(['im', '+messages-reply', '--message-id', ref.messageId, '--reply-in-thread',
    '--idempotency-key', key('feishu-attachment', ticket.id, ref.messageId, input.delivery_key), ...media], cwd)
  return z.object({ message_id: z.string().regex(/^om_[a-zA-Z0-9_-]+$/) }).parse(reply)
}
