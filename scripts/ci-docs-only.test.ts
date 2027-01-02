import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import { runInNewContext } from "node:vm"
import {
  classifyChanges,
  classifyDocumentation,
  isAndroidPath,
  isBackendPath,
  isDocumentationDiff,
  isIosPath,
  isNixServerPath,
  isOhosPath,
  isPackagingPath,
  isPlatformPath,
  isSpecPath,
  isSpecsOnlyDiff,
  isSuperAgentPath,
} from "./ci-docs-only.ts"

const sha = "a".repeat(40)
const record = (file: string, old = "100644", next = "100644", status = "M") =>
  `:${old} ${next} ${sha} ${sha} ${status}\0${file}\0`

test("only ordinary documentation files qualify", () => {
  for (const file of ["README.md", "AGENTS.md", "CONTRIBUTING.md", "docs/architecture.md", "agents/docs/ci.md"])
    assert.equal(isDocumentationDiff(record(file)), true, file)
  for (const file of ["Cargo.lock", "mise.lock", "apm.yml", ".agents/skills/rust-skills/SKILL.md",
    ".github/workflows/ci.yml", "scripts/check.ts", "docs/config.ts", "docs/icon.svg", "docs/a.md\ncode.rs"])
    assert.equal(isDocumentationDiff(record(file)), false, file)
  assert.equal(isDocumentationDiff(record("README.md", "000000", "100644", "A")), true)
  assert.equal(isDocumentationDiff(record("README.md", "100644", "000000", "D")), true)
  for (const mode of ["100755", "120000", "160000"]) {
    assert.equal(isDocumentationDiff(record("README.md", "100644", mode)), false)
    assert.equal(isDocumentationDiff(record("README.md", mode, "000000", "D")), false)
  }
  for (const raw of ["", "bad\0README.md\0", record("README.md").slice(0, -1), record("README.md") + record("Cargo.toml")])
    assert.equal(isDocumentationDiff(raw), false)
})

