//! WebSocket frame parser implementing RFC 6455.
//!
//! This module provides low-level frame reading for WebSocket protocol. The
//! reader is deliberately *relay-first*: it captures each frame's exact on-wire
//! bytes so the proxy can forward them byte-for-byte, and exposes a tolerant
//! view (unmasking, opcode mapping, inflation) used only for display. Parsing
//! quirks — reserved opcodes, RSV bits, large frames — never abort forwarding.
//! It is driven by `proxy::websocket_tunnel` for live frame capture.

use std::io::ErrorKind;
use std::ops::Range;

use flate2::{Decompress, FlushDecompress, Status};
use tokio::io::AsyncReadExt;

/// Upper bound on a single inflated message (guards against decompression
/// bombs). Inflated output beyond this is truncated.
const MAX_INFLATED_BYTES: usize = 4 * 1024 * 1024;

/// Memory-safety bound on a single on-wire frame we will buffer to relay +
/// parse. This is NOT a protocol limit (a real proxy must relay whatever the
/// peers send) — it only stops an absurd/garbage length field from triggering a
/// huge allocation. It sits far above any real frame (audio, images, model
/// responses); a frame beyond it ends the connection rather than OOMing.
const MAX_FRAME_BYTES: u64 = 64 * 1024 * 1024;
/// Payload read granularity: the capture buffer grows in bounded steps as bytes
/// actually arrive, so an announced-but-stalled frame cannot pin a large
/// pre-allocated allocation per connection.
const PAYLOAD_READ_CHUNK_BYTES: usize = 8 * 1024;
/// Maximum payload preview transported through N-API; wire relay remains complete.
const MAX_PAYLOAD_PREVIEW: usize = 256 * 1024;

/// WebSocket opcode values per RFC 6455
#[derive(Debug, Clone, PartialEq)]
pub enum OpCode {
    Continuation = 0x0,
    Text = 0x1,
    Binary = 0x2,
    Close = 0x8,
    Ping = 0x9,
    Pong = 0xA,
}

impl OpCode {
    fn from_u8(value: u8) -> Result<Self, String> {
        match value {
            0x0 => Ok(OpCode::Continuation),
            0x1 => Ok(OpCode::Text),
            0x2 => Ok(OpCode::Binary),
            0x8 => Ok(OpCode::Close),
            0x9 => Ok(OpCode::Ping),
            0xA => Ok(OpCode::Pong),
            _ => Err(format!("Invalid opcode: 0x{:02x}", value)),
        }
    }

    pub fn is_control(&self) -> bool {
        matches!(self, OpCode::Close | OpCode::Ping | OpCode::Pong)
    }
}

/// A WebSocket frame captured exactly as it appeared on the wire.
///
/// `bytes` holds the complete frame — header, extended length, mask key and the
/// (still-masked) payload — so it can be forwarded byte-for-byte to the peer
/// with zero re-framing, preserving masking, fragmentation and the
/// permessage-deflate RSV1 bit. Everything needed for display is derived from a
/// copy via [`RawFrame::plain_payload`], so display parsing can never corrupt or
/// tear down the relay.
#[derive(Debug)]
pub struct RawFrame {
    pub bytes: Vec<u8>,
    pub fin: bool,
    pub rsv1: bool,
    pub opcode_val: u8,
    pub mask_key: Option<[u8; 4]>,
    /// Range of the (masked) payload within `bytes`.
    payload: Range<usize>,
}

impl RawFrame {
    /// Map the opcode to a known variant, or `None` for a reserved/unknown
    /// opcode. Unknown opcodes are still relayed verbatim — just not surfaced.
    pub fn opcode(&self) -> Option<OpCode> {
        OpCode::from_u8(self.opcode_val).ok()
    }

    /// A fresh copy of the payload with client masking removed (for display /
    /// inflation). Under permessage-deflate these are the still-compressed bytes.
    pub fn plain_payload(&self) -> Vec<u8> {
        let mut payload = self.bytes[self.payload.clone()].to_vec();
        if let Some(key) = self.mask_key {
            unmask_payload(&mut payload, &key);
        }
        payload
    }
}

