//! WebSocket event sink.
//!
//! Pushes per-connection / per-frame events from the proxy (running on Tokio
//! worker tasks) through a bounded async bridge to a JS callback registered via
//! a napi `ThreadsafeFunction`. The bridge keeps queue pressure away from Tokio
//! runtime threads while preserving ordered delivery without queue-full drops.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::mpsc;

use crate::capture::note_ws_event_dropped;
use crate::proxy::MitmSession;
use crate::{CapturedPacket, WebSocketFrame};

/// A WebSocket lifecycle event delivered to the JS layer.
///
/// `kind` discriminates the payload:
/// - `"open"`  → `packet` is set (WS metadata, frames empty)
/// - `"frame"` → `frame` is set (one parsed frame)
/// - `"close"` → `duration` is set (total connection duration, ms)
#[derive(Clone)]
#[napi(object)]
pub struct WsEvent {
    pub kind: String,
    pub packet_id: String,
    pub packet: Option<CapturedPacket>,
    pub frame: Option<WebSocketFrame>,
    pub duration: Option<f64>,
}

impl WsEvent {
    pub fn open(packet_id: String, packet: CapturedPacket) -> Self {
        Self {
            kind: "open".to_string(),
            packet_id,
            packet: Some(packet),
            frame: None,
            duration: None,
        }
    }

    pub fn frame(packet_id: String, frame: WebSocketFrame) -> Self {
        Self {
            kind: "frame".to_string(),
            packet_id,
            packet: None,
            frame: Some(frame),
            duration: None,
        }
    }

    pub fn close(packet_id: String, duration: f64) -> Self {
        Self {
            kind: "close".to_string(),
            packet_id,
            packet: None,
            frame: None,
            duration: Some(duration),
        }
    }
}

// CalleeHandled: a throwing JS callback (or a value-conversion failure) is
// surfaced to the caller as an error status / delivered to the callback's
// first (error) argument instead of aborting the whole process via
// `napi_fatal_error` as ErrorStrategy::Fatal would.
type WsSink = ThreadsafeFunction<WsEvent, ErrorStrategy::CalleeHandled>;

struct QueuedWsEvent {
    event: WsEvent,
    mitm_session: Option<MitmSession>,
}

#[derive(Default)]
struct WsDeliveryState {
    active_packet_ids: HashSet<String>,
}

impl WsDeliveryState {
    fn should_deliver(&mut self, event: &WsEvent, policy_valid: bool) -> bool {
        match event.kind.as_str() {
            "open" if policy_valid => {
                self.active_packet_ids.insert(event.packet_id.clone());
                true
            }
            "frame" => policy_valid && self.active_packet_ids.contains(&event.packet_id),
            "close" => self.active_packet_ids.remove(&event.packet_id),
            _ => false,
        }
    }
}

/// Tokio producers await this bounded queue when JS delivery falls behind. The
/// wait yields the runtime worker instead of blocking it, so unrelated proxy
/// traffic and shutdown tasks can continue making progress.
pub const WS_EVENT_BRIDGE_QUEUE_SIZE: usize = 256;

/// Keep the napi queue minimal: the dedicated bridge thread blocks here while
/// Node is busy, and the async bridge queue above provides the real buffering.
pub const WS_EVENT_TSFN_QUEUE_SIZE: usize = 1;
const WS_EVENT_CALL_MODE: ThreadsafeFunctionCallMode = ThreadsafeFunctionCallMode::Blocking;

fn sink() -> &'static Mutex<Option<WsSink>> {
    static SINK: OnceLock<Mutex<Option<WsSink>>> = OnceLock::new();
    SINK.get_or_init(|| Mutex::new(None))
}

fn clone_sink() -> Option<WsSink> {
    sink().lock().unwrap_or_else(|p| p.into_inner()).clone()
}

