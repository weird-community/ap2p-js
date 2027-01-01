#![deny(unsafe_code)]

//! Pure safe-Rust guest-buffer RPC for running `ap2p-core` inside `wazero`
//! (zero cgo, zero WASI imports required).
//!
//! Only the 5 WASM export attributes (`#[no_mangle]`) carry
//! `#[allow(unsafe_code)]` as required by rustc for `#[no_mangle]`; the
//! implementation itself is 100% safe Rust with zero raw pointer derefs.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

use ap2p_core::blob::{
    canonical_manifest_cid, cidv1_from_base32, cidv1_raw_from_bytes, cidv1_to_base32,
    cidv1_verify_bytes, decode_ap2f_frame, decode_merkle_proof, decrypt_chunk, encode_ap2f_frame,
    encode_merkle_proof, encrypt_chunk, merkle_proof, merkle_root, pack_encrypted_blob_to_car,
    unpack_and_decrypt_car, validate_blob_descriptor_json, validate_blob_url,
    verify_blob_plaintext, verify_merkle_proof, Ap2fFrame, Ap2fKind, BlobDescriptor, BlobKey,
    BLOB_COMBINED_KEY_LEN, CIDV1_RAW_LEN,
};
use ap2p_core::chunking::{
    chunk_id, split_into_chunks, ChunkEncoding, ChunkMessage, ChunkReassembler, ChunkResult,
    DropReason,
};
use ap2p_core::config::{IpPrivacy, MailboxRotation, NamespaceConfig, RoomLimits};
use ap2p_core::derivations::{
    derive_mailbox_key, derive_mailbox_room_id, derive_pubsub_topic, derive_room_id,
    derive_sig_key, is_valid_peer_id, mailbox_bucket_for_write, mailbox_buckets_for_read, to_hex,
    RoomSecret,
};
use ap2p_core::envelope::{open_control, open_mailbox_blob, seal_mailbox_blob, JsonEnvelope};
use ap2p_core::identity::{
    delegation_cert_hash, encode_invite_fragment, encode_multi_invite_fragment, fingerprint,
    pairing_safety_number, parse_invite_fragment, parse_multi_invite_fragment,
    scrubbed_url_without_fragment, verify_bundle_identity, verify_delegation_cert,
    verify_identity_assertion, verify_identity_assertion_at, verify_revocation_tombstone,
    BundleIdentity, DelegationCert, DeviceLinkRequest, Fingerprint, HybridIdentity,
    IdentityAssertion, RevocationStore, RevocationTombstone, EMOJI64,
};
use ap2p_core::ip_privacy::{
    allows_direct_in_mesh, sanitize_and_validate_sdp, scrub_ice_candidate,
};
use ap2p_core::media::{
    decode_sframe_header, encode_sframe_header, format_u64_hex, make_sframe_kid, parse_u64_hex,
    split_sframe_kid, MediaEpochKey, SFrameReceiver, SFrameSender,
};
use ap2p_core::padding::{pad, padded_length, unpad};
use ap2p_core::pq::{
    mlkem1024_decaps, mlkem1024_public, xwing_decaps, xwing_public, EntropySource,
    MLKEM1024_CT_LEN, MLKEM1024_SEED_LEN, X25519_LEN, XWING_CT_LEN, XWING_PUB_LEN, XWING_SEED_LEN,
};
use ap2p_core::replay::ReplayWindow;
use ap2p_core::room::{RoomCommand, RoomEngine, RoomInput};
use ap2p_core::sealed_state::SealedStateGuard;
use ap2p_core::sender_key::{
    unwrap_skey, EphemeralRoomKem, InboundSenderKey, OutboundSenderKey, SkeyMessage,
};
use ap2p_core::session::{
    BeginSeeds, OpenOutcome, PrivateBundle, PublicBundle, Session, TurnSeeds,
};
use ap2p_core::CoreError;
use ap2p_core::MailboxEngine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use hkdf::Hkdf;
use serde_json::{json, Value};
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

struct BufferTable {
    next_id: u32,
    bufs: BTreeMap<u32, Box<[u8]>>,
}

impl BufferTable {
    fn new() -> Self {
        Self {
            next_id: 1,
            bufs: BTreeMap::new(),
        }
    }

    fn alloc(&mut self, data: Box<[u8]>) -> u32 {
        let mut id = self.next_id;
        while self.bufs.contains_key(&id) {
            id = id.wrapping_add(1).max(1);
        }
        self.next_id = id.wrapping_add(1).max(1);
        self.bufs.insert(id, data);
        id
    }

    fn free(&mut self, id: u32) -> Option<Box<[u8]>> {
        self.bufs.remove(&id)
    }
}

enum Handle {
    Config(NamespaceConfig),
    Secret(RoomSecret),
    Replay(ReplayWindow),
    Kem(EphemeralRoomKem),
    SkeyOut(OutboundSenderKey),
    SkeyIn(InboundSenderKey),
    Reassembler(ChunkReassembler),
    Identity(HybridIdentity),
    RevocationStore(RevocationStore),
    Bundle(PrivateBundle),
    Guard(SealedStateGuard),
    Session(Session),
    Mailbox(MailboxEngine),
    Room(RoomEngine),
    MediaEpochKey(MediaEpochKey),
    SFrameSender(SFrameSender),
    SFrameReceiver(SFrameReceiver),
}

struct HandleTable {
    epoch: u8,
    next_id: u32,
    items: BTreeMap<u32, Handle>,
}

impl HandleTable {
    fn new() -> Self {
        Self {
            epoch: 0,
            next_id: 1,
            items: BTreeMap::new(),
        }
    }

    fn insert(&mut self, h: Handle) -> u32 {
        let prefix = (self.epoch as u32) << 24;
        let mut seq = self.next_id & 0x00ff_ffff;
        if seq == 0 {
            seq = 1;
        }
        let mut id = prefix | seq;
        while self.items.contains_key(&id) {
            seq = (seq + 1) & 0x00ff_ffff;
            if seq == 0 {
                seq = 1;
            }
            id = prefix | seq;
        }
        let mut next_seq = (seq + 1) & 0x00ff_ffff;
        if next_seq == 0 {
            next_seq = 1;
        }
        self.next_id = next_seq;
        self.items.insert(id, h);
        id
    }

    fn remove(&mut self, id: u32) {
        self.items.remove(&id);
    }
}

struct State {
    buffers: BufferTable,
    handles: HandleTable,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(State {
            buffers: BufferTable::new(),
            handles: HandleTable::new(),
        })
    })
}

fn lock_state() -> std::sync::MutexGuard<'static, State> {
    state().lock().unwrap_or_else(|e| e.into_inner())
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn ap2p_buf_alloc(len: u32) -> u32 {
    let buf = vec![0u8; len as usize].into_boxed_slice();
    lock_state().buffers.alloc(buf)
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn ap2p_buf_ptr(id: u32) -> u32 {
    lock_state()
        .buffers
        .bufs
        .get(&id)
        .map(|b| b.as_ptr() as usize as u32)
        .unwrap_or(0)
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn ap2p_buf_len(id: u32) -> u32 {
    lock_state()
        .buffers
        .bufs
        .get(&id)
        .map(|b| b.len() as u32)
        .unwrap_or(0)
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn ap2p_buf_free(id: u32) {
    if let Some(mut buf) = lock_state().buffers.free(id) {
        buf.zeroize();
    }
}

/// Deterministic HKDF-SHA-256 counter-mode CSPRNG seeded from fresh host entropy per RPC call.
struct SeededRng {
    seed: [u8; 64],
    counter: u64,
    seeded: bool,
}

impl SeededRng {
    fn from_opt_b64(opt: Option<&str>) -> Result<Self, String> {
        let mut seed = [0u8; 64];
        let mut seeded = false;
        if let Some(b64) = opt {
            let decoded = Zeroizing::new(
                STANDARD
                    .decode(b64)
                    .map_err(|e| format!("bad entropy_b64: {e}"))?,
            );
            if decoded.len() < 64 {
                return Err("entropy_b64 must supply at least 64 bytes".to_string());
            }
            if decoded[..64].iter().all(|&b| b == 0) {
                return Err("entropy_b64 must not be all zeros".to_string());
            }
            seed.copy_from_slice(&decoded[..64]);
            seeded = true;
        }
        Ok(Self {
            seed,
            counter: 0,
            seeded,
        })
    }

    fn is_seeded(&self) -> bool {
        self.seeded
    }
}

impl Drop for SeededRng {
    fn drop(&mut self) {
        self.seed.zeroize();
    }
}

impl EntropySource for SeededRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) {
        if !self.seeded {
            // Unreachable when dispatch validates entropy upfront; never panic across WASM ABI.
            dest.zeroize();
            return;
        }
        let hk = Hkdf::<Sha256>::new(Some(&self.counter.to_be_bytes()), &self.seed);
        let mut offset = 0usize;
        while offset < dest.len() {
            let mut block = Zeroizing::new([0u8; 32]);
            let _ = hk.expand(&offset.to_be_bytes(), &mut block[..]);
            let take = (dest.len() - offset).min(32);
            dest[offset..offset + take].copy_from_slice(&block[..take]);
            offset += take;
        }
        self.counter = self.counter.wrapping_add(1);
    }
}

fn op_requires_entropy(op: &str) -> bool {
    matches!(
        op,
        "secret_generate"
            | "generate_peer_id"
            | "kem_generate"
            | "identity_generate"
            | "identity_create_device_link_request"
            | "identity_issue_delegation_cert"
            | "identity_issue_revocation_tombstone"
            | "identity_assert_for_room"
            | "identity_sign_bundle"
            | "bundle_generate"
            | "bundle_sign_with_identity"
            | "session_begin"
            | "session_prepare_turn"
            | "session_seal"
            | "session_open"
            | "session_export_sealed"
            | "mailbox_build_deposit"
            | "mailbox_build_revocation_deposit"
            | "room_new"
            | "room_handle_input"
            | "room_send_json_to"
            | "room_send_binary_to"
            | "room_import_revocations_store"
            | "room_sync_from_revocations"
            | "room_enable_media"
            | "room_rotate_media_epoch"
            | "blob_key_generate"
    )
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn ap2p_invoke(req_id: u32) -> u32 {
    let (opt_req_buf, mut handles) = {
        let mut guard = lock_state();
        let req_buf = guard.buffers.free(req_id);
        let cur_epoch = guard.handles.epoch;
        let handles = std::mem::replace(
            &mut guard.handles,
            HandleTable {
                epoch: cur_epoch,
                next_id: 1,
                items: BTreeMap::new(),
            },
        );
        (req_buf, handles)
    };
    let Some(mut req_buf) = opt_req_buf else {
        let mut guard = lock_state();
        guard.handles = handles;
        let resp = json!({ "ok": false, "err": "invalid request buffer id" })
            .to_string()
            .into_bytes()
            .into_boxed_slice();
        return guard.buffers.alloc(resp);
    };

    let outcome = (|| -> Result<Value, String> {
        let req_utf8 = std::str::from_utf8(&req_buf).map_err(|_| "bad UTF-8".to_string())?;
        let req: Value = serde_json::from_str(req_utf8).map_err(d_json)?;
        let op = req
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing op".to_string())?;
        let entropy_b64 = req.get("entropy_b64").and_then(Value::as_str);
        let args = req.get("args").unwrap_or(&Value::Null);
        let mut rng = SeededRng::from_opt_b64(entropy_b64)?;
        if op_requires_entropy(op) && !rng.is_seeded() {
            return Err(format!(
                "op '{op}' requires non-empty 64-byte host entropy_b64"
            ));
        }
        dispatch(&mut handles, op, args, &mut rng)
    })();
    req_buf.zeroize();
    drop(req_buf);

    let resp = match outcome {
        Ok(res) => json!({ "ok": true, "res": res }),
        Err(err) => json!({ "ok": false, "err": err }),
    };
    let bytes = resp.to_string().into_bytes().into_boxed_slice();
    let mut guard = lock_state();
    guard.handles = handles;
    guard.buffers.alloc(bytes)
}

#[inline(never)]
fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string arg '{key}'"))
}

#[inline(never)]
fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

#[inline(never)]
fn req_u32(args: &Value, key: &str) -> Result<u32, String> {
    args.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing u32 arg '{key}'"))
        .and_then(|v| u32::try_from(v).map_err(|_| format!("arg '{key}' out of u32 range")))
}

#[inline(never)]
fn req_u64(args: &Value, key: &str) -> Result<u64, String> {
    args.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing u64 arg '{key}'"))
}

#[inline(never)]
fn opt_str_strict<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(format!("invalid string arg '{key}'")),
    }
}

#[inline(never)]
fn opt_u64(args: &Value, key: &str) -> Result<Option<u64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| format!("invalid u64 arg '{key}'")),
    }
}

#[inline(never)]
fn opt_u32(args: &Value, key: &str) -> Result<Option<u32>, String> {
    match opt_u64(args, key)? {
        None => Ok(None),
        Some(v) => u32::try_from(v)
            .map(Some)
            .map_err(|_| format!("arg '{key}' out of u32 range")),
    }
}

#[inline(never)]
fn req_bool(args: &Value, key: &str) -> Result<bool, String> {
    args.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("missing bool arg '{key}'"))
}

#[inline(never)]
fn req_bytes(args: &Value, key: &str) -> Result<Zeroizing<Vec<u8>>, String> {
    let s = req_str(args, key)?;
    STANDARD
        .decode(s)
        .map(Zeroizing::new)
        .map_err(|e| format!("bad base64 arg '{key}': {e}"))
}

fn exact<const N: usize>(bytes: &[u8], label: &str) -> Result<[u8; N], String> {
    exact_check(bytes, N, label)?;
    let mut out = [0u8; N];
    out.copy_from_slice(bytes);
    Ok(out)
}

#[inline(never)]
fn exact_check(bytes: &[u8], n: usize, label: &str) -> Result<(), String> {
    if bytes.len() == n {
        Ok(())
    } else {
        Err(format!("{label} must be exactly {n} bytes"))
    }
}

