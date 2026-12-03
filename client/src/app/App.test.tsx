import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rotateCredentials } from '../entities/session/credentialRotation'
import { App } from './App'

const rotationKey = 'messenger.credentialRotation.v1'
const restored = { userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'alice', deviceId: 'device' }

let dom: JSDOM
let root: Root
let container: HTMLDivElement
let sessionRequests: ((value: Response) => void)[]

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

function otherTabWrites(rotation: { id: string; pendingUntil: number | null }) {
  const value = JSON.stringify(rotation)
  localStorage.setItem(rotationKey, value)
  window.dispatchEvent(
    new dom.window.StorageEvent('storage', { key: rotationKey, newValue: value }),
  )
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
  vi.stubGlobal('fetch', (input: string) => {
    if (new URL(input, 'http://localhost').pathname.endsWith('/auth/session'))
      return new Promise<Response>((resolve) => sessionRequests.push(resolve))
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
  it('keeps this tab signed in when revocation reaches it before the replacement cookie', async () => {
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
      response.resolve(2)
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
    otherTabWrites({ id: 'rotation-a', pendingUntil: Date.now() + 20000 })

    await recheckSession()
    await act(async () => {
      sessionRequests[1](unauthorized())
    })
    expect(sessionRequests).toHaveLength(2)
    expect(signedOut()).toBe(false)

    await act(async () => {
      otherTabWrites({ id: 'rotation-a', pendingUntil: null })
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
      otherTabWrites({ id: 'rotation-b', pendingUntil: null })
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
    otherTabWrites({ id: 'earlier-rotation', pendingUntil: null })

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
    otherTabWrites({ id: 'abandoned', pendingUntil: Date.now() + 50 })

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
})
