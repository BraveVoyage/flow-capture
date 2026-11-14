//! Global proxy state and captured-packet storage.
//!
//! Uses `OnceLock` instead of `lazy_static`, and recovers from a poisoned mutex
//! instead of panicking (a single failed task can no longer crash the process).

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, OnceLock};

use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::{CaptureStats, CapturedPacket, ProxyStatus};

/// Hard cap on packets retained in native memory. The JS layer keeps its own
/// (smaller) store; this is only a safety bound so a long session cannot grow
/// without limit.
const MAX_NATIVE_PACKETS: usize = 20_000;
/// Hard cap on retained request/response preview bytes.
const MAX_NATIVE_BODY_BYTES: usize = 256 * 1024 * 1024;

/// Internal proxy state.
pub struct ProxyState {
    pub is_running: bool,
    pub port: u16,
    /// Ring buffer of captured packets; eviction pops from the front in O(1).
    pub packets: VecDeque<CapturedPacket>,
    /// Monotonic count of every packet ever captured (NOT the current buffer
    /// length). Used as a stable cursor so the JS layer can pull only the new
    /// packets even after the ring buffer evicts from the front. Reset by
    /// `clear()`.
    ///
    /// `i64` (not `u32`): a u32 cursor wraps after ~4.3e9 packets, after which
    /// `since >= total` holds forever and the JS poller silently stalls. `i64`
    /// (mapped to a JS `number` by napi-rs, exact up to 2^53) is never reached
    /// in practice. Must stay a signed 64-bit so the napi binding is a `number`,
    /// not a `BigInt` (which `u64` would produce).
    pub total_captured: i64,
    pub retained_body_bytes: usize,
    pub packets_dropped: i64,
    pub bytes_dropped: i64,
    pub ws_events_dropped: i64,
    pub overloaded_connections: i64,
    pub listener_handle: Option<JoinHandle<()>>,
    pub shutdown: Option<watch::Sender<bool>>,
}

impl ProxyState {
    fn new() -> Self {
        Self {
            is_running: false,
            port: 0,
            packets: VecDeque::new(),
            total_captured: 0,
            retained_body_bytes: 0,
            packets_dropped: 0,
            bytes_dropped: 0,
            ws_events_dropped: 0,
            overloaded_connections: 0,
            listener_handle: None,
            shutdown: None,
        }
    }
}

fn cell() -> &'static Mutex<ProxyState> {
    static STATE: OnceLock<Mutex<ProxyState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(ProxyState::new()))
}

/// Lock the global state, recovering the guard even if the mutex was poisoned.
pub fn lock_state() -> MutexGuard<'static, ProxyState> {
    cell()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Claim the running flag for `start_proxy`, atomically with the not-running
/// check, so two concurrent starts cannot both pass a check-then-set race
/// (which would overwrite listener state and leak one accept loop). The claim
/// doubles as a "start in progress" marker: while it is held `stop_proxy`
/// still works, and a failed start must roll it back via
/// [`release_proxy_start_claim`]. Returns false when the proxy is already
/// running or another start is in flight.
pub fn try_claim_proxy_start() -> bool {
    let mut state = lock_state();
    if state.is_running {
        return false;
    }
    state.is_running = true;
    true
}

/// Roll back a [`try_claim_proxy_start`] claim after startup failed before the
/// listener state was installed.
pub fn release_proxy_start_claim() {
    lock_state().is_running = false;
}

/// Store a captured packet, evicting the oldest entries past the cap.
pub fn capture_packet(packet: CapturedPacket) {
    let mut state = lock_state();
    push_packet_with_limits(
        &mut state,
        packet,
        MAX_NATIVE_PACKETS,
        MAX_NATIVE_BODY_BYTES,
    );
}

