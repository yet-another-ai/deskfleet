import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const workflow = (name: string) => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const job = (source: string, name: string) => source.split(`\n  ${name}:\n`)[1]?.split(/^  \w+:\n/m)[0] ?? ""
const step = (source: string, name: string) => source.split(`      - name: ${name}\n`)[1]?.split(/^      - /m)[0] ?? ""
const script = (source: string) => {
  const body = source.split("        run: |\n")[1]
  assert.ok(body, "Expected a Bash step")
  return body.split("\n").map(line => line.slice(10)).join("\n")
}

test("signed iOS rehearsal is explicit, production-scoped, and does not run other platforms", () => {
  const build = workflow("build")
  const dispatch = build.split("  workflow_dispatch:\n")[1]?.split("  workflow_call:")[0]
  assert.match(dispatch ?? "", /signed_ios:[\s\S]*?type: boolean[\s\S]*?default: false/)
  for (const input of ["run_package", "run_super_agent", "run_android", "run_ios", "run_ohos"]) {
    assert.match(dispatch ?? "", new RegExp(`${input}:[\\s\\S]*?type: boolean[\\s\\S]*?default: true`), `workflow_dispatch must default ${input} to true`)
  }
  assert.match(job(build, "package"), /if: \$\{\{ !inputs\.signed_ios && \(inputs\.production_release \|\| inputs\.run_package\) \}\}/)
  assert.match(job(build, "android"), /if: \$\{\{ !inputs\.signed_ios && \(inputs\.production_release \|\| inputs\.run_android\) \}\}/)
  assert.match(job(build, "ohos"), /if: \$\{\{ !inputs\.signed_ios && \(inputs\.production_release \|\| inputs\.run_ohos\) \}\}/)
  const ios = job(build, "ios")
  assert.match(ios, /if: \$\{\{ inputs\.signed_ios \|\| inputs\.production_release \|\| inputs\.run_ios \}\}/)
  assert.match(ios, /environment: \$\{\{ \(inputs\.production_release \|\| inputs\.signed_ios\) && 'production' \|\| '' \}\}/)
  assert.match(step(ios, "Build iOS archive (smoke)"), /!inputs\.production_release && !inputs\.signed_ios/)
  assert.doesNotMatch(build, /publish-ios-release|altool --upload/)
})

