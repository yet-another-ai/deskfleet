//! Pure, OS-independent Android Emulator lifecycle and orientation state machines.
//!
//! Kept free of host/gRPC/media dependencies so both production code under
//! `android_emulator` and `--no-default-features` Quint ITF replay tests drive
//! the exact same implementations.

use std::collections::HashMap;

use parking_lot::Mutex;

/// Tracks DeskFleet-spawned emulator handles together with the shutdown
/// generation under one lock so `start_once` cannot commit a process after
/// `stop_all_emulators` has begun draining.
pub(crate) struct SpawnedRegistry<T> {
    generation: u64,
    emulators: HashMap<String, T>,
}

impl<T> Default for SpawnedRegistry<T> {
    fn default() -> Self {
        Self {
            generation: 0,
            emulators: HashMap::new(),
        }
    }
}

impl<T> SpawnedRegistry<T> {
    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn insert_if_current(
        &mut self,
        start_gen: u64,
        key: String,
        value: T,
    ) -> Result<Option<T>, T> {
        if self.generation != start_gen {
            return Err(value);
        }
        Ok(self.emulators.insert(key, value))
    }

    pub(crate) fn take_matching(
        &mut self,
        id: &str,
        matches: impl Fn(&T) -> bool,
    ) -> Option<(String, T)> {
        if let Some(emu) = self.emulators.remove(id) {
            return Some((id.to_owned(), emu));
        }
        let matched_key = self
            .emulators
            .iter()
            .find(|(_, emu)| matches(emu))
            .map(|(k, _)| k.clone());
        matched_key.and_then(|key| self.emulators.remove(&key).map(|emu| (key, emu)))
    }

    pub(crate) fn drain_for_shutdown(&mut self) -> Vec<(String, T)> {
        self.generation = self.generation.wrapping_add(1);
        self.emulators.drain().collect()
    }
}

#[derive(Debug, Default)]
struct LiveOrientationEntry {
    active_captures: usize,
    landscape: Option<bool>,
}

/// Ref-counted live orientation state scoped to active capture sessions.
#[derive(Default)]
pub(crate) struct LiveOrientationTracker {
    entries: Mutex<HashMap<String, LiveOrientationEntry>>,
}

impl LiveOrientationTracker {
    pub(crate) fn acquire(&self, emulator_id: String) -> LiveOrientationLease<'_> {
        let mut entries = self.entries.lock();
        entries
            .entry(emulator_id.clone())
            .or_default()
            .active_captures += 1;
        LiveOrientationLease {
            tracker: self,
            emulator_id,
        }
    }

    pub(crate) fn set_landscape(&self, emulator_id: &str, landscape: bool) {
        let mut entries = self.entries.lock();
        if let Some(entry) = entries.get_mut(emulator_id)
            && entry.active_captures > 0
        {
            entry.landscape = Some(landscape);
        }
    }

    pub(crate) fn is_landscape(&self, emulator_id: &str) -> Option<bool> {
        self.entries
            .lock()
            .get(emulator_id)
            .and_then(|entry| entry.landscape)
    }

    fn release(&self, emulator_id: &str) {
        let mut entries = self.entries.lock();
        if let Some(entry) = entries.get_mut(emulator_id) {
            entry.active_captures = entry.active_captures.saturating_sub(1);
            if entry.active_captures == 0 {
                entries.remove(emulator_id);
            }
        }
    }
}

pub(crate) struct LiveOrientationLease<'a> {
    tracker: &'a LiveOrientationTracker,
    emulator_id: String,
}

impl Drop for LiveOrientationLease<'_> {
    fn drop(&mut self) {
        self.tracker.release(&self.emulator_id);
    }
}

pub(crate) fn touch_dimensions(
    fallback_dims: (u32, u32),
    live_landscape: Option<bool>,
) -> (u32, u32) {
    let (fw, fh) = fallback_dims;
    match live_landscape {
        Some(landscape) if landscape != (fw > fh) => (fh, fw),
        _ => (fw, fh),
    }
}

