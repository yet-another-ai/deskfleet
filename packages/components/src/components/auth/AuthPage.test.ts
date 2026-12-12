import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { HttpError, type HttpCentralClient } from "@deskfleet/client/http-central"
import { writeStoredTelemetryConsent } from "@deskfleet/client/marketing-attribution"
import { i18n } from "../../i18n/index.ts"
import { setErrorReportingUser } from "../../services/error-reporting.ts"
import OnboardingReel from "../account/OnboardingReel.vue"
import AuthPage from "./AuthPage.vue"

vi.mock("../../services/error-reporting.ts", () => ({ setErrorReportingUser: vi.fn() }))
vi.mock("altcha", () => {
  customElements.define("altcha-widget", class extends HTMLElement {
    connectedCallback() { this.dispatchEvent(new Event("load")) }
    async verify() {
      const config = JSON.parse(this.getAttribute("configuration")!)
      expect(config.humanInteractionSignature).toBe(false)
      return { payload: `proof-${config.challenge.id}` }
    }
  })
  return {}
})

let view: VueWrapper | undefined
afterEach(() => { view?.unmount(); localStorage.clear(); sessionStorage.clear(); history.replaceState(null, "", "/"); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })
const recentRequired = () => new HttpError(403, "Confirm your password or Passkey to continue.", undefined, "recent_authentication_required")
const dialog = () => new DOMWrapper(document.body).find('[role="dialog"]')
const button = (root: { findAll(selector: string): DOMWrapper<Element>[] }, label: string) => root.findAll("button").find(value => value.text() === label)!
const oauthProviders = [
  { provider: "github", label: "auth.signInWithGithub", authorizationUrl: "https://github.com/login/oauth/authorize" },
  { provider: "google", label: "auth.signInWithGoogle", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth" },
]

function mountAt(path: string, request: (method: string, path: string, body?: unknown) => Promise<unknown>, user?: object, methods = { password: true, passkey: false }) {
  history.replaceState(null, "", path)
  const api = { request: vi.fn((method, path, body) => path === "/api/auth/reauthenticate/methods"
    ? Promise.resolve(methods)
    : request(method, path, body)), status: async () => ({ user }), logout: vi.fn(async () => {}) } as unknown as HttpCentralClient
  view = mount(AuthPage, { props: { api }, global: { plugins: [i18n] }, attachTo: document.body })
  return api.request as ReturnType<typeof vi.fn>
}

test.each(["/auth/desktop?attempt=native-attempt", "/auth/github-app?user=u1"])("focus refresh preserves the sign-in form on %s", async path => {
  let finishRefresh: ((value: unknown) => void) | undefined
  let configCalls = 0
  mountAt(path, async () => {
    if (++configCalls === 1) return { registrationEnabled: true }
    return new Promise(resolve => { finishRefresh = resolve })
  })
  await flushPromises()
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await view!.get('input[type="password"]').setValue("password in progress")
  window.dispatchEvent(new Event("focus"))
  await view!.vm.$nextTick()
  expect((view!.get('input[type="email"]').element as HTMLInputElement).value).toBe("ada@example.test")
  expect((view!.get('input[type="password"]').element as HTMLInputElement).value).toBe("password in progress")
  finishRefresh!({ registrationEnabled: true })
  await flushPromises()
  expect((view!.get('input[type="email"]').element as HTMLInputElement).value).toBe("ada@example.test")
  expect((view!.get('input[type="password"]').element as HTMLInputElement).value).toBe("password in progress")
})

test("a failed focus refresh keeps the sign-in form", async () => {
  let calls = 0
  mountAt("/auth/desktop", async () => {
    if (++calls > 1) throw new Error("network failure")
    return { registrationEnabled: true }
  })
  await flushPromises()
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await view!.get('input[type="password"]').setValue("password in progress")
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect((view!.get('input[type="email"]').element as HTMLInputElement).value).toBe("ada@example.test")
  expect((view!.get('input[type="password"]').element as HTMLInputElement).value).toBe("password in progress")
})

test("an initial loading failure offers a retry", async () => {
  mountAt("/auth/desktop", async () => { throw new Error("network failure") })
  await flushPromises()
  expect(view!.text()).toContain(i18n.global.t("auth.unavailable"))
  expect(button(view!, i18n.global.t("auth.retry"))).toBeDefined()
})

test("a refresh failure after signing in offers a retry", async () => {
  let configCalls = 0
  mountAt("/auth/desktop?attempt=native-attempt", async (_method, path) => {
    if (path === "/api/auth/config" && ++configCalls > 1) throw new Error("network failure")
    return { registrationEnabled: true }
  })
  await flushPromises()
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await view!.get('input[type="password"]').setValue("password")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(view!.text()).toContain(i18n.global.t("auth.unavailable"))
  expect(button(view!, i18n.global.t("auth.retry"))).toBeDefined()
})

test("signing out hides the previous account while refreshing", async () => {
  let configCalls = 0
  let finishRefresh: ((value: unknown) => void) | undefined
  mountAt("/auth/desktop?attempt=native-attempt", async () => {
    if (++configCalls === 1) return { registrationEnabled: true }
    return new Promise(resolve => { finishRefresh = resolve })
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  expect(setErrorReportingUser).toHaveBeenLastCalledWith({ id: "u1", email: "ada@example.test" })
  await button(view!, i18n.global.t("auth.differentAccount")).trigger("click")
  await view!.vm.$nextTick()
  expect(setErrorReportingUser).toHaveBeenLastCalledWith(undefined)
  expect(view!.text()).toContain(i18n.global.t("auth.loading"))
  expect(view!.text()).not.toContain("ada@example.test")
  finishRefresh!({ registrationEnabled: true })
  await flushPromises()
})

test("focus refresh detects account changes and keeps error reporting identity in sync", async () => {
  history.replaceState(null, "", "/auth/desktop?attempt=native-attempt")
  let user: object | undefined
  const api = { request: vi.fn(async () => ({ registrationEnabled: true })), status: async () => ({ user }), logout: vi.fn(async () => { user = undefined }) } as unknown as HttpCentralClient
  view = mount(AuthPage, { props: { api }, global: { plugins: [i18n] }, attachTo: document.body })
  expect(setErrorReportingUser).toHaveBeenLastCalledWith(undefined)
  await flushPromises()
  expect(view!.find('input[type="email"]').exists()).toBe(true)
  user = { id: "u1", name: "Ada", email: "ada@example.test" }
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(view!.find('input[type="email"]').exists()).toBe(false)
  expect(view!.text()).toContain("ada@example.test")
  expect(setErrorReportingUser).toHaveBeenLastCalledWith({ id: "u1", email: "ada@example.test" })
  await button(view!, i18n.global.t("auth.differentAccount")).trigger("click")
  await flushPromises()
  expect(setErrorReportingUser).toHaveBeenLastCalledWith(undefined)
  user = { id: "u2", name: "Grace", email: "grace@example.test" }
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(view!.text()).toContain("grace@example.test")
  expect(setErrorReportingUser).toHaveBeenLastCalledWith({ id: "u2", email: "grace@example.test" })
  view.unmount()
  view = undefined
  expect(setErrorReportingUser).toHaveBeenLastCalledWith()
})

test("desktop approval confirms recent authentication in a dialog and keeps its attempt", async () => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  let approvals = 0
  const request = mountAt("/auth/desktop?attempt=native-attempt", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/auth/desktop/complete") {
      if (++approvals === 1) throw recentRequired()
      return { returnTo: "http://127.0.0.1:19091/callback?code=approved" }
    }
    return {}
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  expect(view!.find('input[type="email"]').exists()).toBe(false)
  expect(view!.text()).toContain("ada@example.test")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(dialog().text()).toContain(i18n.global.t("auth.reauthTitle"))
  expect(assign).not.toHaveBeenCalled()
  await dialog().get('input[type="password"]').setValue("A fresh password proof")
  await dialog().get("form").trigger("submit"); await flushPromises()
  expect(request.mock.calls.slice(-2)).toEqual([
    ["POST", "/api/auth/reauthenticate", { password: "A fresh password proof" }],
    ["POST", "/api/auth/desktop/complete", { attempt: "native-attempt" }],
  ])
  expect(assign).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:19091/callback?code=approved")
  expect(dialog().exists()).toBe(false)
})

test.each(oauthProviders.flatMap(value => [true, false].map(registrationEnabled => ({ ...value, registrationEnabled }))))("$provider sign-in requires terms even when registrationEnabled=$registrationEnabled", async ({ provider, label, authorizationUrl, registrationEnabled }) => {
  vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] })
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  const request = mountAt("/auth/desktop?attempt=native-attempt", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled, [`${provider}Enabled`]: true, termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "" }
    if (path === `/api/auth/${provider}/start`) return { authorizationUrl }
    return {}
  })
  await flushPromises()
  const signIn = button(view!, i18n.global.t(label))
  expect(signIn.attributes("disabled")).toBeUndefined()
  await signIn.trigger("click"); await flushPromises()
  expect(request).not.toHaveBeenCalledWith("POST", `/api/auth/${provider}/start`, expect.anything())
  const checkbox = view!.get('[role="checkbox"]')
  expect(checkbox.attributes("aria-invalid")).toBe("true")
  expect(view!.get('[role="alert"]').text()).toBe(i18n.global.t(`auth.${provider}TermsRequired`))
  const termsRow = checkbox.element.parentElement!
  expect(termsRow.style.translate).toBe("0px 0px")
  await vi.advanceTimersByTimeAsync(64)
  expect(parseFloat(termsRow.style.translate)).toBeLessThan(0)
  const interruptedPosition = termsRow.style.translate
  await signIn.trigger("click"); await flushPromises()
  expect(termsRow.style.translate).toBe(interruptedPosition)
  await vi.advanceTimersByTimeAsync(16)
  expect(parseFloat(termsRow.style.translate)).toBeLessThan(parseFloat(interruptedPosition))
  await vi.advanceTimersByTimeAsync(2000)
  expect(termsRow.style.translate).toBe("0px 0px")
  await checkbox.trigger("click")
  expect(checkbox.attributes("aria-invalid")).toBeUndefined()
  expect(view!.find('[role="alert"]').exists()).toBe(false)
  await signIn.trigger("click"); await flushPromises()
  expect(request).toHaveBeenCalledWith("POST", `/api/auth/${provider}/start`, { returnTo: "/auth/desktop?attempt=native-attempt", acceptedTerms: true })
  expect(assign).toHaveBeenCalledExactlyOnceWith(authorizationUrl)
})

