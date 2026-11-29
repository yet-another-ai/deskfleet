//! Read repository data with the requesting user's explicitly enabled GitHub App grant.
use super::{GithubAppConfig, Token};
use crate::{
    AppState,
    error::{ApiError, Result},
};
use actix_web::http::StatusCode;
use deskfleet_control_store::now_ms;
use serde::Deserialize;

pub(super) fn valid_owner(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

pub(super) fn valid_repository(owner: &str, repo: &str) -> bool {
    valid_owner(owner)
        && !repo.is_empty()
        && repo.len() <= 100
        && repo != "."
        && repo != ".."
        && repo
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

pub(super) struct RepositoryClient<'a> {
    config: &'a GithubAppConfig,
    client: reqwest::Client,
    token: String,
}

impl<'a> RepositoryClient<'a> {
    pub(super) async fn for_user(state: &'a AppState, user_id: &str) -> Result<Self> {
        let config = state
            .config
            .github_app
            .as_ref()
            .ok_or_else(ApiError::forbidden)?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ApiError::internal())?;
        let token = access_token(state, user_id, config, &client).await?;
        Ok(Self {
            config,
            client,
            token,
        })
    }

    pub(super) fn url(&self, owner: &str, repo: &str, resource: &str) -> Result<url::Url> {
        let mut url = url::Url::parse(&self.config.api_url).map_err(|_| ApiError::internal())?;
        url.path_segments_mut()
            .map_err(|_| ApiError::internal())?
            .extend(["repos", owner, repo, resource]);
        Ok(url)
    }

    pub(super) async fn get(&self, url: url::Url) -> Result<reqwest::Response> {
        self.send(self.client.get(url)).await
    }

    pub(super) async fn graphql(&self, body: &serde_json::Value) -> Result<reqwest::Response> {
        let url = format!("{}/graphql", self.config.api_url.trim_end_matches('/'));
        self.send(self.client.post(url).json(body)).await
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response> {
        request
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "DeskFleet")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|error| {
                tracing::warn!(
                    integration = "github",
                    operation = "api_request",
                    timeout = error.is_timeout(),
                    connect = error.is_connect(),
                    "github upstream transport failed"
                );
                upstream_error()
            })
    }
}

pub(super) fn inaccessible() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "github_repository_inaccessible",
        "GitHub denied access to this repository or resource",
    )
}

pub(super) fn upstream_error() -> ApiError {
    ApiError::new(
        StatusCode::BAD_GATEWAY,
        "github_unavailable",
        "GitHub repository data is unavailable",
    )
}

fn is_rate_limited(status: reqwest::StatusCode, headers: &reqwest::header::HeaderMap) -> bool {
    status == reqwest::StatusCode::TOO_MANY_REQUESTS
        || headers.contains_key(reqwest::header::RETRY_AFTER)
        || headers
            .get("x-ratelimit-remaining")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.trim() == "0")
}

pub(super) fn classify_response_error(
    operation: &'static str,
    response: &reqwest::Response,
) -> ApiError {
    classify_status(operation, response.status(), response.headers())
}

