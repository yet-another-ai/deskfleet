import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  buildAndroidViewerEnv,
  findNdkRoot,
  MIN_ANDROID_API,
  MIN_NDK_MAJOR,
  ndkSystemLibraries,
  nshJniExports,
  verifyAndroidJniExports,
  verifyElfLoadAlignment,
  verifyElfNeededLibraries,
  viewerJniExports,
} from "./build-android-viewer.ts"

function writeNdk(sdkDir: string, folder: string, revision: string): string {
  const dir = join(sdkDir, "ndk", folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "source.properties"), `Pkg.Desc = Android NDK\nPkg.Revision = ${revision}\n`)
  return dir
}

test("findNdkRoot ignores runner NDKs older than r28 and prefers newest stable r28+", context => {
  const root = mkdtempSync(join(tmpdir(), "deskfleet-android-ndk-"))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const sdk = join(root, "sdk")
  const laterSdk = join(root, "later-sdk")
  const emptyHome = join(root, "empty-home")
  mkdirSync(emptyHome, { recursive: true })
  const r27 = writeNdk(sdk, "27.2.12479018", "27.2.12479018")
  writeNdk(sdk, "28.1.13356709", "28.1.13356709")
  const r29 = writeNdk(sdk, "29.0.14206865", "29.0.14206865")
  writeNdk(sdk, "30.0.14904198", "30.0.14904198-beta1")
  // A newer NDK under ANDROID_SDK_ROOT must not override ANDROID_HOME.
  writeNdk(laterSdk, "30.0.16248370", "30.0.16248370")

  assert.equal(MIN_ANDROID_API, 34)
  assert.equal(MIN_NDK_MAJOR, 28)
  assert.equal(
    findNdkRoot({ ANDROID_NDK_HOME: r27, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: laterSdk }, emptyHome),
    r29,
  )
  assert.throws(
    () => findNdkRoot({ ANDROID_NDK_HOME: r27, ANDROID_HOME: join(root, "missing-sdk") }, emptyHome),
    /NDK r28 or newer/,
  )
})

test("combined Android library retains all defined NSH JNI exports and rejects undefined or hidden entries", () => {
  const names = nshJniExports("runtime.o:\n00000000 T JNI_OnLoad\n00000010 T Java_com_longbridge_nsh_Native_create\n00000020 T unrelated\n")
  assert.deepEqual(names, ["JNI_OnLoad", "Java_com_longbridge_nsh_Native_create"])
  const exported = "  1: 00000001 20 FUNC GLOBAL DEFAULT 12 JNI_OnLoad\n  2: 00000010 20 FUNC GLOBAL DEFAULT 12 Java_com_longbridge_nsh_Native_create\n"
  verifyAndroidJniExports(exported, names)
  assert.throws(() => verifyAndroidJniExports(exported.replace("DEFAULT 12 Java_", "DEFAULT UND Java_"), names), /Native_create/)
  assert.throws(() => verifyAndroidJniExports(exported.replace("DEFAULT 12 Java_", "HIDDEN 12 Java_"), names), /Native_create/)
})

test("combined Android library requires the clipboard owner and preserves controller exports", () => {
  const sourceDirectory = join(import.meta.dirname, "../packages/capacitor-bridge/android/src/main/java/io/github/yet_another_ai/deskfleet/nativedesktop")
  const clipboard = viewerJniExports("NativeClipboard", readFileSync(join(sourceDirectory, "NativeClipboard.kt"), "utf8"))
  const prefix = "Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_NativeClipboard_"
  assert.deepEqual(clipboard, ["nativeCreate", "nativeUpdate", "nativeDestroy"].map(name => prefix + name))
  const bridge = viewerJniExports("DeskFleetBridge", readFileSync(join(sourceDirectory, "DeskFleetBridge.kt"), "utf8"))
  assert.ok(bridge.some(name => name.endsWith("_nativeStart")))
  const exports = [...bridge, ...clipboard].map((name, index) => ` ${index + 1}: 00000001 20 FUNC GLOBAL DEFAULT 12 ${name}`).join("\n")
  verifyAndroidJniExports(exports, [...bridge, ...clipboard])
  assert.throws(() => verifyAndroidJniExports(exports.replace(`${prefix}nativeUpdate`, "missing"), [...bridge, ...clipboard]), /NativeClipboard_nativeUpdate/)
})

test("Android consumer ProGuard rules keep every JNI callback target invoked from Rust", () => {
  const bridgeRoot = join(import.meta.dirname, "../packages/capacitor-bridge/android")
  const rules = readFileSync(join(bridgeRoot, "consumer-rules.pro"), "utf8")
  const bridgeSource = readFileSync(
    join(bridgeRoot, "src/main/java/io/github/yet_another_ai/deskfleet/nativedesktop/DeskFleetBridge.kt"),
    "utf8",
  )

  // `nativePortsInit(PortsEventRelay)` registers the nested singleton object, not `DeskFleetBridge`.
  assert.match(bridgeSource, /nativePortsInit\(PortsEventRelay\)/)
  assert.match(
    rules,
    /-keep\s+class\s+io\.github\.yet_another_ai\.deskfleet\.nativedesktop\.DeskFleetBridge\$PortsEventRelay\s*\{[^}]*public\s+void\s+onPortsEvent\(java\.lang\.String\);[^}]*\}/s,
  )
  assert.match(
    rules,
    /-keep\s+class\s+io\.github\.yet_another_ai\.deskfleet\.nativedesktop\.DeskFleetBridge\s*\{[^}]*public\s+void\s+onViewerEvent\(java\.lang\.String,\s*java\.lang\.String\);[^}]*\}/s,
  )
  assert.match(
    rules,
    /-keep\s+class\s+io\.github\.yet_another_ai\.deskfleet\.nativedesktop\.RemoteDesktopControls\s*\{[^}]*public\s+void\s+onControlsAction\(java\.lang\.String\);[^}]*\}/s,
  )
})

