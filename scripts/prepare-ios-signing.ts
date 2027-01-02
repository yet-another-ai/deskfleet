import { execFileSync } from "node:child_process"
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto"
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { AppStoreConnect, requiredEnv } from "./app-store-connect.ts"

const appGroup = "group.ai.yetanother.deskfleet"
const targets = [
  { bundleId: "ai.yetanother.deskfleet", variable: "IOS_APP_PROFILE_NAME", uuidOutput: "DESKFLEET_IOS_APP_PROFILE_UUID", pathOutput: "DESKFLEET_IOS_APP_PROFILE_PATH" },
  { bundleId: "ai.yetanother.deskfleet.BroadcastUpload", variable: "IOS_BROADCAST_PROFILE_NAME", uuidOutput: "DESKFLEET_IOS_BROADCAST_PROFILE_UUID", pathOutput: "DESKFLEET_IOS_BROADCAST_PROFILE_PATH" },
  { bundleId: "ai.yetanother.deskfleet.ShareExtension", variable: "IOS_SHARE_PROFILE_NAME", uuidOutput: "DESKFLEET_IOS_SHARE_PROFILE_UUID", pathOutput: "DESKFLEET_IOS_SHARE_PROFILE_PATH" },
] as const

export interface ProfileResource {
  id: string
  attributes: { name: string; profileType: string; profileState: string; profileContent: string }
}

export interface SigningProfile {
  name: string
  uuid: string
  teamIdentifiers: string[]
  applicationIdentifierPrefixes: string[]
  expirationDate: string
  certificateSHA1: string
  entitlements: Record<string, unknown>
  provisionedDevices: boolean
  provisionsAllDevices: boolean
}

export function selectProfile(resources: ProfileResource[], name: string): ProfileResource {
  const matches = resources.filter(profile => profile.attributes.name === name && profile.attributes.profileType === "IOS_APP_STORE")
  if (matches.length !== 1) throw new Error(`Expected one App Store profile named ${name}; found ${matches.length}. An administrator must create a profile bound to the existing Distribution certificate.`)
  const profile = matches[0]!
  if (profile.attributes.profileState !== "ACTIVE") throw new Error(`Profile ${name} is ${profile.attributes.profileState}; an administrator must update it.`)
  return profile
}

export function validateProfile(profile: SigningProfile, bundleId: string, teamId: string, identities: Set<string>, now = Date.now()): void {
  const fail = (message: string): never => { throw new Error(`Profile ${profile.name}: ${message}`) }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(profile.uuid)) fail("invalid UUID")
  if (!profile.teamIdentifiers.includes(teamId)) fail(`does not belong to team ${teamId}`)
  if (!(Date.parse(profile.expirationDate) > now)) fail("has expired or has an invalid expiration date")
  if (!identities.has(profile.certificateSHA1)) fail("does not contain an available Apple Distribution certificate and private key from IOS_DIST_CERT_P12")
  if (!profile.applicationIdentifierPrefixes.some(prefix => profile.entitlements["application-identifier"] === `${prefix}.${bundleId}`)) fail(`does not authorize ${bundleId}`)
  const groups = profile.entitlements["com.apple.security.application-groups"]
  if (!Array.isArray(groups) || !groups.includes(appGroup)) fail(`does not include App Group ${appGroup}`)
  if (profile.entitlements["get-task-allow"] === true || profile.provisionedDevices || profile.provisionsAllDevices) fail("is not an App Store distribution profile")
}

function runPkcs12(p12Path: string, password: string, extraArgs: string[]): string {
  const env = { ...process.env, DESKFLEET_PKCS12_PASSWORD: password }
  const args = ["pkcs12", "-in", p12Path, ...extraArgs, "-passin", "env:DESKFLEET_PKCS12_PASSWORD"]
  try {
    return execFileSync("openssl", args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] })
  } catch {
    return execFileSync("openssl", [...args, "-legacy"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] })
  }
}

export function distributionIdentitiesFromP12(p12Path: string, password: string, teamId: string, now = Date.now()): Set<string> {
  const certs = runPkcs12(p12Path, password, ["-nokeys"])
  const keys = runPkcs12(p12Path, password, ["-nocerts", "-nodes"])
  const publicKeys = [...keys.matchAll(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu)]
    .map(match => Buffer.from(createPublicKey(createPrivateKey(match[0])).export({ type: "spki", format: "der" })))
  const valid = new Set<string>()
  for (const match of certs.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu)) {
    const cert = new X509Certificate(match[0])
    const spki = Buffer.from(cert.publicKey.export({ type: "spki", format: "der" }))
    if (publicKeys.some(key => key.equals(spki))
      && cert.subject.split("\n").includes(`OU=${teamId}`)
      && cert.subject.split("\n").some(field => field.startsWith("CN=Apple Distribution:"))
      && Date.parse(cert.validFrom) <= now && Date.parse(cert.validTo) > now) {
      valid.add(cert.fingerprint.replaceAll(":", ""))
    }
  }
  if (!valid.size) throw new Error(`IOS_DIST_CERT_P12 must contain a valid Apple Distribution certificate and matching private key for team ${teamId}`)
  return valid
}