function temporary(context: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "deskfleet-ci-"))
  context.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test("classifies complete PR and push changes, including removals during renames", context => {
  const cwd = temporary(context)
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trim()
  const save = (file: string, content: string) => {
    const full = join(cwd, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const snapshot = () => { git("add", "."); git("commit", "-qm", "Fixture"); return git("rev-parse", "HEAD") }
  const push = (before: string, after: string) => classifyDocumentation("push", "refs/heads/main", { before, after }, cwd)
  git("init", "-q", "-b", "main")
  save("README.md", "docs\n")
  save("source.rs", "source\n")
  const initial = snapshot()
  git("checkout", "-qb", "topic")
  save("README.md", "updated docs\n")
  const docs = snapshot()
  assert.equal(push(initial, docs), true)
  git("checkout", "-q", "main")
  save("source.rs", "main changed\n")
  const main = snapshot()
  const pr = (head: string) => classifyDocumentation("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: main }, head: { sha: head } }
  }, cwd)
  assert.equal(pr(docs), true, "unrelated base changes do not belong to the PR")
  git("checkout", "-q", "topic")
  save("source.rs", "topic changed\n")
  snapshot()
  save("README.md", "last commit only changes docs\n")
  const code = snapshot()
  assert.equal(pr(code), false, "the last commit cannot hide earlier source changes")
  git("rm", "README.md")
  git("mv", "source.rs", "README.md")
  assert.equal(push(code, snapshot()), false, "moving source into docs checks both paths")
  assert.equal(push(docs, docs), false)
  assert.equal(push("0".repeat(40), docs), false)
  assert.equal(push(sha, docs), false)
})

test("packaging, Nix server, Super Agent, and mobile detectors route to their owning workflows", () => {
  for (const file of [
    "apps/desktop/package.json",
    "apps/server/Dockerfile",
    "apps/desktop/electron-builder.yml",
    "apps/desktop/electron-builder.release.yml",
    "apps/desktop/build/entitlements.mac.plist",
    "apps/desktop/build/windows-desktop-service.nsh",
    "apps/desktop/scripts/stage-native-ui.ts",
    "apps/desktop/scripts/stage-mac-share-extension.ts",
    "apps/desktop/native/macos-share/ShareViewController.swift",
    "apps/desktop/scripts/stage-windows-service.ts",
    "apps/desktop/scripts/stage-auv.ts",
    "scripts/stage-native-binaries.ts",
    "scripts/package-macos-desktop.ts",
    "scripts/windows-service-signing.ts",
    ".github/actions/setup-apple-cross/action.yml",
    "scripts/smoke-super-agent-image.ts",
    "scripts/smoke-server-image.ts",
    "scripts/fixtures/image-smoke.ts",
    "nix/super-agent.nix",
    "nix/super-agent-image.nix",
    "apps/super-agent/agent/agent.ts",
    "tsconfig.json",
    "apps/server/src/cloud_agent/client.rs",
    "scripts/package-linux-release.ts",
    "scripts/check-linux-release.ts",
    "scripts/ci-apt-install.sh",
    "packaging/aur/PKGBUILD.in",
    "packaging/linux/deb-control.in",
    ".github/workflows/build.yml",
    ".github/workflows/publish.yml",
    ".github/workflows/linux-packages.yml",
    "flake.nix",
    "flake.lock",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "patches/pi-acp@0.0.34.patch",
    "apps/web/package.json",
    "apps/daemon/package.json",
    "packages/client/package.json",
    "packages/components/package.json",
    "mise.toml",
    "mise.lock",
    "mise.ci.toml",
  ]) assert.equal(isPackagingPath(file), true, `packaging:${file}`)

  for (const file of [
    "apps/desktop/src/main/index.ts",
    "apps/desktop/scripts/dev.ts",
    "apps/desktop/README.md",
    "apps/web/src/App.vue",
    "apps/web/README.md",
    "apps/web/android/app/build.gradle.kts",
    "apps/web/ios/App/App.xcodeproj/project.pbxproj",
    "scripts/build-android-viewer.ts",
    "scripts/build-ios-viewer.ts",
    "scripts/package-ios-release.ts",
    "scripts/check.ts",
    ".github/workflows/ci.yml",
    ".github/workflows/nix-server.yml",
  ]) assert.equal(isPackagingPath(file), false, `not-packaging:${file}`)

  for (const file of [
    "flake.nix",
    "flake.lock",
    "nix/server.nix",
    "nix/web.nix",
    ".github/workflows/nix-server.yml",
    "scripts/smoke-server-image.ts",
    "Cargo.toml",
    "Cargo.lock",
    "apps/server/src/main.rs",
    "crates/control-store/src/lib.rs",
    "crates/model/src/session.rs",
    "crates/protocol/src/control/mod.rs",
    "crates/capture/Cargo.toml",
    "packages/mcp/src/remote-tools.json",
    "vendor/portable-pty/src/lib.rs",
    "vendor/webrtc/Cargo.toml",
    "packages/capacitor-bridge/package.json",
    "packages/protocol/package.json",
    "apps/web/vite.config.ts",
    "tsconfig.json",
    "pnpm-lock.yaml",
    "mise.toml",
    "mise.lock",
  ]) assert.equal(isNixServerPath(file), true, `nix-server:${file}`)
  for (const file of [
    "apps/desktop/electron-builder.yml",
    "apps/super-agent/agent/agent.ts",
    "apps/daemon/src/main.ts",
    "crates/capture/src/x11.rs",
    "vendor/webrtc/src/peer_connection/driver.rs",
    "apps/web/ios/App/Info.plist",
    "packaging/linux/deb-control.in",
  ]) assert.equal(isNixServerPath(file), false, `not-nix-server:${file}`)

  for (const file of [
    "apps/super-agent/agent/agent.ts",
    "apps/server/src/cloud_agent/client.rs",
    "nix/super-agent.nix",
    "nix/super-agent-image.nix",
    "scripts/smoke-super-agent-image.ts",
    "pnpm-lock.yaml",
    "flake.nix",
  ]) assert.equal(isSuperAgentPath(file), true, `super-agent:${file}`)
  for (const file of [
    "apps/desktop/electron-builder.yml",
    "packaging/linux/deb-control.in",
    "apps/web/android/app/build.gradle.kts",
  ]) assert.equal(isSuperAgentPath(file), false, `not-super-agent:${file}`)

  for (const file of [
    "apps/web/android/app/build.gradle.kts",
    "apps/web/capacitor.config.ts",
    "packages/capacitor-bridge/android/build.gradle",
    "crates/desktop-viewer/src/lib.rs",
    "crates/viewer-controls/src/lib.rs",
    "scripts/build-android-viewer.ts",
    "vendor/webrtc/src/peer_connection/driver.rs",
    ".github/actions/setup-gradle-mirror/ci-maven-mirror.gradle",
    "Cargo.lock",
  ]) assert.equal(isAndroidPath(file), true, `android:${file}`)
  for (const file of [
    "apps/web/ios/App/Info.plist",
    "apps/desktop/src/main/index.ts",
    "apps/server/src/main.rs",
    "apps/web/src/App.vue",
  ]) assert.equal(isAndroidPath(file), false, `not-android:${file}`)

  for (const file of [
    "apps/web/ios/App/App.xcodeproj/project.pbxproj",
    "apps/web/capacitor.config.ts",
    "packages/capacitor-bridge/ios/Sources/DeskFleetBridge/Plugin.swift",
    "crates/desktop-viewer/src/lib.rs",
    "crates/viewer-controls/src/lib.rs",
    "scripts/build-ios-viewer.ts",
    "vendor/webrtc/src/peer_connection/driver.rs",
    "scripts/package-ios-release.ts",
    "scripts/app-store-connect.ts",
    "scripts/prepare-ios-signing.ts",
    "scripts/publish-ios-release.ts",
    ".github/actions/setup-apple-cross/action.yml",
    "Cargo.lock",
  ]) assert.equal(isIosPath(file), true, `ios:${file}`)
  for (const file of [
    "apps/web/android/app/build.gradle.kts",
    "apps/desktop/src/main/index.ts",
    "apps/server/src/main.rs",
    "apps/web/src/App.vue",
  ]) assert.equal(isIosPath(file), false, `not-ios:${file}`)

  for (const file of [
    "apps/web/ohos/build-profile.json5",
    "apps/web/ohos/entry/src/main/ets/entryability/EntryAbility.ets",
    "apps/web/capacitor.config.ts",
    "packages/capacitor-bridge/ohos/src/main/ets/DeskFleetBridgePlugin.ets",
    "crates/desktop-viewer/src/ohos.rs",
    "crates/viewer-controls/src/lib.rs",
    "crates/pyrowave/src/lib.rs",
    "vendor/pyrowave/Granite/vulkan/context.cpp",
    "scripts/build-ohos-viewer.ts",
    "scripts/prepare-ohos-nsh.ts",
    "vendor/webrtc/src/peer_connection/driver.rs",
    ".github/actions/setup-ohos-sdk/action.yml",
    "Cargo.lock",
  ]) assert.equal(isOhosPath(file), true, `ohos:${file}`)
  for (const file of [
    "apps/web/android/app/build.gradle.kts",
    "apps/web/ios/App/Info.plist",
    "apps/desktop/src/main/index.ts",
    "apps/server/src/main.rs",
    "apps/web/src/App.vue",
  ]) assert.equal(isOhosPath(file), false, `not-ohos:${file}`)
})

test("classifies draft PRs, granular packaging/mobile paths, and main pushes", context => {
  const cwd = temporary(context)
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trim()
  const save = (file: string, content: string) => {
    const full = join(cwd, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const snapshot = () => { git("add", "."); git("commit", "-qm", "Fixture"); return git("rev-parse", "HEAD") }
  const baseFlags = {
    docsOnly: false,
    specsOnly: false,
    runBuild: false,
    runNixServer: false,
    runSuperAgent: false,
    runAndroid: false,
    runIos: false,
    runOhos: false,
    allPlatforms: false,
    runBackend: false,
  }
  git("init", "-q", "-b", "main")
  save("README.md", "docs\n")
  save("source.rs", "source\n")
  const initial = snapshot()
  git("checkout", "-qb", "topic")
  save("source.rs", "modified source\n")
  const code = snapshot()

  // Standard Rust source change triggers platform matrix and backend integration, but skips mobile and packaging
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: initial }, head: { sha: code } }
  }, cwd), { ...baseFlags, allPlatforms: true, runBackend: true })

  // Push to main uses the same path-based classification for code changes
  assert.deepEqual(classifyChanges("push", "refs/heads/main", {
    before: initial, after: code
  }, cwd), { ...baseFlags, allPlatforms: true, runBackend: true })

  // Website-only non-Markdown change skips Windows/macOS, backend, mobile, and packaging
  save("docs/.vitepress/config.ts", "export default {}\n")
  const websiteCodeSha = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: code }, head: { sha: websiteCodeSha } }
  }, cwd), baseFlags)

  // Shared UI or Web frontend change skips Windows/macOS, mobile, and packaging,
  // but runs the Linux backend job so built Web and Electron client smoke tests execute.
  save("packages/components/src/stores/agent-sessions.ts", "export const ok = true\n")
  const componentsSha = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: websiteCodeSha }, head: { sha: componentsSha } }
  }, cwd), { ...baseFlags, runBackend: true })

  save("apps/web/src/App.vue", "<template>hello</template>\n")
  const frontendSha = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: componentsSha }, head: { sha: frontendSha } }
  }, cwd), { ...baseFlags, runBackend: true })

  // Draft PR skips runtime matrix, mobile, backend, and packaging
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: initial }, head: { sha: code }, draft: true }
  }, cwd), baseFlags)

  // iOS-only change runs iOS tests/build without triggering Linux desktop packaging, Nix server, Android, or OHOS
  save("apps/web/ios/App/App/Info.plist", "<plist/>\n")
  const iosSha = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: frontendSha }, head: { sha: iosSha } }
  }, cwd), { ...baseFlags, runIos: true })

  // OHOS-only ArkTS change runs OHOS tests/build without triggering desktop fan-out, Android, or iOS
  save("apps/web/ohos/entry/src/main/ets/entryability/EntryAbility.ets", "export default class EntryAbility {}\n")
  const ohosSha = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: iosSha }, head: { sha: ohosSha } }
  }, cwd), { ...baseFlags, runOhos: true })

  // Desktop electron-builder change triggers desktop packaging without Nix server, Super Agent, or mobile builds
  save("apps/desktop/electron-builder.yml", "appId: test\n")
  const desktopPackaging = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: ohosSha }, head: { sha: desktopPackaging } }
  }, cwd), { ...baseFlags, runBuild: true, allPlatforms: true, runBackend: true })

  // A pnpm lockfile update triggers packaging, Nix server, Super Agent, and mobile jobs
  save("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
  const lockfileSha = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: desktopPackaging }, head: { sha: lockfileSha } }
  }, cwd), {
    ...baseFlags,
    runBuild: true,
    runNixServer: true,
    runSuperAgent: true,
    runAndroid: true,
    runIos: true,
    runOhos: true,
    allPlatforms: true,
    runBackend: true,
  })

  // Packaging change in Draft PR still skips release build until ready
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: initial }, head: { sha: desktopPackaging }, draft: true }
  }, cwd), baseFlags)

  // Main push after a cancelled iOS commit expands the diff back to the last passing main CI commit
  save("README.md", "docs-only follow-up commit\n")
  const docsFollowup = snapshot()
  assert.deepEqual(classifyChanges("push", "refs/heads/main", {
    before: iosSha, after: docsFollowup,
  }, cwd, { mainBaseSha: frontendSha, requireMainBaseSha: true }), {
    ...baseFlags,
    runBuild: true,
    runNixServer: true,
    runSuperAgent: true,
    runAndroid: true,
    runIos: true,
    runOhos: true,
    allPlatforms: true,
    runBackend: true,
  })
  // A cancelled iOS-only commit followed by a docs-only commit still keeps iOS validation active
  git("checkout", "-q", iosSha)
  save("README.md", "docs follow-up on top of ios only\n")
  const docsOnIos = snapshot()
  assert.deepEqual(classifyChanges("push", "refs/heads/main", {
    before: iosSha, after: docsOnIos,
  }, cwd, { mainBaseSha: frontendSha, requireMainBaseSha: true }), {
    ...baseFlags,
    runIos: true,
  })
  // Missing or unresolved mainBaseSha when required fails closed to full validation
  assert.deepEqual(classifyChanges("push", "refs/heads/main", {
    before: iosSha, after: docsOnIos,
  }, cwd, { requireMainBaseSha: true }), {
    docsOnly: false,
    specsOnly: false,
    runBuild: true,
    runNixServer: true,
    runSuperAgent: true,
    runAndroid: true,
    runIos: true,
    runOhos: true,
    allPlatforms: true,
    runBackend: true,
  })
})

