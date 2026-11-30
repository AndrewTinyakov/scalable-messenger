import type { Chat, ChatSummary } from '../../entities/chat/model'
import type { SnapshotMetadata } from '../../entities/message/historySnapshot'
import type { Session, User } from '../../entities/session/model'
import { isDateTime, isId, isRecord, isSendRejectionReason, isSequence } from '../lib/validation'
import type { components } from './generated/schema'
import { ChatKind } from './generated/socket-vocabulary'
import { decodeSnapshot, snapshotFields } from './snapshotDecode'

function invalid(): never {
  throw new Error('Invalid response from server')
}

function fields(
  value: unknown,
  required: string[],
  optional: string[] = [],
): asserts value is Record<string, unknown> {
  if (
    !isRecord(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    invalid()
}

function optionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string'
}

export function decodeUser(value: unknown): User {
  fields(value, ['id', 'username'])
  if (
    !isId(value.id) ||
    typeof value.username !== 'string' ||
    !value.username ||
    value.username.length > 40
  )
    invalid()
  return value as User
}

export function decodeSession(value: unknown): Session {
  fields(value, ['user', 'deviceId'])
  if (typeof value.deviceId !== 'string' || !value.deviceId || value.deviceId.length > 64) invalid()
  decodeUser(value.user)
  return value as Session
}

export function decodeSessionStatus(value: unknown): components['schemas']['SessionResponse'] {
  fields(value, ['userId', 'username', 'deviceId'])
  if (
    !isId(value.userId) ||
    typeof value.username !== 'string' ||
    !value.username ||
    value.username.length > 40 ||
    typeof value.deviceId !== 'string' ||
    !value.deviceId ||
    value.deviceId.length > 64
  )
    invalid()
  return value as components['schemas']['SessionResponse']
}

export function decodeTicket(value: unknown): components['schemas']['WsTicketResponse'] {
  fields(value, ['token', 'expiresAt'])
  if (
    typeof value.token !== 'string' ||
    value.token.length > 4096 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.token) ||
    typeof value.expiresAt !== 'number' ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= 0
  )
    invalid()
  return value as components['schemas']['WsTicketResponse']
}

export function decodeUsers(value: unknown): User[] {
  if (!Array.isArray(value)) invalid()
  return value.map(decodeUser)
}

export function decodeChat(value: unknown): Chat {
  fields(
    value,
    ['id', 'kind', 'members', 'memberCount', 'lastSequence'],
    [
      'name',
      'ownerId',
      'lastMessage',
      'unreadCount',
      'unreadCountCapped',
      'activityAt',
      'pinnedRank',
      'mutedUntil',
      'mutedForever',
      'markedUnread',
    ],
  )
  if (
    !isId(value.id) ||
    (value.kind !== ChatKind.DIRECT && value.kind !== ChatKind.GROUP) ||
    !optionalString(value.name) ||
    (value.ownerId != null && !isId(value.ownerId)) ||
    !Array.isArray(value.members) ||
    typeof value.memberCount !== 'number' ||
    !Number.isSafeInteger(value.memberCount) ||
    value.memberCount < 1 ||
    !isSequence(value.lastSequence)
  )
    invalid()
  if (value.activityAt != null && !isDateTime(value.activityAt)) invalid()
  if (
    value.unreadCount !== undefined &&
    (typeof value.unreadCount !== 'number' ||
      !Number.isInteger(value.unreadCount) ||
      value.unreadCount < 0 ||
      value.unreadCount > 256)
  )
    invalid()
  if (value.unreadCountCapped !== undefined && typeof value.unreadCountCapped !== 'boolean')
    invalid()
  decodePreferenceFields(value)
  if (value.lastMessage != null) decodeLastMessage(value.lastMessage)
  value.members.forEach(decodeUser)
  return { unreadCount: 0, unreadCountCapped: false, ...value } as Chat
}

function decodeLastMessage(message: unknown): void {
  fields(message, [
    'id',
    'sequence',
    'senderId',
    'senderUsername',
    'createdAt',
    'bodyPreview',
    'deleted',
  ])
  if (
    !isId(message.id) ||
    !isSequence(message.sequence) ||
    message.sequence === '0' ||
    !isId(message.senderId) ||
    typeof message.senderUsername !== 'string' ||
    !message.senderUsername ||
    message.senderUsername.length > 40 ||
    !isDateTime(message.createdAt) ||
    typeof message.bodyPreview !== 'string' ||
    [...message.bodyPreview].length > 160 ||
    typeof message.deleted !== 'boolean' ||
    (message.deleted && message.bodyPreview !== '') ||
    (!message.deleted && message.bodyPreview === '')
  )
    invalid()
}