test("only profile preparation receives API credentials in the iOS build", () => {
  const ios = job(workflow("build"), "ios")
  const preparation = step(ios, "Download and validate iOS distribution profiles")
  assert.match(preparation, /IOS_DIST_CERT_P12_PATH: \$\{\{ steps\.ios_credentials\.outputs\.cert_path \}\}/)
  assert.match(preparation, /IOS_PROFILES_DIR: \$\{\{ steps\.ios_credentials\.outputs\.profiles_dir \}\}/)
  assert.match(preparation, /IOS_APP_PROFILE_NAME: \$\{\{ vars\.IOS_APP_PROFILE_NAME \}\}/)
  assert.match(preparation, /IOS_BROADCAST_PROFILE_NAME: \$\{\{ vars\.IOS_BROADCAST_PROFILE_NAME \}\}/)
  assert.match(preparation, /IOS_SHARE_PROFILE_NAME: \$\{\{ vars\.IOS_SHARE_PROFILE_NAME \}\}/)
  assert.match(preparation, /APPLE_API_KEY_PATH:/)
  assert.match(preparation, /scripts\/prepare-ios-signing\.ts/)
  assert.doesNotMatch(step(ios, "Build production iOS Web assets and signed IPA"), /APPLE_API_/)
  assert.ok(ios.indexOf("Download and validate iOS distribution profiles") < ios.indexOf("Build production iOS Web assets and signed IPA"))
  assert.match(step(ios, "Upload iOS IPA"), /apps\/web\/ios\/App\/output\/\*\.ipa/)
  assert.match(step(ios, "Upload iOS IPA"), /apps\/web\/ios\/App\/output\/release\.json/)
  const diagnostics = step(ios, "Upload iOS build diagnostics")
  assert.match(diagnostics, /failure\(\)/)
  assert.match(diagnostics, /path: apps\/web\/ios\/App\/diagnostics\//)
  assert.doesNotMatch(diagnostics, /App\.xcarchive|\.p12|\.p8|mobileprovision/)
})

test("the iOS test, archive, and TestFlight jobs run on Linux without macOS runners or Keychain", () => {
  const archive = job(workflow("build"), "ios")
  const iosTest = job(workflow("test"), "ios")
  const testflight = job(workflow("publish"), "testflight")
  for (const source of [archive, iosTest, testflight]) {
    assert.match(source, /^    runs-on: ubuntu-24\.04$/m)
    assert.doesNotMatch(source, /xcode-27|DEVELOPER_DIR|security create-keychain|altool/)
  }
  for (const source of [archive, iosTest]) {
    assert.match(source, /uses: \.\/\.github\/actions\/setup-apple-cross/)
    assert.match(source, /enable-ios: "true"/)
  }
})

test("TestFlight consumes the signed artifact after all release gates", () => {
  const publish = job(workflow("publish"), "testflight")
  assert.match(publish, /needs: \[validate, test, build, nix, aur, linux_packages\]/)
  assert.match(publish, /environment: production/)
  assert.match(publish, /actions\/download-artifact@/)
  assert.match(publish, /name: deskfleet-ios/)
  assert.match(publish, /scripts\/publish-ios-release\.ts ios-release/)
  assert.match(step(publish, "Remove App Store Connect API key"), /always\(\)/)
})

test("credential staging writes P12, API key, and optional Firebase config and always scrubs them", { skip: process.platform === "win32" }, context => {
  const directory = mkdtempSync(join(tmpdir(), "deskfleet-ios-credentials-"))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, "apps/web/ios/App/App"), { recursive: true })
  const output = join(directory, "outputs")
  const env = {
    ...process.env,
    RUNNER_TEMP: directory,
    GITHUB_OUTPUT: output,
    DESKTOP_SERVER_URL: "https://fleet.example.com",
    APPLE_TEAM_ID: "EXAMPLETEAM",
    IOS_DIST_CERT_P12: Buffer.from("fixture certificate").toString("base64"),
    IOS_DIST_CERT_PASSWORD: "fixture-password",
    APPLE_API_KEY_P8: Buffer.from("fixture key").toString("base64"),
    APPLE_API_KEY_ID: "FIXTUREKEY",
    APPLE_API_ISSUER: "fixture-issuer",
    IOS_GOOGLE_SERVICE_INFO_PLIST: "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict/></plist>",
  }
  const ios = job(workflow("build"), "ios")
  const staged = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script(step(ios, "Prepare iOS release signing credentials"))], {
    cwd: directory,
    env,
    encoding: "utf8",
  })
  assert.equal(staged.status, 0, staged.stderr)
  const values = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")))
  assert.equal(values.cert_path, join(directory, "deskfleet-ios-dist.p12"))
  assert.equal(values.profiles_dir, join(directory, "deskfleet-ios-profiles"))
  mkdirSync(values.profiles_dir, { recursive: true })
  writeFileSync(join(values.profiles_dir, "fixture.mobileprovision"), "profile")
  assert.ok(existsSync(values.cert_path))
  assert.ok(existsSync(values.key_path))
  assert.ok(existsSync(join(directory, "apps/web/ios/App/App/GoogleService-Info.plist")))

  const cleanup = step(ios, "Remove iOS signing credentials")
  assert.match(cleanup, /always\(\)/)
  const removed = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script(cleanup)], {
    cwd: directory,
    env,
    encoding: "utf8",
  })
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(existsSync(values.cert_path), false)
  assert.equal(existsSync(values.key_path), false)
  assert.equal(existsSync(values.profiles_dir), false)
  assert.equal(existsSync(join(directory, "apps/web/ios/App/App/GoogleService-Info.plist")), false)
})
