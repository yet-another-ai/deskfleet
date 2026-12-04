use crate::rtc::native_error;
use deskfleet_native::credential_pipe::CredentialPipe;
use napi::Result;
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi]
pub struct NativeCredentialPipe(CredentialPipe);

#[napi]
pub async fn create_credential_pipe(name: String, first: bool) -> Result<NativeCredentialPipe> {
    CredentialPipe::create(&name, first)
        .map(NativeCredentialPipe)
        .map_err(native_error)
}

#[napi]
impl NativeCredentialPipe {
    #[napi]
    pub async fn connect(&self) -> Result<()> {
        self.0.connect().await.map_err(native_error)
    }
    #[napi]
    pub async fn read(&self) -> Result<Buffer> {
        self.0.read().await.map(Buffer::from).map_err(native_error)
    }
    #[napi]
    pub async fn write(&self, bytes: Buffer) -> Result<()> {
        self.0.write(&bytes).await.map_err(native_error)
    }
    #[napi]
    pub fn close(&self) {
        self.0.close();
    }
}

#[napi]
pub fn windows_askpass_launcher() -> Result<Buffer> {
    Ok(deskfleet_native::credential_pipe::windows_launcher()
        .map_err(native_error)?
        .to_vec()
        .into())
}
