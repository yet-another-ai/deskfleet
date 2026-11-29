//! Framed helper requests keep rejected input independent of the pipe lifecycle.

use std::io::{self, Read, Write};

use super::protocol::{self, Reply, Request};
use crate::media::MediaError;

pub(super) enum Failure {
    Desktop(MediaError),
    Transport(io::Error),
}

impl From<MediaError> for Failure {
    fn from(error: MediaError) -> Self {
        Self::Desktop(error)
    }
}

pub(super) fn serve_requests<P: Read + Write>(
    pipe: &mut P,
    mut check_session: impl FnMut(&P) -> io::Result<()>,
    mut execute: impl FnMut(Request, &mut P) -> Result<(), Failure>,
) -> io::Result<()> {
    loop {
        let request: Request = match protocol::read_json(pipe) {
            Ok(request) => request,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe
                ) =>
            {
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        check_session(pipe)?;
        let stop = matches!(request, Request::Stop);
        let input = matches!(request, Request::Input { .. } | Request::RefreshInput);
        match execute(request, pipe) {
            Ok(()) => {}
            Err(Failure::Desktop(error)) => {
                protocol::write_json(
                    pipe,
                    &Reply::Error {
                        message: error.to_string(),
                        encoder: error.fallback_reason() == Some("encoder"),
                    },
                )?;
                // Rejected input has already attempted held-input cleanup. Keep this
                // authenticated helper available for the next event or desktop
                // refresh, including after a transient secure-desktop switch.
                if !input {
                    return Ok(());
                }
            }
            // A failed write may have already emitted metadata or packet bytes.
            // Appending an Error response would corrupt that unfinished frame.
            Err(Failure::Transport(error)) => return Err(error),
        }
        if stop {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests;
