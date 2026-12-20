import { execFileSync } from "node:child_process"
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { prepareOhosNsh } from "./prepare-ohos-nsh.ts"

export const OHOS_VIEWER_TARGET = "aarch64-unknown-linux-ohos"

interface OhosArchSpec {
  rustTarget: string
  sysrootTriple: string
  abiDir: string
}

const OHOS_ARCH_SPECS: Record<string, OhosArchSpec> = {
  "aarch64-unknown-linux-ohos": {
    rustTarget: "aarch64-unknown-linux-ohos",
    sysrootTriple: "aarch64-linux-ohos",
    abiDir: "arm64-v8a",
  },
  "x86_64-unknown-linux-ohos": {
    rustTarget: "x86_64-unknown-linux-ohos",
    sysrootTriple: "x86_64-linux-ohos",
    abiDir: "x86_64",
  },
}

export function findOhosNdkRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const directCandidates = [
    env.OHOS_NDK_HOME,
    env.OHOS_NDK_HOME ? join(env.OHOS_NDK_HOME, "native") : undefined,
    env.OHOS_SDK_NATIVE,
    env.DEVECO_SDK_HOME ? join(env.DEVECO_SDK_HOME, "default/openharmony/native") : undefined,
    env.DEVECO_SDK_HOME ? join(env.DEVECO_SDK_HOME, "openharmony/native") : undefined,
    env.HOS_SDK_HOME ? join(env.HOS_SDK_HOME, "default/openharmony/native") : undefined,
    env.OHOS_SDK_HOME ? join(env.OHOS_SDK_HOME, "default/openharmony/native") : undefined,
    env.OHOS_SDK_HOME ? join(env.OHOS_SDK_HOME, "native") : undefined,
    join(home, "ohos-sdk/command-line-tools/sdk/default/openharmony/native"),
    "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/native",
  ].filter((v): v is string => Boolean(v))

  for (const candidate of directCandidates) {
    if (
      existsSync(join(candidate, "llvm/bin")) &&
      existsSync(join(candidate, "sysroot/usr/lib/aarch64-linux-ohos"))
    ) {
      return candidate
    }
  }

  throw new Error(
    "Could not locate HarmonyOS / OpenHarmony NDK (expected llvm/bin and sysroot/usr/lib/aarch64-linux-ohos). " +
      "Install Command Line Tools under ~/ohos-sdk or set OHOS_NDK_HOME / DEVECO_SDK_HOME.",
  )
}

