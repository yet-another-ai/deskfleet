//! One frame per ordered, reliable DataChannel message. Addresses are loopback
//! families, never hostnames or arbitrary IP addresses supplied by a peer.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use bytes::{BufMut, Bytes, BytesMut};

use super::{CHUNK_BYTES, error};
use crate::rtc::Result;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ResolvedTarget {
    Single(SocketAddr),
    Localhost { v6: SocketAddr, v4: SocketAddr },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Target {
    family: u8,
    port: u16,
}

impl Target {
    pub(super) fn new(host: &str, port: u16) -> Result<Self> {
        let family = match host {
            "localhost" => 0,
            "127.0.0.1" => 4,
            "::1" => 6,
            _ => return Err(error("target must be localhost, 127.0.0.1, or ::1")),
        };
        if port == 0 {
            return Err(error("target port must be nonzero"));
        }
        Ok(Self { family, port })
    }

    /// Returns literal loopback addresses without DNS resolution.
    pub(super) fn resolve(self) -> ResolvedTarget {
        let v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), self.port);
        let v6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), self.port);
        match self.family {
            4 => ResolvedTarget::Single(v4),
            6 => ResolvedTarget::Single(v6),
            _ => ResolvedTarget::Localhost { v6, v4 },
        }
    }
}

#[derive(Debug)]
pub(super) enum Frame {
    Open(u32, Target),
    Data(u32, Bytes),
    Window(u32, u16),
    Fin(u32),
    Reset(u32),
}

impl Frame {
    pub(super) fn id(&self) -> u32 {
        match self {
            Self::Open(id, _)
            | Self::Data(id, _)
            | Self::Window(id, _)
            | Self::Fin(id)
            | Self::Reset(id) => *id,
        }
    }

    pub(super) fn is_control(&self) -> bool {
        matches!(self, Self::Open(..) | Self::Window(..) | Self::Reset(..))
    }

    pub(super) fn encode(self) -> BytesMut {
        let tag = match &self {
            Self::Open(..) => 1,
            Self::Data(..) => 3,
            Self::Window(..) => 4,
            Self::Fin(..) => 5,
            Self::Reset(..) => 6,
        };
        let size = match &self {
            Self::Open(..) => 8,
            Self::Data(_, data) => 5 + data.len(),
            Self::Window(..) => 7,
            Self::Fin(..) | Self::Reset(..) => 5,
        };
        let mut bytes = BytesMut::with_capacity(size);
        bytes.put_u8(tag);
        bytes.put_u32(self.id());
        match self {
            Self::Open(_, target) => {
                bytes.put_u8(target.family);
                bytes.put_u16(target.port);
            }
            Self::Data(_, data) => bytes.extend_from_slice(&data),
            Self::Window(_, credits) => bytes.put_u16(credits),
            Self::Fin(..) | Self::Reset(..) => {}
        }
        bytes
    }

    pub(super) fn decode(bytes: Bytes, is_string: bool) -> Result<Self> {
        if is_string || bytes.len() < 5 || bytes.len() > CHUNK_BYTES + 5 {
            return Err(error("invalid binary frame size"));
        }
        let id = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
        if id == 0 {
            return Err(error("connection ID must be nonzero"));
        }
        match (bytes[0], bytes.len()) {
            (1, 8) => {
                let port = u16::from_be_bytes([bytes[6], bytes[7]]);
                let host = match bytes[5] {
                    0 => "localhost",
                    4 => "127.0.0.1",
                    6 => "::1",
                    _ => return Err(error("invalid loopback address family")),
                };
                Ok(Self::Open(id, Target::new(host, port)?))
            }
            (3, 6..) => Ok(Self::Data(id, bytes.slice(5..))),
            (4, 7) => {
                let credits = u16::from_be_bytes([bytes[5], bytes[6]]);
                if credits == 0 {
                    return Err(error("window credit must be nonzero"));
                }
                Ok(Self::Window(id, credits))
            }
            (5, 5) => Ok(Self::Fin(id)),
            (6, 5) => Ok(Self::Reset(id)),
            _ => Err(error("invalid frame type or length")),
        }
    }
}
