import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rotateCredentials } from '../entities/session/credentialRotation'
import { App } from './App'

const attemptPrefix = 'messenger.credentialRotation.v3.'
const restored = { userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'alice', deviceId: 'device' }

let dom: JSDOM
let root: Root
let container: HTMLDivElement
let sessionRequests: ((value: Response) => void)[]
let ticketRequests: ((value: Response) => void)[]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function unauthorized() {
  return Response.json({ message: 'Session expired or invalid' }, { status: 401 })
}

function signedOut() {
  return container.querySelector('h1')?.textContent === 'Welcome back'
}

async function signIn() {
  await act(async () => {
    root.render(<App />)
  })
  await act(async () => {
    sessionRequests[0](Response.json(restored))
  })
  expect(signedOut()).toBe(false)
}

async function recheckSession() {
  await act(async () => {
    window.dispatchEvent(new dom.window.Event('focus'))
  })
}

function otherTabRecords(id: string, attempt: { pendingFor: number } | 'settled') {
  const key = attemptPrefix + id
  const value = JSON.stringify(
    attempt === 'settled'
      ? { phase: 'settled', at: Date.now() }
      : { phase: 'pending', until: Date.now() + attempt.pendingFor },
  )
  localStorage.setItem(key, value)
  window.dispatchEvent(new dom.window.StorageEvent('storage', { key, newValue: value }))
}

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  sessionRequests = []
  ticketRequests = []
  vi.stubGlobal('fetch', (input: string) => {
    const path = new URL(input, 'http://localhost').pathname
    if (path.endsWith('/auth/session'))
      return new Promise<Response>((resolve) => sessionRequests.push(resolve))
    if (path.endsWith('/auth/ws-ticket'))
      return new Promise<Response>((resolve) => ticketRequests.push(resolve))
    return new Promise<Response>(() => {})
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

describe('session restore across a password change', () => {
  it('restores the messenger when its socket is revoked before the replacement cookie arrives', async () => {
    await signIn()
    expect(ticketRequests).toHaveLength(1)
    const response = deferred<number>()
    const change = rotateCredentials(() => response.promise)

    await act(async () => {
      ticketRequests[0](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      response.resolve(2)
      await change
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json(restored))
    })
    expect(signedOut()).toBe(false)
    expect(ticketRequests).toHaveLength(2)
  })

  it('keeps the rotating tab waiting when this browser cannot store the rotation', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new dom.window.DOMException('Storage is full', 'QuotaExceededError')
      },
      removeItem: () => undefined,
    })
    await signIn()
    const response = deferred<number>()
    const change = rotateCredentials(() => response.promise)

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      response.resolve(0)
      await change
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json(restored))
    })
    expect(signedOut()).toBe(false)
  })

  it('keeps another tab on this device signed in until the rotating tab finishes', async () => {
    await signIn()
    otherTabRecords('a', { pendingFor: 20000 })

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      otherTabRecords('a', 'settled')
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json(restored))
    })
    expect(signedOut()).toBe(false)
  })

  it('keeps waiting for a committed change when an overlapping change finishes first', async () => {
    await signIn()
    otherTabRecords('committed', { pendingFor: 20000 })
    otherTabRecords('overlapping', { pendingFor: 20000 })

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    await act(async () => {
      otherTabRecords('overlapping', 'settled')
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      otherTabRecords('committed', 'settled')
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json(restored))
    })
    expect(signedOut()).toBe(false)
  })

  it('keeps waiting for another tab when a change in this tab fails first', async () => {
    await signIn()
    otherTabRecords('committed', { pendingFor: 20000 })
    const response = deferred<number>()
    const change = rotateCredentials(() => response.promise)

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    await act(async () => {
      response.reject(new Error('Your password was changed elsewhere. Try again.'))
      await change.catch(() => undefined)
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      otherTabRecords('committed', 'settled')
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json(restored))
    })
    expect(signedOut()).toBe(false)
  })

  it('retries once when the rotation finished while the old cookie was in flight', async () => {
    await signIn()
    await recheckSession()
    await act(async () => {
      otherTabRecords('finished', { pendingFor: 20000 })
      otherTabRecords('finished', 'settled')
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json(restored))
    })
    expect(signedOut()).toBe(false)
  })

  it('signs out a device with no rotation in progress as soon as its session is revoked', async () => {
    await signIn()
    otherTabRecords('earlier', 'settled')

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(true)
  })

  it('signs out when a committed rotation loses its response and the old cookie stays revoked', async () => {
    await signIn()
    const response = deferred<number>()
    const change = rotateCredentials(() => response.promise)

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(signedOut()).toBe(false)

    await act(async () => {
      response.reject(new Error('Request timed out. Try again.'))
      await change.catch(() => undefined)
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](unauthorized())
    })
    expect(signedOut()).toBe(true)
  })

  it('stops waiting for a rotation abandoned by a closed tab at its deadline', async () => {
    await signIn()
    otherTabRecords('abandoned', { pendingFor: 50 })

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80))
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](unauthorized())
    })
    expect(signedOut()).toBe(true)
  })

  it('stops waiting at its own deadline while newer abandoned changes keep starting', async () => {
    await signIn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    try {
      otherTabRecords('first', { pendingFor: 19000 })
      await recheckSession()
      await act(async () => {
        sessionRequests[1](unauthorized())
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(18000)
        otherTabRecords('second', { pendingFor: 19000 })
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(sessionRequests).toHaveLength(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
      })
      expect(sessionRequests).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps its 20 second bound when the wall clock moves backwards', async () => {
    await signIn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    try {
      otherTabRecords('long', { pendingFor: 60000 })
      await recheckSession()
      await act(async () => {
        sessionRequests[1](unauthorized())
      })
      await act(async () => {
        vi.setSystemTime(Date.now() - 3600000)
        await vi.advanceTimersByTimeAsync(20100)
      })
      expect(sessionRequests).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still sees a change from another tab when an unrelated rotation record is damaged', async () => {
    await signIn()
    localStorage.setItem(`${attemptPrefix}damaged`, '{')
    otherTabRecords('valid', { pendingFor: 20000 })

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      otherTabRecords('valid', 'settled')
    })
    expect(sessionRequests).toHaveLength(3)
  })
})
