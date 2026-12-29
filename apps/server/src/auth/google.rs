//! Google login uses the server's code exchange and HTTPS UserInfo response.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Profile {
    sub: String,
    email: Option<String>,
    #[serde(default)]
    email_verified: bool,
    name: Option<String>,
}

pub(super) async fn start(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<oauth::Start>,
) -> Result<HttpResponse> {
    oauth::start(oauth::Provider::Google, req, state, body).await
}
pub(super) async fn callback(
    req: HttpRequest,
    state: web::Data<AppState>,
    query: web::Query<oauth::Callback>,
) -> Result<HttpResponse> {
    oauth::callback(oauth::Provider::Google, req, state, query).await
}
pub(super) async fn resolve_user(
    state: &AppState,
    login: &oauth::Login<'_>,
) -> oauth::LoginResult<deskfleet_protocol::control::User> {
    let config = state.auth.config.google.as_ref().ok_or("failed")?;
    let token = login
        .exchange(
            &config.token_url,
            &config.client_id,
            &config.client_secret,
            &config.callback_url,
        )
        .await?;
    // Use Google's UserInfo endpoint. Never accept identity claims from the browser.
    let profile: Profile =
        oauth::provider_json(login.client.get(&config.userinfo_url).bearer_auth(token)).await?;
    if profile.sub.trim().is_empty() || profile.sub.len() > 255 {
        return Err("failed");
    }
    match state.store.google_account(&profile.sub).await {
        Ok(user) => return Ok(user),
        Err(deskfleet_control_store::Error::NotFound) => {}
        Err(_) => return Err("failed"),
    }
    if !profile.email_verified {
        return Err("failed");
    }
    let email = profile.email.as_deref().ok_or("failed")?;
    let name = profile
        .name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(email);
    state
        .store
        .google_user(&profile.sub, email, name, login.accepted_terms)
        .await
        .map_err(oauth::registration_error)
}