fn b64(bytes: &[u8]) -> Value {
    Value::String(STANDARD.encode(bytes))
}

fn parse_rotation(mode: &str, lookback_days: u32) -> Result<MailboxRotation, String> {
    match mode {
        "daily_utc" => Ok(MailboxRotation::DailyUtc { lookback_days }),
        "static" => Ok(MailboxRotation::Static),
        _ => Err(format!("invalid mailbox rotation mode: {mode}")),
    }
}

fn parse_chunk_enc(enc: &str) -> Result<ChunkEncoding, String> {
    match enc {
        "json" => Ok(ChunkEncoding::Json),
        "bin" => Ok(ChunkEncoding::Bin),
        _ => Err(format!("invalid chunk encoding: {enc}")),
    }
}

fn parse_ip_privacy(s: &str) -> Result<IpPrivacy, String> {
    match s {
        "ws_only" => Ok(IpPrivacy::WsOnly),
        "turn_only" => Ok(IpPrivacy::TurnOnly),
        "trusted_direct" => Ok(IpPrivacy::TrustedDirect),
        "direct" => Ok(IpPrivacy::Direct),
        _ => Err(format!("invalid ip_privacy mode: {s}")),
    }
}

fn drop_reason_str(r: DropReason) -> &'static str {
    match r {
        DropReason::InvalidChunk => "invalid_chunk",
        DropReason::Conflict => "conflict",
        DropReason::ByteLimitExceeded => "byte_limit_exceeded",
        DropReason::ConcurrencyLimit => "concurrency_limit",
        DropReason::Expired => "expired",
    }
}

fn get_cfg(h: &HandleTable, id: u32) -> Result<NamespaceConfig, String> {
    match h.items.get(&id) {
        Some(Handle::Config(c)) => Ok(c.clone()),
        _ => Err(inv_handle("config")),
    }
}

fn get_secret(h: &HandleTable, id: u32) -> Result<RoomSecret, String> {
    match h.items.get(&id) {
        Some(Handle::Secret(s)) => Ok(s.clone()),
        _ => Err(inv_handle("secret")),
    }
}

fn get_identity(h: &HandleTable, id: u32) -> Result<&HybridIdentity, String> {
    match h.items.get(&id) {
        Some(Handle::Identity(i)) => Ok(i),
        _ => Err(inv_handle("identity")),
    }
}

fn get_revocations(h: &HandleTable, id: u32) -> Result<&RevocationStore, String> {
    match h.items.get(&id) {
        Some(Handle::RevocationStore(s)) => Ok(s),
        _ => Err(inv_handle("revocations")),
    }
}

fn get_bundle(h: &HandleTable, id: u32) -> Result<&PrivateBundle, String> {
    match h.items.get(&id) {
        Some(Handle::Bundle(b)) => Ok(b),
        _ => Err(inv_handle("bundle")),
    }
}

fn get_guard(h: &HandleTable, id: u32) -> Result<&SealedStateGuard, String> {
    match h.items.get(&id) {
        Some(Handle::Guard(g)) => Ok(g),
        _ => Err(inv_handle("guard")),
    }
}

fn get_guard_mut(h: &mut HandleTable, id: u32) -> Result<&mut SealedStateGuard, String> {
    match h.items.get_mut(&id) {
        Some(Handle::Guard(g)) => Ok(g),
        _ => Err(inv_handle("guard")),
    }
}

fn get_session(h: &HandleTable, id: u32) -> Result<&Session, String> {
    match h.items.get(&id) {
        Some(Handle::Session(s)) => Ok(s),
        _ => Err(inv_handle("session")),
    }
}

fn get_session_mut(h: &mut HandleTable, id: u32) -> Result<&mut Session, String> {
    match h.items.get_mut(&id) {
        Some(Handle::Session(s)) => Ok(s),
        _ => Err(inv_handle("session")),
    }
}

fn get_kem_ref(h: &HandleTable, id: u32) -> Result<&EphemeralRoomKem, String> {
    match h.items.get(&id) {
        Some(Handle::Kem(k)) => Ok(k),
        _ => Err(inv_handle("kem")),
    }
}

fn parse_poll_items(items_json: &str) -> Result<Vec<(String, Vec<u8>)>, String> {
    let val: Value = serde_json::from_str(items_json).map_err(d_json)?;
    let arr = val
        .as_array()
        .ok_or_else(|| "items_json must be array".to_string())?;
    let mut out = Vec::with_capacity(arr.len());
    for it in arr {
        let seq = it
            .get("seq")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing seq".to_string())?;
        let p = it
            .get("payload_b64")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing payload_b64".to_string())?;
        if let Ok(bytes) = STANDARD.decode(p) {
            out.push((seq.to_string(), bytes));
        }
    }
    Ok(out)
}

fn ri_opt_str(v: &Value, k: &str) -> Result<Option<String>, String> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(format!("invalid string '{k}'")),
    }
}

fn parse_room_input(input_json: &str) -> Result<RoomInput, String> {
    let v: Value = serde_json::from_str(input_json).map_err(d_json)?;
    let ty = req_str(&v, "type")?;
    match ty {
        "roster_update" => {
            let arr = v
                .get("peers")
                .and_then(Value::as_array)
                .ok_or_else(|| "missing peers".to_string())?;
            let mut peers = Vec::with_capacity(arr.len());
            for p in arr {
                peers.push(
                    p.as_str()
                        .ok_or_else(|| "peer must be string".to_string())?
                        .to_string(),
                );
            }
            Ok(RoomInput::RosterUpdate { peers })
        }
        "ws_signal" => Ok(RoomInput::WsSignal {
            from: req_str(&v, "from")?.to_string(),
            payload: req_str(&v, "payload")?.to_string(),
        }),
        "dc_text" => Ok(RoomInput::DcText {
            from: req_str(&v, "from")?.to_string(),
            text: req_str(&v, "text")?.to_string(),
        }),
        "dc_binary" => Ok(RoomInput::DcBinary {
            from: req_str(&v, "from")?.to_string(),
            data: STANDARD
                .decode(req_str(&v, "data_b64")?)
                .map_err(d_b64)?,
        }),
        "dc_open" => Ok(RoomInput::DcOpen {
            peer_id: req_str(&v, "peer_id")?.to_string(),
        }),
        "dc_closed" => Ok(RoomInput::DcClosed {
            peer_id: req_str(&v, "peer_id")?.to_string(),
        }),
        "pubsub_frame" => Ok(RoomInput::PubsubFrame {
            from: req_str(&v, "from")?.to_string(),
            payload: req_str(&v, "payload")?.to_string(),
        }),
        "local_offer" => Ok(RoomInput::LocalOffer {
            peer_id: req_str(&v, "peer_id")?.to_string(),
            sdp: req_str(&v, "sdp")?.to_string(),
        }),
        "local_answer" => Ok(RoomInput::LocalAnswer {
            peer_id: req_str(&v, "peer_id")?.to_string(),
            sdp: req_str(&v, "sdp")?.to_string(),
        }),
        "local_ice_candidate" => {
            let sdp_mline_index = match v.get("sdp_mline_index") {
                None | Some(Value::Null) => None,
                Some(n) => Some(
                    u32::try_from(
                        n.as_u64()
                            .ok_or_else(|| "invalid sdp_mline_index".to_string())?,
                    )
                    .map_err(|_| "invalid sdp_mline_index".to_string())?,
                ),
            };
            Ok(RoomInput::LocalIceCandidate {
                peer_id: req_str(&v, "peer_id")?.to_string(),
                candidate: ri_opt_str(&v, "candidate")?,
                sdp_mid: ri_opt_str(&v, "sdp_mid")?,
                sdp_mline_index,
            })
        }
        "send_json" => Ok(RoomInput::SendJson {
            payload: v
                .get("payload")
                .cloned()
                .ok_or_else(|| "missing payload".to_string())?,
        }),
        "send_binary" => Ok(RoomInput::SendBinary {
            data: STANDARD
                .decode(req_str(&v, "data_b64")?)
                .map_err(d_b64)?,
        }),
        "set_peer_direct_trust" => Ok(RoomInput::SetPeerDirectTrust {
            peer_id: req_str(&v, "peer_id")?.to_string(),
            trusted: req_bool(&v, "trusted")?,
        }),
        "set_has_turn_servers" => Ok(RoomInput::SetHasTurnServers {
            available: req_bool(&v, "available")?,
        }),
        "send_revocation" => Ok(RoomInput::SendRevocation {
            tombstone: v
                .get("tombstone")
                .and_then(RevocationTombstone::from_value)
                .ok_or_else(|| "invalid tombstone".to_string())?,
        }),
        "ingest_revocation" => Ok(RoomInput::IngestRevocation {
            tombstone: v
                .get("tombstone")
                .and_then(RevocationTombstone::from_value)
                .ok_or_else(|| "invalid tombstone".to_string())?,
        }),
        "pin_root" => Ok(RoomInput::PinRoot {
            root_fingerprint_hex: req_str(&v, "root_fingerprint_hex")?.to_string(),
        }),
        "import_revocations" => Ok(RoomInput::ImportRevocations {
            store_json: req_str(&v, "store_json")?.to_string(),
        }),
        "enable_media" => Ok(RoomInput::EnableMedia {
            enabled: v
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| "missing enabled".to_string())?,
        }),
        "send_media_signal" => Ok(RoomInput::SendMediaSignal {
            to: req_str(&v, "to")?.to_string(),
            payload: v
                .get("payload")
                .cloned()
                .ok_or_else(|| "missing payload".to_string())?,
        }),
        "timer_tick" => Ok(RoomInput::TimerTick),
        other => Err(format!("unknown room input type: {other}")),
    }
}

#[inline(never)]
fn make_obj(pairs: &mut [(&str, Value)]) -> Value {
    let mut m = serde_json::Map::new();
    for (k, v) in pairs.iter_mut() {
        m.insert((*k).to_string(), std::mem::replace(v, Value::Null));
    }
    Value::Object(m)
}

#[inline(never)]
fn fp_val(fp: Fingerprint) -> Value {
    make_obj(&mut [
        ("hex", Value::String(fp.hex)),
        ("emoji", Value::String(fp.emoji)),
    ])
}

fn opt_s(s: Option<String>) -> Value {
    s.map_or(Value::Null, Value::String)
}