test("native mobile sources retain their platform checks without desktop fan-out", () => {
  for (const path of [
    "apps/web/ios/App/App/RootViewController.swift",
    "apps/web/ios/App/BroadcastUpload/Info.plist",
    "apps/web/ios/App/ShareExtension/ShareViewController.swift",
    "apps/web/android/app/src/main/java/io/deskfleet/MainActivity.kt",
    "apps/web/android/app/src/main/res/values/strings.xml",
    "apps/web/ohos/entry/src/main/ets/entryability/EntryAbility.ets",
    "apps/web/ohos/entry/src/main/module.json5",
    "apps/web/ohos/AppScope/resources/base/media/layered_image.json",
  ]) {
    assert.equal(isPlatformPath(path), false, path)
    assert.equal(isIosPath(path), path.startsWith("apps/web/ios/"))
    assert.equal(isAndroidPath(path), path.startsWith("apps/web/android/"))
    assert.equal(isOhosPath(path), path.startsWith("apps/web/ohos/"))
  }
  assert.equal(isPlatformPath("apps/web/ios/App/CapApp-SPM/Package.swift"), true)
  assert.equal(isPlatformPath("apps/web/android/app/src/main/rust/lib.rs"), true)
  assert.equal(isPlatformPath("apps/web/ohos/build-profile.json5"), true)
})