test.each(oauthProviders.flatMap(value => [
  { code: "terms_required", message: "TermsRequired" },
  { code: "registration_disabled", message: "RegistrationDisabled" },
  { code: "email_conflict", message: "EmailConflict" },
  { code: "failed", message: "Failed" },
  { code: "unknown", message: "Failed" },
].map(error => ({ ...value, ...error }))))("$provider callback error $code is displayed and removed from browser history", async ({ provider, message, code }) => {
  mountAt(`/auth/login?${provider}Error=${code}`, async () => ({ registrationEnabled: true, [`${provider}Enabled`]: true }))
  await flushPromises()
  expect(view!.get('[role="alert"]').text()).toBe(i18n.global.t(`auth.${provider}${message}`))
  expect(location.search).toBe("")
})

test("password sign-in shows a localized invalid-credentials message", async () => {
  const request = mountAt("/auth/login", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/auth/login") throw new HttpError(401, "Wrong username or password.", undefined, "invalid_credentials")
    return {}
  })
  await flushPromises()
  expect(view!.findComponent(OnboardingReel).exists()).toBe(true)
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await view!.get('input[type="password"]').setValue("not-the-right-password")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(request).toHaveBeenCalledWith("POST", "/api/auth/login", { email: "ada@example.test", password: "not-the-right-password" })
  expect(view!.get('[role="alert"]').text()).toBe(i18n.global.t("auth.invalidCredentials"))
})

