//! One Windows askpass connection. Closing it also cancels outstanding I/O.
use std::io;
use std::sync::Arc;
use tokio::sync::watch;

#[cfg(windows)]
type Pipe = tokio::net::windows::named_pipe::NamedPipeServer;
#[cfg(not(windows))]
type Pipe = ();

pub struct CredentialPipe(watch::Sender<Option<Arc<Pipe>>>);

impl CredentialPipe {
    #[cfg(windows)]
    #[allow(unsafe_code)]
    pub fn create(name: &str, first: bool) -> io::Result<Self> {
        use std::os::windows::io::IntoRawHandle;
        let handle = deskfleet_windows_desktop::current_user_pipe(name, first)?;
        // SAFETY: Creation supplied an owned, overlapped pipe. Tokio takes ownership.
        let pipe = unsafe { Pipe::from_raw_handle(handle.into_raw_handle()) }?;
        Ok(Self(watch::channel(Some(Arc::new(pipe))).0))
    }

    #[cfg(not(windows))]
    pub fn create(_: &str, _: bool) -> io::Result<Self> {
        Err(io::ErrorKind::Unsupported.into())
    }

    pub fn close(&self) {
        self.0.send_replace(None);
    }

    #[cfg(windows)]
    async fn with_pipe<T>(
        &self,
        action: impl AsyncFnOnce(&Pipe) -> io::Result<T>,
    ) -> io::Result<T> {
        let mut state = self.0.subscribe();
        let pipe = state
            .borrow_and_update()
            .clone()
            .ok_or(io::ErrorKind::BrokenPipe)?;
        tokio::select! {
            result = action(&pipe) => result,
            _ = state.changed() => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    #[cfg(windows)]
    pub async fn connect(&self) -> io::Result<()> {
        self.with_pipe(async |pipe| pipe.connect().await).await
    }

    #[cfg(windows)]
    pub async fn read(&self) -> io::Result<Vec<u8>> {
        self.with_pipe(async |pipe| {
            let mut bytes = vec![0; 8192];
            loop {
                pipe.readable().await?;
                match pipe.try_read(&mut bytes) {
                    Ok(n) => {
                        bytes.truncate(n);
                        return Ok(bytes);
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                    Err(e) => return Err(e),
                }
            }
        })
        .await
    }

    #[cfg(windows)]
    pub async fn write(&self, mut bytes: &[u8]) -> io::Result<()> {
        self.with_pipe(async |pipe| {
            while !bytes.is_empty() {
                pipe.writable().await?;
                match pipe.try_write(bytes) {
                    Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                    Ok(n) => bytes = &bytes[n..],
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                    Err(e) => return Err(e),
                }
            }
            Ok(())
        })
        .await
    }

    #[cfg(not(windows))]
    pub async fn connect(&self) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }
    #[cfg(not(windows))]
    pub async fn read(&self) -> io::Result<Vec<u8>> {
        Err(io::ErrorKind::Unsupported.into())
    }
    #[cfg(not(windows))]
    pub async fn write(&self, _: &[u8]) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

pub fn windows_launcher() -> io::Result<&'static [u8]> {
    #[cfg(windows)]
    return Ok(include_bytes!(concat!(env!("OUT_DIR"), "/askpass.exe")));
    #[cfg(not(windows))]
    Err(io::ErrorKind::Unsupported.into())
}