test("platform and backend detectors cover shared actions, protocol, frontend, and build-env paths", () => {
  for (const file of [
    ".github/actions/setup-build/action.yml",
    ".config/build-env/macos.toml",
    ".config/build-env/linux.toml",
    ".github/actions/setup-mise/action.yml",
    ".github/workflows/test.yml",
    "buf.yaml",
    "buf.gen.yaml",
    "mise.toml",
    "mise.ci.toml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "packages/agents/core/src/index.ts",
    "packages/capacitor-bridge/src/index.ts",
    "packages/client/src/file-transfers.ts",
    "packages/mcp/src/index.ts",
    "packages/protocol/src/agent.ts",
    "proto/deskfleet/input/v1/input.proto",
  ]) {
    assert.equal(isPlatformPath(file), true, `platform:${file}`)
    assert.equal(isBackendPath(file), true, `backend:${file}`)
  }
  for (const file of [
    "apps/web/capacitor.config.ts",
    "apps/web/android/app/build.gradle.kts",
    "apps/web/ios/App/App.xcodeproj/project.pbxproj",
    "packages/capacitor-bridge/ios/Sources/DeskFleetBridge/Plugin.swift",
  ]) {
    assert.equal(isPlatformPath(file), true, `platform:${file}`)
    assert.equal(isBackendPath(file), false, `backend:${file}`)
  }
  for (const file of [
    "apps/web/src/App.vue",
    "apps/web/index.html",
    "apps/web/vite.config.ts",
    "packages/components/src/App.vue",
    "packages/components/src/stores/agent-sessions.ts",
    "packages/components/locales/en-US.json",
  ]) {
    assert.equal(isPlatformPath(file), false, `platform:${file}`)
    assert.equal(isBackendPath(file), true, `backend:${file}`)
  }
  for (const file of ["docs/guide.md", "docs/.vitepress/config.ts", "README.md"]) {
    assert.equal(isPlatformPath(file), false, `platform:${file}`)
    assert.equal(isBackendPath(file), false, `backend:${file}`)
  }
})

