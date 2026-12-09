import { getClient } from "@deskfleet/client/platform"
import { peek, type Container, type ProvidedKey } from "injeca"
import {
  defineComponent,
  h,
  hasInjectionContext,
  inject,
  markRaw,
  provide,
  type AsyncComponentLoader,
  type Component,
  type InjectionKey,
} from "vue"
import { useUiShell } from "../core/container.ts"
import { defineRecoverableAsyncComponent } from "../services/async-component.ts"

export const pluginContainerInjectionKey: InjectionKey<Container> = Symbol("deskfleet.pluginContainer")

export interface UiPluginViewHelper {
  <T extends Component>(component: T): T
  lazy(loader: AsyncComponentLoader, name?: string): Component
}

export interface UiPluginContext {
  readonly view: UiPluginViewHelper
}

export type UiPluginSetup = (container: Container, ui: UiPluginContext) => void

/**
 * Wraps a Vue component so its subtree resolves `usePluginService(key)` against the owning
 * plugin's isolated `injeca` child container (`isolate` boundaries remain physically enforced).
 */
export function wrapPluginComponent<T extends Component>(container: Container, component: T): T {
  const raw = markRaw(component)
  return markRaw(defineComponent({
    name: "PluginContainerScope",
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      provide(pluginContainerInjectionKey, container)
      return () => h(raw, attrs, slots)
    },
  })) as unknown as T
}

export function createUiPluginViewHelper(container: Container): UiPluginViewHelper {
  const view = (<T extends Component>(component: T): T =>
    wrapPluginComponent(container, component)) as UiPluginViewHelper
  view.lazy = (loader: AsyncComponentLoader, name?: string): Component =>
    wrapPluginComponent(
      container,
      defineRecoverableAsyncComponent(loader, {
        ...(name ? { name } : {}),
        allowReload: () => getClient().platform === "web",
      }),
    )
  return view
}

export function useOptionalPluginService<T>(key: ProvidedKey<string, T, any>): T | undefined {
  const scopedContainer = hasInjectionContext()
    ? inject(pluginContainerInjectionKey, undefined)
    : undefined
  // When mounted inside a wrapped plugin component, resolve strictly from `scopedContainer`
  // so `injeca`'s `isolate` list cannot be bypassed via the host UiShell container.
  const target = scopedContainer ?? useUiShell().container
  const result = peek(target, key)
  return result.kind === "resolved" ? result.value : undefined
}

export function usePluginService<T>(key: ProvidedKey<string, T, any>): T {
  const value = useOptionalPluginService(key)
  if (value === undefined) {
    throw new Error(`Plugin service '${key.key}' is not available in the current container scope`)
  }
  return value
}
