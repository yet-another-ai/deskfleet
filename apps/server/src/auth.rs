//! DeskFleet-owned identity. Browsers use HttpOnly sessions; native clients keep
//! one-use browser exchange credentials in their secure main-process store.
mod account;
mod captcha;
pub mod config;
mod desktop;
mod email;
mod github;
mod google;
mod mail;
mod oauth;
mod passkeys;
mod passwords;

use crate::{
    AppState,
    error::{ApiError, Result},
};
use actix_web::{
    HttpMessage, HttpRequest, HttpResponse,
    body::MessageBody,
    cookie::{Cookie, SameSite, time::Duration},
    dev::{ServiceRequest, ServiceResponse},
    http::{StatusCode, header},
    middleware::Next,
    web,
};
use deskfleet_control_store::{
    AuthSession, LOGIN_SESSION_LIFETIME_DAYS, MachineAuth, now_ms, secret,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Semaphore;
use webauthn_rs::prelude::*;

const SESSION_COOKIE: &str = "deskfleet_session";
const CSRF_COOKIE: &str = "deskfleet_csrf";

struct RenewedBrowserSession {
    session_token: String,
    csrf_token: Option<String>,
    secure_cookies: bool,
}
pub struct AuthService {
    pub config: config::AuthConfig,
    webauthn: Webauthn,
    mail: mail::Mailer,
    hashing: Arc<Semaphore>,
}
impl AuthService {
    pub fn new(config: config::AuthConfig) -> Result<Self> {
        let origin = Url::parse(&config.web_url)
            .map_err(|_| ApiError::bad("invalid authentication Web URL"))?;
        let webauthn = WebauthnBuilder::new(&config.rp_id, &origin)
            .map_err(|_| ApiError::bad("invalid WebAuthn RP/origin"))?
            .rp_name("DeskFleet")
            .build()
            .map_err(|_| ApiError::bad("invalid WebAuthn configuration"))?;
        let mail = mail::Mailer::new(config.mail.clone())?;
        Ok(Self {
            config,
            webauthn,
            mail,
            hashing: Arc::new(Semaphore::new(4)),
        })
    }
}
pub fn configure(config: &mut web::ServiceConfig) {
    config
        .route(
            "/auth/reauthenticate/methods",
            web::get().to(authentication_methods),
        )
        .route("/auth/reauthenticate/email", web::post().to(email::send))
        .route(
            "/auth/reauthenticate/email/verify",
            web::post().to(email::verify),
        )
        .route("/auth/config", web::get().to(public_config))
        .route("/auth/captcha", web::patch().to(account::captcha))
        .route(
            "/auth/captcha/challenge",
            web::post().to(captcha::challenge),
        )
        .route("/auth/register", web::post().to(passwords::register))
        .route("/auth/verify", web::post().to(passwords::verify))
        .route("/auth/login", web::post().to(passwords::login))
        .route("/auth/github/start", web::post().to(github::start))
        .route("/auth/github/callback", web::get().to(github::callback))
        .route("/auth/google/start", web::post().to(google::start))
        .route("/auth/google/callback", web::get().to(google::callback))
        .route("/auth/recovery", web::post().to(passwords::recovery))
        .route(
            "/auth/recovery/complete",
            web::post().to(passwords::recover),
        )
        .route(
            "/auth/reauthenticate",
            web::post().to(passwords::reauthenticate),
        )
        .route("/auth/password", web::post().to(account::password))
        .route("/auth/email", web::post().to(account::email))
        .route("/auth/email/verify", web::post().to(account::verify_email))
        .route("/auth/sessions", web::get().to(account::sessions))
        .route(
            "/auth/sessions/revoke-all",
            web::post().to(account::revoke_all),
        )
        .route(
            "/auth/sessions/{id}",
            web::delete().to(account::revoke_session),
        )
        .route("/auth/registration", web::patch().to(account::registration))
        .route(
            "/auth/account-deletion",
            web::get().to(account::deletion_request),
        )
        .route(
            "/auth/account-deletion",
            web::post().to(account::request_deletion),
        )
        .route(
            "/auth/account-deletion",
            web::delete().to(account::cancel_deletion),
        )
        .route(
            "/admin/users/{id}/disabled",
            web::patch().to(account::disabled),
        )
        .route("/admin/users", web::get().to(account::users))
        .route("/admin/users", web::post().to(account::create_user))
        .route(
            "/admin/account-deletion-requests",
            web::get().to(account::deletion_requests),
        )
        .route(
            "/admin/account-deletion-requests/{id}/review",
            web::post().to(account::review_deletion),
        )
        .route("/auth/passkeys", web::get().to(passkeys::list))
        .route(
            "/auth/passkeys/register/options",
            web::post().to(passkeys::registration_options),
        )
        .route(
            "/auth/passkeys/register",
            web::post().to(passkeys::register),
        )
        .route("/auth/passkeys/{id}", web::patch().to(passkeys::rename))
        .route("/auth/passkeys/{id}", web::delete().to(passkeys::remove))
        .route(
            "/auth/passkeys/login/options",
            web::post().to(passkeys::login_options),
        )
        .route("/auth/passkeys/login", web::post().to(passkeys::login))
        .route(
            "/auth/passkeys/reauthenticate/options",
            web::post().to(passkeys::reauthentication_options),
        )
        .route(
            "/auth/passkeys/reauthenticate",
            web::post().to(passkeys::reauthenticate),
        )
        .route("/auth/start", web::post().to(desktop::start))
        .route("/auth/desktop/complete", web::post().to(desktop::complete))
        .route("/auth/exchange", web::post().to(desktop::exchange))
        .route("/auth/logout", web::post().to(logout))
        .route("/me", web::get().to(me))
        .route(
            "/me/telemetry-consent",
            web::put().to(update_telemetry_consent),
        );
}
async fn authentication_methods(
    req: HttpRequest,
    state: web::Data<AppState>,
) -> Result<HttpResponse> {
    let auth = user(&req, &state).await?;
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(state.store.authentication_methods(&auth.user.id).await?))
}
pub async fn user(req: &HttpRequest, state: &AppState) -> Result<AuthSession> {
    if let Ok(token) = bearer(req) {
        return Ok(state.store.authenticate(token).await?);
    }
    if !matches!(req.method().as_str(), "GET" | "HEAD" | "OPTIONS") {
        browser_mutation(req, state)?;
    }
    let token = req
        .cookie(SESSION_COOKIE)
        .ok_or_else(ApiError::unauthorized)?;
    let auth = state.store.authenticate(token.value()).await?;
    if auth.renewed {
        let csrf_token = req
            .cookie(CSRF_COOKIE)
            .filter(|c| c.value().len() >= 32)
            .map(|c| c.value().to_owned());
        req.extensions_mut().insert(RenewedBrowserSession {
            session_token: token.value().to_owned(),
            csrf_token,
            secure_cookies: state.auth.config.secure_cookies,
        });
    }
    Ok(auth)
}
pub async fn machine(req: &HttpRequest, state: &AppState) -> Result<MachineAuth> {
    state
        .store
        .authenticate_machine(bearer(req)?)
        .await
        .map_err(|error| match error {
            // Only a checked machine credential can retire the daemon's identity.
            // Generic HTTP authentication failures can also come from a proxy.
            deskfleet_control_store::Error::Unauthorized => ApiError::new(
                StatusCode::UNAUTHORIZED,
                "machine_credential_rejected",
                "machine credential was rejected",
            ),
            error => error.into(),
        })
}
fn bearer(req: &HttpRequest) -> Result<&str> {
    req.headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| !s.is_empty() && s.len() < 512)
        .ok_or_else(ApiError::unauthorized)
}
pub(crate) fn browser_origin(req: &HttpRequest, state: &AppState) -> Result<()> {
    let origin = req
        .headers()
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(ApiError::forbidden)?;
    if !state
        .auth
        .config
        .allowed_origins
        .iter()
        .any(|allowed| allowed == origin)
    {
        return Err(ApiError::forbidden());
    }
    Ok(())
}
pub(crate) fn browser_mutation(req: &HttpRequest, state: &AppState) -> Result<()> {
    browser_origin(req, state)?;
    let cookie = req.cookie(CSRF_COOKIE).ok_or_else(ApiError::forbidden)?;
    let header = req
        .headers()
        .get("x-csrf-token")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(ApiError::forbidden)?;
    if cookie.value().len() < 32 || cookie.value() != header {
        return Err(ApiError::forbidden());
    }
    Ok(())
}
pub(crate) fn cookie_token(req: &HttpRequest) -> Option<String> {
    req.cookie(SESSION_COOKIE).map(|c| c.value().to_owned())
}
pub(crate) async fn recent(req: &HttpRequest, state: &AppState) -> Result<AuthSession> {
    let auth = user(req, state).await?;
    if !state.store.recent_authentication(&auth.id).await? {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "recent_authentication_required",
            "Confirm your identity to continue.",
        ));
    }
    Ok(auth)
}
// Only explicitly configured proxies may supply a client IP. They must overwrite
// X-Real-IP; arbitrary forwarded headers from Internet clients are ignored.
fn client_ip(req: &HttpRequest, config: &config::AuthConfig) -> Option<std::net::IpAddr> {
    let peer = req.peer_addr()?.ip();
    if config.trusted_proxy_ips.contains(&peer)
        && let Some(forwarded) = req
            .headers()
            .get("x-real-ip")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok())
    {
        return Some(forwarded);
    }
    Some(peer)
}
pub(crate) async fn limit(
    req: &HttpRequest,
    state: &AppState,
    kind: &str,
    email: Option<&str>,
) -> Result<()> {
    let ip = client_ip(req, &state.auth.config)
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "unknown".into());
    let allowed = state
        .store
        .auth_rate_limit(&format!("{kind}:ip:{ip}"), 30, 60_000)
        .await?;
    let address_allowed = if let Some(email) = email {
        state
            .store
            .auth_rate_limit(&format!("{kind}:email:{email}"), 5, 60_000)
            .await?
    } else {
        true
    };
    if !allowed || !address_allowed {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many attempts. Try again later.",
        ));
    }
    Ok(())
}
fn cookie_with_max_age(
    name: &str,
    value: String,
    secure_cookies: bool,
    http_only: bool,
    max_age: Duration,
) -> Cookie<'static> {
    Cookie::build(name.to_owned(), value)
        .path("/")
        .secure(secure_cookies)
        .http_only(http_only)
        .same_site(SameSite::Lax)
        .max_age(max_age)
        .finish()
}
fn remaining_cookie_duration(expires_at: i64, now: i64) -> Duration {
    let max_seconds = LOGIN_SESSION_LIFETIME_DAYS.saturating_mul(86_400);
    let remaining_ms = expires_at.saturating_sub(now);
    let seconds = remaining_ms
        .saturating_add(999)
        .saturating_div(1_000)
        .clamp(1, max_seconds);
    Duration::seconds(seconds)
}
fn response_sets_cookie<B>(response: &HttpResponse<B>, name: &str) -> bool {
    response.cookies().any(|cookie| cookie.name() == name)
}
pub async fn session_renewal_middleware(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> std::result::Result<ServiceResponse<impl MessageBody>, actix_web::Error> {
    let mut response = next.call(req).await?;
    let renewed = response
        .request()
        .extensions_mut()
        .remove::<RenewedBrowserSession>();
    if let Some(renewed) = renewed
        && (response.status().is_success() || response.status().is_redirection())
        && !response_sets_cookie(response.response(), SESSION_COOKIE)
    {
        let max_age = Duration::days(LOGIN_SESSION_LIFETIME_DAYS);
        let _ = response.response_mut().add_cookie(&cookie_with_max_age(
            SESSION_COOKIE,
            renewed.session_token,
            renewed.secure_cookies,
            true,
            max_age,
        ));
        if let Some(csrf) = renewed.csrf_token
            && !response_sets_cookie(response.response(), CSRF_COOKIE)
        {
            let _ = response.response_mut().add_cookie(&cookie_with_max_age(
                CSRF_COOKIE,
                csrf,
                renewed.secure_cookies,
                false,
                max_age,
            ));
        }
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("no-store"),
        );
    }
    Ok(response)
}
pub(crate) fn cookie(
    name: &str,
    value: String,
    state: &AppState,
    http_only: bool,
) -> Cookie<'static> {
    cookie_with_max_age(
        name,
        value,
        state.auth.config.secure_cookies,
        http_only,
        Duration::days(LOGIN_SESSION_LIFETIME_DAYS),
    )
}
fn session_response(state: &AppState, mut session: Value) -> Result<HttpResponse> {
    let token = session["token"]
        .as_str()
        .ok_or_else(ApiError::internal)?
        .to_owned();
    session
        .as_object_mut()
        .ok_or_else(ApiError::internal)?
        .remove("token");
    let csrf = secret();
    session["csrfToken"] = json!(csrf);
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .cookie(cookie(SESSION_COOKIE, token, state, true))
        .cookie(cookie(CSRF_COOKIE, csrf, state, false))
        .json(session))
}
fn cleared(state: &AppState) -> HttpResponse {
    let mut expired = cookie(SESSION_COOKIE, String::new(), state, true);
    expired.make_removal();
    HttpResponse::NoContent()
        .insert_header(("Cache-Control", "no-store"))
        .cookie(expired)
        .finish()
}
async fn public_config(req: HttpRequest, state: web::Data<AppState>) -> Result<HttpResponse> {
    let csrf = req
        .cookie(CSRF_COOKIE)
        .filter(|c| c.value().len() >= 32)
        .map(|c| c.value().to_owned())
        .unwrap_or_else(secret);
    let settings = state.store.site_settings().await?;
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .cookie(cookie(CSRF_COOKIE, csrf.clone(), &state, false))
        .json(json!({
            "webUrl": state.auth.config.web_url,
            "githubEnabled": state.auth.config.github.is_some(),
            "googleEnabled": state.auth.config.google.is_some(),
            "registrationEnabled": state.store.registration_enabled().await?,
            "captchaEnabled": state.store.captcha_enabled().await?,
            "termsOfServiceUrl": settings.terms_of_service_url,
            "privacyTermsUrl": settings.privacy_terms_url,
            "telemetryEnabled": settings.telemetry_enabled,
            "csrfToken": csrf,
        })))
}
pub async fn me(req: HttpRequest, state: web::Data<AppState>) -> Result<HttpResponse> {
    let auth = user(&req, &state).await?;
    let csrf = req
        .cookie(CSRF_COOKIE)
        .map(|c| c.value().to_owned())
        .unwrap_or_else(secret);
    let mut response = HttpResponse::Ok();
    response
        .insert_header(("Cache-Control", "no-store"))
        .cookie(cookie(CSRF_COOKIE, csrf.clone(), &state, false));
    if bearer(&req).is_err()
        && let Some(token) = cookie_token(&req)
    {
        response.cookie(cookie_with_max_age(
            SESSION_COOKIE,
            token,
            state.auth.config.secure_cookies,
            true,
            remaining_cookie_duration(auth.expires_at, now_ms()),
        ));
    }
    Ok(response.json(json!({
        "user": auth.user,
        "sessionId": auth.id,
        "siteAdmin": state.store.is_site_admin(&auth.user.id).await?,
        "csrfToken": csrf,
    })))
}
async fn update_telemetry_consent(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<deskfleet_protocol::control::TelemetryConsentUpdate>,
) -> Result<HttpResponse> {
    let auth = user(&req, &state).await?;
    state
        .store
        .update_user_telemetry_consent(&auth.user.id, &body)
        .await?;
    Ok(HttpResponse::NoContent()
        .insert_header(("Cache-Control", "no-store"))
        .finish())
}
pub async fn logout(req: HttpRequest, state: web::Data<AppState>) -> Result<HttpResponse> {
    let auth = user(&req, &state).await?;
    let peers = state
        .store
        .revoke_user_sessions(&auth.user.id, Some(&auth.id))
        .await?;
    state.hub.revoke(peers, "logout").await?;
    state.hub.disconnect_login(&auth.id).await?;
    Ok(cleared(&state))
}

