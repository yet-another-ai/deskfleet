//! Cloud sync for user-scoped prompt snippets. Documents are stored in the
//! generic cloud sync store so other signed-in user settings can reuse it.
use crate::{
    AppState, auth,
    error::{ApiError, Result},
};
use actix_web::{HttpRequest, HttpResponse, web};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;

const CLOUD_SYNC_KIND: &str = "prompt-snippets";
const MAX_SNIPPETS: usize = 500;
const MAX_COMMAND_CHARS: usize = 48;
const MAX_DESCRIPTION_CHARS: usize = 160;
const MAX_CONTENT_BYTES: usize = 100_000;
const RESERVED_COMMAND: &str = "i-have-adhd";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromptSnippet {
    pub id: String,
    pub command: String,
    pub description: String,
    pub content: String,
}

fn normalize_snippets(input: Vec<PromptSnippet>) -> Result<Vec<PromptSnippet>> {
    if input.len() > MAX_SNIPPETS {
        return Err(ApiError::bad(format!(
            "at most {MAX_SNIPPETS} prompt snippets are allowed"
        )));
    }
    let mut ids = HashSet::new();
    let mut commands = HashSet::new();
    let mut snippets = Vec::with_capacity(input.len());
    for snippet in input {
        if snippet.id.trim().is_empty() || snippet.id.len() > 128 || !ids.insert(snippet.id.clone())
        {
            return Err(ApiError::bad(
                "prompt snippet ids must be unique and contain 1 to 128 bytes",
            ));
        }
        let command = snippet.command.trim().trim_start_matches('/').to_owned();
        if command.is_empty()
            || command.chars().count() > MAX_COMMAND_CHARS
            || command
                .chars()
                .any(|character| character.is_whitespace() || character == '/')
        {
            return Err(ApiError::bad(
                "prompt snippet commands must be one word without spaces or slashes",
            ));
        }
        if command.eq_ignore_ascii_case(RESERVED_COMMAND) {
            return Err(ApiError::bad("prompt snippet command is reserved"));
        }
        if !commands.insert(command.to_ascii_lowercase()) {
            return Err(ApiError::bad("prompt snippet commands must be unique"));
        }
        let description = snippet.description.trim().to_owned();
        if description.chars().count() > MAX_DESCRIPTION_CHARS {
            return Err(ApiError::bad(format!(
                "prompt snippet descriptions must contain at most {MAX_DESCRIPTION_CHARS} characters"
            )));
        }
        if snippet.content.trim().is_empty() || snippet.content.len() > MAX_CONTENT_BYTES {
            return Err(ApiError::bad(format!(
                "prompt snippet text must contain 1 to {MAX_CONTENT_BYTES} bytes"
            )));
        }
        snippets.push(PromptSnippet {
            id: snippet.id,
            command,
            description,
            content: snippet.content,
        });
    }
    Ok(snippets)
}

pub(crate) fn configure(config: &mut web::ServiceConfig) {
    config
        .route("/me/prompt-snippets", web::get().to(read))
        .route("/me/prompt-snippets", web::put().to(update));
}

async fn read(req: HttpRequest, state: web::Data<AppState>) -> Result<HttpResponse> {
    let user = auth::user(&req, &state).await?;
    let record = state
        .store
        .read_cloud_sync(&user.user.id, CLOUD_SYNC_KIND)
        .await?;
    let snippets: Vec<PromptSnippet> = match record.document {
        Some(document) => serde_json::from_value(document).map_err(|_| ApiError::internal())?,
        None => Vec::new(),
    };
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(json!({
            "snippets": snippets,
            "revision": record.revision,
            "updatedAt": record.updated_at,
        })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    snippets: Vec<PromptSnippet>,
    expected_revision: i64,
}

async fn update(
    req: HttpRequest,
    state: web::Data<AppState>,
    body: web::Json<Update>,
) -> Result<HttpResponse> {
    let user = auth::user(&req, &state).await?;
    let body = body.into_inner();
    if body.expected_revision < 0 {
        return Err(ApiError::bad("expectedRevision must be non-negative"));
    }
    let snippets = normalize_snippets(body.snippets)?;
    let document = serde_json::to_value(&snippets).map_err(|_| ApiError::internal())?;
    let record = state
        .store
        .save_cloud_sync(
            &user.user.id,
            CLOUD_SYNC_KIND,
            document,
            body.expected_revision,
        )
        .await?;
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(json!({
            "snippets": snippets,
            "revision": record.revision,
            "updatedAt": record.updated_at,
        })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snippet(id: &str, command: &str, description: &str, content: &str) -> PromptSnippet {
        PromptSnippet {
            id: id.into(),
            command: command.into(),
            description: description.into(),
            content: content.into(),
        }
    }

    #[test]
    fn normalizes_commands_and_descriptions_while_rejecting_invalid_entries() {
        let emoji_desc = "🚀".repeat(81);
        let cjk_near_limit = "测".repeat(33_333);
        let normalized = normalize_snippets(vec![
            snippet("one", " /Review ", " Review it ", "Check the diff."),
            snippet("two", "emoji", &emoji_desc, &cjk_near_limit),
        ])
        .unwrap();
        assert_eq!(
            normalized,
            vec![
                snippet("one", "Review", "Review it", "Check the diff."),
                snippet("two", "emoji", &emoji_desc, &cjk_near_limit),
            ]
        );
        let over_utf8_limit = "测".repeat(33_334);
        for invalid in [
            vec![snippet("one", "", "", "Text")],
            vec![snippet("one", "two words", "", "Text")],
            vec![snippet("one", "a/b", "", "Text")],
            vec![snippet("one", "I-HAVE-ADHD", "", "Text")],
            vec![
                snippet("one", "review", "", "Text"),
                snippet("two", "REVIEW", "", "Other"),
            ],
            vec![snippet("one", "review", "", " ")],
            vec![snippet("one", "review", "", &over_utf8_limit)],
            vec![
                snippet("one", "review", "", "Text"),
                snippet("one", "other", "", "Text"),
            ],
        ] {
            assert!(normalize_snippets(invalid).is_err());
        }
    }

    #[test]
    fn update_payload_requires_expected_revision_and_rejects_unknown_fields() {
        let valid: Update = serde_json::from_value(json!({
            "snippets": [{"id": "one", "command": "review", "description": "", "content": "Text"}],
            "expectedRevision": 2,
        }))
        .unwrap();
        assert_eq!(valid.expected_revision, 2);
        assert_eq!(valid.snippets.len(), 1);

        assert!(
            serde_json::from_value::<Update>(json!({
                "snippets": [],
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<Update>(json!({
                "snippets": [],
                "expectedRevision": 0,
                "extra": true,
            }))
            .is_err()
        );
    }
}
