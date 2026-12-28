use deskfleet_native::keep_awake::{KeepAwakeOutcome, KeepAwakeRequest};
use napi_derive::napi;

/// Desired OS keep-awake assertions for the local machine.
#[napi(object)]
pub struct NativeKeepAwakeRequest {
    pub system: bool,
    pub display: bool,
}

/// Active OS keep-awake assertions reported after applying a request.
#[napi(object)]
pub struct NativeKeepAwakeOutcome {
    pub system_active: bool,
    pub display_active: bool,
}

impl From<KeepAwakeOutcome> for NativeKeepAwakeOutcome {
    fn from(value: KeepAwakeOutcome) -> Self {
        Self {
            system_active: value.system_active,
            display_active: value.display_active,
        }
    }
}

/// Apply OS-level keep-awake assertions for this process.
#[napi]
pub async fn set_keep_awake(
    request: NativeKeepAwakeRequest,
) -> napi::Result<NativeKeepAwakeOutcome> {
    deskfleet_native::keep_awake::set_keep_awake(KeepAwakeRequest {
        system: request.system,
        display: request.display,
    })
    .await
    .map(NativeKeepAwakeOutcome::from)
    .map_err(|error| napi::Error::from_reason(error.to_string()))
}
