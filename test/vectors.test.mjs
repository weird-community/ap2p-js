import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  initWasm,
  getWasm,
  NamespaceConfig,
  RoomSecret,
  encodeInviteFragment,
  parseInviteFragment,
  scrubIceCandidate,
  sanitizeAndValidateSdp,
} from "../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localVectors = path.resolve(__dirname, "../spec/vectors");
const vectorsDir = fs.existsSync(localVectors)
  ? localVectors
  : path.resolve(__dirname, "../../../spec/vectors");

function loadVector(name) {
  return JSON.parse(fs.readFileSync(path.join(vectorsDir, name), "utf8"));
}

function fromHex(hex) {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function toHex(bytes) {
  return Buffer.from(bytes).toString("hex");
}

function b64(str) {
  return new Uint8Array(Buffer.from(str, "base64"));
}

function b64url(str) {
  return new Uint8Array(Buffer.from(str, "base64url"));
}

test.before(async () => {
  await initWasm();
});

test("pq-cryptokit vectors match byte-for-byte via WASM", () => {
  const w = getWasm();
  const v = loadVector("pq-cryptokit.json");
  assert.deepEqual(Array.from(w.wasm_xwing_public(b64(v.xwing_seed))), Array.from(b64(v.xwing_pub)));
  assert.deepEqual(
    Array.from(w.wasm_xwing_decaps(b64(v.xwing_seed), b64(v.xwing_ct))),
    Array.from(b64(v.xwing_ss)),
  );
  assert.deepEqual(
    Array.from(w.wasm_mlkem1024_public(b64(v.mlkem1024_seed))),
    Array.from(b64(v.mlkem1024_pub)),
  );
  assert.deepEqual(
    Array.from(w.wasm_mlkem1024_decaps(b64(v.mlkem1024_seed), b64(v.mlkem1024_ct))),
    Array.from(b64(v.mlkem1024_ss)),
  );
});

test("padding vectors and invalid lengths", () => {
  const w = getWasm();
  const v = loadVector("padding.json");
  for (const c of v.cases) {
    assert.equal(w.wasm_padded_length(c.input_len), c.padded_len);
    if (c.sample_hex) {
      const expected = fromHex(c.sample_hex);
      const data = Uint8Array.from({ length: c.input_len }, (_, i) => (0x31 + i) & 0xff);
      assert.equal(toHex(w.wasm_pad(data)), c.sample_hex);
      assert.deepEqual(Array.from(w.wasm_unpad(expected)), Array.from(data));
    }
  }
  for (const n of v.invalid_lengths) {
    assert.equal(w.wasm_unpad(new Uint8Array(n).fill(0x80)), undefined);
  }
});

test("room derivations, namespace separation, control envelopes, and replay", () => {
  const w = getWasm();
  const v = loadVector("room.json");
  const secret = RoomSecret.fromBase64Url(v.secret_b64url);
  const ids = new Set();
  for (const d of v.derivations) {
    const cfg = new NamespaceConfig(d.namespace);
    const rid = w.wasm_derive_room_id(secret.raw, cfg.raw);
    assert.equal(rid, d.room_id);
    assert.equal(w.wasm_derive_pubsub_topic(secret.raw, cfg.raw), d.pubsub_topic);
    assert.equal(w.wasm_derive_mailbox_room_id(secret.raw, cfg.raw, "static"), d.mailbox_room_id_static);
    assert.equal(toHex(w.wasm_derive_sig_key(secret.raw, cfg.raw, v.peer_a)), d.k_sig_a_hex);
    ids.add(rid);
    cfg.dispose();
  }
  assert.equal(ids.size, v.derivations.length);

  const c = v.control;
  const cfg = new NamespaceConfig(c.namespace);
  const kSig = w.wasm_derive_sig_key(secret.raw, cfg.raw, c.from);
  const rw = new w.WasmReplayWindow();
  const opened1 = rw.open_control(cfg.raw, c.room_id, c.from, c.to, kSig, c.hello_envelope, 32);
  assert.deepEqual(JSON.parse(opened1), JSON.parse(c.hello_plaintext));
  assert.equal(rw.open_control(cfg.raw, c.room_id, c.from, c.to, kSig, c.hello_envelope, 32), undefined);
  const opened2 = rw.open_control(cfg.raw, c.room_id, c.from, c.to, kSig, c.restart_envelope, 32);
  assert.deepEqual(JSON.parse(opened2), JSON.parse(c.restart_plaintext));
  rw.free();
  cfg.dispose();
  secret.dispose();
});

test("sender-keys vectors, skip window, and late joiner isolation", () => {
  const w = getWasm();
  const v = loadVector("sender-keys.json");
  const cfg = new NamespaceConfig(v.namespace);
  const kem = w.WasmEphemeralRoomKem.from_seed(b64url(v.receiver_rk_seed_b64url));
  const rx = w.WasmInboundSenderKey.unwrap_skey(
    cfg.raw,
    v.room_id,
    v.from,
    v.to,
    kem,
    JSON.stringify(v.skey),
  );
  assert.ok(rx);
  const m0 = new TextDecoder().decode(rx.open_data_json(cfg.raw, v.room_id, v.from, v.msg0_envelope));
  assert.equal(m0, v.msg0_plaintext);
  // Skip msg1, open msg3, then open out-of-order msg1.
  const m3 = new TextDecoder().decode(rx.open_data_json(cfg.raw, v.room_id, v.from, v.msg3_envelope));
  assert.equal(m3, v.msg3_plaintext);
  const m1 = new TextDecoder().decode(rx.open_data_json(cfg.raw, v.room_id, v.from, v.msg1_envelope));
  assert.equal(m1, v.msg1_plaintext);
  // Replay rejected.
  assert.equal(rx.open_data_json(cfg.raw, v.room_id, v.from, v.msg1_envelope), undefined);
  // Binary frame.
  const binPt = rx.open_data_binary(cfg.raw, v.room_id, v.from, fromHex(v.bin_envelope_hex));
  assert.equal(toHex(binPt), v.bin_plaintext_hex);
  // Late joiner cannot open earlier msg0.
  const late = w.WasmInboundSenderKey.unwrap_skey(
    cfg.raw,
    v.room_id,
    v.from,
    v.to,
    kem,
    JSON.stringify(v.late_skey),
  );
  assert.equal(late.open_data_json(cfg.raw, v.room_id, v.from, v.msg0_envelope), undefined);
  late.free();
  rx.free();
  kem.free();
  cfg.dispose();
});

test("mailbox-rotation vectors", () => {
  const w = getWasm();
  const v = loadVector("mailbox-rotation.json");
  const cfg = new NamespaceConfig(v.namespace);
  const secret = RoomSecret.fromBase64Url(v.secret_b64url);
  assert.equal(w.wasm_mailbox_bucket_for_write(v.midday_unix_s, "daily_utc", 3), v.daily_bucket);
  assert.deepEqual(
    JSON.parse(w.wasm_mailbox_buckets_for_read_json(v.midday_unix_s, "daily_utc", 3)),
    v.midday_read_buckets,
  );
  assert.deepEqual(
    JSON.parse(w.wasm_mailbox_buckets_for_read_json(v.near_midnight_unix_s, "daily_utc", 2)),
    v.midnight_read_buckets,
  );
  assert.equal(w.wasm_derive_mailbox_room_id(secret.raw, cfg.raw, v.daily_bucket), v.daily_mailbox_room_id);
  assert.equal(w.wasm_derive_mailbox_room_id(secret.raw, cfg.raw, "static"), v.static_mailbox_room_id);
  const kMbx = w.wasm_derive_mailbox_key(secret.raw, cfg.raw, v.daily_bucket);
  const blob = w.wasm_seal_mailbox_blob(cfg.raw, v.daily_mailbox_room_id, kMbx, fromHex(v.iv_hex), v.inner_json);
  assert.equal(toHex(blob), v.blob_hex);
  const opened = w.wasm_open_mailbox_blob(cfg.raw, v.daily_mailbox_room_id, kMbx, blob, 32);
  assert.deepEqual(JSON.parse(opened), JSON.parse(v.inner_json));
  cfg.dispose();
  secret.dispose();
});

test("identity vectors, exact FE0F emoji table, and invite fragments", () => {
  const w = getWasm();
  const v = loadVector("identity.json");
  const cfg = new NamespaceConfig(v.namespace);
  assert.deepEqual(JSON.parse(w.wasm_emoji64_json()), v.emoji64);
  const id = w.WasmHybridIdentity.from_seed_b64url(v.identity_seed_b64url, cfg.raw);
  const fp = JSON.parse(id.fingerprint_json());
  assert.equal(fp.hex, v.fingerprint_hex);
  assert.equal(fp.emoji, v.fingerprint_emoji);
  assert.equal(w.wasm_seal_control, undefined);
  assert.equal(w.wasm_open_control, undefined);
  const verified = JSON.parse(
    w.wasm_verify_identity_assertion(
      cfg.raw,
      v.room_id,
      v.peer_id,
      v.rk_b64url,
      JSON.stringify(v.assertion),
    ),
  );
  assert.equal(verified.hex, v.fingerprint_hex);
  // Corrupting one signature must fail verification.
  const bad = { ...v.assertion, mldsa_sig: "AAAA" + v.assertion.mldsa_sig.slice(4) };
  assert.equal(
    w.wasm_verify_identity_assertion(
      cfg.raw,
      v.room_id,
      v.peer_id,
      v.rk_b64url,
      JSON.stringify(bad),
    ),
    undefined,
  );

  const sec = RoomSecret.fromBase64Url(v.invite_secret_b64url);
  assert.equal(encodeInviteFragment(sec), v.invite_bare);
  assert.equal(encodeInviteFragment(sec, "k"), v.invite_named_k);
  const parsed = parseInviteFragment(v.invite_named_k, "k");
  assert.equal(parsed.toBase64Url(), v.invite_secret_b64url);
  parsed.dispose();
  sec.dispose();
  id.free();
  cfg.dispose();
});

test("chunking vectors", () => {
  const w = getWasm();
  const v = loadVector("chunking.json");
  const payload = Uint8Array.from({ length: v.payload_len }, (_, i) => i % 251);
  const chunks = JSON.parse(w.wasm_split_into_chunks_json(v.enc, payload, v.slice_size));
  assert.equal(chunks.length, v.chunk_count);
  assert.equal(chunks[0].id, v.chunk0_id);
  assert.equal(chunks[0].d.length, v.chunk0_d_len);
  assert.equal(chunks[chunks.length - 1].i, v.last_chunk_i);

  const re = new w.WasmChunkReassembler(8, 8 * 1024 * 1024, 60_000);
  assert.equal(JSON.parse(re.push_json(1000, JSON.stringify(chunks[2]))).status, "pending");
  assert.equal(JSON.parse(re.push_json(1001, JSON.stringify(chunks[2]))).status, "duplicate");
  assert.equal(JSON.parse(re.push_json(1002, JSON.stringify(chunks[0]))).status, "pending");
  const done = JSON.parse(re.push_json(1003, JSON.stringify(chunks[1])));
  assert.equal(done.status, "complete");
  assert.equal(done.id, v.chunk_id);
  assert.deepEqual(Array.from(b64(done.payload_b64)), Array.from(payload));

  // Conflicting slice drops assembly.
  assert.equal(JSON.parse(re.push_json(1010, JSON.stringify(chunks[0]))).status, "pending");
  const bad = { ...chunks[0], d: Buffer.from("conflict").toString("base64") };
  const drop = JSON.parse(re.push_json(1011, JSON.stringify(bad)));
  assert.equal(drop.status, "dropped");
  assert.equal(drop.reason, "conflict");
  re.free();
});

test("ip-privacy SDP/ICE firewall and XOR mesh vectors", () => {
  const w = getWasm();
  const v = loadVector("ip-privacy.json");
  assert.equal(
    scrubIceCandidate("candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host", false) === null,
    v.candidates.host_v4_dropped,
  );
  assert.equal(
    scrubIceCandidate(
      "candidate:2 1 udp 1686052607 203.0.113.9 54322 typ srflx raddr 192.168.1.42 rport 54321",
      false,
    ) === null,
    v.candidates.srflx_v4_dropped,
  );
  assert.equal(scrubIceCandidate(v.candidates.relay_v4_in, false), v.candidates.relay_v4_out);
  assert.equal(scrubIceCandidate(v.candidates.relay_v6_in, false), v.candidates.relay_v6_out);
  assert.equal(sanitizeAndValidateSdp(v.sdp.raw, false), v.sdp.sanitized_relay_only);
  assert.equal(
    sanitizeAndValidateSdp(v.sdp.raw.replace("a=fingerprint:sha-256", "a=fingerprint:sha-1"), false) === null,
    v.sdp.weak_hash_rejected,
  );
  const m = v.mesh;
  assert.equal(
    w.wasm_allows_direct_in_mesh(m.members[0], m.members[1], JSON.stringify(m.members), m.max_direct_peers),
    m.pair_0_1_allowed,
  );
  assert.equal(
    w.wasm_allows_direct_in_mesh(m.members[0], m.members[2], JSON.stringify(m.members), m.max_direct_peers),
    m.pair_0_2_allowed,
  );
});

test("session 0x03 0x01 / 0x03 0x02 sealed vectors and anti-rollback", () => {
  const w = getWasm();
  const v = loadVector("session.json");
  const cfg = new NamespaceConfig(v.namespace);
  const bobBundle = w.WasmPrivateBundle.from_seeds(
    b64url(v.bob_kx_seed_b64url),
    b64url(v.bob_xw_seed_b64url),
    b64url(v.bob_mk_seed_b64url),
  );
  const startEnv = b64(v.start_envelope_b64);
  const accepted = w.WasmSession.accept(
    cfg.raw,
    bobBundle,
    JSON.stringify(v.bob_public_bundle.id),
    startEnv,
    v.context,
  );
  assert.ok(accepted);
  assert.equal(new TextDecoder().decode(accepted.take_plaintext()), v.start_plaintext);
  const bob = accepted.take_session();
  accepted.free();
  assert.equal(toHex(b64(bob.session_hash_b64())), v.session_hash_hex);
  assert.deepEqual(JSON.parse(bob.safety_number_json()), v.safety_number_ana);

  // Tampered pre-tag fails closed before decapsulation.
  const badStart = new Uint8Array(startEnv);
  badStart[50] ^= 0xff;
  assert.equal(
    w.WasmSession.accept(cfg.raw, bobBundle, JSON.stringify(v.bob_public_bundle.id), badStart, v.context),
    undefined,
  );

  // Import sealed Ana session and open Bob's ongoing 0x03 0x02 envelope.
  const storageKey = Uint8Array.from({ length: 32 }, (_, i) => (0xaa + i) & 0xff);
  const expected = w.WasmSealedStateGuard.with_expected(
    BigInt(v.sealed_state_gen),
    fromHex(v.sealed_state_token_hex),
  );
  const imp = w.WasmSession.import_sealed(cfg.raw, storageKey, fromHex(v.sealed_state_hex), expected);
  assert.ok(imp);
  const ana = imp.take_session();
  imp.take_guard().free();
  imp.free();

  const ongoingEnv = b64(v.ongoing_envelope_b64);
  assert.equal(ana.matches_header_tag(ongoingEnv), true);
  const o1 = JSON.parse(ana.open_json(ongoingEnv));
  assert.equal(o1.status, "opened");
  assert.equal(new TextDecoder().decode(b64(o1.plaintext_b64)), v.ongoing_plaintext);
  assert.equal(JSON.parse(ana.open_json(ongoingEnv)).status, "again");
  ana.free();

  const higher = w.WasmSealedStateGuard.with_expected(
    BigInt(v.sealed_state_gen) + 1n,
    fromHex(v.sealed_state_token_hex),
  );
  assert.throws(() => w.WasmSession.import_sealed(cfg.raw, storageKey, fromHex(v.sealed_state_hex), higher));
  higher.free();
  expected.free();
  bob.free();
  bobBundle.free();
  cfg.dispose();
});

test("delegation and revocation golden vectors", async () => {
  const {
    CAP_ROOM,
    CAP_SESSION,
    RevocationStore,
    Session,
    pairingSafetyNumber,
    verifyDelegationCert,
    verifyRevocationTombstone,
  } = await import("../dist/index.js");
  const w = getWasm();
  const v = loadVector("delegation.json");
  const cfg = new NamespaceConfig(v.namespace);

  assert.deepEqual(
    pairingSafetyNumber(cfg, b64url(v.root_ed_pub_b64url), b64url(v.root_mldsa_pub_b64url), v.device1_link_request),
    v.pairing_safety_number,
  );
  const info = verifyDelegationCert(cfg, v.cert1, CAP_ROOM, { nowUnixS: v.now_unix_s });
  assert.ok(info);
  assert.equal(info.root.hex, v.root_fingerprint.hex);
  assert.equal(info.device.hex, v.device1_fingerprint.hex);
  assert.equal(verifyDelegationCert(cfg, v.cert1, CAP_ROOM, { nowUnixS: v.expires_at }), null);
  assert.equal(verifyDelegationCert(cfg, v.cert2_room_only, CAP_SESSION, { nowUnixS: v.now_unix_s }), null);

  assert.deepEqual(verifyRevocationTombstone(cfg, v.revoke_device1), v.root_fingerprint);
  const store = new RevocationStore();
  assert.equal(store.ingest(cfg, v.revoke_device1), true);
  assert.equal(store.ingest(cfg, v.revoke_device1), false);
  assert.equal(store.isCertRevoked(cfg, v.cert1), true);
  assert.equal(store.isCertRevoked(cfg, v.cert2), false);
  assert.equal(store.ingest(cfg, v.revoke_floor_3), true);
  assert.equal(store.minValidSerial(v.root_fingerprint.hex), 3);
  assert.equal(store.isCertRevoked(cfg, v.cert2), true);
  assert.equal(store.ingest(cfg, v.revoke_device1), false);
  assert.equal(store.minValidSerial(v.root_fingerprint.hex), 3);

  const bobRaw = w.WasmPrivateBundle.from_seeds(
    b64url(v.bob_kx_seed_b64url),
    b64url(v.bob_xw_seed_b64url),
    b64url(v.bob_mk_seed_b64url),
  );
  const bobBundle = { raw: bobRaw };
  const accepted = Session.accept(
    cfg,
    bobBundle,
    b64(v.session_start_envelope_b64),
    v.session_context,
    v.bob_public_bundle.id,
    { nowUnixS: v.now_unix_s },
  );
  assert.ok(accepted);
  assert.equal(new TextDecoder().decode(accepted.plaintext), "hello delegated");
  assert.deepEqual(accepted.session.safetyNumberGroups(), v.session_safety_number);
  assert.deepEqual(accepted.session.peerIdentity(), v.root_fingerprint);
  assert.equal(accepted.session.peerDelegation().device.hex, v.device1_fingerprint.hex);
  assert.equal(
    Session.accept(
      cfg,
      bobBundle,
      b64(v.session_start_envelope_b64),
      v.session_context,
      v.bob_public_bundle.id,
      { nowUnixS: v.now_unix_s, revocations: store },
    ),
    null,
  );
  accepted.session.dispose();
  bobRaw.free();

  const opened = w.wasm_open_mailbox_blob(
    cfg.raw,
    v.mailbox_room_id,
    b64(v.mailbox_key_b64),
    fromHex(v.mailbox_revoke_blob_hex),
    32,
  );
  assert.ok(opened);
  const parsed = JSON.parse(opened);
  assert.equal(parsed.kind, "revoke");
  assert.equal(parsed.tombstone.rev_seq, v.revoke_device1.rev_seq);

  store.dispose();
  cfg.dispose();
});

test("sframe-media golden vectors", async () => {
  const {
    decodeSFrameHeader,
    encodeSFrameHeader,
    hexToKid,
    kidToHex,
    makeSFrameKid,
    splitSFrameKid,
  } = await import("../dist/index.js");
  const v = loadVector("sframe-media.json");
  assert.equal(Buffer.from(encodeSFrameHeader(3n, 5n)).toString("hex"), v.header_small_hex);
  const epoch = fromHex(v.epoch_hex);
  const largeKid = makeSFrameKid(epoch, 2, 7);
  const parts = splitSFrameKid(largeKid);
  assert.equal(Buffer.from(parts.epoch).toString("hex"), v.epoch_hex);
  assert.equal(parts.ratchetStep, 2);
  assert.equal(parts.streamSlot, 7);
  assert.equal(
    Buffer.from(encodeSFrameHeader(largeKid, 0x01000000n)).toString("hex"),
    v.header_large_hex,
  );
  const dec = decodeSFrameHeader(fromHex(v.header_large_hex));
  assert.ok(dec);
  assert.equal(kidToHex(dec.kid), kidToHex(largeKid));
  assert.equal(dec.ctr, 0x01000000n);
  // Non-minimal canonical encodings rejected.
  assert.equal(decodeSFrameHeader(new Uint8Array([0x80, 0x03])), null);
  assert.equal(decodeSFrameHeader(new Uint8Array([0x90, 0x00, 0x08])), null);
  assert.equal(decodeSFrameHeader(new Uint8Array([0x08, 0x05])), null);
  assert.equal(decodeSFrameHeader(new Uint8Array([0x09, 0x00, 0x08])), null);

  // Verify step0_audio KID matches 64-bit hex losslessly.
  assert.equal(kidToHex(hexToKid(v.step0_audio.kid_hex)), v.step0_audio.kid_hex);
  assert.equal(kidToHex(hexToKid(v.step1_video.kid_hex)), v.step1_video.kid_hex);
  assert.equal(v.peer_safety_number.length, 12);
  assert.equal(v.group_safety_number.length, 12);
});
