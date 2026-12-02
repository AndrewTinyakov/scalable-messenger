import type { Message } from '../../entities/message/model'
import {
  isDateTime,
  isId,
  isRecord,
  isSendRejectionReason,
  isSequence,
  isStreamId,
} from '../lib/validation'
import { decodeMessage } from './decode'
import { EventType, FrameType, type ChatKind } from './generated/socket-vocabulary'

export type { ChatKind } from './generated/socket-vocabulary'

export function userRoom(userId: string): string {
  return `user:${userId}`
}
export function groupRoom(chatId: string): string {
  return `group:${chatId}`
}

const LATEST_CHANNEL = /^([a-z]{1,32}):([0-7][0-9A-HJKMNP-TV-Z]{25}):latest$/
export const LATEST_WINDOW_MS = 1000

export function latestChannel(chatId: string): string {
  return `group:${chatId}:latest`
}

export function latestChannelChat(channel: string): string | null {
  const match = LATEST_CHANNEL.exec(channel)
  return match && match[1] === 'group' ? match[2] : null
}

export type RecoveryFrame =
  | { type: typeof FrameType.DISMISSED; version: 1; chatId: string; sequence: string }
  | {
      type: typeof FrameType.APPLIED
      version: 1
      chatId: string
      sequence: string
      epoch?: string
      streamId?: string
    }

type SendFrame = {
  type: typeof FrameType.SEND
  version: 1
  requestId: string
  body: string
  replyToMessageId?: string
  forwardFromChatId?: string
  forwardFromMessageId?: string
} & ({ chatId: string; recipientId?: never } | { recipientId: string; chatId?: never })

export const SEND_BATCH_PROTOCOL = 'messenger-send-batch.v1'
export const COMMAND_ERRORS_OFFER = 'messenger-command-errors.v1'
const FRAME_TYPES: readonly unknown[] = Object.values(FrameType)

type SendBatchItem = {
  requestId: string
  body: string
  replyToMessageId?: string
  forwardFromChatId?: string
  forwardFromMessageId?: string
}

type SendBatchFrame = {
  type: typeof FrameType.SEND_BATCH
  version: 1
  items: SendBatchItem[]
} & ({ chatId: string; recipientId?: never } | { recipientId: string; chatId?: never })

type Subscription = {
  chatId: string
  kind: ChatKind
  epoch?: string
  streamId?: string
  lastAppliedSequence?: string
}

export const LAST_SEEN_BUCKETS = ['recently', 'within_week', 'within_month', 'long_ago'] as const
export type LastSeenBucket = (typeof LAST_SEEN_BUCKETS)[number]
export type PresenceStatus = {
  userId: string
  online: boolean
  lastSeenAt?: string
  lastSeen?: LastSeenBucket
}
export type PresenceConfig = {
  idleAfterHiddenMs: number
  idleAfterInputMs: number
  releaseAfterHiddenMs: number
}
export type OutgoingSocketFrame =
  | {
      type: typeof FrameType.WATCH
      version: 1
      requestId?: string
      mode: 'latest'
      window: number
      channels: string[]
    }
  | { type: 'watch_presence'; version: 1; reset?: boolean; add?: string[]; remove?: string[] }
  | { type: 'watch_online_count'; version: 1; chatId?: string }
  | { type: 'activity'; version: 1; active: boolean; visible: boolean }
  | SendFrame
  | SendBatchFrame
  | RecoveryFrame
  | { type: typeof FrameType.SUBSCRIBE_MANY; version: 1; subscriptions: Subscription[] }
  | { type: typeof FrameType.UNSUBSCRIBE; version: 1; chatId: string }
  | { type: typeof FrameType.RECEIVED_MESSAGE; version: 1; chatId: string; sequence: string }

export function sendSocketFrame(socket: WebSocket, frame: OutgoingSocketFrame): void {
  const data = JSON.stringify(frame)
  if (socket.bufferedAmount + new TextEncoder().encode(data).byteLength > 1024 * 1024) {
    socket.close(4009, 'Outgoing queue is full')
    throw new Error('Connection is busy. Try again.')
  }
  socket.send(data)
}

