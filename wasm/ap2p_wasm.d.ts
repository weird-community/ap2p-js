/* tslint:disable */
/* eslint-disable */
export function wasm_derive_mailbox_room_id(secret: WasmRoomSecret, cfg: WasmNamespaceConfig, bucket: string): string;
export function cidv1_verify_bytes(cid_bytes: Uint8Array, data: Uint8Array): boolean;
export function wasm_verify_bundle_identity(cfg: WasmNamespaceConfig, kx: Uint8Array, xw: Uint8Array, mk: Uint8Array, bundle_id_json: string): string | undefined;
export function wasm_verify_identity_assertion_with_revocations_json(cfg: WasmNamespaceConfig, room_id: string, peer_id: string, rk_b64url: string, assertion_json: string, now_unix_s: number | null | undefined, revocations: WasmRevocationStore): string | undefined;
export function wasm_mailbox_buckets_for_read_json(unix_epoch_s: number, mode: string, lookback_days: number): string;
export function decode_ap2f_frame(bytes: Uint8Array): string | undefined;
export function wasm_parse_invite_fragment(fragment: string, param?: string | null): WasmRoomSecret | undefined;
export function cidv1_raw_from_bytes(data: Uint8Array): Uint8Array;
export function wasm_encode_multi_invite_fragment(secret: WasmRoomSecret, endpoints_json: string, param?: string | null): string;
export function wasm_emoji64_json(): string;
export function wasm_xwing_public(seed: Uint8Array): Uint8Array;
export function wasm_sanitize_and_validate_sdp(sdp: string, allow_direct: boolean): string | undefined;
export function wasm_parse_multi_invite_fragment(fragment: string, param?: string | null): WasmInviteData | undefined;
export function wasm_derive_mailbox_key(secret: WasmRoomSecret, cfg: WasmNamespaceConfig, bucket: string): Uint8Array;
export function wasm_xwing_decaps(seed: Uint8Array, ct: Uint8Array): Uint8Array | undefined;
export function wasm_seal_mailbox_blob(cfg: WasmNamespaceConfig, mailbox_room_id: string, k_mbx: Uint8Array, random_iv: Uint8Array, inner_json: string): Uint8Array;
export function wasm_verify_revocation_tombstone_json(cfg: WasmNamespaceConfig, tombstone_json: string): string | undefined;
export function generate_blob_key(): string;
export function wasm_unpad(buf: Uint8Array): Uint8Array | undefined;
export function wasm_is_valid_peer_id(peer_id: string): boolean;
export function wasm_padded_length(input_len: number): number | undefined;
export function cidv1_from_base32(cid_str: string): Uint8Array;
export function pack_encrypted_blob_to_car(plaintext: Uint8Array, key_b64url: string, chunk_size: number): any;
export function wasm_mlkem1024_public(seed: Uint8Array): Uint8Array;
export function wasm_open_mailbox_blob(cfg: WasmNamespaceConfig, mailbox_room_id: string, k_mbx: Uint8Array, blob: Uint8Array, max_json_depth: number): string | undefined;
export function wasm_scrub_ice_candidate(candidate: string, allow_direct: boolean): string | undefined;
export function canonical_manifest_cid(chunk_size: number, total_size: number, merkle_root_b64url: string, chunk_cids_json: string): string;
export function wasm_sframe_make_kid(epoch_b64: string, ratchet_step: number, stream_slot: number): string;
export function unpack_and_decrypt_car(car_bytes: Uint8Array, descriptor_json: string, max_car_bytes: number): Uint8Array;
export function validate_blob_descriptor_json(bytes: Uint8Array, max_size: number, allow_url: boolean): string | undefined;
export function wasm_verify_delegation_cert_json(cfg: WasmNamespaceConfig, cert_json: string, required_cap: number, now_unix_s?: number | null): string | undefined;
export function wasm_pad(data: Uint8Array): Uint8Array;
export function wasm_verify_identity_assertion_at_json(cfg: WasmNamespaceConfig, room_id: string, peer_id: string, rk_b64url: string, assertion_json: string, now_unix_s?: number | null): string | undefined;
export function wasm_scrubbed_url_without_fragment(url: string): string;
export function wasm_encode_invite_fragment(secret: WasmRoomSecret, param?: string | null): string;
export function wasm_derive_sig_key(secret: WasmRoomSecret, cfg: WasmNamespaceConfig, peer_id: string): Uint8Array;
export function wasm_generate_peer_id(): string;
export function wasm_split_into_chunks_json(enc: string, payload: Uint8Array, slice_size: number): string;
export function encode_ap2f_frame(kind: number, transfer_id: Uint8Array, index: number, total: number, target_peer: string | null | undefined, body: Uint8Array): Uint8Array;
export function wasm_sframe_split_kid_json(kid_hex: string): string;
export function wasm_pairing_safety_number_json(cfg: WasmNamespaceConfig, root_ed_pub: Uint8Array, root_mldsa_pub: Uint8Array, req_json: string): string;
export function wasm_sframe_encode_header(kid_hex: string, ctr_hex: string): Uint8Array;
export function blob_merkle_proof(leaves_json: string, index: number): Uint8Array;
export function wasm_sframe_decode_header_json(bytes: Uint8Array): string | undefined;
export function wasm_chunk_id(enc: string, n: number, payload: Uint8Array): string;
export function encrypt_blob_chunk(key_b64url: string, chunk_size: number, total_size: number, index: number, is_last: boolean, plaintext: Uint8Array): Uint8Array;
export function wasm_derive_pubsub_topic(secret: WasmRoomSecret, cfg: WasmNamespaceConfig): string;
export function wasm_verify_delegation_cert_with_revocations_json(cfg: WasmNamespaceConfig, cert_json: string, required_cap: number, now_unix_s: number | null | undefined, revocations: WasmRevocationStore): string | undefined;
export function verify_blob_plaintext(descriptor_json: string, plaintext: Uint8Array): boolean;
export function wasm_parse_public_bundle_b64url(b64url: string): string | undefined;
export function wasm_delegation_cert_hash_b64(cfg: WasmNamespaceConfig, cert_json: string): string | undefined;
export function wasm_derive_room_id(secret: WasmRoomSecret, cfg: WasmNamespaceConfig): string;
export function blob_merkle_root(leaves_json: string): Uint8Array;
export function wasm_mailbox_bucket_for_write(unix_epoch_s: number, mode: string, lookback_days: number): string;
export function verify_blob_merkle_proof(leaf_bytes: Uint8Array, proof_bytes: Uint8Array, expected_root: Uint8Array): boolean;
export function wasm_verify_identity_assertion(cfg: WasmNamespaceConfig, room_id: string, peer_id: string, rk_b64url: string, assertion_json: string): string | undefined;
export function wasm_mlkem1024_decaps(seed: Uint8Array, ct: Uint8Array): Uint8Array | undefined;
export function wasm_allows_direct_in_mesh(a: string, b: string, verified_members_json: string, max_direct_peers?: number | null): boolean;
export function cidv1_to_base32(cid_bytes: Uint8Array): string;
export function decrypt_blob_chunk(key_b64url: string, chunk_size: number, total_size: number, index: number, is_last: boolean, ciphertext: Uint8Array): Uint8Array | undefined;
export function validate_blob_url(url: string): boolean;
export class WasmChunkReassembler {
  free(): void;
  expire_json(now_ms: number): string;
  constructor(max_concurrent: number, max_bytes: number, max_age_ms: number);
  push_json(now_ms: number, chunk_json: string): string;
}
export class WasmEphemeralRoomKem {
  private constructor();
  free(): void;
  public_bytes(): Uint8Array;
  public_b64url(): string;
  toString(): string;
  static generate(): WasmEphemeralRoomKem;
  static from_seed(seed: Uint8Array): WasmEphemeralRoomKem;
}
export class WasmHybridIdentity {
  private constructor();
  free(): void;
  sign_bundle(cfg: WasmNamespaceConfig, kx: Uint8Array, xw: Uint8Array, mk: Uint8Array): string;
  clone_handle(): WasmHybridIdentity;
  static from_key_seeds(ed_seed: Uint8Array, mldsa_seed: Uint8Array): WasmHybridIdentity;
  assert_for_room(cfg: WasmNamespaceConfig, room_id: string, peer_id: string, rk_b64url: string): string;
  delegation_json(): string | undefined;
  fingerprint_json(): string;
  static from_seed_b64url(seed_b64url: string, cfg: WasmNamespaceConfig): WasmHybridIdentity;
  toString(): string;
  with_delegation_json(cfg: WasmNamespaceConfig, cert_json: string): WasmHybridIdentity;
  static from_key_seeds_b64url(ed_seed_b64url: string, mldsa_seed_b64url: string): WasmHybridIdentity;
  sign_bundle_deterministic(cfg: WasmNamespaceConfig, kx: Uint8Array, xw: Uint8Array, mk: Uint8Array, mldsa_sign_seed: Uint8Array): string;
  effective_fingerprint_json(): string;
  issue_delegation_cert_json(cfg: WasmNamespaceConfig, req_json: string, serial: number, issued_at: number, expires_at: number, capabilities: number): string;
  assert_for_room_deterministic(cfg: WasmNamespaceConfig, room_id: string, peer_id: string, rk_b64url: string, mldsa_sign_seed: Uint8Array): string;
  create_device_link_request_json(cfg: WasmNamespaceConfig, device_label: string): string;
  issue_revocation_tombstone_json(cfg: WasmNamespaceConfig, rev_seq: number, issued_at: number, revoked_device_hex: string | null | undefined, revoked_serial: number | null | undefined, min_valid_serial: number): string;
  ed_pub(): Uint8Array;
  static generate(cfg: WasmNamespaceConfig): WasmHybridIdentity;
  static from_seed(seed: Uint8Array, cfg: WasmNamespaceConfig): WasmHybridIdentity;
  mldsa_pub(): Uint8Array;
}
export class WasmInboundSenderKey {
  private constructor();
  free(): void;
  static unwrap_skey(cfg: WasmNamespaceConfig, room_id: string, from: string, to: string, our_kem: WasmEphemeralRoomKem, skey_json: string): WasmInboundSenderKey | undefined;
  open_data_json(cfg: WasmNamespaceConfig, room_id: string, from: string, envelope_json: string): Uint8Array | undefined;
  open_data_binary(cfg: WasmNamespaceConfig, room_id: string, from: string, frame: Uint8Array): Uint8Array | undefined;
  toString(): string;
  install_update_json(cfg: WasmNamespaceConfig, room_id: string, from: string, to: string, our_kem: WasmEphemeralRoomKem, skey_json: string): boolean;
  epoch(): Uint8Array;
}
export class WasmInviteData {
  private constructor();
  free(): void;
  take_secret(): WasmRoomSecret;
  endpoints_json(): string;
  toString(): string;
}
export class WasmMailboxEngine {
  free(): void;
  set_cursor_for(endpoint_id: string, bucket: string, seq_decimal: string): void;
  poll_targets_json(now_unix_s: number): string;
  build_deposit_json(now_unix_s: number, inner_json: string): string;
  ingest_polled_json(bucket: string, oldest_seq: string | null | undefined, items_json: string): string;
  export_cursors_json(): string;
  import_cursors_json(cursors_json: string): void;
  poll_targets_for_json(endpoint_id: string, now_unix_s: number): string;
  ingest_polled_for_json(endpoint_id: string, bucket: string, oldest_seq: string | null | undefined, items_json: string): string;
  open_blob_in_bucket_json(bucket: string, blob: Uint8Array): string | undefined;
  build_deposit_with_iv_json(now_unix_s: number, inner_json: string, random_iv: Uint8Array): string;
  ingest_polled_items_for_json(endpoint_id: string, bucket: string, oldest_seq: string | null | undefined, items_json: string): string;
  build_revocation_deposit_json(now_unix_s: number, tombstone_json: string): string;
  constructor(cfg: WasmNamespaceConfig, secret: WasmRoomSecret, rotation_mode: string, lookback_days: number);
}
export class WasmMediaEpochKey {
  private constructor();
  free(): void;
  sender_peer_id(): string;
  derive_step_json(ratchet_step: number, stream_slot: number): string;
  toString(): string;
  gen(): number;
  epoch_b64(): string;
}
export class WasmNamespaceConfig {
  free(): void;
  channel_label(): string;
  storage_prefix(): string;
  constructor(namespace: string, channel_label?: string | null, storage_prefix?: string | null);
  namespace(): string;
}
export class WasmOutboundSenderKey {
  private constructor();
  free(): void;
  static from_parts(epoch: Uint8Array, ck: Uint8Array, ssk: Uint8Array, created_at_ms: number): WasmOutboundSenderKey;
  seal_data_json(cfg: WasmNamespaceConfig, room_id: string, from: string, inner_json: string): string;
  seal_data_binary(cfg: WasmNamespaceConfig, room_id: string, from: string, payload: Uint8Array): Uint8Array;
  toString(): string;
  wrap_for_peer_with_seed(cfg: WasmNamespaceConfig, room_id: string, from: string, to: string, their_rk: Uint8Array, encap_seed: Uint8Array, wrap_iv: Uint8Array): string;
}
export class WasmPrivateBundle {
  private constructor();
  free(): void;
  static from_seeds(kx: Uint8Array, xw: Uint8Array, mk: Uint8Array): WasmPrivateBundle;
  public_bundle_json(bundle_id_json?: string | null): string;
  sign_with_identity(identity: WasmHybridIdentity, cfg: WasmNamespaceConfig): string;
  toString(): string;
  public_bundle_b64url(bundle_id_json?: string | null): string;
  sign_with_identity_deterministic(identity: WasmHybridIdentity, cfg: WasmNamespaceConfig, mldsa_sign_seed: Uint8Array): string;
  static generate(): WasmPrivateBundle;
}
export class WasmReplayWindow {
  free(): void;
  open_control(cfg: WasmNamespaceConfig, room_id: string, from: string, to: string, k_sig: Uint8Array, envelope_json: string, max_json_depth: number): string | undefined;
  constructor();
}
export class WasmRevocationStore {
  free(): void;
  generation(): number;
  unpin_root(root_fp_hex: string): void;
  ingest_json(cfg: WasmNamespaceConfig, tombstone_json: string): boolean;
  observe_root(root_fp_hex: string): void;
  min_valid_serial(root_fp_hex: string): number;
  toString(): string;
  ingest_tracked_json(cfg: WasmNamespaceConfig, tombstone_json: string): boolean;
  is_cert_revoked_json(cfg: WasmNamespaceConfig, cert_json: string): boolean;
  constructor();
  to_json(): string;
  pin_root(root_fp_hex: string): void;
  static from_json(cfg: WasmNamespaceConfig, store_json: string): WasmRevocationStore;
  is_pinned(root_fp_hex: string): boolean;
}
export class WasmRoomEngine {
  free(): void;
  enable_media(now_ms: number, enabled: boolean): string;
  pubsub_topic(): string;
  self_peer_id(): string;
  media_enabled(): boolean;
  peer_transport(peer_id: string): string | undefined;
  revocations_json(): string;
  handle_input_json(now_ms: number, input_json: string): string;
  inbound_media_key(peer_id: string, now_ms: number): WasmMediaEpochKey | undefined;
  peer_allow_direct(peer_id: string): boolean;
  send_json_to_json(now_ms: number, to: string, payload_json: string): string;
  current_skey_epoch(): Uint8Array;
  outbound_media_key(now_ms: number): WasmMediaEpochKey;
  toString(): string;
  recommended_tick_ms(): number;
  send_binary_to_json(now_ms: number, to: string, data: Uint8Array): string;
  verified_peers_json(): string;
  peer_delegation_json(peer_id: string): string | undefined;
  peer_public_keys_json(peer_id: string): string | undefined;
  self_delegation_usable(now_ms: number): boolean;
  send_media_signal_json(now_ms: number, to: string, payload_json: string): string;
  export_revocations_into(store: WasmRevocationStore): void;
  peer_safety_number_json(peer_id: string, now_ms: number): string | undefined;
  rotate_media_epoch_json(now_ms: number): string;
  import_revocations_store(now_ms: number, store: WasmRevocationStore): string;
  media_safety_number_json(now_ms: number): string | undefined;
  peer_media_rtc_policy_json(peer_id: string, now_ms: number): string;
  sync_from_revocations_json(now_ms: number, store: WasmRevocationStore): string;
  drain_pending_commands_json(): string;
  constructor(cfg: WasmNamespaceConfig, secret: WasmRoomSecret, self_peer_id: string, identity: WasmHybridIdentity | null | undefined, ip_privacy: string, has_turn_servers: boolean, limits_json: string | null | undefined, now_ms: number);
  room_id(): string;
  pin_root(root_fp_hex: string): void;
}
export class WasmRoomSecret {
  private constructor();
  free(): void;
  static from_bytes(bytes: Uint8Array): WasmRoomSecret;
  static from_b64url(s: string): WasmRoomSecret;
  toString(): string;
  as_bytes(): Uint8Array;
  static generate(): WasmRoomSecret;
  to_b64url(): string;
}
export class WasmSFrameReceiver {
  free(): void;
  install_epoch(epoch_key: WasmMediaEpochKey, now_ms: number, purge_prior: boolean): boolean;
  purge_prior_epochs(): void;
  toString(): string;
  constructor(sender_peer_id: string);
  open(now_ms: number, frame: Uint8Array, metadata: Uint8Array, unencrypted_prefix_bytes: number): Uint8Array | undefined;
  clear(): void;
}
export class WasmSFrameSender {
  free(): void;
  ratchet_step(): number;
  install_epoch(epoch_key: WasmMediaEpochKey): string;
  current_kid_hex(): string | undefined;
  ratchet_forward(): string;
  toString(): string;
  constructor(epoch_key: WasmMediaEpochKey, stream_slot: number);
  seal(frame: Uint8Array, metadata: Uint8Array, unencrypted_prefix_bytes: number): Uint8Array;
  clear(): void;
  ctr_hex(): string;
  is_active(): boolean;
  static new_empty(stream_slot: number): WasmSFrameSender;
}
export class WasmSealedStateGuard {
  free(): void;
  static with_expected(generation: bigint, save_token: Uint8Array): WasmSealedStateGuard;
  last_generation(): bigint | undefined;
  last_save_token(): Uint8Array | undefined;
  constructor();
  slot(): string | undefined;
  static for_slot(slot: string): WasmSealedStateGuard;
  set_slot(slot: string): void;
}
export class WasmSession {
  private constructor();
  free(): void;
  open_at_json(envelope: Uint8Array, now_unix_s: number): string;
  static import_sealed(cfg: WasmNamespaceConfig, storage_key: Uint8Array, blob: Uint8Array, expected: WasmSealedStateGuard): WasmSessionImportResult;
  safety_number(): string;
  seal_with_nonce(their_bundle_json: string | null | undefined, context: string | null | undefined, plaintext: Uint8Array, nonce: Uint8Array): Uint8Array;
  static begin_with_seeds(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, their_bundle_json: string, context: string, ek: Uint8Array, xw_encap: Uint8Array, mk_encap: Uint8Array, dh_ratchet: Uint8Array, kem_ratchet: Uint8Array): WasmSession;
  static import_sealed_at(cfg: WasmNamespaceConfig, storage_key: Uint8Array, blob: Uint8Array, expected: WasmSealedStateGuard, now_unix_s: number): WasmSessionImportResult;
  session_hash_b64(): string;
  export_sealed_json(storage_key: Uint8Array, guard: WasmSealedStateGuard): string;
  matches_header_tag(envelope: Uint8Array): boolean;
  peer_identity_json(): string | undefined;
  safety_number_json(): string;
  toString(): string;
  open_with_seeds_json(envelope: Uint8Array, dh_ratchet: Uint8Array, kem_ratchet: Uint8Array, xw_encap: Uint8Array, auth_encap: Uint8Array): string;
  peer_delegation_json(): string | undefined;
  peer_delegation_valid(now_unix_s: number): boolean;
  seal_with_revocations(their_bundle_json: string | null | undefined, context: string | null | undefined, plaintext: Uint8Array, now_unix_s: number, revocations: WasmRevocationStore): Uint8Array;
  static begin_with_revocations(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, their_bundle_json: string, context: string, now_unix_s: number | null | undefined, revocations: WasmRevocationStore): WasmSession;
  prepare_responder_turn(): void;
  static accept_with_revocations(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, envelope: Uint8Array, context: string, now_unix_s: number | null | undefined, revocations: WasmRevocationStore): WasmSessionAcceptResult | undefined;
  open_with_revocations_json(envelope: Uint8Array, now_unix_s: number, revocations: WasmRevocationStore): string;
  static import_sealed_with_revocations(cfg: WasmNamespaceConfig, storage_key: Uint8Array, blob: Uint8Array, expected: WasmSealedStateGuard, now_unix_s: number, revocations: WasmRevocationStore): WasmSessionImportResult;
  export_sealed_deterministic_json(storage_key: Uint8Array, guard: WasmSealedStateGuard, nonce: Uint8Array, save_token: Uint8Array): string;
  prepare_responder_turn_with_seeds(dh_ratchet: Uint8Array, kem_ratchet: Uint8Array, xw_encap: Uint8Array, auth_encap: Uint8Array): void;
  peer_delegation_valid_with_revocations(now_unix_s: number, revocations: WasmRevocationStore): boolean;
  seal(their_bundle_json: string | null | undefined, context: string | null | undefined, plaintext: Uint8Array): Uint8Array;
  static begin(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, their_bundle_json: string, context: string): WasmSession;
  static accept(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, envelope: Uint8Array, context: string): WasmSessionAcceptResult | undefined;
  seal_at(their_bundle_json: string | null | undefined, context: string | null | undefined, plaintext: Uint8Array, now_unix_s: number): Uint8Array;
  static begin_at(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, their_bundle_json: string, context: string, now_unix_s?: number | null): WasmSession;
  can_seal(): boolean;
  static accept_at(cfg: WasmNamespaceConfig, me: WasmPrivateBundle, my_id_json: string | null | undefined, envelope: Uint8Array, context: string, now_unix_s?: number | null): WasmSessionAcceptResult | undefined;
  open_json(envelope: Uint8Array): string;
}
export class WasmSessionAcceptResult {
  private constructor();
  free(): void;
  take_session(): WasmSession;
  take_plaintext(): Uint8Array;
  plaintext(): Uint8Array;
}
export class WasmSessionImportResult {
  private constructor();
  free(): void;
  take_guard(): WasmSealedStateGuard;
  take_session(): WasmSession;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_wasmchunkreassembler_free: (a: number, b: number) => void;
  readonly __wbg_wasmephemeralroomkem_free: (a: number, b: number) => void;
  readonly __wbg_wasmhybrididentity_free: (a: number, b: number) => void;
  readonly __wbg_wasminboundsenderkey_free: (a: number, b: number) => void;
  readonly __wbg_wasminvitedata_free: (a: number, b: number) => void;
  readonly __wbg_wasmmailboxengine_free: (a: number, b: number) => void;
  readonly __wbg_wasmmediaepochkey_free: (a: number, b: number) => void;
  readonly __wbg_wasmnamespaceconfig_free: (a: number, b: number) => void;
  readonly __wbg_wasmoutboundsenderkey_free: (a: number, b: number) => void;
  readonly __wbg_wasmprivatebundle_free: (a: number, b: number) => void;
  readonly __wbg_wasmreplaywindow_free: (a: number, b: number) => void;
  readonly __wbg_wasmrevocationstore_free: (a: number, b: number) => void;
  readonly __wbg_wasmroomengine_free: (a: number, b: number) => void;
  readonly __wbg_wasmroomsecret_free: (a: number, b: number) => void;
  readonly __wbg_wasmsealedstateguard_free: (a: number, b: number) => void;
  readonly __wbg_wasmsession_free: (a: number, b: number) => void;
  readonly __wbg_wasmsessionacceptresult_free: (a: number, b: number) => void;
  readonly __wbg_wasmsessionimportresult_free: (a: number, b: number) => void;
  readonly __wbg_wasmsframereceiver_free: (a: number, b: number) => void;
  readonly __wbg_wasmsframesender_free: (a: number, b: number) => void;
  readonly blob_merkle_proof: (a: number, b: number, c: number, d: number) => void;
  readonly blob_merkle_root: (a: number, b: number, c: number) => void;
  readonly canonical_manifest_cid: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly cidv1_from_base32: (a: number, b: number, c: number) => void;
  readonly cidv1_raw_from_bytes: (a: number, b: number, c: number) => void;
  readonly cidv1_to_base32: (a: number, b: number, c: number) => void;
  readonly cidv1_verify_bytes: (a: number, b: number, c: number, d: number) => number;
  readonly decode_ap2f_frame: (a: number, b: number, c: number) => void;
  readonly decrypt_blob_chunk: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly encode_ap2f_frame: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly encrypt_blob_chunk: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly generate_blob_key: (a: number) => void;
  readonly pack_encrypted_blob_to_car: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly unpack_and_decrypt_car: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly validate_blob_descriptor_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly validate_blob_url: (a: number, b: number) => number;
  readonly verify_blob_merkle_proof: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
  readonly verify_blob_plaintext: (a: number, b: number, c: number, d: number) => number;
  readonly wasm_allows_direct_in_mesh: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasm_chunk_id: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasm_delegation_cert_hash_b64: (a: number, b: number, c: number, d: number) => void;
  readonly wasm_derive_mailbox_key: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_derive_mailbox_room_id: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_derive_pubsub_topic: (a: number, b: number, c: number) => void;
  readonly wasm_derive_room_id: (a: number, b: number, c: number) => void;
  readonly wasm_derive_sig_key: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_emoji64_json: (a: number) => void;
  readonly wasm_encode_invite_fragment: (a: number, b: number, c: number, d: number) => void;
  readonly wasm_encode_multi_invite_fragment: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasm_generate_peer_id: (a: number) => void;
  readonly wasm_is_valid_peer_id: (a: number, b: number) => number;
  readonly wasm_mailbox_bucket_for_write: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_mailbox_buckets_for_read_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_mlkem1024_decaps: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_mlkem1024_public: (a: number, b: number, c: number) => void;
  readonly wasm_open_mailbox_blob: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasm_pad: (a: number, b: number, c: number) => void;
  readonly wasm_padded_length: (a: number) => number;
  readonly wasm_pairing_safety_number_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasm_parse_invite_fragment: (a: number, b: number, c: number, d: number) => number;
  readonly wasm_parse_multi_invite_fragment: (a: number, b: number, c: number, d: number) => number;
  readonly wasm_parse_public_bundle_b64url: (a: number, b: number, c: number) => void;
  readonly wasm_sanitize_and_validate_sdp: (a: number, b: number, c: number, d: number) => void;
  readonly wasm_scrub_ice_candidate: (a: number, b: number, c: number, d: number) => void;
  readonly wasm_scrubbed_url_without_fragment: (a: number, b: number, c: number) => void;
  readonly wasm_seal_mailbox_blob: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasm_sframe_decode_header_json: (a: number, b: number, c: number) => void;
  readonly wasm_sframe_encode_header: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_sframe_make_kid: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_sframe_split_kid_json: (a: number, b: number, c: number) => void;
  readonly wasm_split_into_chunks_json: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasm_unpad: (a: number, b: number, c: number) => void;
  readonly wasm_verify_bundle_identity: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasm_verify_delegation_cert_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasm_verify_delegation_cert_with_revocations_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasm_verify_identity_assertion: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasm_verify_identity_assertion_at_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
  readonly wasm_verify_identity_assertion_with_revocations_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => void;
  readonly wasm_verify_revocation_tombstone_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasm_xwing_decaps: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasm_xwing_public: (a: number, b: number, c: number) => void;
  readonly wasmchunkreassembler_expire_json: (a: number, b: number, c: number) => void;
  readonly wasmchunkreassembler_new: (a: number, b: number, c: number) => number;
  readonly wasmchunkreassembler_push_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmephemeralroomkem_from_seed: (a: number, b: number, c: number) => void;
  readonly wasmephemeralroomkem_generate: () => number;
  readonly wasmephemeralroomkem_public_b64url: (a: number, b: number) => void;
  readonly wasmephemeralroomkem_public_bytes: (a: number, b: number) => void;
  readonly wasmephemeralroomkem_toString: (a: number, b: number) => void;
  readonly wasmhybrididentity_assert_for_room: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmhybrididentity_assert_for_room_deterministic: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
  readonly wasmhybrididentity_clone_handle: (a: number) => number;
  readonly wasmhybrididentity_create_device_link_request_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmhybrididentity_delegation_json: (a: number, b: number) => void;
  readonly wasmhybrididentity_ed_pub: (a: number, b: number) => void;
  readonly wasmhybrididentity_effective_fingerprint_json: (a: number, b: number) => void;
  readonly wasmhybrididentity_fingerprint_json: (a: number, b: number) => void;
  readonly wasmhybrididentity_from_key_seeds: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmhybrididentity_from_key_seeds_b64url: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmhybrididentity_from_seed: (a: number, b: number, c: number, d: number) => void;
  readonly wasmhybrididentity_from_seed_b64url: (a: number, b: number, c: number, d: number) => void;
  readonly wasmhybrididentity_generate: (a: number) => number;
  readonly wasmhybrididentity_issue_delegation_cert_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmhybrididentity_issue_revocation_tombstone_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasmhybrididentity_mldsa_pub: (a: number, b: number) => void;
  readonly wasmhybrididentity_sign_bundle: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmhybrididentity_sign_bundle_deterministic: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
  readonly wasmhybrididentity_toString: (a: number, b: number) => void;
  readonly wasmhybrididentity_with_delegation_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasminboundsenderkey_epoch: (a: number, b: number) => void;
  readonly wasminboundsenderkey_install_update_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => number;
  readonly wasminboundsenderkey_open_data_binary: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasminboundsenderkey_open_data_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasminboundsenderkey_toString: (a: number, b: number) => void;
  readonly wasminboundsenderkey_unwrap_skey: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => number;
  readonly wasminvitedata_endpoints_json: (a: number, b: number) => void;
  readonly wasminvitedata_take_secret: (a: number, b: number) => void;
  readonly wasminvitedata_toString: (a: number, b: number) => void;
  readonly wasmmailboxengine_build_deposit_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmmailboxengine_build_deposit_with_iv_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmmailboxengine_build_revocation_deposit_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmmailboxengine_export_cursors_json: (a: number, b: number) => void;
  readonly wasmmailboxengine_import_cursors_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmmailboxengine_ingest_polled_for_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasmmailboxengine_ingest_polled_items_for_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasmmailboxengine_ingest_polled_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasmmailboxengine_new: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasmmailboxengine_open_blob_in_bucket_json: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasmmailboxengine_poll_targets_for_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmmailboxengine_poll_targets_json: (a: number, b: number, c: number) => void;
  readonly wasmmailboxengine_set_cursor_for: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasmmediaepochkey_derive_step_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmmediaepochkey_epoch_b64: (a: number, b: number) => void;
  readonly wasmmediaepochkey_gen: (a: number) => number;
  readonly wasmmediaepochkey_sender_peer_id: (a: number, b: number) => void;
  readonly wasmmediaepochkey_toString: (a: number, b: number) => void;
  readonly wasmnamespaceconfig_channel_label: (a: number, b: number) => void;
  readonly wasmnamespaceconfig_namespace: (a: number, b: number) => void;
  readonly wasmnamespaceconfig_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmnamespaceconfig_storage_prefix: (a: number, b: number) => void;
  readonly wasmoutboundsenderkey_from_parts: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasmoutboundsenderkey_seal_data_binary: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmoutboundsenderkey_seal_data_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmoutboundsenderkey_toString: (a: number, b: number) => void;
  readonly wasmoutboundsenderkey_wrap_for_peer_with_seed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number) => void;
  readonly wasmprivatebundle_from_seeds: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmprivatebundle_generate: () => number;
  readonly wasmprivatebundle_public_bundle_b64url: (a: number, b: number, c: number, d: number) => void;
  readonly wasmprivatebundle_public_bundle_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmprivatebundle_sign_with_identity: (a: number, b: number, c: number, d: number) => void;
  readonly wasmprivatebundle_sign_with_identity_deterministic: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasmprivatebundle_toString: (a: number, b: number) => void;
  readonly wasmreplaywindow_new: () => number;
  readonly wasmreplaywindow_open_control: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => void;
  readonly wasmrevocationstore_from_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmrevocationstore_generation: (a: number) => number;
  readonly wasmrevocationstore_ingest_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmrevocationstore_ingest_tracked_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmrevocationstore_is_cert_revoked_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmrevocationstore_is_pinned: (a: number, b: number, c: number) => number;
  readonly wasmrevocationstore_min_valid_serial: (a: number, b: number, c: number) => number;
  readonly wasmrevocationstore_new: () => number;
  readonly wasmrevocationstore_observe_root: (a: number, b: number, c: number, d: number) => void;
  readonly wasmrevocationstore_pin_root: (a: number, b: number, c: number, d: number) => void;
  readonly wasmrevocationstore_toString: (a: number, b: number) => void;
  readonly wasmrevocationstore_to_json: (a: number, b: number) => void;
  readonly wasmrevocationstore_unpin_root: (a: number, b: number, c: number) => void;
  readonly wasmroomengine_current_skey_epoch: (a: number, b: number) => void;
  readonly wasmroomengine_drain_pending_commands_json: (a: number, b: number) => void;
  readonly wasmroomengine_enable_media: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_export_revocations_into: (a: number, b: number, c: number) => void;
  readonly wasmroomengine_handle_input_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmroomengine_import_revocations_store: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_inbound_media_key: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmroomengine_media_enabled: (a: number) => number;
  readonly wasmroomengine_media_safety_number_json: (a: number, b: number, c: number) => void;
  readonly wasmroomengine_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
  readonly wasmroomengine_outbound_media_key: (a: number, b: number, c: number) => void;
  readonly wasmroomengine_peer_allow_direct: (a: number, b: number, c: number) => number;
  readonly wasmroomengine_peer_delegation_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_peer_media_rtc_policy_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmroomengine_peer_public_keys_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_peer_safety_number_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmroomengine_peer_transport: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_pin_root: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_pubsub_topic: (a: number, b: number) => void;
  readonly wasmroomengine_recommended_tick_ms: (a: number) => number;
  readonly wasmroomengine_revocations_json: (a: number, b: number) => void;
  readonly wasmroomengine_room_id: (a: number, b: number) => void;
  readonly wasmroomengine_rotate_media_epoch_json: (a: number, b: number, c: number) => void;
  readonly wasmroomengine_self_delegation_usable: (a: number, b: number, c: number) => void;
  readonly wasmroomengine_self_peer_id: (a: number, b: number) => void;
  readonly wasmroomengine_send_binary_to_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmroomengine_send_json_to_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmroomengine_send_media_signal_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmroomengine_sync_from_revocations_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmroomengine_toString: (a: number, b: number) => void;
  readonly wasmroomengine_verified_peers_json: (a: number, b: number) => void;
  readonly wasmroomsecret_as_bytes: (a: number, b: number) => void;
  readonly wasmroomsecret_from_b64url: (a: number, b: number, c: number) => void;
  readonly wasmroomsecret_from_bytes: (a: number, b: number, c: number) => void;
  readonly wasmroomsecret_generate: (a: number) => void;
  readonly wasmroomsecret_toString: (a: number, b: number) => void;
  readonly wasmroomsecret_to_b64url: (a: number, b: number) => void;
  readonly wasmsealedstateguard_for_slot: (a: number, b: number) => number;
  readonly wasmsealedstateguard_last_generation: (a: number, b: number) => void;
  readonly wasmsealedstateguard_last_save_token: (a: number, b: number) => void;
  readonly wasmsealedstateguard_new: () => number;
  readonly wasmsealedstateguard_set_slot: (a: number, b: number, c: number) => void;
  readonly wasmsealedstateguard_slot: (a: number, b: number) => void;
  readonly wasmsealedstateguard_with_expected: (a: number, b: bigint, c: number, d: number) => void;
  readonly wasmsession_accept: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmsession_accept_at: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
  readonly wasmsession_accept_with_revocations: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
  readonly wasmsession_begin: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmsession_begin_at: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
  readonly wasmsession_begin_with_revocations: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
  readonly wasmsession_begin_with_seeds: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => void;
  readonly wasmsession_can_seal: (a: number) => number;
  readonly wasmsession_export_sealed_deterministic_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmsession_export_sealed_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmsession_import_sealed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmsession_import_sealed_at: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasmsession_import_sealed_with_revocations: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmsession_matches_header_tag: (a: number, b: number, c: number) => number;
  readonly wasmsession_open_at_json: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmsession_open_json: (a: number, b: number, c: number, d: number) => void;
  readonly wasmsession_open_with_revocations_json: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly wasmsession_open_with_seeds_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
  readonly wasmsession_peer_delegation_json: (a: number, b: number) => void;
  readonly wasmsession_peer_delegation_valid: (a: number, b: number, c: number) => void;
  readonly wasmsession_peer_delegation_valid_with_revocations: (a: number, b: number, c: number, d: number) => void;
  readonly wasmsession_peer_identity_json: (a: number, b: number) => void;
  readonly wasmsession_prepare_responder_turn: (a: number, b: number) => void;
  readonly wasmsession_prepare_responder_turn_with_seeds: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasmsession_safety_number: (a: number, b: number) => void;
  readonly wasmsession_safety_number_json: (a: number, b: number) => void;
  readonly wasmsession_seal: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasmsession_seal_at: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly wasmsession_seal_with_nonce: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasmsession_seal_with_revocations: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
  readonly wasmsession_session_hash_b64: (a: number, b: number) => void;
  readonly wasmsession_toString: (a: number, b: number) => void;
  readonly wasmsessionacceptresult_plaintext: (a: number, b: number) => void;
  readonly wasmsessionacceptresult_take_plaintext: (a: number, b: number) => void;
  readonly wasmsessionacceptresult_take_session: (a: number, b: number) => void;
  readonly wasmsessionimportresult_take_guard: (a: number, b: number) => void;
  readonly wasmsessionimportresult_take_session: (a: number, b: number) => void;
  readonly wasmsframereceiver_clear: (a: number) => void;
  readonly wasmsframereceiver_install_epoch: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmsframereceiver_new: (a: number, b: number, c: number) => void;
  readonly wasmsframereceiver_open: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly wasmsframereceiver_purge_prior_epochs: (a: number) => void;
  readonly wasmsframereceiver_toString: (a: number, b: number) => void;
  readonly wasmsframesender_clear: (a: number) => void;
  readonly wasmsframesender_ctr_hex: (a: number, b: number) => void;
  readonly wasmsframesender_current_kid_hex: (a: number, b: number) => void;
  readonly wasmsframesender_install_epoch: (a: number, b: number, c: number) => void;
  readonly wasmsframesender_is_active: (a: number) => number;
  readonly wasmsframesender_new: (a: number, b: number, c: number) => void;
  readonly wasmsframesender_new_empty: (a: number) => number;
  readonly wasmsframesender_ratchet_forward: (a: number, b: number) => void;
  readonly wasmsframesender_ratchet_step: (a: number) => number;
  readonly wasmsframesender_seal: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmsframesender_toString: (a: number, b: number) => void;
  readonly __wbindgen_export_0: (a: number) => void;
  readonly __wbindgen_export_1: (a: number, b: number) => number;
  readonly __wbindgen_export_2: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_export_3: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
