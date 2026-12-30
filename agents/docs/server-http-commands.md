# Central server HTTP commands

This inventory lists **149 method and path pairs** across **128 path patterns**. Of these, 148 are under `/api` and one is the root health check. HTTP registration includes reads and WebSocket upgrades as well as commands that change state. The handler column links to the exact registration. The [server state-machine inventory](server-state-machines.md) describes the transitions behind these endpoints.

The executable mounts the library configuration first, followed by the optional web frontend. CORS middleware handles preflight requests independently of the route handlers. [Application assembly](../../apps/server/src/main.rs#L25)

| Registration owner | Method and path pairs |
| --- | ---: |
| [Core API, Teams, Machines and peers](../../apps/server/src/lib.rs#L117) | 56 |
| [Identity and account administration](../../apps/server/src/auth.rs#L59) | 49 |
| [Billing and Session admissions](../../apps/server/src/billing/handlers.rs#L7) | 19 |
| [Hosted Super Agent](../../apps/server/src/cloud_agent/mod.rs#L31) | 15 |
| [GitHub App integration](../../apps/server/src/github_app.rs#L22) | 8 |
| [Push subscriptions](../../apps/server/src/push.rs#L265) | 2 |

The method totals are 9 DELETE, 54 GET, 12 PATCH, 66 POST, 8 PUT. Paths below include their enclosing scopes. The six explicit static frontend pairs and the static-file service are listed separately because the executable registers them only when web assets are configured.

## Core API, Teams, Machines and peers

The root registers health directly and nests the remaining handlers under `/api`. The two signaling resources attach their own JSON size limits.

| Method | Full path | Handler at registration |
| --- | --- | --- |
| GET | `/healthz` | [`health`](../../apps/server/src/lib.rs#L127) |
| GET | `/api/site` | [`site::public_settings`](../../apps/server/src/lib.rs#L136) |
| GET | `/api/network-configuration` | [`network_configuration::read`](../../apps/server/src/lib.rs#L137) |
| GET | `/api/admin/site-settings` | [`site::admin_settings`](../../apps/server/src/lib.rs#L141) |
| GET | `/api/admin/usage-trends` | [`site_usage::read`](../../apps/server/src/lib.rs#L142) |
| PATCH | `/api/admin/site-settings` | [`site::update_settings`](../../apps/server/src/lib.rs#L143) |
| GET | `/api/admin/turn-settings` | [`turn_settings::read`](../../apps/server/src/lib.rs#L147) |
| GET | `/api/admin/cloudflare-turn-settings` | [`cloudflare_turn::read`](../../apps/server/src/lib.rs#L148) |
| PATCH | `/api/admin/cloudflare-turn-settings` | [`cloudflare_turn::update`](../../apps/server/src/lib.rs#L152) |
| PATCH | `/api/admin/turn-settings` | [`turn_settings::update`](../../apps/server/src/lib.rs#L156) |
| GET | `/api/teams` | [`api::teams`](../../apps/server/src/lib.rs#L160) |
| POST | `/api/teams` | [`api::create_team`](../../apps/server/src/lib.rs#L161) |
| PATCH | `/api/teams/{teamId}` | [`api::rename_team`](../../apps/server/src/lib.rs#L162) |
| DELETE | `/api/teams/{teamId}` | [`api::delete_team`](../../apps/server/src/lib.rs#L163) |
| POST | `/api/teams/{teamId}/ownership` | [`api::transfer_ownership`](../../apps/server/src/lib.rs#L164) |
| GET | `/api/teams/{teamId}/usage` | [`api::team_usage`](../../apps/server/src/lib.rs#L168) |
| GET | `/api/teams/{teamId}/turn-settings` | [`turn_settings::read_team`](../../apps/server/src/lib.rs#L169) |
| PATCH | `/api/teams/{teamId}/turn-settings` | [`turn_settings::update_team`](../../apps/server/src/lib.rs#L173) |
| GET | `/api/teams/{teamId}/search` | [`search::search`](../../apps/server/src/lib.rs#L177) |
| GET | `/api/teams/{teamId}/ai-usage` | [`ai_usage::summary`](../../apps/server/src/lib.rs#L178) |
| GET | `/api/teams/{teamId}/ai-usage/sessions` | [`ai_usage::sessions`](../../apps/server/src/lib.rs#L179) |
| GET | `/api/teams/{teamId}/members` | [`api::members`](../../apps/server/src/lib.rs#L183) |
| PATCH | `/api/teams/{teamId}/members/{userId}` | [`api::change_member`](../../apps/server/src/lib.rs#L184) |
| DELETE | `/api/teams/{teamId}/members/{userId}` | [`api::remove_member`](../../apps/server/src/lib.rs#L188) |
| POST | `/api/teams/{teamId}/invites` | [`api::invite`](../../apps/server/src/lib.rs#L192) |
| POST | `/api/invites/accept` | [`api::accept_invite`](../../apps/server/src/lib.rs#L193) |
| GET | `/api/teams/{teamId}/machines` | [`api::machines`](../../apps/server/src/lib.rs#L194) |
| POST | `/api/teams/{teamId}/machines` | [`api::enroll`](../../apps/server/src/lib.rs#L195) |
| PATCH | `/api/teams/{teamId}/machines/{machineId}` | [`api::rename_machine`](../../apps/server/src/lib.rs#L196) |
| DELETE | `/api/teams/{teamId}/machines/{machineId}` | [`api::remove_machine`](../../apps/server/src/lib.rs#L200) |
| POST | `/api/teams/{teamId}/machines/{machineId}/rpc` | [`api::rpc`](../../apps/server/src/lib.rs#L204) |
| GET | `/api/teams/{teamId}/machines/{machineId}/catalog` | [`api::catalog`](../../apps/server/src/lib.rs#L208) |
| GET | `/api/teams/{teamId}/machines/{machineId}/schedules` | [`search::schedules`](../../apps/server/src/lib.rs#L212) |
| GET | `/api/teams/{teamId}/machines/{machineId}/sessions` | [`api::sessions`](../../apps/server/src/lib.rs#L216) |
| GET | `/api/teams/{teamId}/machines/{machineId}/sessions/{sessionId}` | [`api::snapshot`](../../apps/server/src/lib.rs#L220) |
| POST | `/api/teams/{teamId}/machines/{machineId}/sessions/{sessionId}/force-archive` | [`api::force_archive_session`](../../apps/server/src/lib.rs) |
| POST | `/api/teams/{teamId}/machines/{machineId}/force-release-capacity` | [`api::force_release_machine_capacity`](../../apps/server/src/lib.rs) |
| GET | `/api/teams/{teamId}/machines/{machineId}/sessions/{sessionId}/events` | [`api::events`](../../apps/server/src/lib.rs#L224) |
| GET | `/api/teams/{teamId}/machines/{machineId}/sessions/{sessionId}/commands` | [`api::commands`](../../apps/server/src/lib.rs#L228) |
| GET | `/api/teams/{teamId}/machines/{machineId}/commands/{operationId}` | [`api::command`](../../apps/server/src/lib.rs#L232) |
| GET | `/api/daemon/me` | [`api::daemon_me`](../../apps/server/src/lib.rs#L236) |
| POST | `/api/daemon/mcp` | [`remote_mcp::call`](../../apps/server/src/lib.rs#L237) |
| POST | `/api/daemon/authorize-delegation` | [`api::authorize_delegation`](../../apps/server/src/lib.rs#L238) |
| POST | `/api/daemon/catalog` | [`api::sync_catalog`](../../apps/server/src/lib.rs#L255) |
| POST | `/api/daemon/terminals-changed` | [`api::terminals_changed`](../../apps/server/src/lib.rs#L256) |
| POST | `/api/daemon/history/batch` | [`history::sync_histories`](../../apps/server/src/lib.rs#L243) |
| POST | `/api/daemon/history` | [`history::sync_history`](../../apps/server/src/lib.rs#L247) |
| POST | `/api/daemon/schedules` | [`search::sync_schedules`](../../apps/server/src/lib.rs#L248) |
| GET | `/api/daemon/ws` | [`websocket::daemon`](../../apps/server/src/lib.rs#L249) |
| GET | `/api/client/ws` | [`websocket::client`](../../apps/server/src/lib.rs#L250) |
| POST | `/api/peers` | [`peers::create`](../../apps/server/src/lib.rs#L251) |
| POST | `/api/peers/local` | [`peers::create_local`](../../apps/server/src/lib.rs#L252) |
| DELETE | `/api/peers/{peerId}` | [`peers::close`](../../apps/server/src/lib.rs#L253) |
| POST | `/api/peers/{peerId}/offer` | [`peers::offer`](../../apps/server/src/lib.rs#L257) |
| POST | `/api/peers/{peerId}/candidate` | [`peers::candidate`](../../apps/server/src/lib.rs#L262) |
| POST | `/api/peers/{peerId}/start` | [`peers::start`](../../apps/server/src/lib.rs#L264) |

## Identity and account administration

The `/api` scope mounts these handlers directly. The registration order below preserves the order of the static and parameterized Session paths.

| Method | Full path | Handler at registration |
| --- | --- | --- |
| GET | `/api/auth/reauthenticate/methods` | [`authentication_methods`](../../apps/server/src/auth.rs#L61) |
| POST | `/api/auth/reauthenticate/email` | [`email::send`](../../apps/server/src/auth.rs#L65) |
| POST | `/api/auth/reauthenticate/email/verify` | [`email::verify`](../../apps/server/src/auth.rs#L66) |
| GET | `/api/auth/config` | [`public_config`](../../apps/server/src/auth.rs#L70) |
| PATCH | `/api/auth/captcha` | [`account::captcha`](../../apps/server/src/auth.rs#L71) |
| POST | `/api/auth/captcha/challenge` | [`captcha::challenge`](../../apps/server/src/auth.rs#L72) |
| POST | `/api/auth/register` | [`passwords::register`](../../apps/server/src/auth.rs#L76) |
| POST | `/api/auth/verify` | [`passwords::verify`](../../apps/server/src/auth.rs#L77) |
| POST | `/api/auth/login` | [`passwords::login`](../../apps/server/src/auth.rs#L78) |
| POST | `/api/auth/github/start` | [`github::start`](../../apps/server/src/auth.rs#L79) |
| GET | `/api/auth/github/callback` | [`github::callback`](../../apps/server/src/auth.rs#L80) |
| POST | `/api/auth/google/start` | [`google::start`](../../apps/server/src/auth.rs#L81) |
| GET | `/api/auth/google/callback` | [`google::callback`](../../apps/server/src/auth.rs#L82) |
| POST | `/api/auth/recovery` | [`passwords::recovery`](../../apps/server/src/auth.rs#L83) |
| POST | `/api/auth/recovery/complete` | [`passwords::recover`](../../apps/server/src/auth.rs#L84) |
| POST | `/api/auth/reauthenticate` | [`passwords::reauthenticate`](../../apps/server/src/auth.rs#L88) |
| POST | `/api/auth/password` | [`account::password`](../../apps/server/src/auth.rs#L92) |
| POST | `/api/auth/email` | [`account::email`](../../apps/server/src/auth.rs#L93) |
| POST | `/api/auth/email/verify` | [`account::verify_email`](../../apps/server/src/auth.rs#L94) |
| GET | `/api/auth/sessions` | [`account::sessions`](../../apps/server/src/auth.rs#L95) |
| POST | `/api/auth/sessions/renew` | [`renew_session`](../../apps/server/src/auth.rs#L96) |
| POST | `/api/auth/sessions/revoke-all` | [`account::revoke_all`](../../apps/server/src/auth.rs#L97) |
| DELETE | `/api/auth/sessions/{id}` | [`account::revoke_session`](../../apps/server/src/auth.rs#L101) |
| PATCH | `/api/auth/registration` | [`account::registration`](../../apps/server/src/auth.rs#L105) |
| GET | `/api/auth/account-deletion` | [`account::deletion_request`](../../apps/server/src/auth.rs#L106) |
| POST | `/api/auth/account-deletion` | [`account::request_deletion`](../../apps/server/src/auth.rs#L110) |
| DELETE | `/api/auth/account-deletion` | [`account::cancel_deletion`](../../apps/server/src/auth.rs#L114) |
| PATCH | `/api/admin/users/{id}/disabled` | [`account::disabled`](../../apps/server/src/auth.rs#L118) |
| GET | `/api/admin/users` | [`account::users`](../../apps/server/src/auth.rs#L122) |
| POST | `/api/admin/users` | [`account::create_user`](../../apps/server/src/auth.rs#L123) |
| GET | `/api/admin/account-deletion-requests` | [`account::deletion_requests`](../../apps/server/src/auth.rs#L124) |
| POST | `/api/admin/account-deletion-requests/{id}/review` | [`account::review_deletion`](../../apps/server/src/auth.rs#L128) |
| GET | `/api/auth/passkeys` | [`passkeys::list`](../../apps/server/src/auth.rs#L132) |
| POST | `/api/auth/passkeys/register/options` | [`passkeys::registration_options`](../../apps/server/src/auth.rs#L133) |
| POST | `/api/auth/passkeys/register` | [`passkeys::register`](../../apps/server/src/auth.rs#L137) |
| PATCH | `/api/auth/passkeys/{id}` | [`passkeys::rename`](../../apps/server/src/auth.rs#L141) |
| DELETE | `/api/auth/passkeys/{id}` | [`passkeys::remove`](../../apps/server/src/auth.rs#L142) |
| POST | `/api/auth/passkeys/login/options` | [`passkeys::login_options`](../../apps/server/src/auth.rs#L143) |
| POST | `/api/auth/passkeys/login` | [`passkeys::login`](../../apps/server/src/auth.rs#L147) |
| POST | `/api/auth/passkeys/reauthenticate/options` | [`passkeys::reauthentication_options`](../../apps/server/src/auth.rs#L148) |
| POST | `/api/auth/passkeys/reauthenticate` | [`passkeys::reauthenticate`](../../apps/server/src/auth.rs#L152) |
| POST | `/api/auth/start` | [`desktop::start`](../../apps/server/src/auth.rs#L156) |
| POST | `/api/auth/desktop/complete` | [`desktop::complete`](../../apps/server/src/auth.rs#L157) |
| POST | `/api/auth/exchange` | [`desktop::exchange`](../../apps/server/src/auth.rs#L158) |
| POST | `/api/auth/logout` | [`logout`](../../apps/server/src/auth.rs#L159) |
| GET | `/api/me` | [`me`](../../apps/server/src/auth.rs#L160) |
| PUT | `/api/me/telemetry-consent` | [`update_telemetry_consent`](../../apps/server/src/auth.rs#L161) |
| GET | `/api/me/prompt-snippets` | [`read`](../../apps/server/src/prompt_snippets.rs#L84) |
| PUT | `/api/me/prompt-snippets` | [`update`](../../apps/server/src/prompt_snippets.rs#L109) |

## Billing and Session admissions

Credit rates, trial settings and Session admissions each register two methods on a shared resource.

| Method | Full path | Handler at registration |
| --- | --- | --- |
| GET | `/api/pricing` | [`public_pricing`](../../apps/server/src/billing/handlers.rs#L9) |
| GET | `/api/teams/{teamId}/billing` | [`summary`](../../apps/server/src/billing/handlers.rs#L10) |
| POST | `/api/teams/{teamId}/billing/checkout` | [`checkout`](../../apps/server/src/billing/handlers.rs#L11) |
| POST | `/api/teams/{teamId}/billing/portal` | [`portal`](../../apps/server/src/billing/handlers.rs#L12) |
| POST | `/api/billing/stripe/webhook` | [`super::webhook::receive`](../../apps/server/src/billing/handlers.rs#L13) |
| GET | `/api/admin/teams` | [`admin_teams`](../../apps/server/src/billing/handlers.rs#L17) |
| PUT | `/api/admin/teams/{teamId}/grant` | [`manual_grant`](../../apps/server/src/billing/handlers.rs#L18) |
| GET | `/api/admin/plan-quotas` | [`plan_quotas`](../../apps/server/src/billing/handlers.rs#L19) |
| GET | `/api/admin/credit-rates` | [`credit_rates`](../../apps/server/src/billing/handlers.rs#L22) |
| PUT | `/api/admin/credit-rates` | [`update_credit_rates`](../../apps/server/src/billing/handlers.rs#L23) |
| GET | `/api/admin/trial-settings` | [`trial_settings`](../../apps/server/src/billing/handlers.rs#L27) |
| PUT | `/api/admin/trial-settings` | [`update_trial_settings`](../../apps/server/src/billing/handlers.rs#L28) |
| PUT | `/api/admin/plan-quotas/{plan}` | [`update_plan_quota`](../../apps/server/src/billing/handlers.rs#L30) |
| GET | `/api/daemon/entitlements` | [`entitlements`](../../apps/server/src/billing/handlers.rs#L34) |
| POST | `/api/daemon/session-admissions` | [`reserve`](../../apps/server/src/billing/handlers.rs#L37) |
| GET | `/api/daemon/session-admissions` | [`admissions`](../../apps/server/src/billing/handlers.rs#L38) |
| POST | `/api/daemon/session-admissions/release` | [`release`](../../apps/server/src/billing/handlers.rs#L40) |
| POST | `/api/daemon/session-admissions/{admissionId}/confirm` | [`confirm`](../../apps/server/src/billing/handlers.rs#L44) |
| POST | `/api/daemon/session-admissions/{admissionId}/cancel` | [`cancel`](../../apps/server/src/billing/handlers.rs#L48) |

## Hosted Super Agent

The MCP endpoint sits directly under `/api`. The Team scope prefixes the other fourteen routes.

| Method | Full path | Handler at registration |
| --- | --- | --- |
| POST | `/api/super-agent/mcp` | [`mcp::handle`](../../apps/server/src/cloud_agent/mod.rs#L32) |
| GET | `/api/teams/{teamId}/super-agent/availability` | [`availability`](../../apps/server/src/cloud_agent/mod.rs#L36) |
| GET | `/api/teams/{teamId}/super-agent/config` | [`config::get_config`](../../apps/server/src/cloud_agent/mod.rs#L37) |
| PUT | `/api/teams/{teamId}/super-agent/config` | [`config::update_config`](../../apps/server/src/cloud_agent/mod.rs#L38) |
| GET | `/api/teams/{teamId}/super-agent/sessions` | [`list`](../../apps/server/src/cloud_agent/mod.rs#L39) |
| POST | `/api/teams/{teamId}/super-agent/sessions` | [`create`](../../apps/server/src/cloud_agent/mod.rs#L40) |
| POST | `/api/teams/{teamId}/super-agent/machine-sessions` | [`config::register_machine_session`](../../apps/server/src/cloud_agent/mod.rs#L41) |
| POST | `/api/teams/{teamId}/super-agent/sessions/{sessionId}/archive` | [`lifecycle::archive`](../../apps/server/src/cloud_agent/mod.rs#L45) |
| POST | `/api/teams/{teamId}/super-agent/sessions/{sessionId}/restore` | [`lifecycle::restore`](../../apps/server/src/cloud_agent/mod.rs#L49) |
| DELETE | `/api/teams/{teamId}/super-agent/sessions/{sessionId}` | [`lifecycle::delete`](../../apps/server/src/cloud_agent/mod.rs#L53) |
| POST | `/api/teams/{teamId}/super-agent/sessions/{sessionId}/messages` | [`message`](../../apps/server/src/cloud_agent/mod.rs#L54) |
| GET | `/api/teams/{teamId}/super-agent/sessions/{sessionId}/conclusions` | [`conclusions::list`](../../apps/server/src/cloud_agent/mod.rs#L55) |
| POST | `/api/teams/{teamId}/super-agent/sessions/{sessionId}/cancel` | [`cancel_turn`](../../apps/server/src/cloud_agent/mod.rs#L59) |
| GET | `/api/teams/{teamId}/super-agent/sessions/{sessionId}/stream` | [`stream`](../../apps/server/src/cloud_agent/mod.rs#L60) |
| GET | `/api/teams/{teamId}/super-agent/usage` | [`usage`](../../apps/server/src/cloud_agent/mod.rs#L61) |

## GitHub App integration

Both the daemon lookup and the account integration routes share the `/api` prefix.

| Method | Full path | Handler at registration |
| --- | --- | --- |
| GET | `/api/integrations/github` | [`settings`](../../apps/server/src/github_app.rs#L24) |
| PATCH | `/api/integrations/github` | [`update`](../../apps/server/src/github_app.rs#L25) |
| GET | `/api/integrations/github/pull-request` | [`pull_requests::lookup`](../../apps/server/src/github_app.rs#L26) |
| GET | `/api/integrations/github/repository-items` | [`repository_items::list`](../../apps/server/src/github_app.rs#L30) |
| POST | `/api/daemon/github/pull-request` | [`pull_requests::daemon_lookup`](../../apps/server/src/github_app.rs#L34) |
| POST | `/api/integrations/github/authorization/start` | [`start`](../../apps/server/src/github_app.rs#L38) |
| GET | `/api/integrations/github/callback` | [`callback`](../../apps/server/src/github_app.rs#L42) |
| POST | `/api/integrations/github/webhook` | [`webhook::receive`](../../apps/server/src/github_app.rs#L44) |

## Push subscriptions

Both methods share the `/api/push` scope and the subscription resource.

| Method | Full path | Handler at registration |
| --- | --- | --- |
| PUT | `/api/push/subscription` | [`upsert_subscription`](../../apps/server/src/push.rs#L268) |
| DELETE | `/api/push/subscription` | [`delete_subscription`](../../apps/server/src/push.rs#L269) |

## Optional web frontend

When `DESKFLEET_WEB_DIRECTORY` supplies a valid asset directory, the following six method and path pairs serve its index file. The root static-file service serves the files beneath that directory after the index routes. [Web asset registration](../../apps/server/src/web_assets.rs#L52)

| Method | Full path | Handler |
| --- | --- | --- |
| GET | `/` | `index` |
| HEAD | `/` | `index` |
| GET | `/index.html` | `index` |
| HEAD | `/index.html` | `index` |
| GET | `/auth/{page:.*}` | `index` |
| HEAD | `/auth/{page:.*}` | `index` |

The static-file service is one mount at `/`. Its matching filenames depend on the configured directory. [Files mount](../../apps/server/src/web_assets.rs#L63)