export function decodeChatSummaries(value: unknown, requested: string[]): ChatSummary[] {
  fields(value, ['summaries'])
  if (!Array.isArray(value.summaries) || value.summaries.length > requested.length) invalid()
  const seen = new Set<string>()
  for (const summary of value.summaries) {
    fields(
      summary,
      [
        'id',
        'lastSequence',
        'lastMessage',
        'unreadCount',
        'unreadCountCapped',
        'mutedForever',
        'markedUnread',
      ],
      ['activityAt', 'pinnedRank', 'mutedUntil'],
    )
    if (
      !isId(summary.id) ||
      !requested.includes(summary.id) ||
      seen.has(summary.id) ||
      !isSequence(summary.lastSequence) ||
      typeof summary.unreadCount !== 'number' ||
      !Number.isInteger(summary.unreadCount) ||
      summary.unreadCount < 0 ||
      summary.unreadCount > 256 ||
      typeof summary.unreadCountCapped !== 'boolean' ||
      (summary.activityAt != null && !isDateTime(summary.activityAt))
    )
      invalid()
    seen.add(summary.id)
    decodePreferenceFields(summary)
    if (summary.lastMessage !== null) decodeLastMessage(summary.lastMessage)
  }
  return value.summaries as ChatSummary[]
}

function decodePreferenceFields(value: Record<string, unknown>): void {
  if (
    value.pinnedRank != null &&
    (typeof value.pinnedRank !== 'number' ||
      !Number.isInteger(value.pinnedRank) ||
      value.pinnedRank < 1 ||
      value.pinnedRank > 10)
  )
    invalid()
  if (value.mutedUntil != null && !isDateTime(value.mutedUntil)) invalid()
  for (const key of ['mutedForever', 'markedUnread'])
    if (value[key] !== undefined && typeof value[key] !== 'boolean') invalid()
  if (value.mutedForever === true && value.mutedUntil != null) invalid()
}

export function decodeChatPreferences(
  value: unknown,
  chatId: string,
): components['schemas']['ChatPreferencesResponse'] {
  fields(value, ['chatId', 'pinnedRank', 'mutedUntil', 'mutedForever', 'markedUnread'])
  if (value.chatId !== chatId) invalid()
  decodePreferenceFields(value)
  return value as components['schemas']['ChatPreferencesResponse']
}

export function decodePinnedChats(value: unknown): string[] {
  fields(value, ['chatIds'])
  if (
    !Array.isArray(value.chatIds) ||
    value.chatIds.length > 10 ||
    !value.chatIds.every(isId) ||
    new Set(value.chatIds).size !== value.chatIds.length
  )
    invalid()
  return value.chatIds as string[]
}

export function decodeGroupMembers(
  value: unknown,
): components['schemas']['GroupMemberPageResponse'] {
  fields(value, ['members', 'nextCursor'])
  if (!Array.isArray(value.members) || (value.nextCursor != null && !isId(value.nextCursor)))
    invalid()
  value.members.forEach(decodeUser)
  return value as components['schemas']['GroupMemberPageResponse']
}

export function decodeChats(value: unknown): { chats: Chat[]; nextCursor: string | null } {
  fields(value, ['chats'], ['nextCursor'])
  if (
    !Array.isArray(value.chats) ||
    (value.nextCursor != null &&
      (typeof value.nextCursor !== 'string' ||
        value.nextCursor.length > 256 ||
        !/^[A-Za-z0-9_-]+$/.test(value.nextCursor)))
  )
    invalid()
  return {
    chats: value.chats.map(decodeChat),
    nextCursor: typeof value.nextCursor === 'string' ? value.nextCursor : null,
  }
}

export function decodeDirectChat(
  value: unknown,
  recipientId: string,
  userId: string,
): components['schemas']['DirectChatResponse'] {
  fields(value, ['recipient', 'chat'])
  const recipient = decodeUser(value.recipient)
  if (recipient.id !== recipientId || recipient.id === userId) invalid()
  if (value.chat !== null) {
    const chat = decodeChat(value.chat)
    if (
      chat.kind !== ChatKind.DIRECT ||
      !chat.members.some((member) => member.id === recipientId) ||
      !chat.members.some((member) => member.id === userId)
    )
      invalid()
  }
  return value as components['schemas']['DirectChatResponse']
}