test("model-only changes select backend CI for Rust replay and skip packaging", context => {
  const cwd = temporary(context)
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trim()
  const save = (file: string, content: string) => {
    const full = join(cwd, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const snapshot = () => { git("add", "."); git("commit", "-qm", "Fixture"); return git("rev-parse", "HEAD") }
  git("init", "-q", "-b", "main")
  save("README.md", "docs\n")
  save("source.rs", "source\n")
  const initial = snapshot()
  save("specs/client_session_history.qnt", "module client_session_history {}\n")
  save("agents/docs/control-plane-verification.md", "plan\n")
  const specs = snapshot()
  const specsOnly = {
    docsOnly: false,
    specsOnly: true,
    runBuild: false,
    runNixServer: false,
    runSuperAgent: false,
    runAndroid: false,
    runIos: false,
    runOhos: false,
    allPlatforms: false,
    runBackend: false,
  }
  const websiteAndSpecs = { ...specsOnly, specsOnly: false }
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: initial }, head: { sha: specs } }
  }, cwd), specsOnly)
  assert.deepEqual(classifyChanges("push", "refs/heads/main", { before: initial, after: specs }, cwd), specsOnly)
  save("docs/content/guide/index.md", "website guide\n")
  const website = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: initial }, head: { sha: website } }
  }, cwd), websiteAndSpecs)
  assert.deepEqual(classifyChanges("push", "refs/heads/main", { before: initial, after: website }, cwd), websiteAndSpecs)
  save("source.rs", "changed\n")
  const mixed = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: initial }, head: { sha: mixed } }
  }, cwd), { ...websiteAndSpecs, allPlatforms: true, runBackend: true })
  save("specs/rpc_replacement.qnt", "module rpc_replacement {}\n")
  const rust = snapshot()
  assert.deepEqual(classifyChanges("pull_request", "refs/pull/1/merge", {
    pull_request: { base: { sha: mixed }, head: { sha: rust } }
  }, cwd), { ...specsOnly, runBackend: true })
  assert.deepEqual(classifyChanges("push", "refs/heads/main", { before: mixed, after: rust }, cwd), {
    ...specsOnly, runBackend: true,
  })
  for (const name of ["grant_lifecycle", "route_fence", "server_inbox_progress", "mux_streams"]) {
    assert.equal(isBackendPath(`specs/${name}.qnt`), true)
  }
})

test("spec-only changes can include engineering docs", () => {
  assert.equal(isSpecPath("specs/grant_lifecycle.qnt"), true)
  assert.equal(isSpecPath("specs/notes.md"), false)
  assert.equal(isSpecPath("apps/daemon/src/grant_lifecycle.qnt"), false)
  const spec = record("specs/grant_lifecycle.qnt")
  assert.equal(isSpecsOnlyDiff(spec), true)
  assert.equal(isSpecsOnlyDiff(spec + record("agents/docs/control-plane-verification.md")), true)
  assert.equal(isSpecsOnlyDiff(record("agents/docs/ci.md")), false, "documentation alone is not a spec change")
  assert.equal(isSpecsOnlyDiff(spec + record("apps/server/src/peers.rs")), false)
  assert.equal(isSpecsOnlyDiff(record("specs/grant_lifecycle.qnt", "100644", "120000")), false)
})

test("manual Test workflow_dispatch declares full matrix and backend defaults", () => {
  const yaml = workflowYaml("../.github/workflows/test.yml")
  const dispatch = yaml.match(/^on:\n([\s\S]*?)^permissions:/m)?.[1]
  assert.ok(dispatch, "Missing workflow on: block")
  assert.match(dispatch, /workflow_dispatch:\n(?: {4}.+\n)*? {4}inputs:/)
  assert.match(dispatch, /workflow_dispatch:[\s\S]*?all_platforms:[\s\S]*?default:\s*true/)
  assert.match(dispatch, /workflow_dispatch:[\s\S]*?run_backend:[\s\S]*?default:\s*true/)
  assert.match(dispatch, /workflow_dispatch:[\s\S]*?run_android:[\s\S]*?default:\s*true/)
  assert.match(dispatch, /workflow_dispatch:[\s\S]*?run_ios:[\s\S]*?default:\s*true/)
  assert.match(dispatch, /workflow_dispatch:[\s\S]*?run_ohos:[\s\S]*?default:\s*true/)
  assert.match(dispatch, /workflow_dispatch:[\s\S]*?specs_only:[\s\S]*?default:\s*false/)
})

test("manual and scheduled runs, unrelated refs, and malformed events retain full validation", context => {
  for (const [eventName, ref] of [["workflow_dispatch", "refs/heads/main"], ["schedule", "refs/heads/main"], ["push", "refs/tags/v1"], ["push", "refs/heads/topic"]])
    assert.equal(classifyDocumentation(eventName, ref, { before: sha, after: sha }), false)
  assert.equal(classifyDocumentation("pull_request", "refs/pull/1/merge", {}), false)
  assert.equal(classifyDocumentation("push", "refs/heads/main", { before: "--help", after: sha }), false)
  const cwd = temporary(context)
  const eventPath = join(cwd, "event.json")
  const output = join(cwd, "output")
  for (const value of [undefined, "null", "{bad"]) {
    if (value !== undefined) writeFileSync(eventPath, value)
    writeFileSync(output, "")
    execFileSync(process.execPath, [join(import.meta.dirname, "ci-docs-only.ts")], {
      env: { ...process.env, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "pull_request" }
    })
    assert.equal(
      readFileSync(output, "utf8"),
      "docs_only=false\nspecs_only=false\nrun_build=true\nrun_nix_server=true\nrun_super_agent=true\nrun_android=true\nrun_ios=true\nrun_ohos=true\nall_platforms=true\nrun_backend=true\n"
    )
  }
})

function workflowYaml(relativePath: string): string {
  return readFileSync(join(import.meta.dirname, relativePath), "utf8").replace(/\r\n/gu, "\n")
}

