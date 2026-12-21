import { defineKey } from "injeca"
import { assertValidPluginId } from "../core/owner.ts"

export interface KeyValueStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface PluginStorage {
  readonly pluginId: string
  readonly namespace: string
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
  getJson<T>(key: string): T | undefined
  setJson(key: string, value: unknown): void
}

export const pluginStorageKey = defineKey<PluginStorage>("deskfleet:client:sdk:storage", {
  exclusive: true,
})

export function createMemoryStorage(): KeyValueStorageLike {
  const entries = new Map<string, string>()
  return {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value) },
    removeItem: key => { entries.delete(key) },
  }
}

export function createScopedPluginStorage(backend: KeyValueStorageLike, pluginId: string): PluginStorage {
  const namespace = `deskfleet.plugin.${assertValidPluginId(pluginId)}.`
  const qualify = (key: string): string => {
    if (!key.trim() || key.includes("\0")) {
      throw new Error("Invalid plugin storage key")
    }
    return `${namespace}${key}`
  }

  return {
    pluginId,
    namespace,
    get(key) {
      const qualified = qualify(key)
      try { return backend.getItem(qualified) }
      catch { return null }
    },
    set(key, value) {
      backend.setItem(qualify(key), value)
    },
    remove(key) {
      backend.removeItem(qualify(key))
    },
    getJson<T>(key: string): T | undefined {
      const raw = this.get(key)
      if (raw === null) return undefined
      try { return JSON.parse(raw) as T }
      catch { return undefined }
    },
    setJson(key, value) {
      this.set(key, JSON.stringify(value))
    },
  }
}