type LiveEvent = { eventId: string; room: string; epoch: string; streamId: string }
export type EventCounters = { seq?: string; memberSeq?: string; userSeq?: string }

type MessageFields = Omit<Message, 'id'> & { messageId: string }
export type ActivityMessage = {
  messageId: string
  senderId: string
  senderUsername: string
  createdAt: string
  preview: string
}
const activityMessageFields = [
  'messageId',
  'senderId',
  'senderUsername',
  'createdAt',
  'preview',
] as const
const USERNAME = /^[a-z0-9_]{3,40}$/
export type LatestItem = { channel: string; skipped: number } & (
  { data: Record<string, unknown>; stale?: never } | { stale: true; data?: never }
)
export type ChatActivity = { chatId: string; sequence: string; message?: ActivityMessage }
export type SocketEvent = { version: 1 } & (
  | { type: typeof EventType.LATEST; items: LatestItem[] }
  | { type: typeof EventType.UNSUBSCRIBED; channel: string; reason: 'revoked' | 'closed' }
  | ({
      type: 'history_changed'
      chatId: string
      sequence: string
    } & EventCounters &
      LiveEvent)
  | ({ type: 'message_changed'; seq: string } & MessageFields & LiveEvent)
  | ({
      type: 'chat_deleted' | 'reads_changed' | 'chat_preferences_changed' | 'pins_changed'
      chatId: string
    } & EventCounters &
      LiveEvent)
  | { type: 'presence'; statuses: PresenceStatus[]; unavailable?: string[] }
  | { type: 'online_count'; chatId: string; online: number; members: number }
  | ({ type: 'presence_config' } & PresenceConfig)
  | { type: typeof EventType.QUEUED; requestId: string; chatId?: string; recipientId?: string }
  | { type: typeof EventType.SUBSCRIBED; chatId: string; room: string }
  | ({
      type: typeof EventType.CHAT_CREATED
      chatId: string
      requestId?: string
      userSeq: string
    } & LiveEvent)
  | ({
      type: typeof EventType.MESSAGE_SAVED
      chatId: string
      requestId: string
      messageId: string
      sequence: string
      senderId: string
      body: string
      createdAt: string
      messageVersion?: string
      replyToMessageId?: string | null
      replySenderId?: string | null
      replyBody?: string | null
      replyDeleted?: boolean | null
      replyVersion?: string | null
      forwardedFromUserId?: string
    } & LiveEvent)
  | ({
      type: typeof EventType.SEND_REJECTED
      requestId: string
      chatId?: string
      recipientId?: string
      reason: string
    } & LiveEvent)
  | { type: typeof EventType.ERROR; requestId?: string; code: string; command?: FrameType }
  | { type: typeof EventType.RECOVERY_FAILED; chatId: string; room?: string }
  | { type: typeof EventType.SUBSCRIPTION_EXPIRED; chatId: string }
  | ({
      type: typeof EventType.MEMBER_REMOVED
      chatId: string
      memberId: string
    } & EventCounters &
      LiveEvent)
  | ({ type: typeof EventType.MEMBERSHIP_CHANGED; chatId: string; seq: string } & LiveEvent)
)

