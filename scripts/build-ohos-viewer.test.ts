import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  buildOhosViewerEnv,
  findOhosNdkRoot,
  OHOS_VIEWER_TARGET,
  ohosSystemLibraries,
  verifyOhosNeededLibraries,
} from "./build-ohos-viewer.ts"

function writeOhosNdk(ndkDir: string): string {
  mkdirSync(join(ndkDir, "llvm/bin"), { recursive: true })
  mkdirSync(join(ndkDir, "sysroot/usr/lib/aarch64-linux-ohos"), { recursive: true })
  return ndkDir
}

test("findOhosNdkRoot resolves explicit OHOS_NDK_HOME, openharmony parent dir, DEVECO_SDK_HOME, and ~/ohos-sdk", context => {
  const root = mkdtempSync(join(tmpdir(), "deskfleet-ohos-ndk-"))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const emptyHome = join(root, "empty-home")
  mkdirSync(emptyHome, { recursive: true })

  assert.equal(OHOS_VIEWER_TARGET, "aarch64-unknown-linux-ohos")

  const directNdk = writeOhosNdk(join(root, "direct-native"))
  assert.equal(findOhosNdkRoot({ OHOS_NDK_HOME: directNdk }, emptyHome), directNdk)

  const openharmonyRoot = join(root, "openharmony")
  const nestedNative = writeOhosNdk(join(openharmonyRoot, "native"))
  assert.equal(findOhosNdkRoot({ OHOS_NDK_HOME: openharmonyRoot }, emptyHome), nestedNative)

  const devecoSdk = join(root, "deveco-sdk")
  const devecoNative = writeOhosNdk(join(devecoSdk, "default/openharmony/native"))
  assert.equal(findOhosNdkRoot({ DEVECO_SDK_HOME: devecoSdk }, emptyHome), devecoNative)

  const homeWithSdk = join(root, "home-sdk")
  const homeNative = writeOhosNdk(join(homeWithSdk, "ohos-sdk/command-line-tools/sdk/default/openharmony/native"))
  assert.equal(findOhosNdkRoot({}, homeWithSdk), homeNative)

  assert.throws(() => findOhosNdkRoot({}, emptyHome), /Could not locate HarmonyOS \/ OpenHarmony NDK/)
})

test("buildOhosViewerEnv configures OHOS toolchain paths and release symbol preservation", () => {
  const releaseEnv = buildOhosViewerEnv(
    { CARGO_PROFILE_RELEASE_DEBUG: "0", CARGO_PROFILE_RELEASE_STRIP: "symbols" },
    "/sdk/default/openharmony/native",
    "/sdk/default/openharmony/native/llvm/bin",
    "/sdk/default/openharmony/native/llvm/bin/aarch64-unknown-linux-ohos-clang",
    "/sdk/default/openharmony/native/llvm/bin/aarch64-unknown-linux-ohos-clang++",
    true,
  )
  assert.equal(releaseEnv.OHOS_NDK_HOME, "/sdk/default/openharmony")
  assert.equal(
    releaseEnv.CMAKE_TOOLCHAIN_FILE_aarch64_unknown_linux_ohos,
    join("/sdk/default/openharmony/native", "build/cmake/ohos.toolchain.cmake"),
  )
  const expectedOhosSysroot = join("/sdk/default/openharmony/native", "sysroot")
  assert.ok(
    (releaseEnv.BINDGEN_EXTRA_CLANG_ARGS_aarch64_unknown_linux_ohos ?? "").includes("--target=aarch64-linux-ohos"),
  )
  assert.ok(
    (releaseEnv.BINDGEN_EXTRA_CLANG_ARGS_aarch64_unknown_linux_ohos ?? "").includes(
      `--sysroot=${expectedOhosSysroot}`,
    ),
  )
  assert.ok(
    (releaseEnv.BINDGEN_EXTRA_CLANG_ARGS_aarch64_unknown_linux_ohos ?? "").includes("-D__MUSL__"),
  )
  assert.equal(releaseEnv.CARGO_PROFILE_RELEASE_DEBUG, "line-tables-only")
  assert.equal(releaseEnv.CARGO_PROFILE_RELEASE_STRIP, "none")

  const debugEnv = buildOhosViewerEnv(
    { CARGO_PROFILE_RELEASE_STRIP: "symbols" },
    "/sdk/default/openharmony/native",
    "/sdk/default/openharmony/native/llvm/bin",
    "/sdk/default/openharmony/native/llvm/bin/aarch64-unknown-linux-ohos-clang",
    "/sdk/default/openharmony/native/llvm/bin/aarch64-unknown-linux-ohos-clang++",
    false,
  )
  assert.equal(debugEnv.CARGO_PROFILE_RELEASE_STRIP, "symbols")
})

test("ohosSystemLibraries keeps ELF stubs (including .z.so), skips linker scripts, and verifies INIT_ARRAY", context => {
  const sysroot = mkdtempSync(join(tmpdir(), "deskfleet-ohos-sysroot-"))
  context.after(() => rmSync(sysroot, { recursive: true, force: true }))
  const elfStub = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00])
  writeFileSync(join(sysroot, "libace_napi.z.so"), elfStub)
  writeFileSync(join(sysroot, "libace_ndk.z.so"), elfStub)
  writeFileSync(join(sysroot, "libnative_window.so"), elfStub)
  writeFileSync(join(sysroot, "libohaudio.so"), elfStub)
  writeFileSync(join(sysroot, "libc++.so"), "INPUT(-lc++_shared)\n")

  const allowed = ohosSystemLibraries(sysroot)
  assert.deepEqual(
    [...allowed].sort(),
    ["libace_napi.z.so", "libace_ndk.z.so", "libc.so", "libnative_window.so", "libohaudio.so"],
  )

  const cleanDynamicSection = [
    "  Tag                Type           Name/Value",
    "  0x0000000000000001 (NEEDED)       Shared library: [libohaudio.so]",
    "  0x0000000000000001 (NEEDED)       Shared library: [libace_napi.z.so]",
    "  0x0000000000000001 (NEEDED)       Shared library: [libace_ndk.z.so]",
    "  0x0000000000000001 (NEEDED)       Shared library: [libnative_window.so]",
    "  0x0000000000000001 (NEEDED)       Shared library: [libc.so]",
    "  0x0000000000000019 (INIT_ARRAY)   0x1fcd700",
  ].join("\n")
  verifyOhosNeededLibraries(cleanDynamicSection, allowed, "libdeskfleet_desktop_viewer.so")

  assert.throws(
    () =>
      verifyOhosNeededLibraries(
        `${cleanDynamicSection}\n  0x0000000000000001 (NEEDED)       Shared library: [libc++_shared.so]`,
        allowed,
        "libdeskfleet_desktop_viewer.so",
      ),
    /non-system shared libraries.*libc\+\+_shared\.so/,
  )
  assert.throws(
    () =>
      verifyOhosNeededLibraries(
        cleanDynamicSection.replace("  0x0000000000000019 (INIT_ARRAY)   0x1fcd700", ""),
        allowed,
        "libdeskfleet_desktop_viewer.so",
      ),
    /DT_INIT_ARRAY/,
  )
})
