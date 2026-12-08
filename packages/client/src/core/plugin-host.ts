import {
  createContainer,
  graph,
  observe,
  start,
  type Container,
  type KeyReference,
  type Logger,
  type UnitPhase,
} from "injeca"
import { assertValidPluginId, pluginOwner, type PluginSurface } from "./owner.ts"

export interface PluginDefinition {
  readonly id: string
  readonly surface: PluginSurface
  readonly builtin?: boolean
  setup(container: Container): void
}

export interface PluginBoundary {
  /** Private core keys isolated from every plugin container (including builtin system plugins). */
  readonly corePrivateKeys: readonly KeyReference[]
  /** System SDK keys visible to `builtin: true` system plugins and isolated from user-level plugins. */
  readonly systemSdkKeys: readonly KeyReference[]
}

const TRANSITIONAL_PHASES = new Set<UnitPhase>([
  "declared",
  "building",
  "starting",
  "retrying",
  "stopping",
])

/**
 * Mounts a plugin inside its own child container and enforces the two-tier privilege model
 * via `injeca`'s `isolate` list before any plugin setup code executes.
 */
export function mountPlugin(
  parent: Container,
  plugin: PluginDefinition,
  boundary: PluginBoundary,
  options?: { logger?: Logger },
): Container {
  assertValidPluginId(plugin.id)
  const builtin = plugin.builtin === true
  const isolate = builtin
    ? boundary.corePrivateKeys
    : [...boundary.corePrivateKeys, ...boundary.systemSdkKeys]
  const child = createContainer({
    parent,
    owner: pluginOwner({
      pluginId: plugin.id,
      surface: plugin.surface,
      builtin,
    }),
    isolate,
    ...(options?.logger ? { logger: options.logger } : {}),
  })
  plugin.setup(child)
  return child
}

/**
 * Starts plugin child containers and awaits convergence until all runnable units reach `running`,
 * while allowing plugins blocked on absent platform capabilities (e.g. `portsApiKey` on pure Web)
 * to remain quiescently `pending` without hanging host startup.
 *
 * Rejects immediately if any plugin unit enters `failed` or `conflict`.
 */
export async function startPluginContainers(
  root: Container,
  pluginContainers: readonly Container[],
): Promise<void> {
  if (pluginContainers.length === 0) return

  const pluginOwners = new Set(pluginContainers.map(container => container.owner))
  const detachWait = new AbortController()
  const detachReason = Symbol("plugin-convergence-quiesced")

  for (const child of pluginContainers) {
    void start(child, { signal: detachWait.signal }).catch(error => {
      if (error === detachReason) return
    })
  }

  await new Promise<void>((resolveReady, rejectReady) => {
    let settled = false
    let checkScheduled = false

    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      stopObserve()
      detachWait.abort(detachReason)
      if (error !== undefined) rejectReady(error)
      else resolveReady()
    }

    const inspect = (): void => {
      if (settled) return
      const allUnits = graph(root).units()
      for (const unit of allUnits) {
        if (!pluginOwners.has(unit.owner)) continue
        if (unit.phase === "failed") {
          const explanation = graph(root).explain(unit.key)
          const failedBlocker = explanation.blockers.find(blocker => blocker.kind === "failed" || blocker.kind === "failed-dependency")
          const cause = failedBlocker && "error" in failedBlocker ? failedBlocker.error : undefined
          finish(cause instanceof Error ? cause : new Error(`Plugin unit '${unit.key}' failed to start`, { cause }))
          return
        }
        if (unit.phase === "conflict") {
          finish(new Error(`Plugin unit '${unit.key}' has conflicting exclusive providers`))
          return
        }
      }

      if (allUnits.some(unit => TRANSITIONAL_PHASES.has(unit.phase))) return
      finish()
    }

    const scheduleCheck = (): void => {
      if (settled || checkScheduled) return
      checkScheduled = true
      queueMicrotask(() => {
        checkScheduled = false
        // A second microtask lets injeca's reconciler drain newly unblocked dependents first.
        queueMicrotask(inspect)
      })
    }

    const stopObserve = observe(root, () => {
      scheduleCheck()
    })
    scheduleCheck()
  })
}
