export const LINGER_MS = 120_000
export const MAX_LINGERING = 3
export const RATE_WINDOW_MS = 10_000
export const MAX_LINGERING_RATE = 3

type Lingering = { timer: ReturnType<typeof setTimeout>; arrivals: number[] }

export class StreamLinger {
  private readonly lingering = new Map<string, Lingering>()

  constructor(
    private readonly release: (chatId: string) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  linger(chatId: string): void {
    this.drop(chatId)
    while (this.lingering.size >= MAX_LINGERING) this.expire(this.lingering.keys().next().value!)
    this.lingering.set(chatId, {
      timer: setTimeout(() => this.expire(chatId), LINGER_MS),
      arrivals: [],
    })
  }

  resume(chatId: string): boolean {
    return this.drop(chatId)
  }

  has(chatId: string): boolean {
    return this.lingering.has(chatId)
  }

  observeMessage(chatId: string): void {
    const entry = this.lingering.get(chatId)
    if (!entry) return
    const now = this.now()
    entry.arrivals.push(now)
    while (entry.arrivals.length && entry.arrivals[0] <= now - RATE_WINDOW_MS)
      entry.arrivals.shift()
    if (entry.arrivals.length > (MAX_LINGERING_RATE * RATE_WINDOW_MS) / 1000) this.expire(chatId)
  }

  forget(chatId: string): void {
    this.drop(chatId)
  }

  clear(): void {
    for (const entry of this.lingering.values()) clearTimeout(entry.timer)
    this.lingering.clear()
  }

  lingeringChats(): string[] {
    return [...this.lingering.keys()]
  }

  private expire(chatId: string): void {
    if (this.drop(chatId)) this.release(chatId)
  }

  private drop(chatId: string): boolean {
    const entry = this.lingering.get(chatId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.lingering.delete(chatId)
    return true
  }
}