test("sign-in refreshes its proof after a rejected attempt and handles a policy change", async () => {
  let issued = 0
  const request = mountAt("/auth/login", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true, captchaEnabled: false }
    if (path === "/api/auth/captcha/challenge") return issued < 2 ? { id: ++issued } : undefined
    if (path === "/api/auth/login") throw issued === 0
      ? new HttpError(403, "Browser verification required", undefined, "captcha_required")
      : new HttpError(401, "Wrong username or password.", undefined, "invalid_credentials")
    return {}
  })
  await flushPromises()
  const credentials = { email: "ada@example.test", password: "not-the-right-password" }
  await view!.get('input[type="email"]').setValue(credentials.email)
  await view!.get('input[type="password"]').setValue(credentials.password)
  await view!.get("form").trigger("submit")
  await flushPromises()
  expect(view!.get('[role="alert"]').text()).toBe(i18n.global.t("auth.captchaRetry"))
  for (const id of [1, 2]) {
    await view!.get("form").trigger("submit")
    await vi.waitFor(() => expect(request).toHaveBeenLastCalledWith("POST", "/api/auth/login", { ...credentials, altcha: `proof-${id}` }))
  }
  await view!.get("form").trigger("submit")
  await flushPromises()
  expect(request).toHaveBeenLastCalledWith("POST", "/api/auth/login", credentials)
  expect(request.mock.calls.filter(([, path]) => path === "/api/auth/captcha/challenge").map(([, , body]) => body)).toEqual(Array(3).fill({ action: "login" }))
  expect(view!.text()).not.toContain(i18n.global.t("auth.captchaNotice"))
})

