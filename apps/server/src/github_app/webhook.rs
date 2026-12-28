//! Receive signed GitHub App webhooks and fan out targeted branch refresh hints.
use super::repository::{valid_owner, valid_repository};
use crate::{
    AppState,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, HttpResponse, web};
use deskfleet_protocol::control::ControlMessage;
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use sha2::Sha256;

pub(super) const MAX_WEBHOOK_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
struct Account {
    login: String,
}

#[derive(Deserialize)]
struct Repository {
    name: String,
    owner: Account,
}

#[derive(Deserialize)]
struct HeadRepository {
    owner: Account,
}

#[derive(Deserialize)]
struct HeadRef {
    #[serde(rename = "ref")]
    branch: String,
    repo: Option<HeadRepository>,
    user: Option<Account>,
}

#[derive(Deserialize)]
struct PullRequest {
    head: HeadRef,
}

#[derive(Deserialize)]
struct PullRequestEvent {
    action: String,
    repository: Repository,
    pull_request: PullRequest,
}

#[derive(Debug, PartialEq, Eq)]
struct ChangedBranch {
    owner: String,
    repo: String,
    head_owner: String,
    branch: String,
}

pub(super) async fn receive(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Bytes,
) -> Result<HttpResponse> {
    let config = state
        .config
        .github_app
        .as_ref()
        .ok_or_else(ApiError::forbidden)?;
    let secret = config
        .webhook_secret
        .as_deref()
        .ok_or_else(ApiError::forbidden)?;
    if body.len() > MAX_WEBHOOK_BYTES {
        return Err(ApiError::bad("webhook body too large"));
    }
    let signature = req
        .headers()
        .get("X-Hub-Signature-256")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| ApiError::bad("invalid webhook signature"))?;
    verify_signature(secret, signature, &body)?;
    let event = req
        .headers()
        .get("X-GitHub-Event")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| ApiError::bad("missing GitHub webhook event"))?;
    if event != "pull_request" {
        return Ok(HttpResponse::NoContent().finish());
    }
    let Some(changed) = parse_pull_request_event(&body)? else {
        return Ok(HttpResponse::NoContent().finish());
    };
    let repository = format!("{}/{}", changed.owner, changed.repo);
    let users = state
        .store
        .github_app_branch_user_ids(
            &config.client_id,
            &repository,
            &changed.head_owner,
            &changed.branch,
        )
        .await?;
    if !users.is_empty() {
        state
            .hub
            .notify_users(
                &users,
                ControlMessage::GithubPullRequestChanged {
                    owner: changed.owner,
                    repo: changed.repo,
                    head_owner: changed.head_owner,
                    branch: changed.branch,
                },
            )
            .await?;
    }
    Ok(HttpResponse::Ok().finish())
}

fn supported_action(action: &str) -> bool {
    matches!(
        action,
        "opened"
            | "closed"
            | "reopened"
            | "converted_to_draft"
            | "ready_for_review"
            | "edited"
            | "synchronize"
    )
}

fn parse_pull_request_event(body: &[u8]) -> Result<Option<ChangedBranch>> {
    let event: PullRequestEvent =
        serde_json::from_slice(body).map_err(|_| ApiError::bad("invalid GitHub webhook event"))?;
    if !supported_action(&event.action) {
        return Ok(None);
    }
    let owner = event.repository.owner.login;
    let repo = event.repository.name;
    let branch = event.pull_request.head.branch;
    let head_owner = event
        .pull_request
        .head
        .repo
        .map(|repo| repo.owner.login)
        .or_else(|| event.pull_request.head.user.map(|user| user.login))
        .unwrap_or_else(|| owner.clone());
    if !valid_repository(&owner, &repo)
        || !valid_owner(&head_owner)
        || branch.is_empty()
        || branch.len() > 1024
        || branch.chars().any(char::is_control)
    {
        return Err(ApiError::bad("invalid GitHub repository or branch"));
    }
    Ok(Some(ChangedBranch {
        owner,
        repo,
        head_owner,
        branch,
    }))
}

fn verify_signature(secret: &str, header: &str, body: &[u8]) -> Result<()> {
    let hex = header
        .strip_prefix("sha256=")
        .filter(|value| value.len() == 64)
        .ok_or_else(|| ApiError::bad("invalid webhook signature"))?;
    let bytes: Vec<u8> = hex
        .as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            let high = (pair[0] as char).to_digit(16)?;
            let low = (pair[1] as char).to_digit(16)?;
            Some((high * 16 + low) as u8)
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| ApiError::bad("invalid webhook signature"))?;
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| ApiError::internal())?;
    mac.update(body);
    mac.verify_slice(&bytes)
        .map_err(|_| ApiError::bad("invalid webhook signature"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sign(secret: &str, body: &[u8]) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        let hex: String = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("sha256={hex}")
    }

    #[test]
    fn verifies_github_sha256_hmac_signatures() {
        let body = br#"{"action":"opened"}"#;
        let signature = sign("whsec", body);
        assert!(verify_signature("whsec", &signature, body).is_ok());
        assert!(verify_signature("whsec", &signature, b"tampered").is_err());
        assert!(verify_signature("other", &signature, body).is_err());
        assert!(verify_signature("whsec", "sha1=deadbeef", body).is_err());
    }

    #[test]
    fn parses_supported_pull_request_actions_and_fork_head_owners() {
        let fork = serde_json::to_vec(&json!({
            "action": "ready_for_review",
            "repository": { "name": "deskfleet", "owner": { "login": "upstream" } },
            "pull_request": {
                "head": {
                    "ref": "feat/webhooks",
                    "repo": { "owner": { "login": "contributor" } },
                    "user": { "login": "fallback" }
                }
            }
        }))
        .unwrap();
        assert_eq!(
            parse_pull_request_event(&fork).unwrap(),
            Some(ChangedBranch {
                owner: "upstream".into(),
                repo: "deskfleet".into(),
                head_owner: "contributor".into(),
                branch: "feat/webhooks".into(),
            })
        );

        let deleted_fork = serde_json::to_vec(&json!({
            "action": "closed",
            "repository": { "name": "deskfleet", "owner": { "login": "upstream" } },
            "pull_request": {
                "head": {
                    "ref": "feat/old",
                    "repo": null,
                    "user": { "login": "contributor" }
                }
            }
        }))
        .unwrap();
        assert_eq!(
            parse_pull_request_event(&deleted_fork).unwrap(),
            Some(ChangedBranch {
                owner: "upstream".into(),
                repo: "deskfleet".into(),
                head_owner: "contributor".into(),
                branch: "feat/old".into(),
            })
        );

        let synchronize = serde_json::to_vec(&json!({
            "action": "synchronize",
            "repository": { "name": "deskfleet", "owner": { "login": "upstream" } },
            "pull_request": {
                "head": { "ref": "feat/webhooks", "repo": { "owner": { "login": "contributor" } } }
            }
        }))
        .unwrap();
        assert_eq!(
            parse_pull_request_event(&synchronize).unwrap(),
            Some(ChangedBranch {
                owner: "upstream".into(),
                repo: "deskfleet".into(),
                head_owner: "contributor".into(),
                branch: "feat/webhooks".into(),
            })
        );

        let ignored = serde_json::to_vec(&json!({
            "action": "labeled",
            "repository": { "name": "deskfleet", "owner": { "login": "upstream" } },
            "pull_request": { "head": { "ref": "feat/webhooks", "repo": null, "user": null } }
        }))
        .unwrap();
        assert_eq!(parse_pull_request_event(&ignored).unwrap(), None);
    }
}