fn command_to_value(cmd: RoomCommand) -> Value {
    match cmd {
        RoomCommand::SendWsSignal { to, payload } => make_obj(&mut [
            ("type", Value::String("send_ws_signal".to_string())),
            ("to", Value::String(to)),
            ("payload", Value::String(payload)),
        ]),
        RoomCommand::SendDcText { to, text } => make_obj(&mut [
            ("type", Value::String("send_dc_text".to_string())),
            ("to", Value::String(to)),
            ("text", Value::String(text)),
        ]),
        RoomCommand::SendDcBinary { to, data } => make_obj(&mut [
            ("type", Value::String("send_dc_binary".to_string())),
            ("to", Value::String(to)),
            ("data_b64", b64(&data)),
        ]),
        RoomCommand::SendPubsub { topic, payload } => make_obj(&mut [
            ("type", Value::String("send_pubsub".to_string())),
            ("topic", Value::String(topic)),
            ("payload", Value::String(payload)),
        ]),
        RoomCommand::CreatePeerConnection {
            peer_id,
            channel_label,
            relay_only,
            ice_restart,
        } => make_obj(&mut [
            ("type", Value::String("create_peer_connection".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("channel_label", Value::String(channel_label)),
            ("relay_only", Value::Bool(relay_only)),
            ("ice_restart", Value::Bool(ice_restart)),
        ]),
        RoomCommand::CreateOffer { peer_id } => make_obj(&mut [
            ("type", Value::String("create_offer".to_string())),
            ("peer_id", Value::String(peer_id)),
        ]),
        RoomCommand::CreateAnswer {
            peer_id,
            remote_sdp,
        } => make_obj(&mut [
            ("type", Value::String("create_answer".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("remote_sdp", Value::String(remote_sdp)),
        ]),
        RoomCommand::SetRemoteAnswer {
            peer_id,
            remote_sdp,
        } => make_obj(&mut [
            ("type", Value::String("set_remote_answer".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("remote_sdp", Value::String(remote_sdp)),
        ]),
        RoomCommand::AddIceCandidate {
            peer_id,
            candidate,
            sdp_mid,
            sdp_mline_index,
        } => make_obj(&mut [
            ("type", Value::String("add_ice_candidate".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("candidate", opt_s(candidate)),
            ("sdp_mid", opt_s(sdp_mid)),
            ("sdp_mline_index", sdp_mline_index.map_or(Value::Null, |n| Value::Number(n.into()))),
        ]),
        RoomCommand::ClosePeerConnection { peer_id } => make_obj(&mut [
            ("type", Value::String("close_peer_connection".to_string())),
            ("peer_id", Value::String(peer_id)),
        ]),
        RoomCommand::EmitPeerVerified {
            peer_id,
            identity,
            delegation,
        } => make_obj(&mut [
            ("type", Value::String("emit_peer_verified".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("identity", identity.map_or(Value::Null, fp_val)),
            ("delegation", delegation.map_or(Value::Null, |d| d.to_value())),
        ]),
        RoomCommand::EmitIdentityRevoked { root, tombstone } => make_obj(&mut [
            ("type", Value::String("emit_identity_revoked".to_string())),
            ("root", fp_val(root)),
            ("tombstone", tombstone.to_value()),
        ]),
        RoomCommand::EmitSelfDelegationInvalid { reason } => make_obj(&mut [
            ("type", Value::String("emit_self_delegation_invalid".to_string())),
            ("reason", Value::String(reason)),
        ]),
        RoomCommand::EmitPeerLeft { peer_id } => make_obj(&mut [
            ("type", Value::String("emit_peer_left".to_string())),
            ("peer_id", Value::String(peer_id)),
        ]),
        RoomCommand::EmitMessage { from, payload } => make_obj(&mut [
            ("type", Value::String("emit_message".to_string())),
            ("from", Value::String(from)),
            ("payload", payload),
        ]),
        RoomCommand::EmitBinary { from, data } => make_obj(&mut [
            ("type", Value::String("emit_binary".to_string())),
            ("from", Value::String(from)),
            ("data_b64", b64(&data)),
        ]),
        RoomCommand::EmitAssemblyDropped { from, id, reason } => make_obj(&mut [
            ("type", Value::String("emit_assembly_dropped".to_string())),
            ("from", Value::String(from)),
            ("id", Value::String(id)),
            ("reason", Value::String(drop_reason_str(reason).to_string())),
        ]),
        RoomCommand::EmitDirectPolicyChanged {
            peer_id,
            allow_direct,
        } => make_obj(&mut [
            ("type", Value::String("emit_direct_policy_changed".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("allow_direct", Value::Bool(allow_direct)),
        ]),
        RoomCommand::EmitMediaEpochChanged {
            peer_id,
            epoch,
            gen,
            purge_prior,
        } => make_obj(&mut [
            ("type", Value::String("emit_media_epoch_changed".to_string())),
            ("peer_id", Value::String(peer_id)),
            ("epoch", Value::String(epoch)),
            ("gen", Value::Number(gen.into())),
            ("purge_prior", Value::Bool(purge_prior)),
        ]),
        RoomCommand::EmitMediaSignal { from, payload } => make_obj(&mut [
            ("type", Value::String("emit_media_signal".to_string())),
            ("from", Value::String(from)),
            ("payload", payload),
        ]),
    }
}

#[inline(never)]
fn core_peer_err(e: CoreError, peer_id: &str) -> String {
    match e {
        CoreError::PeerNotVerified => format!("PEER_NOT_FOUND:{peer_id}"),
        other => other.to_string(),
    }
}

#[inline(never)]
fn dep_val(bucket: String, mailbox_room_id: String, blob: Vec<u8>) -> Value {
    make_obj(&mut [
        ("bucket", Value::String(bucket)),
        ("mailbox_room_id", Value::String(mailbox_room_id)),
        ("blob_b64", b64(&blob)),
    ])
}

#[inline(never)]
fn export_val(blob: Vec<u8>, generation: u64, save_token: [u8; 16]) -> Value {
    make_obj(&mut [
        ("blob_b64", b64(&blob)),
        ("generation", Value::Number(generation.into())),
        ("save_token_b64", b64(&save_token)),
    ])
}

#[inline(never)]
fn target_val(bucket: String, mailbox_room_id: String, after_seq: String) -> Value {
    make_obj(&mut [
        ("bucket", Value::String(bucket)),
        ("mailbox_room_id", Value::String(mailbox_room_id)),
        ("after_seq", Value::String(after_seq)),
    ])
}

#[inline(never)]
fn open_outcome_val(o: OpenOutcome) -> Value {
    match o {
        OpenOutcome::Opened(pt) => make_obj(&mut [
            ("status", Value::String("opened".to_string())),
            ("plaintext_b64", b64(&pt)),
        ]),
        OpenOutcome::Again => make_obj(&mut [("status", Value::String("again".to_string()))]),
        OpenOutcome::Drop => make_obj(&mut [("status", Value::String("drop".to_string()))]),
    }
}

#[inline(never)]
fn handle_json(id: u32) -> Value {
    make_obj(&mut [("handle", Value::Number(id.into()))])
}

#[inline(never)]
fn inv_handle(kind: &str) -> String {
    format!("invalid {kind} handle")
}

#[inline(never)]
fn d_core(e: CoreError) -> String {
    e.to_string()
}

#[inline(never)]
fn d_json(e: serde_json::Error) -> String {
    e.to_string()
}

#[inline(never)]
fn d_b64(e: base64::DecodeError) -> String {
    e.to_string()
}

#[inline(never)]
fn str_to_val(s: &str) -> Result<Value, String> {
    serde_json::from_str(s).map_err(d_json)
}

fn to_val_json<T: serde::Serialize>(v: &T) -> Result<Value, String> {
    let s = serde_json::to_string(v).map_err(d_json)?;
    str_to_val(&s)
}

#[inline(never)]
fn parse_cmd_list(cmds: Vec<RoomCommand>) -> Value {
    Value::Array(cmds.into_iter().map(command_to_value).collect())
}

fn dispatch(
    h: &mut HandleTable,
    op: &str,
    a: &Value,
    rng: &mut SeededRng,
) -> Result<Value, String> {
    if let Some(sub) = op.strip_prefix("room_") {
        return dispatch_room(h, sub, a, rng);
    }
    if let Some(sub) = op.strip_prefix("session_") {
        return dispatch_session(h, sub, a, rng);
    }
    if let Some(sub) = op.strip_prefix("identity_") {
        return dispatch_identity(h, sub, a, rng);
    }
    if let Some(sub) = op.strip_prefix("revocations_") {
        return dispatch_revocations(h, sub, a);
    }
    if let Some(sub) = op.strip_prefix("mailbox_") {
        return dispatch_mailbox(h, sub, a, rng);
    }
    if let Some(sub) = op.strip_prefix("sframe_") {
        return dispatch_sframe(h, sub, a);
    }
    if let Some(sub) = op.strip_prefix("blob_") {
        return dispatch_blob(sub, a, rng);
    }
    if let Some(sub) = op.strip_prefix("bundle_") {
        return dispatch_bundle(h, sub, a, rng);
    }
    if let Some(sub) = op.strip_prefix("skey_") {
        return dispatch_skey(h, sub, a);
    }
    dispatch_misc(h, op, a, rng)
}

#[inline(never)]
fn dispatch_room(h: &mut HandleTable, sub: &str, a: &Value, rng: &mut SeededRng) -> Result<Value, String> {
    match sub {
        "new" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let self_peer_id = req_str(a, "self_peer_id")?.to_string();
            let identity = match a.get("identity").and_then(Value::as_u64) {
                Some(id_h) if id_h > 0 => {
                    let id_u32 =
                        u32::try_from(id_h).map_err(|_| "bad identity handle".to_string())?;
                    Some(get_identity(h, id_u32)?.clone())
                }
                _ => None,
            };
            let privacy = parse_ip_privacy(req_str(a, "ip_privacy")?)?;
            let has_turn = req_bool(a, "has_turn_servers")?;
            let limits: RoomLimits = match opt_str(a, "limits_json") {
                Some(ls) if !ls.trim().is_empty() => {
                    serde_json::from_str(ls).map_err(d_json)?
                }
                _ => RoomLimits::default(),
            };
            let now_ms = req_u64(a, "now_ms")?;
            let engine = RoomEngine::new(
                c,
                s,
                self_peer_id,
                identity,
                privacy,
                has_turn,
                limits,
                now_ms,
                rng,
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({
                "handle": h.insert(Handle::Room(engine)),
            }))
        }

        "info" => {
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(json!({
                "room_id": r.room_id(),
                "pubsub_topic": r.pubsub_topic(),
                "self_peer_id": r.self_peer_id(),
                "recommended_tick_ms": r.recommended_tick_ms(),
            }))
        }

        "verified_peers" => {
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(json!(r.verified_peers()))
        }

        "peer_allow_direct" => {
            let peer = req_str(a, "peer_id")?;
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(Value::Bool(r.peer_allow_direct(peer)))
        }

        "peer_delegation" => {
            let peer = req_str(a, "peer_id")?;
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(match r.peer_delegation(peer) {
                Some(d) => d.to_value(),
                None => Value::Null,
            })
        }

        "peer_public_keys" => {
            let peer = req_str(a, "peer_id")?;
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(match r.peer_public_keys(peer) {
                Some(pk) => to_val_json(&pk).unwrap_or(Value::Null),
                None => Value::Null,
            })
        }

        "peer_transport" => {
            let peer = req_str(a, "peer_id")?;
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(match r.peer_transport(peer) {
                Some(t) => Value::String(t.to_string()),
                None => Value::Null,
            })
        }

        "drain_pending_commands" => {
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(parse_cmd_list(r.drain_pending_commands()))
        }

        "send_json_to" => {
            let now_ms = req_u64(a, "now_ms")?;
            let to = req_str(a, "to")?.to_string();
            let payload: Value =
                serde_json::from_str(req_str(a, "payload_json")?).map_err(d_json)?;
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let cmds = r
                .send_json_to(now_ms, rng, &to, payload)
                .map_err(|e| core_peer_err(e, &to))?;
            Ok(parse_cmd_list(cmds))
        }

        "send_binary_to" => {
            let now_ms = req_u64(a, "now_ms")?;
            let to = req_str(a, "to")?.to_string();
            let data = req_bytes(a, "data")?;
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let cmds = r
                .send_binary_to(now_ms, rng, &to, &data)
                .map_err(|e| core_peer_err(e, &to))?;
            Ok(parse_cmd_list(cmds))
        }

        "revocations_json" => {
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(Value::String(r.revocations_json()))
        }

        "self_delegation_usable" => {
            let now_ms = req_u64(a, "now_ms")?;
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(Value::Bool(r.self_delegation_usable(now_ms)))
        }

        "pin_root" => {
            let hex = req_str(a, "root_fp_hex")?.to_string();
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            r.pin_root(&hex).map_err(d_core)?;
            Ok(Value::Null)
        }

        "import_revocations_store" => {
            let now_ms = req_u64(a, "now_ms")?;
            let room_h = req_u32(a, "handle")?;
            let rev_h = req_u32(a, "revocations")?;
            if room_h == rev_h {
                return Err("room and revocation store handles must differ".to_string());
            }
            let Some(Handle::RevocationStore(store)) = h.items.remove(&rev_h) else {
                return Err(inv_handle("revocations"));
            };
            let res = match h.items.get_mut(&room_h) {
                Some(Handle::Room(r)) => r
                    .import_revocations_from_store(now_ms, rng, &store)
                    .map_err(d_core),
                _ => Err(inv_handle("room")),
            };
            h.items.insert(rev_h, Handle::RevocationStore(store));
            let cmds: Vec<Value> = res?.into_iter().map(command_to_value).collect();
            Ok(Value::Array(cmds))
        }

        "sync_from_revocations" => {
            let now_ms = req_u64(a, "now_ms")?;
            let room_h = req_u32(a, "handle")?;
            let rev_h = req_u32(a, "revocations")?;
            if room_h == rev_h {
                return Err("room and revocation store handles must differ".to_string());
            }
            let Some(Handle::RevocationStore(store)) = h.items.remove(&rev_h) else {
                return Err(inv_handle("revocations"));
            };
            let res = match h.items.get_mut(&room_h) {
                Some(Handle::Room(r)) => r
                    .sync_from_revocations(now_ms, rng, &store)
                    .map_err(d_core),
                _ => Err(inv_handle("room")),
            };
            h.items.insert(rev_h, Handle::RevocationStore(store));
            let cmds: Vec<Value> = res?.into_iter().map(command_to_value).collect();
            Ok(Value::Array(cmds))
        }

        "export_revocations_into" => {
            let room_h = req_u32(a, "handle")?;
            let rev_h = req_u32(a, "revocations")?;
            if room_h == rev_h {
                return Err("room and revocation store handles must differ".to_string());
            }
            let Some(Handle::RevocationStore(mut store)) = h.items.remove(&rev_h) else {
                return Err(inv_handle("revocations"));
            };
            let res = match h.items.get(&room_h) {
                Some(Handle::Room(r)) => r
                    .export_revocations_into(&mut store)
                    .map_err(d_core),
                _ => Err(inv_handle("room")),
            };
            h.items.insert(rev_h, Handle::RevocationStore(store));
            res?;
            Ok(Value::Null)
        }

        "enable_media" => {
            let now_ms = req_u64(a, "now_ms")?;
            let enabled = req_bool(a, "enabled")?;
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let cmds: Vec<Value> = r
                .enable_media(now_ms, rng, enabled)
                .into_iter()
                .map(command_to_value)
                .collect();
            Ok(Value::Array(cmds))
        }

        "media_enabled" => {
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(Value::Bool(r.media_enabled()))
        }

        "rotate_media_epoch" => {
            let now_ms = req_u64(a, "now_ms")?;
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let cmds: Vec<Value> = r
                .rotate_media_epoch(now_ms, rng)
                .into_iter()
                .map(command_to_value)
                .collect();
            Ok(Value::Array(cmds))
        }

        "send_media_signal" => {
            let now_ms = req_u64(a, "now_ms")?;
            let to = req_str(a, "to")?.to_string();
            let payload = a
                .get("payload")
                .cloned()
                .ok_or_else(|| "missing payload".to_string())?;
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let cmds: Vec<Value> = r
                .send_media_signal(now_ms, &to, &payload)
                .into_iter()
                .map(command_to_value)
                .collect();
            Ok(Value::Array(cmds))
        }

        "outbound_media_key" => {
            let now_ms = req_u64(a, "now_ms")?;
            let key = {
                let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                    return Err(inv_handle("room"));
                };
                r.outbound_media_key(now_ms).map_err(d_core)?
            };
            Ok(handle_json(h.insert(Handle::MediaEpochKey(key))))
        }

        "inbound_media_key" => {
            let now_ms = req_u64(a, "now_ms")?;
            let pid = req_str(a, "peer_id")?.to_string();
            let key = {
                let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                    return Err(inv_handle("room"));
                };
                r.inbound_media_key(&pid, now_ms)
            };
            Ok(match key {
                Some(k) => handle_json(h.insert(Handle::MediaEpochKey(k))),
                None => Value::Null,
            })
        }

        "peer_media_rtc_policy" => {
            let now_ms = req_u64(a, "now_ms")?;
            let pid = req_str(a, "peer_id")?.to_string();
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let p = r.peer_media_rtc_policy(&pid, now_ms);
            Ok(json!({ "allowed": p.allowed, "relay_only": p.relay_only }))
        }

        "peer_safety_number" => {
            let now_ms = req_u64(a, "now_ms")?;
            let pid = req_str(a, "peer_id")?.to_string();
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(match r.peer_safety_number(&pid, now_ms) {
                Some(groups) => json!(groups),
                None => Value::Null,
            })
        }

        "media_safety_number" => {
            let now_ms = req_u64(a, "now_ms")?;
            let Some(Handle::Room(r)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            Ok(match r.media_safety_number(now_ms) {
                Some(groups) => json!(groups),
                None => Value::Null,
            })
        }

        "handle_input" => {
            let now_ms = req_u64(a, "now_ms")?;
            let input = parse_room_input(req_str(a, "input_json")?)?;
            let Some(Handle::Room(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("room"));
            };
            let out_cmds = match input {
                RoomInput::ImportRevocations { store_json } => r
                    .import_revocations(now_ms, rng, &store_json)
                    .map_err(d_core)?,
                RoomInput::PinRoot {
                    root_fingerprint_hex,
                } => {
                    r.pin_root(&root_fingerprint_hex)
                        .map_err(d_core)?;
                    Vec::new()
                }
                RoomInput::SendRevocation { tombstone } => r
                    .send_revocation(now_ms, rng, tombstone)
                    .map_err(d_core)?,
                RoomInput::IngestRevocation { tombstone } => r
                    .ingest_revocation(now_ms, rng, tombstone)
                    .map_err(d_core)?,
                other => r.handle_input(now_ms, rng, other),
            };
            Ok(parse_cmd_list(out_cmds))
        }

        _ => Err(format!("unknown op: room_{sub}")),
    }
}

#[inline(never)]
fn dispatch_session(h: &mut HandleTable, sub: &str, a: &Value, rng: &mut SeededRng) -> Result<Value, String> {
    match sub {
        "begin" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let me = get_bundle(h, req_u32(a, "me")?)?;
            let my_id = match opt_str(a, "my_id_json") {
                Some(s) => {
                    Some(serde_json::from_str::<BundleIdentity>(s).map_err(d_json)?)
                }
                None => None,
            };
            let their: PublicBundle = serde_json::from_str(req_str(a, "their_bundle_json")?)
                .map_err(|e| e.to_string())?;
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev = match opt_u32(a, "revocations")? {
                Some(rh) if rh > 0 => Some(get_revocations(h, rh)?),
                _ => None,
            };
            let s = Session::begin_at(&c, me, my_id, &their, req_str(a, "context")?, now, rev, rng)
                .ok_or_else(|| "session begin failed".to_string())?;
            Ok(handle_json(h.insert(Handle::Session(s))))
        }

        "begin_with_seeds" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let me = get_bundle(h, req_u32(a, "me")?)?;
            let my_id = match opt_str(a, "my_id_json") {
                Some(s) => {
                    Some(serde_json::from_str::<BundleIdentity>(s).map_err(d_json)?)
                }
                None => None,
            };
            let their: PublicBundle = serde_json::from_str(req_str(a, "their_bundle_json")?)
                .map_err(|e| e.to_string())?;
            let seeds = BeginSeeds {
                ek: exact(&req_bytes(a, "ek")?, "ek")?,
                xw_encap: exact(&req_bytes(a, "xw_encap")?, "xw_encap")?,
                mk_encap: exact(&req_bytes(a, "mk_encap")?, "mk_encap")?,
                dh_ratchet: exact(&req_bytes(a, "dh_ratchet")?, "dh_ratchet")?,
                kem_ratchet: exact(&req_bytes(a, "kem_ratchet")?, "kem_ratchet")?,
            };
            let s =
                Session::begin_with_seeds(&c, me, my_id, &their, req_str(a, "context")?, &seeds)
                    .ok_or_else(|| "session begin_with_seeds failed".to_string())?;
            Ok(handle_json(h.insert(Handle::Session(s))))
        }

        "accept" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let me = get_bundle(h, req_u32(a, "me")?)?;
            let my_id = match opt_str(a, "my_id_json") {
                Some(s) => {
                    Some(serde_json::from_str::<BundleIdentity>(s).map_err(d_json)?)
                }
                None => None,
            };
            let env = req_bytes(a, "envelope")?;
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev = match opt_u32(a, "revocations")? {
                Some(rh) if rh > 0 => Some(get_revocations(h, rh)?),
                _ => None,
            };
            let Some((s, pt)) =
                Session::accept_at(&c, me, my_id, &env, req_str(a, "context")?, now, rev)
            else {
                return Ok(Value::Null);
            };
            let sh = h.insert(Handle::Session(s));
            Ok(json!({ "handle": sh, "plaintext_b64": STANDARD.encode(pt) }))
        }

        "prepare_turn" => {
            let s = get_session_mut(h, req_u32(a, "handle")?)?;
            s.prepare_responder_turn(rng).map_err(d_core)?;
            Ok(Value::Null)
        }

        "prepare_turn_with_seeds" => {
            let seeds = TurnSeeds {
                dh_ratchet: exact(&req_bytes(a, "dh_ratchet")?, "dh_ratchet")?,
                kem_ratchet: exact(&req_bytes(a, "kem_ratchet")?, "kem_ratchet")?,
                xw_encap: exact(&req_bytes(a, "xw_encap")?, "xw_encap")?,
                auth_encap: exact(&req_bytes(a, "auth_encap")?, "auth_encap")?,
            };
            let s = get_session_mut(h, req_u32(a, "handle")?)?;
            s.prepare_responder_turn_with_seeds(&seeds)
                .map_err(d_core)?;
            Ok(Value::Null)
        }

        "can_seal" => Ok(Value::Bool(
            get_session(h, req_u32(a, "handle")?)?.can_seal(),
        )),

        "seal" => {
            let pt = req_bytes(a, "plaintext")?;
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev_h = opt_u32(a, "revocations")?;
            let sh = req_u32(a, "handle")?;
            let target = match (opt_str(a, "their_bundle_json"), opt_str(a, "context")) {
                (Some(b), Some(ctx)) => Some((
                    serde_json::from_str::<PublicBundle>(b).map_err(d_json)?,
                    ctx.to_string(),
                )),
                _ => None,
            };
            let valid = match rev_h {
                Some(rh) if rh > 0 => {
                    let r = get_revocations(h, rh)?;
                    get_session(h, sh)?.is_delegation_valid(now, Some(r))
                }
                _ => get_session(h, sh)?.is_delegation_valid(now, None),
            };
            if !valid {
                return Err("session delegation expired or revoked".to_string());
            }
            let s = get_session_mut(h, sh)?;
            let env = s
                .seal(target.as_ref().map(|(b, c)| (b, c.as_str())), &pt, rng)
                .map_err(d_core)?;
            Ok(b64(&env))
        }

        "seal_with_nonce" => {
            let pt = req_bytes(a, "plaintext")?;
            let nonce: [u8; 16] = exact(&req_bytes(a, "nonce")?, "nonce")?;
            let target = match (opt_str(a, "their_bundle_json"), opt_str(a, "context")) {
                (Some(b), Some(ctx)) => Some((
                    serde_json::from_str::<PublicBundle>(b).map_err(d_json)?,
                    ctx.to_string(),
                )),
                _ => None,
            };
            let s = get_session_mut(h, req_u32(a, "handle")?)?;
            let env = s
                .seal_with_nonce(target.as_ref().map(|(b, c)| (b, c.as_str())), &pt, &nonce)
                .map_err(d_core)?;
            Ok(b64(&env))
        }

        "open" => {
            let env = req_bytes(a, "envelope")?;
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev_h = opt_u32(a, "revocations")?;
            let sh = req_u32(a, "handle")?;
            let valid = match rev_h {
                Some(rh) if rh > 0 => {
                    let r = get_revocations(h, rh)?;
                    get_session(h, sh)?.is_delegation_valid(now, Some(r))
                }
                _ => get_session(h, sh)?.is_delegation_valid(now, None),
            };
            if !valid {
                return Ok(open_outcome_val(OpenOutcome::Drop));
            }
            let s = get_session_mut(h, sh)?;
            Ok(open_outcome_val(s.open(&env, rng)))
        }

        "peer_delegation_valid" => {
            let now = opt_u64(a, "now_unix_s")?;
            let rev = match opt_u32(a, "revocations")? {
                Some(rh) if rh > 0 => Some(get_revocations(h, rh)?),
                _ => None,
            };
            Ok(Value::Bool(
                get_session(h, req_u32(a, "handle")?)?.is_delegation_valid(now, rev),
            ))
        }

        "open_with_seeds" => {
            let env = req_bytes(a, "envelope")?;
            let seeds = TurnSeeds {
                dh_ratchet: exact(&req_bytes(a, "dh_ratchet")?, "dh_ratchet")?,
                kem_ratchet: exact(&req_bytes(a, "kem_ratchet")?, "kem_ratchet")?,
                xw_encap: exact(&req_bytes(a, "xw_encap")?, "xw_encap")?,
                auth_encap: exact(&req_bytes(a, "auth_encap")?, "auth_encap")?,
            };
            let s = get_session_mut(h, req_u32(a, "handle")?)?;
            Ok(open_outcome_val(s.open_with_seeds(&env, &seeds)))
        }

        "matches_header_tag" => {
            let env = req_bytes(a, "envelope")?;
            Ok(Value::Bool(
                get_session(h, req_u32(a, "handle")?)?.matches_header_tag(&env),
            ))
        }

        "safety_number" => Ok(Value::String(
            get_session(h, req_u32(a, "handle")?)?
                .safety_number()
                .join(" "),
        )),

        "safety_number_groups" => {
            Ok(json!(get_session(h, req_u32(a, "handle")?)?.safety_number()))
        }

        "hash_b64" => Ok(b64(&get_session(h, req_u32(a, "handle")?)?.session_hash())),

        "peer_identity" => Ok(
            match get_session(h, req_u32(a, "handle")?)?.peer_identity() {
                Some(fp) => to_val_json(&fp).unwrap_or(Value::Null),
                None => Value::Null,
            },
        ),

        "peer_delegation" => Ok(
            match get_session(h, req_u32(a, "handle")?)?.peer_delegation() {
                Some(d) => d.to_value(),
                None => Value::Null,
            },
        ),

        "export_sealed" => {
            let k: [u8; 32] = exact(&req_bytes(a, "storage_key")?, "storage_key")?;
            let sh = req_u32(a, "handle")?;
            let gh = req_u32(a, "guard")?;
            if sh == gh {
                return Err("session and guard handles must differ".to_string());
            }
            let Some(Handle::Guard(mut g)) = h.items.remove(&gh) else {
                return Err(inv_handle("guard"));
            };
            let res = match h.items.get(&sh) {
                Some(Handle::Session(s)) => {
                    s.export_sealed(&k, &mut g, rng).map_err(d_core)
                }
                _ => Err(inv_handle("session")),
            };
            h.items.insert(gh, Handle::Guard(g));
            let (blob, generation, save_token) = res?;
            Ok(export_val(blob, generation, save_token))
        }

        "export_sealed_deterministic" => {
            let k: [u8; 32] = exact(&req_bytes(a, "storage_key")?, "storage_key")?;
            let nonce: [u8; 12] = exact(&req_bytes(a, "nonce")?, "nonce")?;
            let tok: [u8; 16] = exact(&req_bytes(a, "save_token")?, "save_token")?;
            let sh = req_u32(a, "handle")?;
            let gh = req_u32(a, "guard")?;
            if sh == gh {
                return Err("session and guard handles must differ".to_string());
            }
            let Some(Handle::Guard(mut g)) = h.items.remove(&gh) else {
                return Err(inv_handle("guard"));
            };
            let res = match h.items.get(&sh) {
                Some(Handle::Session(s)) => s
                    .export_sealed_deterministic(&k, &mut g, &nonce, &tok)
                    .map_err(d_core),
                _ => Err(inv_handle("session")),
            };
            h.items.insert(gh, Handle::Guard(g));
            let (blob, generation, out_tok) = res?;
            Ok(export_val(blob, generation, out_tok))
        }

        "import_sealed" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let k: [u8; 32] = exact(&req_bytes(a, "storage_key")?, "storage_key")?;
            let blob = req_bytes(a, "blob")?;
            let expected = get_guard(h, req_u32(a, "expected_guard")?)?;
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev = match opt_u32(a, "revocations")? {
                Some(rh) if rh > 0 => Some(get_revocations(h, rh)?),
                _ => None,
            };
            let (s, g) = Session::import_sealed_at(&c, &k, &blob, expected, now, rev)
                .map_err(d_core)?;
            let sh = h.insert(Handle::Session(s));
            let gh = h.insert(Handle::Guard(g));
            Ok(make_obj(&mut [
                ("session", Value::Number(sh.into())),
                ("guard", Value::Number(gh.into())),
            ]))
        }

        _ => Err(format!("unknown op: session_{sub}")),
    }
}

#[inline(never)]
fn dispatch_identity(h: &mut HandleTable, sub: &str, a: &Value, rng: &mut SeededRng) -> Result<Value, String> {
    match sub {
        "generate" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            Ok(handle_json(h.insert(Handle::Identity(HybridIdentity::generate(rng, &c)))))
        }

        "from_seed" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let s: [u8; 32] = exact(&req_bytes(a, "seed")?, "identity seed")?;
            Ok(handle_json(h.insert(Handle::Identity(HybridIdentity::from_seed(&s, &c)))))
        }

        "from_seed_b64url" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let id = HybridIdentity::from_seed_b64url(req_str(a, "seed_b64url")?, &c)
                .map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::Identity(id))))
        }

        "from_key_seeds" => {
            let ed_buf = req_bytes(a, "ed_seed")?;
            let ml_buf = req_bytes(a, "mldsa_seed")?;
            let ed: Zeroizing<[u8; 32]> = Zeroizing::new(exact(&ed_buf, "ed25519 seed")?);
            let ml: Zeroizing<[u8; 32]> = Zeroizing::new(exact(&ml_buf, "mldsa65 seed")?);
            let id = HybridIdentity::from_key_seeds(&ed, &ml).map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::Identity(id))))
        }

        "from_key_seeds_b64url" => {
            let id = HybridIdentity::from_key_seeds_b64url(
                req_str(a, "ed_seed_b64url")?,
                req_str(a, "mldsa_seed_b64url")?,
            )
            .map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::Identity(id))))
        }

        "ed_pub" => Ok(b64(get_identity(h, req_u32(a, "handle")?)?.ed_pub())),

        "mldsa_pub" => Ok(b64(get_identity(h, req_u32(a, "handle")?)?.mldsa_pub())),

        "fingerprint" => to_val_json(
            &get_identity(h, req_u32(a, "handle")?)?.fingerprint(),
        ),

        "effective_fingerprint" => to_val_json(
            &get_identity(h, req_u32(a, "handle")?)?.effective_fingerprint(),
        ),

        "delegation" => Ok(match get_identity(h, req_u32(a, "handle")?)?.delegation() {
            Some(c) => c.to_value(),
            None => Value::Null,
        }),

        "with_delegation" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let cert = DelegationCert::from_json_str(req_str(a, "cert_json")?)
                .ok_or_else(|| "invalid cert json".to_string())?;
            let id = get_identity(h, req_u32(a, "handle")?)?
                .clone()
                .with_delegation(&c, cert)
                .map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::Identity(id))))
        }

        "create_device_link_request" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let req = get_identity(h, req_u32(a, "handle")?)?
                .create_device_link_request(&c, req_str(a, "device_label")?, rng)
                .map_err(d_core)?;
            Ok(req.to_value())
        }

        "issue_delegation_cert" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let req = DeviceLinkRequest::from_json_str(req_str(a, "req_json")?)
                .ok_or_else(|| "invalid link request json".to_string())?;
            let cert = get_identity(h, req_u32(a, "handle")?)?
                .issue_delegation_cert(
                    &c,
                    &req,
                    req_u64(a, "serial")?,
                    req_u64(a, "issued_at")?,
                    req_u64(a, "expires_at")?,
                    req_u32(a, "capabilities")?,
                    rng,
                )
                .map_err(|e| e.to_string())?;
            Ok(cert.to_value())
        }

        "issue_revocation_tombstone" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let rev_dev = opt_str_strict(a, "revoked_device_hex")?.map(str::to_string);
            let rev_ser = opt_u64(a, "revoked_serial")?;
            let tomb = get_identity(h, req_u32(a, "handle")?)?
                .issue_revocation_tombstone(
                    &c,
                    req_u64(a, "rev_seq")?,
                    req_u64(a, "issued_at")?,
                    rev_dev,
                    rev_ser,
                    req_u64(a, "min_valid_serial")?,
                    rng,
                )
                .map_err(|e| e.to_string())?;
            Ok(tomb.to_value())
        }

        "assert_for_room" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let id = get_identity(h, req_u32(a, "handle")?)?;
            let rk_bytes = Zeroizing::new(
                URL_SAFE_NO_PAD
                    .decode(req_str(a, "rk_b64url")?)
                    .map_err(|e| format!("bad rk_b64url: {e}"))?,
            );
            let rk: [u8; XWING_PUB_LEN] = exact(&rk_bytes, "rk_b64url")?;
            let assertion = id
                .assert_for_room(&c, req_str(a, "room_id")?, req_str(a, "peer_id")?, &rk, rng)
                .map_err(d_core)?;
            Ok(to_val_json(&assertion)?)
        }

        "assert_deterministic" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let id = get_identity(h, req_u32(a, "handle")?)?;
            let rk_bytes = Zeroizing::new(
                URL_SAFE_NO_PAD
                    .decode(req_str(a, "rk_b64url")?)
                    .map_err(|e| format!("bad rk_b64url: {e}"))?,
            );
            let rk: [u8; XWING_PUB_LEN] = exact(&rk_bytes, "rk_b64url")?;
            let ss: [u8; 32] = exact(&req_bytes(a, "mldsa_sign_seed")?, "mldsa_sign_seed")?;
            let assertion = id
                .assert_for_room_deterministic(
                    &c,
                    req_str(a, "room_id")?,
                    req_str(a, "peer_id")?,
                    &rk,
                    &ss,
                )
                .map_err(d_core)?;
            Ok(to_val_json(&assertion)?)
        }

        "sign_bundle" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let id = get_identity(h, req_u32(a, "handle")?)?;
            let kx: [u8; 32] = exact(&req_bytes(a, "kx")?, "kx")?;
            let xw: [u8; 1216] = exact(&req_bytes(a, "xw")?, "xw")?;
            let mk: [u8; 1568] = exact(&req_bytes(a, "mk")?, "mk")?;
            let bid = id
                .sign_bundle(&c, &kx, &xw, &mk, rng)
                .map_err(d_core)?;
            Ok(to_val_json(&bid)?)
        }

        "sign_bundle_deterministic" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let id = get_identity(h, req_u32(a, "handle")?)?;
            let kx: [u8; 32] = exact(&req_bytes(a, "kx")?, "kx")?;
            let xw: [u8; 1216] = exact(&req_bytes(a, "xw")?, "xw")?;
            let mk: [u8; 1568] = exact(&req_bytes(a, "mk")?, "mk")?;
            let ss: [u8; 32] = exact(&req_bytes(a, "mldsa_sign_seed")?, "mldsa_sign_seed")?;
            let bid = id
                .sign_bundle_deterministic(&c, &kx, &xw, &mk, &ss)
                .map_err(d_core)?;
            Ok(to_val_json(&bid)?)
        }

        _ => Err(format!("unknown op: identity_{sub}")),
    }
}

