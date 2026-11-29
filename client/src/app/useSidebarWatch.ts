import { useCallback, useEffect, useRef, useState } from 'react'
import type { Chat } from '../entities/chat/model'
import type { PresenceStore } from '../features/presence/presenceStore'
import { useWatch } from '../features/presence/usePresence'
import { ChatKind, FrameType } from '../shared/api/generated/socket-vocabulary'
import { LATEST_WINDOW_MS, latestChannel, type OutgoingSocketFrame } from '../shared/api/socket'
import { isId } from '../shared/lib/validation'

interface Options {
  connectionGeneration: number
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
  useEffect(() => {
    if (!options.connected) return
    const channels = key ? key.split(',').map(latestChannel) : []
    const debounce = setTimeout(
      () =>
        current.current.send({
          type: FrameType.WATCH,
          version: 1,
          mode: 'latest',
          window: LATEST_WINDOW_MS,
          channels,
        }),
      250,
    )
    return () => clearTimeout(debounce)
  }, [key, options.connected, options.connectionGeneration])
  const visibleSet = new Set(visible)
  const peers = [
    ...loaded.filter((chat) => visibleSet.has(chat.id)),
    ...loaded.filter((chat) => !visibleSet.has(chat.id)),
  ]
    .filter((chat) => chat.kind === ChatKind.DIRECT)
    .flatMap((chat) => chat.members.map((member) => member.id))
    .filter((id) => id !== options.userId && isId(id))
  useWatch(options.presence, 'sidebar', [...new Set(peers)])
  return { watchSidebarPeers }
}
