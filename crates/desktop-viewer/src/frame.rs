//! The window owns the destination GPU. Queued textures belong to that device
//! and remain alive until the renderer has submitted its last use of them.
use std::sync::Arc;
use std::time::Instant;

use parking_lot::{Mutex, MutexGuard};

use crate::queue::FrameQueue;
use crate::stream_stats::Submissions;

pub(crate) enum FramePixels {
    Rgba(Vec<u8>),
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    Bgra(Vec<u8>),
    Wgpu {
        planes: Box<[wgpu::Texture; 3]>,
        device: wgpu::Device,
    },
}

pub(crate) struct Frame {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) pixels: FramePixels,
    pub(crate) ready_at: Instant,
}

pub(crate) struct GpuTarget {
    device: wgpu::Device,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    queue: wgpu::Queue,
}

impl GpuTarget {
    pub(crate) fn new(device: wgpu::Device, queue: wgpu::Queue) -> Self {
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let _ = queue;
        Self {
            device,
            #[cfg(any(target_os = "linux", target_os = "android"))]
            queue,
        }
    }

    pub(crate) fn codec_device(&self) -> Result<pyrowave::Device, pyrowave::PyroWaveError> {
        pyrowave::Device::for_renderer(&self.device)
    }

    pub(crate) fn decode(
        &self,
        decoder: &mut pyrowave::PyroWaveDecoder,
    ) -> Result<FramePixels, crate::Error> {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        let planes = decoder.decode_metal_frame()?.import_wgpu(&self.device)?;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let planes = decoder
            .decode_vulkan_frame()?
            .import_wgpu(&self.device, &self.queue)?;
        #[cfg(target_os = "windows")]
        let planes = decoder.decode_dx12_frame(&self.device)?;
        Ok(FramePixels::Wgpu {
            device: self.device.clone(),
            planes: Box::new(planes),
        })
    }
}

#[derive(Default)]
pub(crate) struct FrameStore {
    queue: Mutex<FrameQueue<Frame>>,
    target: Mutex<Option<Arc<GpuTarget>>>,
    pub(crate) submissions: Mutex<Submissions>,
}

impl FrameStore {
    pub(crate) fn lock(&self) -> MutexGuard<'_, FrameQueue<Frame>> {
        self.queue.lock()
    }

    pub(crate) fn submitted(&self, ready_at: Instant) {
        self.submissions.lock().record(ready_at, Instant::now());
    }

    pub(crate) fn set_gpu_target(&self, target: Option<GpuTarget>) {
        *self.target.lock() = target.map(Arc::new);
    }

    pub(crate) fn gpu_target(&self) -> Option<Arc<GpuTarget>> {
        self.target.lock().clone()
    }
}

#[cfg(all(
    test,
    any(target_os = "windows", target_os = "macos", target_os = "ios")
))]
impl Frame {
    pub(crate) fn test_rgba(&self) -> &[u8] {
        match &self.pixels {
            FramePixels::Rgba(bytes) => bytes,
            _ => panic!("platform decoder must emit RGBA"),
        }
    }
}