/// Read one frame off the wire, capturing the exact bytes for verbatim relay.
///
/// Returns `Ok(None)` on a clean EOF at a frame boundary (the peer closed
/// normally). Unlike a strict parser, this tolerates reserved opcodes and RSV
/// bits — they are relayed unchanged — and only errors on an I/O failure, a
/// truncated frame, or a length field beyond `MAX_FRAME_BYTES`.
pub async fn read_raw_frame<R: tokio::io::AsyncRead + Unpin>(
    stream: &mut R,
) -> Result<Option<RawFrame>, String> {
    let mut bytes: Vec<u8> = Vec::with_capacity(14);

    // First 2 bytes (FIN, RSV, opcode, MASK, payload length).
    let mut header = [0u8; 2];
    match stream.read_exact(&mut header).await {
        Ok(_) => {}
        // EOF exactly at a frame boundary => peer closed cleanly.
        Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(format!("Failed to read frame header: {e}")),
    }
    bytes.extend_from_slice(&header);

    let fin = (header[0] & 0x80) != 0;
    let rsv1 = (header[0] & 0x40) != 0;
    let opcode_val = header[0] & 0x0F;
    let masked = (header[1] & 0x80) != 0;
    let mut payload_len = (header[1] & 0x7F) as u64;

    // Extended payload length.
    if payload_len == 126 {
        let mut ext = [0u8; 2];
        stream
            .read_exact(&mut ext)
            .await
            .map_err(|e| format!("Failed to read extended length: {e}"))?;
        bytes.extend_from_slice(&ext);
        payload_len = u16::from_be_bytes(ext) as u64;
    } else if payload_len == 127 {
        let mut ext = [0u8; 8];
        stream
            .read_exact(&mut ext)
            .await
            .map_err(|e| format!("Failed to read extended length: {e}"))?;
        bytes.extend_from_slice(&ext);
        payload_len = u64::from_be_bytes(ext);
    }

    // Memory-safety guard only (not a protocol limit).
    if payload_len > MAX_FRAME_BYTES {
        return Err(format!(
            "Frame payload too large to buffer: {payload_len} bytes"
        ));
    }

    // Masking key (present on client-to-server frames).
    let mask_key = if masked {
        let mut key = [0u8; 4];
        stream
            .read_exact(&mut key)
            .await
            .map_err(|e| format!("Failed to read mask key: {e}"))?;
        bytes.extend_from_slice(&key);
        Some(key)
    } else {
        None
    };

    // Payload (kept masked, exactly as on the wire, for verbatim relay). Read it
    // incrementally in bounded chunks instead of pre-allocating `payload_len`
    // bytes up front: a peer can announce a huge frame and then stall, so the
    // capture buffer must grow only as data actually arrives.
    let payload_start = bytes.len();
    let mut remaining = payload_len as usize;
    let mut chunk = [0u8; PAYLOAD_READ_CHUNK_BYTES];
    while remaining > 0 {
        let take = remaining.min(chunk.len());
        stream
            .read_exact(&mut chunk[..take])
            .await
            .map_err(|e| format!("Failed to read payload: {e}"))?;
        bytes.extend_from_slice(&chunk[..take]);
        remaining -= take;
    }

    Ok(Some(RawFrame {
        fin,
        rsv1,
        opcode_val,
        mask_key,
        payload: payload_start..bytes.len(),
        bytes,
    }))
}

/// Apply or remove XOR masking on payload (masking is symmetric).
fn unmask_payload(payload: &mut [u8], mask_key: &[u8; 4]) {
    for (i, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask_key[i % 4];
    }
}