export function decodeMessage(
  value: unknown,
  chatId: string,
): components['schemas']['MessageResponse'] {
  fields(
    value,
    ['id', 'chatId', 'sequence', 'senderId', 'body', 'createdAt'],
    [
      'messageVersion',
      'editedAt',
      'deletedAt',
      'replyToMessageId',
      'replySenderId',
      'replyBody',
      'replyDeleted',
      'replyVersion',
      'forwardedFromUserId',
    ],
  )
  if (value.forwardedFromUserId != null && !isId(value.forwardedFromUserId)) invalid()
  if (
    !isId(value.id) ||
    value.chatId !== chatId ||
    !isSequence(value.sequence) ||
    value.sequence === '0' ||
    !isId(value.senderId) ||
    typeof value.body !== 'string' ||
    (!value.body && value.deletedAt == null) ||
    [...value.body].length > 4000 ||
    !isDateTime(value.createdAt)
  )
    invalid()
  if (
    value.messageVersion !== undefined &&
    (!isSequence(value.messageVersion) || value.messageVersion === '0')
  )
    invalid()
  for (const key of ['editedAt', 'deletedAt'])
    if (value[key] != null && !isDateTime(value[key])) invalid()
  if (value.deletedAt != null && value.body !== '') invalid()
  if (value.replyToMessageId != null) {
    const unavailable = ['replySenderId', 'replyBody', 'replyDeleted', 'replyVersion'].every(
      (key) => value[key] == null,
    )
    if (
      !isId(value.replyToMessageId) ||
      (!unavailable &&
        (!isId(value.replySenderId) ||
          typeof value.replyBody !== 'string' ||
          [...value.replyBody].length > 160 ||
          typeof value.replyDeleted !== 'boolean' ||
          !isSequence(value.replyVersion) ||
          value.replyVersion === '0' ||
          (!value.replyDeleted && value.replyBody === '') ||
          (value.replyDeleted && value.replyBody !== '')))
    )
      invalid()
  } else if (
    ['replySenderId', 'replyBody', 'replyDeleted', 'replyVersion'].some((key) => value[key] != null)
  )
    invalid()
  return {
    messageVersion: '1',
    editedAt: null,
    deletedAt: null,
    replyToMessageId: null,
    replySenderId: null,
    replyBody: null,
    replyDeleted: null,
    replyVersion: null,
    ...value,
  } as components['schemas']['MessageResponse']
}

export function decodeHistory(value: unknown, chatId: string): HistoryPage {
  fields(value, [
    'messages',
    'nextSequence',
    'hasMore',
    'coverageAfterSequence',
    'coverageThroughSequence',
    ...snapshotFields,
  ])
  if (
    !Array.isArray(value.messages) ||
    value.messages.length > 100 ||
    !isSequence(value.nextSequence) ||
    !isSequence(value.coverageAfterSequence) ||
    !isSequence(value.coverageThroughSequence) ||
    typeof value.hasMore !== 'boolean'
  )
    invalid()
  const snapshot = decodeSnapshot(value)
  if (
    BigInt(value.coverageAfterSequence as string) >
      BigInt(value.coverageThroughSequence as string) ||
    BigInt(value.coverageThroughSequence as string) > BigInt(value.snapshotSequence as string)
  )
    invalid()
  const messages = value.messages.map((message) => decodeMessage(message, chatId))
  if (
    messages.some(
      (message, index) =>
        BigInt(message.sequence) <= BigInt(value.coverageAfterSequence as string) ||
        BigInt(message.sequence) > BigInt(value.coverageThroughSequence as string) ||
        BigInt(message.sequence) <= BigInt(value.clearedThroughSequence as string) ||
        BigInt(message.sequence) <= BigInt(value.globalClearedThroughSequence as string) ||
        (index > 0 && BigInt(message.sequence) <= BigInt(messages[index - 1].sequence)),
    ) ||
    new Set(messages.map((message) => message.id)).size !== messages.length
  )
    invalid()
  return { ...value, ...snapshot, messages } as HistoryPage
}

export type HistoryPage = Required<components['schemas']['MessageHistoryResponse']> &
  SnapshotMetadata

export type DecodedSendStatus = components['schemas']['SendStatusResponse']

export function decodeSendStatus(value: unknown): DecodedSendStatus {
  fields(value, ['status'], ['chatId', 'messageId', 'sequence', 'reason'])
  if (value.status !== 'UNKNOWN' && value.status !== 'SAVED' && value.status !== 'REJECTED')
    invalid()
  if (value.chatId != null && !isId(value.chatId)) invalid()
  if (value.messageId != null && !isId(value.messageId)) invalid()
  if (value.sequence != null && (!isSequence(value.sequence) || value.sequence === '0')) invalid()
  if (
    value.status === 'SAVED' &&
    (!isId(value.chatId) ||
      !isId(value.messageId) ||
      !isSequence(value.sequence) ||
      value.sequence === '0' ||
      value.reason != null)
  )
    invalid()
  if (
    value.status === 'REJECTED' &&
    (!isSendRejectionReason(value.reason) || value.messageId != null || value.sequence != null)
  )
    invalid()
  if (
    value.status === 'UNKNOWN' &&
    [value.chatId, value.messageId, value.sequence, value.reason].some((field) => field != null)
  )
    invalid()
  return value as DecodedSendStatus
}

export function decodeSendStatuses(value: unknown): {
  results: { requestId: string; result: DecodedSendStatus }[]
} {
  fields(value, ['results'])
  if (!Array.isArray(value.results)) invalid()
  return {
    results: value.results.map((entry: unknown) => {
      fields(entry, ['requestId', 'result'])
      if (!isId(entry.requestId)) invalid()
      return { requestId: entry.requestId, result: decodeSendStatus(entry.result) }
    }),
  }
}
