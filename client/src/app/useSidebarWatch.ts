import { useCallback, useEffect, useRef, useState } from 'react'
import type { Chat } from '../entities/chat/model'
import type { PresenceStore } from '../features/presence/presenceStore'
import { useWatch } from '../features/presence/usePresence'
import { ChatKind, FrameType } from '../shared/api/generated/socket-vocabulary'
import { LATEST_WINDOW_MS, latestChannel, type OutgoingSocketFrame } from '../shared/api/socket'
import { createUlid } from '../shared/lib/id'
import { reconnectDelay } from '../shared/lib/reconnect'
import { isId } from '../shared/lib/validation'

const RETRIED_WATCH_ERRORS = new Set(['RATE_LIMITED', 'ROOM_LIMIT', 'DEPENDENCY_UNAVAILABLE'])

type WatchAttempt = {
  requestId: string
  attempt: number
  resend(attempt: number): void
}

interface Options {
  connectionGeneration: number
  revision?: number
  connected: boolean
  userId: string
  selectedChat?: Chat
  presence: PresenceStore
  listChats(): Chat[]
  send(frame: OutgoingSocketFrame): void
}

export function useSidebarWatch(options: Options) {
  const current = useRef(options)
  current.current = options
  const [visible, setVisible] = useState<string[]>([])
  const watchSidebarPeers = useCallback((chatIds: string[]) => setVisible(chatIds), [])
  const selected = options.selectedChat?.id
  const loaded = options.listChats()
  const groups = new Set(
    loaded.filter((chat) => chat.kind === ChatKind.GROUP).map((chat) => chat.id),
  )
  const key = [...new Set([...(selected ? [selected] : []), ...visible])]
    .filter((id) => isId(id) && groups.has(id))
    .slice(0, 100)
    .sort()
    .join(',')
  const attempt = useRef<WatchAttempt | null>(null)
  useEffect(() => {
    if (!options.connected) return
    const channels = key ? key.split(',').map(latestChannel) : []
    let timer: ReturnType<typeof setTimeout> | undefined
    const send = (count: number) => {
      const requestId = createUlid()
      attempt.current = { requestId, attempt: count, resend }
      current.current.send({
        type: FrameType.WATCH,
        version: 1,
        requestId,
        mode: 'latest',
        window: LATEST_WINDOW_MS,
        channels,
      })
    }
    const resend = (count: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => send(count), reconnectDelay(count))
    }
    timer = setTimeout(() => send(1), 250)
    return () => {
      clearTimeout(timer)
      attempt.current = null
    }
  }, [key, options.connected, options.connectionGeneration, options.revision])
  const onWatchError = useCallback((requestId: string, code: string): boolean => {
    const rejected = attempt.current
    if (!rejected || rejected.requestId !== requestId) return false
    if (RETRIED_WATCH_ERRORS.has(code)) rejected.resend(rejected.attempt + 1)
    return true
  }, [])
  const visibleSet = new Set(visible)
  const peers = [
    ...loaded.filter((chat) => visibleSet.has(chat.id)),
    ...loaded.filter((chat) => !visibleSet.has(chat.id)),
  ]
    .filter((chat) => chat.kind === ChatKind.DIRECT)
    .flatMap((chat) => chat.members.map((member) => member.id))
    .filter((id) => id !== options.userId && isId(id))
  useWatch(options.presence, 'sidebar', [...new Set(peers)])
  return { watchSidebarPeers, onWatchError }
}
