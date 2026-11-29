import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Chat } from '../entities/chat/model'
import { PresenceStore } from '../features/presence/presenceStore'
import { ChatKind } from '../shared/api/generated/socket-vocabulary'
import type { OutgoingSocketFrame } from '../shared/api/socket'
import { useSidebarWatch } from './useSidebarWatch'

const alice = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'alice' }
const bob = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAW', username: 'bob' }
const direct: Chat = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAX',
  kind: ChatKind.DIRECT,
  members: [alice, bob],
  memberCount: 2,
  lastSequence: '1',
  name: null,
}
let dom: JSDOM
let root: Root
let sent: OutgoingSocketFrame[]
let presence: PresenceStore

let watch: ReturnType<typeof useSidebarWatch>

function Harness({ selectedChat, loaded = [] }: { selectedChat?: Chat; loaded?: Chat[] }) {
  watch = useSidebarWatch({
    connectionGeneration: 1,
    connected: true,
    userId: alice.id,
    selectedChat,
    presence,
    listChats: () => loaded,
    send: (frame) => sent.push(frame),
  })
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  dom = new JSDOM('<!doctype html><html><body></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  sent = []
  presence = new PresenceStore()
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const group: Chat = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAY',
  kind: ChatKind.GROUP,
  members: [alice],
  memberCount: 3,
  lastSequence: '1',
  name: 'Team',
}

it('watches latest channels for loaded groups once, without renewal', async () => {
  await act(async () => root.render(<Harness selectedChat={group} loaded={[direct, group]} />))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(sent).toEqual([
    {
      type: 'watch',
      version: 1,
      requestId: expect.any(String),
      mode: 'latest',
      window: 1000,
      channels: [`group:${group.id}:latest`],
    },
  ])
})

it('follows presence for every loaded direct peer without watching direct chats', async () => {
  const watched: OutgoingSocketFrame[] = []
  presence.connect((frame) => watched.push(frame))
  await act(async () => root.render(<Harness selectedChat={direct} loaded={[direct]} />))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1300)
  })
  expect(sent).toEqual([
    {
      type: 'watch',
      version: 1,
      requestId: expect.any(String),
      mode: 'latest',
      window: 1000,
      channels: [],
    },
  ])
  expect(watched.at(-1)).toEqual({ type: 'watch_presence', version: 1, add: [bob.id], remove: [] })
})

it('retries a rejected watch set with backoff and ignores other errors', async () => {
  await act(async () => root.render(<Harness selectedChat={group} loaded={[group]} />))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300)
  })
  const first = sent[0] as Extract<OutgoingSocketFrame, { type: 'watch' }>
  expect(watch.onWatchError('01BX5ZZKBKACTAV9WEVGEMMVS9', 'RATE_LIMITED')).toBe(false)
  await act(async () => {
    expect(watch.onWatchError(first.requestId!, 'RATE_LIMITED')).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
  })
  const retry = sent[1] as Extract<OutgoingSocketFrame, { type: 'watch' }>
  expect(sent).toHaveLength(2)
  expect(retry.channels).toEqual(first.channels)
  expect(retry.requestId).not.toBe(first.requestId)
  await act(async () => {
    expect(watch.onWatchError(retry.requestId!, 'INVALID_FRAME')).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(sent).toHaveLength(2)
})
