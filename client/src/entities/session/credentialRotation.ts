import { createUlid } from '../../shared/lib/id'

const CREDENTIAL_ROTATION_WINDOW_MS = 20000

const rotationKey = 'messenger.credentialRotation.v1'

type CredentialRotation = { id: string; pendingUntil: number | null }

export type CredentialRotationObservation = { id: string | null; pending: boolean }

let fallback: CredentialRotation | null = null
const listeners = new Set<() => void>()

function isRotation(value: unknown): value is CredentialRotation {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    (candidate.pendingUntil === null || typeof candidate.pendingUntil === 'number')
  )
}

function read(): CredentialRotation | null {
  try {
    const stored = localStorage.getItem(rotationKey)
    if (stored === null) return null
    const parsed: unknown = JSON.parse(stored)
    return isRotation(parsed) ? parsed : null
  } catch {
    return fallback
  }
}

function write(rotation: CredentialRotation): void {
  fallback = rotation
  try {
    localStorage.setItem(rotationKey, JSON.stringify(rotation))
  } catch {}
  listeners.forEach((listener) => listener())
}

function pending(rotation: CredentialRotation | null, now = Date.now()): boolean {
  return rotation?.pendingUntil != null && rotation.pendingUntil > now
}

export function observeCredentialRotation(): CredentialRotationObservation {
  const rotation = read()
  return { id: rotation?.id ?? null, pending: pending(rotation) }
}

export async function rotateCredentials<T>(change: () => Promise<T>): Promise<T> {
  const id = createUlid()
  write({ id, pendingUntil: Date.now() + CREDENTIAL_ROTATION_WINDOW_MS })
  try {
    return await change()
  } finally {
    if (read()?.id === id) write({ id, pendingUntil: null })
  }
}

export function credentialsMayHaveRotated(observed: CredentialRotationObservation): boolean {
  const rotation = read()
  return observed.pending || pending(rotation) || (rotation?.id ?? null) !== observed.id
}

export function credentialRotationSettled(): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      const rotation = read()
      clearTimeout(timer)
      if (pending(rotation)) {
        timer = setTimeout(check, (rotation?.pendingUntil ?? 0) - Date.now())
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