function workflowScript(job: string, stepId?: string): string {
  const yaml = workflowYaml("../.github/workflows/ci.yml")
  const jobBlock = yaml.match(new RegExp(`^  ${job}:[\\s\\S]*?(?=^  [a-z]|(?![\\s\\S]))`, "m"))?.[0]
  assert.ok(jobBlock, `Missing ${job} job`)
  const scope = stepId
    ? jobBlock.match(new RegExp(`id:\\s*${stepId}[\\s\\S]*?(?=^      - name:|(?![\\s\\S]))`, "m"))?.[0]
    : jobBlock
  assert.ok(scope, `Missing step ${stepId ?? ""} for ${job}`)
  const block = scope.match(/^        run: \|\n((?:          .*\n)+)/m)?.[1]
  assert.ok(block, `Missing shell step for ${job}`)
  return block.replace(/^ {10}/gm, "")
}

test("CI builds and verifies each Linux archive independently of mobile and desktop builds", () => {
  const yaml = workflowYaml("../.github/workflows/ci.yml")
  const build = yaml.match(/^  build:[\s\S]*?(?=^  [a-z])/m)?.[0]
  assert.ok(build, "Missing build job")
  assert.match(build, /needs:\s*changes\b/)
  assert.doesNotMatch(build, /needs:\s*\[[^\]]*test/)
  assert.doesNotMatch(build, /needs\.test\.result/)
  const condition = build.match(/if: >-\n\s*\$\{\{([\s\S]*?)\}\}/)?.[1]
  assert.ok(condition)
  const enabled = (event: string, mobile: boolean) => runInNewContext(condition, {
    cancelled: () => false,
    github: { event_name: event },
    needs: { changes: { result: "success", outputs: { run_build: "true", run_ios: String(mobile) } } },
  })
  assert.equal(enabled("push", false), false)
  assert.equal(enabled("pull_request", true), true)
  assert.equal(enabled("schedule", false), true)
  assert.equal(enabled("workflow_dispatch", false), true)

  const nixServer = yaml.match(/^  nix_server:[\s\S]*?(?=^  [a-z])/m)?.[0]
  assert.ok(nixServer, "Missing nix_server job")
  assert.match(nixServer, /needs:\s*changes\b/)
  assert.doesNotMatch(nixServer, /needs:\s*\[[^\]]*test/)
  assert.match(nixServer, /needs\.changes\.outputs\.run_nix_server\s*==\s*'true'/)

  const linuxPackages = yaml.match(/^  linux_packages:[\s\S]*?(?=^  [a-z])/m)?.[0]
  assert.ok(linuxPackages, "Missing linux_packages job")
  assert.match(linuxPackages, /needs:\s*changes\b/)
  assert.match(linuxPackages, /ci_platform: \$\{\{ matrix\.platform \}\}/)
  assert.match(linuxPackages, /needs\.changes\.outputs\.run_build\s*==\s*'true'/)
  const packages = workflowYaml("../.github/workflows/linux-packages.yml")
  const archive = packages.match(/^  archive:[\s\S]*?(?=^  packages:)/m)?.[0]
  assert.ok(archive, "Missing archive job in linux-packages.yml")
  assert.match(archive, /run_android:\s*false\b/)
  assert.match(archive, /run_ios:\s*false\b/)
  assert.match(archive, /run_ohos:\s*false\b/)
  const check = packages.match(/needs: archive\n\s*if: \$\{\{ (.+) \}\}/)?.[1]
  assert.ok(check)
  const verify = (platform: string, result: string) => runInNewContext(check, {
    cancelled: () => false,
    inputs: { ci_platform: platform },
    needs: { archive: { result } },
  })
  assert.equal(verify("", "skipped"), true, "Publish supplies both archives")
  assert.equal(verify("linux-arm64", "success"), true)
  for (const result of ["skipped", "failure", "cancelled"]) assert.equal(verify("linux-x64", result), false)
})

test("scheduled Intel cleanup is independent without duplicating mobile or desktop builds", () => {
  const build = workflowYaml("../.github/workflows/ci.yml").split("\n  build:\n")[1]!.split("\n  nix_server:")[0]!
  function calls(event: string) {
    const evaluate = (key: string, group?: string) => {
      const expression = build.trim().split("\n").find(line => line.trim().startsWith(key + ":"))
        ?.match(/\$\{\{ (.+) \}\}/)?.[1]
      assert.ok(expression, key)
      return runInNewContext(expression, {
        github: { event_name: event },
        needs: { changes: { outputs: { run_build: "true", run_android: "true", run_ios: "true", run_ohos: "true" } } },
        matrix: { group },
        fromJSON: JSON.parse,
      })
    }
    return (evaluate("group") as string[]).map(group => ({
      targets: evaluate("run_package", group) ? JSON.parse(evaluate("platforms", group)) : [],
      android: evaluate("run_android", group),
      ios: evaluate("run_ios", group),
      ohos: evaluate("run_ohos", group),
    }))
  }
  assert.deepEqual(calls("schedule"), [
    { targets: ["macos-arm64", "windows-x64"], android: true, ios: true, ohos: true },
    { targets: ["macos-x64"], android: false, ios: false, ohos: false },
  ])
  assert.deepEqual(calls("workflow_dispatch"), [
    { targets: ["macos-arm64", "macos-x64", "windows-x64"], android: true, ios: true, ohos: true },
  ])
  assert.deepEqual(calls("pull_request"), [{ targets: [], android: true, ios: true, ohos: true }])
})