fn push_packet_with_limits(
    state: &mut ProxyState,
    packet: CapturedPacket,
    max_packets: usize,
    max_body_bytes: usize,
) {
    let packet_bytes = packet_body_bytes(&packet);
    while state.packets.len() >= max_packets
        || (state.retained_body_bytes.saturating_add(packet_bytes) > max_body_bytes
            && !state.packets.is_empty())
    {
        if let Some(evicted) = state.packets.pop_front() {
            let evicted_bytes = packet_body_bytes(&evicted);
            state.retained_body_bytes = state.retained_body_bytes.saturating_sub(evicted_bytes);
            state.packets_dropped = state.packets_dropped.saturating_add(1);
            state.bytes_dropped = state
                .bytes_dropped
                .saturating_add(i64::try_from(evicted_bytes).unwrap_or(i64::MAX));
        }
    }
    state.retained_body_bytes = state.retained_body_bytes.saturating_add(packet_bytes);
    state.packets.push_back(packet);
    state.total_captured = state.total_captured.saturating_add(1);
}

fn packet_body_bytes(packet: &CapturedPacket) -> usize {
    packet.request_body.as_ref().map_or(0, String::len)
        + packet.response_body.as_ref().map_or(0, String::len)
}

pub fn note_ws_event_dropped() {
    let mut state = lock_state();
    state.ws_events_dropped = state.ws_events_dropped.saturating_add(1);
}

pub fn note_overloaded_connection() {
    let mut state = lock_state();
    state.overloaded_connections = state.overloaded_connections.saturating_add(1);
}

pub fn stats() -> CaptureStats {
    let state = lock_state();
    CaptureStats {
        packets_dropped: state.packets_dropped,
        bytes_dropped: state.bytes_dropped,
        ws_events_dropped: state.ws_events_dropped,
        overloaded_connections: state.overloaded_connections,
    }
}

/// Return a snapshot of all retained packets (with bodies).
///
/// Filtering lives in the main-process PacketStore (the renderer never sends a
/// filter to the native layer), so this returns the full retained set. Used only
/// by the legacy JS poller fallback on builds without `get_new_packets`.
pub fn get_packets() -> Vec<CapturedPacket> {
    let state = lock_state();
    state.packets.iter().cloned().collect()
}

/// Return packets captured since the `since` cursor (a previously-returned
/// `total`), plus the updated cursor. Only the new packets are cloned, so the
/// per-poll cost is O(new) instead of O(entire ring buffer) — and, crucially,
/// the cursor is the monotonic `total_captured` rather than the buffer length,
/// so polling keeps working after the ring buffer fills and starts evicting.
///
/// If the cursor has fallen behind the front of the buffer (the JS layer polled
/// slower than eviction), the still-retained packets are returned and the gap is
/// silently skipped — the native buffer is only a bounded safety store.
pub fn get_new_packets(since: i64) -> (Vec<CapturedPacket>, i64) {
    let state = lock_state();
    let total = state.total_captured;
    if since >= total {
        return (Vec::new(), total);
    }
    let len = state.packets.len() as i64;
    let front_index = total.saturating_sub(len); // global index of packets[0]
    let skip = since.saturating_sub(front_index).max(0) as usize;
    let new = state.packets.iter().skip(skip).cloned().collect();
    (new, total)
}

/// Clear all captured packets and reset the capture cursor.
pub fn clear() {
    let mut state = lock_state();
    state.packets.clear();
    state.retained_body_bytes = 0;
    state.total_captured = 0;
}

