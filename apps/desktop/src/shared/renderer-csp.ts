import { STATSIG_CONNECT_ORIGINS } from "@deskfleet/client/analytics-config"
import { parseSentryDsn } from "@deskfleet/client/sentry-config"
import { FILE_MEDIA_ORIGIN } from "./renderer-security.ts"

export const CSP_PLACEHOLDER = "__DESKFLEET_CONTENT_SECURITY_POLICY__"

export function rendererContentSecurityPolicy(
  production: boolean,
  statsigEnabled = false,
  sentryDsn?: string,
): string {
  const sentry = parseSentryDsn(sentryDsn)
  const scriptSources = [
    "'self'",
    "'wasm-unsafe-eval'",
  ]
  const imgSources = [
    "'self'",
    "data:",
    "blob:",
    "https://gravatar.com",
  ]
  const connectSources = [
    "'self'",
    "blob:",
    "data:",
    ...(production ? [] : ["ws://127.0.0.1:5173"]),
    ...(statsigEnabled ? STATSIG_CONNECT_ORIGINS : []),
    ...(sentry ? [sentry.origin] : []),
  ]
  return [
    "default-src 'none'",
    // Terminal image decoders and Office previews compile bundled WebAssembly.
    `script-src ${scriptSources.join(" ")}`,
    // Office parsers run in module Workers constructed from bundled source.
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    // User avatars come from Gravatar.
    `img-src ${imgSources.join(" ")}`,
    "font-src 'self' data:",
    `media-src 'self' blob: ${FILE_MEDIA_ORIGIN}`,
    // Fetch bundled WASM and in-memory previews; API traffic stays in main.
    `connect-src ${connectSources.join(" ")}`,
    "object-src 'none'",
    // Sandboxed HTML previews use app/Blob documents; Web Preview frames loopback HTTP/HTTPS dev servers.
    "frame-src 'self' blob: http://localhost:* http://127.0.0.1:* https://localhost:* https://127.0.0.1:*",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ")
}

export function injectRendererContentSecurityPolicy(
  html: string,
  production: boolean,
  statsigEnabled = false,
  sentryDsn?: string,
): string {
  if (!html.includes(CSP_PLACEHOLDER)) {
    throw new Error("Renderer HTML is missing the CSP placeholder")
  }
  return html.replaceAll(CSP_PLACEHOLDER, rendererContentSecurityPolicy(production, statsigEnabled, sentryDsn))
}