#[inline(never)]
fn dispatch_revocations(h: &mut HandleTable, sub: &str, a: &Value) -> Result<Value, String> {
    match sub {
        "new" => {
            Ok(handle_json(h.insert(Handle::RevocationStore(RevocationStore::new()))))
        }

        "from_json" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let s = RevocationStore::from_json(&c, req_str(a, "store_json")?)
                .map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::RevocationStore(s))))
        }

        "to_json" => Ok(Value::String(
            get_revocations(h, req_u32(a, "handle")?)?
                .to_json()
                .map_err(d_core)?,
        )),

        "pin_root" => {
            let hex = req_str(a, "root_fp_hex")?.to_string();
            let Some(Handle::RevocationStore(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("revocations"));
            };
            s.pin_root(&hex).map_err(d_core)?;
            Ok(Value::Null)
        }

        "unpin_root" => {
            let hex = req_str(a, "root_fp_hex")?.to_string();
            let Some(Handle::RevocationStore(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("revocations"));
            };
            s.unpin_root(&hex);
            Ok(Value::Null)
        }

        "is_pinned" => Ok(Value::Bool(
            get_revocations(h, req_u32(a, "handle")?)?.is_pinned(req_str(a, "root_fp_hex")?),
        )),

        "ingest" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let tomb = RevocationTombstone::from_json_str(req_str(a, "tombstone_json")?)
                .ok_or_else(|| "invalid tombstone json".to_string())?;
            let Some(Handle::RevocationStore(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("revocations"));
            };
            Ok(Value::Bool(s.ingest(&c, &tomb).map_err(d_core)?))
        }

        "ingest_tracked" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let tomb = RevocationTombstone::from_json_str(req_str(a, "tombstone_json")?)
                .ok_or_else(|| "invalid tombstone json".to_string())?;
            let Some(Handle::RevocationStore(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("revocations"));
            };
            Ok(Value::Bool(
                s.ingest_tracked(&c, &tomb).map_err(d_core)?,
            ))
        }

        "observe_root" => {
            let hex = req_str(a, "root_fp_hex")?.to_string();
            let Some(Handle::RevocationStore(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("revocations"));
            };
            s.observe_root(&hex).map_err(d_core)?;
            Ok(Value::Null)
        }

        "is_cert_revoked" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let cert = DelegationCert::from_json_str(req_str(a, "cert_json")?)
                .ok_or_else(|| "invalid cert json".to_string())?;
            Ok(Value::Bool(
                get_revocations(h, req_u32(a, "handle")?)?.is_cert_revoked(&c, &cert),
            ))
        }

        "generation" => Ok(json!(
            get_revocations(h, req_u32(a, "handle")?)?.generation()
        )),

        "min_valid_serial" => Ok(json!(
            get_revocations(h, req_u32(a, "handle")?)?.min_valid_serial(req_str(a, "root_fp_hex")?)
        )),

        _ => Err(format!("unknown op: revocations_{sub}")),
    }
}

