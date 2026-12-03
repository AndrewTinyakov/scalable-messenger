import { createUlid } from '../../shared/lib/id'

const CREDENTIAL_ROTATION_WINDOW_MS = 20000

const rotationKey = 'messenger.credentialRotation.v2'

type PendingAttempts = Record<string, number>

type SharedRotations = { revision: string; attempts: PendingAttempts }

export type CredentialRotationObservation = { revision: string; pending: boolean }

const ownAttempts = new Map<string, number>()
let ownRevision = ''
const listeners = new Set<() => void>()

function isSharedRotations(value: unknown): value is SharedRotations {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  const attempts = candidate.attempts
  return (
    typeof candidate.revision === 'string' &&
    typeof attempts === 'object' &&
    attempts !== null &&
    Object.values(attempts).every((until) => typeof until === 'number')
  )
}

function readShared(): SharedRotations | null {
  try {
    const stored = localStorage.getItem(rotationKey)
    if (stored === null) return null
    const parsed: unknown = JSON.parse(stored)
    return isSharedRotations(parsed) ? parsed : null
  } catch {
    return null
  }
}

function pendingDeadlines(now = Date.now()): number[] {
  return [...Object.values(readShared()?.attempts ?? {}), ...ownAttempts.values()].filter(
    (until) => until > now,
  )
}

function updateShared(change: (attempts: PendingAttempts) => void): void {
  ownRevision = createUlid()
  try {
    const now = Date.now()
    const attempts = Object.fromEntries(
      Object.entries(readShared()?.attempts ?? {}).filter(([, until]) => until > now),
    )
    change(attempts)
    localStorage.setItem(rotationKey, JSON.stringify({ revision: ownRevision, attempts }))
  } catch {}
  listeners.forEach((listener) => listener())
}

export function observeCredentialRotation(): CredentialRotationObservation {
  return {
    revision: `${readShared()?.revision ?? ''}/${ownRevision}`,
    pending: pendingDeadlines().length > 0,
  }
}

export async function rotateCredentials<T>(change: () => Promise<T>): Promise<T> {
  const id = createUlid()
  const until = Date.now() + CREDENTIAL_ROTATION_WINDOW_MS
  ownAttempts.set(id, until)
  updateShared((attempts) => {
    attempts[id] = until
  })
  try {
    return await change()
  } finally {
    ownAttempts.delete(id)
    updateShared((attempts) => {
      delete attempts[id]
    })
  }
}

export function credentialsMayHaveRotated(observed: CredentialRotationObservation): boolean {
  const current = observeCredentialRotation()
  return observed.pending || current.pending || current.revision !== observed.revision
}

export function credentialRotationSettled(): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      clearTimeout(timer)
      const deadlines = pendingDeadlines()
      if (deadlines.length > 0) {
        timer = setTimeout(check, Math.min(...deadlines) - Date.now())
        return
      }
      listeners.delete(check)
      window.removeEventListener('storage', onStorage)
      resolve()
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === rotationKey || event.key === null) check()
    }
    listeners.add(check)
    window.addEventListener('storage', onStorage)
    check()
  })
}
