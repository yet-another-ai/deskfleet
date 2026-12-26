//! The window owns the destination GPU. Queued textures belong to that device
//! and remain alive until the renderer has submitted its last use of them.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use parking_lot::{Mutex, MutexGuard};

use crate::queue::FrameQueue;
use crate::stream_stats::Submissions;
use crate::yuv_pipeline::YuvPlanes;

#[cfg(any(
    target_os = "windows",
    target_os = "android",
    target_env = "ohos",
    test
))]
#[path = "yuv420.rs"]
pub(crate) mod yuv420;

pub(crate) enum FramePixels {
    #[cfg(any(target_os = "android", target_env = "ohos"))]
    Rgba(Vec<u8>),
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    Bgra(Vec<u8>),
    Wgpu {
        planes: Box<YuvPlanes>,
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
    #[cfg(any(
        target_os = "linux",
        target_os = "android",
        target_os = "windows",
        test
    ))]
    queue: wgpu::Queue,
}

impl GpuTarget {
    pub(crate) fn new(device: wgpu::Device, queue: wgpu::Queue) -> Self {
        #[cfg(not(any(
            target_os = "linux",
            target_os = "android",
            target_os = "windows",
            test
        )))]
        let _ = queue;
        Self {
            device,
            #[cfg(any(
                target_os = "linux",
                target_os = "android",
                target_os = "windows",
                test
            ))]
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
            planes: Box::new(YuvPlanes::pyrowave(planes)),
        })
    }
}

pub(crate) struct FrameStore {
    queue: Mutex<FrameQueue<Frame>>,
    target: Mutex<Option<Arc<GpuTarget>>>,
    pub(crate) submissions: Mutex<Submissions>,
    surface_attached: AtomicBool,
    user_audio_muted: AtomicBool,
    effective_audio_mute: Arc<AtomicBool>,
}

impl Default for FrameStore {
    fn default() -> Self {
        Self {
            queue: Mutex::new(FrameQueue::default()),
            target: Mutex::new(None),
            submissions: Mutex::new(Submissions::default()),
            surface_attached: AtomicBool::new(true),
            user_audio_muted: AtomicBool::new(false),
            effective_audio_mute: Arc::new(AtomicBool::new(false)),
        }
    }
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

    fn sync_audio_mute(&self) {
        let muted = self.user_audio_muted.load(Ordering::Relaxed)
            || !self.surface_attached.load(Ordering::Relaxed);
        self.effective_audio_mute.store(muted, Ordering::Relaxed);
    }

    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    pub(crate) fn set_surface_attached(&self, attached: bool) {
        self.surface_attached.store(attached, Ordering::Relaxed);
        self.sync_audio_mute();
    }

    pub(crate) fn is_surface_attached(&self) -> bool {
        self.surface_attached.load(Ordering::Relaxed)
    }

    pub(crate) fn set_user_audio_muted(&self, muted: bool) {
        self.user_audio_muted.store(muted, Ordering::Relaxed);
        self.sync_audio_mute();
    }

    pub(crate) fn audio_mute(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.effective_audio_mute)
    }
}

#[cfg(all(
    test,
    any(target_os = "windows", target_os = "macos", target_os = "ios")
))]
impl Frame {
    pub(crate) fn test_rgba(&self) -> Vec<u8> {
        match &self.pixels {
            FramePixels::Bgra(bytes) => {
                let mut rgba = bytes.clone();
                for pixel in rgba.as_chunks_mut::<4>().0 {
                    pixel.swap(0, 2);
                }
                rgba
            }
            _ => panic!("expected a packed frame without a GPU target"),
        }
    }
}