fn classify_status(
    operation: &'static str,
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
) -> ApiError {
    let rate_limited = is_rate_limited(status, headers);
    match status {
        reqwest::StatusCode::UNAUTHORIZED => {
            tracing::warn!(
                integration = "github",
                operation,
                upstream_status = status.as_u16(),
                "github rejected user access token"
            );
            ApiError::forbidden()
        }
        reqwest::StatusCode::FORBIDDEN if !rate_limited => inaccessible(),
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::UNPROCESSABLE_ENTITY => {
            inaccessible()
        }
        // Redirects are disabled so bearer tokens are never forwarded to another origin;
        // renamed or transferred repositories surface as inaccessible at the requested path.
        status if status.is_redirection() => inaccessible(),
        _ => {
            tracing::warn!(
                integration = "github",
                operation,
                upstream_status = status.as_u16(),
                rate_limited,
                "github upstream request failed"
            );
            upstream_error()
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RefreshPayload {
    Token(Token),
    Error { error: String },
}

fn classify_refresh_error(error: &str) -> ApiError {
    // GitHub returns HTTP 200 with an OAuth error code when a refresh token was
    // revoked, expired, or rotated elsewhere. Never log error_description or tokens.
    let rejected = matches!(
        error,
        "bad_refresh_token"
            | "invalid_grant"
            | "access_denied"
            | "incorrect_token"
            | "bad_verification_code"
    );
    let error_code = if !error.is_empty()
        && error.len() <= 64
        && error
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        error
    } else {
        "unknown"
    };
    tracing::warn!(
        integration = "github",
        operation = "token_refresh",
        github_error = error_code,
        rejected,
        "github token refresh returned OAuth error"
    );
    if rejected {
        ApiError::forbidden()
    } else {
        upstream_error()
    }
}

async fn access_token(
    state: &AppState,
    user_id: &str,
    config: &GithubAppConfig,
    client: &reqwest::Client,
) -> Result<String> {
    let access = state
        .store
        .github_app_access(user_id, &config.client_id)
        .await?
        .ok_or_else(ApiError::forbidden)?;
    if access
        .tokens
        .expires_at
        .is_none_or(|expires| expires > now_ms())
    {
        return Ok(access.finish(None).await?);
    }
    let refresh_token = access
        .tokens
        .refresh_token
        .as_deref()
        .filter(|_| {
            access
                .tokens
                .refresh_expires_at
                .is_some_and(|expires| expires > now_ms())
        })
        .ok_or_else(ApiError::forbidden)?;
    // Keep the database row locked through this bounded request: GitHub invalidates
    // a refresh token on use, so replicas must never refresh it concurrently.
    let response = client
        .post(&config.token_url)
        .header("Accept", "application/json")
        .form(&[
            ("client_id", config.client_id.as_str()),
            ("client_secret", config.client_secret.as_str()),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(|_| {
            tracing::warn!(
                integration = "github",
                operation = "token_refresh",
                "github token refresh transport failed"
            );
            upstream_error()
        })?;
    let status = response.status();
    if matches!(
        status,
        reqwest::StatusCode::BAD_REQUEST
            | reqwest::StatusCode::UNAUTHORIZED
            | reqwest::StatusCode::FORBIDDEN
    ) {
        tracing::warn!(
            integration = "github",
            operation = "token_refresh",
            upstream_status = status.as_u16(),
            "github rejected refresh token request"
        );
        return Err(ApiError::forbidden());
    }
    if !status.is_success() {
        tracing::warn!(
            integration = "github",
            operation = "token_refresh",
            upstream_status = status.as_u16(),
            "github token refresh failed"
        );
        return Err(upstream_error());
    }
    let payload: RefreshPayload = response.json().await.map_err(|_| upstream_error())?;
    let token = match payload {
        RefreshPayload::Token(token) => token.into_tokens().map_err(|_| upstream_error())?,
        RefreshPayload::Error { error } => return Err(classify_refresh_error(&error)),
    };
    Ok(access.finish(Some(token)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};

    #[test]
    fn classifies_inaccessible_and_revoked_responses_as_forbidden() {
        let empty = HeaderMap::new();
        for status in [
            reqwest::StatusCode::FORBIDDEN,
            reqwest::StatusCode::NOT_FOUND,
            reqwest::StatusCode::UNPROCESSABLE_ENTITY,
            reqwest::StatusCode::MOVED_PERMANENTLY,
            reqwest::StatusCode::TEMPORARY_REDIRECT,
        ] {
            let error = classify_status("pull_request_lookup", status, &empty);
            assert_eq!(error.status, StatusCode::FORBIDDEN, "status {status}");
            assert_eq!(error.code, "github_repository_inaccessible");
        }
        let unauthorized = classify_status(
            "pull_request_lookup",
            reqwest::StatusCode::UNAUTHORIZED,
            &empty,
        );
        assert_eq!(unauthorized.status, StatusCode::FORBIDDEN);
        assert_eq!(unauthorized.code, "forbidden");
    }

    #[test]
    fn keeps_rate_limits_and_upstream_outages_as_bad_gateway() {
        let empty = HeaderMap::new();
        for status in [
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            reqwest::StatusCode::BAD_GATEWAY,
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
        ] {
            let error = classify_status("pull_request_lookup", status, &empty);
            assert_eq!(error.status, StatusCode::BAD_GATEWAY, "status {status}");
            assert_eq!(error.code, "github_unavailable");
        }

        let mut remaining_zero = HeaderMap::new();
        remaining_zero.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        let error = classify_status(
            "pull_request_lookup",
            reqwest::StatusCode::FORBIDDEN,
            &remaining_zero,
        );
        assert_eq!(error.status, StatusCode::BAD_GATEWAY);
        assert_eq!(error.code, "github_unavailable");

        let mut retry_after = HeaderMap::new();
        retry_after.insert(RETRY_AFTER, HeaderValue::from_static("60"));
        let error = classify_status(
            "pull_request_lookup",
            reqwest::StatusCode::FORBIDDEN,
            &retry_after,
        );
        assert_eq!(error.status, StatusCode::BAD_GATEWAY);
        assert_eq!(error.code, "github_unavailable");
    }

    #[test]
    fn classifies_revoked_refresh_token_oauth_errors_as_forbidden() {
        for code in ["bad_refresh_token", "invalid_grant", "access_denied"] {
            let error = classify_refresh_error(code);
            assert_eq!(error.status, StatusCode::FORBIDDEN, "code {code}");
            assert_eq!(error.code, "forbidden");
        }
        let transient = classify_refresh_error("temporarily_unavailable");
        assert_eq!(transient.status, StatusCode::BAD_GATEWAY);
        assert_eq!(transient.code, "github_unavailable");
    }
}
