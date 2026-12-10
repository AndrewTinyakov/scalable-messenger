import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageItem } from './MessageItem'
import type { PendingSend } from './model'

const queued: PendingSend = {
  chatId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  requestId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
  body: 'Hello',
  createdAt: '2026-12-10T10:00:00Z',
  status: 'queued',
}

let dom: JSDOM
let root: Root
let container: HTMLDivElement
const onRetry = vi.fn()

beforeEach(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  onRetry.mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

async function render(send: PendingSend, connected = true) {
  await act(async () =>
    root.render(
      <MessageItem
        send={send}
        mine
        sender="You"
        group={false}
        connected={connected}
        onRetry={onRetry}
      />,
    ),
  )
}

function sendAgain() {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Send again',
  )
}

describe('queued send recovery', () => {
  it('hides Send again while a queued send is within its recovery bound', async () => {
    await render(queued)
    expect(sendAgain()).toBeUndefined()
  })

  it('resends an overdue queued send by its request ID', async () => {
    await render({ ...queued, overdue: true })
    expect(container.textContent).toContain('Not saved yet.')
    await act(async () => sendAgain()!.click())
    expect(onRetry).toHaveBeenCalledExactlyOnceWith(queued.requestId)
  })

  it('disables Send again while disconnected', async () => {
    await render({ ...queued, overdue: true }, false)
    expect(sendAgain()!.disabled).toBe(true)
  })
})
