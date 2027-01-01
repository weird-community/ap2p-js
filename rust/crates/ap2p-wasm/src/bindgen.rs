//! WebAssembly (`wasm-bindgen`) bindings for `ap2p-core`.
//!
//! No vendor defaults, no direct network/filesystem access, and redacted
//! string formatting on every secret-bearing handle.

use ap2p_core::blob::{
    canonical_manifest_cid as core_canonical_manifest_cid,
    cidv1_from_base32 as core_cidv1_from_base32, cidv1_raw_from_bytes as core_cidv1_raw_from_bytes,
    cidv1_to_base32 as core_cidv1_to_base32, cidv1_verify_bytes as core_cidv1_verify_bytes,
    decode_ap2f_frame as core_decode_ap2f_frame, decode_merkle_proof, decrypt_chunk,
    encode_ap2f_frame as core_encode_ap2f_frame, encode_merkle_proof, encrypt_chunk, merkle_proof,
    merkle_root, pack_encrypted_blob_to_car as core_pack_encrypted_blob_to_car,
    unpack_and_decrypt_car as core_unpack_and_decrypt_car,
    validate_blob_descriptor_json as core_validate_blob_descriptor_json,
    validate_blob_url as core_validate_blob_url,
    verify_blob_plaintext as core_verify_blob_plaintext, verify_merkle_proof, Ap2fFrame, Ap2fKind,
    BlobDescriptor, BlobKey, BLOB_COMBINED_KEY_LEN, CIDV1_RAW_LEN,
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
    delegation_cert_hash, encode_invite_fragment, encode_multi_invite_fragment,
    pairing_safety_number, parse_invite_fragment, parse_multi_invite_fragment,
    scrubbed_url_without_fragment, verify_bundle_identity, verify_delegation_cert,
    verify_identity_assertion, verify_identity_assertion_at, verify_revocation_tombstone,
    BundleIdentity, DelegationCert, DeviceLinkRequest, HybridIdentity, IdentityAssertion,
    RevocationStore, RevocationTombstone, EMOJI64,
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
    mlkem1024_decaps, mlkem1024_public, xwing_decaps, xwing_public, EntropySource, ED25519_PUB_LEN,
    MLDSA65_PUB_LEN, MLKEM1024_CT_LEN, MLKEM1024_SEED_LEN, X25519_LEN, XWING_CT_LEN, XWING_PUB_LEN,
    XWING_SEED_LEN,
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
use js_sys::{Function, Object, Reflect, Uint8Array};
use serde::Serialize;
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

fn js_err(msg: impl std::fmt::Display) -> JsError {
    JsError::new(&msg.to_string())
}

fn core_peer_js_err(e: CoreError, peer_id: &str) -> JsError {
    match e {
        CoreError::PeerNotVerified => JsError::new(&format!("PEER_NOT_FOUND:{peer_id}")),
        other => JsError::new(&other.to_string()),
    }
}

fn exact_bytes<const N: usize>(slice: &[u8], label: &str) -> Result<[u8; N], JsError> {
    slice
        .try_into()
        .map_err(|_| js_err(format!("{label} must be exactly {N} bytes")))
}

/// CSPRNG backed by `globalThis.crypto.getRandomValues` (Browser WebCrypto & Node >= 20).
struct JsCryptoRng;

impl EntropySource for JsCryptoRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) {
        if dest.is_empty() {
            return;
        }
        let global = js_sys::global();
        let crypto = Reflect::get(&global, &JsValue::from_str("crypto"))
            .expect("globalThis.crypto is required");
        let get_random = Reflect::get(&crypto, &JsValue::from_str("getRandomValues"))
            .expect("crypto.getRandomValues is required")
            .dyn_into::<Function>()
            .expect("crypto.getRandomValues must be a function");
        // WebCrypto limits a single getRandomValues call to 65,536 bytes.
        for chunk in dest.chunks_mut(65_536) {
            let buf = Uint8Array::new_with_length(chunk.len() as u32);
            get_random
                .call1(&crypto, &buf)
                .expect("crypto.getRandomValues call failed");
            buf.copy_to(chunk);
            // Wipe the temporary JS buffer after copying into Rust memory.
            buf.fill(0, 0, chunk.len() as u32);
        }
    }
}

fn random_bytes_vec(len: usize) -> Vec<u8> {
    let mut out = vec![0u8; len];
    let mut rng = JsCryptoRng;
    rng.fill_bytes(&mut out);
    out
}

// ---------------------------------------------------------------------------
// NamespaceConfig & RoomSecret
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub struct WasmNamespaceConfig {
    inner: NamespaceConfig,
}

#[wasm_bindgen]
impl WasmNamespaceConfig {
    #[wasm_bindgen(constructor)]
    pub fn new(
        namespace: &str,
        channel_label: Option<String>,
        storage_prefix: Option<String>,
    ) -> Result<WasmNamespaceConfig, JsError> {
        let mut inner = NamespaceConfig::new(namespace).map_err(js_err)?;
        if let Some(label) = channel_label {
            inner = inner.with_channel_label(label).map_err(js_err)?;
        }
        if let Some(prefix) = storage_prefix {
            inner = inner.with_storage_prefix(prefix).map_err(js_err)?;
        }
        Ok(Self { inner })
    }

    pub fn namespace(&self) -> String {
        self.inner.namespace().to_string()
    }

    pub fn channel_label(&self) -> String {
        self.inner.channel_label().to_string()
    }

    pub fn storage_prefix(&self) -> String {
        self.inner.storage_prefix().to_string()
    }
}

#[wasm_bindgen]
pub struct WasmRoomSecret {
    inner: RoomSecret,
}