#[inline(never)]
fn dispatch_mailbox(h: &mut HandleTable, sub: &str, a: &Value, rng: &mut SeededRng) -> Result<Value, String> {
    match sub {
        "bucket_for_write" => {
            let rot = parse_rotation(req_str(a, "mode")?, req_u32(a, "lookback_days")?)?;
            Ok(Value::String(mailbox_bucket_for_write(
                req_u64(a, "unix_epoch_s")?,
                rot,
            )))
        }

        "buckets_for_read" => {
            let rot = parse_rotation(req_str(a, "mode")?, req_u32(a, "lookback_days")?)?;
            Ok(json!(mailbox_buckets_for_read(
                req_u64(a, "unix_epoch_s")?,
                rot
            )))
        }

        "new" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let rot = parse_rotation(req_str(a, "rotation_mode")?, req_u32(a, "lookback_days")?)?;
            Ok(handle_json(h.insert(Handle::Mailbox(MailboxEngine::new(c, s, rot)))))
        }

        "build_deposit" => {
            let now_s = req_u64(a, "now_unix_s")?;
            let inner = req_str(a, "inner_json")?;
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let dep = m
                .build_deposit(now_s, inner, rng)
                .map_err(d_core)?;
            Ok(dep_val(dep.bucket, dep.mailbox_room_id, dep.blob))
        }

        "build_deposit_with_iv" => {
            let now_s = req_u64(a, "now_unix_s")?;
            let inner = req_str(a, "inner_json")?;
            let iv: [u8; 12] = exact(&req_bytes(a, "random_iv")?, "random_iv")?;
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let dep = m
                .build_deposit_with_iv(now_s, inner, &iv)
                .map_err(d_core)?;
            Ok(dep_val(dep.bucket, dep.mailbox_room_id, dep.blob))
        }

        "build_revocation_deposit" => {
            let now_s = req_u64(a, "now_unix_s")?;
            let tomb = RevocationTombstone::from_json_str(req_str(a, "tombstone_json")?)
                .ok_or_else(|| "invalid tombstone json".to_string())?;
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let dep = m
                .build_revocation_deposit(now_s, &tomb, rng)
                .map_err(d_core)?;
            Ok(dep_val(dep.bucket, dep.mailbox_room_id, dep.blob))
        }

        "poll_targets" => {
            let now_s = req_u64(a, "now_unix_s")?;
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let targets: Vec<Value> = m
                .poll_targets(now_s)
                .into_iter()
                .map(|t| target_val(t.bucket, t.mailbox_room_id, t.after_seq))
                .collect();
            Ok(Value::Array(targets))
        }

        "poll_targets_for" => {
            let endpoint_id = req_str(a, "endpoint_id")?;
            let now_s = req_u64(a, "now_unix_s")?;
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let targets: Vec<Value> = m
                .poll_targets_for(endpoint_id, now_s)
                .into_iter()
                .map(|t| target_val(t.bucket, t.mailbox_room_id, t.after_seq))
                .collect();
            Ok(Value::Array(targets))
        }

        "ingest_polled" => {
            let bucket = req_str(a, "bucket")?;
            let oldest = opt_str(a, "oldest_seq");
            let decoded = parse_poll_items(req_str(a, "items_json")?)?;
            let refs: Vec<(&str, &[u8])> = decoded
                .iter()
                .map(|(s, b)| (s.as_str(), b.as_slice()))
                .collect();
            let Some(Handle::Mailbox(m)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let msgs = m.ingest_polled(bucket, oldest, &refs);
            Ok(Value::Array(msgs))
        }

        "ingest_polled_for" => {
            let endpoint_id = req_str(a, "endpoint_id")?;
            let bucket = req_str(a, "bucket")?;
            let oldest = opt_str(a, "oldest_seq");
            let decoded = parse_poll_items(req_str(a, "items_json")?)?;
            let refs: Vec<(&str, &[u8])> = decoded
                .iter()
                .map(|(s, b)| (s.as_str(), b.as_slice()))
                .collect();
            let Some(Handle::Mailbox(m)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let msgs = m.ingest_polled_for(endpoint_id, bucket, oldest, &refs);
            Ok(Value::Array(msgs))
        }

        "ingest_polled_items_for" => {
            let endpoint_id = req_str(a, "endpoint_id")?;
            let bucket = req_str(a, "bucket")?;
            let oldest = opt_str(a, "oldest_seq");
            let decoded = parse_poll_items(req_str(a, "items_json")?)?;
            let refs: Vec<(&str, &[u8])> = decoded
                .iter()
                .map(|(s, b)| (s.as_str(), b.as_slice()))
                .collect();
            let Some(Handle::Mailbox(m)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            let items = m
                .ingest_polled_items_for(endpoint_id, bucket, oldest, &refs)
                .into_iter()
                .map(|it| json!({ "bucket": it.bucket, "seq": it.seq, "value": it.value }))
                .collect();
            Ok(Value::Array(items))
        }

        "open_blob_in_bucket" => {
            let bucket = req_str(a, "bucket")?;
            let blob = req_bytes(a, "blob")?;
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            Ok(match m.open_blob_in_bucket(bucket, &blob) {
                Some(v) => Value::String(serde_json::to_string(&v).unwrap_or_default()),
                None => Value::Null,
            })
        }

        "set_cursor_for" => {
            let endpoint_id = req_str(a, "endpoint_id")?;
            let bucket = req_str(a, "bucket")?;
            let seq = req_str(a, "seq")?;
            let Some(Handle::Mailbox(m)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            m.set_cursor_for(endpoint_id, bucket, seq).map_err(d_core)?;
            Ok(Value::Null)
        }

        "export_cursors" => {
            let Some(Handle::Mailbox(m)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            Ok(Value::String(m.export_cursors_json().map_err(d_core)?))
        }

        "import_cursors" => {
            let cursors = req_str(a, "cursors_json")?;
            let Some(Handle::Mailbox(m)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("mailbox"));
            };
            m.import_cursors_json(cursors).map_err(d_core)?;
            Ok(Value::Null)
        }

        _ => Err(format!("unknown op: mailbox_{sub}")),
    }
}

#[inline(never)]
fn dispatch_sframe(h: &mut HandleTable, sub: &str, a: &Value) -> Result<Value, String> {
    match sub {
        "make_kid" => {
            let epoch: [u8; 4] = exact(&req_bytes(a, "epoch")?, "epoch")?;
            let step = req_u32(a, "ratchet_step")?;
            let slot = u8::try_from(req_u32(a, "stream_slot")?)
                .map_err(|_| "invalid stream_slot".to_string())?;
            let kid = make_sframe_kid(epoch, step, slot).map_err(d_core)?;
            Ok(Value::String(format_u64_hex(kid)))
        }

        "split_kid" => {
            let kid = parse_u64_hex(req_str(a, "kid_hex")?).map_err(d_core)?;
            let (epoch, step, slot) = split_sframe_kid(kid);
            Ok(json!({
                "epoch_b64": STANDARD.encode(epoch),
                "ratchet_step": step,
                "stream_slot": slot,
            }))
        }

        "encode_header" => {
            let kid = parse_u64_hex(req_str(a, "kid_hex")?).map_err(d_core)?;
            let ctr = parse_u64_hex(req_str(a, "ctr_hex")?).map_err(d_core)?;
            Ok(b64(&encode_sframe_header(kid, ctr)))
        }

        "decode_header" => {
            let bytes = req_bytes(a, "bytes")?;
            Ok(match decode_sframe_header(&bytes) {
                Some(hdr) => json!({
                    "kid_hex": format_u64_hex(hdr.kid),
                    "ctr_hex": format_u64_hex(hdr.ctr),
                    "encoded_len": hdr.encoded_len,
                }),
                None => Value::Null,
            })
        }

        "sender_new" => {
            let slot = u8::try_from(req_u32(a, "stream_slot")?)
                .map_err(|_| "invalid stream_slot".to_string())?;
            let key_opt = match a.get("epoch_key") {
                None | Some(Value::Null) => None,
                Some(_) => {
                    let kh = req_u32(a, "epoch_key")?;
                    let Some(Handle::MediaEpochKey(k)) = h.items.get(&kh) else {
                        return Err(inv_handle("media epoch key"));
                    };
                    Some(k.clone())
                }
            };
            let s = match key_opt {
                Some(ref k) => SFrameSender::new(k, slot).map_err(d_core)?,
                None => SFrameSender::new_empty(slot),
            };
            Ok(handle_json(h.insert(Handle::SFrameSender(s))))
        }

        "sender_install_epoch" => {
            let sh = req_u32(a, "handle")?;
            let kh = req_u32(a, "epoch_key")?;
            if sh == kh {
                return Err("handles must differ".to_string());
            }
            let Some(Handle::MediaEpochKey(k)) = h.items.get(&kh) else {
                return Err(inv_handle("media epoch key"));
            };
            let kc = k.clone();
            let Some(Handle::SFrameSender(s)) = h.items.get_mut(&sh) else {
                return Err(inv_handle("sframe sender"));
            };
            let kid = s.install_epoch(&kc).map_err(d_core)?;
            Ok(Value::String(format_u64_hex(kid)))
        }

        "sender_ratchet" => {
            let Some(Handle::SFrameSender(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe sender"));
            };
            let kid = s.ratchet_forward().map_err(d_core)?;
            Ok(Value::String(format_u64_hex(kid)))
        }

        "sender_seal" => {
            let frame = req_bytes(a, "frame")?;
            let meta = req_bytes(a, "metadata")?;
            let prefix = req_u32(a, "unencrypted_prefix_bytes")? as usize;
            let Some(Handle::SFrameSender(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe sender"));
            };
            let out = s.seal(&frame, &meta, prefix).map_err(d_core)?;
            Ok(b64(&out))
        }

        "sender_info" => {
            let Some(Handle::SFrameSender(s)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe sender"));
            };
            Ok(json!({
                "active": s.is_active(),
                "kid_hex": s.current_kid().map(format_u64_hex),
                "ratchet_step": s.ratchet_step(),
                "ctr_hex": format_u64_hex(s.ctr()),
            }))
        }

        "sender_clear" => {
            let Some(Handle::SFrameSender(s)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe sender"));
            };
            s.clear();
            Ok(Value::Null)
        }

        "receiver_new" => {
            let r = SFrameReceiver::new(req_str(a, "sender_peer_id")?)
                .map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::SFrameReceiver(r))))
        }

        "receiver_install_epoch" => {
            let rh = req_u32(a, "handle")?;
            let kh = req_u32(a, "epoch_key")?;
            let now_ms = req_u64(a, "now_ms")?;
            let purge_prior = req_bool(a, "purge_prior")?;
            if rh == kh {
                return Err("handles must differ".to_string());
            }
            let Some(Handle::MediaEpochKey(k)) = h.items.get(&kh) else {
                return Err(inv_handle("media epoch key"));
            };
            let kc = k.clone();
            let Some(Handle::SFrameReceiver(r)) = h.items.get_mut(&rh) else {
                return Err(inv_handle("sframe receiver"));
            };
            let ok = r
                .install_epoch(&kc, now_ms, purge_prior)
                .map_err(d_core)?;
            Ok(Value::Bool(ok))
        }

        "receiver_open" => {
            let now_ms = req_u64(a, "now_ms")?;
            let frame = req_bytes(a, "frame")?;
            let meta = req_bytes(a, "metadata")?;
            let prefix = req_u32(a, "unencrypted_prefix_bytes")? as usize;
            let Some(Handle::SFrameReceiver(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe receiver"));
            };
            Ok(match r.open(now_ms, &frame, &meta, prefix) {
                Some(pt) => b64(&pt),
                None => Value::Null,
            })
        }

        "receiver_purge_prior" => {
            let Some(Handle::SFrameReceiver(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe receiver"));
            };
            r.purge_prior_epochs();
            Ok(Value::Null)
        }

        "receiver_clear" => {
            let Some(Handle::SFrameReceiver(r)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("sframe receiver"));
            };
            r.clear();
            Ok(Value::Null)
        }

        _ => Err(format!("unknown op: sframe_{sub}")),
    }
}

#[inline(never)]
fn dispatch_blob(sub: &str, a: &Value, rng: &mut SeededRng) -> Result<Value, String> {
    match sub {
        "key_generate" => {
            let mut raw = Zeroizing::new(vec![0u8; BLOB_COMBINED_KEY_LEN]);
            rng.fill_bytes(&mut raw);
            let key = BlobKey::from_combined(&raw).map_err(d_core)?;
            Ok(Value::String(key.to_b64url()))
        }

        "pack_car" => {
            let pt = req_bytes(a, "plaintext")?;
            let key = BlobKey::from_b64url(req_str(a, "key_b64url")?).map_err(d_core)?;
            let chunk_size = req_u32(a, "chunk_size")?;
            let (desc, car) =
                pack_encrypted_blob_to_car(&pt, &key, chunk_size).map_err(d_core)?;
            let desc_json =
                String::from_utf8(desc.encode_json().map_err(d_core)?)
                    .map_err(|_| "utf8 error".to_string())?;
            Ok(json!({ "descriptor_json": desc_json, "car_b64": STANDARD.encode(car) }))
        }

        "unpack_car" => {
            let car = req_bytes(a, "car_bytes")?;
            let desc_json = req_str(a, "descriptor_json")?;
            let max_car = req_u32(a, "max_car_bytes")? as usize;
            let desc = BlobDescriptor::decode_json(desc_json.as_bytes(), false)
                .map_err(d_core)?;
            let pt = unpack_and_decrypt_car(&car, &desc, max_car).map_err(d_core)?;
            Ok(b64(&pt))
        }

        "verify_plaintext" => {
            let desc_json = req_str(a, "descriptor_json")?;
            let pt = req_bytes(a, "plaintext")?;
            let ok = BlobDescriptor::decode_json(desc_json.as_bytes(), true)
                .map(|d| verify_blob_plaintext(&d, &pt))
                .unwrap_or(false);
            Ok(Value::Bool(ok))
        }

        "encrypt_chunk" => {
            let key = BlobKey::from_b64url(req_str(a, "key_b64url")?).map_err(d_core)?;
            let ct = encrypt_chunk(
                &key,
                req_u32(a, "chunk_size")?,
                req_u64(a, "total_size")?,
                req_u32(a, "index")?,
                req_bool(a, "is_last")?,
                &req_bytes(a, "plaintext")?,
            )
            .map_err(d_core)?;
            Ok(b64(&ct))
        }

        "decrypt_chunk" => {
            let key = BlobKey::from_b64url(req_str(a, "key_b64url")?).map_err(d_core)?;
            Ok(
                match decrypt_chunk(
                    &key,
                    req_u32(a, "chunk_size")?,
                    req_u64(a, "total_size")?,
                    req_u32(a, "index")?,
                    req_bool(a, "is_last")?,
                    &req_bytes(a, "ciphertext")?,
                ) {
                    Some(pt) => b64(&pt),
                    None => Value::Null,
                },
            )
        }

        "merkle_root" => {
            let list: Vec<String> =
                serde_json::from_str(req_str(a, "leaves_json")?).map_err(d_json)?;
            let leaves: Result<Vec<Vec<u8>>, _> = list
                .into_iter()
                .map(|s| STANDARD.decode(s).map_err(d_b64))
                .collect();
            Ok(b64(&merkle_root(&leaves?)))
        }

        "merkle_proof" => {
            let list: Vec<String> =
                serde_json::from_str(req_str(a, "leaves_json")?).map_err(d_json)?;
            let leaves: Result<Vec<Vec<u8>>, _> = list
                .into_iter()
                .map(|s| STANDARD.decode(s).map_err(d_b64))
                .collect();
            let proof = merkle_proof(&leaves?, req_u32(a, "index")? as usize)
                .map_err(d_core)?;
            Ok(b64(&encode_merkle_proof(&proof).map_err(d_core)?))
        }

        "verify_merkle_proof" => {
            let leaf = req_bytes(a, "leaf_bytes")?;
            let proof_bytes = req_bytes(a, "proof_bytes")?;
            let expected = req_bytes(a, "expected_root")?;
            let ok = <[u8; 32]>::try_from(expected.as_slice())
                .ok()
                .and_then(|root| decode_merkle_proof(&proof_bytes).map(|p| (root, p)))
                .map(|(root, p)| verify_merkle_proof(&leaf, &p, &root))
                .unwrap_or(false);
            Ok(Value::Bool(ok))
        }

        "validate_url" => Ok(Value::Bool(validate_blob_url(req_str(a, "url")?))),

        "validate_descriptor_json" => {
            let bytes = req_bytes(a, "bytes")?;
            let max_size = req_u64(a, "max_size")?;
            let allow_url = req_bool(a, "allow_url")?;
            match validate_blob_descriptor_json(&bytes, max_size, allow_url)
                .ok()
                .and_then(|d| d.encode_json().ok())
                .and_then(|v| String::from_utf8(v).ok())
            {
                Some(s) => Ok(Value::String(s)),
                None => Ok(Value::Null),
            }
        }

        "canonical_manifest_cid" => {
            let chunk_size = req_u32(a, "chunk_size")?;
            let total_size = req_u64(a, "total_size")?;
            let merkle_root_b64 = req_str(a, "merkle_root")?;
            let chunk_cids: Vec<String> =
                serde_json::from_str(req_str(a, "chunk_cids_json")?).map_err(d_json)?;
            Ok(Value::String(
                canonical_manifest_cid(chunk_size, total_size, merkle_root_b64, &chunk_cids)
                    .map_err(d_core)?,
            ))
        }

        _ => Err(format!("unknown op: blob_{sub}")),
    }
}

#[inline(never)]
fn dispatch_bundle(h: &mut HandleTable, sub: &str, a: &Value, rng: &mut SeededRng) -> Result<Value, String> {
    match sub {
        "generate" => {
            Ok(handle_json(h.insert(Handle::Bundle(PrivateBundle::generate(rng)))))
        }

        "from_seeds" => {
            let kx: [u8; X25519_LEN] = exact(&req_bytes(a, "kx")?, "kx")?;
            let xw: [u8; XWING_SEED_LEN] = exact(&req_bytes(a, "xw")?, "xw")?;
            let mk: [u8; MLKEM1024_SEED_LEN] = exact(&req_bytes(a, "mk")?, "mk")?;
            Ok(handle_json(h.insert(Handle::Bundle(PrivateBundle::from_seeds(kx, xw, mk)))))
        }

        "public_json" => {
            let bid = match opt_str(a, "bundle_id_json") {
                Some(s) => {
                    Some(serde_json::from_str::<BundleIdentity>(s).map_err(d_json)?)
                }
                None => None,
            };
            let pb = get_bundle(h, req_u32(a, "handle")?)?.public_bundle(bid);
            Ok(to_val_json(&pb)?)
        }

        "public_b64url" => {
            let bid = match opt_str(a, "bundle_id_json") {
                Some(s) => {
                    Some(serde_json::from_str::<BundleIdentity>(s).map_err(d_json)?)
                }
                None => None,
            };
            let pb = get_bundle(h, req_u32(a, "handle")?)?.public_bundle(bid);
            Ok(Value::String(pb.to_b64url()))
        }

        "sign_with_identity" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let pb = get_bundle(h, req_u32(a, "handle")?)?.public_bundle(None);
            let kx: [u8; 32] = exact(
                &URL_SAFE_NO_PAD.decode(&pb.kx).map_err(d_b64)?,
                "kx",
            )?;
            let xw: [u8; 1216] = exact(
                &URL_SAFE_NO_PAD.decode(&pb.xw).map_err(d_b64)?,
                "xw",
            )?;
            let mk: [u8; 1568] = exact(
                &URL_SAFE_NO_PAD.decode(&pb.mk).map_err(d_b64)?,
                "mk",
            )?;
            let id = get_identity(h, req_u32(a, "identity")?)?;
            let bid = id
                .sign_bundle(&c, &kx, &xw, &mk, rng)
                .map_err(d_core)?;
            Ok(to_val_json(&bid)?)
        }

        "sign_deterministic" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let pb = get_bundle(h, req_u32(a, "handle")?)?.public_bundle(None);
            let kx: [u8; 32] = exact(
                &URL_SAFE_NO_PAD.decode(&pb.kx).map_err(d_b64)?,
                "kx",
            )?;
            let xw: [u8; 1216] = exact(
                &URL_SAFE_NO_PAD.decode(&pb.xw).map_err(d_b64)?,
                "xw",
            )?;
            let mk: [u8; 1568] = exact(
                &URL_SAFE_NO_PAD.decode(&pb.mk).map_err(d_b64)?,
                "mk",
            )?;
            let ss: [u8; 32] = exact(&req_bytes(a, "mldsa_sign_seed")?, "mldsa_sign_seed")?;
            let id = get_identity(h, req_u32(a, "identity")?)?;
            let bid = id
                .sign_bundle_deterministic(&c, &kx, &xw, &mk, &ss)
                .map_err(d_core)?;
            Ok(to_val_json(&bid)?)
        }

        _ => Err(format!("unknown op: bundle_{sub}")),
    }
}

#[inline(never)]
fn dispatch_skey(h: &mut HandleTable, sub: &str, a: &Value) -> Result<Value, String> {
    match sub {
        "out_from_parts" => {
            let ep: [u8; 4] = exact(&req_bytes(a, "epoch")?, "epoch")?;
            let ck: [u8; 32] = exact(&req_bytes(a, "ck")?, "ck")?;
            let ssk: [u8; 32] = exact(&req_bytes(a, "ssk")?, "ssk")?;
            let out = OutboundSenderKey::from_parts(ep, ck, ssk, req_u64(a, "created_at_ms")?);
            Ok(handle_json(h.insert(Handle::SkeyOut(out))))
        }

        "out_wrap_with_seed" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let rk: [u8; XWING_PUB_LEN] = exact(&req_bytes(a, "their_rk")?, "their_rk")?;
            let es: [u8; 64] = exact(&req_bytes(a, "encap_seed")?, "encap_seed")?;
            let iv: [u8; 12] = exact(&req_bytes(a, "wrap_iv")?, "wrap_iv")?;
            let Some(Handle::SkeyOut(out)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_out"));
            };
            let msg = out
                .wrap_for_peer_with_seed(
                    &c,
                    req_str(a, "room_id")?,
                    req_str(a, "from")?,
                    req_str(a, "to")?,
                    &rk,
                    &es,
                    &iv,
                )
                .map_err(|e| e.to_string())?;
            Ok(to_val_json(&msg)?)
        }

        "out_seal_json" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let rid = req_str(a, "room_id")?;
            let from = req_str(a, "from")?;
            let inner = req_str(a, "inner_json")?;
            let Some(Handle::SkeyOut(out)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_out"));
            };
            let env = out
                .seal_data_json(&c, rid, from, inner)
                .map_err(d_core)?;
            Ok(Value::String(env.to_json_string()))
        }

        "out_seal_binary" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let rid = req_str(a, "room_id")?;
            let from = req_str(a, "from")?;
            let payload = req_bytes(a, "payload")?;
            let Some(Handle::SkeyOut(out)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_out"));
            };
            let env = out
                .seal_data_binary(&c, rid, from, &payload)
                .map_err(d_core)?;
            Ok(b64(&env))
        }

        "in_unwrap" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let kem = get_kem_ref(h, req_u32(a, "kem")?)?;
            let msg: SkeyMessage =
                serde_json::from_str(req_str(a, "skey_json")?).map_err(d_json)?;
            let Some(inner) = unwrap_skey(
                &c,
                req_str(a, "room_id")?,
                req_str(a, "from")?,
                req_str(a, "to")?,
                kem,
                &msg,
            ) else {
                return Ok(Value::Null);
            };
            Ok(handle_json(h.insert(Handle::SkeyIn(inner))))
        }

        "in_epoch" => {
            let Some(Handle::SkeyIn(inn)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_in"));
            };
            Ok(b64(&inn.epoch()))
        }

        "in_open_json" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let Some(env) = JsonEnvelope::from_json_str(req_str(a, "envelope_json")?) else {
                return Ok(Value::Null);
            };
            let rid = req_str(a, "room_id")?;
            let from = req_str(a, "from")?;
            let Some(Handle::SkeyIn(inn)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_in"));
            };
            Ok(match inn.open_data_json(&c, rid, from, &env) {
                Some(v) => b64(&v),
                None => Value::Null,
            })
        }

        "in_open_binary" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let frame = req_bytes(a, "frame")?;
            let rid = req_str(a, "room_id")?;
            let from = req_str(a, "from")?;
            let Some(Handle::SkeyIn(inn)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_in"));
            };
            Ok(match inn.open_data_binary(&c, rid, from, &frame) {
                Some(v) => b64(&v),
                None => Value::Null,
            })
        }

        "in_install_update" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let Ok(msg) = serde_json::from_str::<SkeyMessage>(req_str(a, "skey_json")?) else {
                return Ok(Value::Bool(false));
            };
            let incoming = {
                let kem = get_kem_ref(h, req_u32(a, "kem")?)?;
                unwrap_skey(
                    &c,
                    req_str(a, "room_id")?,
                    req_str(a, "from")?,
                    req_str(a, "to")?,
                    kem,
                    &msg,
                )
            };
            let Some(incoming) = incoming else {
                return Ok(Value::Bool(false));
            };
            let Some(Handle::SkeyIn(inn)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("skey_in"));
            };
            Ok(Value::Bool(inn.install_update(incoming)))
        }

        _ => Err(format!("unknown op: skey_{sub}")),
    }
}