test.each([
  { action: "passkey", label: "auth.signInWithPasskey", path: "/api/auth/passkeys/login/options", body: { email: "ada@example.test" } },
  ...oauthProviders.map(({ provider, label }) => ({ action: provider, label, path: `/api/auth/${provider}/start`, body: { returnTo: "/", acceptedTerms: false } })),
])("$action sign-in submits its proof before starting authentication", async ({ action, label, path, body }) => {
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON() {} })
  const request = mountAt("/auth/login", async (_method, endpoint) => {
    if (endpoint === "/api/auth/config") return { captchaEnabled: true, githubEnabled: true, googleEnabled: true }
    if (endpoint === "/api/auth/captcha/challenge") return { id: 1 }
    if (endpoint === path) throw new HttpError(403, "Browser verification failed", undefined, "captcha_invalid")
    return {}
  })
  await flushPromises()
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await button(view!, i18n.global.t(label)).trigger("click")
  await vi.waitFor(() => expect(request).toHaveBeenLastCalledWith("POST", path, { ...body, altcha: "proof-1" }))
  expect(request).toHaveBeenCalledWith("POST", "/api/auth/captcha/challenge", { action })
  expect(view!.get('[role="alert"]').text()).toBe(i18n.global.t("auth.captchaRetry"))
})

test("password sign-in falls back to a safe message for unexpected server failures", async () => {
  mountAt("/auth/login", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/auth/login") throw new HttpError(500, "postgres://user:secret@db/private detail", undefined, "internal")
    return {}
  })
  await flushPromises()
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await view!.get('input[type="password"]').setValue("A deliberately long password")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(view!.get('[role="alert"]').text()).toBe(i18n.global.t("auth.signInFailed"))
  expect(view!.get('[role="alert"]').text()).not.toContain("secret")
  expect(view!.get('[role="alert"]').text()).not.toContain("postgres")
})

test.each(oauthProviders)("$provider sign-in restores an email verification token without sending it in the return path", async ({ provider, label, authorizationUrl }) => {
  vi.spyOn(location, "assign").mockImplementation(() => {})
  const request = mountAt("/auth/email/verify#token=secret", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true, [`${provider}Enabled`]: true }
    if (path === `/api/auth/${provider}/start`) return { authorizationUrl }
    return {}
  })
  await flushPromises()
  expect(location.hash).toBe("")
  await button(view!, i18n.global.t(label)).trigger("click"); await flushPromises()
  expect(request).toHaveBeenCalledWith("POST", `/api/auth/${provider}/start`, { returnTo: "/auth/email/verify", acceptedTerms: false })
  view!.unmount()
  const next = mountAt("/auth/email/verify", async () => ({ registrationEnabled: true, [`${provider}Enabled`]: true }), { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  expect(setErrorReportingUser).toHaveBeenLastCalledWith({ id: "u1", email: "ada@example.test" })
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(next).toHaveBeenCalledWith("POST", "/api/auth/email/verify", { token: "secret" })
  expect(sessionStorage.getItem("deskfleet-email-verify-token")).toBeNull()
  expect(setErrorReportingUser).toHaveBeenLastCalledWith()
})

test.each([true, false])("Google sign-in is shown only when configured: %s", async googleEnabled => {
  mountAt("/auth/login", async () => ({ registrationEnabled: true, githubEnabled: true, googleEnabled }))
  await flushPromises()
  expect(!!button(view!, i18n.global.t("auth.signInWithGoogle"))).toBe(googleEnabled)
  expect(button(view!, i18n.global.t("auth.signInWithGithub"))).toBeDefined()
})

test("Google sign-in shares consent with GitHub and preserves the continuation after a callback error", async () => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  const request = mountAt("/auth/desktop?attempt=native-attempt&googleError=failed", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true, githubEnabled: true, googleEnabled: true, termsOfServiceUrl: "https://example.test/terms" }
    if (path === "/api/auth/google/start") return { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth" }
    return {}
  })
  await flushPromises()
  expect(view!.findAll('[role="checkbox"]')).toHaveLength(1)
  expect(location.search).toBe("?attempt=native-attempt")
  await view!.get('[role="checkbox"]').trigger("click")
  await button(view!, i18n.global.t("auth.signInWithGoogle")).trigger("click"); await flushPromises()
  expect(request).toHaveBeenCalledWith("POST", "/api/auth/google/start", { returnTo: "/auth/desktop?attempt=native-attempt", acceptedTerms: true })
  expect(assign).toHaveBeenCalledExactlyOnceWith("https://accounts.google.com/o/oauth2/v2/auth")
  expect(button(view!, i18n.global.t("auth.signInWithGithub")).attributes("disabled")).toBeDefined()
})