const liveFields = ['eventId', 'room', 'epoch', 'streamId']
const messageFields = [
  'chatId',
  'messageId',
  'sequence',
  'senderId',
  'body',
  'createdAt',
  'messageVersion',
  'editedAt',
  'deletedAt',
  'replyToMessageId',
  'replySenderId',
  'replyBody',
  'replyDeleted',
  'replyVersion',
]
const eventFields = {
  [EventType.LATEST]: ['items'],
  [EventType.UNSUBSCRIBED]: ['channel', 'reason'],
  history_changed: [...liveFields, 'chatId', 'sequence', 'seq', 'memberSeq'],
  message_changed: [...liveFields, ...messageFields, 'seq'],
  chat_deleted: [...liveFields, 'chatId', 'seq'],
  reads_changed: [...liveFields, 'chatId', 'memberSeq'],
  chat_preferences_changed: [...liveFields, 'chatId', 'memberSeq', 'userSeq'],
  pins_changed: [...liveFields, 'chatId', 'seq', 'memberSeq'],
  presence: ['statuses', 'unavailable'],
  online_count: ['chatId', 'online', 'members'],
  presence_config: ['idleAfterHiddenMs', 'idleAfterInputMs', 'releaseAfterHiddenMs'],
  [EventType.QUEUED]: ['requestId', 'chatId', 'recipientId'],
  [EventType.SUBSCRIBED]: ['chatId', 'room'],
  [EventType.CHAT_CREATED]: [...liveFields, 'chatId', 'requestId', 'userSeq'],
  [EventType.MESSAGE_SAVED]: [
    ...liveFields,
    'chatId',
    'requestId',
    'messageId',
    'sequence',
    'senderId',
    'body',
    'createdAt',
    ...messageFields.filter((key) => key !== 'editedAt' && key !== 'deletedAt'),
    'forwardedFromUserId',
  ],
  [EventType.SEND_REJECTED]: [...liveFields, 'requestId', 'chatId', 'recipientId', 'reason'],
  [EventType.ERROR]: ['requestId', 'code', 'command'],
  [EventType.RECOVERY_FAILED]: ['chatId', 'room'],
  [EventType.SUBSCRIPTION_EXPIRED]: ['chatId'],
  [EventType.MEMBER_REMOVED]: [...liveFields, 'chatId', 'memberId', 'seq', 'userSeq'],
  [EventType.MEMBERSHIP_CHANGED]: [...liveFields, 'chatId', 'seq'],
} satisfies Record<SocketEvent['type'], readonly string[]>

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPresenceStatus(status: unknown): boolean {
  if (!isRecord(status) || !isId(status.userId) || typeof status.online !== 'boolean') return false
  if (
    Object.keys(status).some((key) => !['userId', 'online', 'lastSeenAt', 'lastSeen'].includes(key))
  )
    return false
  if ('lastSeenAt' in status && 'lastSeen' in status) return false
  if ('lastSeenAt' in status && !isDateTime(status.lastSeenAt)) return false
  return !('lastSeen' in status) || LAST_SEEN_BUCKETS.includes(status.lastSeen as LastSeenBucket)
}

function isRoom(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ((value.startsWith('user:') && isId(value.slice(5))) ||
      (value.startsWith('group:') && isId(value.slice(6))))
  )
}

function isLatestItem(item: unknown): boolean {
  return (
    isRecord(item) &&
    Object.keys(item).length === 3 &&
    typeof item.channel === 'string' &&
    LATEST_CHANNEL.test(item.channel) &&
    (isRecord(item.data) || item.stale === true) &&
    isCount(item.skipped)
  )
}

export function decodeChatActivity(
  chatId: string,
  data: Record<string, unknown>,
): ChatActivity | null {
  const allowed = ['chatId', 'sequence', ...activityMessageFields]
  if (Object.keys(data).some((key) => !allowed.includes(key))) return null
  if (data.chatId !== chatId || !isSequence(data.sequence) || data.sequence === '0') return null
  const present = activityMessageFields.filter((key) => key in data).length
  if (present === 0) return { chatId, sequence: data.sequence as string }
  if (
    present !== activityMessageFields.length ||
    !isId(data.messageId) ||
    !isId(data.senderId) ||
    typeof data.senderUsername !== 'string' ||
    !USERNAME.test(data.senderUsername) ||
    !isDateTime(data.createdAt) ||
    typeof data.preview !== 'string' ||
    data.preview.length === 0 ||
    [...data.preview].length > 160
  )
    return null
  return {
    chatId,
    sequence: data.sequence as string,
    message: {
      messageId: data.messageId as string,
      senderId: data.senderId as string,
      senderUsername: data.senderUsername,
      createdAt: data.createdAt as string,
      preview: data.preview,
    },
  }
}