/// Build a display `WebSocketFrame` from a decoded, unmasked payload.
///
/// Text frames are surfaced as UTF-8 (lossy); everything else (binary, control,
/// continuation) is base64-encoded for safe transport to the renderer.
pub fn frame_display(
    opcode: &OpCode,
    payload: &[u8],
    is_from_client: bool,
    is_final: bool,
) -> crate::WebSocketFrame {
    let opcode_str = match opcode {
        OpCode::Text => "text",
        OpCode::Binary => "binary",
        OpCode::Close => "close",
        OpCode::Ping => "ping",
        OpCode::Pong => "pong",
        OpCode::Continuation => "continuation",
    };

    let preview_len = payload.len().min(MAX_PAYLOAD_PREVIEW);
    let preview = &payload[..preview_len];
    let payload_str = if *opcode == OpCode::Text {
        String::from_utf8_lossy(preview).to_string()
    } else {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(preview)
    };

    crate::WebSocketFrame {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp: chrono::Utc::now().timestamp_millis() as f64,
        opcode: opcode_str.to_string(),
        is_from_client,
        payload: Some(payload_str),
        payload_size: u32::try_from(payload.len()).unwrap_or(u32::MAX),
        payload_truncated: (payload.len() > preview_len).then_some(true),
        is_final,
    }
}

/// Build a display frame from a fully reassembled (and, if needed, inflated)
/// message payload. Used for permessage-deflate messages where the on-wire
/// frames are compressed but the UI should show plaintext.
pub fn message_to_ws_frame(
    opcode: &OpCode,
    payload: &[u8],
    is_from_client: bool,
) -> crate::WebSocketFrame {
    frame_display(opcode, payload, is_from_client, true)
}

/// Stateful permessage-deflate inflater for one direction of a connection.
///
/// permessage-deflate compresses each WebSocket *message* (not frame) as a raw
/// DEFLATE stream with the trailing empty block (`00 00 FF FF`) removed. With
/// "context takeover" (the default) the LZ77 window persists across messages,
/// so a single `Decompress` is kept for the whole connection. A persistent
/// inflater also correctly decodes `no_context_takeover` streams, so we never
/// need to inspect the negotiated parameters.
pub struct Inflater {
    decompress: Decompress,
}

impl Default for Inflater {
    fn default() -> Self {
        Self::new()
    }
}

impl Inflater {
    pub fn new() -> Self {
        // `false` => raw DEFLATE (no zlib header), as required by RFC 7692.
        Self {
            decompress: Decompress::new(false),
        }
    }

    /// Inflate one compressed message payload back to plaintext.
    pub fn inflate(&mut self, compressed: &[u8]) -> Result<Vec<u8>, String> {
        // Re-append the boundary bytes the sender stripped (RFC 7692 §7.2.2).
        let mut input = Vec::with_capacity(compressed.len() + 4);
        input.extend_from_slice(compressed);
        input.extend_from_slice(&[0x00, 0x00, 0xff, 0xff]);

        let mut out: Vec<u8> = Vec::with_capacity(compressed.len() * 4 + 64);
        let mut in_off = 0usize;

        loop {
            // Give the decoder room to write before each call.
            out.reserve(4096);
            let in_before = self.decompress.total_in();
            let out_before = self.decompress.total_out();
            let status = self
                .decompress
                .decompress_vec(&input[in_off..], &mut out, FlushDecompress::Sync)
                .map_err(|e| format!("permessage-deflate inflate failed: {e}"))?;
            let consumed = (self.decompress.total_in() - in_before) as usize;
            in_off += consumed;
            let produced = self.decompress.total_out() - out_before;

            if out.len() >= MAX_INFLATED_BYTES {
                out.truncate(MAX_INFLATED_BYTES);
                break;
            }
            match status {
                Status::StreamEnd => break,
                Status::Ok | Status::BufError => {
                    // Done once all input is consumed and the decoder stops
                    // producing output.
                    if in_off >= input.len() && produced == 0 {
                        break;
                    }
                    // No forward progress despite remaining input (a truncated or
                    // corrupt stream): bail instead of spinning forever. Output is
                    // never the constraint — we reserve before every call — so a
                    // zero/zero step means the decoder cannot proceed.
                    if consumed == 0 && produced == 0 {
                        break;
                    }
                }
            }
        }

        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compress, Compression, FlushCompress};
    use tokio::io::duplex;
    use tokio::io::AsyncWriteExt;

