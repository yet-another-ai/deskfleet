# Self-hosted backend

This guide is the production deployment of DeskFleet's central server. It covers
the `deskfleet-server` process, PostgreSQL, an SMTP relay, a TLS reverse
proxy, an optional TURN relay, and bundled or independent Web hosting.
For hosted plan enforcement and the official v0.1.0 trial, see the
[hosted deployment checklist](hosted-deployment.md).

The [server guide](../../apps/server/README.md) owns the HTTP API and local
configuration. The [development environment](environment.md#local-docker-compose)
owns the loopback Compose stack. That stack is not a production layout: every
published port binds to `127.0.0.1`, the passwords are public development
credentials, and the API process is not one of the containers.

## What this release runs

One or more `deskfleet-server` processes speak plain HTTP behind the same
reverse proxy or load balancer. Each process owns its WebSockets. PostgreSQL
shares machine-route ownership, cross-instance requests/responses, client events,
revocations, and SDP negotiation state. HTTP requests and WebSockets do not need
to reach the same instance; sticky sessions are not required.

Use the same read-write `DATABASE_URL`, stable `DESKFLEET_PUBLIC_URL`, and
authentication, billing, and ICE configuration on every instance. Each process
generates its own internal routing identity, so no replica-ID environment
variable or additional broker is needed. PostgreSQL process leases expire after
30 seconds; expired owners are no longer advertised as online. A replacement
daemon connection fences the previous socket's responses and cleanup.

Routing messages expire after 120 seconds and are consumed at most once. An API
crash can interrupt a pending RPC even after the daemon accepted its command;
inspect the operation receipt before retrying. PostgreSQL outages stop routing
and close signaling sockets for reconnect. They do not revoke established
WebRTC grants or stop agents and terminals on the daemon.

Daemon sockets reconcile peer grants from PostgreSQL every 20 seconds. A
revocation whose broadcast was lost is applied at the next successful
reconciliation; active grants are retained. This recovery requires a working
database and signaling connection. Reconnecting daemons also receive a fresh
reconciliation at connection setup.

The official image serves the Vue application from the same process as the API.
For a binary deployment, `DESKFLEET_WEB_DIRECTORY` enables static hosting;
without it the process serves only the API. TLS terminates at the reverse proxy.
Workspace files and agent execution stay on enrolled machines. The API authorizes
management calls and WebRTC signaling, then stores account data and replicas of
catalogs and Agent history.

PostgreSQL holds the central records; optional Redis carries TURN usage
notifications. There is no object store. The tables are the `cp_*` schema created
in the connection's search path (normally `public`). Startup applies them before
the listener opens.

| Durable central records | Machine-owned execution data |
| --- | --- |
| Verified user profiles, password hashes, and Passkey public credentials | Agent CLI credential files |
| Login-session, host-identity, Team-registration, invitation, and exchange-token hashes | Host identity proof (`machine-identity.json`) and each Team's execution credential (`central.json`) |
| Teams, roles, and invitations | Workspace files, Git worktrees, and terminal transcripts |
| Shared Machine identities, unique Team registrations, catalog snapshots, and provider display metadata | Registration directory registry, provider executable paths, and environment configuration |
| Agent session snapshots, event pages, and command audit | Desktop media |

Synchronized provider rows keep id, template, name, and icon. Template rows keep
id and name. These catalog rows omit binary paths and environment values.
Cross-instance management RPCs still carry operation parameters and results,
including provider environment values, through `cp_realtime_messages`. Those
payloads have a 120-second expiry and are deleted on consumption or periodic
expiry cleanup; the router does not log them. Database snapshots and backups can
retain those payloads beyond their live-table lifetime and must be treated as
containing sensitive operation data.

Terminal output is never uploaded. A central backup cannot reconstruct a
machine's complete working directories, shells, or provider configuration.

`GET /healthz` is unauthenticated process liveness. The JSON body is
`status` (`ok`), `version` (the server package version), and
`protocol_version` (currently `1`, snake_case). It does not query PostgreSQL.
Migrations and authentication configuration validation have already succeeded if the process is
listening; a later database outage leaves `/healthz` green while API calls fail.

`PROTOCOL_VERSION` is still provisional. Contracts evolve in place at version
`1` until maintainers declare a freeze.

## Explicitly unsupported

- API instances using different databases or public service identities for one
  installation.
- A production Compose file. `compose.yaml` is the local development dependency
  stack only; the server container image is described in the server guide.
- TLS inside `deskfleet-server`. The listener is HTTP. The binary does not read
  `X-Forwarded-*` or a certificate path.
- Cross-site browser/API hosting on unrelated domains. Cookies use SameSite=Lax.
- An authentication bypass or automatic first-user administrator grant.
- SQLite, or any `DATABASE_URL` that does not start with `postgres://` or
  `postgresql://`.
- Retargeting enrolled machines after `DESKFLEET_PUBLIC_URL` changes. The
  repository has no migration for that.
- Importing an old unauthenticated daemon directory into a Team. Automatic
  upgrade adoption applies to an enrolled catalog at its existing directory;
  enrollment does not copy unrelated development resources.

## Prerequisites

- PostgreSQL 17 or later; development and CI currently use 18.6. The server
  does not probe the major version. The connected role needs to create and
  modify tables in its search path. The `pg_trgm` extension must be available for
  search indexes. Migrations install this trusted extension in `public`, which
  requires `CREATE` privilege on the database and target schema; alternatively,
  an administrator can install it in `public` before running migrations.
- An SMTP relay with STARTTLS and credentials, for verification and recovery mail.
- A TLS reverse proxy that can upgrade WebSockets, accept request bodies of at
  least 64 MiB, and keep a connection idle for more than 60 seconds.
- A TURN server that implements the REST credential mechanism, when peers
  cannot connect directly. STUN is optional.
- The official `deskfleet-server` image, which includes the Web client for browser
  use and Electron authentication, or the server binary and a separate Web build.
  Build the daemon and Electron for the computers that execute agents; they do
  not run on the API host.
- An accurate API host clock for session, challenge and entitlement deadlines.

Build the API from this repository. CI compiles the same server and daemon
binaries for Linux x64, Linux arm64, macOS arm64, and Windows x64, and the
Linux x64 job also uploads a Web client built without
`VITE_DESKFLEET_SERVER_URL` (that build calls the origin that serves the page).
Those uploads are workflow artifacts kept for 14 days. Version-tag builds also
publish a container image with the server and same-version Web build, plus draft
release archives. The Web build also remains available as a workflow artifact
for independent hosting. Neither workflow deploys the application. See
[tagged releases](ci.md#tagged-releases).

## Recommended layout

Put PostgreSQL and the server behind the proxy. Bind a host binary to loopback,
or publish the container's port only to the proxy's network. Browsers, Electron,
and daemons use the proxy's HTTPS origin. TURN, when you run it, is a separate
public UDP/TCP service; the API does not carry media.

```text
browsers, Electron, daemons
        |  HTTPS and WSS
        v
TLS reverse proxy
        |  all paths
        v
deskfleet-server instance(s)
        |-- /api and /healthz --> API handlers
        |-- / and /auth/*     --> Web index.html
        |-- static files     --> bundled Web directory
        |
        +--> PostgreSQL (read-write URL in DATABASE_URL)
        +--> outbound STARTTLS to the configured SMTP relay

browsers and daemons  --UDP/TCP-->  TURN listening port and relay range
```

Two public shapes work:

| Shape | API origin | Web origin | What to set |
| --- | --- | --- | --- |
| One hostname | `https://fleet.example.com` | same | Leave `VITE_DESKFLEET_SERVER_URL` unset. `DESKFLEET_WEB_ORIGINS` can stay empty. Set `DESKFLEET_AUTH_WEB_URL=https://fleet.example.com`. |
| Split hosts | `https://api.example.com` | `https://app.example.com` | Build the Web client with `VITE_DESKFLEET_SERVER_URL=https://api.example.com`. Set `DESKFLEET_WEB_ORIGINS=https://app.example.com` and `DESKFLEET_AUTH_WEB_URL=https://app.example.com`. |

Electron uses the built-in `127.0.0.1` loopback callback allowlist. The daemon's `--server-url` is the API origin, with no path.

The official image serves the one-hostname layout by default. Independent Web
hosting can use either shape: serve the Web files from a static host and route
API requests to the server. A binary with `DESKFLEET_WEB_DIRECTORY` unset remains
API-only, including during local development with Vite.

A process supervisor should restart the API on failure and inject the
environment from the host's secret store. The binary has no working-directory
requirement and does not need Node, mise, or a source checkout at runtime.
Stopping it with SIGINT or SIGTERM uses Actix Web's graceful shutdown. Daemons
reconnect and receive peer grants that are still valid in PostgreSQL.
Established WebRTC keeps working until revocation or the grant's original
24-hour deadline. Completed SDP answers are shared between instances. A crash
during an unfinished exchange can still require a new peer authorization.

## Build

From a checkout, with the locked toolchain:

```sh
mise install --locked
# Bake a split API origin into the Web client when it differs from the page.
# export VITE_DESKFLEET_SERVER_URL=https://api.example.com
mise run build
```

`mise run build` produces:

- `target/<host-triple>/release/deskfleet-server` (`.exe` on Windows; obtain the
  triple with `mise exec -- rustc --print host-tuple`)
- `apps/daemon/dist/deskfleet-daemon` (`.exe` on Windows)
- `apps/web/dist/` for the static Web client

To serve this Web build from a binary, set `DESKFLEET_WEB_DIRECTORY` to its
absolute directory path. The directory must contain `index.html`. The official
image copies these files to `/usr/share/deskfleet/web` and sets the variable for
you; it requires no Node runtime or additional Web server.

`VITE_DESKFLEET_SERVER_URL` is read when the Web or Electron client is compiled.
Changing a compiled API origin requires rebuilding the affected client. The UI has no
backend-address setting, and saved account data cannot override that choice.
Without the variable, production Web builds use the page's origin and Electron
uses `http://localhost:8080`. Build Electron for this deployment with:

```sh
VITE_DESKFLEET_SERVER_URL=https://api.example.com mise run desktop:build
```

A debug build (`mise run backend:dev` or `cargo build -p deskfleet-server`) is for
development. Production runs the release binary.

## Configuration reference

The process reads only these variables. Unknown names are ignored. Comma
separated lists are split on `,`, trimmed, and empty items dropped.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes |  | `postgres://` or `postgresql://` URL, including credentials, database name, and any driver options such as `sslmode`. Empty is rejected. Other schemes are rejected. There is no separate pool-size or database-TLS variable. |
| `DESKFLEET_BIND_ADDR` | no | `127.0.0.1:8080` | `IP:port` of the plain HTTP listener. A hostname is invalid. |
| `DESKFLEET_WEB_DIRECTORY` | no | unset for binaries; `/usr/share/deskfleet/web` in the image | Directory containing the built Web `index.html` and assets. Set an absolute path to enable Web hosting alongside the API. Unset keeps the binary API-only. |
| `DESKFLEET_PUBLIC_URL` | no | `http://localhost:8080` | External origin and the server identity (`serverId`). Use an `https` origin with no path and no trailing slash. The raw string is what daemons store. |
| `DESKFLEET_TRUSTED_PROXY_IPS` | behind a proxy | empty | Comma-separated exact proxy IPs allowed to supply `X-Real-IP` for authentication rate limits. |
| `DESKFLEET_AUTH_WEB_URL` | for split hosts | first Web origin or API origin | Trusted origin serving `/auth/*`, verification links and Passkeys. |
| `DESKFLEET_GITHUB_CLIENT_ID`, `DESKFLEET_GITHUB_CLIENT_SECRET` | for GitHub login | unset | GitHub OAuth app credentials. Set both to enable GitHub login; keep the secret in the supervisor’s secret store. |
| `DESKFLEET_GOOGLE_CLIENT_ID`, `DESKFLEET_GOOGLE_CLIENT_SECRET` | for Google login | unset | Google OAuth Web application credentials. Set both to enable Google login; keep the secret in the supervisor’s secret store. |
| `DESKFLEET_GITHUB_APP_SLUG`, `DESKFLEET_GITHUB_APP_CLIENT_ID`, `DESKFLEET_GITHUB_APP_CLIENT_SECRET` | for GitHub settings | unset | Separate GitHub App registration for repository integration. Set all three; the client secret remains server-side. |
| `DESKFLEET_GITHUB_APP_WEBHOOK_SECRET` | optional with GitHub App | unset | Shared secret for signed GitHub App webhooks at `<DESKFLEET_PUBLIC_URL>/api/integrations/github/webhook`. Enables push-driven PR status updates instead of periodic polling. |
| `DESKFLEET_WEBAUTHN_RP_ID` | no | Web hostname | Stable Passkey relying-party ID. |
| `DESKFLEET_SMTP_HOST` | outside localhost | unset | Mandatory STARTTLS mail relay. |
| `DESKFLEET_SMTP_PORT` | no | 587 | SMTP submission port. |
| `DESKFLEET_SMTP_USERNAME`, `DESKFLEET_SMTP_PASSWORD`, `DESKFLEET_MAIL_FROM` | with SMTP | unset | Relay credentials and sender. |
| `DESKFLEET_MAIL_DIRECTORY` | local only | `.local/mail` | Development mail-file sink. |
| `DESKFLEET_DEPLOYMENT_MODE` | no | `self-hosted` | Self-hosted installations have unlimited allowances and no payment integration. |
| `DESKFLEET_WEB_ORIGINS` | for cross-origin browsers | empty | Comma-separated exact origins (`https://app.example.com`, with port if it is not the default). |
| `DESKFLEET_STUN_URLS` | no | empty | Comma-separated `stun:`/`stuns:` URLs advertised on peer grants. Invalid schemes fail startup. Empty means no STUN; DeskFleet does not ship a public STUN default. |
| `DESKFLEET_TURN_URLS` | no | empty | Comma-separated `turn:`/`turns:` URLs used to initialize the persisted list on first API startup. Manage later changes in Site administration. A nonempty list requires a secret. |
| `DESKFLEET_TURN_SECRET` | with TURN URLs | unset | Shared with the TURN server's REST `static-auth-secret`. Empty is treated as missing and startup fails when TURN URLs are set. |
| `DESKFLEET_TURN_USAGE_REDIS_URL` | no | unset | `redis://` or `rediss://` URL for [Team TURN usage collection](#team-turn-usage-collection). Empty disables collection. Invalid URLs fail startup; unavailable Redis is retried in the background. |
| `DESKFLEET_APNS_KEY_ID`, `DESKFLEET_APNS_TEAM_ID`, `DESKFLEET_APNS_PRIVATE_KEY_PATH` or `DESKFLEET_APNS_PRIVATE_KEY` | for iOS push notifications | unset | Set both IDs and exactly one private key source. Partial credentials fail startup. See [push provider setup](../../apps/server/README.md#mobile-push-notifications). |
| `DESKFLEET_APNS_BUNDLE_ID`, `DESKFLEET_APNS_SANDBOX` | no | `ai.yetanother.deskfleet`, `false` | Set `DESKFLEET_APNS_SANDBOX=true` for development builds. |
| `DESKFLEET_FCM_SERVICE_ACCOUNT_PATH` or `DESKFLEET_FCM_SERVICE_ACCOUNT_JSON` | for Android push notifications | unset | Set exactly one FCM HTTP v1 service account credentials source. The service account JSON supplies `project_id`. |
| `RUST_LOG` | no | `info` | `tracing` `EnvFilter`. A missing or invalid value falls back to `info`. |

`DESKFLEET_PUBLIC_URL` is also the `serverId` in `/api/daemon/me`, the
WebSocket ready message, and peer grants. Keep it stable.

Startup validates origins, WebAuthn and SMTP configuration and applies
PostgreSQL migrations before binding HTTP. SMTP delivery failures are logged
without secrets; users can request a fresh verification or recovery link.

Example, with secrets supplied by the supervisor rather than a shell history:

```sh
DATABASE_URL='postgres://deskfleet:password@127.0.0.1:5432/deskfleet?sslmode=require' \
DESKFLEET_BIND_ADDR='127.0.0.1:8080' \
DESKFLEET_PUBLIC_URL='https://api.example.com' \
DESKFLEET_AUTH_WEB_URL='https://app.example.com' \
DESKFLEET_SMTP_HOST='smtp.example.com' \
DESKFLEET_SMTP_USERNAME='mailer' \
DESKFLEET_SMTP_PASSWORD='from-your-secret-store' \
DESKFLEET_MAIL_FROM='deskfleet@example.com' \
DESKFLEET_DEPLOYMENT_MODE='self-hosted' \
DESKFLEET_WEB_ORIGINS='https://app.example.com' \
DESKFLEET_STUN_URLS='stun:turn.example.com:3478' \
DESKFLEET_TURN_URLS='turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp' \
DESKFLEET_TURN_SECRET='shared-with-the-turn-server' \
deskfleet-server
```

`sslmode` in that URL is a PostgreSQL driver option on `DATABASE_URL`, not a
DeskFleet setting. Use the mode your database requires.

## Accounts and mail

### GitHub App integration

The GitHub settings page uses a GitHub App independently from the OAuth app used
for login. Configure all three `DESKFLEET_GITHUB_APP_*` variables and register
`<DESKFLEET_PUBLIC_URL>/api/integrations/github/callback` as the App's user
authorization callback. The slug is the name in `https://github.com/apps/<slug>`;
the client ID is distinct from the numeric App ID. No private key is needed for
the user-token integration. Grant the App **Pull requests: Read-only** and
**Issues: Read-only** repository permissions and install it on the repositories
that users should be able to browse. Existing installations must approve the new
Issues permission to browse private repository issues.

Manage GitHub opens the App's installation page, where users choose their account
or organization and repository access. Authorize opens a browser confirmation
page for the current DeskFleet account, then uses the GitHub App user authorization
flow. Its credentials and permissions are not shared with GitHub OAuth login.
Authorization does not change the DeskFleet login identity or create a new login
session. The original browser session must remain active through the callback.

Act as you is off after authorization and must be enabled explicitly. Turning it
off retains the authorization and does not uninstall the App or revoke the grant
on GitHub. Settings report authorization while an access token or refresh token
is usable; an expired grant requires reauthorization. When enabled, the sidebar
reads the current branch's PR status and the GitHub tab lists issues and pull
requests using this authorization. The tab shows open items by default. Enabling
**Include closed** also shows closed issues and closed or merged pull requests. The server refreshes
expired access tokens when needed and retains the rotated credentials. Turning the
switch off stops these reads. App permissions and the user's repository permissions
both bound user-token access. No PR write operations are performed.

Access tokens, refresh tokens and their expiration times are retained in central
PostgreSQL, keyed to the configured App client ID. Tokens never enter the renderer,
daemon, settings response, or logs. The database and its backups are inside this
secret-storage trust boundary. Changing the configured client ID requires fresh
authorization. This integration does not request broad OAuth scopes.

Session rows show Draft, Open, Merged, or Closed beside their activity indicator.
They match GitHub remotes and the checked-out branch, including fork branches;
detached HEADs and branches without a matching PR have no PR indicator. When
`DESKFLEET_GITHUB_APP_WEBHOOK_SECRET` is configured and the App delivers
**Pull requests** webhooks to `<DESKFLEET_PUBLIC_URL>/api/integrations/github/webhook`,
the server verifies `X-Hub-Signature-256` and notifies matching connected clients
over WebSocket so sidebar PR indicators update without periodic polling; without a
webhook secret, clients fall back to periodic refreshes while visible and on focus.
Archived generated checkouts no longer provide live branch information.

### Login and mail delivery

The server owns verified email accounts, Argon2id passwords, Passkeys and opaque
sliding 30-day login sessions (active clients explicitly renew via
`POST /api/auth/sessions/renew`). Optional GitHub and Google OAuth login use the same account and
session authority. Registration emails a one-hour verification link; the
mailbox owner chooses the first password after opening it. Recovery uses a
separate one-hour, one-use proof. User IDs remain stable when email changes.
Matching trims whitespace and lowercases ASCII email, preserving plus tags.

To enable GitHub login, register a GitHub OAuth app with the callback URL
`<DESKFLEET_PUBLIC_URL>/api/auth/github/callback` and configure both GitHub
credentials above. Set the exact API origin in the callback, including the port
when applicable. GitHub login requests access to verified email addresses.

To enable Google login, configure an OAuth consent screen and create an OAuth
client of type **Web application** in Google Cloud Console. Add
`<DESKFLEET_PUBLIC_URL>/api/auth/google/callback` as an authorized redirect URI,
matching its scheme, host, port, and path exactly. Configure both Google
credentials above and restart the server. Choose the consent screen audience
for the deployment; an Internal audience limits access to its organization.
The server requests only `openid email profile`, exchanges the
authorization code server-side, and identifies the account by Google's stable
`sub`. The client secret stays on the server. See Google's
[OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect)
and [web-server OAuth guide](https://developers.google.com/identity/protocols/oauth2/web-server).
Electron uses this same Web application client through the system browser.

Both providers require acceptance of any configured legal terms before
authorization. New accounts require a provider-verified email and enabled public
registration. An email already used by an existing account cannot create another
account through either provider; automatic and explicit account linking are not
supported. Each provider's login button appears only when its credentials are
configured.

Browsers send HttpOnly session cookies. Mutations require the exact allowed
Origin and the CSRF token from `/api/auth/config` in `X-CSRF-Token`. WebSocket
upgrades using cookies also validate Origin. Use same-site HTTPS origins for
Web and API. The Web client's API origin comes from its build configuration;
browser storage cannot change it.

Electron opens the trusted Web authentication page in the system browser. An
explicit approval returns a 60-second code to a temporary
`http://127.0.0.1:<port>/auth/callback`, or on packaged macOS through the
`ai.yetanother.deskfleet://auth/callback` scheme already shared with the mobile
apps (Safari's HTTPS-Only mode blocks HTTP loopback). The main process exchanges
its private verifier and persists the resulting opaque token using platform
secure storage. The renderer never receives the token. Desktop attempts expire
in ten minutes.

Password/email changes and recovery revoke login sessions and existing peer
grants atomically. They preserve Machine registration and accepted work.
Ordinary password recovery retains Passkeys. Adding/removing credentials and
changing security settings require recent authentication within ten minutes.
GitHub and Google users can add a Passkey during the initial ten-minute sign-in
window and use it for later confirmation. That initial window relies on provider
authorization, which may use an existing provider session without freshly entered
credentials. OAuth cannot itself provide a fresh password or Passkey confirmation for
an existing session. Site administrators
can close public registration separately from Team creation, search account
metadata, and disable an account. Disablement
blocks later delegated work as well as current interactive access.

Team membership and Site Admin grants remain separate. The creator of a Team
is its administrator; other accounts join through invitations matching their
verified email. Operators explicitly grant Site Admin through the server CLI.

Open **Site administration → Accounts** to enable ALTCHA verification for
public sign-in and registration. The setting defaults to off and requires
recent authentication to change. The bundled Web client and API handle
verification on your deployment. Use HTTPS outside localhost so browsers can
solve the proof-of-work challenge. API replicas share challenge state in PostgreSQL.
Update every API replica and the Web client before enabling the setting.

Local development writes `.eml` files to `.local/mail/`. Production requires
SMTP; neither SMTP credentials nor raw challenge tokens enter logs. A failed
send does not create an authenticated account, and another request sends a new
link. Retain mail delivery diagnostics when operating the service.

## Reverse proxy

For the bundled image or a binary with Web hosting enabled, proxy all paths to
`DESKFLEET_BIND_ADDR`. For independent Web hosting, proxy `/api` (HTTP and
WebSocket) and `/healthz` to the server and route Web requests to the static host.
WebSocket routes are `/api/client/ws` and `/api/daemon/ws`. Browser sockets authenticate from their cookie and Origin during the upgrade.
Native/daemon sockets send `{"type":"authenticate","token":"..."}` within ten
seconds. Tokens are not placed in the URL.

The server sends a WebSocket ping every 20 seconds and closes a socket that has
been silent for 60 seconds. The daemon sends its own application ping on the
same 20-second cadence and closes after 60 seconds without a message. Set the
proxy's read and idle timeouts above 60 seconds.

JSON bodies and WebSocket frames are limited to 64 MiB. Set the proxy's request
body limit to at least 64 MiB. History uploads use `POST /api/daemon/history`.

CORS allows `GET`, `POST`, `PUT`, `PATCH`, and `DELETE`, and the headers
`authorization`, `content-type`, and `x-csrf-token`. Preflight caching is 3600
seconds. Cross-origin browser access requires the Web origin in
`DESKFLEET_WEB_ORIGINS`. Daemons and Electron's main process do not depend on
browser CORS permission. Same-origin Web hosting does not need its own origin
listed. There is no `*` origin. Credentialed CORS is enabled for the configured
origins.

Configure `DESKFLEET_TRUSTED_PROXY_IPS` with the proxy's actual TCP source IP
(`127.0.0.1` for the same-host example). The proxy must overwrite `X-Real-IP`
with the client address. Only these exact peers are trusted; all other forwarded
headers are ignored. This keeps authentication IP limits per client instead of
sharing one bucket across the proxy.

The proxy terminates TLS. `DESKFLEET_PUBLIC_URL` must be the `https` origin
clients use. The API will not reconstruct that origin from `Host` or
forwarded headers.

This nginx fragment illustrates those requirements. It is not shipped or tuned
as a DeskFleet component:

```nginx
# map belongs in the http context, outside the server block.
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name api.example.com;

    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
}
```

For the bundled image, use the same all-path proxy block with the application's
hostname. The server serves `index.html` at `/` and `/auth/*`, preserving 404
responses for missing API routes and assets. Main application routes use hashes.

For independent static hosting on one hostname, serve `apps/web/dist` at `/`
and proxy only `/api` and `/healthz`. Authentication paths under `/auth/*` need
an `index.html` fallback; configure that fallback only for application pages,
so missing static assets still return 404.

## TURN and STUN

Direct WebRTC works when the browser or Electron client and the daemon can
reach each other. Advertise TURN when they cannot. The API issues a credential
per peer:

- Username: `{unix expiry seconds}:{peer id}`
- Password: standard Base64 of HMAC-SHA1(`DESKFLEET_TURN_SECRET`, username)

The expiry is the peer grant's expiry, 24 hours from authorization. Configure
the TURN server with the same shared secret and its REST long-term credential
mode (`use-auth-secret` and `static-auth-secret` on coturn). The development
container does this and also sets `--external-ip=127.0.0.1`,
`--allow-loopback-peers`, `--no-tls`, and a tiny relay range on loopback. Those
flags are for one host. A public relay publishes a reachable listening address
and relay range, and every configured TURN URL must be an address both
peers can use.

`DESKFLEET_STUN_URLS` is independent. TURN URLs are not also advertised as
STUN. An empty ICE list is valid: peers then try direct candidates only.
Clients and daemons take ICE servers only from peer grants. The first API startup
seeds the persisted TURN list from `DESKFLEET_TURN_URLS`. Afterward, site
administrators can add, edit, or remove URLs in Site administration or replace
the list through `PATCH /api/admin/turn-settings` with
`{ "urls": [...], "allowTeamServers": true }`.
`GET /api/admin/turn-settings` reads that private list. Both endpoints require a
current site administrator grant. Updates take effect for new peer grants across
API instances without restart. Saving an empty list disables new self-hosted TURN grants and
remains empty after restart, even if the initial environment list is still set.
The shared `DESKFLEET_TURN_SECRET` remains deployment configuration and must be
configured before adding URLs.

Each peer retains its issued ICE list during signaling. Editing the list does
not stop TURN servers or disconnect existing peers. STUN changes still use
`DESKFLEET_STUN_URLS` and require an API restart.

TURN forwards DTLS. It does not decrypt sessions, and the API never sees the
DTLS private keys. Relay ports are the TURN server's configuration; the API
does not allocate them and does not have a port-range variable.

### NAT diagnostics

Desktop **Settings → Developer settings → NAT network type** tests the network
of the computer running the app. Open **NAT network type** from the developer
settings list to reach its dedicated page (`/settings/developer/nat`), then click
**Test NAT type**; the app automatically
uses the current installation's `DESKFLEET_STUN_URLS`, the same deployment-owned
STUN list advertised to peers. No address input or separate public-server default
is offered. The authenticated `GET /api/network-configuration` endpoint returns
this ordered list without TURN credentials. Electron selects the first `stun:`
hostname or IPv4 endpoint with UDP transport; an omitted port means 3478.
TLS/TCP and IPv6-literal endpoints cannot be used by this IPv4 UDP diagnostic.
If no compatible endpoint is configured, the page asks users to contact the
service administrator. The diagnostic does not modify the deployment's ICE list.

Full IPv4 UDP mapping and filtering discovery requires a server implementing
[RFC 5780](https://www.rfc-editor.org/rfc/rfc5780), with two externally reachable
IPv4 addresses and two ports, `OTHER-ADDRESS`, and `CHANGE-REQUEST` support. An
ordinary STUN Binding server can still reveal the observed public endpoint but
cannot classify all NAT behaviors. Missing support, partial results, and no UDP
response are shown separately; no response alone does not prove UDP is blocked.

The test reports the observed mapping and filtering behaviors, a conventional
NAT classification when available, local/public endpoints, and elapsed time.
Filtering runs before alternate-destination mapping probes so those probes do
not open the filters being measured. Configuration retrieval has a 5-second
timeout, and the native probes finish within 30 seconds. The
result describes one IPv4 UDP path at that time; it does not guarantee that a
particular peer can connect directly. Web clients show a desktop-app requirement.

### Cloudflare TURN

Site administrators can enable **Cloudflare TURN** in Site administration. Set
the Cloudflare account ID, TURN key ID, the key's credential-generation API token,
and an API token with **Account Analytics** permission for that account. This
configuration is private installation state in PostgreSQL, shared by API replicas.
It takes effect for new grants without a restart. The Cloudflare key and tokens
are never included in public site settings, returned by the settings API, or
written into audit payloads.

`GET /api/admin/cloudflare-turn-settings` returns `enabled`, `accountId`, `keyId`,
`apiTokenConfigured`, and `analyticsTokenConfigured`. `PATCH` accepts `enabled`,
`accountId`, `keyId`, and optional `apiToken` and `analyticsToken` fields. Omit a
token to retain it; send an empty string to clear it while disabled. Enabling
requires both IDs and both tokens. The UI leaves existing tokens unchanged when
their input is blank.

New site relay grants include the configured self-hosted TURN servers and a
separate Cloudflare ICE entry with provider-issued credentials. Cloudflare does
not require `DESKFLEET_TURN_SECRET` or Redis; those remain specific to the
self-hosted relay. Eligible Team-owned TURN servers replace both site providers.
Cloudflare credentials share a private, random identifier per Team and
account/key, and the issued ICE list remains stored on each peer. Disabling the
provider stops new credentials, while issued grants retain their original list.

A separate PostgreSQL-leased worker queries Cloudflare GraphQL Analytics for
one Team/key and billing period at a time. It replaces each stored `egressBytes`
snapshot, including downward corrections, instead of adding each query response.
Repeated polling and replica failover therefore do not multiply usage. Polling
targets roughly one minute per active source, subject to the default Cloudflare
GraphQL rate limit; a sustained backlog makes affected Team metering stale.
Expired credentials and closed periods receive a final refresh after five
minutes. Disabling or changing the provider retains analytics access for issued
credentials. Source analytics tokens are retained for up to 32 days after the
last credential expires so subscription replacement can reconcile a changed
monthly usage window; the generation token is not copied into usage records.
Changing the analytics token for the same account/key also repairs outstanding
collection.

The same analytics request also collects hourly egress grouped into UTC days for
the site administrator's Usage trends page. Daily snapshots replace previous
values, including downward corrections, and overlapping billing windows do not
double-count a day. Retained billing periods without daily data are backfilled
while their analytics credentials remain available. Older periods whose source
credentials have expired may remain incomplete; Usage trends marks this when
retained billing snapshots lack daily coverage. Daily sums of hourly estimates
can differ slightly from independently sampled billing-period totals. The latter
continue to control allowances.

The Team's `relayedBytes` and allowance checks add **coturn sent bytes + Cloudflare
egress bytes**. The provider conventions remain distinct: coturn includes both
client- and peer-socket sends, while Cloudflare measures TURN-to-client egress.
Cloudflare Analytics can be delayed and adaptively sampled; these are reported
usage estimates, not packet-level accounting. Its collection status is separate
from Redis. Both sources must be fresh when applicable; a Cloudflare-only
installation does not require a Redis heartbeat. Existing connections are not
disconnected when the allowance is exhausted.

See Cloudflare's [credential API](https://developers.cloudflare.com/realtime/turn/generate-credentials/),
[Analytics API](https://developers.cloudflare.com/realtime/turn/analytics/), and
[end-user billing guidance](https://developers.cloudflare.com/realtime/turn/replacing-existing/).

### Team TURN servers

Team owners and administrators can configure their own TURN REST server in Team
settings, or through `GET` and `PATCH /api/teams/{team}/turn-settings` with
`{ "urls": [...], "secret": "..." }`. The secret is write-only: responses report
only `secretConfigured`. Omit `secret` to keep the stored one, and send an empty
URL list to remove the server and its secret. The API signs that Team's
credentials as above, using the Team's secret. The Team's server must use the
same REST mechanism (`use-auth-secret` and `static-auth-secret` on coturn) and
be reachable by both peers.

While a Team server is in use, it replaces the site list for that Team's new
grants, with no fallback to the site relay. Its traffic isn't reported to this
deployment's usage collection. Self-hosted Teams are eligible. Hosted Teams
use their plan's **Own TURN server** setting. Site administrators can turn the feature off with
**Allow teams to use their own TURN servers** in Site administration, or with
`"allowTeamServers": false` in `PATCH /api/admin/turn-settings`. It is on by
default. Turning it off keeps saved Team servers unused until it is turned back
on; Teams can still remove them.

### Team TURN usage collection

The backend can collect coturn usage through a single Redis instance and store
it by Team in PostgreSQL. This records usage only.

Configure coturn's statistics connection, separately from its authentication:

```ini
redis-statsdb="ip=redis.internal port=6379 dbname=0 password=<redis-password> connect_timeout=5"
```

Set `DESKFLEET_TURN_USAGE_REDIS_URL` on the backend to the same Redis service,
for example `redis://:<redis-password>@redis.internal:6379/0` (URL-encode the
password), then restart the backend. Keep the existing TURN REST authentication
settings. Restrict Redis access to the TURN publishers and backend subscriber.
Configure every API replica against the same statistics stream. A PostgreSQL
lease selects one active subscriber and allows another replica to take over;
replicas do not count each broadcast independently. Pub/Sub channels span
database indices; use separate Redis services to isolate environments.

Saved peer grants map TURN usernames to Teams. The `cp_turn_usage` table stores
interval byte deltas with separate client-side and peer-side counters. Unknown
peers are skipped. Team/minute sent-byte aggregates update in the same transaction;
billing queries combine complete minutes with raw events at partial boundaries.

Team settings show **Plans & Usages** to every member, with unlimited allowances
for relayed traffic, active Sessions, and Team members. Relayed traffic is the
cumulative sum of sent bytes across both socket sides. Active Sessions are
unarchived, non-deleted Agent Sessions on the Team's enrolled machines. Idle
Sessions and offline machines still count; archived Sessions, deleted Sessions,
and removed machines do not. Archiving releases a slot while retaining readable
and searchable history; restoring requires available capacity. Team members include
administrators and members, excluding pending invitations.

`GET /api/teams/{team}/usage` returns `relayedBytes` as a decimal string, plus
the current `activeSessionCount` and `memberCount` as numbers.

These counters measure coturn protocol bytes. Summing both sides' receive and
send counters counts forwarded traffic more than once. Inspect Team totals by
side with:

```sql
SELECT team_id, side,
       SUM(received_bytes) AS received_bytes,
       SUM(sent_bytes) AS sent_bytes
FROM cp_turn_usage
GROUP BY team_id, side;
```

[Redis Pub/Sub has no replay](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics).
Notifications missed during Redis, coturn statistics, or subscriber downtime
cannot be recovered. Failed PostgreSQL writes are logged and skipped; an abnormal
TURN exit can also lose unreported traffic. Missing traffic remains unbilled.
Redis outages leave the API available, and the collector reconnects automatically.
If coturn's initial Redis DNS resolution or TLS setup fails, fixing the issue may
also require restarting coturn. The event format is defined in the
[coturn statistics schema](https://github.com/coturn/coturn/blob/4.18.0/turndb/schema.stats.redis).

## Database, backup, and upgrade

Create an empty database and a role, and put that URL in `DATABASE_URL`. The
first start creates `cp_migrations` and applies schema versions `1` (owned identity
and central records), `2` (TURN usage), `3` (site administration), `4` (Team
entitlements and subscriptions), `5` (multi-instance routing and shared
signaling), and `6` (query indexes, history summaries, shared expiry scheduling,
billing repair scheduling, and TURN minute aggregates) under the transaction
advisory lock `761946021`.
Later starts take the same lock and apply any migration that is not recorded.
Version 6 backfills summaries and TURN aggregates, so its first startup performs
work proportional to existing history and holds the usage write lock during
that backfill. Subsequent starts do not repeat it.

Version 34 adds `created_at` to users, Teams, and synchronized Sessions, plus
Cloudflare daily relay aggregates. Existing UUIDv7 user IDs provide original
creation timestamps; legacy IDs fall back to account-creation audit records and
then the migration time. Session snapshots supply their original `createdAt`,
with the retained observation time used if the snapshot has already been purged.
Older Team dates use the earliest retained billing, admission, or Session date;
these are estimates, with migration time as the fallback. New records receive
creation timestamps directly, and later Session syncs preserve them. This
backfill runs once at startup and scans the retained records.

Version 11 backfills `transport: "webrtc"` in stored peer authorizations created
before local IPC channels were introduced. Existing explicit transports are
preserved. This includes expired and revoked authorizations because close and
revocation operations also read them. Without this migration, an active old
authorization can fail decoding during daemon reconnection and leave its
machine repeatedly reconnecting and appearing offline.

Version 22 separates the public Machine identity from its Team registrations.
It preserves existing Machine IDs, catalog origins, history, and quota records,
uses the former execution-token hash as the initial host identity proof, and
qualifies resource storage and routing by internal registration ID. The database
enforces exactly one registration for each Machine/Team pair, including revoked
associations. Each Team's public machine list still uses the same Machine ID for
the same host on this backend.

The daemon upgrade adopts `machine/` or the prior `active-machine.json` target
without moving its catalog or checkouts. It writes `machine-registrations.json`
and `machine-identity.json` beside the registered directories. Keep the host
identity file with these directories when backing up the daemon; the central
database contains only its hash.

Version 26 adds the nullable `cp_events.record_original` text column. Events with
NUL characters retain their original serialized JSON there; the existing JSONB
record remains a query/search projection with NUL replaced by U+FFFD. Existing
rows need no backfill. After the server upgrade, daemons can retry history pages
previously rejected with SQLSTATE `22P05` because of NUL in event strings.
Complete the upgrade across API instances: older binaries still reject those
uploads and return the replacement-character projection when reading new rows.
If rolling back the binary, keep the column to preserve the originals.

Application logs distinguish control-plane database errors from stored JSON
decoding failures. Database diagnostics include the error phase and SQLSTATE
when the driver provides one; JSON diagnostics include the category, position,
and missing field name when available. These logs omit database messages and
record contents. Reconnection errors from peer reconciliation include the
`reconcile_daemon` span and machine
ID. A failed initial reconciliation closes the control socket with code `1012`
so the daemon retries without revoking its registration.

The provisional OIDC database is not compatible with this schema. That database
contained development data and must be rebuilt; see the
[development reset](environment.md#fresh-development-database-and-reset).

From a source checkout, the same database can be inspected with:

```sh
DATABASE_URL='postgres://...' \
  mise exec -- cargo run -p deskfleet-control-store --example migrate -- status
```

The example accepts `up`, `status`, and `down`. `down` drops every central
table and its rows, reverting the applied migration versions. It is a destructive
reset, not an upgrade step. The running server migrates on startup; production
does not need this example.

Take a logical dump of that database before replacing the binary or upgrading
PostgreSQL. `pg_dump` of `DATABASE_URL` is sufficient. The dump contains token
hashes and history replicas. It does not contain daemon credentials, provider
secrets, terminal transcripts, or worktree files.

Restoring an older dump brings back the hashes, revocations, and history as
they were at the dump. A daemon whose current machine token was issued after
the dump can no longer authenticate, and a removal performed after the dump is
undone. For a registration retained in the restored database, an administrator
can remove its Team association, then the host can run
`deskfleet-daemon prepare-enrollment --server-url https://api.example.com --team-id 123`
and enroll it again. This rotates the Team execution token while retaining its
Machine ID, catalog origin, directory, and history. Retained Session admissions
must fit the Team's current capacity where its plan imposes a limit. Application
sessions missing from the restored database simply sign in again.

To upgrade the API:

1. Dump PostgreSQL.
2. Stop the API instances.
3. Replace `deskfleet-server` with the new release binary.
4. Start the instances with the same `DATABASE_URL` and the same `DESKFLEET_PUBLIC_URL`.
5. Confirm `GET /healthz` returns `"status":"ok"` and the expected
   `protocol_version`.

Migrations finish before the new process listens. Daemons reconnect on their
own. A PostgreSQL major-version upgrade is a database operation: dump, load
into the new server, and point `DATABASE_URL` at that read-write instance. The
development Compose volume is pinned to PostgreSQL 18 for this reason; a
production major upgrade has the same constraint.

### Storage cleanup

`deskfleet-server storage cleanup` uses `DATABASE_URL` directly and does not start
HTTP or run migrations. Upgrade the server normally first; the command requires
migration 31. Its default mode only reads candidate counts and allocated database
bytes, so it can run with a database role that has read access:

```sh
deskfleet-server storage cleanup
```

Preview evaluates JSON predicates and can scan large history tables.

Every cleanup targets legacy command receipts that contain a full Session
snapshot. Applying it replaces those result copies with the Session reference
used by current releases, in both command rows and command events:

```sh
deskfleet-server storage cleanup --apply --batch-size 100
```

To also remove retained content from Sessions deleted before an explicit cutoff,
preview that cutoff and then apply it. The timestamp must include a timezone
and uses a strict earlier-than comparison:

```sh
deskfleet-server storage cleanup --deleted-before 2026-11-01T00:00:00Z
deskfleet-server storage cleanup --apply --deleted-before 2026-11-01T00:00:00Z
```

This permanently removes the selected deleted Sessions' snapshots, events,
command receipts, and search content. It retains their tombstones so stale
daemon uploads cannot revive them. Live and archived Sessions remain intact,
and AI usage, TURN accounting, and Session admissions stay durable. Omitting
`--deleted-before` does not purge deleted Sessions. Keep a database dump
if that content must remain recoverable.

Each batch commits independently; the default batch size is 100 and the accepted
range is 1–1000. Legacy compaction processes at most that many rows across events
and commands in each batch. Deleted-content purge processes one Session at a
time and removes at most that many rows from each content table in a batch.
Compaction keeps a keyset cursor within the run so later batches continue past
the scanned prefix. Interrupted cleanup can be rerun. Progress goes to stderr;
stdout contains a JSON report with before/after candidate counts, applied row
counts, and database size. Counts can change while daemons are synchronizing.
Allocated database bytes include indexes and free space and do not estimate how
many bytes the candidates will release.

Cleanup makes old row versions eligible for PostgreSQL vacuuming. Add
`--vacuum standard` to run ordinary `VACUUM` on the affected history tables after
cleanup, or let autovacuum handle them. Ordinary vacuum makes pages reusable;
it generally does not shrink the database files. To return that space to the
filesystem, schedule a maintenance window and request `VACUUM FULL` explicitly:

```sh
deskfleet-server storage cleanup --apply --deleted-before 2026-11-01T00:00:00Z --vacuum full
```

`VACUUM FULL` takes an exclusive lock on each table while rewriting it, blocks
access to that table, and needs additional disk space for the replacement table
and indexes. Both vacuum modes require `--apply` and suitable PostgreSQL
maintenance privileges. Neither mode purges TURN records or changes their
existing retention policy.

## Clients and machines

Build Electron and the headless daemon for each computer that will execute
agents. Supported targets are Linux x64, Linux arm64, macOS arm64, and Windows
x64. The daemon's SQLite catalog, provider configuration, and terminal history
stay in its data directory: `<userData>/daemon` for Electron, or `~/.deskfleet`
for the headless daemon. A single daemon hosts all registrations concurrently.
`machine-registrations.json` maps backend URL and Team ID to `machine/` or
`machines/<uuid>/`; each directory owns its catalog, Sessions, provider and MCP
settings, schedules, and terminals. `machine-identity.json` keeps the private
host proof, while each registration's `central.json` keeps its execution token.
`DESKFLEET_DAEMON_DIRECTORY` overrides only the headless directory.

Build the clients for the API origin (`https://api.example.com` or the shared
hostname) as described above. On the welcome screen, sign in with a verified DeskFleet
account, create a team, and enroll the local daemon from the desktop app when
the app and the daemon are on the same computer.

For a headless machine, start `deskfleet-daemon`, select the target Team in the
client, then prepare its registration on the machine:

```sh
deskfleet-daemon prepare-enrollment --server-url https://api.example.com --team-id 123
```

Replace `123` with the selected Team's ID. Paste the complete prepared bundle into
the client's Add machine dialog. It contains the private host `identityToken` and
the Team catalog's origin and local machine ID; keep it private. The server
checks Team membership and uses this proof to retain the host's public Machine
ID across Teams. The dialog shows that Team's execution credential once. On the
headless machine, with its daemon already running:

```sh
deskfleet-daemon enroll --server-url https://api.example.com < machine-credentials.json
```

`--server-url` must be `https`, except for `localhost`, `127.0.0.1`, and
`[::1]`. It must be an origin: no username, password, path, query, or fragment.
Enrollment checks the credential against `/api/daemon/me` and stores the
returned `serverId`. Later control connections must present that same
`serverId`.

`deskfleet-daemon status` lists all registrations and their connection or
revocation state without credentials. Prepare and enroll another Team to run it
alongside existing registrations with the same public Machine ID on this backend;
its catalog and Sessions start separately.

After administrator removal, prepare the same backend and Team again with the
command above, then enroll the returned credential. This reactivates its existing
association and retains Workspaces, Sessions, history, and checkout paths.
Where the Team plan limits Sessions, rejoining can fail with `active_session_limit`
if retained unarchived Sessions and live admissions plus current Team work
exceed that limit. Self-hosted Teams have unlimited capacity. Other Teams remain
connected. An active registration cannot be overwritten.

The Web client is bundled in the official image, or can be deployed from
`apps/web/dist` to an independent static host. Browsers
need no daemon. They can read synchronized history while a machine is offline
and can open live Agent, Git, terminal, desktop, and file peers when it is
online and a path or TURN relay exists.

## Check a new deployment

1. `curl https://api.example.com/healthz` returns
   `{"status":"ok","version":"...","protocol_version":1}`.
   Open `/` and `/auth/account` at the Web origin and verify that static assets
   load. Missing API routes and assets should return 404, not the Web entry point.
2. Registration sends a verification email through your SMTP relay.
3. Verify the mailbox, sign in through Web and Electron, and create a Team.
4. A daemon enrolls and the client shows it online. The API log includes the
   bind address at startup (`DeskFleet server listening`).
5. An Agent or terminal session connects directly, and again with a forced
   relay if you depend on TURN. The development check for that path is
   `mise -E development run backend:smoke-relay`; it uses the local Compose
   relay, not your production TURN.

## Pitfalls

- `compose.yaml` published ports and mail-file delivery are local development fixtures.
- `DESKFLEET_PUBLIC_URL` changing after enrollment makes daemons reject the
  control socket with `Control identity mismatch`. Peer grants also carry that
  string. Keep the value stable, including whether it has a trailing slash.
- Set the public origin once, without a path or trailing slash.
- `DESKFLEET_BIND_ADDR=localhost:8080` fails. The value is an IP and port.
- Binding a public interface without the TLS proxy exposes session tokens.
  Bearer tokens travel in `Authorization` and in the first WebSocket message.
- SMTP delivery problems prevent new mailbox verification and recovery. Existing
  sessions keep working. Fix delivery and request a new link.
- Changing the WebAuthn RP ID or Web hostname can make existing Passkeys unusable.
- `DESKFLEET_WEB_ORIGINS` entries are exact origins, not pages.
- Building the Web client without `VITE_DESKFLEET_SERVER_URL` makes it call the
  page origin. That is correct for one hostname and wrong for a split host.
- A proxy timeout at or below 60 seconds drops daemons that are only sending
  heartbeats. A body limit under 64 MiB rejects large history uploads.
- `/healthz` staying green does not mean PostgreSQL or SMTP is healthy after startup.
- Replicas must share PostgreSQL and use the same public origin and service
  configuration. A healthy HTTP listener alone does not prove routing is available.
- Restoring a database dump without the matching machine credentials leaves
  those daemons unable to sign in. There is no in-place token rewrite.
- `migrate -- down` deletes the central database contents.
- TURN URLs that contain the development external address `127.0.0.1` only
  work for peers on that same host.

## Related documents

- [Server guide](../../apps/server/README.md): routes, auth details, and tests.
- [Development environment](environment.md): local Compose, including why its
  ports and passwords are not for hosting.
- [Web client](../../apps/web/README.md): static build and
  `VITE_DESKFLEET_SERVER_URL`.
- [Daemon guide](../../apps/daemon/README.md): enrollment commands and machine
  storage.
- [Backend scope](backend.md): what the API is responsible for.
- [WebRTC authorization](webrtc-security.md): peer grants, DTLS, and the
  24-hour ceiling.