export function decodeSocketEvent(data: unknown): SocketEvent | null {
  if (typeof data !== 'string' || data.length > 65536) return null
  let frame: unknown
  try {
    frame = JSON.parse(data)
  } catch {
    return null
  }
  if (!isRecord(frame) || frame.version !== 1) return null
  if (typeof frame.type !== 'string' || !Object.hasOwn(eventFields, frame.type)) return null
  const fields = eventFields[frame.type as SocketEvent['type']]
  if (
    Object.keys(frame).some((key) => key !== 'type' && key !== 'version' && !fields.includes(key))
  )
    return null
  for (const key of [
    'chatId',
    'recipientId',
    'requestId',
    'messageId',
    'senderId',
    'memberId',
    'eventId',
    'forwardedFromUserId',
  ]) {
    if (key in frame && !isId(frame[key])) return null
  }
  if ('room' in frame && !isRoom(frame.room)) return null
  const live =
    isId(frame.eventId) &&
    isRoom(frame.room) &&
    typeof frame.epoch === 'string' &&
    frame.epoch.length > 0 &&
    isStreamId(frame.streamId)
  let valid = false
  switch (frame.type) {
    case 'history_changed':
      valid = live && isId(frame.chatId) && isSequence(frame.sequence)
      break
    case EventType.LATEST:
      valid =
        Array.isArray(frame.items) &&
        frame.items.length > 0 &&
        frame.items.length <= 100 &&
        frame.items.every(isLatestItem) &&
        new Set(frame.items.map((item) => (item as LatestItem).channel)).size === frame.items.length
      break
    case EventType.UNSUBSCRIBED:
      valid =
        typeof frame.channel === 'string' &&
        LATEST_CHANNEL.test(frame.channel) &&
        (frame.reason === 'revoked' || frame.reason === 'closed')
      break
    case 'presence':
      valid =
        Array.isArray(frame.statuses) &&
        frame.statuses.length <= 500 &&
        frame.statuses.every(isPresenceStatus) &&
        new Set(frame.statuses.map((status) => (status as PresenceStatus).userId)).size ===
          frame.statuses.length &&
        (!('unavailable' in frame) ||
          (Array.isArray(frame.unavailable) &&
            frame.unavailable.length <= 500 &&
            frame.unavailable.every(isId) &&
            new Set(frame.unavailable).size === frame.unavailable.length))
      break
    case 'online_count':
      valid =
        isId(frame.chatId) &&
        isCount(frame.online) &&
        isCount(frame.members) &&
        (frame.members as number) >= 1 &&
        (frame.members as number) <= 200 &&
        (frame.online as number) <= (frame.members as number)
      break
    case 'presence_config':
      valid =
        isCount(frame.idleAfterHiddenMs) &&
        isCount(frame.idleAfterInputMs) &&
        isCount(frame.releaseAfterHiddenMs) &&
        (frame.idleAfterHiddenMs as number) <= 3_600_000 &&
        (frame.idleAfterInputMs as number) >= 1000 &&
        (frame.idleAfterInputMs as number) <= 3_600_000 &&
        (frame.releaseAfterHiddenMs as number) >= 1000 &&
        (frame.releaseAfterHiddenMs as number) <= 86_400_000
      break
    case 'chat_deleted':
    case 'reads_changed':
      valid = live && isId(frame.chatId)
      break
    case 'chat_preferences_changed':
      valid = live && isId(frame.chatId) && String(frame.room).startsWith('user:')
      break
    case 'pins_changed':
      valid =
        live &&
        isId(frame.chatId) &&
        (String(frame.room).startsWith('user:') || frame.room === groupRoom(frame.chatId))
      break
    case 'message_changed':
      if (
        !live ||
        !isId(frame.messageId) ||
        !isSequence(frame.seq) ||
        frame.seq === '0' ||
        !isSequence(frame.messageVersion) ||
        frame.messageVersion === '0'
      )
        break
      try {
        decodeMessage(
          Object.fromEntries([
            ['id', frame.messageId],
            ...messageFields
              .filter((key) => key !== 'messageId' && key in frame)
              .map((key) => [key, frame[key]]),
          ]),
          String(frame.chatId),
        )
        valid = messageFields.every((key) => !(key in frame) || frame[key] != null)
      } catch {
        valid = false
      }
      break
    case EventType.QUEUED:
      valid = isId(frame.requestId) && isId(frame.chatId) !== isId(frame.recipientId)
      break
    case EventType.SUBSCRIBED:
      valid = isId(frame.chatId) && isRoom(frame.room)
      break
    case EventType.CHAT_CREATED:
      valid =
        live &&
        isId(frame.chatId) &&
        typeof frame.room === 'string' &&
        frame.room.startsWith('user:')
      break
    case EventType.MEMBER_REMOVED:
      valid =
        live &&
        isId(frame.chatId) &&
        isId(frame.memberId) &&
        (frame.room === userRoom(frame.memberId) || frame.room === groupRoom(frame.chatId))
      break
    case EventType.MEMBERSHIP_CHANGED:
      valid = live && isId(frame.chatId) && frame.room === groupRoom(frame.chatId)
      break
    case EventType.MESSAGE_SAVED:
      try {
        decodeMessage(
          Object.fromEntries([
            ['id', frame.messageId],
            ...messageFields
              .filter((key) => key !== 'messageId' && key in frame)
              .map((key) => [key, frame[key]]),
          ]),
          String(frame.chatId),
        )
        valid =
          live &&
          isId(frame.requestId) &&
          messageFields.every((key) => !(key in frame) || frame[key] != null)
      } catch {
        valid = false
      }
      break
    case EventType.SEND_REJECTED:
      valid =
        live &&
        isId(frame.requestId) &&
        isId(frame.chatId) !== isId(frame.recipientId) &&
        isSendRejectionReason(frame.reason)
      break
    case EventType.ERROR:
      valid =
        typeof frame.code === 'string' &&
        frame.code.length > 0 &&
        (!('command' in frame) || FRAME_TYPES.includes(frame.command as FrameType))
      break
    case EventType.RECOVERY_FAILED:
    case EventType.SUBSCRIPTION_EXPIRED:
      valid = isId(frame.chatId)
      break
  }
  return valid && countersValid(frame) ? (frame as SocketEvent) : null
}