fn bridge_sender() -> &'static mpsc::Sender<QueuedWsEvent> {
    static SENDER: OnceLock<mpsc::Sender<QueuedWsEvent>> = OnceLock::new();
    SENDER.get_or_init(|| {
        let (sender, mut receiver) = mpsc::channel::<QueuedWsEvent>(WS_EVENT_BRIDGE_QUEUE_SIZE);
        std::thread::Builder::new()
            .name("flow-capture-ws-events".to_string())
            .spawn(move || {
                let mut delivery_state = WsDeliveryState::default();
                while let Some(queued) = receiver.blocking_recv() {
                    let policy_valid = queued.mitm_session.is_none_or(MitmSession::is_valid);
                    if !delivery_state.should_deliver(&queued.event, policy_valid) {
                        continue;
                    }
                    let Some(tsfn) = clone_sink() else {
                        continue;
                    };
                    // This is the only blocking delivery point and it runs on a
                    // dedicated OS thread, never on a Tokio runtime worker.
                    // CalleeHandled `call` takes a `Result`: `Ok` delivers the
                    // event with a null error argument on the JS side.
                    if tsfn.call(Ok(queued.event), WS_EVENT_CALL_MODE) != napi::Status::Ok {
                        note_ws_event_dropped();
                    }
                }
            })
            .expect("failed to start WebSocket event bridge thread");
        sender
    })
}

/// Register (or replace) the JS listener. Called once from `register_ws_listener`.
pub fn set_ws_sink(tsfn: WsSink) {
    *sink().lock().unwrap_or_else(|p| p.into_inner()) = Some(tsfn);
    // Start the bridge while registration errors can still surface during app
    // startup, rather than lazily on the first captured frame.
    let _ = bridge_sender();
}

/// Queue an event for ordered delivery to JS.
///
/// Backpressure is asynchronous: when the bounded bridge fills, the current
/// proxy task yields until the dedicated delivery thread makes room. The frame's
/// wire bytes have already been relayed before this function is awaited.
pub async fn emit_ws_event(event: WsEvent, mitm_session: Option<MitmSession>) {
    if clone_sink().is_none() {
        return;
    }
    // Close is allowed through after invalidation so an already-delivered open
    // can be finalized. Other stale events are dropped before consuming queue
    // capacity and checked again by the delivery thread to cover queued races.
    if event.kind != "close" && mitm_session.is_some_and(|session| !session.is_valid()) {
        return;
    }
    if bridge_sender()
        .send(QueuedWsEvent {
            event,
            mitm_session,
        })
        .await
        .is_err()
    {
        note_ws_event_dropped();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn websocket_events_use_async_bounded_bridge_and_dedicated_blocking_delivery() {
        assert_eq!(WS_EVENT_BRIDGE_QUEUE_SIZE, 256);
        assert_eq!(WS_EVENT_TSFN_QUEUE_SIZE, 1);
        assert!(matches!(
            WS_EVENT_CALL_MODE,
            ThreadsafeFunctionCallMode::Blocking
        ));
    }

    #[test]
    fn stale_websocket_events_are_dropped_but_delivered_connections_can_close() {
        let packet = CapturedPacket {
            id: "ws".to_string(),
            timestamp: 0.0,
            method: "WS".to_string(),
            url: "wss://example.test".to_string(),
            status_code: Some(101),
            request_headers: Default::default(),
            response_headers: None,
            request_body: None,
            response_body: None,
            request_body_size: Some(0),
            response_body_size: Some(0),
            request_body_truncated: None,
            response_body_truncated: None,
            request_body_encoding: None,
            response_body_encoding: None,
            response_body_file_path: None,
            response_body_file_error: None,
            duration: 0.0,
            protocol_type: Some("websocket".to_string()),
            websocket_frames: Some(vec![]),
            client_ip: Some("10.0.0.2".to_string()),
            timing: None,
        };
        let mut state = WsDeliveryState::default();

        assert!(!state.should_deliver(&WsEvent::open("stale".to_string(), packet.clone()), false));
        assert!(!state.should_deliver(&WsEvent::close("stale".to_string(), 1.0), false));

        assert!(state.should_deliver(&WsEvent::open("ws".to_string(), packet), true));
        assert!(!state.should_deliver(
            &WsEvent::frame(
                "ws".to_string(),
                WebSocketFrame {
                    id: "frame".to_string(),
                    timestamp: 0.0,
                    opcode: "text".to_string(),
                    is_from_client: true,
                    payload: Some("hello".to_string()),
                    payload_size: 5,
                    payload_truncated: None,
                    is_final: true,
                },
            ),
            false,
        ));
        assert!(state.should_deliver(&WsEvent::close("ws".to_string(), 2.0), false));
        assert!(!state.should_deliver(&WsEvent::close("ws".to_string(), 3.0), false));
    }
}