#[cfg(test)]
mod quint_itf {
    use super::*;
    use crate::quint_traces as itf;
    use serde_json::Value;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Clone)]
    struct FakeProcess {
        alive: Arc<AtomicBool>,
    }

    impl FakeProcess {
        fn spawn() -> Self {
            Self {
                alive: Arc::new(AtomicBool::new(true)),
            }
        }

        fn kill(&self) {
            self.alive.store(false, Ordering::SeqCst);
        }

        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
    }

    fn replay_lifecycle(states: &[Value]) {
        const AVD_ID: &str = "Pixel_API35";
        let mut registry: SpawnedRegistry<FakeProcess> = SpawnedRegistry::default();
        let mut start_gen = 0u64;
        let mut in_flight: Option<FakeProcess> = None;
        let mut last_committed_proc: Option<FakeProcess> = None;
        let mut draining: Vec<FakeProcess> = Vec::new();
        let mut last_stop_ok = false;

        for state in states {
            let op = state["op"].as_str().unwrap();
            match op {
                "init" => {
                    registry = SpawnedRegistry::default();
                    start_gen = 0;
                    in_flight = None;
                    last_committed_proc = None;
                    draining.clear();
                    last_stop_ok = false;
                }
                "begin_start" => {
                    start_gen = registry.generation();
                    last_stop_ok = false;
                }
                "spawn_ok" => {
                    in_flight = Some(FakeProcess::spawn());
                }
                "spawn_failed" => {
                    assert!(in_flight.is_none());
                }
                "connect_failed" => {
                    let proc = in_flight.take().expect("connect_failed requires spawned");
                    proc.kill();
                }
                "commit_spawned" => {
                    let proc = in_flight.take().expect("commit_spawned requires spawned");
                    match registry.insert_if_current(start_gen, AVD_ID.to_owned(), proc.clone()) {
                        Ok(Some(replaced)) => {
                            replaced.kill();
                            last_committed_proc = Some(proc);
                        }
                        Ok(None) => {
                            last_committed_proc = Some(proc);
                        }
                        Err(rejected) => {
                            rejected.kill();
                        }
                    }
                }
                "stop_one_grpc_ok" | "stop_one_kill_ok" => {
                    let (_, proc) = registry
                        .take_matching(AVD_ID, |_| false)
                        .expect("stop_one requires committed emulator");
                    proc.kill();
                    last_stop_ok = true;
                }
                "stop_one_failed" => {
                    let (_, _proc) = registry
                        .take_matching(AVD_ID, |_| false)
                        .expect("stop_one requires committed emulator");
                    // Both gRPC shutdown and kill failed; process remains alive and error propagates.
                    last_stop_ok = false;
                }
                "begin_stop_all" => {
                    let drained = registry.drain_for_shutdown();
                    draining = drained.into_iter().map(|(_, p)| p).collect();
                    last_stop_ok = false;
                }
                "finish_stop_all" => {
                    for proc in draining.drain(..) {
                        proc.kill();
                    }
                }
                "stutter" => {}
                other => panic!("unexpected native_emulator_lifecycle action {other}"),
            }

            let committed_present = registry.emulators.contains_key(AVD_ID);
            let committed_alive = if committed_present {
                registry.emulators[AVD_ID].is_alive()
            } else if !draining.is_empty() {
                false
            } else {
                last_committed_proc
                    .as_ref()
                    .is_some_and(FakeProcess::is_alive)
            };

            assert_eq!(
                state["generation"].as_i64().unwrap() as u64,
                registry.generation()
            );
            assert_eq!(
                state["spawned_alive"].as_bool().unwrap(),
                in_flight.as_ref().is_some_and(FakeProcess::is_alive)
            );
            assert_eq!(state["committed"].as_bool().unwrap(), committed_present);
            assert_eq!(state["committed_alive"].as_bool().unwrap(), committed_alive);
            assert_eq!(state["draining"].as_bool().unwrap(), !draining.is_empty());
            assert_eq!(state["last_stop_ok"].as_bool().unwrap(), last_stop_ok);
        }
    }

    fn replay_orientation(states: &[Value]) {
        const EMU_ID: &str = "emulator-5554";
        const FALLBACK: (u32, u32) = (1080, 2400);
        let tracker = LiveOrientationTracker::default();
        let mut leases: HashMap<u8, LiveOrientationLease<'_>> = HashMap::new();

        for state in states {
            let op = state["op"].as_str().unwrap();
            match op {
                "init" => leases.clear(),
                "acquire_1" => {
                    assert!(
                        leases
                            .insert(1, tracker.acquire(EMU_ID.to_owned()))
                            .is_none()
                    );
                }
                "acquire_2" => {
                    assert!(
                        leases
                            .insert(2, tracker.acquire(EMU_ID.to_owned()))
                            .is_none()
                    );
                }
                "set_portrait" => tracker.set_landscape(EMU_ID, false),
                "set_landscape" => tracker.set_landscape(EMU_ID, true),
                "release_1" => {
                    assert!(leases.remove(&1).is_some());
                }
                "release_2" => {
                    assert!(leases.remove(&2).is_some());
                }
                "stutter" => {}
                other => panic!("unexpected native_emulator_orientation action {other}"),
            }

            let expected_landscape = match state["landscape"].as_str().unwrap() {
                "none" => None,
                "portrait" => Some(false),
                "landscape" => Some(true),
                other => panic!("unexpected landscape state {other}"),
            };
            assert_eq!(tracker.is_landscape(EMU_ID), expected_landscape);

            let expected_dims = match expected_landscape {
                Some(true) => (2400, 1080),
                Some(false) | None => (1080, 2400),
            };
            assert_eq!(
                touch_dimensions(FALLBACK, tracker.is_landscape(EMU_ID)),
                expected_dims
            );
        }
    }

    #[tokio::test]
    async fn native_emulator_lifecycle() {
        itf::replay("native_emulator_lifecycle", async |states| {
            replay_lifecycle(states);
        })
        .await;
    }

    #[tokio::test]
    async fn native_emulator_orientation() {
        itf::replay("native_emulator_orientation", async |states| {
            replay_orientation(states);
        })
        .await;
    }
}
