//! Transfer ZPixmap frames over a single private MIT-SHM 1.2 segment.
use std::fs::File;

use memmap2::{MmapOptions, MmapRaw};
use x11rb::connection::Connection;
use x11rb::protocol::shm::{ConnectionExt as _, SegWrapper};
use x11rb::protocol::xproto::ImageFormat;
use x11rb::rust_connection::RustConnection;

use crate::{Error, Result, Source, pixels, platform};

pub(crate) struct SharedImage<'a> {
    segment: SegWrapper<&'a RustConnection>,
    map: MmapRaw,
}

impl<'a> SharedImage<'a> {
    pub(crate) fn new(
        connection: &'a RustConnection,
        source: &Source,
        format: pixels::Format,
    ) -> Result<Self> {
        let version = connection
            .shm_query_version()
            .map_err(platform)?
            .reply()
            .map_err(platform)?;
        if (version.major_version, version.minor_version) < (1, 2) {
            return Err(Error::Unavailable(
                "X11 shared image fds require MIT-SHM 1.2".into(),
            ));
        }
        let size = format
            .stride(source.width)?
            .checked_mul(source.height as usize)
            .and_then(|size| u32::try_from(size).ok())
            .ok_or_else(|| Error::Unavailable("X11 shared image is too large".into()))?;
        let id = connection.generate_id().map_err(platform)?;
        let allocation = connection
            .shm_create_segment(id, size, false)
            .map_err(platform)?
            .reply()
            .map_err(platform)?;
        let segment = SegWrapper::for_seg(connection, id);
        let file = File::from(allocation.shm_fd);
        if file.metadata().map_err(platform)?.len() < u64::from(size) {
            return Err(Error::Platform("truncated X11 shared segment".into()));
        }
        let map = MmapOptions::new()
            .len(size as usize)
            .map_raw_read_only(&file)
            .map_err(platform)?;
        Ok(Self { segment, map })
    }

    pub(crate) fn read(&mut self, connection: &RustConnection, source: &Source) -> Result<&[u8]> {
        let reply = connection
            .shm_get_image(
                source.root,
                source.x,
                source.y,
                source.width as u16,
                source.height as u16,
                u32::MAX,
                ImageFormat::Z_PIXMAP.into(),
                self.segment.seg(),
                0,
            )
            .map_err(platform)?
            .reply()
            .map_err(platform)?;
        if reply.size as usize != self.map.len() {
            return Err(Error::Platform("unexpected X11 shared image size".into()));
        }
        // SAFETY: the local X server owns the fixed-size segment and completes
        // its write before replying. Only this producer requests writes. The
        // mutable borrow prevents the next request until this slice expires.
        #[allow(unsafe_code)]
        Ok(unsafe { std::slice::from_raw_parts(self.map.as_ptr(), self.map.len()) })
    }
}
