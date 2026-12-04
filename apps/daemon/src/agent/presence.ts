export interface SessionPresenceUpdate {
  sessionId: string
  userIds: string[]
}

/** Live attendance for one daemon. A person with several connections counts once. */
export class SessionPresence {
  readonly #watchers = new Map<string, Map<string, string>>()
  readonly #subscribers = new Map<string, Set<string>>()
  readonly #listeners = new Set<(update: SessionPresenceUpdate) => void>()
  readonly #attachmentListeners = new Set<(sessionId: string) => void>()

  watch(sessionId: string, connectionId: string, userId: string): void {
    let session = this.#watchers.get(sessionId)
    if (!session) {
      session = new Map()
      this.#watchers.set(sessionId, session)
    }
    if (session.get(connectionId) === userId) return
    session.set(connectionId, userId)
    this.#emit(sessionId)
    this.#attached(sessionId)
  }

  unwatch(sessionId: string, connectionId: string): void {
    const session = this.#watchers.get(sessionId)
    if (!session?.delete(connectionId)) return
    if (!session.size) this.#watchers.delete(sessionId)
    this.#emit(sessionId)
    this.#attached(sessionId)
  }

  disconnect(connectionId: string): void {
    for (const sessionId of [...this.#watchers.keys()]) this.unwatch(sessionId, connectionId)
    for (const sessionId of [...this.#subscribers.keys()]) this.unsubscribe(sessionId, connectionId)
  }

  /**
   * A connection now receiving this Session's events.
   *
   * Tracked separately from `watch`, which means "a person has this Session
   * open on screen". Subscribing is the broader and correct test for *could an
   * answer reach anybody*: it is the channel that carries a pending question
   * to a client, whether or not that Session is the one in view.
   */
  subscribe(sessionId: string, connectionId: string): void {
    let session = this.#subscribers.get(sessionId)
    if (!session) {
      session = new Set()
      this.#subscribers.set(sessionId, session)
    }
    if (session.has(connectionId)) return
    session.add(connectionId)
    this.#attached(sessionId)
  }

  unsubscribe(sessionId: string, connectionId: string): void {
    const session = this.#subscribers.get(sessionId)
    if (!session?.delete(connectionId)) return
    if (!session.size) this.#subscribers.delete(sessionId)
    this.#attached(sessionId)
  }

  /** Whether any client could be handed a question for this Session. */
  attached(sessionId: string): boolean {
    return !!this.#subscribers.get(sessionId)?.size || !!this.#watchers.get(sessionId)?.size
  }

  onAttachmentChange(listener: (sessionId: string) => void): () => void {
    this.#attachmentListeners.add(listener)
    return () => { this.#attachmentListeners.delete(listener) }
  }

  #attached(sessionId: string): void {
    for (const listener of this.#attachmentListeners) listener(sessionId)
  }

  userIds(sessionId: string): string[] {
    return [...new Set(this.#watchers.get(sessionId)?.values() ?? [])].sort()
  }

  visits(connectionId: string): { sessionId: string; userId: string }[] {
    return [...this.#watchers].flatMap(([sessionId, watchers]) => {
      const userId = watchers.get(connectionId)
      return userId ? [{ sessionId, userId }] : []
    })
  }

  snapshot(): SessionPresenceUpdate[] {
    return [...this.#watchers.keys()].map(sessionId => ({ sessionId, userIds: this.userIds(sessionId) }))
  }

  onChange(listener: (update: SessionPresenceUpdate) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  #emit(sessionId: string): void {
    const update = { sessionId, userIds: this.userIds(sessionId) }
    for (const listener of this.#listeners) listener(update)
  }
}