const counterRules: Partial<
  Record<string, (has: (key: keyof EventCounters) => boolean) => boolean>
> = {
  history_changed: (has) => !has('userSeq'),
  message_changed: (has) => has('seq') && !has('memberSeq') && !has('userSeq'),
  [EventType.MEMBERSHIP_CHANGED]: (has) => has('seq') && !has('memberSeq') && !has('userSeq'),
  chat_deleted: (has) => has('seq') && !has('memberSeq') && !has('userSeq'),
  pins_changed: (has) => has('seq') !== has('memberSeq') && !has('userSeq'),
  chat_preferences_changed: (has) => !has('seq') && has('memberSeq') !== has('userSeq'),
  reads_changed: (has) => !has('seq') && !has('userSeq'),
  [EventType.CHAT_CREATED]: (has) => has('userSeq') && !has('seq') && !has('memberSeq'),
  [EventType.MEMBER_REMOVED]: (has) => !has('memberSeq') && has('seq') !== has('userSeq'),
}

function countersValid(frame: Record<string, unknown>): boolean {
  const keys = ['seq', 'memberSeq', 'userSeq'] as const
  if (keys.some((key) => key in frame && (!isSequence(frame[key]) || frame[key] === '0')))
    return false
  if (frame.memberSeq !== undefined && !String(frame.room).startsWith('user:')) return false
  if (
    frame.type === EventType.MEMBER_REMOVED &&
    (frame.seq !== undefined) !== String(frame.room).startsWith('group:')
  )
    return false
  const rule = counterRules[String(frame.type)]
  return rule ? rule((key) => key in frame) : true
}
