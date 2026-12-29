//! Read branch pull-request state using the account's explicitly enabled App grant.
use super::repository::{
    RepositoryClient, classify_response_error, upstream_error, valid_owner, valid_repository,
};
use crate::{
    AppState, auth,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, HttpResponse, web};
use deskfleet_control_store::policies::MachineAction;
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Lookup {
    owner: String,
    repo: String,
    branch: String,
    head_owner: Option<String>,
}

impl Lookup {
    fn validate(&self) -> Result<()> {
        if !valid_repository(&self.owner, &self.repo)
            || self
                .head_owner
                .as_deref()
                .is_some_and(|value| !valid_owner(value))
            || self.branch.is_empty()
            || self.branch.len() > 1024
            || self.branch.chars().any(char::is_control)
        {
            return Err(ApiError::bad("invalid GitHub repository or branch"));
        }
        Ok(())
    }

    fn url(&self, client: &RepositoryClient) -> Result<url::Url> {
        let mut url = client.url(&self.owner, &self.repo, "pulls")?;
        let head = format!(
            "{}:{}",
            self.head_owner.as_deref().unwrap_or(&self.owner),
            self.branch
        );
        url.query_pairs_mut()
            .append_pair("head", &head)
            .append_pair("state", "all")
            .append_pair("sort", "updated")
            .append_pair("direction", "desc")
            .append_pair("per_page", "20");
        Ok(url)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Open,
    Closed,
}

#[derive(Deserialize)]
struct PullRequest {
    number: u64,
    title: String,
    state: State,
    draft: bool,
    merged_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum PullRequestState {
    Draft,
    Open,
    Merged,
    Closed,
}

#[derive(Serialize)]
struct PullRequestStatus {
    number: u64,
    title: String,
    url: String,
    state: PullRequestState,
}

fn web_base_url(api_url: &str) -> String {
    let Ok(parsed) = url::Url::parse(api_url) else {
        return "https://github.com".to_owned();
    };
    if parsed.scheme() != "https" {
        return "https://github.com".to_owned();
    }
    let Some(host) = parsed.host_str() else {
        return "https://github.com".to_owned();
    };
    let host = host
        .strip_prefix("api.")
        .filter(|rest| rest.contains('.'))
        .unwrap_or(host);
    match parsed.port() {
        Some(port) => format!("https://{host}:{port}"),
        None => format!("https://{host}"),
    }
}

impl PullRequest {
    fn status(self, query: &Lookup, web_base: &str) -> Result<PullRequestStatus> {
        if self.number == 0 {
            return Err(upstream_error());
        }
        let state = match self.state {
            State::Closed if self.merged_at.is_some() => PullRequestState::Merged,
            State::Closed => PullRequestState::Closed,
            State::Open if self.draft => PullRequestState::Draft,
            State::Open => PullRequestState::Open,
        };
        Ok(PullRequestStatus {
            number: self.number,
            title: self.title,
            url: format!(
                "{web_base}/{}/{}/pull/{}",
                query.owner, query.repo, self.number
            ),
            state,
        })
    }
}

pub(super) async fn lookup(
    req: HttpRequest,
    state: web::Data<AppState>,
    query: web::Query<Lookup>,
) -> Result<HttpResponse> {
    let user = auth::user(&req, &state).await?;
    lookup_for_user(&state, &user.user.id, &query).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DelegatedLookup {
    user_id: String,
    query: Lookup,
}

/// A registration may use a saved Session author's current, opted-in GitHub grant.
/// Machine identity and Team authorization always come from the machine token.
pub(super) async fn daemon_lookup(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<DelegatedLookup>,
) -> Result<HttpResponse> {
    let machine = auth::machine(&req, &state).await?;
    state
        .store
        .authorize_machine(&body.user_id, &machine.machine.id, MachineAction::Manage)
        .await?;
    lookup_for_user(&state, &body.user_id, &body.query).await
}

async fn lookup_for_user(state: &AppState, user_id: &str, query: &Lookup) -> Result<HttpResponse> {
    query.validate()?;
    let client = RepositoryClient::for_user(state, user_id).await?;
    let web_base = state
        .config
        .github_app
        .as_ref()
        .map(|config| web_base_url(&config.api_url))
        .unwrap_or_else(|| "https://github.com".to_owned());
    let response = client.get(query.url(&client)?).await?;
    if !response.status().is_success() {
        return Err(classify_response_error("pull_request_lookup", &response));
    }
    let mut pulls: Vec<PullRequest> = response.json().await.map_err(|_| upstream_error())?;
    // Prefer an open PR so a reused branch's active PR wins over closed PR activity.
    let selected = pulls
        .iter()
        .position(|pull| matches!(pull.state, State::Open))
        .or((!pulls.is_empty()).then_some(0))
        .map(|index| pulls.swap_remove(index));
    let pull_request = selected
        .map(|pull| pull.status(query, &web_base))
        .transpose()?;
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(json!({"pullRequest": pull_request})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_web_base_url_for_github_and_enterprise_hosts() {
        assert_eq!(web_base_url("https://api.github.com"), "https://github.com");
        assert_eq!(
            web_base_url("https://ghe.company.test/api/v3"),
            "https://ghe.company.test"
        );
        assert_eq!(
            web_base_url("https://ghe.company.test:8443/api/v3"),
            "https://ghe.company.test:8443"
        );
        assert_eq!(
            web_base_url("https://api.acme.ghe.com"),
            "https://acme.ghe.com"
        );
        assert_eq!(
            web_base_url("https://api.internal/api/v3"),
            "https://api.internal"
        );
        assert_eq!(web_base_url("http://127.0.0.1:43210"), "https://github.com");
    }

    #[test]
    fn formats_pull_request_url_with_configured_web_base() {
        let query = Lookup {
            owner: "org".into(),
            repo: "repo".into(),
            branch: "feat/ghe".into(),
            head_owner: None,
        };
        let status = PullRequest {
            number: 42,
            title: "Enterprise PR".into(),
            state: State::Open,
            draft: false,
            merged_at: None,
        }
        .status(&query, &web_base_url("https://ghe.company.test/api/v3"))
        .unwrap();
        assert_eq!(status.url, "https://ghe.company.test/org/repo/pull/42");
    }
}
