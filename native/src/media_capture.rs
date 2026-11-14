use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::SystemTime;

use uuid::Uuid;

use crate::MediaCaptureConfig;

const DEFAULT_MEMORY_LIMIT: usize = 5 * 1024 * 1024;
const MAX_MEMORY_LIMIT: usize = 50 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES: u64 = 5 * 1024 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct CapturePolicy {
    pub enabled: bool,
    pub memory_limit: usize,
    pub stream_to_disk: bool,
    pub cache_dir: PathBuf,
    pub max_file_bytes: u64,
    pub generation: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CacheReservation {
    pub generation: u64,
    pub bytes: u64,
}

#[derive(Debug)]
struct State {
    enabled: bool,
    memory_limit: usize,
    stream_to_disk: bool,
    cache_dir: PathBuf,
    max_file_bytes: u64,
    max_total_bytes: u64,
    reserved_bytes: u64,
    generation: u64,
}

impl Default for State {
    fn default() -> Self {
        Self {
            enabled: false,
            memory_limit: DEFAULT_MEMORY_LIMIT,
            stream_to_disk: false,
            cache_dir: PathBuf::new(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_total_bytes: DEFAULT_MAX_TOTAL_BYTES,
            reserved_bytes: 0,
            generation: 0,
        }
    }
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}

#[cfg(test)]
pub(crate) fn lock_test_state() -> MutexGuard<'static, ()> {
    static TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    TEST_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_state() -> MutexGuard<'static, State> {
    state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn configure(config: MediaCaptureConfig) -> Result<(), String> {
    let memory_limit = usize::try_from(config.memory_limit_bytes)
        .map_err(|_| "media memory limit is invalid".to_string())?;
    if !(DEFAULT_MEMORY_LIMIT..=MAX_MEMORY_LIMIT).contains(&memory_limit) {
        return Err("media memory limit must be between 5 MiB and 50 MiB".to_string());
    }
    let max_file_bytes = u64::try_from(config.max_file_bytes)
        .map_err(|_| "media file limit is invalid".to_string())?;
    let max_total_bytes = u64::try_from(config.max_total_bytes)
        .map_err(|_| "media cache limit is invalid".to_string())?;
    if max_file_bytes == 0
        || max_file_bytes > DEFAULT_MAX_FILE_BYTES
        || max_total_bytes < max_file_bytes
        || max_total_bytes > DEFAULT_MAX_TOTAL_BYTES
    {
        return Err(
            "media cache limits exceed the 2 GiB file / 5 GiB session hard caps".to_string(),
        );
    }

    let cache_dir = PathBuf::from(config.cache_dir);
    if config.enabled {
        fs::create_dir_all(&cache_dir)
            .map_err(|error| format!("failed to create media cache directory: {error}"))?;
    }

    let mut current = lock_state();
    let cache_dir_changed = current.cache_dir != cache_dir;
    current.enabled = config.enabled;
    current.memory_limit = memory_limit;
    current.stream_to_disk = config.stream_to_disk;
    current.cache_dir = cache_dir;
    current.max_file_bytes = max_file_bytes;
    current.max_total_bytes = max_total_bytes;
    // Reconfiguration applies to policies captured by future responses. Keep the
    // generation and reservations for the current session so in-flight responses
    // can finish with the policy they captured before the setting changed.
    if cache_dir_changed {
        current.generation = current.generation.wrapping_add(1);
        current.reserved_bytes = reconcile_reservation(&current.cache_dir, current.max_total_bytes);
    }
    Ok(())
}

/// Rebuild the reservation ledger from what is actually on disk in a new cache
/// root. A previous session may have left files behind (e.g. after a crash), so
/// the ledger starts from the real directory size rather than 0. If leftovers
/// alone exceed the session quota, every new reservation would fail until a
/// manual Clear, so our own media files are evicted oldest-first until the
/// ledger fits again.
fn reconcile_reservation(cache_dir: &Path, max_total_bytes: u64) -> u64 {
    let total = directory_size(cache_dir);
    if total <= max_total_bytes {
        return total;
    }
    evict_stale_media_files(cache_dir, total, max_total_bytes)
}

/// Delete `response-*.media` files (the only files [`new_file_path`] writes)
/// oldest-first until `total` fits the quota, returning the remaining ledger.
/// Anything else in the directory still counts toward the quota but is never
/// deleted — the cache directory may contain files we did not write.
fn evict_stale_media_files(cache_dir: &Path, mut total: u64, max_total_bytes: u64) -> u64 {
    let mut files: Vec<(PathBuf, SystemTime, u64)> = fs::read_dir(cache_dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if !is_media_cache_file_name(name) {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            Some((
                entry.path(),
                metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                metadata.len(),
            ))
        })
        .collect();
    // Oldest first; the path is a deterministic tiebreak for equal mtimes.
    files.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

    for (path, _, len) in files {
        if total <= max_total_bytes {
            break;
        }
        match fs::remove_file(&path) {
            Ok(()) => total = total.saturating_sub(len),
            Err(error) => eprintln!(
                "failed to evict stale media cache file {}: {error}",
                path.display()
            ),
        }
    }
    total
}

fn is_media_cache_file_name(name: &str) -> bool {
    name.starts_with("response-") && name.ends_with(".media")
}

pub fn policy() -> CapturePolicy {
    let current = lock_state();
    CapturePolicy {
        enabled: current.enabled,
        memory_limit: current.memory_limit,
        stream_to_disk: current.stream_to_disk && !current.cache_dir.as_os_str().is_empty(),
        cache_dir: current.cache_dir.clone(),
        max_file_bytes: current.max_file_bytes,
        generation: current.generation,
    }
}

fn reserve_locked(current: &mut State, generation: u64, bytes: u64) -> bool {
    // enabled/stream_to_disk belong to the per-response CapturePolicy. A later
    // settings change must not invalidate an already-running response; only a
    // session generation change (Clear/Stop/Quit/new cache root) may do that.
    if generation != current.generation {
        return false;
    }
    let Some(next) = current.reserved_bytes.checked_add(bytes) else {
        return false;
    };
    if next > current.max_total_bytes {
        return false;
    }
    current.reserved_bytes = next;
    true
}

pub fn reserve(generation: u64, bytes: u64) -> bool {
    reserve_locked(&mut lock_state(), generation, bytes)
}

/// Reserve bytes for a Main-process assembled file in the same session cache.
/// Returning the generation makes a later rollback harmless after Clear/new session.
pub fn reserve_current(bytes: u64) -> Option<CacheReservation> {
    let mut current = lock_state();
    let generation = current.generation;
    reserve_locked(&mut current, generation, bytes)
        .then_some(CacheReservation { generation, bytes })
}

pub fn release(generation: u64, bytes: u64) {
    let mut current = lock_state();
    if generation == current.generation {
        current.reserved_bytes = current.reserved_bytes.saturating_sub(bytes);
    }
}

pub fn new_file_path(policy: &CapturePolicy) -> PathBuf {
    policy
        .cache_dir
        .join(format!("response-{}.media", Uuid::new_v4()))
}

pub fn clear() {
    let cache_dir = {
        let mut current = lock_state();
        current.generation = current.generation.wrapping_add(1);
        current.reserved_bytes = 0;
        current.cache_dir.clone()
    };
    if cache_dir.as_os_str().is_empty() {
        return;
    }
    if let Ok(entries) = fs::read_dir(&cache_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let result = if path.is_dir() {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            if let Err(error) = result {
                eprintln!(
                    "failed to remove media cache entry {}: {error}",
                    path.display()
                );
            }
        }
    }
}

fn directory_size(path: &Path) -> u64 {
    fs::read_dir(path)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| entry.metadata().ok())
        .filter(|metadata| metadata.is_file())
        .fold(0u64, |total, metadata| total.saturating_add(metadata.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> MediaCaptureConfig {
        MediaCaptureConfig {
            enabled: false,
            stream_to_disk: true,
            memory_limit_bytes: i64::try_from(DEFAULT_MEMORY_LIMIT).unwrap(),
            cache_dir: String::new(),
            max_file_bytes: i64::try_from(DEFAULT_MAX_FILE_BYTES).unwrap(),
            max_total_bytes: i64::try_from(DEFAULT_MAX_TOTAL_BYTES).unwrap(),
        }
    }

    #[test]
    fn rejects_memory_limits_outside_the_hard_bounds() {
        let _guard = lock_test_state();
        let mut below = config();
        below.memory_limit_bytes = i64::try_from(DEFAULT_MEMORY_LIMIT - 1).unwrap();
        assert!(configure(below).is_err());

        let mut above = config();
        above.memory_limit_bytes = i64::try_from(MAX_MEMORY_LIMIT + 1).unwrap();
        assert!(configure(above).is_err());
    }

    #[test]
    fn rejects_file_and_session_limits_above_the_hard_caps() {
        let _guard = lock_test_state();
        let mut file = config();
        file.max_file_bytes = i64::try_from(DEFAULT_MAX_FILE_BYTES + 1).unwrap();
        assert!(configure(file).is_err());

        let mut session = config();
        session.max_total_bytes = i64::try_from(DEFAULT_MAX_TOTAL_BYTES + 1).unwrap();
        assert!(configure(session).is_err());
    }

    #[test]
    fn main_and_native_reservations_share_the_same_session_quota() {
        let _guard = lock_test_state();
        let cache_dir = std::env::temp_dir().join(format!(
            "flow-capture-media-reservation-test-{}",
            Uuid::new_v4()
        ));
        clear();

        let mut value = config();
        value.enabled = true;
        value.cache_dir = cache_dir.to_string_lossy().into_owned();
        value.max_file_bytes = 10;
        value.max_total_bytes = 10;
        configure(value).unwrap();

        let main = reserve_current(6).expect("Main reservation should fit");
        let native_policy = policy();
        assert!(reserve(native_policy.generation, 4));
        assert!(!reserve_current(1).is_some());

        release(main.generation, main.bytes);
        assert!(reserve_current(1).is_some());

        let old_generation = native_policy.generation;
        clear();
        release(old_generation, 10);
        assert!(reserve_current(10).is_some());

        clear();
        let _ = fs::remove_dir_all(cache_dir);
    }

    #[test]
    fn configure_reconciles_leftover_files_and_evicts_oldest_media_to_fit_quota() {
        let _guard = lock_test_state();
        let cache_dir = std::env::temp_dir().join(format!(
            "flow-capture-media-reconcile-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&cache_dir).unwrap();
        // Leftovers from a crashed previous session: two of our media files plus
        // a foreign file that must never be deleted (but still counts toward the
        // quota).
        fs::write(cache_dir.join("response-old.media"), vec![0_u8; 100]).unwrap();
        // Keep the mtimes distinct so oldest-first eviction is deterministic.
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(cache_dir.join("response-new.media"), vec![0_u8; 100]).unwrap();
        fs::write(cache_dir.join("keep.txt"), vec![0_u8; 50]).unwrap();

        let mut value = config();
        value.enabled = true;
        value.cache_dir = cache_dir.to_string_lossy().into_owned();
        value.max_file_bytes = 200;
        value.max_total_bytes = 200;
        configure(value).unwrap();

        // 250 leftover bytes over a 200-byte quota: only the oldest media file
        // is evicted, leaving 150 accounted bytes.
        assert!(!cache_dir.join("response-old.media").exists());
        assert!(cache_dir.join("response-new.media").exists());
        assert!(cache_dir.join("keep.txt").exists());

        let generation = policy().generation;
        assert!(reserve(generation, 50));
        assert!(!reserve(generation, 1));

        clear();
        let _ = fs::remove_dir_all(cache_dir);
    }

    #[test]
    fn reconfiguration_only_changes_future_response_policies() {
        let _guard = lock_test_state();
        let cache_dir =
            std::env::temp_dir().join(format!("flow-capture-media-policy-test-{}", Uuid::new_v4()));
        clear();

        let mut initial = config();
        initial.enabled = true;
        initial.cache_dir = cache_dir.to_string_lossy().into_owned();
        configure(initial).unwrap();
        let in_flight = policy();
        assert!(in_flight.stream_to_disk);
        assert!(reserve(in_flight.generation, 1024));

        let mut updated = config();
        updated.enabled = true;
        updated.stream_to_disk = false;
        updated.memory_limit_bytes = i64::try_from(10 * 1024 * 1024).unwrap();
        updated.cache_dir = cache_dir.to_string_lossy().into_owned();
        configure(updated).unwrap();

        let future = policy();
        assert_eq!(future.generation, in_flight.generation);
        assert_eq!(future.memory_limit, 10 * 1024 * 1024);
        assert!(!future.stream_to_disk);
        assert!(reserve(in_flight.generation, 1024));
        release(in_flight.generation, 2048);

        clear();
        assert!(!reserve(in_flight.generation, 1));
        let _ = fs::remove_dir_all(cache_dir);
    }
}