test("website deployment skips spec-only runs without an uploaded artifact", () => {
  const yaml = workflowYaml("../.github/workflows/ci.yml")
  const job = yaml.match(/^  deploy-pages:[\s\S]*?(?=^  [a-z]|(?![\s\S]))/m)?.[0]
  assert.ok(job, "Missing deploy-pages job")
  assert.match(job, /needs:\s*\[changes,\s*gate,\s*test\]/)
  const condition = job.match(/^    if:\s*\$\{\{\s*(.*?)\s*\}\}$/m)?.[1]
  assert.ok(condition, "Missing deploy-pages condition")
  const deploys = (specsOnly: string, eventName = "push", gate = "success") => runInNewContext(condition, {
    cancelled: () => false,
    needs: { changes: { outputs: { specs_only: specsOnly } }, gate: { result: gate } },
    github: { ref: "refs/heads/main", event_name: eventName },
  })
  assert.equal(deploys("true"), false)
  assert.equal(deploys("false"), true)
  assert.equal(deploys("false", "workflow_dispatch"), true)
  assert.equal(deploys("false", "schedule"), false)
  assert.equal(deploys("false", "push", "failure"), false)
})

test("failed classification keeps the full Test matrix and backend jobs", () => {
  const yaml = workflowYaml("../.github/workflows/ci.yml")
  const test = yaml.match(/^  test:[\s\S]*?(?=^  [a-z]|\z)/m)?.[0]
  assert.ok(test, "Missing Test job")
  assert.match(
    test,
    /all_platforms:\s*\$\{\{\s*needs\.changes\.result\s*!=\s*'success'\s*\|\|\s*needs\.changes\.outputs\.all_platforms\s*==\s*'true'\s*\}\}/,
  )
  assert.match(
    test,
    /run_backend:\s*\$\{\{\s*needs\.changes\.result\s*!=\s*'success'\s*\|\|\s*needs\.changes\.outputs\.run_backend\s*==\s*'true'\s*\}\}/,
  )
  assert.match(
    test,
    /run_android:\s*\$\{\{\s*needs\.changes\.result\s*!=\s*'success'\s*\|\|\s*needs\.changes\.outputs\.run_android\s*==\s*'true'\s*\}\}/,
  )
  assert.match(
    test,
    /run_ios:\s*\$\{\{\s*needs\.changes\.result\s*!=\s*'success'\s*\|\|\s*needs\.changes\.outputs\.run_ios\s*==\s*'true'\s*\}\}/,
  )
  assert.match(
    test,
    /run_ohos:\s*\$\{\{\s*needs\.changes\.result\s*!=\s*'success'\s*\|\|\s*needs\.changes\.outputs\.run_ohos\s*==\s*'true'\s*\}\}/,
  )
  assert.match(
    test,
    /docs_only:\s*\$\{\{\s*needs\.changes\.result\s*==\s*'success'\s*&&\s*needs\.changes\.outputs\.docs_only\s*==\s*'true'\s*\}\}/,
  )
  assert.match(
    test,
    /specs_only:\s*\$\{\{\s*needs\.changes\.result\s*==\s*'success'\s*&&\s*needs\.changes\.outputs\.specs_only\s*==\s*'true'\s*\}\}/,
  )
})

test("actual Gate accepts only successful required jobs and explicitly allowed skips", () => {
  const script = workflowScript("gate")
  const bash = process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe") : "bash"
  const expected = (state: NodeJS.ProcessEnv) => spawnSync(bash, ["-c", script], {
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "push",
      CHANGES_RESULT: "success",
      SKIP_SCHEDULE: "false",
      TEST_RESULT: "success",
      BUILD_RESULT: "success",
      NIX_SERVER_RESULT: "success",
      LINUX_PACKAGES_RESULT: "success",
      DOCS_ONLY: "false",
      SPECS_ONLY: "false",
      RUN_BUILD: "true",
      RUN_NIX_SERVER: "true",
      RUN_ANDROID: "true",
      RUN_IOS: "true",
      RUN_OHOS: "true",
      ...state,
    },
  }).status === 0
  assert.equal(expected({}), true, "all required jobs succeed")
  for (const job of ["BUILD_RESULT", "NIX_SERVER_RESULT", "LINUX_PACKAGES_RESULT"]) {
    for (const state of ["failure", "cancelled", "skipped"]) {
      assert.equal(expected({ [job]: state }), false, `${job}=${state}`)
      assert.equal(expected({ [job]: state, DOCS_ONLY: "true" }), false, `${job}=${state} with docs-only skip`)
    }
  }
  for (const state of ["failure", "cancelled", "skipped"]) {
    assert.equal(expected({ CHANGES_RESULT: state }), false, `changes=${state}`)
    assert.equal(expected({ TEST_RESULT: state }), false, `test=${state} with packaging success`)
    assert.equal(expected({ TEST_RESULT: state, BUILD_RESULT: "skipped", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }), false, `test=${state}`)
  }
  for (const state of [
    { DOCS_ONLY: "true" },
    { SPECS_ONLY: "true" },
    { RUN_BUILD: "false", RUN_NIX_SERVER: "false", RUN_ANDROID: "false", RUN_IOS: "false", RUN_OHOS: "false" },
  ]) {
    assert.equal(expected({ ...state, BUILD_RESULT: "skipped", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }), true,
      `allowed skip: ${JSON.stringify(state)}`)
    assert.equal(expected({ ...state, BUILD_RESULT: "success", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }), false,
      `unexpected build: ${JSON.stringify(state)}`)
  }
  // Mobile-only change runs Build without Nix server or Linux packages
  assert.equal(
    expected({ RUN_BUILD: "false", RUN_NIX_SERVER: "false", RUN_ANDROID: "false", RUN_IOS: "true", RUN_OHOS: "false", BUILD_RESULT: "success", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }),
    true,
    "iOS-only build skips Nix server and Linux packages",
  )
  assert.equal(
    expected({ RUN_BUILD: "false", RUN_NIX_SERVER: "false", RUN_ANDROID: "false", RUN_IOS: "false", RUN_OHOS: "true", BUILD_RESULT: "success", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }),
    true,
    "OHOS-only build skips Nix server and Linux packages",
  )
  const linuxOnly = { RUN_ANDROID: "false", RUN_IOS: "false", RUN_OHOS: "false", BUILD_RESULT: "skipped" }
  assert.equal(expected(linuxOnly), true, "Linux packages owns the entire desktop smoke build")
  assert.equal(expected({ ...linuxOnly, LINUX_PACKAGES_RESULT: "skipped" }), false)
  assert.equal(expected({ ...linuxOnly, GITHUB_EVENT_NAME: "schedule" }), false)
  assert.equal(expected({ ...linuxOnly, GITHUB_EVENT_NAME: "workflow_dispatch", BUILD_RESULT: "success" }), true)
  // Scheduled deduplication expects every downstream job skipped
  assert.equal(
    expected({ SKIP_SCHEDULE: "true", TEST_RESULT: "skipped", BUILD_RESULT: "skipped", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }),
    true,
    "deduplicated schedule run skips all downstream jobs",
  )
  assert.equal(
    expected({ SKIP_SCHEDULE: "true", TEST_RESULT: "failure", BUILD_RESULT: "skipped", NIX_SERVER_RESULT: "skipped", LINUX_PACKAGES_RESULT: "skipped" }),
    false,
    "deduplicated schedule cannot hide a failed downstream job",
  )
  // Test failure no longer forces packaging into the skipped expectation.
  assert.equal(
    expected({ TEST_RESULT: "failure", BUILD_RESULT: "success", NIX_SERVER_RESULT: "success", LINUX_PACKAGES_RESULT: "success" }),
    false,
    "independent packaging success cannot hide a Test failure",
  )
})

