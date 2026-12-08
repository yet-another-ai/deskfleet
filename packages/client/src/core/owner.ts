import type { OwnerRecord } from "injeca"

export type PluginSurface = "daemon" | "desktop-main" | "client" | "ui"

export type DeskfleetOwner =
  | ({ readonly kind: "daemon-host" } & OwnerRecord)
  | ({ readonly kind: "registration"; readonly serverUrl: string; readonly teamId: string } & OwnerRecord)
  | ({ readonly kind: "desktop-core" } & OwnerRecord)
  | ({ readonly kind: "desktop-account" } & OwnerRecord)
  | ({ readonly kind: "client-host"; readonly platform: string } & OwnerRecord)
  | ({ readonly kind: "ui-shell"; readonly mode: "main" | "preview" | "auth" } & OwnerRecord)
  | ({
    readonly kind: "plugin"
    readonly pluginId: string
    readonly surface: PluginSurface
    readonly builtin: boolean
  } & OwnerRecord)

export type PluginOwner = Extract<DeskfleetOwner, { readonly kind: "plugin" }>

const PLUGIN_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export function assertValidPluginId(pluginId: string): string {
  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new Error(`Invalid plugin identifier '${pluginId}': expected lowercase kebab-case`)
  }
  return pluginId
}

export const daemonHostOwner = (): DeskfleetOwner => ({ kind: "daemon-host" })

export const registrationOwner = (serverUrl: string, teamId: string): DeskfleetOwner => ({
  kind: "registration",
  serverUrl,
  teamId,
})

export const desktopCoreOwner = (): DeskfleetOwner => ({ kind: "desktop-core" })

export const desktopAccountOwner = (): DeskfleetOwner => ({ kind: "desktop-account" })

export const clientHostOwner = (platform: string): DeskfleetOwner => ({
  kind: "client-host",
  platform,
})

export const uiShellOwner = (mode: "main" | "preview" | "auth"): DeskfleetOwner => ({
  kind: "ui-shell",
  mode,
})

export function pluginOwner(options: {
  pluginId: string
  surface: PluginSurface
  builtin: boolean
}): PluginOwner {
  assertValidPluginId(options.pluginId)
  return {
    kind: "plugin",
    pluginId: options.pluginId,
    surface: options.surface,
    builtin: options.builtin,
  }
}

export function isPluginOwner(owner: OwnerRecord | undefined): owner is PluginOwner {
  return Boolean(
    owner
    && owner.kind === "plugin"
    && typeof owner.pluginId === "string"
    && PLUGIN_ID_PATTERN.test(owner.pluginId)
    && typeof owner.surface === "string"
    && typeof owner.builtin === "boolean",
  )
}

export function requirePluginOwner(owner: OwnerRecord | undefined): PluginOwner {
  if (!isPluginOwner(owner)) {
    throw new Error("Per-container plugin capability requires a plugin consumer container")
  }
  return owner
}