#[inline(never)]
fn dispatch_misc(
    h: &mut HandleTable,
    op: &str,
    a: &Value,
    rng: &mut SeededRng,
) -> Result<Value, String> {
    match op {
        "set_handle_epoch" => {
            let ep = req_u32(a, "epoch")?;
            h.epoch = (ep & 0xff) as u8;
            h.next_id = 1;
            Ok(Value::Null)
        }

        "handle_free" => {
            let id = req_u32(a, "handle")?;
            h.remove(id);
            Ok(Value::Null)
        }

        "config_new" => {
            let mut cfg =
                NamespaceConfig::new(req_str(a, "namespace")?).map_err(d_core)?;
            if let Some(l) = opt_str(a, "channel_label") {
                cfg = cfg.with_channel_label(l).map_err(d_core)?;
            }
            if let Some(p) = opt_str(a, "storage_prefix") {
                cfg = cfg.with_storage_prefix(p).map_err(d_core)?;
            }
            Ok(handle_json(h.insert(Handle::Config(cfg))))
        }

        "config_info" => {
            let c = get_cfg(h, req_u32(a, "handle")?)?;
            Ok(json!({
                "namespace": c.namespace(),
                "channel_label": c.channel_label(),
                "storage_prefix": c.storage_prefix(),
            }))
        }

        "secret_generate" => {
            let mut raw = vec![0u8; 32];
            rng.fill_bytes(&mut raw);
            let s = RoomSecret::from_bytes(raw.clone()).map_err(d_core)?;
            raw.zeroize();
            Ok(handle_json(h.insert(Handle::Secret(s))))
        }

        "secret_from_bytes" => {
            let raw = req_bytes(a, "bytes")?;
            let s = RoomSecret::from_bytes(raw.to_vec()).map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::Secret(s))))
        }

        "secret_from_b64url" => {
            let s = RoomSecret::from_b64url(req_str(a, "b64url")?).map_err(d_core)?;
            Ok(handle_json(h.insert(Handle::Secret(s))))
        }

        "secret_to_b64url" => {
            let s = get_secret(h, req_u32(a, "handle")?)?;
            Ok(Value::String(s.to_b64url().to_string()))
        }

        "secret_as_bytes" => {
            let s = get_secret(h, req_u32(a, "handle")?)?;
            Ok(b64(s.as_bytes()))
        }

        "generate_peer_id" => {
            let mut raw = [0u8; 16];
            rng.fill_bytes(&mut raw);
            Ok(Value::String(to_hex(&raw)))
        }

        "is_valid_peer_id" => Ok(Value::Bool(is_valid_peer_id(req_str(a, "peer_id")?))),

        "pad" => Ok(b64(&pad(&req_bytes(a, "data")?))),

        "unpad" => Ok(match unpad(&req_bytes(a, "buf")?) {
            Some(v) => b64(&v),
            None => Value::Null,
        }),

        "padded_length" => Ok(match padded_length(req_u64(a, "input_len")? as usize) {
            Some(n) => json!(n),
            None => Value::Null,
        }),

        "derive_room_id" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let c = get_cfg(h, req_u32(a, "config")?)?;
            Ok(Value::String(derive_room_id(&s, &c)))
        }

        "derive_sig_key" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let k = derive_sig_key(&s, &c, req_str(a, "peer_id")?).map_err(d_core)?;
            Ok(b64(&k[..]))
        }

        "derive_pubsub_topic" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let c = get_cfg(h, req_u32(a, "config")?)?;
            Ok(Value::String(derive_pubsub_topic(&s, &c)))
        }

        "derive_mailbox_room_id" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let c = get_cfg(h, req_u32(a, "config")?)?;
            Ok(Value::String(derive_mailbox_room_id(
                &s,
                &c,
                req_str(a, "bucket")?,
            )))
        }

        "derive_mailbox_key" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let c = get_cfg(h, req_u32(a, "config")?)?;
            Ok(b64(&derive_mailbox_key(&s, &c, req_str(a, "bucket")?)[..]))
        }

        "replay_new" => Ok(handle_json(h.insert(Handle::Replay(ReplayWindow::new())))),

        "replay_open_control" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let k: [u8; 32] = exact(&req_bytes(a, "k_sig")?, "k_sig")?;
            let env_str = req_str(a, "envelope_json")?;
            let Some(env) = JsonEnvelope::from_json_str(env_str) else {
                return Ok(Value::Null);
            };
            let rid = req_str(a, "room_id")?;
            let from = req_str(a, "from")?;
            let to = req_str(a, "to")?;
            let max_depth = req_u64(a, "max_json_depth")? as usize;
            let Some(Handle::Replay(rw)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("replay"));
            };
            let res = open_control(&c, rid, from, to, &k, &env, rw, max_depth);
            Ok(match res {
                Some(v) => Value::String(serde_json::to_string(&v).unwrap_or_default()),
                None => Value::Null,
            })
        }

        "seal_mailbox_blob" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let k: [u8; 32] = exact(&req_bytes(a, "k_mbx")?, "k_mbx")?;
            let iv: [u8; 12] = exact(&req_bytes(a, "random_iv")?, "random_iv")?;
            let blob = seal_mailbox_blob(
                &c,
                req_str(a, "mailbox_room_id")?,
                &k,
                &iv,
                req_str(a, "inner_json")?,
            )
            .map_err(d_core)?;
            Ok(b64(&blob))
        }

        "open_mailbox_blob" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let k: [u8; 32] = exact(&req_bytes(a, "k_mbx")?, "k_mbx")?;
            let blob = req_bytes(a, "blob")?;
            let max_depth = req_u64(a, "max_json_depth")? as usize;
            let res = open_mailbox_blob(&c, req_str(a, "mailbox_room_id")?, &k, &blob, max_depth);
            Ok(match res {
                Some(v) => Value::String(serde_json::to_string(&v).unwrap_or_default()),
                None => Value::Null,
            })
        }

        "xwing_public" => {
            let s: [u8; XWING_SEED_LEN] = exact(&req_bytes(a, "seed")?, "xwing seed")?;
            Ok(b64(&xwing_public(&s)))
        }

        "xwing_decaps" => {
            let s: [u8; XWING_SEED_LEN] = exact(&req_bytes(a, "seed")?, "xwing seed")?;
            let ct: [u8; XWING_CT_LEN] = exact(&req_bytes(a, "ct")?, "xwing ct")?;
            Ok(match xwing_decaps(&s, &ct) {
                Some(ss) => b64(&ss[..]),
                None => Value::Null,
            })
        }

        "mlkem1024_public" => {
            let s: [u8; MLKEM1024_SEED_LEN] = exact(&req_bytes(a, "seed")?, "mlkem1024 seed")?;
            Ok(b64(&mlkem1024_public(&s)))
        }

        "mlkem1024_decaps" => {
            let s: [u8; MLKEM1024_SEED_LEN] = exact(&req_bytes(a, "seed")?, "mlkem1024 seed")?;
            let ct: [u8; MLKEM1024_CT_LEN] = exact(&req_bytes(a, "ct")?, "mlkem1024 ct")?;
            Ok(match mlkem1024_decaps(&s, &ct) {
                Some(ss) => b64(&ss[..]),
                None => Value::Null,
            })
        }

        "kem_generate" => {
            Ok(handle_json(h.insert(Handle::Kem(EphemeralRoomKem::generate(rng)))))
        }

        "kem_from_seed" => {
            let s: [u8; 32] = exact(&req_bytes(a, "seed")?, "kem seed")?;
            Ok(handle_json(h.insert(Handle::Kem(EphemeralRoomKem::from_seed(s)))))
        }

        "kem_public_bytes" => Ok(b64(get_kem_ref(h, req_u32(a, "handle")?)?.public_bytes())),

        "kem_public_b64url" => Ok(Value::String(
            get_kem_ref(h, req_u32(a, "handle")?)?.public_b64url(),
        )),

        "chunk_id" => Ok(Value::String(chunk_id(
            parse_chunk_enc(req_str(a, "enc")?)?,
            req_u32(a, "n")?,
            &req_bytes(a, "payload")?,
        ))),

        "split_into_chunks" => {
            let chunks = split_into_chunks(
                parse_chunk_enc(req_str(a, "enc")?)?,
                &req_bytes(a, "payload")?,
                req_u64(a, "slice_size")? as usize,
            );
            Ok(to_val_json(&chunks)?)
        }

        "reassembler_new" => {
            let re = ChunkReassembler::new(
                req_u64(a, "max_concurrent")? as usize,
                req_u64(a, "max_bytes")? as usize,
                req_u64(a, "max_age_ms")?,
            );
            Ok(handle_json(h.insert(Handle::Reassembler(re))))
        }

        "reassembler_push" => {
            let now_ms = req_u64(a, "now_ms")?;
            let msg: ChunkMessage =
                serde_json::from_str(req_str(a, "chunk_json")?).map_err(d_json)?;
            let Some(Handle::Reassembler(re)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("reassembler"));
            };
            Ok(match re.push(now_ms, &msg) {
                ChunkResult::Pending => json!({ "status": "pending" }),
                ChunkResult::DuplicateIgnored => json!({ "status": "duplicate" }),
                ChunkResult::Complete { id, enc, payload } => json!({
                    "status": "complete",
                    "id": id,
                    "enc": enc.as_str(),
                    "payload_b64": STANDARD.encode(payload),
                }),
                ChunkResult::Dropped { id, reason } => json!({
                    "status": "dropped",
                    "id": id,
                    "reason": drop_reason_str(reason),
                }),
            })
        }

        "reassembler_expire" => {
            let now_ms = req_u64(a, "now_ms")?;
            let Some(Handle::Reassembler(re)) = h.items.get_mut(&req_u32(a, "handle")?) else {
                return Err(inv_handle("reassembler"));
            };
            let dropped: Vec<Value> = re
                .expire(now_ms)
                .into_iter()
                .map(|(id, r)| json!({ "id": id, "reason": drop_reason_str(r) }))
                .collect();
            Ok(Value::Array(dropped))
        }

        "scrub_ice_candidate" => Ok(
            match scrub_ice_candidate(req_str(a, "candidate")?, req_bool(a, "allow_direct")?) {
                Some(s) => Value::String(s),
                None => Value::Null,
            },
        ),

        "sanitize_and_validate_sdp" => Ok(
            match sanitize_and_validate_sdp(req_str(a, "sdp")?, req_bool(a, "allow_direct")?) {
                Some(s) => Value::String(s),
                None => Value::Null,
            },
        ),

        "allows_direct_in_mesh" => {
            let members: Vec<String> = a
                .get("verified_members")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let max_d = a
                .get("max_direct_peers")
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            Ok(Value::Bool(allows_direct_in_mesh(
                req_str(a, "a")?,
                req_str(a, "b")?,
                &members,
                max_d,
            )))
        }

        "emoji64" => Ok(json!(EMOJI64.to_vec())),

        "pairing_safety_number" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let re: [u8; 32] = exact(&req_bytes(a, "root_ed_pub")?, "root_ed_pub")?;
            let rm: [u8; 1952] = exact(&req_bytes(a, "root_mldsa_pub")?, "root_mldsa_pub")?;
            let req = DeviceLinkRequest::from_json_str(req_str(a, "req_json")?)
                .ok_or_else(|| "invalid link request json".to_string())?;
            Ok(json!(pairing_safety_number(&c, &re, &rm, &req)
                .map_err(d_core)?))
        }

        "delegation_cert_hash" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let Some(cert) = DelegationCert::from_json_str(req_str(a, "cert_json")?) else {
                return Ok(Value::Null);
            };
            Ok(match delegation_cert_hash(&c, &cert) {
                Some(dig) => b64(&dig),
                None => Value::Null,
            })
        }

        "verify_delegation_cert" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let Some(cert) = DelegationCert::from_json_str(req_str(a, "cert_json")?) else {
                return Ok(Value::Null);
            };
            let req_cap = req_u32(a, "required_cap")?;
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev = match opt_u32(a, "revocations")? {
                Some(rh) if rh > 0 => Some(get_revocations(h, rh)?),
                _ => None,
            };
            Ok(match verify_delegation_cert(&c, &cert, req_cap, now, rev) {
                Some((info, _, _, _, _, _)) => info.to_value(),
                None => Value::Null,
            })
        }

        "verify_revocation_tombstone" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let Some(tomb) = RevocationTombstone::from_json_str(req_str(a, "tombstone_json")?)
            else {
                return Ok(Value::Null);
            };
            Ok(match verify_revocation_tombstone(&c, &tomb) {
                Some(fp) => to_val_json(&fp).unwrap_or(Value::Null),
                None => Value::Null,
            })
        }

        "verify_identity_assertion_at" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let rk_bytes = Zeroizing::new(
                URL_SAFE_NO_PAD
                    .decode(req_str(a, "rk_b64url")?)
                    .map_err(|e| format!("bad rk_b64url: {e}"))?,
            );
            let rk: [u8; XWING_PUB_LEN] = exact(&rk_bytes, "rk_b64url")?;
            let Ok(assertion) =
                serde_json::from_str::<IdentityAssertion>(req_str(a, "assertion_json")?)
            else {
                return Ok(Value::Null);
            };
            let now = Some(req_u64(a, "now_unix_s")?);
            let rev = match opt_u32(a, "revocations")? {
                Some(rh) if rh > 0 => Some(get_revocations(h, rh)?),
                _ => None,
            };
            Ok(
                match verify_identity_assertion_at(
                    &c,
                    req_str(a, "room_id")?,
                    req_str(a, "peer_id")?,
                    &rk,
                    &assertion,
                    now,
                    rev,
                ) {
                    Some((_, _, fp, del)) => json!({ "identity": fp, "delegation": del }),
                    None => Value::Null,
                },
            )
        }

        "verify_identity_assertion" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let rk_bytes = Zeroizing::new(
                URL_SAFE_NO_PAD
                    .decode(req_str(a, "rk_b64url")?)
                    .map_err(|e| format!("bad rk_b64url: {e}"))?,
            );
            let rk: [u8; XWING_PUB_LEN] = exact(&rk_bytes, "rk_b64url")?;
            let Ok(assertion) =
                serde_json::from_str::<IdentityAssertion>(req_str(a, "assertion_json")?)
            else {
                return Ok(Value::Null);
            };
            Ok(
                match verify_identity_assertion(
                    &c,
                    req_str(a, "room_id")?,
                    req_str(a, "peer_id")?,
                    &rk,
                    &assertion,
                ) {
                    Some(fp) => to_val_json(&fp).unwrap_or(Value::Null),
                    None => Value::Null,
                },
            )
        }

        "verify_bundle_identity" => {
            let c = get_cfg(h, req_u32(a, "config")?)?;
            let kx: [u8; 32] = exact(&req_bytes(a, "kx")?, "kx")?;
            let xw: [u8; 1216] = exact(&req_bytes(a, "xw")?, "xw")?;
            let mk: [u8; 1568] = exact(&req_bytes(a, "mk")?, "mk")?;
            let Ok(bid) = serde_json::from_str::<BundleIdentity>(req_str(a, "bundle_id_json")?)
            else {
                return Ok(Value::Null);
            };
            Ok(match verify_bundle_identity(&c, &kx, &xw, &mk, &bid) {
                Some((ed, mldsa)) => {
                    to_val_json(&fingerprint(&ed, &mldsa)).unwrap_or(Value::Null)
                }
                None => Value::Null,
            })
        }

        "encode_invite_fragment" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            Ok(Value::String(
                encode_invite_fragment(&s, opt_str(a, "param")).to_string(),
            ))
        }

        "encode_multi_invite_fragment" => {
            let s = get_secret(h, req_u32(a, "secret")?)?;
            let eps: Vec<String> = match a.get("endpoints") {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .ok_or_else(|| "endpoint must be a string".to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Some(Value::String(js)) => serde_json::from_str(js).map_err(d_json)?,
                None => Vec::new(),
                _ => return Err("endpoints must be an array of strings".to_string()),
            };
            encode_multi_invite_fragment(&s, &eps, opt_str(a, "param"))
                .map(|v| Value::String(v.to_string()))
                .map_err(d_core)
        }

        "parse_invite_fragment" => {
            let Some(s) = parse_invite_fragment(req_str(a, "fragment")?, opt_str(a, "param"))
            else {
                return Ok(Value::Null);
            };
            Ok(handle_json(h.insert(Handle::Secret(s))))
        }

        "parse_multi_invite_fragment" => {
            let Some(data) =
                parse_multi_invite_fragment(req_str(a, "fragment")?, opt_str(a, "param"))
            else {
                return Ok(Value::Null);
            };
            let sh = h.insert(Handle::Secret(data.secret));
            Ok(json!({ "secret": sh, "endpoints": data.endpoints }))
        }

        "scrubbed_url_without_fragment" => Ok(Value::String(
            scrubbed_url_without_fragment(req_str(a, "url")?).to_string(),
        )),

        "parse_public_bundle_b64url" => {
            Ok(match PublicBundle::from_b64url(req_str(a, "b64url")?) {
                Some(pb) => to_val_json(&pb).unwrap_or(Value::Null),
                None => Value::Null,
            })
        }

        "guard_new" => Ok(handle_json(h.insert(Handle::Guard(SealedStateGuard::new())))),

        "guard_for_slot" => {
            let g = SealedStateGuard::for_slot(req_str(a, "slot")?);
            Ok(handle_json(h.insert(Handle::Guard(g))))
        }

        "guard_set_slot" => {
            let slot = req_str(a, "slot")?.to_string();
            let g = get_guard_mut(h, req_u32(a, "handle")?)?;
            *g = std::mem::take(g).with_slot(slot);
            Ok(Value::Null)
        }

        "guard_slot" => {
            let g = get_guard(h, req_u32(a, "handle")?)?;
            Ok(match g.slot() {
                Some(s) => Value::String(s.to_string()),
                None => Value::Null,
            })
        }

        "guard_with_expected" => {
            let tok: [u8; 16] = exact(&req_bytes(a, "save_token")?, "save_token")?;
            let g = SealedStateGuard::with_expected(req_u64(a, "generation")?, tok);
            Ok(handle_json(h.insert(Handle::Guard(g))))
        }

        "guard_last_generation" => {
            let g = get_guard(h, req_u32(a, "handle")?)?;
            Ok(match g.last_generation() {
                Some(n) => json!(n),
                None => Value::Null,
            })
        }

        "guard_last_save_token" => {
            let g = get_guard(h, req_u32(a, "handle")?)?;
            Ok(match g.last_save_token() {
                Some(t) => b64(&t),
                None => Value::Null,
            })
        }

        "media_key_info" => {
            let Some(Handle::MediaEpochKey(k)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("media epoch key"));
            };
            Ok(make_obj(&mut [
                ("epoch_b64", b64(&k.epoch())),
                ("gen", Value::Number(k.gen().into())),
                ("sender_peer_id", Value::String(k.sender_peer_id().to_string())),
            ]))
        }

        "media_key_derive_step" => {
            let step = req_u32(a, "ratchet_step")?;
            let slot = u8::try_from(req_u32(a, "stream_slot")?)
                .map_err(|_| "invalid stream_slot".to_string())?;
            let Some(Handle::MediaEpochKey(k)) = h.items.get(&req_u32(a, "handle")?) else {
                return Err(inv_handle("media epoch key"));
            };
            let d = k.derive_step_key(step, slot).map_err(d_core)?;
            Ok(make_obj(&mut [
                ("kid_hex", Value::String(format_u64_hex(d.kid()))),
                ("key_b64", b64(d.key())),
                ("salt_b64", b64(d.salt())),
            ]))
        }

        "cidv1_raw_from_bytes" => Ok(b64(&cidv1_raw_from_bytes(&req_bytes(a, "data")?))),

        "cidv1_to_base32" => {
            let cid: [u8; CIDV1_RAW_LEN] = exact(&req_bytes(a, "cid_bytes")?, "cid_bytes")?;
            Ok(Value::String(cidv1_to_base32(&cid)))
        }

        "cidv1_from_base32" => Ok(b64(
            &cidv1_from_base32(req_str(a, "cid_str")?).map_err(d_core)?,
        )),

        "cidv1_verify_bytes" => Ok(Value::Bool(cidv1_verify_bytes(
            &req_bytes(a, "cid_bytes")?,
            &req_bytes(a, "data")?,
        ))),

        "ap2f_encode" => {
            let kind_u = req_u32(a, "kind")?;
            let kind_b = u8::try_from(kind_u).map_err(|_| "invalid kind".to_string())?;
            let k = Ap2fKind::from_byte(kind_b).ok_or_else(|| "invalid AP2F kind".to_string())?;
            let tid: [u8; 16] = exact(&req_bytes(a, "transfer_id")?, "transfer_id")?;
            let wire = encode_ap2f_frame(&Ap2fFrame {
                kind: k,
                transfer_id: tid,
                index: req_u32(a, "index")?,
                total: req_u32(a, "total")?,
                target_peer: opt_str(a, "target_peer").map(str::to_string),
                body: req_bytes(a, "body")?.to_vec(),
            })
            .map_err(d_core)?;
            Ok(b64(&wire))
        }

        "ap2f_decode" => {
            let Some(f) = decode_ap2f_frame(&req_bytes(a, "bytes")?) else {
                return Ok(Value::Null);
            };
            Ok(make_obj(&mut [
                ("kind", Value::Number((f.kind as u8).into())),
                ("transfer_id_b64", b64(&f.transfer_id)),
                ("index", Value::Number(f.index.into())),
                ("total", Value::Number(f.total.into())),
                ("target_peer", opt_s(f.target_peer)),
                ("body_b64", b64(&f.body)),
            ]))
        }

        "guard_noop_ref" => {
            let _ = get_guard_mut(h, req_u32(a, "handle")?)?;
            Ok(Value::Null)
        }
        other => Err(format!("unknown op: {other}")),
    }
}