test("closed registration presents the site policy without an email submission form", async () => {
  mountAt("/auth/register", async () => ({ registrationEnabled: false }))
  await flushPromises()
  expect(view!.find("form").exists()).toBe(false)
  expect(view!.get('[role="status"]').text()).toBe(i18n.global.t("auth.registrationClosed"))
})

test.each([false, true])("registration resends to the same address after a pause (ALTCHA enabled: %s)", async captchaEnabled => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  let issued = 0
  const request = mountAt("/auth/register", async (_method, path) => path === "/api/auth/captcha/challenge" ? { id: ++issued }
    : { registrationEnabled: true, captchaEnabled, termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "https://example.test/privacy" })
  // Preload the widget mock so the case uses fake timers only for the resend clock.
  if (captchaEnabled) await import("altcha")
  await flushPromises()
  await view!.get('input[type="email"]').setValue("grace@example.test")
  await view!.get('[role="checkbox"]').trigger("click")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(view!.get("h1").text()).toBe(i18n.global.t("auth.checkInbox"))
  expect(view!.text()).toContain("grace@example.test")
  const resend = button(view!, i18n.global.t("auth.resend"))
  expect(resend.attributes("disabled")).toBeDefined()
  vi.advanceTimersByTime(30_000); await flushPromises()
  await resend.trigger("click"); await flushPromises()
  expect(request.mock.calls.filter(([, path]) => path === "/api/auth/register")).toEqual([
    ["POST", "/api/auth/register", { email: "grace@example.test", acceptedTerms: true, ...(captchaEnabled ? { altcha: "proof-1" } : {}) }],
    ["POST", "/api/auth/register", { email: "grace@example.test", acceptedTerms: true, ...(captchaEnabled ? { altcha: "proof-2" } : {}) }],
  ])
  expect(issued).toBe(captchaEnabled ? 2 : 0)
  expect(view!.get('[role="status"]').text()).toBe(i18n.global.t("auth.sentAgain"))
})

test.each([
  { termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "https://example.test/privacy" },
  { termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "" },
  { termsOfServiceUrl: "", privacyTermsUrl: "https://example.test/privacy" },
])("registration requires explicit consent to configured terms: %j", async config => {
  const request = mountAt("/auth/register", async () => ({ registrationEnabled: true, ...config }))
  await flushPromises()
  await view!.get('input[type="email"]').setValue("grace@example.test")
  const checkbox = view!.get('[role="checkbox"]')
  const submit = view!.get('button[type="submit"]')
  const terms = [config.termsOfServiceUrl && "Terms of Service", config.privacyTermsUrl && "Privacy Terms"].filter(Boolean)
  expect(view!.get(`#${checkbox.attributes("aria-labelledby")}`).text().replace(/\s+/g, " ")).toBe(`I agree to the ${terms.join(" and ")}`)
  expect(checkbox.attributes("aria-checked")).toBe("false")
  expect(submit.attributes("disabled")).toBeDefined()
  // Exercise the submit handler as well as the disabled button.
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(request.mock.calls.some(([, path]) => path === "/api/auth/register")).toBe(false)
  const links = view!.findAll('a[target="_blank"]')
  expect(links.map(link => link.attributes("href"))).toEqual(Object.values(config).filter(Boolean))
  for (const link of links) {
    expect(link.attributes("rel")).toBe("noopener noreferrer")
    await link.trigger("click")
    expect(checkbox.attributes("aria-checked")).toBe("false")
  }
  await checkbox.trigger("click")
  expect(submit.attributes("disabled")).toBeUndefined()
  await checkbox.trigger("click")
  expect(submit.attributes("disabled")).toBeDefined()
  await checkbox.trigger("click")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(request).toHaveBeenLastCalledWith("POST", "/api/auth/register", { email: "grace@example.test", acceptedTerms: true })
})

test("registration with no configured terms does not require a checkbox", async () => {
  const request = mountAt("/auth/register", async () => ({ registrationEnabled: true, termsOfServiceUrl: "", privacyTermsUrl: "" }))
  await flushPromises()
  expect(view!.find('[role="checkbox"]').exists()).toBe(false)
  expect(view!.get('button[type="submit"]').attributes("disabled")).toBeUndefined()
  await view!.get('input[type="email"]').setValue("grace@example.test")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(request).toHaveBeenLastCalledWith("POST", "/api/auth/register", { email: "grace@example.test", acceptedTerms: false })
})