function quoteBindgenArg(arg: string): string {
  return /^[\w./:=+-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`
}

export function buildOhosViewerEnv(
  baseEnv: NodeJS.ProcessEnv,
  ndkRoot: string,
  binDir: string,
  clang: string,
  clangxx: string,
  release: boolean,
  rustTarget: string = OHOS_VIEWER_TARGET,
): NodeJS.ProcessEnv {
  const exe = process.platform === "win32" ? ".exe" : ""
  const targetSnake = rustTarget.replaceAll("-", "_")
  const targetUpper = targetSnake.toUpperCase()
  const sysroot = join(ndkRoot, "sysroot")
  const sysrootTriple = OHOS_ARCH_SPECS[rustTarget]?.sysrootTriple ?? rustTarget.replace("-unknown-", "-")
  const bindgenSysrootArgs = [
    `--target=${sysrootTriple}`,
    quoteBindgenArg(`--sysroot=${sysroot}`),
    "-D__MUSL__",
    "-isystem",
    quoteBindgenArg(join(sysroot, "usr/include", sysrootTriple)),
    "-isystem",
    quoteBindgenArg(join(sysroot, "usr/include")),
  ].join(" ")
  const bindgenKey = `BINDGEN_EXTRA_CLANG_ARGS_${targetSnake}`
  const existingBindgenArgs = baseEnv[bindgenKey] ?? baseEnv.BINDGEN_EXTRA_CLANG_ARGS ?? ""
  const bindgenArgs = existingBindgenArgs ? `${bindgenSysrootArgs} ${existingBindgenArgs}` : bindgenSysrootArgs
  // `napi-build-ohos` appends `/native/sysroot/usr/lib/<triple>` to `OHOS_NDK_HOME`.
  const ohosNdkHome = basename(ndkRoot) === "native" ? dirname(ndkRoot) : ndkRoot
  return {
    ...baseEnv,
    OHOS_NDK_HOME: ohosNdkHome,
    [`CC_${targetSnake}`]: clang,
    [`CXX_${targetSnake}`]: clangxx,
    [`AR_${targetSnake}`]: join(binDir, `llvm-ar${exe}`),
    [`CARGO_TARGET_${targetUpper}_LINKER`]: clang,
    [bindgenKey]: bindgenArgs,
    [`CMAKE_TOOLCHAIN_FILE_${targetSnake}`]: join(ndkRoot, "build/cmake/ohos.toolchain.cmake"),
    CMAKE_POLICY_VERSION_MINIMUM: "3.5",
    ...(release
      ? {
          CARGO_PROFILE_RELEASE_DEBUG: "line-tables-only",
          CARGO_PROFILE_RELEASE_STRIP: "none",
        }
      : {}),
  }
}

export function ohosSystemLibraries(sysrootLibDir: string): Set<string> {
  const magic = Buffer.alloc(4)
  const libraries = new Set<string>(["libc.so"])
  for (const entry of readdirSync(sysrootLibDir)) {
    if (!entry.includes(".so")) continue
    const full = join(sysrootLibDir, entry)
    const fd = openSync(full, "r")
    try {
      const bytesRead = readSync(fd, magic, 0, 4, 0)
      if (bytesRead === 4 && magic[0] === 0x7f && magic[1] === 0x45 && magic[2] === 0x4c && magic[3] === 0x46) {
        libraries.add(entry)
      }
    } finally {
      closeSync(fd)
    }
  }
  return libraries
}

export function verifyOhosNeededLibraries(
  dynamicSectionOutput: string,
  allowedLibraries: ReadonlySet<string>,
  soPath: string,
): void {
  const needed = [...dynamicSectionOutput.matchAll(/\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/gu)].map(m => m[1]!)
  if (needed.length === 0) {
    throw new Error(`No ELF DT_NEEDED entries found in ${soPath}`)
  }
  const disallowed = needed.filter(lib => !allowedLibraries.has(lib))
  if (disallowed.length > 0) {
    throw new Error(`${soPath} depends on non-system shared libraries not bundled in HAR libs: ${disallowed.join(", ")}`)
  }
  if (!/\(INIT_ARRAY\)/u.test(dynamicSectionOutput)) {
    throw new Error(`${soPath} is missing ELF DT_INIT_ARRAY required for OpenHarmony N-API module registration`)
  }
}

function resolveTargetsFromArgv(argv: readonly string[]): OhosArchSpec[] {
  const targetFlagIdx = argv.indexOf("--target")
  const rawTargets = targetFlagIdx >= 0 && argv[targetFlagIdx + 1]
    ? argv[targetFlagIdx + 1]!.split(",").map(s => s.trim()).filter(Boolean)
    : (process.env.DESKFLEET_OHOS_TARGETS?.split(",").map(s => s.trim()).filter(Boolean) ?? [OHOS_VIEWER_TARGET])
  return rawTargets.map(target => {
    const spec = OHOS_ARCH_SPECS[target]
    if (!spec) {
      throw new Error(`Unsupported OHOS target ${target}; expected one of ${Object.keys(OHOS_ARCH_SPECS).join(", ")}`)
    }
    return spec
  })
}

if (import.meta.main) {
  if (process.env.CAPACITOR_PLATFORM_NAME && process.env.CAPACITOR_PLATFORM_NAME !== "ohos") {
    process.exit(0)
  }

  const repoRoot = resolve(import.meta.dirname, "..")
  const clippy = process.argv.includes("--clippy")
  const release = process.argv.includes("--release") || process.env.DESKFLEET_OHOS_RELEASE === "1"
  const targets = resolveTargetsFromArgv(process.argv.slice(2))
  const ndkRoot = findOhosNdkRoot()
  const binDir = join(ndkRoot, "llvm/bin")
  const cmdExt = process.platform === "win32" ? ".cmd" : ""
  const exeExt = process.platform === "win32" ? ".exe" : ""

  prepareOhosNsh(repoRoot)

  const installedTargets = execFileSync("rustup", ["target", "list", "--installed"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)

  for (const spec of targets) {
    const clang = join(binDir, `${spec.rustTarget}-clang${cmdExt}`)
    const clangxx = join(binDir, `${spec.rustTarget}-clang++${cmdExt}`)
    if (!existsSync(clang)) {
      throw new Error(`Missing OHOS clang wrapper at ${clang}`)
    }

    if (!installedTargets.includes(spec.rustTarget)) {
      execFileSync("rustup", ["target", "add", spec.rustTarget], {
        cwd: repoRoot,
        stdio: "inherit",
      })
    }

    const cargoEnv = buildOhosViewerEnv(process.env, ndkRoot, binDir, clang, clangxx, release, spec.rustTarget)

    if (clippy) {
      execFileSync(
        "cargo",
        [
          "clippy",
          "-p",
          "deskfleet-desktop-viewer",
          "--lib",
          "--target",
          spec.rustTarget,
          "--locked",
          ...(release ? ["--release"] : []),
          "--",
          "-D",
          "warnings",
        ],
        {
          cwd: repoRoot,
          stdio: "inherit",
          env: cargoEnv,
        },
      )
      continue
    }

    execFileSync(
      "cargo",
      [
        "build",
        "-p",
        "deskfleet-desktop-viewer",
        "--lib",
        "--target",
        spec.rustTarget,
        "--locked",
        ...(release ? ["--release"] : []),
      ],
      {
        cwd: repoRoot,
        stdio: "inherit",
        env: cargoEnv,
      },
    )

    const builtSo = join(
      repoRoot,
      "target",
      spec.rustTarget,
      release ? "release" : "debug",
      "libdeskfleet_desktop_viewer.so",
    )
    const sysrootLibDir = join(ndkRoot, "sysroot/usr/lib", spec.sysrootTriple)
    const dynamicSection = execFileSync(join(binDir, `llvm-readelf${exeExt}`), ["-d", "--wide", builtSo], {
      encoding: "utf8",
    })
    verifyOhosNeededLibraries(dynamicSection, ohosSystemLibraries(sysrootLibDir), builtSo)

    const outDir = join(repoRoot, "packages/capacitor-bridge/ohos/libs", spec.abiDir)
    mkdirSync(outDir, { recursive: true })
    const targetSo = join(outDir, "libnsh_platform_harmonyos.so")
    copyFileSync(builtSo, targetSo)
    if (!release) {
      execFileSync(join(binDir, `llvm-strip${exeExt}`), ["--strip-debug", targetSo], { stdio: "inherit" })
    }
    console.log(`Staged ${targetSo} (${spec.rustTarget}, ${release ? "release" : "debug"})`)
  }
}
