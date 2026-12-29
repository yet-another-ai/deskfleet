use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Profile {
    id: u64,
    login: String,
    name: Option<String>,
}
#[derive(Deserialize)]
struct Email {
    email: String,
    verified: bool,
    primary: bool,
}

pub(super) async fn start(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<oauth::Start>,
) -> Result<HttpResponse> {
    oauth::start(oauth::Provider::Github, req, state, body).await
}
pub(super) async fn callback(
    req: HttpRequest,
    state: web::Data<AppState>,
    query: web::Query<oauth::Callback>,
) -> Result<HttpResponse> {
    oauth::callback(oauth::Provider::Github, req, state, query).await
}
pub(super) async fn resolve_user(
    state: &AppState,
    login: &oauth::Login<'_>,
) -> oauth::LoginResult<deskfleet_protocol::control::User> {
    let config = state.auth.config.github.as_ref().ok_or("failed")?;
    let token = login
        .exchange(
            &config.token_url,
            &config.client_id,
            &config.client_secret,
            &config.callback_url,
        )
        .await?;
    let get = |url: &str| {
        login
            .client
            .get(url)
            .header("User-Agent", "DeskFleet")
            .bearer_auth(&token)
    };
    let profile: Profile = oauth::provider_json(get(&config.user_url)).await?;
    let subject = profile.id.to_string();
    match state.store.github_account(&subject).await {
        Ok(user) => return Ok(user),
        Err(deskfleet_control_store::Error::NotFound) => {}
        Err(_) => return Err("failed"),
    }
    let emails: Vec<Email> = oauth::provider_json(get(&config.emails_url)).await?;
    let email = emails
        .iter()
        .find(|e| e.verified && e.primary)
        .or_else(|| emails.iter().find(|e| e.verified))
        .ok_or("failed")?;
    let name = profile
        .name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(&profile.login);
    state
        .store
        .github_user(&subject, &email.email, name, login.accepted_terms)
        .await
        .map_err(oauth::registration_error)
}
