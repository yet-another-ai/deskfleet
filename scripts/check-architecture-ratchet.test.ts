import assert from "node:assert/strict"
import test from "node:test"
import {
  checkArchitectureRatchet,
  extractDesktopApiFields,
  MAX_OPEN_MACHINE_LET_DECLARATIONS,
  MAX_OPEN_MACHINE_NEW_EXPRESSIONS,
} from "./check-architecture-ratchet.ts"

function check(path: string, content: string): string[] {
  return checkArchitectureRatchet([{ path, content }])
}

test("forbids injeca/global and global injeca helpers across runtime and test files", () => {
  assert.deepEqual(check("packages/client/src/plugins/demo/plugin.ts", `import { provide } from "injeca/global"`), [
    "packages/client/src/plugins/demo/plugin.ts: importing 'injeca/global' is forbidden; use explicit createContainer() instances",
  ])
  assert.deepEqual(check("packages/client/src/core/container.test.ts", `import { injeca, getContainer } from "injeca"`), [
    "packages/client/src/core/container.test.ts: importing global helper 'injeca' from 'injeca' is forbidden; pass explicit containers",
    "packages/client/src/core/container.test.ts: importing global helper 'getContainer' from 'injeca' is forbidden; pass explicit containers",
  ])
  assert.deepEqual(check("packages/client/src/core/container.ts", `import * as injecaNs from "injeca"`), [
    "packages/client/src/core/container.ts: namespace import from 'injeca' is forbidden; import explicit container primitives instead",
  ])
  assert.deepEqual(
    check("packages/client/src/core/container.ts", `import { createContainer, defineKey, provide, start } from "injeca"`),
    [],
  )
})

test("freezes flat files in apps/desktop/src/main/ while allowing core, sdk, plugins, and tests", () => {
  assert.deepEqual(check("apps/desktop/src/main/brand-new-feature.ts", `export const x = 1`), [
    "apps/desktop/src/main/brand-new-feature.ts: flat file in apps/desktop/src/main/ is forbidden; place new modules under apps/desktop/src/main/{core,sdk,plugins}/",
  ])
  assert.deepEqual(check("apps/desktop/src/main/brand-new-feature.test.ts", `export const x = 1`), [])
  assert.deepEqual(check("apps/desktop/src/main/plugins/ports/plugin.ts", `export const x = 1`), [])
  assert.deepEqual(check("apps/desktop/src/main/ipc.ts", `export const x = 1`), [])
})

test("keeps domain *-controller.ts modules free of injeca imports", () => {
  assert.deepEqual(check("apps/desktop/src/main/local-agent-controller.ts", `import { defineKey } from "injeca"`), [
    "apps/desktop/src/main/local-agent-controller.ts: domain controller cannot import 'injeca'; keep injeca wiring in core/ or plugins/*/plugin.ts",
  ])
  assert.deepEqual(check("packages/client/src/ports-controller.ts", `export class PortForwards {}`), [])
})