#[cfg(test)]
mod proxy_tests {
    use super::*;
    #[test]
    fn forwarded_address_requires_an_explicitly_trusted_peer() {
        let mut config = config::AuthConfig::development("http://localhost");
        let req = actix_web::test::TestRequest::get()
            .peer_addr("127.0.0.1:9000".parse().unwrap())
            .insert_header(("X-Real-IP", "192.0.2.8"))
            .to_http_request();
        assert_eq!(client_ip(&req, &config).unwrap().to_string(), "127.0.0.1");
        config.trusted_proxy_ips.push("127.0.0.1".parse().unwrap());
        assert_eq!(client_ip(&req, &config).unwrap().to_string(), "192.0.2.8");
        let invalid = actix_web::test::TestRequest::get()
            .peer_addr("127.0.0.1:9000".parse().unwrap())
            .insert_header(("X-Real-IP", "192.0.2.8, 192.0.2.9"))
            .to_http_request();
        assert_eq!(
            client_ip(&invalid, &config).unwrap().to_string(),
            "127.0.0.1"
        );
    }

    #[test]
    fn remaining_cookie_duration_clamps_to_session_bounds() {
        let now = 1_700_000_000_000_i64;
        assert_eq!(remaining_cookie_duration(now, now), Duration::seconds(1));
        assert_eq!(
            remaining_cookie_duration(now - 5_000, now),
            Duration::seconds(1)
        );
        assert_eq!(
            remaining_cookie_duration(now + 1_001, now),
            Duration::seconds(2)
        );
        assert_eq!(
            remaining_cookie_duration(now + (LOGIN_SESSION_LIFETIME_DAYS + 5) * 86_400_000, now),
            Duration::days(LOGIN_SESSION_LIFETIME_DAYS)
        );
    }