    /// Compress `data` the permessage-deflate way: raw DEFLATE with a sync flush,
    /// then strip the trailing `00 00 FF FF` boundary the receiver re-adds.
    fn deflate_message(compress: &mut Compress, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        // Feed all input (Flush::None just buffers it into the compressor).
        let mut in_off = 0;
        while in_off < data.len() {
            out.reserve(data.len() + 64);
            let in_before = compress.total_in();
            compress
                .compress_vec(&data[in_off..], &mut out, FlushCompress::None)
                .unwrap();
            in_off += (compress.total_in() - in_before) as usize;
        }
        // A single sync flush finishes the message (one call with ample output
        // space; calling Sync repeatedly would re-emit the empty-block marker
        // forever).
        out.reserve(data.len() + 64);
        compress
            .compress_vec(&[], &mut out, FlushCompress::Sync)
            .unwrap();

        // Strip the trailing empty-block marker the receiver re-adds.
        let len = out.len();
        if len >= 4 && out[len - 4..] == [0x00, 0x00, 0xff, 0xff] {
            out.truncate(len - 4);
        }
        out
    }

    #[test]
    fn frame_display_truncates_large_payload_but_preserves_original_size() {
        let payload = vec![b'x'; MAX_PAYLOAD_PREVIEW + 17];
        let frame = frame_display(&OpCode::Text, &payload, true, true);

        assert_eq!(
            frame.payload.as_ref().map(String::len),
            Some(MAX_PAYLOAD_PREVIEW)
        );
        assert_eq!(frame.payload_size, (MAX_PAYLOAD_PREVIEW + 17) as u32);
        assert_eq!(frame.payload_truncated, Some(true));
    }

    #[test]
    fn inflater_roundtrips_with_context_takeover() {
        let mut compress = Compress::new(Compression::default(), false);
        let mut inflater = Inflater::new();

        // Two messages over the same (context-takeover) stream; the second
        // repeats the first so back-references into the retained window exercise
        // the persistent context.
        let m1 = b"hello permessage-deflate world".to_vec();
        let m2 = b"hello permessage-deflate world again".to_vec();

        let c1 = deflate_message(&mut compress, &m1);
        let c2 = deflate_message(&mut compress, &m2);

        assert_eq!(inflater.inflate(&c1).unwrap(), m1);
        assert_eq!(inflater.inflate(&c2).unwrap(), m2);
    }

    #[test]
    fn inflater_does_not_hang_on_corrupt_input() {
        // Garbage that is not a valid raw-DEFLATE stream must terminate (either
        // Err or a bounded partial result), never spin forever.
        let mut inflater = Inflater::new();
        let _ = inflater.inflate(&[0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22]);

        // Truncated payload (first bytes of a real stream, cut short) must also
        // return rather than loop on a no-progress BufError.
        let mut compress = Compress::new(Compression::default(), false);
        let full = deflate_message(&mut compress, b"a reasonably long compressed message body");
        let mut inflater2 = Inflater::new();
        let _ = inflater2.inflate(&full[..full.len() / 2]);
    }

    #[tokio::test]
    async fn reads_text_frame_without_mask_and_relays_verbatim() {
        // Server-to-client text frame (unmasked): "Hello"
        let frame_data = vec![0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f];

        let (mut client, mut server) = duplex(1024);
        server.write_all(&frame_data).await.unwrap();
        drop(server);

        let frame = read_raw_frame(&mut client).await.unwrap().unwrap();

        assert_eq!(frame.opcode(), Some(OpCode::Text));
        assert!(frame.mask_key.is_none());
        assert!(frame.fin);
        assert_eq!(frame.plain_payload(), b"Hello");
        // Captured bytes are byte-identical to the wire (relayed verbatim).
        assert_eq!(frame.bytes, frame_data);
    }