test("recovery does not request consent even when registration terms are configured", async () => {
  const request = mountAt("/auth/recovery", async () => ({ registrationEnabled: true, termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "https://example.test/privacy" }))
  await flushPromises()
  expect(view!.findComponent(OnboardingReel).exists()).toBe(false)
  expect(view!.find('[role="checkbox"]').exists()).toBe(false)
  expect(view!.find('a[target="_blank"]').exists()).toBe(false)
  await view!.get('input[type="email"]').setValue("grace@example.test")
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(request).toHaveBeenLastCalledWith("POST", "/api/auth/recovery", { email: "grace@example.test" })
})

test("a mailed link without its token offers a new link instead of a form", async () => {
  mountAt("/auth/recovery/complete", async () => ({ registrationEnabled: true }))
  await flushPromises()
  expect(view!.find("form").exists()).toBe(false)
  expect(view!.get("h1").text()).toBe(i18n.global.t("auth.linkInvalid"))
  expect(view!.get('a[href="/auth/recovery"]').text()).toBe(i18n.global.t("auth.requestNewLink"))
})

test("signing out everywhere is confirmed, then retried after recent authentication", async () => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  let revocations = 0
  const request = mountAt("/auth/account", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/auth/passkeys") return []
    if (path === "/api/auth/sessions") return [
      { id: "s1", deviceId: "s1", createdAt: "2026-10-20T10:00:00Z", expiresAt: "2026-11-19T10:00:00Z", current: true },
      { id: "s2", deviceId: "s2", createdAt: "2026-10-21T10:00:00Z", expiresAt: "2026-11-20T10:00:00Z", current: false },
    ]
    if (path === "/api/auth/sessions/revoke-all" && ++revocations === 1) throw recentRequired()
    return {}
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  expect(view!.findAll("[data-login-session]")).toHaveLength(2)
  await button(view!, i18n.global.t("auth.revokeAll")).trigger("click"); await flushPromises()
  await button(dialog(), i18n.global.t("auth.revokeAll")).trigger("click"); await flushPromises()
  const prompt = new DOMWrapper(document.body).findAll('[role="dialog"]').at(-1)!
  expect(prompt.text()).toContain(i18n.global.t("auth.reauthTitle"))
  await prompt.get('input[type="password"]').setValue("correct horse battery staple")
  await prompt.get("form").trigger("submit"); await flushPromises()
  expect(request.mock.calls.filter(([, path]) => path.startsWith("/api/auth/sessions/") || path === "/api/auth/reauthenticate").map(([, path]) => path)).toEqual([
    "/api/auth/sessions/revoke-all", "/api/auth/reauthenticate", "/api/auth/sessions/revoke-all",
  ])
  expect(assign).toHaveBeenCalledExactlyOnceWith("/auth/login")
})

