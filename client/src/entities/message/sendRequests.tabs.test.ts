import { describe, expect, it, vi } from 'vitest'
import type { PendingSend } from './model'
import { SendRequests, type SendPersistence, type SendRequestAdapters } from './sendRequests'
import {
  chatId,
  id,
  legacy,
  memoryStorage,
  pending,
  storedSends,
  TabLocks,
} from './sendRequests.fixtures'

const otherChatId = id(10009)
const PREFIX = 'relay.user.device'

function device() {
  const values = new Map<string, string>()
  const locks = new TabLocks()
  const listeners = new Set<(key: string) => void>()
  let nextId = 0
  let time = Date.parse('2026-09-28T10:00:00Z')
  const storage = memoryStorage(values)
  const notify = (key: string) => {
    for (const listener of listeners) listener(key)
  }
  const shared = {
    ...storage,
    setItem: (key: string, value: string) => {
      storage.setItem(key, value)
      notify(key)
    },
  }
  function tab(queueId: string, overrides: Partial<SendRequestAdapters> = {}) {
    const sent: PendingSend[] = []
    const persistence: SendPersistence[] = []
    const subscribed = new Set<(key: string) => void>()
    const statuses = vi.fn(async (requestIds: string[]) =>
      requestIds.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } })),
    )
    const requests = new SendRequests(PREFIX, {
      storage: shared,
      queueId,
      locks,
      subscribe: (listener) => {
        listeners.add(listener)
        subscribed.add(listener)
        return () => {
          listeners.delete(listener)
          subscribed.delete(listener)
        }
      },
      onPersistence: (state) => persistence.push(state),
      statuses,
      status: vi.fn(async () => ({ status: 'UNKNOWN' as const })),
      send: (send) => {
        sent.push(send)
      },
      isConnected: () => true,
      createId: () => id(++nextId),
      now: () => (time += 1000),
      random: () => 0.5,
      onChange: () => {},
      ...overrides,
    })
    requests.open()
    return { requests, sent, statuses, persistence }
  }
  return { values, locks, tab }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function key(queueId: string) {
  return `${PREFIX}.pending.${queueId}`
}

