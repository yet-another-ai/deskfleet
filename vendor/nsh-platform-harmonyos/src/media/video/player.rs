//! Every source owns a player and immutable callback generation on this worker.
use std::{
    ffi::{CStr, CString, c_void},
    os::fd::AsFd,
    ptr::NonNull,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI32, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use nsh_core::{EventKind, EventPayload, PayloadValue, VideoProps};
use nsh_engine::EngineControl;
use ohos_avplayer_binding::{self as av, AvPlayer, InfoField, InfoRef};
use ohos_native_window_binding::NativeWindow;

use super::{
    SharedMailbox, UiState,
    mailbox::WindowChange,
    seek::{clamp_initial_seek, is_seekable, reported_duration_secs},
    source::SourceFile,
};
use crate::{
    app::{
        runtime::{Dispatcher, Message},
        session::Services,
    },
    render::node::{Node, Result},
    services::assets::StreamAssets,
};

type LoadedSource = (Option<SourceFile>, Option<CString>);

struct Callbacks {
    sender: mpsc::Sender<Notice>,
    epoch: u64,
    generation: u64,
    position_queued: AtomicBool,
    latest_position_ms: AtomicI32,
    mailbox: SharedMailbox,
}
struct Notice {
    epoch: u64,
    generation: u64,
    kind: NoticeKind,
}
enum NoticeKind {
    SourceLoaded(std::result::Result<LoadedSource, String>),
    State(i32),
    FirstFrame,
    LiveStream,
    DurationUpdate,
    Position,
    Seek(Option<i32>),
    End,
    Buffer(i32),
    Error(String),
}
struct Playback {
    player: AvPlayer,
    _callbacks: Box<Callbacks>,
    _window: NativeWindow,
    // Surface replacement is not a buffer-retirement barrier. Keep the old
    // window references with the player until synchronous close succeeds.
    _retired_windows: Vec<NativeWindow>,
    _source: Option<SourceFile>,
    generation: u64,
    initialized: bool,
    prepared: bool,
    live: bool,
    applied_looping: bool,
    applied_rate: f32,
    seeking: bool,
    audio_session: nsh_core::AudioSession,
}
pub(super) struct Worker {
    host: Arc<Services>,
    route: Arc<Dispatcher>,
    control: EngineControl,
    node: u32,
    token: u64,
    assets: Arc<dyn StreamAssets>,
    access: Arc<nsh_engine::Access>,
    media_files: Arc<nsh_core::access::MediaFiles>,
    agent: ureq::Agent,
    mailbox: SharedMailbox,
    epoch: u64,
    props: Option<VideoProps>,
    paused: bool,
    ended: bool,
    replaying: bool,
    pending_seek: Option<i32>,
    loading_cancel: Option<Arc<AtomicBool>>,
    loaded_source: Option<(u64, Option<SourceFile>, Option<CString>)>,
    window: Option<NativeWindow>,
    playback: Option<Playback>,
    generation: u64,
    ui_ready: bool,
    failed: bool,
    notice_send: mpsc::Sender<Notice>,
    notices: mpsc::Receiver<Notice>,
    ui: UiState,
    last_progress: Instant,
    progress_failed: bool,
}
impl Worker {
    pub(super) fn new(owner: &Node, token: u64, mailbox: SharedMailbox) -> Result<Self> {
        let route = owner
            .dispatcher
            .upgrade()
            .ok_or_else(|| napi_ohos::Error::from_reason("Video UI dispatcher is closed"))?;
        let (notice_send, notices) = mpsc::channel();
        Ok(Self {
            host: owner.host.clone(),
            route,
            control: owner.control.clone(),
            node: owner.id,
            token,
            assets: owner.assets.clone(),
            access: owner.access.clone(),
            media_files: owner.media_files.clone(),
            agent: ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(0)
                .max_redirects_will_error(false)
                .timeout_connect(Some(Duration::from_secs(30)))
                .timeout_recv_response(Some(Duration::from_secs(60)))
                .build()
                .into(),
            mailbox,
            epoch: 0,
            props: None,
            paused: true,
            ended: false,
            replaying: false,
            pending_seek: None,
            loading_cancel: None,
            loaded_source: None,
            window: None,
            playback: None,
            generation: 0,
            ui_ready: owner.host.check().is_ok(),
            failed: false,
            notice_send,
            notices,
            ui: UiState::default(),
            last_progress: Instant::now(),
            progress_failed: false,
        })
    }
    fn live(&self) -> bool {
        self.mailbox.is_active() && self.route.live.load(Ordering::Acquire)
    }
    fn load_live(&self) -> bool {
        self.live() && self.ui_ready && self.epoch == self.mailbox.current_epoch()
    }
    fn cancel_loading(&mut self) {
        if let Some(cancel) = self.loading_cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        self.loaded_source = None;
    }
    pub(super) fn run(mut self) {
        while self.live() && !self.failed {
            self.drain_notices();
            if !self.live() || self.failed {
                break;
            }
            let batch = self.mailbox.wait_and_take(self.next_progress_wait());
            if batch.closed || !self.live() {
                break;
            }
            if !batch.is_empty()
                && let Err(error) = self.apply_batch(batch)
                && self.load_live()
            {
                self.error(error);
            }
            self.drain_notices();
            if self.load_live()
                && let Err(error) = self.progress(false)
            {
                self.error(error);
            }
        }
        self.cancel_loading();
        if self.retire_player() && !self.failed {
            // This strong dispatcher remains alive through queued UI acknowledgement,
            // which State handles even after its engine has stopped.
            self.route.send(Message::VideoRetired(self.token));
        }
    }
    fn drain_notices(&mut self) {
        while let Ok(notice) = self.notices.try_recv() {
            if !self.live() || self.failed {
                break;
            }
            if matches!(notice.kind, NoticeKind::Position)
                && let Some(playback) = self
                    .playback
                    .as_ref()
                    .filter(|p| p.generation == notice.generation)
            {
                playback
                    ._callbacks
                    .position_queued
                    .store(false, Ordering::Release);
            }
            if !self.accepts(&notice) {
                continue;
            }
            if let Err(error) = self.notice(notice.kind)
                && self.load_live()
            {
                self.error(error);
            }
        }
    }
    fn accepts(&self, notice: &Notice) -> bool {
        if !self.load_live() || notice.epoch != self.epoch {
            return false;
        }
        if matches!(notice.kind, NoticeKind::SourceLoaded(_)) {
            return true;
        }
        self.playback
            .as_ref()
            .is_some_and(|player| player.generation == notice.generation)
    }
    fn apply_batch(
        &mut self,
        batch: super::mailbox::ControlBatch<NativeWindow>,
    ) -> std::result::Result<(), String> {
        if batch.context_retired {
            self.set_context(false)?;
        }
        if let Some(window) = batch.window {
            match window {
                WindowChange::Set(next) => self.set_window(next)?,
                WindowChange::GoneIfRaw(raw) => self.window_gone(raw),
            }
        }
        if let Some(ready) = batch.context_ready
            && (ready || !batch.context_retired)
        {
            self.set_context(ready)?;
        }
        if let Some((props, epoch)) = batch.config {
            self.configure(props, epoch)?;
        }
        for _ in 0..batch.toggles {
            self.toggle()?;
        }
        if let Some(seconds) = batch.seek {
            self.seek(seconds)?;
        }
        Ok(())
    }
    fn configure(&mut self, props: Box<VideoProps>, epoch: u64) -> std::result::Result<(), String> {
        if epoch != self.mailbox.current_epoch() {
            return Ok(());
        }
        let changed = self
            .props
            .as_ref()
            .is_none_or(|old| old.source != props.source)
            || self.epoch != epoch;
        if changed {
            self.cancel_loading();
            self.pending_seek = None;
            self.ended = false;
            self.replaying = false;
        }
        self.epoch = epoch;
        validate_props(&props)?;
        if self
            .props
            .as_ref()
            .is_none_or(|old| old.paused != props.paused)
            || changed
        {
            if self.paused && !props.paused {
                self.ended = false;
            }
            self.paused = props.paused;
        }
        self.props = Some(*props);
        if changed || (self.playback.is_none() && self.loading_cancel.is_none()) {
            self.load()?;
        } else {
            self.apply()?;
        }
        Ok(())
    }
    fn set_context(&mut self, ready: bool) -> std::result::Result<(), String> {
        self.ui_ready = ready;
        if !ready {
            self.cancel_loading();
            self.replaying = false;
            if !self.retire_player() {
                return Err("Video context retirement failed".into());
            }
            self.window = None;
            self.ui.playing = false;
            self.publish_ui();
        } else if self.playback.is_none() {
            self.load()?;
        } else {
            self.apply()?;
        }
        Ok(())
    }
    fn set_window(&mut self, window: Option<NativeWindow>) -> std::result::Result<(), String> {
        let same = self.window.as_ref().map(|w| w.raw()) == window.as_ref().map(|w| w.raw());
        if same {
            return Ok(());
        }
        self.window = window;
        if self.playback.is_none() {
            self.load()?;
        } else {
            self.bind_window()?;
        }
        Ok(())
    }
    fn window_gone(&mut self, raw: usize) {
        if self
            .window
            .as_ref()
            .is_some_and(|window| window.raw() as usize == raw)
        {
            // Reparenting may recreate the XComponent's surface. The
            // same player keeps its position and paused/playing state
            // while waiting for the replacement window.
            self.window = None;
        }
    }
    fn seek(&mut self, seconds: f64) -> std::result::Result<(), String> {
        let milliseconds = seek_time(seconds)?;
        if let Some(playback) = self.playback.as_mut().filter(|p| p.prepared) {
            let raw_duration = playback.player.duration().map_err(|e| e.to_string())?;
            if !is_seekable(playback.live, raw_duration) {
                return Ok(());
            }
            self.pending_seek = None;
            let was_ended = std::mem::replace(&mut self.ended, false);
            playback
                .player
                .seek(milliseconds, av::SeekMode::Closest)
                .map_err(|e| e.to_string())?;
            playback.seeking = true;
            if was_ended {
                self.apply()?;
            }
        } else {
            self.ended = false;
            self.pending_seek = Some(milliseconds);
            self.ui.time = milliseconds;
            self.publish_ui();
        }
        Ok(())
    }
    fn toggle(&mut self) -> std::result::Result<(), String> {
        // What the user means is the opposite of what they see: the
        // player's own state, not the glyph's last update.
        let playing = self
            .playback
            .as_mut()
            .filter(|playback| playback.prepared)
            .and_then(|playback| playback.player.state().ok())
            .map_or(self.ui.playing, |state| state == av::STATE_PLAYING);
        self.paused = playing;
        if !self.paused {
            self.ended = false;
        }
        self.apply()
    }
    fn bind_window(&mut self) -> std::result::Result<(), String> {
        let Some(window) = self.window.as_ref() else {
            return Ok(());
        };
        let Some(playback) = self.playback.as_mut() else {
            return Ok(());
        };
        if playback._window.raw() == window.raw() || (playback.initialized && !playback.prepared) {
            // SetVideoSurface cannot run during Prepare. Its prepared notice
            // applies the latest window before starting playback.
            return Ok(());
        }
        let raw = NonNull::new(window.raw().cast()).ok_or("Video window is null")?;
        // SAFETY: this worker owns the window reference; the complete UI owner
        // survives until player release acknowledgement, including reparenting.
        let window = unsafe { NativeWindow::retain_from_ptr(raw) }.map_err(|e| e.to_string())?;
        if playback.initialized {
            // SAFETY: both windows remain retained until synchronous close;
            // surface switching and player operations run only on this worker.
            if let Err(error) = unsafe { playback.player.set_video_surface(raw) } {
                playback._retired_windows.push(window);
                return Err(error.to_string());
            }
            playback
                ._retired_windows
                .push(std::mem::replace(&mut playback._window, window));
        } else {
            playback._window = window;
        }
        self.progress_failed = false;
        Ok(())
    }
    fn load(&mut self) -> std::result::Result<(), String> {
        if !self.retire_player() {
            return Err("Video player retirement failed; retaining native owners".into());
        }
        if !self.load_live() || self.window.is_none() {
            return Ok(());
        }
        let Some(source) = self.props.as_ref().and_then(|props| props.source.clone()) else {
            self.cancel_loading();
            self.replaying = false;
            self.pending_seek = None;
            self.ui = UiState::default();
            self.publish_ui();
            return Ok(());
        };
        if let Some((epoch, file, url)) = self.loaded_source.take()
            && epoch == self.epoch
        {
            return self.start_playback(file, url);
        }
        if self.loading_cancel.is_some() {
            return Ok(());
        }
        let permit = self.host.reserve_load().map_err(|e| e.to_string())?;
        if !self.replaying {
            self.control
                .dispatch_event(self.node, EventKind::LoadStart, EventPayload::None);
        }
        self.ui = UiState {
            time: self.pending_seek.unwrap_or(0),
            ..UiState::default()
        };
        self.publish_ui();

        let cancel = Arc::new(AtomicBool::new(false));
        self.loading_cancel = Some(cancel.clone());
        let host = self.host.clone();
        let assets = self.assets.clone();
        let access = self.access.clone();
        let media_files = self.media_files.clone();
        let agent = self.agent.clone();
        let mailbox = self.mailbox.clone();
        let route = self.route.clone();
        let sender = self.notice_send.clone();
        let epoch = self.epoch;
        if let Err(error) = crate::services::executor::Executor::stream(move || {
            let _permit = permit;
            let is_live = || {
                !cancel.load(Ordering::Acquire)
                    && mailbox.is_active()
                    && route.live.load(Ordering::Acquire)
                    && mailbox.current_epoch() == epoch
            };
            let result = read_source_task(
                &host,
                assets.as_ref(),
                &access,
                &media_files,
                &agent,
                &source,
                is_live,
            );
            if !cancel.load(Ordering::Acquire) {
                let _ = sender.send(Notice {
                    epoch,
                    generation: 0,
                    kind: NoticeKind::SourceLoaded(result),
                });
                mailbox.wake();
            }
        }) {
            self.loading_cancel = None;
            return Err(error);
        }
        Ok(())
    }
    fn start_playback(
        &mut self,
        file: Option<SourceFile>,
        url: Option<CString>,
    ) -> std::result::Result<(), String> {
        if !self.load_live() {
            return Ok(());
        }
        let Some(window) = self.window.as_ref() else {
            self.loaded_source = Some((self.epoch, file, url));
            return Ok(());
        };
        let player = AvPlayer::new().map_err(|e| e.to_string())?;
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or("Video player generation exhausted")?;
        let mut callbacks = Box::new(Callbacks {
            sender: self.notice_send.clone(),
            epoch: self.epoch,
            generation: self.generation,
            position_queued: AtomicBool::new(false),
            latest_position_ms: AtomicI32::new(-1),
            mailbox: self.mailbox.clone(),
        });
        let userdata = std::ptr::from_mut(callbacks.as_mut()).cast::<c_void>();
        let raw = NonNull::new(window.raw().cast()).ok_or("Video window is null")?;
        // SAFETY: this worker already owns a live reference, and the UI producer
        // remains retained until successful player release and its UI ack.
        let window = unsafe { NativeWindow::retain_from_ptr(raw) }.map_err(|e| e.to_string())?;
        let mut playback = Playback {
            player,
            _callbacks: callbacks,
            _window: window,
            _retired_windows: Vec::new(),
            _source: file,
            generation: self.generation,
            initialized: false,
            prepared: false,
            live: false,
            applied_looping: false,
            applied_rate: 1.0,
            seeking: false,
            audio_session: self
                .props
                .as_ref()
                .map_or_default(|props| props.audio_session),
        };
        let configured = (|| {
            // SAFETY: immutable callback generation and Box storage survive until
            // successful explicit clear; callbacks only copy metadata and enqueue.
            unsafe { playback.player.set_info_callback(Some(info), userdata) }
                .map_err(|e| e.to_string())?;
            // SAFETY: same stable synchronized callback owner as info registration.
            unsafe { playback.player.set_error_callback(Some(error), userdata) }
                .map_err(|e| e.to_string())?;
            if let Some(url) = &url {
                playback.player.set_url(url).map_err(|e| e.to_string())?;
            } else if let Some(source) = &playback._source {
                let size =
                    i64::try_from(source.file().metadata().map_err(|e| e.to_string())?.len())
                        .map_err(|_| "Video source is too large")?;
                playback
                    .player
                    .set_fd(source.file().as_fd(), 0, size)
                    .map_err(|e| e.to_string())?;
            }
            if matches!(playback.player.state(), Ok(av::STATE_INITIALIZED)) {
                Self::initialize_playback(&mut playback)?;
            }
            Ok(())
        })();
        self.ended = false;
        self.playback = Some(playback);
        if let Err(error) = configured {
            self.replaying = false;
            self.retire_player();
            return Err(error);
        }
        self.ui = UiState {
            time: self.pending_seek.unwrap_or(0),
            ..UiState::default()
        };
        self.publish_ui();
        Ok(())
    }
    fn initialize_playback(playback: &mut Playback) -> std::result::Result<(), String> {
        if playback.initialized {
            return Ok(());
        }
        playback.initialized = true;
        apply_audio_session(&mut playback.player, playback.audio_session);
        // SAFETY: playback owns its window reference and UI retains the producer
        // through successful synchronous close; release runs on this worker.
        unsafe {
            playback
                .player
                .set_video_surface(NonNull::new(playback._window.raw().cast()).unwrap())
        }
        .map_err(|e| e.to_string())?;
        playback.player.prepare().map_err(|e| e.to_string())
    }
    fn apply(&mut self) -> std::result::Result<(), String> {
        self.progress_failed = false;
        let Some(props) = self.props.as_ref() else {
            return Ok(());
        };
        let Some(playback) = self.playback.as_mut().filter(|p| p.prepared) else {
            return Ok(());
        };
        if playback.audio_session != props.audio_session {
            playback.audio_session = props.audio_session;
            apply_audio_session(&mut playback.player, playback.audio_session);
        }
        playback
            .player
            .volume(
                if props.muted { 0.0 } else { props.volume },
                if props.muted { 0.0 } else { props.volume },
            )
            .map_err(|e| e.to_string())?;
        let raw_duration = playback.player.duration().unwrap_or(0);
        let seekable = is_seekable(playback.live, raw_duration);
        if seekable {
            playback
                .player
                .looping(props.repeat)
                .map_err(|e| e.to_string())?;
            playback.applied_looping = props.repeat;
            if props.rate > 0.0 {
                let rate = props.rate.clamp(0.125, 4.0);
                if (rate - playback.applied_rate).abs() > 1e-4 {
                    playback
                        .player
                        .playback_rate(rate)
                        .map_err(|e| e.to_string())?;
                    playback.applied_rate = rate;
                }
            }
        }
        let paused = self.paused || self.ended || props.rate == 0.0 || !self.ui_ready;
        let state = playback.player.state().map_err(|e| e.to_string())?;
        if paused {
            if state == av::STATE_PLAYING {
                playback.player.pause().map_err(|e| e.to_string())?;
            }
        } else if state == av::STATE_COMPLETED && !seekable {
            self.replaying = true;
            if let Err(error) = self.load() {
                self.replaying = false;
                return Err(error);
            }
            return Ok(());
        } else if state != av::STATE_PLAYING {
            playback.player.play().map_err(|e| e.to_string())?;
        }
        self.ui.playing = !paused;
        self.publish_ui();
        Ok(())
    }
    fn notice(&mut self, notice: NoticeKind) -> std::result::Result<(), String> {
        if matches!(notice, NoticeKind::State(_)) {
            self.progress_failed = false;
        }
        match notice {
            NoticeKind::SourceLoaded(result) => {
                self.loading_cancel = None;
                let (file, url) = match result {
                    Ok(loaded) => loaded,
                    Err(error) => {
                        self.replaying = false;
                        return Err(error);
                    }
                };
                self.start_playback(file, url)?;
            }
            NoticeKind::State(state) if state == av::STATE_INITIALIZED as i32 => {
                if let Some(playback) = self.playback.as_mut() {
                    Self::initialize_playback(playback)?;
                }
            }
            NoticeKind::FirstFrame => {
                if !self.ui.first_frame {
                    self.ui.first_frame = true;
                    self.publish_ui();
                }
            }
            NoticeKind::LiveStream => {
                if let Some(playback) = self.playback.as_mut() {
                    playback.live = true;
                }
            }
            NoticeKind::DurationUpdate => {
                if let Some(playback) = self.playback.as_mut().filter(|p| p.prepared) {
                    let seeking = playback.seeking;
                    if let Ok(raw_duration) = playback.player.duration() {
                        let seekable = is_seekable(playback.live, raw_duration);
                        self.ui.duration = if seekable { raw_duration } else { 0 };
                    }
                    self.apply()?;
                    if !seeking {
                        self.progress(true)?;
                    }
                }
            }
            NoticeKind::State(state) if state == av::STATE_PREPARED as i32 => {
                if let Some(playback) = self.playback.as_mut() {
                    playback.prepared = true;
                }
                self.bind_window()?;
                let playback = self.playback.as_mut().unwrap();
                let raw_duration = playback.player.duration().map_err(|e| e.to_string())?;
                let seekable = is_seekable(playback.live, raw_duration);
                self.ui.duration = if seekable { raw_duration } else { 0 };
                (self.ui.width, self.ui.height) =
                    playback.player.video_size().map_err(|e| e.to_string())?;
                let will_pause = self.paused
                    || self.ended
                    || self.props.as_ref().is_some_and(|p| p.rate == 0.0)
                    || !self.ui_ready;
                if let Some(target_ms) = self.pending_seek.take() {
                    if seekable {
                        let clamped = clamp_initial_seek(target_ms, raw_duration, will_pause);
                        self.ui.time = clamped;
                        playback
                            .player
                            .seek(clamped, av::SeekMode::Closest)
                            .map_err(|e| e.to_string())?;
                        playback.seeking = true;
                    } else {
                        self.ui.time = 0;
                    }
                }
                if !std::mem::replace(&mut self.replaying, false) {
                    self.control.dispatch_event(
                        self.node,
                        EventKind::Load,
                        EventPayload::Map(vec![
                            (
                                "duration",
                                PayloadValue::Number(reported_duration_secs(
                                    playback.live,
                                    raw_duration,
                                )),
                            ),
                            ("width", PayloadValue::Number(f64::from(self.ui.width))),
                            ("height", PayloadValue::Number(f64::from(self.ui.height))),
                        ]),
                    );
                }
                self.apply()?;
            }
            NoticeKind::State(state) => {
                self.ui.playing = state == av::STATE_PLAYING as i32;
                self.publish_ui();
            }
            NoticeKind::Position => {
                self.progress(false)?;
            }
            NoticeKind::Seek(pos) => {
                if let Some(playback) = self.playback.as_mut() {
                    playback.seeking = false;
                    if let Some(ms) = pos.filter(|&ms| ms >= 0) {
                        playback
                            ._callbacks
                            .latest_position_ms
                            .store(ms, Ordering::Release);
                    }
                }
                self.progress(true)?;
            }
            NoticeKind::End => {
                if let Some(playback) = self.playback.as_mut() {
                    playback.seeking = false;
                }
                let repeat = self.props.as_ref().is_some_and(|props| props.repeat);
                let native_looping = self.playback.as_ref().is_some_and(|p| p.applied_looping);
                if repeat && !native_looping {
                    self.control
                        .dispatch_event(self.node, EventKind::End, EventPayload::None);
                    self.replaying = true;
                    if let Err(error) = self.load() {
                        self.replaying = false;
                        return Err(error);
                    }
                    return Ok(());
                }
                // With `repeat` on a seekable source, the player starts over and keeps
                // playing: only the last run's end stops it.
                if !repeat {
                    self.ended = true;
                    self.ui.playing = false;
                }
                self.control
                    .dispatch_event(self.node, EventKind::End, EventPayload::None);
                self.publish_ui();
            }
            NoticeKind::Buffer(kind)
                if kind == av::BUFFERING_START as i32 || kind == av::BUFFERING_END as i32 =>
            {
                self.control.dispatch_event(
                    self.node,
                    EventKind::Buffer,
                    EventPayload::Map(vec![(
                        "isBuffering",
                        PayloadValue::Bool(kind == av::BUFFERING_START as i32),
                    )]),
                );
            }
            NoticeKind::Buffer(_) => {}
            NoticeKind::Error(message) => {
                self.replaying = false;
                if let Some(playback) = self.playback.as_mut() {
                    playback.seeking = false;
                }
                self.progress_failed = true;
                return Err(message);
            }
        }
        Ok(())
    }
    fn progress(&mut self, force: bool) -> std::result::Result<(), String> {
        if self.progress_failed && !force {
            return Ok(());
        }
        let Some(playback) = self.playback.as_mut().filter(|p| p.prepared) else {
            return Ok(());
        };
        if playback.seeking {
            return Ok(());
        }
        let interval = self
            .props
            .as_ref()
            .map_or(250.0, |p| p.progress_interval_ms)
            .max(16.0);
        if !force
            && (!self.ui.playing
                || self.last_progress.elapsed()
                    < Duration::try_from_secs_f32(interval / 1000.0)
                        .map_err(|_| "Video progress interval is not representable")?)
        {
            return Ok(());
        }
        // Advance before querying native state; failures must not leave an expired
        // zero-duration deadline and spin the worker/error stream.
        self.last_progress = Instant::now();
        let current = match playback.player.current_time() {
            Ok(ms) => ms,
            Err(error) => {
                if matches!(
                    playback.player.state(),
                    Ok(av::STATE_PREPARED
                        | av::STATE_PLAYING
                        | av::STATE_PAUSED
                        | av::STATE_COMPLETED)
                ) {
                    return Ok(());
                }
                self.progress_failed = true;
                return Err(error.to_string());
            }
        };
        let mut raw_duration = 0;
        let live = playback.live;
        let queried = (|| -> std::result::Result<(), String> {
            self.ui.time = if current >= 0 {
                current
            } else {
                playback
                    ._callbacks
                    .latest_position_ms
                    .load(Ordering::Acquire)
                    .max(0)
            };
            raw_duration = playback.player.duration().map_err(|e| e.to_string())?;
            self.ui.duration = if is_seekable(live, raw_duration) {
                raw_duration
            } else {
                0
            };
            (self.ui.width, self.ui.height) =
                playback.player.video_size().map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(error) = queried {
            self.progress_failed = true;
            return Err(error);
        }
        self.control.dispatch_event(
            self.node,
            EventKind::Progress,
            EventPayload::Map(vec![
                (
                    "currentTime",
                    PayloadValue::Number(f64::from(self.ui.time) / 1000.0),
                ),
                (
                    "duration",
                    PayloadValue::Number(reported_duration_secs(live, raw_duration)),
                ),
            ]),
        );
        self.publish_ui();
        Ok(())
    }
    fn next_progress_wait(&self) -> Duration {
        progress_wait(
            self.load_live(),
            self.playback
                .as_ref()
                .is_some_and(|p| p.prepared && !p.seeking),
            self.ui.playing,
            self.progress_failed,
            self.props
                .as_ref()
                .map_or(250.0, |p| p.progress_interval_ms),
            self.last_progress.elapsed(),
        )
    }
    fn publish_ui(&self) {
        self.route.send(Message::VideoUi(self.token, self.ui));
    }
    fn retire_player(&mut self) -> bool {
        self.ui.playing = false;
        if let Some(mut playback) = self.playback.take()
            && let Err(error) = playback.player.close_sync()
        {
            self.failed = true;
            self.error(format!("{error}; retaining Video native owners"));
            // The failed native release may still hold its producer and userdata.
            // Keep the complete group; absence of an ack also retains the UI owner.
            std::mem::forget(playback);
            return false;
        }
        true
    }
    fn error(&self, message: String) {
        self.control.dispatch_event(
            self.node,
            EventKind::Error,
            EventPayload::Map(vec![("message", PayloadValue::Str(message))]),
        );
    }
}

fn read_source_task(
    host: &Services,
    assets: &dyn StreamAssets,
    access: &nsh_engine::Access,
    media_files: &nsh_core::access::MediaFiles,
    agent: &ureq::Agent,
    source: &str,
    is_live: impl Fn() -> bool,
) -> std::result::Result<LoadedSource, String> {
    if !is_live() {
        return Err("video load was cancelled".into());
    }
    let resolved = access
        .media_url(source, None, Some(media_files))
        .ok_or_else(|| "video source is not granted by capabilities".to_owned())?;
    let source = resolved.as_ref();
    if let Some(path) = nsh_core::access::file_url_path(source)
        .or_else(|| (source.starts_with('/') && !source.starts_with("//")).then(|| source.into()))
    {
        if !path.is_absolute() {
            return Err("local video URL must have an absolute path".into());
        }
        return SourceFile::open(&path)
            .map(|file| (Some(file), None))
            .map_err(|e| e.to_string());
    }
    if source.starts_with("asset:/") {
        if let Some(file) = assets.open_file(source) {
            let file = file?;
            return SourceFile::from_file(file, std::path::PathBuf::new())
                .map(|file| (Some(file), None))
                .map_err(|e| e.to_string());
        }
        let directory = host.video_cache_directory().map_err(|e| e.to_string())?;
        let reader = assets.reader(source)?;
        return SourceFile::copy(&directory, reader, &is_live)
            .map(|file| (Some(file), None))
            .map_err(|e| e.to_string());
    }
    if !source.starts_with("https://") && !source.starts_with("http://") {
        return Err("videos require asset:/, file:// or HTTP(S) URLs".into());
    }
    // Native streaming can follow redirects and HLS segment URLs. Restricted
    // capabilities retain Rust-checked redirects and a streaming disk cache.
    if access.is_unrestricted() {
        return CString::new(source)
            .map(|url| (None, Some(url)))
            .map_err(|e| e.to_string());
    }
    let proxy = crate::services::net::SystemProxy::read().map_err(|e| e.to_string())?;
    let mut url = source.to_owned();
    for hop in 0..=20 {
        if !is_live() {
            return Err("video load was cancelled".into());
        }
        let mut response = agent
            .get(&url)
            .config()
            .proxy(proxy.for_url(&url))
            .build()
            .call()
            .map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308)
            && let Some(location) = response.headers().get("location")
        {
            if hop == 20 {
                return Err("too many video redirects".into());
            }
            url = access.media_redirect(&url, location.to_str().map_err(|e| e.to_string())?)?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(format!("video HTTP status {status}"));
        }
        let directory = host.video_cache_directory().map_err(|e| e.to_string())?;
        const MAX_RESTRICTED_VIDEO_BYTES: u64 = 256 << 20;
        let reader = response
            .body_mut()
            .with_config()
            .limit(MAX_RESTRICTED_VIDEO_BYTES)
            .reader();
        return SourceFile::copy(&directory, reader, &is_live)
            .map(|file| (Some(file), None))
            .map_err(|e| e.to_string());
    }
    Err("no video response".into())
}
fn apply_audio_session(player: &mut AvPlayer, session: nsh_core::AudioSession) {
    let interrupt = match session {
        nsh_core::AudioSession::Playback => av::AudioInterruptMode::Independent,
        nsh_core::AudioSession::Default | nsh_core::AudioSession::MixWithOthers => {
            av::AudioInterruptMode::Share
        }
    };
    if let Err(error) = player.set_audio_renderer_info(av::AudioStreamUsage::Movie) {
        log::warn!("Video audio renderer info: {error}");
    }
    if let Err(error) = player.set_audio_interrupt_mode(interrupt) {
        log::warn!("Video audio interrupt mode: {error}");
    }
    match ohos_audio_binding::AudioSessionManager::get() {
        Ok(manager) => {
            let result = match session {
                nsh_core::AudioSession::Default => {
                    if manager.is_activated() {
                        manager.deactivate()
                    } else {
                        Ok(())
                    }
                }
                nsh_core::AudioSession::Playback => {
                    manager.activate(ohos_audio_binding::AudioSessionConcurrencyMode::Default)
                }
                nsh_core::AudioSession::MixWithOthers => {
                    manager.activate(ohos_audio_binding::AudioSessionConcurrencyMode::MixWithOthers)
                }
            };
            if let Err(error) = result {
                log::warn!("Video audio session {session:?}: {error}");
            }
        }
        Err(error) => log::warn!("Video AudioSessionManager unavailable: {error}"),
    }
}
fn progress_wait(
    live: bool,
    prepared: bool,
    playing: bool,
    failed: bool,
    interval: f32,
    elapsed: Duration,
) -> Duration {
    if !live || !prepared || !playing || failed {
        return Duration::from_secs(60);
    }
    Duration::try_from_secs_f32(interval.max(16.0) / 1000.0)
        .unwrap_or(Duration::from_secs(60))
        .saturating_sub(elapsed)
}
fn validate_props(props: &VideoProps) -> std::result::Result<(), String> {
    if !props.volume.is_finite()
        || !(0.0..=1.0).contains(&props.volume)
        || !props.rate.is_finite()
        || props.rate < 0.0
        || !props.progress_interval_ms.is_finite()
        || props.progress_interval_ms < 0.0
        || Duration::try_from_secs_f32(props.progress_interval_ms.max(16.0) / 1000.0).is_err()
    {
        return Err("Invalid API20 video settings".into());
    }
    Ok(())
}
fn seek_time(seconds: f64) -> std::result::Result<i32, String> {
    let value = seconds * 1000.0;
    if !value.is_finite() || value < 0.0 || value > f64::from(i32::MAX) {
        return Err("Video seek must be a finite nonnegative native millisecond position".into());
    }
    Ok(value.round() as i32)
}
unsafe extern "C" fn info(
    _: *mut av::RawPlayer,
    kind: av::InfoType,
    body: *mut av::RawFormat,
    userdata: *mut c_void,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: successful explicit clear drains native delivery before Box drop.
        let Some(callbacks) = (unsafe { userdata.cast::<Callbacks>().as_ref() }) else {
            return;
        };
        // AV_INFO_TYPE_MESSAGE = 6; OH_PLAYER_MESSAGE_TYPE = 1 means first video frame rendered.
        const INFO_MESSAGE: av::InfoType = 6;
        const MESSAGE_VIDEO_RENDERING_START: i32 = 1;
        // AV_INFO_TYPE_IS_LIVE_STREAM = 13; OH_PLAYER_IS_LIVE_STREAM = 1 means live stream.
        const INFO_IS_LIVE_STREAM: av::InfoType = 13;
        // SAFETY: metadata is borrowed only within this native callback; copy scalars now.
        let body = unsafe { InfoRef::from_raw(body) };
        let kind = match kind {
            av::INFO_STATE_CHANGE => body
                .as_ref()
                .and_then(|b| b.int(InfoField::State))
                .map(NoticeKind::State),
            INFO_MESSAGE => body
                .as_ref()
                .and_then(|b| b.int(InfoField::MessageType))
                .filter(|&msg| msg == MESSAGE_VIDEO_RENDERING_START)
                .map(|_| NoticeKind::FirstFrame),
            INFO_IS_LIVE_STREAM => body
                .as_ref()
                .and_then(|b| b.int(InfoField::IsLiveStream))
                .filter(|&live| live == 1)
                .map(|_| NoticeKind::LiveStream),
            av::INFO_DURATION_UPDATE => Some(NoticeKind::DurationUpdate),
            av::INFO_POSITION => {
                if let Some(pos) = body
                    .as_ref()
                    .and_then(|b| b.int(InfoField::CurrentPosition))
                    && pos >= 0
                {
                    callbacks.latest_position_ms.store(pos, Ordering::Release);
                }
                (!callbacks.position_queued.swap(true, Ordering::AcqRel))
                    .then_some(NoticeKind::Position)
            }
            av::INFO_SEEK_DONE => Some(NoticeKind::Seek(
                body.as_ref().and_then(|b| b.int(InfoField::SeekPosition)),
            )),
            av::INFO_END => Some(NoticeKind::End),
            av::INFO_BUFFERING => body
                .as_ref()
                .and_then(|b| b.int(InfoField::BufferingType))
                .map(NoticeKind::Buffer),
            _ => None,
        };
        if let Some(kind) = kind {
            let _ = callbacks.sender.send(Notice {
                epoch: callbacks.epoch,
                generation: callbacks.generation,
                kind,
            });
            callbacks.mailbox.wake();
        }
    }));
}
unsafe extern "C" fn error(
    _: *mut av::RawPlayer,
    code: i32,
    message: *const std::ffi::c_char,
    userdata: *mut c_void,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: successful explicit clear drains delivery before userdata is freed.
        let Some(callbacks) = (unsafe { userdata.cast::<Callbacks>().as_ref() }) else {
            return;
        };
        let message = if message.is_null() {
            format!("AVPlayer error {code}")
        } else {
            // SAFETY: the SDK error string remains live and NUL terminated for this callback.
            unsafe { CStr::from_ptr(message) }
                .to_string_lossy()
                .into_owned()
        };
        let _ = callbacks.sender.send(Notice {
            epoch: callbacks.epoch,
            generation: callbacks.generation,
            kind: NoticeKind::Error(message),
        });
        callbacks.mailbox.wake();
    }));
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_load_or_progress_query_never_produces_a_busy_deadline() {
        assert_eq!(
            progress_wait(true, false, true, false, 16.0, Duration::from_secs(10)),
            Duration::from_secs(60)
        );
        assert_eq!(
            progress_wait(true, true, true, true, 16.0, Duration::from_secs(10)),
            Duration::from_secs(60)
        );
        assert_eq!(
            progress_wait(false, true, true, false, 16.0, Duration::from_secs(10)),
            Duration::from_secs(60)
        );
        assert_eq!(
            progress_wait(true, true, true, false, 250.0, Duration::from_millis(50)),
            Duration::from_millis(200)
        );
    }
    #[test]
    fn invalid_native_settings_are_errors() {
        let mut props = VideoProps::default();
        for interval in [f32::NAN, f32::INFINITY, f32::MAX, -1.0] {
            props.progress_interval_ms = interval;
            assert!(validate_props(&props).is_err());
        }
        // Small non-negative intervals clamp to 16ms like nsh-core instead of failing.
        for interval in [0.0, 1.0, 15.9, 16.0, 250.0] {
            props.progress_interval_ms = interval;
            assert!(validate_props(&props).is_ok());
        }
        props = VideoProps::default();
        props.volume = f32::NAN;
        assert!(validate_props(&props).is_err());
        props = VideoProps::default();
        props.rate = -1.0;
        assert!(validate_props(&props).is_err());
        for rate in [0.01, 0.3, 1.1, 3.0, 8.0] {
            props.rate = rate;
            assert!(validate_props(&props).is_ok());
        }
        assert!(validate_props(&VideoProps::default()).is_ok());
    }
    #[test]
    fn checked_seek_rejects_non_native_positions() {
        assert_eq!(seek_time(1.25).unwrap(), 1250);
        for seconds in [-1.0, f64::NAN, f64::INFINITY, f64::MAX] {
            assert!(seek_time(seconds).is_err());
        }
    }
    #[test]
    fn live_and_unknown_duration_streams_are_not_seekable_and_report_negative_duration() {
        assert!(is_seekable(false, 5000));
        assert!(!is_seekable(true, 5000));
        assert!(!is_seekable(false, 0));
        assert!(!is_seekable(false, -1));
        assert_eq!(reported_duration_secs(false, 2500), 2.5);
        assert_eq!(reported_duration_secs(true, 2500), -1.0);
        assert_eq!(reported_duration_secs(false, 0), -1.0);
        assert_eq!(reported_duration_secs(false, -1), -1.0);
    }
    #[test]
    fn initial_seek_clamps_for_paused_and_playing_videos() {
        assert_eq!(clamp_initial_seek(10_000, 5000, true), 4900);
        assert_eq!(clamp_initial_seek(10_000, 5000, false), 5000);
        assert_eq!(clamp_initial_seek(500, 50, true), 0);
        assert_eq!(clamp_initial_seek(-200, 5000, true), 0);
        assert_eq!(clamp_initial_seek(1500, 5000, true), 1500);
    }
}