test("buildAndroidViewerEnv enforces 16 KB page alignment, Android 14 API, and release debug symbols", () => {
  const releaseEnv = buildAndroidViewerEnv(
    { CARGO_PROFILE_RELEASE_DEBUG: "0", CARGO_PROFILE_RELEASE_STRIP: "symbols" },
    "/sdk/ndk/28.2.13676358",
    "/sdk/ndk/28.2.13676358/bin",
    "/sdk/ndk/28.2.13676358/bin/aarch64-linux-android34-clang",
    true,
  )
  assert.equal(releaseEnv.ANDROID_PLATFORM, "android-34")
  assert.equal(releaseEnv.ANDROID_STL, "c++_static")
  assert.match(releaseEnv.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS ?? "", /max-page-size=16384/)
  const expectedReleaseSysroot = join("/sdk/ndk/28.2.13676358", "sysroot")
  assert.ok(
    (releaseEnv.BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android ?? "").includes("--target=aarch64-linux-android34"),
  )
  assert.ok(
    (releaseEnv.BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android ?? "").includes(
      `--sysroot=${expectedReleaseSysroot}`,
    ),
  )
  assert.equal(releaseEnv.CARGO_PROFILE_RELEASE_DEBUG, "line-tables-only")
  assert.equal(releaseEnv.CARGO_PROFILE_RELEASE_STRIP, "none")

  const debugEnv = buildAndroidViewerEnv(
    { RUSTFLAGS: "-D warnings" },
    "/sdk with spaces/ndk/28.2.13676358",
    "/sdk with spaces/ndk/28.2.13676358/bin",
    "/sdk with spaces/ndk/28.2.13676358/bin/aarch64-linux-android34-clang",
    false,
  )
  assert.equal(
    debugEnv.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS,
    "-D warnings -C link-arg=-Wl,-z,max-page-size=16384",
  )
  const expectedDebugSysroot = join("/sdk with spaces/ndk/28.2.13676358", "sysroot")
  assert.ok(
    (debugEnv.BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android ?? "").includes(
      `'--sysroot=${expectedDebugSysroot}'`,
    ),
  )
})

test("verifyElfLoadAlignment accepts 16 KB segments and rejects 4 KB segments", () => {
  verifyElfLoadAlignment(
    [
      "  Type           Offset   VirtAddr           PhysAddr           FileSiz  MemSiz   Flg Align",
      "  LOAD           0x000000 0x0000000000000000 0x0000000000000000 0x012bdc 0x012bdc R   0x4000",
      "  LOAD           0x012bdc 0x0000000000016bdc 0x0000000000016bdc 0x0357f4 0x0357f4 R E 0x4000",
    ].join("\n"),
    "libdeskfleet_desktop_viewer.so",
  )
  assert.throws(
    () =>
      verifyElfLoadAlignment(
        "  LOAD           0x000000 0x0000000000000000 0x0000000000000000 0x0135b4 0x0135b4 R   0x1000\n",
        "libdeskfleet_desktop_viewer.so",
      ),
    /0x1000.*16 KB/,
  )
})

test("ndkSystemLibraries keeps ELF stubs, skips linker scripts, and verifyElfNeededLibraries rejects libc++_shared.so", context => {
  const sysroot = mkdtempSync(join(tmpdir(), "deskfleet-android-sysroot-"))
  context.after(() => rmSync(sysroot, { recursive: true, force: true }))
  const elfStub = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00])
  writeFileSync(join(sysroot, "libc.so"), elfStub)
  writeFileSync(join(sysroot, "libdl.so"), elfStub)
  writeFileSync(join(sysroot, "liblog.so"), elfStub)
  writeFileSync(join(sysroot, "libm.so"), elfStub)
  writeFileSync(join(sysroot, "libc++.so"), "INPUT(-lc++_shared)\n")
  writeFileSync(join(sysroot, "crtbegin_so.o"), elfStub)

  const allowed = ndkSystemLibraries(sysroot)
  assert.deepEqual([...allowed].sort(), ["libc.so", "libdl.so", "liblog.so", "libm.so"])

  const cleanDynamicSection = [
    "  Tag                Type              Name/Value",
    "  0x0000000000000001 (NEEDED)          Shared library: [liblog.so]",
    "  0x0000000000000001 (NEEDED)          Shared library: [libdl.so]",
    "  0x0000000000000001 (NEEDED)          Shared library: [libm.so]",
    "  0x0000000000000001 (NEEDED)          Shared library: [libc.so]",
  ].join("\n")
  verifyElfNeededLibraries(cleanDynamicSection, allowed, "libdeskfleet_desktop_viewer.so")

  assert.throws(
    () =>
      verifyElfNeededLibraries(
        `${cleanDynamicSection}\n  0x0000000000000001 (NEEDED)          Shared library: [libc++_shared.so]`,
        allowed,
        "libdeskfleet_desktop_viewer.so",
      ),
    /non-system shared libraries.*libc\+\+_shared\.so/,
  )
  assert.throws(
    () => verifyElfNeededLibraries("Dynamic section contains 0 entries", allowed, "libdeskfleet_desktop_viewer.so"),
    /No ELF DT_NEEDED entries/,
  )
})
