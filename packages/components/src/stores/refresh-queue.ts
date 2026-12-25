type Read = (isLatest: () => boolean, owned: () => boolean) => Promise<void>
interface Entry { next?: Read; done: Promise<void> }

/** One reader per key. Collapse synchronous hints and re-read if invalidated during I/O. */
export function createRefreshQueue() {
  const entries = new Map<string, Entry>()

  function request(key: string, read: Read): Promise<void> {
    const active = entries.get(key)
    if (active) {
      active.next = read
      return active.done
    }
    const entry: Entry = {
      next: read,
      done: Promise.resolve().then(async () => {
        const owned = () => entries.get(key) === entry
        try {
          while (owned() && entry.next) {
            const run = entry.next
            entry.next = undefined
            // A later hint schedules another read. It need not invalidate a
            // versioned result that can already advance the visible state.
            await run(() => owned() && !entry.next, owned)
          }
        } finally {
          if (owned()) entries.delete(key)
        }
      }),
    }
    entries.set(key, entry)
    return entry.done
  }

  return {
    request,
    pending: (key: string) => entries.has(key),
    cancel: (key: string) => entries.delete(key),
    clear: () => entries.clear(),
  }
}