test("classifier process failure or missing output cannot skip CI", { skip: process.platform === "win32" }, context => {
  const script = workflowScript("changes", "classify")
  const cwd = temporary(context)
  const node = join(cwd, "node")
  const output = join(cwd, "output")
  for (const body of ["exit 0", 'echo "docs_only=true" >> "$GITHUB_OUTPUT"\nexit 1']) {
    writeFileSync(node, `#!/bin/sh\n${body}\n`)
    chmodSync(node, 0o755)
    writeFileSync(output, "")
    execFileSync("bash", ["-c", script], { env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, GITHUB_OUTPUT: output } })
    const lines = readFileSync(output, "utf8").trim().split("\n")
    assert.ok(lines.includes("docs_only=false"))
    assert.ok(lines.includes("specs_only=false"))
    assert.ok(lines.includes("run_build=true"))
    assert.ok(lines.includes("run_nix_server=true"))
    assert.ok(lines.includes("run_super_agent=true"))
    assert.ok(lines.includes("run_android=true"))
    assert.ok(lines.includes("run_ios=true"))
    assert.ok(lines.includes("run_ohos=true"))
    assert.ok(lines.includes("all_platforms=true"))
    assert.ok(lines.includes("run_backend=true"))
  }
})

test("Android CI test and build jobs configure the Gradle Maven Central mirror", () => {
  for (const workflow of ["../.github/workflows/build.yml", "../.github/workflows/test.yml"]) {
    const yaml = workflowYaml(workflow)
    const androidJob = yaml.match(/^  android:[\s\S]*?(?=^  [a-z]|(?![\s\S]))/m)?.[0]
    assert.ok(androidJob, `Missing android job in ${workflow}`)
    assert.match(androidJob, /uses:\s*\.\/\.github\/actions\/setup-gradle-mirror\b/)
    const ohosJob = yaml.match(/^  ohos:[\s\S]*?(?=^  [a-z]|(?![\s\S]))/m)?.[0]
    assert.ok(ohosJob, `Missing ohos job in ${workflow}`)
    assert.match(ohosJob, /uses:\s*\.\/\.github\/actions\/setup-ohos-sdk\b/)
    const iosJob = yaml.match(/^  ios:[\s\S]*?(?=^  [a-z]|(?![\s\S]))/m)?.[0]
    assert.ok(iosJob, `Missing ios job in ${workflow}`)
    assert.match(iosJob, /uses:\s*\.\/\.github\/actions\/setup-apple-cross\b/)
  }
})

test("ios:test runs all native iOS bridge Swift tests without a narrow --filter", () => {
  const mise = workflowYaml("../mise.toml")
  const iosTest = mise.match(/^\[tasks\."ios:test"\][\s\S]*?(?=^\[tasks\.|(?![\s\S]))/m)?.[0]
  assert.ok(iosTest, "Missing [tasks.\"ios:test\"] in mise.toml")
  assert.match(iosTest, /packages\/capacitor-bridge\/ios\/Tests\/run\.ts"/)
  assert.doesNotMatch(iosTest, /--filter\b/)
})