test("/auth/account renders a scrollable container within the clipped app shell", async () => {
  mountAt("/auth/account", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/auth/passkeys") return []
    if (path === "/api/auth/sessions") return []
    return {}
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  expect(view!.attributes("data-ui-scroll-area")).toBe("")
  expect(view!.classes()).toContain("h-full")
})

test("GitHub App authorization confirms the expected DeskFleet account before redirecting", async () => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  const request = mountAt("/auth/github-app?user=u1", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/integrations/github") return { configured: true, authorized: false }
    if (path === "/api/integrations/github/authorization/start") return { authorizationUrl: "https://github.com/login/oauth/authorize?client_id=app" }
    return {}
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  expect(view!.text()).toContain("ada@example.test")
  expect(assign).not.toHaveBeenCalled()
  await button(view!, "Authorize").trigger("click"); await flushPromises()
  expect(request).toHaveBeenCalledWith("POST", "/api/integrations/github/authorization/start", { expectedUserId: "u1" })
  expect(assign).toHaveBeenCalledExactlyOnceWith("https://github.com/login/oauth/authorize?client_id=app")
})

test("GitHub App authorization refuses a different browser account", async () => {
  const request = mountAt("/auth/github-app?user=u1", async () => ({ registrationEnabled: true }), { id: "u2", name: "Bob" })
  await flushPromises()
  expect(view!.get('[role="alert"]').text()).toContain("different DeskFleet account")
  expect(button(view!, "Authorize")).toBeUndefined()
  expect(button(view!, i18n.global.t("auth.differentAccount"))).toBeDefined()
  expect(request).not.toHaveBeenCalledWith("GET", "/api/integrations/github")
})

test.each(["/auth/desktop?attempt=native-attempt", "/auth/account"])("passwordless confirmation on %s offers email without redirecting", async path => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  vi.stubGlobal("PublicKeyCredential", class { static parseCreationOptionsFromJSON() {} })
  const request = mountAt(path, async (method, endpoint) => {
    if (endpoint === "/api/auth/config") return {}
    if (endpoint === "/api/auth/passkeys" || endpoint === "/api/auth/sessions") return []
    if (endpoint === "/api/auth/reauthenticate/email") return { challengeId: "email-challenge", expiresIn: 600, retryAfter: 60 }
    if (method === "POST") throw recentRequired()
  }, { id: "u1", name: "Ada", email: "ada@example.test" }, { password: false, passkey: false })
  await flushPromises()
  if (path.startsWith("/auth/desktop")) await view!.get("form").trigger("submit")
  else {
    await button(view!, i18n.global.t("auth.addPasskey")).trigger("click")
    await flushPromises()
    await dialog().get('input[name="passkey-name"]').setValue("First Passkey")
    await dialog().get("form").trigger("submit")
  }
  await flushPromises()
  const prompt = new DOMWrapper(document.body).findAll('[role="dialog"]').at(-1)!
  expect(prompt.find('input[type="password"]').exists()).toBe(false)
  for (const label of ["auth.usePasskeyInstead", "auth.signInWithGoogle", "auth.signInWithGithub"]) {
    expect(button(prompt, i18n.global.t(label))).toBeUndefined()
  }
  await button(prompt, i18n.global.t("auth.useEmailCode")).trigger("click")
  await flushPromises()
  expect(prompt.find('input[autocomplete="one-time-code"]').exists()).toBe(true)
  expect(request).toHaveBeenCalledWith("POST", "/api/auth/reauthenticate/email", {})
  expect(assign).not.toHaveBeenCalled()
})

test("email confirmation retries desktop approval in place and keeps failures open", async () => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  let approvals = 0
  const request = mountAt("/auth/desktop?attempt=native-attempt", async (_method, path, body) => {
    if (path === "/api/auth/config") return {}
    if (path === "/api/auth/desktop/complete") {
      if (++approvals === 1) throw recentRequired()
      return { returnTo: "http://127.0.0.1:19091/callback#loginCode=approved" }
    }
    if (path === "/api/auth/reauthenticate/email") return { challengeId: "email-challenge", expiresIn: 600, retryAfter: 60 }
    if (path === "/api/auth/reauthenticate/email/verify" && (body as { code: string }).code !== "123456") throw new Error("Invalid verification code")
    return {}
  }, { id: "u1", name: "Ada", email: "ada@example.test" }, { password: false, passkey: false })
  await flushPromises()
  await view!.get("form").trigger("submit"); await flushPromises()
  await button(dialog(), i18n.global.t("auth.useEmailCode")).trigger("click"); await flushPromises()
  expect(dialog().text()).toContain(i18n.global.t("auth.emailCodeSent"))
  expect(button(dialog(), i18n.global.t("auth.emailCodeResendIn", { seconds: 60 })).attributes("disabled")).toBeDefined()
  await dialog().get('input[autocomplete="one-time-code"]').setValue("000000")
  await dialog().get("form").trigger("submit"); await flushPromises()
  expect(dialog().get('[role="alert"]').text()).toBe("Invalid verification code")
  expect(approvals).toBe(1)
  expect(assign).not.toHaveBeenCalled()
  await dialog().get('input[autocomplete="one-time-code"]').setValue("123456")
  await dialog().get("form").trigger("submit"); await flushPromises()
  expect(request).toHaveBeenCalledWith("POST", "/api/auth/reauthenticate/email/verify", { challengeId: "email-challenge", code: "123456" })
  await vi.waitFor(() => expect(approvals).toBe(2))
  expect(dialog().exists()).toBe(false)
  expect(assign).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:19091/callback#loginCode=approved")
})

test("desktop approval still navigates custom schemes and keeps an explicit app link", async () => {
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  mountAt("/auth/desktop?attempt=native-attempt", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true }
    if (path === "/api/auth/desktop/complete") return { returnTo: "ai.yetanother.deskfleet://auth/callback#loginCode=approved" }
    return {}
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  await view!.get("form").trigger("submit"); await flushPromises()
  expect(assign).toHaveBeenCalledExactlyOnceWith("ai.yetanother.deskfleet://auth/callback#loginCode=approved")
  const link = view!.findAll("a").find(value => value.text() === i18n.global.t("auth.openDesktop"))!
  expect(link.attributes("href")).toBe("ai.yetanother.deskfleet://auth/callback#loginCode=approved")
  expect(view!.text()).toContain(i18n.global.t("auth.openDesktopHint"))
})