#[wasm_bindgen]
impl WasmRoomSecret {
    pub fn generate() -> Result<WasmRoomSecret, JsError> {
        let mut raw = random_bytes_vec(32);
        let secret = RoomSecret::from_bytes(raw.clone()).map_err(js_err)?;
        raw.zeroize();
        Ok(Self { inner: secret })
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<WasmRoomSecret, JsError> {
        let raw = Zeroizing::new(bytes.to_vec());
        Ok(Self {
            inner: RoomSecret::from_bytes(raw.to_vec()).map_err(js_err)?,
        })
    }

    pub fn from_b64url(s: &str) -> Result<WasmRoomSecret, JsError> {
        Ok(Self {
            inner: RoomSecret::from_b64url(s).map_err(js_err)?,
        })
    }

    pub fn to_b64url(&self) -> String {
        self.inner.to_b64url().to_string()
    }

    pub fn as_bytes(&self) -> Vec<u8> {
        self.inner.as_bytes().to_vec()
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

#[wasm_bindgen]
pub fn wasm_generate_peer_id() -> String {
    let raw = random_bytes_vec(16);
    to_hex(&raw)
}

#[wasm_bindgen]
pub fn wasm_is_valid_peer_id(peer_id: &str) -> bool {
    is_valid_peer_id(peer_id)
}

// ---------------------------------------------------------------------------
// Padding & Derivations
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn wasm_pad(data: &[u8]) -> Vec<u8> {
    pad(data)
}

#[wasm_bindgen]
pub fn wasm_unpad(buf: &[u8]) -> Option<Vec<u8>> {
    unpad(buf)
}

#[wasm_bindgen]
pub fn wasm_padded_length(input_len: usize) -> Option<usize> {
    padded_length(input_len)
}

#[wasm_bindgen]
pub fn wasm_derive_room_id(secret: &WasmRoomSecret, cfg: &WasmNamespaceConfig) -> String {
    derive_room_id(&secret.inner, &cfg.inner)
}

#[wasm_bindgen]
pub fn wasm_derive_sig_key(
    secret: &WasmRoomSecret,
    cfg: &WasmNamespaceConfig,
    peer_id: &str,
) -> Result<Vec<u8>, JsError> {
    let k = derive_sig_key(&secret.inner, &cfg.inner, peer_id).map_err(js_err)?;
    Ok(k.to_vec())
}

#[wasm_bindgen]
pub fn wasm_derive_pubsub_topic(secret: &WasmRoomSecret, cfg: &WasmNamespaceConfig) -> String {
    derive_pubsub_topic(&secret.inner, &cfg.inner)
}

#[wasm_bindgen]
pub fn wasm_derive_mailbox_room_id(
    secret: &WasmRoomSecret,
    cfg: &WasmNamespaceConfig,
    bucket: &str,
) -> String {
    derive_mailbox_room_id(&secret.inner, &cfg.inner, bucket)
}

#[wasm_bindgen]
pub fn wasm_derive_mailbox_key(
    secret: &WasmRoomSecret,
    cfg: &WasmNamespaceConfig,
    bucket: &str,
) -> Vec<u8> {
    derive_mailbox_key(&secret.inner, &cfg.inner, bucket).to_vec()
}

fn parse_rotation(mode: &str, lookback_days: u32) -> Result<MailboxRotation, JsError> {
    match mode {
        "daily_utc" => Ok(MailboxRotation::DailyUtc { lookback_days }),
        "static" => Ok(MailboxRotation::Static),
        _ => Err(js_err(format!("invalid mailbox rotation mode: {mode}"))),
    }
}

#[wasm_bindgen]
pub fn wasm_mailbox_bucket_for_write(
    unix_epoch_s: f64,
    mode: &str,
    lookback_days: u32,
) -> Result<String, JsError> {
    let rot = parse_rotation(mode, lookback_days)?;
    Ok(mailbox_bucket_for_write(unix_epoch_s as u64, rot))
}

#[wasm_bindgen]
pub fn wasm_mailbox_buckets_for_read_json(
    unix_epoch_s: f64,
    mode: &str,
    lookback_days: u32,
) -> Result<String, JsError> {
    let rot = parse_rotation(mode, lookback_days)?;
    let buckets = mailbox_buckets_for_read(unix_epoch_s as u64, rot);
    serde_json::to_string(&buckets).map_err(js_err)
}

// ---------------------------------------------------------------------------
// Envelopes & Control Replay
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub struct WasmReplayWindow {
    inner: ReplayWindow,
}

#[wasm_bindgen]
impl WasmReplayWindow {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmReplayWindow {
        Self {
            inner: ReplayWindow::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn open_control(
        &mut self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        to: &str,
        k_sig: &[u8],
        envelope_json: &str,
        max_json_depth: usize,
    ) -> Result<Option<String>, JsError> {
        let k: [u8; 32] = exact_bytes(k_sig, "k_sig")?;
        let Some(env) = JsonEnvelope::from_json_str(envelope_json) else {
            return Ok(None);
        };
        let res = open_control(
            &cfg.inner,
            room_id,
            from,
            to,
            &k,
            &env,
            &mut self.inner,
            max_json_depth,
        );
        Ok(res.map(|v| serde_json::to_string(&v).unwrap_or_default()))
    }
}

impl Default for WasmReplayWindow {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub fn wasm_seal_mailbox_blob(
    cfg: &WasmNamespaceConfig,
    mailbox_room_id: &str,
    k_mbx: &[u8],
    random_iv: &[u8],
    inner_json: &str,
) -> Result<Vec<u8>, JsError> {
    let k: [u8; 32] = exact_bytes(k_mbx, "k_mbx")?;
    let iv: [u8; 12] = exact_bytes(random_iv, "random_iv")?;
    seal_mailbox_blob(&cfg.inner, mailbox_room_id, &k, &iv, inner_json).map_err(js_err)
}

#[wasm_bindgen]
pub fn wasm_open_mailbox_blob(
    cfg: &WasmNamespaceConfig,
    mailbox_room_id: &str,
    k_mbx: &[u8],
    blob: &[u8],
    max_json_depth: usize,
) -> Result<Option<String>, JsError> {
    let k: [u8; 32] = exact_bytes(k_mbx, "k_mbx")?;
    let res = open_mailbox_blob(&cfg.inner, mailbox_room_id, &k, blob, max_json_depth);
    Ok(res.map(|v| serde_json::to_string(&v).unwrap_or_default()))
}

// ---------------------------------------------------------------------------
// PQ Primitives & Sender Keys
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn wasm_xwing_public(seed: &[u8]) -> Result<Vec<u8>, JsError> {
    let s: [u8; XWING_SEED_LEN] = exact_bytes(seed, "xwing seed")?;
    Ok(xwing_public(&s).to_vec())
}

#[wasm_bindgen]
pub fn wasm_xwing_decaps(seed: &[u8], ct: &[u8]) -> Result<Option<Vec<u8>>, JsError> {
    let s: [u8; XWING_SEED_LEN] = exact_bytes(seed, "xwing seed")?;
    let c: [u8; XWING_CT_LEN] = exact_bytes(ct, "xwing ct")?;
    Ok(xwing_decaps(&s, &c).map(|ss| ss.to_vec()))
}

#[wasm_bindgen]
pub fn wasm_mlkem1024_public(seed: &[u8]) -> Result<Vec<u8>, JsError> {
    let s: [u8; MLKEM1024_SEED_LEN] = exact_bytes(seed, "mlkem1024 seed")?;
    Ok(mlkem1024_public(&s).to_vec())
}

#[wasm_bindgen]
pub fn wasm_mlkem1024_decaps(seed: &[u8], ct: &[u8]) -> Result<Option<Vec<u8>>, JsError> {
    let s: [u8; MLKEM1024_SEED_LEN] = exact_bytes(seed, "mlkem1024 seed")?;
    let c: [u8; MLKEM1024_CT_LEN] = exact_bytes(ct, "mlkem1024 ct")?;
    Ok(mlkem1024_decaps(&s, &c).map(|ss| ss.to_vec()))
}

#[wasm_bindgen]
pub struct WasmEphemeralRoomKem {
    inner: EphemeralRoomKem,
}

#[wasm_bindgen]
impl WasmEphemeralRoomKem {
    pub fn generate() -> WasmEphemeralRoomKem {
        let mut rng = JsCryptoRng;
        Self {
            inner: EphemeralRoomKem::generate(&mut rng),
        }
    }

    pub fn from_seed(seed: &[u8]) -> Result<WasmEphemeralRoomKem, JsError> {
        let s: [u8; 32] = exact_bytes(seed, "kem seed")?;
        Ok(Self {
            inner: EphemeralRoomKem::from_seed(s),
        })
    }

    pub fn public_bytes(&self) -> Vec<u8> {
        self.inner.public_bytes().to_vec()
    }

    pub fn public_b64url(&self) -> String {
        self.inner.public_b64url()
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

#[wasm_bindgen]
pub struct WasmOutboundSenderKey {
    inner: OutboundSenderKey,
}

#[wasm_bindgen]
impl WasmOutboundSenderKey {
    pub fn from_parts(
        epoch: &[u8],
        ck: &[u8],
        ssk: &[u8],
        created_at_ms: f64,
    ) -> Result<WasmOutboundSenderKey, JsError> {
        let ep: [u8; 4] = exact_bytes(epoch, "epoch")?;
        let c: [u8; 32] = exact_bytes(ck, "ck")?;
        let s: [u8; 32] = exact_bytes(ssk, "ssk")?;
        Ok(Self {
            inner: OutboundSenderKey::from_parts(ep, c, s, created_at_ms as u64),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn wrap_for_peer_with_seed(
        &self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        to: &str,
        their_rk: &[u8],
        encap_seed: &[u8],
        wrap_iv: &[u8],
    ) -> Result<String, JsError> {
        let rk: [u8; XWING_PUB_LEN] = exact_bytes(their_rk, "their_rk")?;
        let es: [u8; 64] = exact_bytes(encap_seed, "encap_seed")?;
        let iv: [u8; 12] = exact_bytes(wrap_iv, "wrap_iv")?;
        let msg = self
            .inner
            .wrap_for_peer_with_seed(&cfg.inner, room_id, from, to, &rk, &es, &iv)
            .map_err(js_err)?;
        serde_json::to_string(&msg).map_err(js_err)
    }

    pub fn seal_data_json(
        &mut self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        inner_json: &str,
    ) -> Result<String, JsError> {
        let env = self
            .inner
            .seal_data_json(&cfg.inner, room_id, from, inner_json)
            .map_err(js_err)?;
        Ok(env.to_json_string())
    }

    pub fn seal_data_binary(
        &mut self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        payload: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        self.inner
            .seal_data_binary(&cfg.inner, room_id, from, payload)
            .map_err(js_err)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

#[wasm_bindgen]
pub struct WasmInboundSenderKey {
    inner: InboundSenderKey,
}

#[wasm_bindgen]
impl WasmInboundSenderKey {
    pub fn unwrap_skey(
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        to: &str,
        our_kem: &WasmEphemeralRoomKem,
        skey_json: &str,
    ) -> Option<WasmInboundSenderKey> {
        let msg: SkeyMessage = serde_json::from_str(skey_json).ok()?;
        let inner = unwrap_skey(&cfg.inner, room_id, from, to, &our_kem.inner, &msg)?;
        Some(Self { inner })
    }

    pub fn epoch(&self) -> Vec<u8> {
        self.inner.epoch().to_vec()
    }

    pub fn open_data_json(
        &mut self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        envelope_json: &str,
    ) -> Option<Vec<u8>> {
        let env = JsonEnvelope::from_json_str(envelope_json)?;
        self.inner
            .open_data_json(&cfg.inner, room_id, from, &env)
            .map(|v| v.to_vec())
    }

    pub fn open_data_binary(
        &mut self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        frame: &[u8],
    ) -> Option<Vec<u8>> {
        self.inner
            .open_data_binary(&cfg.inner, room_id, from, frame)
            .map(|v| v.to_vec())
    }

    pub fn install_update_json(
        &mut self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        from: &str,
        to: &str,
        our_kem: &WasmEphemeralRoomKem,
        skey_json: &str,
    ) -> bool {
        let Ok(msg) = serde_json::from_str::<SkeyMessage>(skey_json) else {
            return false;
        };
        let Some(incoming) = unwrap_skey(&cfg.inner, room_id, from, to, &our_kem.inner, &msg)
        else {
            return false;
        };
        self.inner.install_update(incoming)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

fn parse_chunk_encoding(enc: &str) -> Result<ChunkEncoding, JsError> {
    match enc {
        "json" => Ok(ChunkEncoding::Json),
        "bin" => Ok(ChunkEncoding::Bin),
        _ => Err(js_err(format!("invalid chunk encoding: {enc}"))),
    }
}

#[wasm_bindgen]
pub fn wasm_chunk_id(enc: &str, n: u32, payload: &[u8]) -> Result<String, JsError> {
    Ok(chunk_id(parse_chunk_encoding(enc)?, n, payload))
}

#[wasm_bindgen]
pub fn wasm_split_into_chunks_json(
    enc: &str,
    payload: &[u8],
    slice_size: usize,
) -> Result<String, JsError> {
    let chunks = split_into_chunks(parse_chunk_encoding(enc)?, payload, slice_size);
    serde_json::to_string(&chunks).map_err(js_err)
}

#[wasm_bindgen]
pub struct WasmChunkReassembler {
    inner: ChunkReassembler,
}

#[wasm_bindgen]
impl WasmChunkReassembler {
    #[wasm_bindgen(constructor)]
    pub fn new(max_concurrent: usize, max_bytes: usize, max_age_ms: f64) -> WasmChunkReassembler {
        Self {
            inner: ChunkReassembler::new(max_concurrent, max_bytes, max_age_ms as u64),
        }
    }

    pub fn push_json(&mut self, now_ms: f64, chunk_json: &str) -> Result<String, JsError> {
        let msg: ChunkMessage = serde_json::from_str(chunk_json).map_err(js_err)?;
        let out = match self.inner.push(now_ms as u64, &msg) {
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
        };
        serde_json::to_string(&out).map_err(js_err)
    }

    pub fn expire_json(&mut self, now_ms: f64) -> Result<String, JsError> {
        let dropped: Vec<Value> = self
            .inner
            .expire(now_ms as u64)
            .into_iter()
            .map(|(id, r)| json!({ "id": id, "reason": drop_reason_str(r) }))
            .collect();
        serde_json::to_string(&dropped).map_err(js_err)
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

// ---------------------------------------------------------------------------
// IP Privacy Firewall
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn wasm_scrub_ice_candidate(candidate: &str, allow_direct: bool) -> Option<String> {
    scrub_ice_candidate(candidate, allow_direct)
}

#[wasm_bindgen]
pub fn wasm_sanitize_and_validate_sdp(sdp: &str, allow_direct: bool) -> Option<String> {
    sanitize_and_validate_sdp(sdp, allow_direct)
}

#[wasm_bindgen]
pub fn wasm_allows_direct_in_mesh(
    a: &str,
    b: &str,
    verified_members_json: &str,
    max_direct_peers: Option<usize>,
) -> Result<bool, JsError> {
    let members: Vec<String> = serde_json::from_str(verified_members_json).map_err(js_err)?;
    Ok(allows_direct_in_mesh(a, b, &members, max_direct_peers))
}

// ---------------------------------------------------------------------------
// Hybrid Identity & Invites
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn wasm_emoji64_json() -> String {
    serde_json::to_string(&EMOJI64.to_vec()).expect("emoji64 json")
}

#[wasm_bindgen]
pub struct WasmHybridIdentity {
    inner: HybridIdentity,
}

#[wasm_bindgen]
impl WasmHybridIdentity {
    pub fn generate(cfg: &WasmNamespaceConfig) -> WasmHybridIdentity {
        let mut rng = JsCryptoRng;
        Self {
            inner: HybridIdentity::generate(&mut rng, &cfg.inner),
        }
    }

    pub fn from_seed(
        seed: &[u8],
        cfg: &WasmNamespaceConfig,
    ) -> Result<WasmHybridIdentity, JsError> {
        let s: [u8; 32] = exact_bytes(seed, "identity seed")?;
        Ok(Self {
            inner: HybridIdentity::from_seed(&s, &cfg.inner),
        })
    }

    pub fn from_seed_b64url(
        seed_b64url: &str,
        cfg: &WasmNamespaceConfig,
    ) -> Result<WasmHybridIdentity, JsError> {
        Ok(Self {
            inner: HybridIdentity::from_seed_b64url(seed_b64url, &cfg.inner).map_err(js_err)?,
        })
    }

    pub fn from_key_seeds(
        ed_seed: &[u8],
        mldsa_seed: &[u8],
    ) -> Result<WasmHybridIdentity, JsError> {
        let ed: Zeroizing<[u8; 32]> = Zeroizing::new(exact_bytes(ed_seed, "ed25519 seed")?);
        let ml: Zeroizing<[u8; 32]> = Zeroizing::new(exact_bytes(mldsa_seed, "mldsa65 seed")?);
        Ok(Self {
            inner: HybridIdentity::from_key_seeds(&ed, &ml).map_err(js_err)?,
        })
    }

    pub fn from_key_seeds_b64url(
        ed_seed_b64url: &str,
        mldsa_seed_b64url: &str,
    ) -> Result<WasmHybridIdentity, JsError> {
        Ok(Self {
            inner: HybridIdentity::from_key_seeds_b64url(ed_seed_b64url, mldsa_seed_b64url)
                .map_err(js_err)?,
        })
    }

    pub fn ed_pub(&self) -> Vec<u8> {
        self.inner.ed_pub().to_vec()
    }

    pub fn mldsa_pub(&self) -> Vec<u8> {
        self.inner.mldsa_pub().to_vec()
    }

    pub fn fingerprint_json(&self) -> String {
        serde_json::to_string(&self.inner.fingerprint()).expect("fingerprint json")
    }

    pub fn assert_for_room(
        &self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        peer_id: &str,
        rk_b64url: &str,
    ) -> Result<String, JsError> {
        let rk_bytes = URL_SAFE_NO_PAD.decode(rk_b64url).map_err(js_err)?;
        let rk: [u8; XWING_PUB_LEN] = exact_bytes(&rk_bytes, "rk_b64url")?;
        let mut rng = JsCryptoRng;
        let a = self
            .inner
            .assert_for_room(&cfg.inner, room_id, peer_id, &rk, &mut rng)
            .map_err(js_err)?;
        serde_json::to_string(&a).map_err(js_err)
    }

    pub fn assert_for_room_deterministic(
        &self,
        cfg: &WasmNamespaceConfig,
        room_id: &str,
        peer_id: &str,
        rk_b64url: &str,
        mldsa_sign_seed: &[u8],
    ) -> Result<String, JsError> {
        let rk_bytes = URL_SAFE_NO_PAD.decode(rk_b64url).map_err(js_err)?;
        let rk: [u8; XWING_PUB_LEN] = exact_bytes(&rk_bytes, "rk_b64url")?;
        let ss: [u8; 32] = exact_bytes(mldsa_sign_seed, "mldsa_sign_seed")?;
        let a = self
            .inner
            .assert_for_room_deterministic(&cfg.inner, room_id, peer_id, &rk, &ss)
            .map_err(js_err)?;
        serde_json::to_string(&a).map_err(js_err)
    }

    pub fn clone_handle(&self) -> WasmHybridIdentity {
        Self {
            inner: self.inner.clone(),
        }
    }

    pub fn with_delegation_json(
        &self,
        cfg: &WasmNamespaceConfig,
        cert_json: &str,
    ) -> Result<WasmHybridIdentity, JsError> {
        let cert =
            DelegationCert::from_json_str(cert_json).ok_or_else(|| js_err("invalid cert json"))?;
        let inner = self
            .inner
            .clone()
            .with_delegation(&cfg.inner, cert)
            .map_err(js_err)?;
        Ok(Self { inner })
    }

    pub fn delegation_json(&self) -> Option<String> {
        self.inner.delegation().map(|c| c.to_value().to_string())
    }

    pub fn effective_fingerprint_json(&self) -> String {
        serde_json::to_string(&self.inner.effective_fingerprint()).expect("fingerprint json")
    }

    pub fn create_device_link_request_json(
        &self,
        cfg: &WasmNamespaceConfig,
        device_label: &str,
    ) -> Result<String, JsError> {
        let mut rng = JsCryptoRng;
        let req = self
            .inner
            .create_device_link_request(&cfg.inner, device_label, &mut rng)
            .map_err(js_err)?;
        Ok(req.to_value().to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn issue_delegation_cert_json(
        &self,
        cfg: &WasmNamespaceConfig,
        req_json: &str,
        serial: f64,
        issued_at: f64,
        expires_at: f64,
        capabilities: u32,
    ) -> Result<String, JsError> {
        let req = DeviceLinkRequest::from_json_str(req_json)
            .ok_or_else(|| js_err("invalid link request json"))?;
        let mut rng = JsCryptoRng;
        let cert = self
            .inner
            .issue_delegation_cert(
                &cfg.inner,
                &req,
                f64_to_u64(serial, "serial")?,
                f64_to_u64(issued_at, "issued_at")?,
                f64_to_u64(expires_at, "expires_at")?,
                capabilities,
                &mut rng,
            )
            .map_err(js_err)?;
        Ok(cert.to_value().to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn issue_revocation_tombstone_json(
        &self,
        cfg: &WasmNamespaceConfig,
        rev_seq: f64,
        issued_at: f64,
        revoked_device_hex: Option<String>,
        revoked_serial: Option<f64>,
        min_valid_serial: f64,
    ) -> Result<String, JsError> {
        let rev_ser = match revoked_serial {
            Some(v) => Some(f64_to_u64(v, "revoked_serial")?),
            None => None,
        };
        let mut rng = JsCryptoRng;
        let tomb = self
            .inner
            .issue_revocation_tombstone(
                &cfg.inner,
                f64_to_u64(rev_seq, "rev_seq")?,
                f64_to_u64(issued_at, "issued_at")?,
                revoked_device_hex,
                rev_ser,
                f64_to_u64(min_valid_serial, "min_valid_serial")?,
                &mut rng,
            )
            .map_err(js_err)?;
        Ok(tomb.to_value().to_string())
    }

    pub fn sign_bundle(
        &self,
        cfg: &WasmNamespaceConfig,
        kx: &[u8],
        xw: &[u8],
        mk: &[u8],
    ) -> Result<String, JsError> {
        let k: [u8; 32] = exact_bytes(kx, "kx")?;
        let x: [u8; 1216] = exact_bytes(xw, "xw")?;
        let m: [u8; 1568] = exact_bytes(mk, "mk")?;
        let mut rng = JsCryptoRng;
        let bid = self
            .inner
            .sign_bundle(&cfg.inner, &k, &x, &m, &mut rng)
            .map_err(js_err)?;
        serde_json::to_string(&bid).map_err(js_err)
    }

    pub fn sign_bundle_deterministic(
        &self,
        cfg: &WasmNamespaceConfig,
        kx: &[u8],
        xw: &[u8],
        mk: &[u8],
        mldsa_sign_seed: &[u8],
    ) -> Result<String, JsError> {
        let k: [u8; 32] = exact_bytes(kx, "kx")?;
        let x: [u8; 1216] = exact_bytes(xw, "xw")?;
        let m: [u8; 1568] = exact_bytes(mk, "mk")?;
        let ss: [u8; 32] = exact_bytes(mldsa_sign_seed, "mldsa_sign_seed")?;
        let bid = self
            .inner
            .sign_bundle_deterministic(&cfg.inner, &k, &x, &m, &ss)
            .map_err(js_err)?;
        serde_json::to_string(&bid).map_err(js_err)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

fn f64_to_u64(v: f64, label: &str) -> Result<u64, JsError> {
    if !v.is_finite() || v < 0.0 || v > 9007199254740991.0 || v.fract() != 0.0 {
        return Err(js_err(format!("invalid {label}")));
    }
    Ok(v as u64)
}

#[wasm_bindgen]
pub struct WasmRevocationStore {
    inner: RevocationStore,
}

#[wasm_bindgen]
impl WasmRevocationStore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmRevocationStore {
        Self {
            inner: RevocationStore::new(),
        }
    }

    pub fn from_json(
        cfg: &WasmNamespaceConfig,
        store_json: &str,
    ) -> Result<WasmRevocationStore, JsError> {
        Ok(Self {
            inner: RevocationStore::from_json(&cfg.inner, store_json).map_err(js_err)?,
        })
    }

    pub fn to_json(&self) -> Result<String, JsError> {
        self.inner.to_json().map_err(js_err)
    }

    pub fn pin_root(&mut self, root_fp_hex: &str) -> Result<(), JsError> {
        self.inner.pin_root(root_fp_hex).map_err(js_err)
    }

    pub fn unpin_root(&mut self, root_fp_hex: &str) {
        self.inner.unpin_root(root_fp_hex);
    }

    pub fn is_pinned(&self, root_fp_hex: &str) -> bool {
        self.inner.is_pinned(root_fp_hex)
    }

    pub fn ingest_json(
        &mut self,
        cfg: &WasmNamespaceConfig,
        tombstone_json: &str,
    ) -> Result<bool, JsError> {
        let tomb = RevocationTombstone::from_json_str(tombstone_json)
            .ok_or_else(|| js_err("invalid tombstone json"))?;
        self.inner.ingest(&cfg.inner, &tomb).map_err(js_err)
    }

    pub fn ingest_tracked_json(
        &mut self,
        cfg: &WasmNamespaceConfig,
        tombstone_json: &str,
    ) -> Result<bool, JsError> {
        let tomb = RevocationTombstone::from_json_str(tombstone_json)
            .ok_or_else(|| js_err("invalid tombstone json"))?;
        self.inner.ingest_tracked(&cfg.inner, &tomb).map_err(js_err)
    }

    pub fn observe_root(&mut self, root_fp_hex: &str) -> Result<(), JsError> {
        self.inner.observe_root(root_fp_hex).map_err(js_err)
    }

    pub fn is_cert_revoked_json(
        &self,
        cfg: &WasmNamespaceConfig,
        cert_json: &str,
    ) -> Result<bool, JsError> {
        let cert =
            DelegationCert::from_json_str(cert_json).ok_or_else(|| js_err("invalid cert json"))?;
        Ok(self.inner.is_cert_revoked(&cfg.inner, &cert))
    }

    pub fn generation(&self) -> f64 {
        self.inner.generation() as f64
    }

    pub fn min_valid_serial(&self, root_fp_hex: &str) -> f64 {
        self.inner.min_valid_serial(root_fp_hex) as f64
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        "RevocationStore(<redacted>)".to_string()
    }
}

impl Default for WasmRevocationStore {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub fn wasm_pairing_safety_number_json(
    cfg: &WasmNamespaceConfig,
    root_ed_pub: &[u8],
    root_mldsa_pub: &[u8],
    req_json: &str,
) -> Result<String, JsError> {
    let re: [u8; ED25519_PUB_LEN] = exact_bytes(root_ed_pub, "root_ed_pub")?;
    let rm: [u8; MLDSA65_PUB_LEN] = exact_bytes(root_mldsa_pub, "root_mldsa_pub")?;
    let req = DeviceLinkRequest::from_json_str(req_json)
        .ok_or_else(|| js_err("invalid link request json"))?;
    let sn = pairing_safety_number(&cfg.inner, &re, &rm, &req).map_err(js_err)?;
    serde_json::to_string(&sn).map_err(js_err)
}

#[wasm_bindgen]
pub fn wasm_delegation_cert_hash_b64(cfg: &WasmNamespaceConfig, cert_json: &str) -> Option<String> {
    let cert = DelegationCert::from_json_str(cert_json)?;
    delegation_cert_hash(&cfg.inner, &cert).map(|h| STANDARD.encode(h))
}

#[wasm_bindgen]
pub fn wasm_verify_delegation_cert_json(
    cfg: &WasmNamespaceConfig,
    cert_json: &str,
    required_cap: f64,
    now_unix_s: Option<f64>,
) -> Option<String> {
    let cert = DelegationCert::from_json_str(cert_json)?;
    let cap64 = f64_to_u64(required_cap, "required_cap").ok()?;
    let cap = u32::try_from(cap64).ok()?;
    let now = match now_unix_s {
        Some(v) => Some(f64_to_u64(v, "now_unix_s").ok()?),
        None => None,
    };
    let (info, _, _, _, _, _) = verify_delegation_cert(&cfg.inner, &cert, cap, now, None)?;
    Some(info.to_value().to_string())
}

#[wasm_bindgen]
pub fn wasm_verify_delegation_cert_with_revocations_json(
    cfg: &WasmNamespaceConfig,
    cert_json: &str,
    required_cap: f64,
    now_unix_s: Option<f64>,
    revocations: &WasmRevocationStore,
) -> Option<String> {
    let cert = DelegationCert::from_json_str(cert_json)?;
    let cap64 = f64_to_u64(required_cap, "required_cap").ok()?;
    let cap = u32::try_from(cap64).ok()?;
    let now = match now_unix_s {
        Some(v) => Some(f64_to_u64(v, "now_unix_s").ok()?),
        None => None,
    };
    let (info, _, _, _, _, _) = verify_delegation_cert(
        &cfg.inner,
        &cert,
        cap,
        now,
        Some(&revocations.inner),
    )?;
    Some(info.to_value().to_string())
}

#[wasm_bindgen]
pub fn wasm_verify_revocation_tombstone_json(
    cfg: &WasmNamespaceConfig,
    tombstone_json: &str,
) -> Option<String> {
    let tomb = RevocationTombstone::from_json_str(tombstone_json)?;
    let fp = verify_revocation_tombstone(&cfg.inner, &tomb)?;
    serde_json::to_string(&fp).ok()
}

#[wasm_bindgen]
pub fn wasm_verify_identity_assertion_at_json(
    cfg: &WasmNamespaceConfig,
    room_id: &str,
    peer_id: &str,
    rk_b64url: &str,
    assertion_json: &str,
    now_unix_s: Option<f64>,
) -> Option<String> {
    let rk_bytes = URL_SAFE_NO_PAD.decode(rk_b64url).ok()?;
    let rk: [u8; XWING_PUB_LEN] = rk_bytes.as_slice().try_into().ok()?;
    let a: IdentityAssertion = serde_json::from_str(assertion_json).ok()?;
    let now = match now_unix_s {
        Some(v) => Some(f64_to_u64(v, "now_unix_s").ok()?),
        None => None,
    };
    let (_, _, fp, del) =
        verify_identity_assertion_at(&cfg.inner, room_id, peer_id, &rk, &a, now, None)?;
    serde_json::to_string(&json!({ "identity": fp, "delegation": del })).ok()
}

#[wasm_bindgen]
pub fn wasm_verify_identity_assertion_with_revocations_json(
    cfg: &WasmNamespaceConfig,
    room_id: &str,
    peer_id: &str,
    rk_b64url: &str,
    assertion_json: &str,
    now_unix_s: Option<f64>,
    revocations: &WasmRevocationStore,
) -> Option<String> {
    let rk_bytes = URL_SAFE_NO_PAD.decode(rk_b64url).ok()?;
    let rk: [u8; XWING_PUB_LEN] = rk_bytes.as_slice().try_into().ok()?;
    let a: IdentityAssertion = serde_json::from_str(assertion_json).ok()?;
    let now = match now_unix_s {
        Some(v) => Some(f64_to_u64(v, "now_unix_s").ok()?),
        None => None,
    };
    let (_, _, fp, del) = verify_identity_assertion_at(
        &cfg.inner,
        room_id,
        peer_id,
        &rk,
        &a,
        now,
        Some(&revocations.inner),
    )?;
    serde_json::to_string(&json!({ "identity": fp, "delegation": del })).ok()
}

#[wasm_bindgen]
pub fn wasm_verify_identity_assertion(
    cfg: &WasmNamespaceConfig,
    room_id: &str,
    peer_id: &str,
    rk_b64url: &str,
    assertion_json: &str,
) -> Option<String> {
    let rk_bytes = URL_SAFE_NO_PAD.decode(rk_b64url).ok()?;
    let rk: [u8; XWING_PUB_LEN] = rk_bytes.as_slice().try_into().ok()?;
    let a: IdentityAssertion = serde_json::from_str(assertion_json).ok()?;
    let fp = verify_identity_assertion(&cfg.inner, room_id, peer_id, &rk, &a)?;
    serde_json::to_string(&fp).ok()
}

#[wasm_bindgen]
pub fn wasm_verify_bundle_identity(
    cfg: &WasmNamespaceConfig,
    kx: &[u8],
    xw: &[u8],
    mk: &[u8],
    bundle_id_json: &str,
) -> Result<Option<String>, JsError> {
    let k: [u8; 32] = exact_bytes(kx, "kx")?;
    let x: [u8; 1216] = exact_bytes(xw, "xw")?;
    let m: [u8; 1568] = exact_bytes(mk, "mk")?;
    let Ok(bid) = serde_json::from_str::<BundleIdentity>(bundle_id_json) else {
        return Ok(None);
    };
    let res = verify_bundle_identity(&cfg.inner, &k, &x, &m, &bid);
    Ok(res.map(|(ed, mldsa)| {
        let ed_arr: [u8; ED25519_PUB_LEN] = ed;
        let ml_arr: [u8; MLDSA65_PUB_LEN] = mldsa;
        serde_json::to_string(&ap2p_core::identity::fingerprint(&ed_arr, &ml_arr))
            .unwrap_or_default()
    }))
}

#[wasm_bindgen]
pub struct WasmInviteData {
    secret: Option<WasmRoomSecret>,
    endpoints: Vec<String>,
}

#[wasm_bindgen]
impl WasmInviteData {
    pub fn take_secret(&mut self) -> Result<WasmRoomSecret, JsError> {
        self.secret
            .take()
            .ok_or_else(|| js_err("invite secret already taken"))
    }

    pub fn endpoints_json(&self) -> String {
        serde_json::to_string(&self.endpoints).expect("endpoints json")
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        "<redacted>".to_string()
    }
}

#[wasm_bindgen]
pub fn wasm_encode_invite_fragment(secret: &WasmRoomSecret, param: Option<String>) -> String {
    encode_invite_fragment(&secret.inner, param.as_deref()).to_string()
}

#[wasm_bindgen]
pub fn wasm_encode_multi_invite_fragment(
    secret: &WasmRoomSecret,
    endpoints_json: &str,
    param: Option<String>,
) -> Result<String, JsError> {
    let endpoints: Vec<String> = serde_json::from_str(endpoints_json).map_err(js_err)?;
    encode_multi_invite_fragment(&secret.inner, &endpoints, param.as_deref())
        .map(|s| s.to_string())
        .map_err(js_err)
}

#[wasm_bindgen]
pub fn wasm_parse_invite_fragment(fragment: &str, param: Option<String>) -> Option<WasmRoomSecret> {
    let secret = parse_invite_fragment(fragment, param.as_deref())?;
    Some(WasmRoomSecret { inner: secret })
}

#[wasm_bindgen]
pub fn wasm_parse_multi_invite_fragment(
    fragment: &str,
    param: Option<String>,
) -> Option<WasmInviteData> {
    let data = parse_multi_invite_fragment(fragment, param.as_deref())?;
    Some(WasmInviteData {
        secret: Some(WasmRoomSecret { inner: data.secret }),
        endpoints: data.endpoints,
    })
}

#[wasm_bindgen]
pub fn wasm_scrubbed_url_without_fragment(url: &str) -> String {
    scrubbed_url_without_fragment(url).to_string()
}

// ---------------------------------------------------------------------------
// 1:1 Post-Quantum Sealed Sessions & Sealed State Persistence
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub struct WasmPrivateBundle {
    inner: PrivateBundle,
}

#[wasm_bindgen]
impl WasmPrivateBundle {
    pub fn generate() -> WasmPrivateBundle {
        let mut rng = JsCryptoRng;
        Self {
            inner: PrivateBundle::generate(&mut rng),
        }
    }

    pub fn from_seeds(kx: &[u8], xw: &[u8], mk: &[u8]) -> Result<WasmPrivateBundle, JsError> {
        let k: [u8; X25519_LEN] = exact_bytes(kx, "kx")?;
        let x: [u8; XWING_SEED_LEN] = exact_bytes(xw, "xw")?;
        let m: [u8; MLKEM1024_SEED_LEN] = exact_bytes(mk, "mk")?;
        Ok(Self {
            inner: PrivateBundle::from_seeds(k, x, m),
        })
    }

    pub fn public_bundle_json(&self, bundle_id_json: Option<String>) -> Result<String, JsError> {
        let bid = match bundle_id_json {
            Some(s) => Some(serde_json::from_str::<BundleIdentity>(&s).map_err(js_err)?),
            None => None,
        };
        serde_json::to_string(&self.inner.public_bundle(bid)).map_err(js_err)
    }

    pub fn public_bundle_b64url(&self, bundle_id_json: Option<String>) -> Result<String, JsError> {
        let bid = match bundle_id_json {
            Some(s) => Some(serde_json::from_str::<BundleIdentity>(&s).map_err(js_err)?),
            None => None,
        };
        Ok(self.inner.public_bundle(bid).to_b64url())
    }

    pub fn sign_with_identity(
        &self,
        identity: &WasmHybridIdentity,
        cfg: &WasmNamespaceConfig,
    ) -> Result<String, JsError> {
        let pb = self.inner.public_bundle(None);
        let kx: [u8; 32] = URL_SAFE_NO_PAD
            .decode(&pb.kx)
            .map_err(js_err)?
            .try_into()
            .map_err(|_| js_err("bad kx"))?;
        let xw: [u8; 1216] = URL_SAFE_NO_PAD
            .decode(&pb.xw)
            .map_err(js_err)?
            .try_into()
            .map_err(|_| js_err("bad xw"))?;
        let mk: [u8; 1568] = URL_SAFE_NO_PAD
            .decode(&pb.mk)
            .map_err(js_err)?
            .try_into()
            .map_err(|_| js_err("bad mk"))?;
        let mut rng = JsCryptoRng;
        let bid = identity
            .inner
            .sign_bundle(&cfg.inner, &kx, &xw, &mk, &mut rng)
            .map_err(js_err)?;
        serde_json::to_string(&bid).map_err(js_err)
    }

    pub fn sign_with_identity_deterministic(
        &self,
        identity: &WasmHybridIdentity,
        cfg: &WasmNamespaceConfig,
        mldsa_sign_seed: &[u8],
    ) -> Result<String, JsError> {
        let pb = self.inner.public_bundle(None);
        let kx: [u8; 32] = URL_SAFE_NO_PAD
            .decode(&pb.kx)
            .map_err(js_err)?
            .try_into()
            .map_err(|_| js_err("bad kx"))?;
        let xw: [u8; 1216] = URL_SAFE_NO_PAD
            .decode(&pb.xw)
            .map_err(js_err)?
            .try_into()
            .map_err(|_| js_err("bad xw"))?;
        let mk: [u8; 1568] = URL_SAFE_NO_PAD
            .decode(&pb.mk)
            .map_err(js_err)?
            .try_into()
            .map_err(|_| js_err("bad mk"))?;
        let ss: [u8; 32] = exact_bytes(mldsa_sign_seed, "mldsa_sign_seed")?;
        let bid = identity
            .inner
            .sign_bundle_deterministic(&cfg.inner, &kx, &xw, &mk, &ss)
            .map_err(js_err)?;
        serde_json::to_string(&bid).map_err(js_err)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

#[wasm_bindgen]
pub fn wasm_parse_public_bundle_b64url(b64url: &str) -> Option<String> {
    let pb = PublicBundle::from_b64url(b64url)?;
    serde_json::to_string(&pb).ok()
}

#[wasm_bindgen]
pub struct WasmSealedStateGuard {
    inner: SealedStateGuard,
}

#[wasm_bindgen]
impl WasmSealedStateGuard {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmSealedStateGuard {
        Self {
            inner: SealedStateGuard::new(),
        }
    }

    pub fn for_slot(slot: &str) -> WasmSealedStateGuard {
        Self {
            inner: SealedStateGuard::for_slot(slot),
        }
    }

    pub fn set_slot(&mut self, slot: &str) {
        self.inner = std::mem::take(&mut self.inner).with_slot(slot);
    }

    pub fn slot(&self) -> Option<String> {
        self.inner.slot().map(str::to_string)
    }

    pub fn with_expected(
        generation: u64,
        save_token: &[u8],
    ) -> Result<WasmSealedStateGuard, JsError> {
        let tok: [u8; 16] = exact_bytes(save_token, "save_token")?;
        Ok(Self {
            inner: SealedStateGuard::with_expected(generation, tok),
        })
    }

    pub fn last_generation(&self) -> Option<u64> {
        self.inner.last_generation()
    }

    pub fn last_save_token(&self) -> Option<Vec<u8>> {
        self.inner.last_save_token().map(|t| t.to_vec())
    }
}

impl Default for WasmSealedStateGuard {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize)]
struct SealedResultDto {
    blob_b64: String,
    generation: u64,
    save_token_b64: String,
}

#[wasm_bindgen]
pub struct WasmSession {
    inner: Session,
}

#[wasm_bindgen]
pub struct WasmSessionAcceptResult {
    session: Option<WasmSession>,
    plaintext: Zeroizing<Vec<u8>>,
}

#[wasm_bindgen]
impl WasmSessionAcceptResult {
    pub fn take_session(&mut self) -> Result<WasmSession, JsError> {
        self.session
            .take()
            .ok_or_else(|| js_err("session already taken"))
    }

    pub fn take_plaintext(&mut self) -> Vec<u8> {
        let out = self.plaintext.to_vec();
        self.plaintext.zeroize();
        out
    }

    pub fn plaintext(&self) -> Vec<u8> {
        self.plaintext.to_vec()
    }
}

#[wasm_bindgen]
pub struct WasmSessionImportResult {
    session: Option<WasmSession>,
    guard: Option<WasmSealedStateGuard>,
}

#[wasm_bindgen]
impl WasmSessionImportResult {
    pub fn take_session(&mut self) -> Result<WasmSession, JsError> {
        self.session
            .take()
            .ok_or_else(|| js_err("session already taken"))
    }

    pub fn take_guard(&mut self) -> Result<WasmSealedStateGuard, JsError> {
        self.guard
            .take()
            .ok_or_else(|| js_err("guard already taken"))
    }
}

#[wasm_bindgen]
impl WasmSession {
    pub fn begin(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        their_bundle_json: &str,
        context: &str,
    ) -> Result<WasmSession, JsError> {
        Self::begin_at(cfg, me, my_id_json, their_bundle_json, context, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn begin_at(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        their_bundle_json: &str,
        context: &str,
        now_unix_s: Option<f64>,
    ) -> Result<WasmSession, JsError> {
        Self::begin_inner(cfg, me, my_id_json, their_bundle_json, context, now_unix_s, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn begin_with_revocations(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        their_bundle_json: &str,
        context: &str,
        now_unix_s: Option<f64>,
        revocations: &WasmRevocationStore,
    ) -> Result<WasmSession, JsError> {
        Self::begin_inner(
            cfg,
            me,
            my_id_json,
            their_bundle_json,
            context,
            now_unix_s,
            Some(&revocations.inner),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn begin_inner(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        their_bundle_json: &str,
        context: &str,
        now_unix_s: Option<f64>,
        revocations: Option<&RevocationStore>,
    ) -> Result<WasmSession, JsError> {
        let my_id = match my_id_json {
            Some(s) => Some(serde_json::from_str::<BundleIdentity>(&s).map_err(js_err)?),
            None => None,
        };
        let their: PublicBundle = serde_json::from_str(their_bundle_json).map_err(js_err)?;
        let now = match now_unix_s {
            Some(v) => Some(f64_to_u64(v, "now_unix_s")?),
            None => None,
        };
        let mut rng = JsCryptoRng;
        let inner = Session::begin_at(
            &cfg.inner,
            &me.inner,
            my_id,
            &their,
            context,
            now,
            revocations,
            &mut rng,
        )
        .ok_or_else(|| js_err("session begin failed (invalid bundle or signature)"))?;
        Ok(Self { inner })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn begin_with_seeds(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        their_bundle_json: &str,
        context: &str,
        ek: &[u8],
        xw_encap: &[u8],
        mk_encap: &[u8],
        dh_ratchet: &[u8],
        kem_ratchet: &[u8],
    ) -> Result<WasmSession, JsError> {
        let my_id = match my_id_json {
            Some(s) => Some(serde_json::from_str::<BundleIdentity>(&s).map_err(js_err)?),
            None => None,
        };
        let their: PublicBundle = serde_json::from_str(their_bundle_json).map_err(js_err)?;
        let seeds = BeginSeeds {
            ek: exact_bytes(ek, "ek")?,
            xw_encap: exact_bytes(xw_encap, "xw_encap")?,
            mk_encap: exact_bytes(mk_encap, "mk_encap")?,
            dh_ratchet: exact_bytes(dh_ratchet, "dh_ratchet")?,
            kem_ratchet: exact_bytes(kem_ratchet, "kem_ratchet")?,
        };
        let inner =
            Session::begin_with_seeds(&cfg.inner, &me.inner, my_id, &their, context, &seeds)
                .ok_or_else(|| js_err("session begin_with_seeds failed"))?;
        Ok(Self { inner })
    }

    pub fn accept(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        envelope: &[u8],
        context: &str,
    ) -> Result<Option<WasmSessionAcceptResult>, JsError> {
        Self::accept_at(cfg, me, my_id_json, envelope, context, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn accept_at(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        envelope: &[u8],
        context: &str,
        now_unix_s: Option<f64>,
    ) -> Result<Option<WasmSessionAcceptResult>, JsError> {
        Self::accept_inner(cfg, me, my_id_json, envelope, context, now_unix_s, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn accept_with_revocations(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        envelope: &[u8],
        context: &str,
        now_unix_s: Option<f64>,
        revocations: &WasmRevocationStore,
    ) -> Result<Option<WasmSessionAcceptResult>, JsError> {
        Self::accept_inner(
            cfg,
            me,
            my_id_json,
            envelope,
            context,
            now_unix_s,
            Some(&revocations.inner),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn accept_inner(
        cfg: &WasmNamespaceConfig,
        me: &WasmPrivateBundle,
        my_id_json: Option<String>,
        envelope: &[u8],
        context: &str,
        now_unix_s: Option<f64>,
        revocations: Option<&RevocationStore>,
    ) -> Result<Option<WasmSessionAcceptResult>, JsError> {
        let my_id = match my_id_json {
            Some(s) => Some(serde_json::from_str::<BundleIdentity>(&s).map_err(js_err)?),
            None => None,
        };
        let now = match now_unix_s {
            Some(v) => Some(f64_to_u64(v, "now_unix_s")?),
            None => None,
        };
        let Some((inner, plaintext)) = Session::accept_at(
            &cfg.inner,
            &me.inner,
            my_id,
            envelope,
            context,
            now,
            revocations,
        ) else {
            return Ok(None);
        };
        Ok(Some(WasmSessionAcceptResult {
            session: Some(Self { inner }),
            plaintext: Zeroizing::new(plaintext),
        }))
    }

    pub fn prepare_responder_turn(&mut self) -> Result<(), JsError> {
        let mut rng = JsCryptoRng;
        self.inner.prepare_responder_turn(&mut rng).map_err(js_err)
    }

    pub fn prepare_responder_turn_with_seeds(
        &mut self,
        dh_ratchet: &[u8],
        kem_ratchet: &[u8],
        xw_encap: &[u8],
        auth_encap: &[u8],
    ) -> Result<(), JsError> {
        let seeds = TurnSeeds {
            dh_ratchet: exact_bytes(dh_ratchet, "dh_ratchet")?,
            kem_ratchet: exact_bytes(kem_ratchet, "kem_ratchet")?,
            xw_encap: exact_bytes(xw_encap, "xw_encap")?,
            auth_encap: exact_bytes(auth_encap, "auth_encap")?,
        };
        self.inner
            .prepare_responder_turn_with_seeds(&seeds)
            .map_err(js_err)
    }

    pub fn can_seal(&self) -> bool {
        self.inner.can_seal()
    }

    pub fn seal(
        &mut self,
        their_bundle_json: Option<String>,
        context: Option<String>,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        let target = match (their_bundle_json, context) {
            (Some(b), Some(c)) => {
                Some((serde_json::from_str::<PublicBundle>(&b).map_err(js_err)?, c))
            }
            _ => None,
        };
        let target_ref = target.as_ref().map(|(b, c)| (b, c.as_str()));
        let mut rng = JsCryptoRng;
        self.inner
            .seal(target_ref, plaintext, &mut rng)
            .map_err(js_err)
    }

    pub fn seal_with_nonce(
        &mut self,
        their_bundle_json: Option<String>,
        context: Option<String>,
        plaintext: &[u8],
        nonce: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        let n: [u8; 16] = exact_bytes(nonce, "nonce")?;
        let target = match (their_bundle_json, context) {
            (Some(b), Some(c)) => {
                Some((serde_json::from_str::<PublicBundle>(&b).map_err(js_err)?, c))
            }
            _ => None,
        };
        let target_ref = target.as_ref().map(|(b, c)| (b, c.as_str()));
        self.inner
            .seal_with_nonce(target_ref, plaintext, &n)
            .map_err(js_err)
    }

    pub fn open_json(&mut self, envelope: &[u8]) -> Result<String, JsError> {
        let mut rng = JsCryptoRng;
        let out = match self.inner.open(envelope, &mut rng) {
            OpenOutcome::Opened(pt) => json!({
                "status": "opened",
                "plaintext_b64": STANDARD.encode(pt),
            }),
            OpenOutcome::Again => json!({ "status": "again" }),
            OpenOutcome::Drop => json!({ "status": "drop" }),
        };
        serde_json::to_string(&out).map_err(js_err)
    }

    pub fn open_with_seeds_json(
        &mut self,
        envelope: &[u8],
        dh_ratchet: &[u8],
        kem_ratchet: &[u8],
        xw_encap: &[u8],
        auth_encap: &[u8],
    ) -> Result<String, JsError> {
        let seeds = TurnSeeds {
            dh_ratchet: exact_bytes(dh_ratchet, "dh_ratchet")?,
            kem_ratchet: exact_bytes(kem_ratchet, "kem_ratchet")?,
            xw_encap: exact_bytes(xw_encap, "xw_encap")?,
            auth_encap: exact_bytes(auth_encap, "auth_encap")?,
        };
        let out = match self.inner.open_with_seeds(envelope, &seeds) {
            OpenOutcome::Opened(pt) => json!({
                "status": "opened",
                "plaintext_b64": STANDARD.encode(pt),
            }),
            OpenOutcome::Again => json!({ "status": "again" }),
            OpenOutcome::Drop => json!({ "status": "drop" }),
        };
        serde_json::to_string(&out).map_err(js_err)
    }

    pub fn matches_header_tag(&self, envelope: &[u8]) -> bool {
        self.inner.matches_header_tag(envelope)
    }

    pub fn safety_number(&self) -> String {
        self.inner.safety_number().join(" ")
    }

    pub fn safety_number_json(&self) -> String {
        serde_json::to_string(&self.inner.safety_number()).expect("safety number json")
    }

    pub fn session_hash_b64(&self) -> String {
        STANDARD.encode(self.inner.session_hash())
    }

    pub fn peer_identity_json(&self) -> Option<String> {
        self.inner
            .peer_identity()
            .and_then(|fp| serde_json::to_string(fp).ok())
    }

    pub fn peer_delegation_json(&self) -> Option<String> {
        self.inner
            .peer_delegation()
            .map(|d| d.to_value().to_string())
    }

    pub fn peer_delegation_valid(&self, now_unix_s: f64) -> Result<bool, JsError> {
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        Ok(self.inner.is_delegation_valid(Some(now), None))
    }

    pub fn peer_delegation_valid_with_revocations(
        &self,
        now_unix_s: f64,
        revocations: &WasmRevocationStore,
    ) -> Result<bool, JsError> {
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        Ok(self
            .inner
            .is_delegation_valid(Some(now), Some(&revocations.inner)))
    }

    pub fn seal_at(
        &mut self,
        their_bundle_json: Option<String>,
        context: Option<String>,
        plaintext: &[u8],
        now_unix_s: f64,
    ) -> Result<Vec<u8>, JsError> {
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        let target = match (their_bundle_json, context) {
            (Some(b), Some(c)) => {
                Some((serde_json::from_str::<PublicBundle>(&b).map_err(js_err)?, c))
            }
            _ => None,
        };
        let target_ref = target.as_ref().map(|(b, c)| (b, c.as_str()));
        let mut rng = JsCryptoRng;
        self.inner
            .seal_at(target_ref, plaintext, Some(now), None, &mut rng)
            .map_err(js_err)
    }

    pub fn seal_with_revocations(
        &mut self,
        their_bundle_json: Option<String>,
        context: Option<String>,
        plaintext: &[u8],
        now_unix_s: f64,
        revocations: &WasmRevocationStore,
    ) -> Result<Vec<u8>, JsError> {
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        let target = match (their_bundle_json, context) {
            (Some(b), Some(c)) => {
                Some((serde_json::from_str::<PublicBundle>(&b).map_err(js_err)?, c))
            }
            _ => None,
        };
        let target_ref = target.as_ref().map(|(b, c)| (b, c.as_str()));
        let mut rng = JsCryptoRng;
        self.inner
            .seal_at(
                target_ref,
                plaintext,
                Some(now),
                Some(&revocations.inner),
                &mut rng,
            )
            .map_err(js_err)
    }

    pub fn open_at_json(&mut self, envelope: &[u8], now_unix_s: f64) -> Result<String, JsError> {
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        if !self.inner.is_delegation_valid(Some(now), None) {
            return Ok(r#"{"status":"drop"}"#.to_string());
        }
        self.open_json(envelope)
    }

    pub fn open_with_revocations_json(
        &mut self,
        envelope: &[u8],
        now_unix_s: f64,
        revocations: &WasmRevocationStore,
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        if !self
            .inner
            .is_delegation_valid(Some(now), Some(&revocations.inner))
        {
            return Ok(r#"{"status":"drop"}"#.to_string());
        }
        self.open_json(envelope)
    }

    pub fn import_sealed_at(
        cfg: &WasmNamespaceConfig,
        storage_key: &[u8],
        blob: &[u8],
        expected: &WasmSealedStateGuard,
        now_unix_s: f64,
    ) -> Result<WasmSessionImportResult, JsError> {
        let k: [u8; 32] = exact_bytes(storage_key, "storage_key")?;
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        let (session, guard) =
            Session::import_sealed_at(&cfg.inner, &k, blob, &expected.inner, Some(now), None)
                .map_err(js_err)?;
        Ok(WasmSessionImportResult {
            session: Some(Self { inner: session }),
            guard: Some(WasmSealedStateGuard { inner: guard }),
        })
    }

    pub fn import_sealed_with_revocations(
        cfg: &WasmNamespaceConfig,
        storage_key: &[u8],
        blob: &[u8],
        expected: &WasmSealedStateGuard,
        now_unix_s: f64,
        revocations: &WasmRevocationStore,
    ) -> Result<WasmSessionImportResult, JsError> {
        let k: [u8; 32] = exact_bytes(storage_key, "storage_key")?;
        let now = f64_to_u64(now_unix_s, "now_unix_s")?;
        let (session, guard) = Session::import_sealed_at(
            &cfg.inner,
            &k,
            blob,
            &expected.inner,
            Some(now),
            Some(&revocations.inner),
        )
        .map_err(js_err)?;
        Ok(WasmSessionImportResult {
            session: Some(Self { inner: session }),
            guard: Some(WasmSealedStateGuard { inner: guard }),
        })
    }

    pub fn export_sealed_json(
        &self,
        storage_key: &[u8],
        guard: &mut WasmSealedStateGuard,
    ) -> Result<String, JsError> {
        let k: [u8; 32] = exact_bytes(storage_key, "storage_key")?;
        let mut rng = JsCryptoRng;
        let (blob, generation, save_token) = self
            .inner
            .export_sealed(&k, &mut guard.inner, &mut rng)
            .map_err(js_err)?;
        serde_json::to_string(&SealedResultDto {
            blob_b64: STANDARD.encode(blob),
            generation,
            save_token_b64: STANDARD.encode(save_token),
        })
        .map_err(js_err)
    }

    pub fn export_sealed_deterministic_json(
        &self,
        storage_key: &[u8],
        guard: &mut WasmSealedStateGuard,
        nonce: &[u8],
        save_token: &[u8],
    ) -> Result<String, JsError> {
        let k: [u8; 32] = exact_bytes(storage_key, "storage_key")?;
        let n: [u8; 12] = exact_bytes(nonce, "nonce")?;
        let tok: [u8; 16] = exact_bytes(save_token, "save_token")?;
        let (blob, generation, out_tok) = self
            .inner
            .export_sealed_deterministic(&k, &mut guard.inner, &n, &tok)
            .map_err(js_err)?;
        serde_json::to_string(&SealedResultDto {
            blob_b64: STANDARD.encode(blob),
            generation,
            save_token_b64: STANDARD.encode(out_tok),
        })
        .map_err(js_err)
    }

    pub fn import_sealed(
        cfg: &WasmNamespaceConfig,
        storage_key: &[u8],
        blob: &[u8],
        expected: &WasmSealedStateGuard,
    ) -> Result<WasmSessionImportResult, JsError> {
        let k: [u8; 32] = exact_bytes(storage_key, "storage_key")?;
        let (session, guard) =
            Session::import_sealed(&cfg.inner, &k, blob, &expected.inner).map_err(js_err)?;
        Ok(WasmSessionImportResult {
            session: Some(Self { inner: session }),
            guard: Some(WasmSealedStateGuard { inner: guard }),
        })
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

// ---------------------------------------------------------------------------
// MailboxEngine
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub struct WasmMailboxEngine {
    inner: MailboxEngine,
}

fn parse_poll_items(items_json: &str) -> Result<Vec<(String, Vec<u8>)>, JsError> {
    let val: Value = serde_json::from_str(items_json).map_err(js_err)?;
    let arr = val
        .as_array()
        .ok_or_else(|| js_err("items_json must be array"))?;
    let mut out = Vec::with_capacity(arr.len());
    for it in arr {
        let seq = it
            .get("seq")
            .and_then(Value::as_str)
            .ok_or_else(|| js_err("missing seq"))?;
        let p = it
            .get("payload_b64")
            .and_then(Value::as_str)
            .ok_or_else(|| js_err("missing payload_b64"))?;
        if let Ok(bytes) = STANDARD.decode(p) {
            out.push((seq.to_string(), bytes));
        }
    }
    Ok(out)
}

#[wasm_bindgen]
impl WasmMailboxEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(
        cfg: &WasmNamespaceConfig,
        secret: &WasmRoomSecret,
        rotation_mode: &str,
        lookback_days: u32,
    ) -> Result<WasmMailboxEngine, JsError> {
        let rot = parse_rotation(rotation_mode, lookback_days)?;
        Ok(Self {
            inner: MailboxEngine::new(cfg.inner.clone(), secret.inner.clone(), rot),
        })
    }

    pub fn build_deposit_json(&self, now_unix_s: f64, inner_json: &str) -> Result<String, JsError> {
        let now_s = f64_to_u64(now_unix_s, "now_unix_s")?;
        let mut rng = JsCryptoRng;
        let dep = self
            .inner
            .build_deposit(now_s, inner_json, &mut rng)
            .map_err(js_err)?;
        serde_json::to_string(&json!({
            "bucket": dep.bucket,
            "mailbox_room_id": dep.mailbox_room_id,
            "blob_b64": STANDARD.encode(dep.blob),
        }))
        .map_err(js_err)
    }

    pub fn build_deposit_with_iv_json(
        &self,
        now_unix_s: f64,
        inner_json: &str,
        random_iv: &[u8],
    ) -> Result<String, JsError> {
        let now_s = f64_to_u64(now_unix_s, "now_unix_s")?;
        let iv: [u8; 12] = exact_bytes(random_iv, "random_iv")?;
        let dep = self
            .inner
            .build_deposit_with_iv(now_s, inner_json, &iv)
            .map_err(js_err)?;
        serde_json::to_string(&json!({
            "bucket": dep.bucket,
            "mailbox_room_id": dep.mailbox_room_id,
            "blob_b64": STANDARD.encode(dep.blob),
        }))
        .map_err(js_err)
    }

    pub fn build_revocation_deposit_json(
        &self,
        now_unix_s: f64,
        tombstone_json: &str,
    ) -> Result<String, JsError> {
        let now_s = f64_to_u64(now_unix_s, "now_unix_s")?;
        let tomb = RevocationTombstone::from_json_str(tombstone_json)
            .ok_or_else(|| js_err("invalid tombstone json"))?;
        let mut rng = JsCryptoRng;
        let dep = self
            .inner
            .build_revocation_deposit(now_s, &tomb, &mut rng)
            .map_err(js_err)?;
        serde_json::to_string(&json!({
            "bucket": dep.bucket,
            "mailbox_room_id": dep.mailbox_room_id,
            "blob_b64": STANDARD.encode(dep.blob),
        }))
        .map_err(js_err)
    }

    pub fn poll_targets_json(&self, now_unix_s: f64) -> Result<String, JsError> {
        self.poll_targets_for_json("", now_unix_s)
    }

    pub fn poll_targets_for_json(
        &self,
        endpoint_id: &str,
        now_unix_s: f64,
    ) -> Result<String, JsError> {
        let now_s = f64_to_u64(now_unix_s, "now_unix_s")?;
        let targets: Vec<Value> = self
            .inner
            .poll_targets_for(endpoint_id, now_s)
            .into_iter()
            .map(|t| {
                json!({
                    "bucket": t.bucket,
                    "mailbox_room_id": t.mailbox_room_id,
                    "after_seq": t.after_seq,
                })
            })
            .collect();
        serde_json::to_string(&targets).map_err(js_err)
    }

    pub fn ingest_polled_json(
        &mut self,
        bucket: &str,
        oldest_seq: Option<String>,
        items_json: &str,
    ) -> Result<String, JsError> {
        self.ingest_polled_for_json("", bucket, oldest_seq, items_json)
    }

    pub fn ingest_polled_for_json(
        &mut self,
        endpoint_id: &str,
        bucket: &str,
        oldest_seq: Option<String>,
        items_json: &str,
    ) -> Result<String, JsError> {
        let decoded = parse_poll_items(items_json)?;
        let refs: Vec<(&str, &[u8])> = decoded
            .iter()
            .map(|(s, b)| (s.as_str(), b.as_slice()))
            .collect();
        let messages =
            self.inner
                .ingest_polled_for(endpoint_id, bucket, oldest_seq.as_deref(), &refs);
        serde_json::to_string(&messages).map_err(js_err)
    }

    pub fn ingest_polled_items_for_json(
        &mut self,
        endpoint_id: &str,
        bucket: &str,
        oldest_seq: Option<String>,
        items_json: &str,
    ) -> Result<String, JsError> {
        let decoded = parse_poll_items(items_json)?;
        let refs: Vec<(&str, &[u8])> = decoded
            .iter()
            .map(|(s, b)| (s.as_str(), b.as_slice()))
            .collect();
        let entries: Vec<Value> = self
            .inner
            .ingest_polled_items_for(endpoint_id, bucket, oldest_seq.as_deref(), &refs)
            .into_iter()
            .map(|it| {
                json!({
                    "bucket": it.bucket,
                    "seq": it.seq,
                    "value": it.value,
                })
            })
            .collect();
        serde_json::to_string(&entries).map_err(js_err)
    }

    pub fn open_blob_in_bucket_json(&self, bucket: &str, blob: &[u8]) -> Option<String> {
        self.inner
            .open_blob_in_bucket(bucket, blob)
            .and_then(|v| serde_json::to_string(&v).ok())
    }

    pub fn set_cursor_for(
        &mut self,
        endpoint_id: &str,
        bucket: &str,
        seq_decimal: &str,
    ) -> Result<(), JsError> {
        self.inner
            .set_cursor_for(endpoint_id, bucket, seq_decimal)
            .map_err(js_err)
    }

    pub fn export_cursors_json(&self) -> Result<String, JsError> {
        self.inner.export_cursors_json().map_err(js_err)
    }

    pub fn import_cursors_json(&mut self, cursors_json: &str) -> Result<(), JsError> {
        self.inner.import_cursors_json(cursors_json).map_err(js_err)
    }
}

// ---------------------------------------------------------------------------
// RoomEngine
// ---------------------------------------------------------------------------

fn ri_str(v: &Value, k: &str) -> Result<String, JsError> {
    v.get(k)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| js_err(format!("missing string '{k}'")))
}

fn ri_opt_str(v: &Value, k: &str) -> Result<Option<String>, JsError> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(js_err(format!("invalid string '{k}'"))),
    }
}

fn parse_room_input(input_json: &str) -> Result<RoomInput, JsError> {
    let v: Value = serde_json::from_str(input_json).map_err(js_err)?;
    let ty = ri_str(&v, "type")?;
    match ty.as_str() {
        "roster_update" => {
            let arr = v
                .get("peers")
                .and_then(Value::as_array)
                .ok_or_else(|| js_err("missing peers"))?;
            let mut peers = Vec::with_capacity(arr.len());
            for p in arr {
                peers.push(
                    p.as_str()
                        .ok_or_else(|| js_err("peer must be string"))?
                        .to_string(),
                );
            }
            Ok(RoomInput::RosterUpdate { peers })
        }
        "ws_signal" => Ok(RoomInput::WsSignal {
            from: ri_str(&v, "from")?,
            payload: ri_str(&v, "payload")?,
        }),
        "dc_text" => Ok(RoomInput::DcText {
            from: ri_str(&v, "from")?,
            text: ri_str(&v, "text")?,
        }),
        "dc_binary" => Ok(RoomInput::DcBinary {
            from: ri_str(&v, "from")?,
            data: STANDARD.decode(ri_str(&v, "data_b64")?).map_err(js_err)?,
        }),
        "dc_open" => Ok(RoomInput::DcOpen {
            peer_id: ri_str(&v, "peer_id")?,
        }),
        "dc_closed" => Ok(RoomInput::DcClosed {
            peer_id: ri_str(&v, "peer_id")?,
        }),
        "pubsub_frame" => Ok(RoomInput::PubsubFrame {
            from: ri_str(&v, "from")?,
            payload: ri_str(&v, "payload")?,
        }),
        "local_offer" => Ok(RoomInput::LocalOffer {
            peer_id: ri_str(&v, "peer_id")?,
            sdp: ri_str(&v, "sdp")?,
        }),
        "local_answer" => Ok(RoomInput::LocalAnswer {
            peer_id: ri_str(&v, "peer_id")?,
            sdp: ri_str(&v, "sdp")?,
        }),
        "local_ice_candidate" => {
            let sdp_mline_index = match v.get("sdp_mline_index") {
                None | Some(Value::Null) => None,
                Some(n) => Some(
                    u32::try_from(
                        n.as_u64()
                            .ok_or_else(|| js_err("invalid sdp_mline_index"))?,
                    )
                    .map_err(|_| js_err("invalid sdp_mline_index"))?,
                ),
            };
            Ok(RoomInput::LocalIceCandidate {
                peer_id: ri_str(&v, "peer_id")?,
                candidate: ri_opt_str(&v, "candidate")?,
                sdp_mid: ri_opt_str(&v, "sdp_mid")?,
                sdp_mline_index,
            })
        }
        "send_json" => Ok(RoomInput::SendJson {
            payload: v
                .get("payload")
                .cloned()
                .ok_or_else(|| js_err("missing payload"))?,
        }),
        "send_binary" => Ok(RoomInput::SendBinary {
            data: STANDARD.decode(ri_str(&v, "data_b64")?).map_err(js_err)?,
        }),
        "set_peer_direct_trust" => Ok(RoomInput::SetPeerDirectTrust {
            peer_id: ri_str(&v, "peer_id")?,
            trusted: v
                .get("trusted")
                .and_then(Value::as_bool)
                .ok_or_else(|| js_err("missing trusted"))?,
        }),
        "set_has_turn_servers" => Ok(RoomInput::SetHasTurnServers {
            available: v
                .get("available")
                .and_then(Value::as_bool)
                .ok_or_else(|| js_err("missing available"))?,
        }),
        "send_revocation" => Ok(RoomInput::SendRevocation {
            tombstone: v
                .get("tombstone")
                .and_then(RevocationTombstone::from_value)
                .ok_or_else(|| js_err("invalid tombstone"))?,
        }),
        "ingest_revocation" => Ok(RoomInput::IngestRevocation {
            tombstone: v
                .get("tombstone")
                .and_then(RevocationTombstone::from_value)
                .ok_or_else(|| js_err("invalid tombstone"))?,
        }),
        "pin_root" => Ok(RoomInput::PinRoot {
            root_fingerprint_hex: ri_str(&v, "root_fingerprint_hex")?,
        }),
        "import_revocations" => Ok(RoomInput::ImportRevocations {
            store_json: ri_str(&v, "store_json")?,
        }),
        "enable_media" => Ok(RoomInput::EnableMedia {
            enabled: v
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| js_err("missing enabled"))?,
        }),
        "send_media_signal" => Ok(RoomInput::SendMediaSignal {
            to: ri_str(&v, "to")?,
            payload: v
                .get("payload")
                .cloned()
                .ok_or_else(|| js_err("missing payload"))?,
        }),
        "timer_tick" => Ok(RoomInput::TimerTick),
        other => Err(js_err(format!("unknown room input type: {other}"))),
    }
}

fn command_to_value(cmd: RoomCommand) -> Value {
    match cmd {
        RoomCommand::SendWsSignal { to, payload } => json!({
            "type": "send_ws_signal", "to": to, "payload": payload,
        }),
        RoomCommand::SendDcText { to, text } => json!({
            "type": "send_dc_text", "to": to, "text": text,
        }),
        RoomCommand::SendDcBinary { to, data } => json!({
            "type": "send_dc_binary", "to": to, "data_b64": STANDARD.encode(data),
        }),
        RoomCommand::SendPubsub { topic, payload } => json!({
            "type": "send_pubsub", "topic": topic, "payload": payload,
        }),
        RoomCommand::CreatePeerConnection {
            peer_id,
            channel_label,
            relay_only,
            ice_restart,
        } => json!({
            "type": "create_peer_connection",
            "peer_id": peer_id,
            "channel_label": channel_label,
            "relay_only": relay_only,
            "ice_restart": ice_restart,
        }),
        RoomCommand::CreateOffer { peer_id } => json!({
            "type": "create_offer", "peer_id": peer_id,
        }),
        RoomCommand::CreateAnswer {
            peer_id,
            remote_sdp,
        } => json!({
            "type": "create_answer", "peer_id": peer_id, "remote_sdp": remote_sdp,
        }),
        RoomCommand::SetRemoteAnswer {
            peer_id,
            remote_sdp,
        } => json!({
            "type": "set_remote_answer", "peer_id": peer_id, "remote_sdp": remote_sdp,
        }),
        RoomCommand::AddIceCandidate {
            peer_id,
            candidate,
            sdp_mid,
            sdp_mline_index,
        } => json!({
            "type": "add_ice_candidate",
            "peer_id": peer_id,
            "candidate": candidate,
            "sdp_mid": sdp_mid,
            "sdp_mline_index": sdp_mline_index,
        }),
        RoomCommand::ClosePeerConnection { peer_id } => json!({
            "type": "close_peer_connection", "peer_id": peer_id,
        }),
        RoomCommand::EmitPeerVerified {
            peer_id,
            identity,
            delegation,
        } => json!({
            "type": "emit_peer_verified",
            "peer_id": peer_id,
            "identity": identity,
            "delegation": delegation.map(|d| d.to_value()),
        }),
        RoomCommand::EmitIdentityRevoked { root, tombstone } => json!({
            "type": "emit_identity_revoked", "root": root, "tombstone": tombstone.to_value(),
        }),
        RoomCommand::EmitSelfDelegationInvalid { reason } => json!({
            "type": "emit_self_delegation_invalid", "reason": reason,
        }),
        RoomCommand::EmitPeerLeft { peer_id } => json!({
            "type": "emit_peer_left", "peer_id": peer_id,
        }),
        RoomCommand::EmitMessage { from, payload } => json!({
            "type": "emit_message", "from": from, "payload": payload,
        }),
        RoomCommand::EmitBinary { from, data } => json!({
            "type": "emit_binary", "from": from, "data_b64": STANDARD.encode(data),
        }),
        RoomCommand::EmitAssemblyDropped { from, id, reason } => json!({
            "type": "emit_assembly_dropped",
            "from": from,
            "id": id,
            "reason": drop_reason_str(reason),
        }),
        RoomCommand::EmitDirectPolicyChanged {
            peer_id,
            allow_direct,
        } => json!({
            "type": "emit_direct_policy_changed",
            "peer_id": peer_id,
            "allow_direct": allow_direct,
        }),
        RoomCommand::EmitMediaEpochChanged {
            peer_id,
            epoch,
            gen,
            purge_prior,
        } => json!({
            "type": "emit_media_epoch_changed",
            "peer_id": peer_id,
            "epoch": epoch,
            "gen": gen,
            "purge_prior": purge_prior,
        }),
        RoomCommand::EmitMediaSignal { from, payload } => json!({
            "type": "emit_media_signal",
            "from": from,
            "payload": payload,
        }),
    }
}

fn parse_ip_privacy(s: &str) -> Result<IpPrivacy, JsError> {
    match s {
        "ws_only" => Ok(IpPrivacy::WsOnly),
        "turn_only" => Ok(IpPrivacy::TurnOnly),
        "trusted_direct" => Ok(IpPrivacy::TrustedDirect),
        "direct" => Ok(IpPrivacy::Direct),
        _ => Err(js_err(format!("invalid ip_privacy mode: {s}"))),
    }
}

#[wasm_bindgen]
pub struct WasmRoomEngine {
    inner: RoomEngine,
}

#[wasm_bindgen]
impl WasmRoomEngine {
    #[allow(clippy::too_many_arguments)]
    #[wasm_bindgen(constructor)]
    pub fn new(
        cfg: &WasmNamespaceConfig,
        secret: &WasmRoomSecret,
        self_peer_id: &str,
        identity: Option<WasmHybridIdentity>,
        ip_privacy: &str,
        has_turn_servers: bool,
        limits_json: Option<String>,
        now_ms: f64,
    ) -> Result<WasmRoomEngine, JsError> {
        let privacy = parse_ip_privacy(ip_privacy)?;
        let limits: RoomLimits = match limits_json {
            Some(ref s) if !s.trim().is_empty() => serde_json::from_str(s).map_err(js_err)?,
            _ => RoomLimits::default(),
        };
        let mut rng = JsCryptoRng;
        let inner = RoomEngine::new(
            cfg.inner.clone(),
            secret.inner.clone(),
            self_peer_id.to_string(),
            identity.map(|i| i.inner),
            privacy,
            has_turn_servers,
            limits,
            now_ms as u64,
            &mut rng,
        )
        .map_err(js_err)?;
        Ok(Self { inner })
    }

    pub fn room_id(&self) -> String {
        self.inner.room_id().to_string()
    }

    pub fn pubsub_topic(&self) -> String {
        self.inner.pubsub_topic().to_string()
    }

    pub fn self_peer_id(&self) -> String {
        self.inner.self_peer_id().to_string()
    }

    pub fn verified_peers_json(&self) -> String {
        serde_json::to_string(&self.inner.verified_peers()).expect("peers json")
    }

    pub fn current_skey_epoch(&self) -> Vec<u8> {
        self.inner.current_skey_epoch().to_vec()
    }

    pub fn peer_allow_direct(&self, peer_id: &str) -> bool {
        self.inner.peer_allow_direct(peer_id)
    }

    pub fn recommended_tick_ms(&self) -> u32 {
        self.inner.recommended_tick_ms() as u32
    }

    pub fn peer_delegation_json(&self, peer_id: &str) -> Option<String> {
        self.inner
            .peer_delegation(peer_id)
            .map(|d| d.to_value().to_string())
    }

    pub fn peer_public_keys_json(&self, peer_id: &str) -> Option<String> {
        self.inner
            .peer_public_keys(peer_id)
            .and_then(|pk| serde_json::to_string(pk).ok())
    }

    pub fn peer_transport(&self, peer_id: &str) -> Option<String> {
        self.inner.peer_transport(peer_id).map(str::to_string)
    }

    pub fn drain_pending_commands_json(&mut self) -> Result<String, JsError> {
        let cmds: Vec<Value> = self
            .inner
            .drain_pending_commands()
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn send_json_to_json(
        &mut self,
        now_ms: f64,
        to: &str,
        payload_json: &str,
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let payload: Value = serde_json::from_str(payload_json).map_err(js_err)?;
        let mut rng = JsCryptoRng;
        let cmds: Vec<Value> = self
            .inner
            .send_json_to(now, &mut rng, to, payload)
            .map_err(|e| core_peer_js_err(e, to))?
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn send_binary_to_json(
        &mut self,
        now_ms: f64,
        to: &str,
        data: &[u8],
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let mut rng = JsCryptoRng;
        let cmds: Vec<Value> = self
            .inner
            .send_binary_to(now, &mut rng, to, data)
            .map_err(|e| core_peer_js_err(e, to))?
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn revocations_json(&self) -> String {
        self.inner.revocations_json()
    }

    pub fn self_delegation_usable(&self, now_ms: f64) -> Result<bool, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        Ok(self.inner.self_delegation_usable(now))
    }

    pub fn pin_root(&mut self, root_fp_hex: &str) -> Result<(), JsError> {
        self.inner.pin_root(root_fp_hex).map_err(js_err)
    }

    pub fn import_revocations_store(
        &mut self,
        now_ms: f64,
        store: &WasmRevocationStore,
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let mut rng = JsCryptoRng;
        let cmds: Vec<Value> = self
            .inner
            .import_revocations_from_store(now, &mut rng, &store.inner)
            .map_err(js_err)?
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn sync_from_revocations_json(
        &mut self,
        now_ms: f64,
        store: &WasmRevocationStore,
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let mut rng = JsCryptoRng;
        let cmds: Vec<Value> = self
            .inner
            .sync_from_revocations(now, &mut rng, &store.inner)
            .map_err(js_err)?
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn export_revocations_into(&self, store: &mut WasmRevocationStore) -> Result<(), JsError> {
        self.inner
            .export_revocations_into(&mut store.inner)
            .map_err(js_err)
    }

    pub fn enable_media(&mut self, now_ms: f64, enabled: bool) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let mut rng = JsCryptoRng;
        let cmds: Vec<Value> = self
            .inner
            .enable_media(now, &mut rng, enabled)
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn media_enabled(&self) -> bool {
        self.inner.media_enabled()
    }

    pub fn rotate_media_epoch_json(&mut self, now_ms: f64) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let mut rng = JsCryptoRng;
        let cmds: Vec<Value> = self
            .inner
            .rotate_media_epoch(now, &mut rng)
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn send_media_signal_json(
        &mut self,
        now_ms: f64,
        to: &str,
        payload_json: &str,
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let payload: Value = serde_json::from_str(payload_json).map_err(js_err)?;
        let cmds: Vec<Value> = self
            .inner
            .send_media_signal(now, to, &payload)
            .into_iter()
            .map(command_to_value)
            .collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    pub fn outbound_media_key(&mut self, now_ms: f64) -> Result<WasmMediaEpochKey, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        Ok(WasmMediaEpochKey {
            inner: self.inner.outbound_media_key(now).map_err(js_err)?,
        })
    }

    pub fn inbound_media_key(
        &self,
        peer_id: &str,
        now_ms: f64,
    ) -> Result<Option<WasmMediaEpochKey>, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        Ok(self
            .inner
            .inbound_media_key(peer_id, now)
            .map(|inner| WasmMediaEpochKey { inner }))
    }

    pub fn peer_media_rtc_policy_json(
        &self,
        peer_id: &str,
        now_ms: f64,
    ) -> Result<String, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        let p = self.inner.peer_media_rtc_policy(peer_id, now);
        serde_json::to_string(&json!({
            "allowed": p.allowed,
            "relay_only": p.relay_only,
        }))
        .map_err(js_err)
    }

    pub fn peer_safety_number_json(
        &self,
        peer_id: &str,
        now_ms: f64,
    ) -> Result<Option<String>, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        match self.inner.peer_safety_number(peer_id, now) {
            Some(groups) => Ok(Some(serde_json::to_string(&groups).map_err(js_err)?)),
            None => Ok(None),
        }
    }

    pub fn media_safety_number_json(&self, now_ms: f64) -> Result<Option<String>, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        match self.inner.media_safety_number(now) {
            Some(groups) => Ok(Some(serde_json::to_string(&groups).map_err(js_err)?)),
            None => Ok(None),
        }
    }

    pub fn handle_input_json(&mut self, now_ms: f64, input_json: &str) -> Result<String, JsError> {
        let input = parse_room_input(input_json)?;
        let now = f64_to_u64(now_ms, "now_ms")?;
        let mut rng = JsCryptoRng;
        let out_cmds = match input {
            RoomInput::ImportRevocations { store_json } => self
                .inner
                .import_revocations(now, &mut rng, &store_json)
                .map_err(js_err)?,
            RoomInput::PinRoot {
                root_fingerprint_hex,
            } => {
                self.inner.pin_root(&root_fingerprint_hex).map_err(js_err)?;
                Vec::new()
            }
            RoomInput::SendRevocation { tombstone } => self
                .inner
                .send_revocation(now, &mut rng, tombstone)
                .map_err(js_err)?,
            RoomInput::IngestRevocation { tombstone } => self
                .inner
                .ingest_revocation(now, &mut rng, tombstone)
                .map_err(js_err)?,
            other => self.inner.handle_input(now, &mut rng, other),
        };
        let cmds: Vec<Value> = out_cmds.into_iter().map(command_to_value).collect();
        serde_json::to_string(&cmds).map_err(js_err)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

// ---------------------------------------------------------------------------
// Encrypted Merkle blobs (AP2B), CIDv1/CARv1, and AP2F v1 framing
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn generate_blob_key() -> String {
    let mut raw = Zeroizing::new(random_bytes_vec(BLOB_COMBINED_KEY_LEN));
    let key = BlobKey::from_combined(&raw).expect("40-byte blob key");
    raw.zeroize();
    key.to_b64url()
}

#[wasm_bindgen]
pub fn pack_encrypted_blob_to_car(
    plaintext: &[u8],
    key_b64url: &str,
    chunk_size: u32,
) -> Result<JsValue, JsError> {
    let key = BlobKey::from_b64url(key_b64url).map_err(js_err)?;
    let (desc, car_bytes) =
        core_pack_encrypted_blob_to_car(plaintext, &key, chunk_size).map_err(js_err)?;
    let desc_json = String::from_utf8(desc.encode_json().map_err(js_err)?).map_err(js_err)?;
    let obj = Object::new();
    Reflect::set(
        &obj,
        &JsValue::from_str("descriptor_json"),
        &JsValue::from_str(&desc_json),
    )
    .map_err(|_| js_err("js object set failed"))?;
    Reflect::set(
        &obj,
        &JsValue::from_str("car_bytes"),
        &Uint8Array::from(car_bytes.as_slice()),
    )
    .map_err(|_| js_err("js object set failed"))?;
    Ok(obj.into())
}

#[wasm_bindgen]
pub fn unpack_and_decrypt_car(
    car_bytes: &[u8],
    descriptor_json: &str,
    max_car_bytes: u32,
) -> Result<Vec<u8>, JsError> {
    let desc = BlobDescriptor::decode_json(descriptor_json.as_bytes(), false).map_err(js_err)?;
    core_unpack_and_decrypt_car(car_bytes, &desc, max_car_bytes as usize).map_err(js_err)
}

#[wasm_bindgen]
pub fn verify_blob_plaintext(descriptor_json: &str, plaintext: &[u8]) -> bool {
    let Ok(desc) = BlobDescriptor::decode_json(descriptor_json.as_bytes(), true) else {
        return false;
    };
    core_verify_blob_plaintext(&desc, plaintext)
}

#[wasm_bindgen]
pub fn encrypt_blob_chunk(
    key_b64url: &str,
    chunk_size: u32,
    total_size: f64,
    index: u32,
    is_last: bool,
    plaintext: &[u8],
) -> Result<Vec<u8>, JsError> {
    if !total_size.is_finite() || total_size < 0.0 || total_size > 9007199254740991.0 {
        return Err(js_err("invalid total_size"));
    }
    let key = BlobKey::from_b64url(key_b64url).map_err(js_err)?;
    encrypt_chunk(&key, chunk_size, total_size as u64, index, is_last, plaintext).map_err(js_err)
}

#[wasm_bindgen]
pub fn decrypt_blob_chunk(
    key_b64url: &str,
    chunk_size: u32,
    total_size: f64,
    index: u32,
    is_last: bool,
    ciphertext: &[u8],
) -> Result<Option<Vec<u8>>, JsError> {
    if !total_size.is_finite() || total_size < 0.0 || total_size > 9007199254740991.0 {
        return Err(js_err("invalid total_size"));
    }
    let key = BlobKey::from_b64url(key_b64url).map_err(js_err)?;
    Ok(decrypt_chunk(&key, chunk_size, total_size as u64, index, is_last, ciphertext))
}

fn decode_b64_leaves(leaves_json: &str) -> Result<Vec<Vec<u8>>, JsError> {
    let list: Vec<String> = serde_json::from_str(leaves_json).map_err(js_err)?;
    list.into_iter()
        .map(|s| STANDARD.decode(s).map_err(js_err))
        .collect()
}

#[wasm_bindgen]
pub fn blob_merkle_root(leaves_json: &str) -> Result<Vec<u8>, JsError> {
    let leaves = decode_b64_leaves(leaves_json)?;
    Ok(merkle_root(&leaves).to_vec())
}

#[wasm_bindgen]
pub fn blob_merkle_proof(leaves_json: &str, index: u32) -> Result<Vec<u8>, JsError> {
    let leaves = decode_b64_leaves(leaves_json)?;
    let proof = merkle_proof(&leaves, index as usize).map_err(js_err)?;
    encode_merkle_proof(&proof).map_err(js_err)
}

#[wasm_bindgen]
pub fn verify_blob_merkle_proof(
    leaf_bytes: &[u8],
    proof_bytes: &[u8],
    expected_root: &[u8],
) -> bool {
    let Ok(root) = <[u8; 32]>::try_from(expected_root) else {
        return false;
    };
    let Some(proof) = decode_merkle_proof(proof_bytes) else {
        return false;
    };
    verify_merkle_proof(leaf_bytes, &proof, &root)
}

#[wasm_bindgen]
pub fn cidv1_raw_from_bytes(data: &[u8]) -> Vec<u8> {
    core_cidv1_raw_from_bytes(data).to_vec()
}

#[wasm_bindgen]
pub fn cidv1_to_base32(cid_bytes: &[u8]) -> Result<String, JsError> {
    let cid: [u8; CIDV1_RAW_LEN] = exact_bytes(cid_bytes, "cid_bytes")?;
    Ok(core_cidv1_to_base32(&cid))
}

#[wasm_bindgen]
pub fn cidv1_from_base32(cid_str: &str) -> Result<Vec<u8>, JsError> {
    Ok(core_cidv1_from_base32(cid_str).map_err(js_err)?.to_vec())
}

#[wasm_bindgen]
pub fn cidv1_verify_bytes(cid_bytes: &[u8], data: &[u8]) -> bool {
    core_cidv1_verify_bytes(cid_bytes, data)
}

#[wasm_bindgen]
pub fn encode_ap2f_frame(
    kind: u8,
    transfer_id: &[u8],
    index: u32,
    total: u32,
    target_peer: Option<String>,
    body: &[u8],
) -> Result<Vec<u8>, JsError> {
    let k = Ap2fKind::from_byte(kind).ok_or_else(|| js_err("invalid AP2F kind"))?;
    let tid: [u8; 16] = exact_bytes(transfer_id, "transfer_id")?;
    core_encode_ap2f_frame(&Ap2fFrame {
        kind: k,
        transfer_id: tid,
        index,
        total,
        target_peer,
        body: body.to_vec(),
    })
    .map_err(js_err)
}

#[wasm_bindgen]
pub fn decode_ap2f_frame(bytes: &[u8]) -> Option<String> {
    let f = core_decode_ap2f_frame(bytes)?;
    serde_json::to_string(&json!({
        "kind": f.kind as u8,
        "transfer_id_b64": STANDARD.encode(f.transfer_id),
        "index": f.index,
        "total": f.total,
        "target_peer": f.target_peer,
        "body_b64": STANDARD.encode(f.body),
    }))
    .ok()
}

#[wasm_bindgen]
pub fn validate_blob_url(url: &str) -> bool {
    core_validate_blob_url(url)
}

#[wasm_bindgen]
pub fn validate_blob_descriptor_json(
    bytes: &[u8],
    max_size: f64,
    allow_url: bool,
) -> Option<String> {
    if !max_size.is_finite() || max_size < 0.0 || max_size > 9007199254740991.0 {
        return None;
    }
    let desc = core_validate_blob_descriptor_json(bytes, max_size as u64, allow_url).ok()?;
    String::from_utf8(desc.encode_json().ok()?).ok()
}

#[wasm_bindgen]
pub fn canonical_manifest_cid(
    chunk_size: u32,
    total_size: f64,
    merkle_root_b64url: &str,
    chunk_cids_json: &str,
) -> Result<String, JsError> {
    if !total_size.is_finite() || total_size < 0.0 || total_size > 9007199254740991.0 {
        return Err(js_err("invalid total_size"));
    }
    let chunk_cids: Vec<String> = serde_json::from_str(chunk_cids_json).map_err(js_err)?;
    core_canonical_manifest_cid(chunk_size, total_size as u64, merkle_root_b64url, &chunk_cids)
        .map_err(js_err)
}

// ---------------------------------------------------------------------------
// Real-time SFrame media (RFC 9605 AES_256_GCM_SHA512_128)
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn wasm_sframe_make_kid(
    epoch_b64: &str,
    ratchet_step: u32,
    stream_slot: u8,
) -> Result<String, JsError> {
    let raw = STANDARD.decode(epoch_b64).map_err(js_err)?;
    let epoch: [u8; 4] = exact_bytes(&raw, "epoch")?;
    let kid = make_sframe_kid(epoch, ratchet_step, stream_slot).map_err(js_err)?;
    Ok(format_u64_hex(kid))
}

#[wasm_bindgen]
pub fn wasm_sframe_split_kid_json(kid_hex: &str) -> Result<String, JsError> {
    let kid = parse_u64_hex(kid_hex).map_err(js_err)?;
    let (epoch, ratchet_step, stream_slot) = split_sframe_kid(kid);
    serde_json::to_string(&json!({
        "epoch_b64": STANDARD.encode(epoch),
        "ratchet_step": ratchet_step,
        "stream_slot": stream_slot,
    }))
    .map_err(js_err)
}

#[wasm_bindgen]
pub fn wasm_sframe_encode_header(kid_hex: &str, ctr_hex: &str) -> Result<Vec<u8>, JsError> {
    let kid = parse_u64_hex(kid_hex).map_err(js_err)?;
    let ctr = parse_u64_hex(ctr_hex).map_err(js_err)?;
    Ok(encode_sframe_header(kid, ctr))
}

#[wasm_bindgen]
pub fn wasm_sframe_decode_header_json(bytes: &[u8]) -> Option<String> {
    let hdr = decode_sframe_header(bytes)?;
    serde_json::to_string(&json!({
        "kid_hex": format_u64_hex(hdr.kid),
        "ctr_hex": format_u64_hex(hdr.ctr),
        "encoded_len": hdr.encoded_len,
    }))
    .ok()
}

#[wasm_bindgen]
pub struct WasmMediaEpochKey {
    inner: MediaEpochKey,
}

#[wasm_bindgen]
impl WasmMediaEpochKey {
    pub fn epoch_b64(&self) -> String {
        STANDARD.encode(self.inner.epoch())
    }

    pub fn gen(&self) -> f64 {
        self.inner.gen() as f64
    }

    pub fn sender_peer_id(&self) -> String {
        self.inner.sender_peer_id().to_string()
    }

    pub fn derive_step_json(&self, ratchet_step: u32, stream_slot: u8) -> Result<String, JsError> {
        let d = self
            .inner
            .derive_step_key(ratchet_step, stream_slot)
            .map_err(js_err)?;
        serde_json::to_string(&json!({
            "kid_hex": format_u64_hex(d.kid()),
            "key_b64": STANDARD.encode(d.key()),
            "salt_b64": STANDARD.encode(d.salt()),
        }))
        .map_err(js_err)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

#[wasm_bindgen]
pub struct WasmSFrameSender {
    inner: SFrameSender,
}

#[wasm_bindgen]
impl WasmSFrameSender {
    #[wasm_bindgen(constructor)]
    pub fn new(epoch_key: &WasmMediaEpochKey, stream_slot: u8) -> Result<WasmSFrameSender, JsError> {
        Ok(Self {
            inner: SFrameSender::new(&epoch_key.inner, stream_slot).map_err(js_err)?,
        })
    }

    pub fn new_empty(stream_slot: u8) -> WasmSFrameSender {
        Self {
            inner: SFrameSender::new_empty(stream_slot),
        }
    }

    pub fn is_active(&self) -> bool {
        self.inner.is_active()
    }

    pub fn install_epoch(&mut self, epoch_key: &WasmMediaEpochKey) -> Result<String, JsError> {
        let kid = self.inner.install_epoch(&epoch_key.inner).map_err(js_err)?;
        Ok(format_u64_hex(kid))
    }

    pub fn ratchet_forward(&mut self) -> Result<String, JsError> {
        let kid = self.inner.ratchet_forward().map_err(js_err)?;
        Ok(format_u64_hex(kid))
    }

    pub fn current_kid_hex(&self) -> Option<String> {
        self.inner.current_kid().map(format_u64_hex)
    }

    pub fn ratchet_step(&self) -> u32 {
        self.inner.ratchet_step()
    }

    pub fn ctr_hex(&self) -> String {
        format_u64_hex(self.inner.ctr())
    }

    pub fn clear(&mut self) {
        self.inner.clear();
    }

    pub fn seal(
        &mut self,
        frame: &[u8],
        metadata: &[u8],
        unencrypted_prefix_bytes: usize,
    ) -> Result<Vec<u8>, JsError> {
        self.inner
            .seal(frame, metadata, unencrypted_prefix_bytes)
            .map_err(js_err)
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

#[wasm_bindgen]
pub struct WasmSFrameReceiver {
    inner: SFrameReceiver,
}

#[wasm_bindgen]
impl WasmSFrameReceiver {
    #[wasm_bindgen(constructor)]
    pub fn new(sender_peer_id: &str) -> Result<WasmSFrameReceiver, JsError> {
        Ok(Self {
            inner: SFrameReceiver::new(sender_peer_id).map_err(js_err)?,
        })
    }

    pub fn install_epoch(
        &mut self,
        epoch_key: &WasmMediaEpochKey,
        now_ms: f64,
        purge_prior: bool,
    ) -> Result<bool, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        self.inner
            .install_epoch(&epoch_key.inner, now, purge_prior)
            .map_err(js_err)
    }

    pub fn purge_prior_epochs(&mut self) {
        self.inner.purge_prior_epochs();
    }

    pub fn clear(&mut self) {
        self.inner.clear();
    }

    pub fn open(
        &mut self,
        now_ms: f64,
        frame: &[u8],
        metadata: &[u8],
        unencrypted_prefix_bytes: usize,
    ) -> Result<Option<Vec<u8>>, JsError> {
        let now = f64_to_u64(now_ms, "now_ms")?;
        Ok(self
            .inner
            .open(now, frame, metadata, unencrypted_prefix_bytes))
    }

    #[wasm_bindgen(js_name = toString)]
    pub fn to_string_redacted(&self) -> String {
        format!("{:?}", self.inner)
    }
}

// Keep unused imports suppressed on non-wasm32 if needed.
#[allow(dead_code)]
fn _keep_object_type(_: &Object) {}