describe('send queues across tabs', () => {
  it('keeps a held head and its successor across a second tab and a reload, under the original IDs and order', async () => {
    const { values, tab } = device()
    const first = tab('a')
    await settle()
    first.requests.start(chatId, 'held head')
    first.requests.start(chatId, 'successor')
    const [head, successor] = first.requests.list()
    expect(first.sent.map((send) => send.requestId)).toEqual([head.requestId])

    const second = tab('b')
    await settle()
    second.requests.start(otherChatId, 'other tab')
    second.requests.start(otherChatId, 'other chat')
    expect(storedSends(values, key('a')).map((send) => send.requestId)).toEqual([
      head.requestId,
      successor.requestId,
    ])

    first.requests.close()
    const reloaded = tab('c')
    await settle()
    const recovered = [...reloaded.requests.list(), ...second.requests.list()]
    expect(recovered.filter((send) => send.body === 'successor')).toEqual([
      expect.objectContaining({ requestId: successor.requestId, status: 'sending' }),
    ])
    const owner = reloaded.requests.list().some((send) => send.requestId === head.requestId)
      ? reloaded
      : second
    expect(
      owner.requests
        .list()
        .filter((send) => send.chatId === chatId && send.body !== 'other tab')
        .map((send) => send.requestId),
    ).toEqual([head.requestId, successor.requestId])
    expect(owner.sent.some((send) => send.requestId === successor.requestId)).toBe(false)
    expect(second.requests.list().map((send) => send.body)).toEqual(
      expect.arrayContaining(['other tab', 'other chat']),
    )
    expect(values.has(key('a'))).toBe(false)

    await owner.requests.reconcile(true)
    expect(owner.statuses).toHaveBeenCalledWith(
      expect.arrayContaining([head.requestId, successor.requestId]),
    )
    expect(owner.sent.map((send) => send.requestId)).toContain(head.requestId)
    expect(owner.sent.map((send) => send.requestId)).not.toContain(successor.requestId)
  })

  it('lets a live tab take over a closed tab queue and never dispatches a queue another tab owns', async () => {
    const { values, locks, tab } = device()
    const first = tab('a')
    const second = tab('b')
    await settle()
    first.requests.start(chatId, 'from a')
    await settle()
    expect(locks.isHeld(key('a'))).toBe(true)
    expect(second.requests.list()).toEqual([])

    first.requests.close()
    await settle()
    expect(second.requests.list()).toEqual([
      expect.objectContaining({ body: 'from a', requestId: first.sent[0].requestId }),
    ])
    expect(values.has(key('a'))).toBe(false)
  })

  it('imports a legacy queue once, keeping its barrier and order, and ignores intents it already retired', async () => {
    const { values, tab } = device()
    const barrier = legacy(id(901))
    const laneSend = pending(id(902), 'sending', otherChatId)
    const discarded = pending(id(903))
    values.set(`${PREFIX}.pending`, JSON.stringify([barrier, laneSend, discarded]))
    const first = tab('a')
    await settle()
    expect(first.requests.list().map((send) => send.requestId)).toEqual([id(901), id(902), id(903)])
    expect(values.has(`${PREFIX}.pending`)).toBe(false)

    first.requests.forget(chatId)
    const churnChatId = id(10010)
    for (let index = 0; index < 513; index++) {
      first.requests.start(churnChatId, 'settled later')
      first.requests.forget(churnChatId)
    }
    values.set(`${PREFIX}.pending`, JSON.stringify([barrier, laneSend, discarded]))
    const second = tab('b')
    await settle()
    expect(second.requests.list().map((send) => send.requestId)).toEqual([])
    expect(first.requests.list().map((send) => send.requestId)).toEqual([id(902)])
  })

  it('reports an intent held only in memory when storage refuses it, and recovers when storage accepts writes again', async () => {
    const { values, tab } = device()
    let full = false
    const storage = memoryStorage(values)
    const instance = tab('a', {
      storage: {
        ...storage,
        setItem: (key, value) => {
          if (full) throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(key, value)
        },
      },
    })
    await settle()
    full = true
    instance.requests.start(chatId, 'unsaved')
    expect(instance.persistence).toEqual(['memory'])
    expect(instance.requests.persistenceState()).toBe('memory')
    expect(instance.sent.map((send) => send.body)).toEqual(['unsaved'])
    full = false
    instance.requests.start(chatId, 'saved')
    expect(instance.persistence).toEqual(['memory', 'durable'])
    expect(storedSends(values, key('a')).map((send) => send.body)).toEqual(['unsaved', 'saved'])
  })

  it('holds a paused chat lane without discarding it and resumes in order', async () => {
    const { tab } = device()
    const instance = tab('a')
    await settle()
    instance.requests.pause(chatId)
    instance.requests.start(chatId, 'held')
    instance.requests.start(otherChatId, 'independent')
    expect(instance.sent.map((send) => send.body)).toEqual(['independent'])
    instance.requests.resume(chatId)
    expect(instance.sent.map((send) => send.body)).toEqual(['independent', 'held'])
  })

  it('keeps every adopted intent through a later reload when adoption exceeds one queue limit', async () => {
    const { tab } = device()
    const first = tab('a')
    const second = tab('b')
    await settle()
    for (let index = 0; index < 200; index++) first.requests.start(chatId, `a${index}`)
    for (let index = 0; index < 100; index++) second.requests.start(otherChatId, `b${index}`)
    second.requests.close()
    await settle()
    expect(first.requests.list()).toHaveLength(300)
    first.requests.close()
    const reloaded = tab('c')
    await settle()
    expect(reloaded.requests.list()).toHaveLength(300)
  })

  it('reopens after a close and an immediate open keeps its own queue', async () => {
    const { locks, tab, values } = device()
    const instance = tab('a')
    instance.requests.close()
    instance.requests.open()
    instance.requests.start(chatId, 'after reopen')
    await settle()
    expect(locks.isHeld(key('a'))).toBe(true)
    expect(instance.sent.map((send) => send.body)).toEqual(['after reopen'])
    const second = tab('b')
    await settle()
    expect(second.sent).toEqual([])
    expect(storedSends(values, key('a')).map((send) => send.body)).toEqual(['after reopen'])
  })

  it('leaves other queues alone when an exclusive claim is unavailable', async () => {
    const { tab, values } = device()
    const first = tab('a')
    await settle()
    first.requests.start(chatId, 'owned by a live tab')
    values.set(`${PREFIX}.pending`, JSON.stringify([legacy(id(901))]))
    const second = tab('b', { locks: undefined, storage: undefined })
    second.requests.start(chatId, 'sent only from b')
    await second.requests.reconcile()
    expect(second.sent.map((send) => send.body)).toEqual(['sent only from b'])
    expect(second.persistence).toEqual(['memory'])
    expect(storedSends(values, key('a')).map((send) => send.body)).toEqual(['owned by a live tab'])
    expect(values.has(key('b'))).toBe(false)
    expect(values.has(`${PREFIX}.pending`)).toBe(true)
  })

  it('dispatches memory-only intents when requesting its own lock fails', async () => {
    const { tab, values } = device()
    values.set(`${PREFIX}.pending`, JSON.stringify([legacy(id(901))]))
    const instance = tab('a', { locks: { claim: async () => null } })
    instance.requests.start(chatId, 'send without ownership')
    await settle()
    expect(instance.sent.map((send) => send.body)).toEqual(['send without ownership'])
    expect(instance.persistence).toEqual(['memory'])
    expect(values.has(key('a'))).toBe(false)
    expect(values.has(`${PREFIX}.pending`)).toBe(true)
  })

  it('retains new startup intents without reclaiming a queue another tab took over', async () => {
    const { tab, values } = device()
    const first = tab('a')
    await settle()
    first.requests.start(chatId, 'old owner')
    const original = first.requests.list()[0].requestId
    const waiting = tab('b')
    await settle()
    first.requests.close()
    first.requests.open()
    first.requests.start(otherChatId, 'new during startup')
    await settle()
    expect(storedSends(values, key('b')).map((send) => send.requestId)).toEqual([original])
    expect(first.requests.list().map((send) => send.body)).toEqual(['new during startup'])
    expect(first.sent.filter((send) => send.requestId === original)).toHaveLength(1)
    expect(waiting.sent.map((send) => send.requestId)).toEqual([original])
  })

  it('warns when a discard cannot be recorded and removes the obsolete snapshot when it can', async () => {
    const { tab, values } = device()
    const storage = memoryStorage(values)
    let full = false
    const first = tab('a', {
      storage: {
        ...storage,
        setItem: (key, value) => {
          if (full) throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(key, value)
        },
      },
      isConnected: () => false,
    })
    await settle()
    first.requests.start(chatId, 'discarded while storage was full')
    full = true
    first.requests.forget(chatId)
    expect(first.requests.list()).toEqual([])
    expect(first.persistence).toEqual(['memory'])
    expect(values.has(key('a'))).toBe(false)
    first.requests.close()
    const reopened = tab('b')
    await settle()
    expect(reopened.requests.list()).toEqual([])
    expect(reopened.sent).toEqual([])
  })

  it('removes a discarded request from a smaller durable snapshot while a larger rewrite fails', async () => {
    const { tab, values } = device()
    const storage = memoryStorage(values)
    let maxSize = Infinity
    const first = tab('a', {
      storage: {
        ...storage,
        setItem: (key, value) => {
          if (value.length > maxSize) throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(key, value)
        },
      },
    })
    await settle()
    first.requests.start(chatId, 'remove this')
    first.requests.start(otherChatId, 'keep this')
    maxSize = values.get(key('a'))!.length
    first.requests.start(otherChatId, 'x'.repeat(maxSize))
    first.requests.forget(chatId)
    expect(storedSends(values, key('a')).map((send) => send.body)).toEqual(['keep this'])
    expect(first.requests.persistenceState()).toBe('memory')
  })

  it('clears a source snapshot after a durable transfer even when key deletion fails', async () => {
    const { tab, values } = device()
    const source = tab('a')
    await settle()
    source.requests.start(chatId, 'transferred')
    const storage = memoryStorage(values)
    const adopter = tab('b', {
      storage: {
        ...storage,
        removeItem: (name) => {
          if (name === key('a')) throw new DOMException('denied', 'SecurityError')
          storage.removeItem(name)
        },
      },
    })
    await settle()
    source.requests.close()
    await settle()
    expect(storedSends(values, key('a'))).toEqual([])
    expect(storedSends(values, key('b')).map((send) => send.body)).toEqual(['transferred'])
    expect(adopter.requests.persistenceState()).toBe('durable')
  })

  it('removes a discarded intent from its still-locked source when transfer writes fail', async () => {
    const { tab, values } = device()
    const source = tab('a')
    await settle()
    source.requests.start(chatId, 'remove after takeover')
    const adopter = tab('b', {
      storage: {
        ...memoryStorage(values),
        setItem: () => {
          throw new DOMException('full', 'QuotaExceededError')
        },
      },
    })
    await settle()
    source.requests.close()
    await settle()
    expect(adopter.requests.list()).toHaveLength(1)
    adopter.requests.forget(chatId)
    adopter.requests.close()
    const reopened = tab('c')
    await settle()
    expect(reopened.sent).toEqual([])
    expect(reopened.requests.list()).toEqual([])
  })

  it('applies a confirmed discard to older intents in queues it acquires later', async () => {
    const { tab } = device()
    const source = tab('a', { isConnected: () => false })
    const other = tab('b')
    await settle()
    source.requests.start(chatId, 'before removal')
    await settle()
    expect(other.requests.list()).toEqual([])
    other.requests.forget(chatId)
    source.requests.close()
    await settle()
    expect(other.requests.list()).toEqual([])
    expect(other.sent).toEqual([])
    other.requests.start(chatId, 'after rejoin')
    expect(other.sent.map((send) => send.body)).toEqual(['after rejoin'])
  })

  it('keeps a send created after the primary read behind a delayed removal', async () => {
    const { tab } = device()
    const source = tab('a', { isConnected: () => false })
    const other = tab('b')
    await settle()
    source.requests.start(chatId, 'before the primary read')
    const readAt = Date.parse(source.requests.list()[0].createdAt) + 1
    source.requests.start(chatId, 'after the primary read')
    other.requests.forget(chatId, undefined, readAt)
    source.requests.close()
    await settle()
    expect(other.requests.list().map((send) => send.body)).toEqual(['after the primary read'])
  })

  it('keeps post-read sends already adopted when the delayed removal arrives', async () => {
    const { tab } = device()
    const reader = tab('b', { isConnected: () => false })
    const source = tab('a', { isConnected: () => false })
    await settle()
    source.requests.start(chatId, 'before the read')
    const readAt = Date.parse(source.requests.list()[0].createdAt) + 1
    source.requests.start(chatId, 'after the read')
    source.requests.close()
    await settle()
    expect(reader.requests.list().map((send) => send.body)).toEqual([
      'before the read',
      'after the read',
    ])
    reader.requests.forget(chatId, undefined, readAt)
    expect(reader.requests.list().map((send) => send.body)).toEqual(['after the read'])
    reader.requests.forget(chatId)
    expect(reader.requests.list()).toEqual([])
  })

  it('stores both transferred and new work when storage recovers just before close', async () => {
    const { tab, values } = device()
    let full = true
    const storage = memoryStorage(values)
    const source = tab('a', { isConnected: () => false })
    await settle()
    source.requests.start(chatId, 'source send')
    const adopter = tab('b', {
      isConnected: () => false,
      storage: {
        ...storage,
        setItem: (name, value) => {
          if (full) throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(name, value)
        },
      },
    })
    await settle()
    source.requests.close()
    await settle()
    adopter.requests.start(otherChatId, 'new send')
    full = false
    adopter.requests.close()
    expect(storedSends(values, key('b')).map((send) => send.body)).toEqual([
      'source send',
      'new send',
    ])
    const reopened = tab('c', { isConnected: () => false })
    await settle()
    expect(reopened.requests.list().map((send) => send.body)).toEqual(['source send', 'new send'])
    expect(values.has(key('a'))).toBe(false)
  })

  it('checks a retiring adopter before restoring a source it could not clear', async () => {
    const { tab, values, locks } = device()
    const storage = memoryStorage(values)
    let duringRestore = false
    const source = tab('a', {
      isConnected: () => false,
      storage: {
        ...storage,
        keys: () => {
          const listed = storage.keys()
          const retirement = storage.getItem(key('b'))
          if (duringRestore && retirement && !locks.isHeld(`${PREFIX}.pending.transfer.lock`)) {
            storage.setItem(key('c'), retirement)
            storage.removeItem(key('b'))
            void locks.claim(key('c'), false, new AbortController().signal)
            duringRestore = false
          }
          return listed
        },
      },
    })
    await settle()
    source.requests.start(chatId, 'do not restore')
    const adopter = tab('b', {
      storage: {
        ...storage,
        setItem: (keyName, value) => {
          if (keyName === key('a')) throw new Error('source write denied')
          storage.setItem(keyName, value)
        },
        removeItem: (keyName) => {
          if (keyName === key('a')) throw new Error('source deletion denied')
          storage.removeItem(keyName)
        },
      },
      isConnected: () => false,
    })
    await settle()
    source.requests.close()
    await settle()
    adopter.requests.forget(chatId)
    await settle()
    expect(storedSends(values, key('a'))).toHaveLength(1)
    expect(storedSends(values, key('b'))).toEqual([])
    expect(JSON.parse(values.get(key('b'))!).retired).toContain(source.requests.list()[0].requestId)
    adopter.requests.close()
    duringRestore = true
    source.requests.open()
    await settle()
    expect(source.requests.list()).toEqual([])
    expect(storedSends(values, key('a'))).toEqual([])
  })

  it('shrinks a mixed source when a prior discard and its takeover cannot fit', async () => {
    const { tab, values } = device()
    const source = tab('a', { isConnected: () => false })
    await settle()
    source.requests.start(chatId, 'discard during takeover')
    source.requests.start(otherChatId, 'keep during takeover')
    const storage = memoryStorage(values)
    let full = true
    const maxSize = values.get(key('a'))!.length
    const adopter = tab('b', {
      storage: {
        ...storage,
        setItem: (name, value) => {
          if (full && (name !== key('a') || value.length > maxSize))
            throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(name, value)
        },
      },
      isConnected: () => false,
    })
    await settle()
    adopter.requests.forget(chatId)
    source.requests.close()
    await settle()
    expect(storedSends(values, key('a')).map((send) => send.body)).toEqual(['keep during takeover'])
    adopter.requests.close()
    full = false
    const reopened = tab('c')
    await settle()
    expect(reopened.sent.map((send) => send.body)).toEqual(['keep during takeover'])
  })

  it('shrinks the legacy array in its existing format when migration exceeds quota', async () => {
    const { tab, values } = device()
    const original = Array.from({ length: 20 }, (_, index) =>
      legacy(id(901 + index), 'sending', index === 0 ? chatId : otherChatId),
    )
    const legacyKey = `${PREFIX}.pending`
    const json = JSON.stringify(original)
    values.set(legacyKey, json)
    const storage = memoryStorage(values)
    const adopter = tab('b', {
      storage: {
        ...storage,
        setItem: (name, value) => {
          if (value.length > json.length) throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(name, value)
        },
      },
      isConnected: () => false,
    })
    await settle()
    expect(adopter.requests.list()).toHaveLength(20)
    adopter.requests.forget(chatId)
    expect(JSON.parse(values.get(legacyKey)!)).toEqual(original.slice(1))
  })

  it('keeps a queue it could not durably take over locked until it stores the requests', async () => {
    const { values, locks, tab } = device()
    const first = tab('a')
    await settle()
    first.requests.start(chatId, 'from a')
    const requestId = first.requests.list()[0].requestId
    let full = true
    const storage = memoryStorage(values)
    const second = tab('b', {
      storage: {
        ...storage,
        setItem: (key, value) => {
          if (full && key === `${PREFIX}.pending.b`)
            throw new DOMException('full', 'QuotaExceededError')
          storage.setItem(key, value)
        },
      },
    })
    await settle()
    first.requests.close()
    await settle()
    expect(second.requests.list().map((send) => send.requestId)).toEqual([requestId])
    expect(values.has(key('a'))).toBe(true)
    expect(locks.isHeld(key('a'))).toBe(true)
    const third = tab('c')
    await settle()
    expect(third.requests.list()).toEqual([])
    full = false
    second.requests.start(otherChatId, 'stored')
    await settle()
    expect(values.has(key('a'))).toBe(false)
    expect(locks.isHeld(key('a'))).toBe(false)
    expect(storedSends(values, key('b')).map((send) => send.requestId)).toContain(requestId)
  })

  it('stops writing its queue after closing so a takeover cannot be undone', async () => {
    const { values, tab } = device()
    const first = tab('a')
    await settle()
    first.requests.start(chatId, 'from a')
    const requestId = first.requests.list()[0].requestId
    first.requests.close()
    const second = tab('b')
    await settle()
    expect(values.has(key('a'))).toBe(false)
    first.requests.rejected(requestId, 'late answer')
    expect(values.has(key('a'))).toBe(false)
    expect(second.requests.list().map((send) => send.requestId)).toEqual([requestId])
  })
})
