/** Events can settle a promise after its creator returns. Shared with iOS 16,
 * where Promise.withResolvers is unavailable. */
export class Deferred<T = void> {
  resolve!: (value: T | PromiseLike<T>) => void
  reject!: (reason?: unknown) => void
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve
    this.reject = reject
  })
}