    #[tokio::test]
    async fn reads_masked_frame_and_preserves_wire_bytes() {
        // Client-to-server text frame (masked): "Test"
        let mask_key = [0xDE, 0xAD, 0xBE, 0xEF];
        let original = b"Test";
        let mut masked_payload = original.to_vec();
        unmask_payload(&mut masked_payload, &mask_key);

        let mut frame_data = vec![0x81, 0x84]; // FIN=1, opcode=1, MASK=1, len=4
        frame_data.extend_from_slice(&mask_key);
        frame_data.extend_from_slice(&masked_payload);

        let (mut client, mut server) = duplex(1024);
        server.write_all(&frame_data).await.unwrap();
        drop(server);

        let frame = read_raw_frame(&mut client).await.unwrap().unwrap();

        assert_eq!(frame.opcode(), Some(OpCode::Text));
        assert!(frame.mask_key.is_some());
        // Display sees the unmasked plaintext...
        assert_eq!(frame.plain_payload(), b"Test");
        // ...but the relay keeps the original masked bytes intact.
        assert_eq!(frame.bytes, frame_data);
    }

    #[tokio::test]
    async fn reads_fragmented_message_as_separate_frames() {
        // First fragment: FIN=0, opcode=0x1 (text), len=5 ("Hello")
        let part1 = vec![0x01, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f];
        // Second fragment: FIN=1, opcode=0x0 (continuation), len=5 ("World")
        let part2 = vec![0x80, 0x05, 0x57, 0x6f, 0x72, 0x6c, 0x64];

        let (mut client, mut server) = duplex(1024);
        server.write_all(&part1).await.unwrap();
        server.write_all(&part2).await.unwrap();
        drop(server);

        let frame1 = read_raw_frame(&mut client).await.unwrap().unwrap();
        assert!(!frame1.fin);
        assert_eq!(frame1.opcode(), Some(OpCode::Text));
        assert_eq!(frame1.plain_payload(), b"Hello");

        let frame2 = read_raw_frame(&mut client).await.unwrap().unwrap();
        assert!(frame2.fin);
        assert_eq!(frame2.opcode(), Some(OpCode::Continuation));
        assert_eq!(frame2.plain_payload(), b"World");
    }

    #[tokio::test]
    async fn relays_reserved_opcode_without_tearing_down() {
        // Reserved opcode 0x3 — a strict parser would reject it. We must relay
        // it verbatim and simply not surface it for display.
        let frame_data = vec![0x83, 0x00];

        let (mut client, mut server) = duplex(1024);
        server.write_all(&frame_data).await.unwrap();
        drop(server);

        let frame = read_raw_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(frame.opcode(), None); // not displayed
        assert_eq!(frame.bytes, frame_data); // but relayed byte-for-byte
    }

    #[tokio::test]
    async fn errors_on_absurd_frame_length() {
        // 8-byte length far beyond MAX_FRAME_BYTES (~2^52): cannot be buffered.
        let frame_data = vec![0x81, 0x7F, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];

        let (mut client, mut server) = duplex(1024);
        server.write_all(&frame_data).await.unwrap();
        drop(server);

        let result = read_raw_frame(&mut client).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("too large"));
    }

    #[tokio::test]
    async fn stalled_large_frame_stays_pending_and_never_preallocates() {
        // Announce a 32 MiB payload but deliver only a few bytes, then hold the
        // connection open. The read must stay pending (growing only by the bytes
        // that arrived) instead of succeeding against a zero-filled buffer.
        let (mut client, mut server) = duplex(1024);
        let mut head = vec![0x81, 0x7F];
        head.extend_from_slice(&(32u64 * 1024 * 1024).to_be_bytes());
        server.write_all(&head).await.unwrap();
        server.write_all(b"partial").await.unwrap();

        let mut read = Box::pin(read_raw_frame(&mut client));
        tokio::select! {
            result = &mut read => {
                panic!("frame read completed before the announced payload arrived: {result:?}")
            }
            _ = tokio::time::sleep(tokio::time::Duration::from_millis(100)) => {}
        }

        // Once the peer goes away mid-payload, the same read fails rather than
        // returning a truncated frame.
        drop(server);
        let result = read.await;
        assert!(matches!(result, Err(e) if e.contains("Failed to read payload")));
    }

    #[tokio::test]
    async fn clean_eof_returns_none() {
        // No bytes at all: a clean close at a frame boundary, not an error.
        let (mut client, server) = duplex(1024);
        drop(server);
        let result = read_raw_frame(&mut client).await.unwrap();
        assert!(result.is_none());
    }
}