export function decodeProfile(path: string): SigningProfile {
  let xml = ""
  for (const sub of ["cms", "smime"]) {
    try {
      xml = execFileSync("openssl", [sub, "-verify", "-inform", "DER", "-in", path, "-noverify"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
      break
    } catch { /* Retry with smime fallback on LibreSSL */ }
  }
  if (!xml) throw new Error(`Could not verify CMS provisioning profile at ${path}`)
  const parsed = JSON.parse(execFileSync("python3", ["-c", `
import base64, datetime, json, plistlib, sys
p = plistlib.loads(sys.stdin.buffer.read())
print(json.dumps({
  "name": p["Name"], "uuid": p["UUID"],
  "teamIdentifiers": p["TeamIdentifier"],
  "applicationIdentifierPrefixes": p["ApplicationIdentifierPrefix"],
  "expirationDate": p["ExpirationDate"].strftime("%Y-%m-%dT%H:%M:%SZ") if isinstance(p["ExpirationDate"], datetime.datetime) else str(p["ExpirationDate"]),
  "certDer": base64.b64encode(p["DeveloperCertificates"][0]).decode(),
  "entitlements": p["Entitlements"],
  "provisionedDevices": "ProvisionedDevices" in p,
  "provisionsAllDevices": bool(p.get("ProvisionsAllDevices", False)),
}))`], { encoding: "utf8", input: xml }))
  return {
    ...parsed,
    certificateSHA1: new X509Certificate(Buffer.from(parsed.certDer, "base64")).fingerprint.replaceAll(":", ""),
  }
}

export async function prepareSigning(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const teamId = requiredEnv(env, "APPLE_TEAM_ID")
  const p12Path = requiredEnv(env, "IOS_DIST_CERT_P12_PATH")
  const identities = distributionIdentitiesFromP12(p12Path, env.IOS_DIST_CERT_PASSWORD ?? "", teamId)
  const names = targets.map(target => requiredEnv(env, target.variable))
  const api = new AppStoreConnect(env)
  const resources = await Promise.all(names.map(async name => selectProfile(await api.list<ProfileResource>(`/v1/profiles?${new URLSearchParams({ "filter[name]": name })}`), name)))
  const temporary = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "deskfleet-ios-profiles-tmp-"))
  const staged: string[] = []
  try {
    const profiles = resources.map((resource, index) => {
      const path = join(temporary, `${index}.mobileprovision`)
      writeFileSync(path, Buffer.from(resource.attributes.profileContent, "base64"), { mode: 0o600 })
      const profile = decodeProfile(path)
      validateProfile(profile, targets[index]!.bundleId, teamId, identities)
      return { profile, path }
    })
    const certificate = profiles[0]!.profile.certificateSHA1
    if (profiles.some(({ profile }) => profile.certificateSHA1 !== certificate)) {
      throw new Error("App, BroadcastUpload, and ShareExtension profiles must use the same Distribution certificate")
    }
    const profilesDir = resolve(env.IOS_PROFILES_DIR?.trim() || join(env.RUNNER_TEMP || tmpdir(), "deskfleet-ios-profiles"))
    mkdirSync(profilesDir, { recursive: true, mode: 0o700 })
    const paths = profiles.map(({ profile, path }) => {
      const dest = join(profilesDir, `${profile.uuid}.mobileprovision`)
      copyFileSync(path, dest)
      staged.push(dest)
      console.log(`Validated App Store profile ${profile.name}, expires ${profile.expirationDate}`)
      return dest
    })
    const values = [
      `DESKFLEET_IOS_SIGNING_IDENTITY=${certificate}`,
      `DESKFLEET_IOS_SIGNING_P12_PATH=${p12Path}`,
      ...profiles.map(({ profile }, index) => `${targets[index]!.uuidOutput}=${profile.uuid}`),
      ...paths.map((dest, index) => `${targets[index]!.pathOutput}=${dest}`),
    ]
    if (env.GITHUB_ENV) appendFileSync(env.GITHUB_ENV, `${values.join("\n")}\n`)
    else console.log(values.map(value => `export ${value}`).join("\n"))
  } catch (error) {
    for (const path of staged) rmSync(path, { force: true })
    throw error
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (import.meta.main) await prepareSigning()