/// Snapshot the proxy status.
pub fn status() -> ProxyStatus {
    let state = lock_state();
    ProxyStatus {
        is_running: state.is_running,
        port: state.port,
        captured_count: state.packets.len() as u32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, MutexGuard, OnceLock};

    fn test_lock() -> MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(())).lock().unwrap()
    }

    fn packet(id: &str, ts: f64) -> CapturedPacket {
        CapturedPacket {
            id: id.into(),
            timestamp: ts,
            method: "GET".into(),
            url: "https://example.com/".into(),
            status_code: Some(200),
            request_headers: Default::default(),
            response_headers: None,
            request_body: None,
            response_body: None,
            request_body_size: None,
            response_body_size: None,
            request_body_truncated: None,
            response_body_truncated: None,
            request_body_encoding: None,
            response_body_encoding: None,
            response_body_file_path: None,
            response_body_file_error: None,
            duration: 0.0,
            protocol_type: Some("http".to_string()),
            websocket_frames: None,
            client_ip: None,
            timing: None,
        }
    }

    #[test]
    fn get_new_packets_returns_only_packets_after_cursor() {
        let _guard = test_lock();
        clear();
        capture_packet(packet("a", 1.0));
        capture_packet(packet("b", 2.0));

        let (all, total) = get_new_packets(0);
        assert_eq!(total, 2);
        assert_eq!(all.len(), 2);

        // Polling again from the returned cursor yields nothing new...
        let (none, total2) = get_new_packets(total);
        assert_eq!(total2, 2);
        assert!(none.is_empty());

        // ...until another packet arrives.
        capture_packet(packet("c", 3.0));
        let (fresh, total3) = get_new_packets(total);
        assert_eq!(total3, 3);
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].id, "c");
        clear();
    }

    #[test]
    fn get_new_packets_skips_evicted_gap_when_cursor_is_behind_front() {
        let _guard = test_lock();
        clear();
        for i in 0..(MAX_NATIVE_PACKETS + 2) {
            capture_packet(packet(&format!("p{i}"), i as f64));
        }

        let (retained, total) = get_new_packets(0);

        assert_eq!(total, (MAX_NATIVE_PACKETS + 2) as i64);
        assert_eq!(retained.len(), MAX_NATIVE_PACKETS);
        assert_eq!(retained[0].id, "p2");
        assert_eq!(
            retained.last().unwrap().id,
            format!("p{}", MAX_NATIVE_PACKETS + 1)
        );
        clear();
    }

    #[test]
    fn body_budget_evicts_oldest_and_updates_degradation_stats() {
        let mut state = ProxyState::new();
        let mut first = packet("a", 1.0);
        first.request_body = Some("1234".into());
        let mut second = packet("b", 2.0);
        second.response_body = Some("5678".into());
        let mut third = packet("c", 3.0);
        third.request_body = Some("abcdef".into());

        push_packet_with_limits(&mut state, first, 10, 10);
        push_packet_with_limits(&mut state, second, 10, 10);
        push_packet_with_limits(&mut state, third, 10, 10);

        assert_eq!(state.packets.len(), 2);
        assert_eq!(
            state.packets.front().map(|packet| packet.id.as_str()),
            Some("b")
        );
        assert_eq!(state.retained_body_bytes, 10);
        assert_eq!(state.packets_dropped, 1);
        assert_eq!(state.bytes_dropped, 4);
        assert_eq!(state.total_captured, 3);
    }

    #[test]
    fn packet_count_limit_evicts_even_without_bodies() {
        let mut state = ProxyState::new();
        push_packet_with_limits(&mut state, packet("a", 1.0), 2, 10);
        push_packet_with_limits(&mut state, packet("b", 2.0), 2, 10);
        push_packet_with_limits(&mut state, packet("c", 3.0), 2, 10);

        assert_eq!(state.packets.len(), 2);
        assert_eq!(
            state.packets.front().map(|packet| packet.id.as_str()),
            Some("b")
        );
        assert_eq!(state.packets_dropped, 1);
        assert_eq!(state.bytes_dropped, 0);
    }

    #[test]
    fn clear_resets_packets_and_incremental_cursor() {
        let _guard = test_lock();
        clear();
        capture_packet(packet("a", 1.0));
        let (_, total) = get_new_packets(0);
        assert_eq!(total, 1);

        clear();
        let (after_clear, total_after_clear) = get_new_packets(0);

        assert!(after_clear.is_empty());
        assert_eq!(total_after_clear, 0);
    }

    #[test]
    fn proxy_start_claim_is_exclusive_until_released() {
        let _guard = test_lock();
        // Two overlapping starts: only the first claim succeeds.
        assert!(try_claim_proxy_start());
        assert!(!try_claim_proxy_start());

        // After a failed start rolls its claim back, a later start can proceed.
        release_proxy_start_claim();
        assert!(try_claim_proxy_start());
        release_proxy_start_claim();
    }
}
