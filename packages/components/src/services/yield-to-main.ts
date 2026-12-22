// Leave room for input and rendering even on high refresh rate displays.
export const mainThreadBudgetMs = 4

export function yieldToMain(): Promise<void> {
  // Queue a normal task. A chain of boosted scheduler.yield() continuations
  // can keep Electron's animation callbacks and display timer waiting.
  return globalThis.scheduler?.postTask?.(() => {}) ?? new Promise<void>(resolve => setTimeout(resolve, 0))
}