test("blocks plugins from importing core and restricts sdk/system to designated system plugins", () => {
  assert.deepEqual(
    check("packages/components/src/plugins/ports/plugin.ts", `import { uiShellStateCoreKey } from "../../core/keys.ts"`),
    ["packages/components/src/plugins/ports/plugin.ts: plugin module cannot import core module '../../core/keys.ts'; depend on sdk keys instead"],
  )
  assert.deepEqual(
    check("packages/components/src/plugins/web-preview/plugin.ts", `import { CLIENT_CORE_PRIVATE_KEYS } from "@deskfleet/client/core/keys"`),
    ["packages/components/src/plugins/web-preview/plugin.ts: plugin module cannot import core module '@deskfleet/client/core/keys'; depend on sdk keys instead"],
  )
  assert.deepEqual(
    check("packages/components/src/plugins/ports/plugin.ts", `import { remoteControlToolsSystemKey } from "../../sdk/system/index.ts"`),
    [],
  )
  assert.deepEqual(
    check("packages/components/src/plugins/preview/plugin.ts", `import { sessionSurfaceSystemKey } from "../../sdk/system/index.ts"`),
    [],
  )
  assert.deepEqual(
    check("packages/components/src/plugins/web-preview/plugin.ts", `import { sessionSurfaceSystemKey } from "../../sdk/system/index.ts"`),
    ["packages/components/src/plugins/web-preview/plugin.ts: user-level plugin 'web-preview' cannot import system SDK '../../sdk/system/index.ts'; use the public sdk surface"],
  )
  assert.deepEqual(
    check("packages/components/src/plugins/web-preview/plugin.ts", `import { clientHostEnvironmentSystemKey } from "@deskfleet/client/sdk/system/index"`),
    ["packages/components/src/plugins/web-preview/plugin.ts: user-level plugin 'web-preview' cannot import system SDK '@deskfleet/client/sdk/system/index'; use the public sdk surface"],
  )
})

test("freezes direct getMainIpc/getWindowIpc and app will-quit callers", () => {
  assert.deepEqual(check("apps/desktop/src/main/plugins/ports/plugin.ts", `const ctx = getMainIpc()`), [
    "apps/desktop/src/main/plugins/ports/plugin.ts: direct getMainIpc()/getWindowIpc() call is forbidden; inject pluginMainEventaKey instead",
  ])
  assert.deepEqual(check("apps/desktop/src/main/plugins/ports/plugin.ts", `app.once("will-quit", () => {})`), [
    `apps/desktop/src/main/plugins/ports/plugin.ts: direct app.on|once("will-quit") is forbidden; use injeca on("stop") or effect teardown`,
  ])
})

test("freezes DeskfleetDesktopApi top-level fields, client.ts procedural wiring, and openMachine() growth", () => {
  const apiSource = [
    "export interface DeskfleetDesktopApi {",
    "  platform: 'darwin' | 'linux' | 'win32' | 'web'",
    "  target?: { id: string; local: boolean }",
    "  brandNewCapability?: { run(): Promise<void> }",
    "}",
  ].join("\n")
  assert.deepEqual(extractDesktopApiFields(apiSource), ["platform", "target", "brandNewCapability"])
  assert.deepEqual(check("packages/client/src/desktop-api.ts", apiSource), [
    "packages/client/src/desktop-api.ts: new top-level field 'brandNewCapability' on DeskfleetDesktopApi is forbidden; expose plugin capabilities via injeca SDK keys",
  ])

  assert.deepEqual(
    check("apps/desktop/src/main/client.ts", `const closers = []; installBrandNewFeature()`),
    [
      "apps/desktop/src/main/client.ts: manual closers/syncCleanups arrays are forbidden; register lifecycle teardown in injeca containers",
      "apps/desktop/src/main/client.ts: new procedural call 'installBrandNewFeature(...)' is forbidden; wire new features as injeca plugins",
    ],
  )

  const tooManyLets = Array.from({ length: MAX_OPEN_MACHINE_LET_DECLARATIONS + 1 }, (_, i) => `  let s${i}: unknown`).join("\n")
  const tooManyNews = Array.from({ length: MAX_OPEN_MACHINE_NEW_EXPRESSIONS + 1 }, () => `  new Error("x")`).join("\n")
  const runtimeSource = `async function openMachine() {\n${tooManyLets}\n${tooManyNews}\n  new BrandNewService()\n}\ntype Machine = unknown`
  const runtimeErrors = check("apps/daemon/src/machine/runtime.ts", runtimeSource)
  assert.equal(runtimeErrors.length, 3)
  assert.match(runtimeErrors[0]!, /BrandNewService/u)
  assert.match(runtimeErrors[1]!, /'new' instantiations/u)
  assert.match(runtimeErrors[2]!, /mutable 'let' declarations/u)
})
