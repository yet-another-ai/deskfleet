//! One test connection's model and isolated filesystem. Input runs on the
//! computer through hdc; the UI thread only answers short scene queries.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use nsh_core::geometry::{Points, Size};
use nsh_dev::protocol::TestStep;
use nsh_testing::agent::{Model, Scene};
use serde_json::{Value, json};

pub(crate) fn answer_extended(model: &Model, step: &TestStep) -> Option<Result<Value, String>> {
    if let Some(answer) = nsh_testing::agent::answer(model, step) {
        return Some(answer);
    }
    let TestStep::Press { selector } = step else {
        return None;
    };
    let spec = selector.strip_prefix("__nsh_test__:scene:")?;
    if let Some(value) = spec.strip_prefix("native_header:") {
        return Some(
            model
                .set_native_header(value == "true")
                .map(|()| Value::Null),
        );
    }
    if spec == "window_ids" {
        return Some(model.window_ids().map(|ids| json!(ids)));
    }
    if spec == "clock_held" {
        return Some(Ok(json!(model.clock_held())));
    }
    if let Some(id) = spec.strip_prefix("window_root:") {
        return Some(model.window_root(id).map(|root| json!(root)));
    }
    if let Some(rest) = spec.strip_prefix("set_window_size:") {
        let mut parts = rest.splitn(3, ',');
        let Some(root) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
            return Some(Err(format!("invalid window size spec {rest:?}")));
        };
        let Some(w) = parts.next().and_then(|s| s.parse::<f32>().ok()) else {
            return Some(Err(format!("invalid window size spec {rest:?}")));
        };
        let Some(h) = parts.next().and_then(|s| s.parse::<f32>().ok()) else {
            return Some(Err(format!("invalid window size spec {rest:?}")));
        };
        return Some(
            model
                .set_window_size(root, Size::new(Points(w), Points(h)))
                .map(|()| Value::Null),
        );
    }
    if let Some(rest) = spec.strip_prefix("window_size:") {
        let Ok(root) = rest.parse::<u32>() else {
            return Some(Err(format!("invalid window id {rest:?}")));
        };
        return Some(Ok(json!(
            model.window_size(root).map(|s| [s.width.0, s.height.0])
        )));
    }
    if let Some(rest) = spec.strip_prefix("window_of:") {
        let Ok(id) = rest.parse::<u32>() else {
            return Some(Err(format!("invalid node id {rest:?}")));
        };
        return Some(model.window_of(id).map(|root| json!(root)));
    }
    if let Some(rest) = spec.strip_prefix("beyond_root:") {
        let Ok(id) = rest.parse::<u32>() else {
            return Some(Err(format!("invalid node id {rest:?}")));
        };
        return Some(model.beyond_root(id).map(|beyond| json!(beyond)));
    }
    None
}

pub(crate) struct Session {
    pub(crate) model: Arc<Model>,
    pub(crate) directory: PathBuf,
}

impl Session {
    pub(crate) fn new(cache: &Path) -> napi_ohos::Result<Arc<Self>> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|e| napi_ohos::Error::from_reason(e.to_string()))?;
        let id = u128::from_le_bytes(bytes);
        let directory = cache.join("nsh-tests").join(format!("{id:032x}"));
        std::fs::create_dir_all(&directory)?;
        Ok(Arc::new(Self {
            model: Arc::default(),
            directory,
        }))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.directory)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            log::warn!(
                "cannot remove test data {}: {error}",
                self.directory.display()
            );
        }
    }
}