    #[actix_web::test]
    async fn renewal_middleware_attaches_cookies_unless_handler_sets_session_cookie_or_fails() {
        use actix_web::{App, middleware::from_fn, test};

        async fn renewed_ok(req: HttpRequest) -> HttpResponse {
            req.extensions_mut().insert(RenewedBrowserSession {
                session_token: "fresh-session-token".into(),
                csrf_token: Some("0123456789abcdef0123456789abcdef".into()),
                secure_cookies: true,
            });
            HttpResponse::Ok().finish()
        }
        async fn renewed_cleared(req: HttpRequest) -> HttpResponse {
            req.extensions_mut().insert(RenewedBrowserSession {
                session_token: "revoked-session-token".into(),
                csrf_token: Some("0123456789abcdef0123456789abcdef".into()),
                secure_cookies: true,
            });
            let mut expired = cookie_with_max_age(
                SESSION_COOKIE,
                String::new(),
                true,
                true,
                Duration::days(LOGIN_SESSION_LIFETIME_DAYS),
            );
            expired.make_removal();
            HttpResponse::NoContent().cookie(expired).finish()
        }
        async fn renewed_forbidden(req: HttpRequest) -> HttpResponse {
            req.extensions_mut().insert(RenewedBrowserSession {
                session_token: "fresh-session-token".into(),
                csrf_token: None,
                secure_cookies: false,
            });
            HttpResponse::Forbidden().finish()
        }

        let app = test::init_service(
            App::new().service(
                web::scope("/api")
                    .wrap(from_fn(session_renewal_middleware))
                    .route("/ok", web::get().to(renewed_ok))
                    .route("/cleared", web::post().to(renewed_cleared))
                    .route("/forbidden", web::get().to(renewed_forbidden)),
            ),
        )
        .await;

        let ok =
            test::call_service(&app, test::TestRequest::get().uri("/api/ok").to_request()).await;
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(
            ok.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let session_cookie = ok
            .response()
            .cookies()
            .find(|c| c.name() == SESSION_COOKIE)
            .expect("renewed session cookie must be attached");
        assert_eq!(session_cookie.value(), "fresh-session-token");
        assert_eq!(
            session_cookie.max_age(),
            Some(Duration::days(LOGIN_SESSION_LIFETIME_DAYS))
        );
        assert_eq!(session_cookie.http_only(), Some(true));
        assert_eq!(session_cookie.secure(), Some(true));
        let csrf_cookie = ok
            .response()
            .cookies()
            .find(|c| c.name() == CSRF_COOKIE)
            .expect("csrf cookie should be refreshed alongside session cookie");
        assert_eq!(csrf_cookie.value(), "0123456789abcdef0123456789abcdef");

        let cleared = test::call_service(
            &app,
            test::TestRequest::post().uri("/api/cleared").to_request(),
        )
        .await;
        assert_eq!(cleared.status(), StatusCode::NO_CONTENT);
        let session_cookies: Vec<_> = cleared
            .response()
            .cookies()
            .filter(|c| c.name() == SESSION_COOKIE)
            .collect();
        assert_eq!(session_cookies.len(), 1);
        assert_eq!(session_cookies[0].value(), "");
        assert_eq!(session_cookies[0].max_age(), Some(Duration::ZERO));

        let forbidden = test::call_service(
            &app,
            test::TestRequest::get().uri("/api/forbidden").to_request(),
        )
        .await;
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert!(
            forbidden
                .response()
                .cookies()
                .all(|c| c.name() != SESSION_COOKIE)
        );
    }
}
