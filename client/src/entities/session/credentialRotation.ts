import { createUlid } from '../../shared/lib/id'

const CREDENTIAL_ROTATION_WINDOW_MS = 20000
const SETTLED_ROTATION_RETENTION_MS = 60000

const attemptPrefix = 'messenger.credentialRotation.v3.'

type Attempt = { phase: 'pending'; until: number } | { phase: 'settled'; at: number }

export type CredentialRotationObservation = { attempts: string; pending: boolean }

const ownAttempts = new Map<string, Attempt>()
const listeners = new Set<() => void>()

function isAttempt(value: unknown): value is Attempt {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    (candidate.phase === 'pending' && typeof candidate.until === 'number') ||
    (candidate.phase === 'settled' && typeof candidate.at === 'number')
  )
}

function storedAttempts(): Map<string, Attempt> {
  const attempts = new Map<string, Attempt>()
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (!key?.startsWith(attemptPrefix)) continue
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (isAttempt(parsed)) attempts.set(key.slice(attemptPrefix.length), parsed)
    }
  } catch {}
  return attempts
}

function knownAttempts(): Map<string, Attempt> {
  return new Map([...storedAttempts(), ...ownAttempts])
}

function isPending(attempt: Attempt, now: number): boolean {
  return attempt.phase === 'pending' && attempt.until > now
}

function pendingDeadlines(now = Date.now()): number[] {
  return [...knownAttempts().values()].flatMap((attempt) =>
    attempt.phase === 'pending' && attempt.until > now ? [attempt.until] : [],
  )
}

function record(id: string, attempt: Attempt): void {
  ownAttempts.set(id, attempt)
  try {
    localStorage.setItem(attemptPrefix + id, JSON.stringify(attempt))
  } catch {}
  listeners.forEach((listener) => listener())
}

function forgetOldAttempts(now: number): void {
  for (const [id, attempt] of knownAttempts()) {
    const finished = attempt.phase === 'settled' ? attempt.at : attempt.until
    if (finished + SETTLED_ROTATION_RETENTION_MS > now) continue
    ownAttempts.delete(id)
    try {
      localStorage.removeItem(attemptPrefix + id)
    } catch {}
  }
}

export function observeCredentialRotation(): CredentialRotationObservation {
  const now = Date.now()
  const attempts = knownAttempts()
  return {
    attempts: [...attempts.entries()]
      .map(([id, attempt]) => `${id}:${attempt.phase}`)
      .sort()
      .join(','),
    pending: [...attempts.values()].some((attempt) => isPending(attempt, now)),
  }
}

export async function rotateCredentials<T>(change: () => Promise<T>): Promise<T> {
  const id = createUlid()
  forgetOldAttempts(Date.now())
  record(id, { phase: 'pending', until: Date.now() + CREDENTIAL_ROTATION_WINDOW_MS })
  try {
    return await change()
  } finally {
    record(id, { phase: 'settled', at: Date.now() })
  }
}

export function credentialsMayHaveRotated(observed: CredentialRotationObservation): boolean {
  const current = observeCredentialRotation()
  return observed.pending || current.pending || current.attempts !== observed.attempts
}

export function credentialRotationSettled(): Promise<void> {
  const deadline = Date.now() + CREDENTIAL_ROTATION_WINDOW_MS
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      clearTimeout(timer)
      const now = Date.now()
      const pending = pendingDeadlines(now)
      if (pending.length > 0 && now < deadline) {
        timer = setTimeout(check, Math.min(deadline, ...pending) - now)
        return
      }
      listeners.delete(check)
      window.removeEventListener('storage', onStorage)
      resolve()
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(attemptPrefix)) check()
    }
    listeners.add(check)
    window.addEventListener('storage', onStorage)
    check()
  })
}