test("email delivery failure leaves confirmation open with a retry cooldown", async () => {
  mountAt("/auth/desktop?attempt=native-attempt", async (_method, path) => {
    if (path === "/api/auth/config") return {}
    if (path === "/api/auth/desktop/complete") throw recentRequired()
    if (path === "/api/auth/reauthenticate/email") throw new Error("Email delivery failed")
  }, { id: "u1", name: "Ada", email: "ada@example.test" })
  await flushPromises()
  await view!.get("form").trigger("submit"); await flushPromises()
  await button(dialog(), i18n.global.t("auth.useEmailCode")).trigger("click"); await flushPromises()
  expect(dialog().get('[role="alert"]').text()).toBe("Email delivery failed")
  expect(dialog().find('input[autocomplete="one-time-code"]').exists()).toBe(false)
  expect(button(dialog(), i18n.global.t("auth.emailCodeResendIn", { seconds: 60 })).attributes("disabled")).toBeDefined()
})


test("failed email resend clears the replaced proof and waits before another attempt", async () => {
  vi.useFakeTimers()
  let sends = 0
  const request = mountAt("/auth/desktop?attempt=native-attempt", async (_method, path) => {
    if (path === "/api/auth/config") return {}
    if (path === "/api/auth/desktop/complete") throw recentRequired()
    if (path === "/api/auth/reauthenticate/email") {
      if (++sends > 1) throw new Error("Email delivery failed")
      return { challengeId: "old-challenge", expiresIn: 600, retryAfter: 60 }
    }
  }, { id: "u1", name: "Ada", email: "ada@example.test" }, { password: false, passkey: false })
  await flushPromises()
  await view!.get("form").trigger("submit"); await flushPromises()
  await button(dialog(), i18n.global.t("auth.useEmailCode")).trigger("click"); await flushPromises()
  await dialog().get('input[autocomplete="one-time-code"]').setValue("123456")
  await vi.advanceTimersByTimeAsync(60_000)
  await button(dialog(), i18n.global.t("auth.resend")).trigger("click"); await flushPromises()
  expect(dialog().find('input[autocomplete="one-time-code"]').exists()).toBe(false)
  expect(dialog().get('[role="alert"]').text()).toBe("Email delivery failed")
  expect(button(dialog(), i18n.global.t("auth.emailCodeResendIn", { seconds: 60 })).attributes("disabled")).toBeDefined()
  expect(request.mock.calls.some(([, path]) => path === "/api/auth/reauthenticate/email/verify")).toBe(false)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(button(dialog(), i18n.global.t("auth.useEmailCode")).attributes("disabled")).toBeUndefined()
})

test.each(["resolved", "timed out"] as const)("sign-in keeps the form disabled while telemetry consent sync is %s before navigating", async outcome => {
  vi.useFakeTimers()
  const assign = vi.spyOn(location, "assign").mockImplementation(() => {})
  writeStoredTelemetryConsent("declined")
  const consent = Promise.withResolvers<void>()
  const request = mountAt("/auth/login", async (_method, path) => {
    if (path === "/api/auth/config") return { registrationEnabled: true, telemetryEnabled: true, githubEnabled: true }
    if (path === "/api/me/telemetry-consent") return consent.promise
    return {}
  })
  await flushPromises()
  await view!.get('input[type="email"]').setValue("ada@example.test")
  await view!.get('input[type="password"]').setValue("password")
  await view!.get("form").trigger("submit")
  await flushPromises()
  expect(request).toHaveBeenCalledWith("PUT", "/api/me/telemetry-consent", { consented: false })
  expect(assign).not.toHaveBeenCalled()
  expect(view!.get('input[type="email"]').attributes("disabled")).toBeDefined()
  expect(view!.get('input[type="password"]').attributes("disabled")).toBeDefined()
  expect(view!.get('button[type="submit"]').attributes("disabled")).toBeDefined()
  expect(button(view!, i18n.global.t("auth.signInWithGithub")).attributes("disabled")).toBeDefined()
  await view!.get("form").trigger("submit")
  await flushPromises()
  expect(request.mock.calls.filter(([, path]) => path === "/api/auth/login")).toHaveLength(1)

  if (outcome === "resolved") consent.resolve()
  else await vi.advanceTimersByTimeAsync(1_000)
  await flushPromises()
  expect(assign).toHaveBeenCalledExactlyOnceWith("/")
  expect(view!.get('button[type="submit"]').attributes("disabled")).toBeDefined()
})
