/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID, ticket analysis records, and Eval timeout recovery/notice state. */
  runtime: { masterId: record<string>('master-id'),
    ticketAnalysis: family<{ input: import('./app/ticket-analysis.ts').TicketAnalysisInput; result: import('./app/ticket-analysis.ts').TicketAnalysisResult; finishedAt: string }, [ticket: string]>('ticket-analysis:'),
    evalTimeoutRecovery: family<{ attempts: number; lastAt: string }, [trigger: string]>('eval-timeout-recovery:'),
    evalTimeoutNotice: family<string, [thread: string]>('eval-timeout-notice:'),
    lockReleaseRelay: family<string, [ticket: string]>('lock-release-relay:') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:'),
    /** A ticket that started outside Feishu, mirrored into a Feishu topic: the topic's root message, by ticket and by message. */
    mirror: family<FeishuMirror, [ticket: string]>('feishu-mirror:'),
    mirrorRoot: family<FeishuMirror, [message: string]>('feishu-mirror-root:'),
    /** Per-ticket dedicated Feishu topic binding (1-to-1 between ticket and topic root message) to prevent cross-topic replies. */
    topic: family<FeishuTopic, [ticket: string]>('feishu-topic:'),
    topicRoot: family<FeishuTopic, [message: string]>('feishu-topic-root:'),
    /** Outbound Feishu bot message ID → ticket ID mapping for quote-reply unicast routing and ended-ticket resume. */
    messageTicket: family<string, [message: string]>('feishu-msg-ticket:'),
    /** Per-ticket state for periodic long-task progress sync messages sent to Feishu. */
    progressSync: family<FeishuProgressSyncState, [ticket: string]>('feishu-progress-sync:') },
  /**
   * WeCom intelligent-bot Source: the chats seen (`true` for direct messages); the `req_id` of each message it replies to,
   * which the long connection keeps for 48 hours and a retried send reuses as its idempotency key; and, per chat, the
   * message whose conversation later messages are filed under, so one chat topic holds one ticket's follow-ups.
   */
  wecom: { chats: record<Record<string, boolean>>('wecom-chats'), reply: family<string, [message: string]>('wecom-reply:'),
    root: family<string, [chat: string]>('wecom-root:') },
}
/** Where a ticket's Feishu topic is: its root message, and the ticket's own Thread that replies in the topic are rewritten to. */
export interface FeishuMirror { ticketId: string; chatId: string; messageId: string; direct: boolean; thread: { source: string; id: string } }
/** Dedicated Feishu topic bound 1-to-1 to a ticket: all outbound Feishu replies for `ticketId` stay inside `messageId`'s topic. */
export interface FeishuTopic { ticketId: string; chatId: string; messageId: string; direct: boolean }
/** Per-ticket state for periodic Feishu intermediate progress synchronization. */
export interface FeishuProgressSyncState {
  assignmentId: string
  lastSentAt: number
  syncCount: number
  lastReceiptIds?: string[]
  lastFingerprint?: string
  unchangedStreak?: number
}
