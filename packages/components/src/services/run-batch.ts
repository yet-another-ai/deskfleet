/** Callers own each item's outcome and recheck scope before dispatch. */
export async function runBatch<T>(items: readonly T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values()
  const worker = async () => {
    for (;;) {
      const item = queue.next()
      if (item.done) return
      await run(item.value)
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker))
}
