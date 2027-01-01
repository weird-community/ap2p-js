import { getWasm } from "./wasm.js";
import type { WasmMediaEpochKey, WasmSFrameReceiver, WasmSFrameSender } from "../wasm/ap2p_wasm.js";
import {
  base64ToBytes,
  bytesToBase64,
  sanitizeAndValidateSdp,
  scrubIceCandidate,
} from "./crypto.js";
import type { Room } from "./room.js";
import type { DerivedSFrameKey, RoomEvent, SFrameHeader } from "./types.js";

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

export const SFRAME_CIPHER_SUITE_AES_256_GCM_SHA512_128 = 0x0005;
export const MAX_UNENCRYPTED_PREFIX_BYTES = 32;
export const MAX_MEDIA_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_MEDIA_RATCHET_STEP = 0x00ff_ffff;
export const MAX_MEDIA_RATCHET_SKIP = 32;
export const MAX_RETAINED_MEDIA_STEPS = 4;
export const MAX_ACTIVE_STREAM_SLOTS = 8;
export const MEDIA_REPLAY_WINDOW = 512n;
export const MEDIA_PRIOR_EPOCH_GRACE_MS = 5_000;
export const MEDIA_PRIOR_EPOCH_MAX_FRAMES = 256;
export const MEDIA_AUTO_RATCHET_CTR = 1n << 32n;

export const AP2M_MAGIC = new Uint8Array([0x41, 0x50, 0x32, 0x4d]); // "AP2M"

export function kidToHex(kid: bigint): string {
  if (kid < 0n || kid > 0xffff_ffff_ffff_ffffn) {
    throw new Error("kid out of u64 range");
  }
  return kid.toString(16).padStart(16, "0");
}

export function hexToKid(hex: string): bigint {
  if (!/^[0-9a-fA-F]{1,16}$/.test(hex)) {
    throw new Error("invalid hex u64");
  }
  return BigInt("0x" + hex);
}

export function makeSFrameKid(epoch: Uint8Array, ratchetStep: number, streamSlot: number): bigint {
  return hexToKid(getWasm().wasm_sframe_make_kid(bytesToBase64(epoch), ratchetStep, streamSlot));
}

export function splitSFrameKid(kid: bigint): {
  epoch: Uint8Array;
  ratchetStep: number;
  streamSlot: number;
} {
  const parsed = JSON.parse(getWasm().wasm_sframe_split_kid_json(kidToHex(kid))) as {
    epoch_b64: string;
    ratchet_step: number;
    stream_slot: number;
  };
  return {
    epoch: base64ToBytes(parsed.epoch_b64),
    ratchetStep: parsed.ratchet_step,
    streamSlot: parsed.stream_slot,
  };
}

export function encodeSFrameHeader(kid: bigint, ctr: bigint): Uint8Array {
  return getWasm().wasm_sframe_encode_header(kidToHex(kid), kidToHex(ctr));
}

export function decodeSFrameHeader(bytes: Uint8Array): SFrameHeader | null {
  const raw = getWasm().wasm_sframe_decode_header_json(bytes);
  if (!raw) return null;
  const parsed = JSON.parse(raw) as {
    kid_hex: string;
    ctr_hex: string;
    encoded_len: number;
  };
  return {
    kid: hexToKid(parsed.kid_hex),
    ctr: hexToKid(parsed.ctr_hex),
    encodedLen: parsed.encoded_len,
  };
}

export class MediaEpochKey {
  /** @internal */
  readonly raw: WasmMediaEpochKey;
  private disposed = false;

  /** @internal */
  constructor(raw: WasmMediaEpochKey) {
    this.raw = raw;
  }

  epoch(): Uint8Array {
    this.ensureOpen();
    return base64ToBytes(this.raw.epoch_b64());
  }

  epochBase64(): string {
    this.ensureOpen();
    return this.raw.epoch_b64();
  }

  gen(): number {
    this.ensureOpen();
    return this.raw.gen();
  }

  senderPeerId(): string {
    this.ensureOpen();
    return this.raw.sender_peer_id();
  }

  deriveStepKey(ratchetStep: number, streamSlot: number): DerivedSFrameKey {
    this.ensureOpen();
    const parsed = JSON.parse(this.raw.derive_step_json(ratchetStep, streamSlot)) as {
      kid_hex: string;
      key_b64: string;
      salt_b64: string;
    };
    return {
      kid: hexToKid(parsed.kid_hex),
      kidHex: parsed.kid_hex,
      key: base64ToBytes(parsed.key_b64),
      salt: base64ToBytes(parsed.salt_b64),
    };
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "MediaEpochKey(<redacted>)";
  }

  toJSON(): string {
    return "MediaEpochKey(<redacted>)";
  }

  [INSPECT](): string {
    return "MediaEpochKey(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("MediaEpochKey disposed");
    }
  }
}

export class SFrameSender {
  /** @internal */
  readonly raw: WasmSFrameSender;
  private disposed = false;

  constructor(epochKey: MediaEpochKey | null, streamSlot: number) {
    const w = getWasm();
    this.raw =
      epochKey === null
        ? w.WasmSFrameSender.new_empty(streamSlot)
        : new w.WasmSFrameSender(epochKey.raw, streamSlot);
  }

  isActive(): boolean {
    this.ensureOpen();
    return this.raw.is_active();
  }

  installEpoch(epochKey: MediaEpochKey): bigint {
    this.ensureOpen();
    return hexToKid(this.raw.install_epoch(epochKey.raw));
  }

  ratchetForward(): bigint {
    this.ensureOpen();
    return hexToKid(this.raw.ratchet_forward());
  }

  currentKid(): bigint | null {
    this.ensureOpen();
    const h = this.raw.current_kid_hex();
    return h ? hexToKid(h) : null;
  }

  ratchetStep(): number {
    this.ensureOpen();
    return this.raw.ratchet_step();
  }

  ctr(): bigint {
    this.ensureOpen();
    return hexToKid(this.raw.ctr_hex());
  }

  clear(): void {
    this.ensureOpen();
    this.raw.clear();
  }

  seal(frame: Uint8Array, metadata: Uint8Array = new Uint8Array(0), unencryptedPrefixBytes = 0): Uint8Array {
    this.ensureOpen();
    return this.raw.seal(frame, metadata, unencryptedPrefixBytes);
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "SFrameSender(<redacted>)";
  }

  toJSON(): string {
    return "SFrameSender(<redacted>)";
  }

  [INSPECT](): string {
    return "SFrameSender(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("SFrameSender disposed");
    }
  }
}

export class SFrameReceiver {
  /** @internal */
  readonly raw: WasmSFrameReceiver;
  private disposed = false;

  constructor(senderPeerId: string) {
    this.raw = new (getWasm().WasmSFrameReceiver)(senderPeerId);
  }

  installEpoch(epochKey: MediaEpochKey, nowMs = Date.now(), purgePrior = false): boolean {
    this.ensureOpen();
    return this.raw.install_epoch(epochKey.raw, nowMs, purgePrior);
  }

  purgePriorEpochs(): void {
    this.ensureOpen();
    this.raw.purge_prior_epochs();
  }

  clear(): void {
    this.ensureOpen();
    this.raw.clear();
  }

  open(
    frame: Uint8Array,
    metadata: Uint8Array = new Uint8Array(0),
    unencryptedPrefixBytes = 0,
    nowMs = Date.now(),
  ): Uint8Array | null {
    this.ensureOpen();
    return this.raw.open(nowMs, frame, metadata, unencryptedPrefixBytes) ?? null;
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "SFrameReceiver(<redacted>)";
  }

  toJSON(): string {
    return "SFrameReceiver(<redacted>)";
  }

  [INSPECT](): string {
    return "SFrameReceiver(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("SFrameReceiver disposed");
    }
  }
}

// ---------------------------------------------------------------------------
// WebRTC Encoded Transform Worker (RTCRtpScriptTransform + legacy fallback)
// ---------------------------------------------------------------------------

export interface EncodedFrameLike {
  data: ArrayBuffer;
  getMetadata?(): {
    contributingSources?: number[];
    synchronizationSource?: number;
    payloadType?: number;
  };
}

export interface TransformStreamPairLike {
  readable: ReadableStream<EncodedFrameLike>;
  writable: WritableStream<EncodedFrameLike>;
}

export interface RtcSenderLike {
  track?: { kind?: string } | null;
  transform?: unknown;
  createEncodedStreams?(): TransformStreamPairLike;
}

export interface RtcReceiverLike {
  track?: { kind?: string } | null;
  transform?: unknown;
  createEncodedStreams?(): TransformStreamPairLike;
}

export interface AttachTransformOptions {
  streamSlot: number;
  unencryptedPrefixBytes?: number;
}

export interface MediaTransformOptions {
  maxFrameBytes?: number;
}

interface WorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  addListener?(event: string, listener: (msg: unknown) => void): void;
  terminate(): void | Promise<number>;
  onmessage?: ((ev: { data: unknown }) => void) | null;
}

interface DecryptWaiter {
  resolve: (key: { key: CryptoKey; salt: Uint8Array; kidHex: string } | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WORKER_SCRIPT = `"use strict";
const MAX_PREFIX = 32;
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_STEP = 0x00ffffff;
const MAX_SKIP = 32;
const MAX_STEPS = 4;
const MAX_SLOTS = 8;
const REPLAY_WIN = 512n;
const GRACE_MS = 5000;
const GRACE_FRAMES = 256;
const AUTO_RATCHET_CTR = 1n << 32n;

function encodeVarint(val, bytes) {
  if (val < 8n) return [0, Number(val)];
  let tmp = val;
  const part = [];
  while (tmp > 0n) {
    part.unshift(Number(tmp & 0xffn));
    tmp >>= 8n;
  }
  for (const b of part) bytes.push(b);
  return [1, part.length - 1];
}

function encodeHeader(kid, ctr) {
  const tail = [];
  const [x, k] = encodeVarint(kid, tail);
  const [y, c] = encodeVarint(ctr, tail);
  const b0 = (x << 7) | (k << 4) | (y << 3) | c;
  const out = new Uint8Array(1 + tail.length);
  out[0] = b0;
  for (let i = 0; i < tail.length; i++) out[i + 1] = tail[i];
  return out;
}

function decodeHeader(buf) {
  if (buf.length < 1) return null;
  const b0 = buf[0];
  const x = (b0 >> 7) & 1;
  const k = (b0 >> 4) & 7;
  const y = (b0 >> 3) & 1;
  const c = b0 & 7;
  let pos = 1;
  let kid;
  if (x === 0) {
    kid = BigInt(k);
  } else {
    const len = k + 1;
    if (pos + len > buf.length || buf[pos] === 0) return null;
    kid = 0n;
    for (let i = 0; i < len; i++) kid = (kid << 8n) | BigInt(buf[pos + i]);
    if (kid < 8n) return null;
    pos += len;
  }
  let ctr;
  if (y === 0) {
    ctr = BigInt(c);
  } else {
    const len = c + 1;
    if (pos + len > buf.length || buf[pos] === 0) return null;
    ctr = 0n;
    for (let i = 0; i < len; i++) ctr = (ctr << 8n) | BigInt(buf[pos + i]);
    if (ctr < 8n) return null;
    pos += len;
  }
  return { kid, ctr, encodedLen: pos };
}

function splitKid(kid) {
  const ep = Number((kid >> 32n) & 0xffffffffn) >>> 0;
  const step = Number((kid >> 8n) & 0xffffffn);
  const slot = Number(kid & 0xffn);
  return { ep, step, slot };
}

function makeEpochHex(ep) {
  return ep.toString(16).padStart(8, "0");
}

function b64ToBytes(b64) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToEpochNum(bytes) {
  return (((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0);
}

function makeNonce(salt, ctr) {
  const nonce = new Uint8Array(12);
  nonce.set(salt, 0);
  let v = ctr;
  for (let i = 11; i >= 4; i--) {
    nonce[i] ^= Number(v & 0xffn);
    v >>= 8n;
  }
  return nonce;
}

function concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

class ReplayWindow {
  constructor() { this.max = null; this.bits = 0n; }
  check(ctr) {
    if (this.max === null || ctr > this.max) return true;
    const diff = this.max - ctr;
    if (diff >= REPLAY_WIN) return false;
    return ((this.bits >> diff) & 1n) === 0n;
  }
  commit(ctr) {
    if (this.max === null) {
      this.max = ctr;
      this.bits = 1n;
      return;
    }
    if (ctr > this.max) {
      const shift = ctr - this.max;
      if (shift >= REPLAY_WIN) {
        this.bits = 1n;
      } else {
        const mask = (1n << REPLAY_WIN) - 1n;
        this.bits = ((this.bits << shift) | 1n) & mask;
      }
      this.max = ctr;
    } else {
      const diff = this.max - ctr;
      if (diff < REPLAY_WIN) {
        this.bits |= 1n << diff;
      }
    }
  }
}

const senders = new Map();
const receivers = new Map();
const keyWaiters = new Map();
let reqSeq = 1;
let closed = false;

let parentPortRef = null;
function postOut(msg) {
  if (parentPortRef) parentPortRef.postMessage(msg);
  else self.postMessage(msg);
}

function requestDecryptKeys(peerId, epochHex, fromStep, toStep, slot) {
  if (keyWaiters.size >= 16) return Promise.resolve(null);
  const reqId = reqSeq++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      keyWaiters.delete(reqId);
      resolve(null);
    }, 2000);
    keyWaiters.set(reqId, { resolve, timer });
    postOut({ op: "need_decrypt_keys", reqId, peerId, epochHex, fromStep, toStep, slot });
  });
}

function requestRatchet(streamSlot, gen, nextStep) {
  postOut({ op: "need_ratchet", streamSlot, gen, nextStep });
}

function makeEpochState(epochHex, gen) {
  return { epochHex, gen, slots: new Map() };
}

function getOrCreateReceiver(peerId) {
  let r = receivers.get(peerId);
  if (!r) {
    r = { active: null, prior: null, maxGen: 0, retired: new Set() };
    receivers.set(peerId, r);
  }
  return r;
}

function buildAad(header, meta, prefix, prefixLen) {
  if (prefixLen === 0) return concatBytes([header, meta]);
  return concatBytes([header, meta, prefix, new Uint8Array([prefixLen])]);
}

async function encryptFrameData(rawData, streamSlot, prefixLen, meta) {
  if (closed) return null;
  const s = senders.get(streamSlot);
  if (!s || !s.key) return null;
  const input = new Uint8Array(rawData);
  if (input.length > MAX_FRAME) return null;
  if (prefixLen < 0 || prefixLen > MAX_PREFIX || (prefixLen > 0 && input.length <= prefixLen)) {
    return null;
  }
  if (s.ctr >= AUTO_RATCHET_CTR) {
    requestRatchet(streamSlot, s.gen, s.step + 1);
    return null;
  }
  const ctr = s.ctr;
  s.ctr += 1n;
  const kid = BigInt("0x" + s.kidHex);
  const header = encodeHeader(kid, ctr);
  const prefix = input.subarray(0, prefixLen);
  const payload = input.subarray(prefixLen);
  const aad = buildAad(header, meta, prefix, prefixLen);
  const nonce = makeNonce(s.salt, ctr);
  try {
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, s.key, payload));
    return concatBytes([prefix, header, ct]);
  } catch {
    return null;
  }
}

async function openInEpoch(epState, step, slot, kid, ctr, aad, ct, peerId) {
  if (step > MAX_STEP) return null;
  const slotObj = epState.slots.get(slot);
  let fromStep = 0;
  if (slotObj) {
    if (step <= slotObj.headStep) {
      const win = slotObj.steps.find((w) => w.step === step);
      if (!win) return null;
      if (!win.replay.check(ctr)) return null;
      const nonce = makeNonce(win.salt, ctr);
      try {
        const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, win.key, ct));
        if (!win.replay.check(ctr)) return null;
        win.replay.commit(ctr);
        return pt;
      } catch {
        return null;
      }
    }
    if (step - slotObj.headStep > MAX_SKIP) return null;
    fromStep = Math.max(slotObj.headStep + 1, step - (MAX_STEPS - 1));
  } else {
    if (epState.slots.size >= MAX_SLOTS || step > MAX_SKIP) return null;
    fromStep = Math.max(0, step - (MAX_STEPS - 1));
  }
  const kinfo = await requestDecryptKeys(peerId, epState.epochHex, fromStep, step, slot);
  if (!kinfo || kinfo.epochHex !== epState.epochHex || !kinfo.keys || kinfo.keys.length === 0) return null;
  const target = kinfo.keys.find((k) => k.step === step);
  if (!target) return null;
  const nonce = makeNonce(target.salt, ctr);
  try {
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, target.key, ct));
    let targetSlot = epState.slots.get(slot);
    if (!targetSlot) {
      if (epState.slots.size >= MAX_SLOTS) return null;
      targetSlot = { headStep: step, steps: [] };
      epState.slots.set(slot, targetSlot);
    }
    for (const item of kinfo.keys) {
      if (item.step === step) continue;
      if (!targetSlot.steps.find((w) => w.step === item.step)) {
        targetSlot.steps.push({ step: item.step, key: item.key, salt: item.salt, replay: new ReplayWindow() });
      }
    }
    let existing = targetSlot.steps.find((w) => w.step === step);
    if (existing) {
      if (!existing.replay.check(ctr)) return null;
      existing.replay.commit(ctr);
    } else {
      const rw = new ReplayWindow();
      rw.commit(ctr);
      if (step > targetSlot.headStep) targetSlot.headStep = step;
      targetSlot.steps.push({ step, key: target.key, salt: target.salt, replay: rw });
    }
    targetSlot.steps.sort((a, b) => a.step - b.step);
    while (targetSlot.steps.length > MAX_STEPS) targetSlot.steps.shift();
    return pt;
  } catch {
    return null;
  }
}

async function decryptFrameData(rawData, peerId, prefixLen, meta, nowMs) {
  if (closed) return null;
  const r = receivers.get(peerId);
  if (!r) return null;
  if (r.prior && (nowMs >= r.prior.expiresAt || r.prior.remaining <= 0)) r.prior = null;
  const input = new Uint8Array(rawData);
  if (input.length > MAX_FRAME + 17 + 16 || prefixLen < 0 || prefixLen > MAX_PREFIX) return null;
  if (input.length <= prefixLen + 16) return null;
  const prefix = input.subarray(0, prefixLen);
  const rest = input.subarray(prefixLen);
  const hdr = decodeHeader(rest);
  if (!hdr) return null;
  const headerBytes = rest.subarray(0, hdr.encodedLen);
  const ct = rest.subarray(hdr.encodedLen);
  if (ct.length < 16 || (prefixLen > 0 && ct.length === 16) || prefixLen + (ct.length - 16) > MAX_FRAME) return null;
  const { ep, step, slot } = splitKid(hdr.kid);
  const epochHex = makeEpochHex(ep);
  const aad = buildAad(headerBytes, meta, prefix, prefixLen);

  let pt = null;
  if (r.active && r.active.epochHex === epochHex) {
    pt = await openInEpoch(r.active, step, slot, hdr.kid, hdr.ctr, aad, ct, peerId);
  } else if (r.prior && r.prior.state.epochHex === epochHex) {
    const priorRef = r.prior;
    pt = await openInEpoch(priorRef.state, step, slot, hdr.kid, hdr.ctr, aad, ct, peerId);
    if (pt !== null && r.prior === priorRef) {
      priorRef.remaining -= 1;
      if (priorRef.remaining <= 0) r.prior = null;
    }
  }
  if (pt === null) return null;
  return concatBytes([prefix, pt]);
}

function attachPipe(readable, writable, opts) {
  const direction = opts.direction;
  const streamSlot = opts.streamSlot || 0;
  const peerId = opts.peerId || "";
  const prefixLen = opts.unencryptedPrefixBytes || 0;
  const ts = new TransformStream({
    async transform(frame, controller) {
      try {
        const meta = new Uint8Array(0);
        const out = direction === "encrypt"
          ? await encryptFrameData(frame.data, streamSlot, prefixLen, meta)
          : await decryptFrameData(frame.data, peerId, prefixLen, meta, Date.now());
        if (out !== null) {
          const ab = new ArrayBuffer(out.byteLength);
          new Uint8Array(ab).set(out);
          frame.data = ab;
          controller.enqueue(frame);
        }
      } catch {}
    }
  });
  readable.pipeThrough(ts).pipeTo(writable).catch(() => {});
}

function handleMsg(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.op === "set_sender_key") {
    const cur = senders.get(msg.streamSlot);
    if (cur && (msg.gen < cur.gen || (msg.gen === cur.gen && msg.step <= cur.step))) return;
    senders.set(msg.streamSlot, {
      kidHex: msg.kidHex,
      key: msg.key,
      salt: new Uint8Array(msg.salt),
      epochHex: msg.epochHex,
      gen: msg.gen,
      step: msg.step,
      ctr: 0n,
    });
  } else if (msg.op === "clear_sender") {
    const cur = senders.get(msg.streamSlot);
    if (cur) {
      senders.set(msg.streamSlot, {
        kidHex: cur.kidHex,
        key: null,
        salt: null,
        epochHex: cur.epochHex,
        gen: cur.gen,
        step: cur.step,
        ctr: 0n,
      });
    }
  } else if (msg.op === "set_receiver_epoch") {
    const r = getOrCreateReceiver(msg.peerId);
    if (msg.gen <= r.maxGen || r.retired.has(msg.epochHex)) return;
    if (r.active) {
      r.retired.add(r.active.epochHex);
      if (r.retired.size > 32) {
        const first = r.retired.values().next().value;
        r.retired.delete(first);
      }
      r.prior = msg.purgePrior ? null : { state: r.active, expiresAt: (msg.nowMs || Date.now()) + GRACE_MS, remaining: GRACE_FRAMES };
    } else if (msg.purgePrior) {
      r.prior = null;
    }
    const st = makeEpochState(msg.epochHex, msg.gen);
    if (msg.initialSlots) {
      for (const s of msg.initialSlots) {
        st.slots.set(s.slot, { headStep: 0, steps: [{ step: 0, key: s.key, salt: new Uint8Array(s.salt), replay: new ReplayWindow() }] });
      }
    }
    r.active = st;
    r.maxGen = msg.gen;
  } else if (msg.op === "decrypt_keys_reply") {
    const w = keyWaiters.get(msg.reqId);
    if (!w) return;
    clearTimeout(w.timer);
    keyWaiters.delete(msg.reqId);
    w.resolve(
      msg.ok && Array.isArray(msg.keys)
        ? {
            epochHex: msg.epochHex,
            keys: msg.keys.map((k) => ({ step: k.step, key: k.key, salt: new Uint8Array(k.salt) })),
          }
        : null,
    );
  } else if (msg.op === "remove_peer") {
    if (msg.purgePrior) {
      receivers.delete(msg.peerId);
    } else {
      const r = receivers.get(msg.peerId);
      if (r) r.prior = null;
    }
  } else if (msg.op === "purge_prior") {
    const r = receivers.get(msg.peerId);
    if (r) r.prior = null;
  } else if (msg.op === "purge_all_priors") {
    for (const r of receivers.values()) r.prior = null;
  } else if (msg.op === "clear_all") {
    senders.clear();
    receivers.clear();
  } else if (msg.op === "attach_streams") {
    attachPipe(msg.readable, msg.writable, msg.options);
  } else if (msg.op === "process_test_frame") {
    const meta = msg.meta ? new Uint8Array(msg.meta) : new Uint8Array(0);
    const p = msg.direction === "encrypt"
      ? encryptFrameData(msg.data, msg.streamSlot || 0, msg.unencryptedPrefixBytes || 0, meta)
      : decryptFrameData(msg.data, msg.peerId || "", msg.unencryptedPrefixBytes || 0, meta, msg.nowMs || Date.now());
    p.then((out) => postOut({ op: "test_frame_result", reqId: msg.reqId, ok: out !== null, data: out ? Array.from(out) : null }));
  } else if (msg.op === "close") {
    closed = true;
    senders.clear();
    receivers.clear();
    for (const w of keyWaiters.values()) { clearTimeout(w.timer); w.resolve(null); }
    keyWaiters.clear();
  }
}

if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("message", (ev) => handleMsg(ev.data));
  self.addEventListener("rtctransform", (ev) => {
    const t = ev.transformer;
    attachPipe(t.readable, t.writable, t.options || {});
  });
} else {
  const { parentPort } = require("node:worker_threads");
  parentPortRef = parentPort;
  parentPort.on("message", handleMsg);
}
`;

function epochBytesToHex(epoch: Uint8Array): string {
  let s = "";
  for (let i = 0; i < 4; i++) s += epoch[i].toString(16).padStart(2, "0");
  return s;
}

async function importNonExtractableAesKey(
  rawBytes: Uint8Array,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const copy = new Uint8Array(rawBytes);
  rawBytes.fill(0);
  try {
    return await globalThis.crypto.subtle.importKey(
      "raw",
      copy,
      { name: "AES-GCM" },
      false,
      [usage],
    );
  } finally {
    copy.fill(0);
  }
}

export class MediaTransformController {
  private worker: WorkerLike;
  private readonly outboundKeys = new Map<number, { epoch: MediaEpochKey; step: number; maxGen: number }>();
  private readonly senderQueues = new Map<number, Promise<void>>();
  private readonly receiverQueues = new Map<string, Promise<void>>();
  private readonly peerEpochs = new Map<string, Map<string, MediaEpochKey>>();
  private readonly peerActiveEpoch = new Map<string, string>();
  private readonly peerRemovalSeq = new Map<string, number>();
  private readonly activeSlots = new Set<number>([0, 1, 2]);
  private readonly pendingTestFrames = new Map<
    number,
    { resolve: (res: Uint8Array | null) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private nextTestReqId = 1;
  private closed = false;
  private readonly onReady: Promise<void>;

  private constructor(worker: WorkerLike) {
    this.worker = worker;
    this.onReady = Promise.resolve();
  }

  static isSupported(): boolean {
    if (
      typeof (globalThis as unknown as { RTCRtpScriptTransform?: unknown }).RTCRtpScriptTransform ===
      "function"
    ) {
      return true;
    }
    const senderCtor = (globalThis as unknown as { RTCRtpSender?: { prototype?: Record<string, unknown> } }).RTCRtpSender;
    return typeof senderCtor?.prototype?.["createEncodedStreams"] === "function";
  }

  private enqueueSenderOp(slot: number, fn: () => Promise<void>): Promise<void> {
    const prev = this.senderQueues.get(slot) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.senderQueues.set(
      slot,
      next.catch(() => {}),
    );
    return next;
  }

  static async create(_opts?: MediaTransformOptions): Promise<MediaTransformController> {
    let worker: WorkerLike;
    if (typeof globalThis.Worker === "function" && typeof globalThis.Blob === "function") {
      const blob = new globalThis.Blob([WORKER_SCRIPT], { type: "text/javascript" });
      const url = globalThis.URL.createObjectURL(blob);
      try {
        worker = new globalThis.Worker(url) as unknown as WorkerLike;
      } finally {
        globalThis.URL.revokeObjectURL(url);
      }
    } else {
      const wt = await import("node:worker_threads");
      const nw = new wt.Worker(WORKER_SCRIPT, { eval: true });
      worker = nw as unknown as WorkerLike;
    }

    const ctrl = new MediaTransformController(worker);
    const onWorkerMsg = (msg: unknown) => {
      void ctrl.handleWorkerMessage(msg);
    };
    if (typeof worker.addListener === "function") {
      worker.addListener("message", onWorkerMsg);
    } else {
      worker.onmessage = (ev) => onWorkerMsg(ev.data);
    }
    await ctrl.onReady;
    return ctrl;
  }

  private async handleWorkerMessage(raw: unknown): Promise<void> {
    if (this.closed || !raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    if (msg["op"] === "need_decrypt_keys") {
      const reqId = Number(msg["reqId"]);
      const peerId = String(msg["peerId"]);
      const epochHex = String(msg["epochHex"]);
      const fromStep = Number(msg["fromStep"]);
      const toStep = Number(msg["toStep"]);
      const slot = Number(msg["slot"]);
      const ek = this.peerEpochs.get(peerId)?.get(epochHex);
      if (
        !ek ||
        !Number.isInteger(fromStep) ||
        !Number.isInteger(toStep) ||
        fromStep < 0 ||
        toStep < fromStep ||
        toStep - fromStep >= MAX_RETAINED_MEDIA_STEPS ||
        toStep > MAX_MEDIA_RATCHET_STEP
      ) {
        this.worker.postMessage({ op: "decrypt_keys_reply", reqId, ok: false });
        return;
      }
      try {
        const keys: Array<{ step: number; key: CryptoKey; salt: Uint8Array }> = [];
        for (let st = fromStep; st <= toStep; st++) {
          const d = ek.deriveStepKey(st, slot);
          const key = await importNonExtractableAesKey(d.key, "decrypt");
          keys.push({ step: st, key, salt: d.salt });
        }
        this.worker.postMessage({
          op: "decrypt_keys_reply",
          reqId,
          ok: true,
          epochHex,
          keys,
        });
      } catch {
        this.worker.postMessage({ op: "decrypt_keys_reply", reqId, ok: false });
      }
    } else if (msg["op"] === "need_ratchet") {
      const slot = Number(msg["streamSlot"]);
      const nextStep = Number(msg["nextStep"]);
      const entry = this.outboundKeys.get(slot);
      if (!entry || this.closed) return;
      try {
        const d = entry.epoch.deriveStepKey(nextStep, slot);
        const key = await importNonExtractableAesKey(d.key, "encrypt");
        entry.step = nextStep;
        this.worker.postMessage({
          op: "set_sender_key",
          streamSlot: slot,
          kidHex: d.kidHex,
          key,
          salt: d.salt,
          epochHex: epochBytesToHex(entry.epoch.epoch()),
          gen: entry.epoch.gen(),
          step: nextStep,
        });
      } catch {}
    } else if (msg["op"] === "test_frame_result") {
      const reqId = Number(msg["reqId"]);
      const pending = this.pendingTestFrames.get(reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingTestFrames.delete(reqId);
      pending.resolve(
        msg["ok"] && Array.isArray(msg["data"]) ? new Uint8Array(msg["data"] as number[]) : null,
      );
    }
  }

  hasSenderSlot(streamSlot: number): boolean {
    const e = this.outboundKeys.get(streamSlot);
    return Boolean(e && e.step >= 0 && !this.closed);
  }

  setSenderEpoch(streamSlot: number, epochKey: MediaEpochKey): Promise<void> {
    return this.enqueueSenderOp(streamSlot, async () => {
      if (this.closed) {
        epochKey.dispose();
        throw new Error("MediaTransformController closed");
      }
      this.activeSlots.add(streamSlot);
      const prev = this.outboundKeys.get(streamSlot);
      const nextGen = epochKey.gen();
      if (prev && nextGen <= prev.maxGen) {
        if (prev.epoch !== epochKey) {
          epochKey.dispose();
        }
        return;
      }
      const d = epochKey.deriveStepKey(0, streamSlot);
      const key = await importNonExtractableAesKey(d.key, "encrypt");
      if (this.closed) {
        epochKey.dispose();
        return;
      }
      if (prev && prev.epoch !== epochKey) {
        prev.epoch.dispose();
      }
      this.outboundKeys.set(streamSlot, { epoch: epochKey, step: 0, maxGen: nextGen });
      this.worker.postMessage({
        op: "set_sender_key",
        streamSlot,
        kidHex: d.kidHex,
        key,
        salt: d.salt,
        epochHex: epochBytesToHex(epochKey.epoch()),
        gen: nextGen,
        step: 0,
      });
    });
  }

  ratchetSender(streamSlot: number): Promise<void> {
    return this.enqueueSenderOp(streamSlot, async () => {
      this.ensureOpen();
      const entry = this.outboundKeys.get(streamSlot);
      if (!entry) throw new Error(`no outbound media key for slot ${streamSlot}`);
      const nextStep = entry.step + 1;
      const d = entry.epoch.deriveStepKey(nextStep, streamSlot);
      const key = await importNonExtractableAesKey(d.key, "encrypt");
      if (this.closed) return;
      entry.step = nextStep;
      this.worker.postMessage({
        op: "set_sender_key",
        streamSlot,
        kidHex: d.kidHex,
        key,
        salt: d.salt,
        epochHex: epochBytesToHex(entry.epoch.epoch()),
        gen: entry.epoch.gen(),
        step: nextStep,
      });
    });
  }

  clearSender(streamSlot: number): void {
    const prev = this.outboundKeys.get(streamSlot);
    if (prev) {
      prev.epoch.dispose();
      this.outboundKeys.delete(streamSlot);
    }
    if (!this.closed) {
      this.worker.postMessage({ op: "clear_sender", streamSlot });
    }
  }

  private enqueueReceiverOp(peerId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.receiverQueues.get(peerId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.receiverQueues.set(
      peerId,
      next.catch(() => {}),
    );
    return next;
  }

  setReceiverEpoch(
    peerId: string,
    epochKey: MediaEpochKey,
    purgePrior = false,
    nowMs = Date.now(),
  ): Promise<void> {
    const startSeq = this.peerRemovalSeq.get(peerId) ?? 0;
    if (purgePrior && !this.closed) {
      this.purgePeerPrior(peerId);
    }
    return this.enqueueReceiverOp(peerId, async () => {
      if (this.closed || (this.peerRemovalSeq.get(peerId) ?? 0) !== startSeq) {
        epochKey.dispose();
        return;
      }
      const epochHex = epochBytesToHex(epochKey.epoch());
      let map = this.peerEpochs.get(peerId);
      if (!map) {
        map = new Map();
        this.peerEpochs.set(peerId, map);
      }
      const existing = map.get(epochHex);
      if (existing && existing !== epochKey) {
        existing.dispose();
      }
      // Keep at most 2 epoch handles (active + prior).
      if (purgePrior) {
        for (const old of map.values()) {
          if (old !== epochKey) old.dispose();
        }
        map.clear();
      } else if (map.size >= 2) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined && oldestKey !== epochHex) {
          map.get(oldestKey)?.dispose();
          map.delete(oldestKey);
        }
      }
      map.set(epochHex, epochKey);
      this.peerActiveEpoch.set(peerId, epochHex);

      const initialSlots: Array<{ slot: number; key: CryptoKey; salt: Uint8Array }> = [];
      for (const slot of this.activeSlots) {
        const d = epochKey.deriveStepKey(0, slot);
        const key = await importNonExtractableAesKey(d.key, "decrypt");
        initialSlots.push({ slot, key, salt: d.salt });
      }
      if (this.closed || (this.peerRemovalSeq.get(peerId) ?? 0) !== startSeq) {
        const curMap = this.peerEpochs.get(peerId);
        if (curMap?.get(epochHex) === epochKey) {
          curMap.delete(epochHex);
        }
        epochKey.dispose();
        return;
      }
      this.worker.postMessage({
        op: "set_receiver_epoch",
        peerId,
        epochHex,
        gen: epochKey.gen(),
        purgePrior,
        nowMs,
        initialSlots,
      });
    });
  }

  purgePeerPrior(peerId: string): void {
    const active = this.peerActiveEpoch.get(peerId);
    const map = this.peerEpochs.get(peerId);
    if (map) {
      for (const [k, ek] of Array.from(map.entries())) {
        if (k !== active) {
          ek.dispose();
          map.delete(k);
        }
      }
    }
    if (!this.closed) {
      this.worker.postMessage({ op: "purge_prior", peerId });
    }
  }

  purgeAllPriors(): void {
    for (const pid of Array.from(this.peerEpochs.keys())) {
      this.purgePeerPrior(pid);
    }
    if (!this.closed) {
      this.worker.postMessage({ op: "purge_all_priors" });
    }
  }

  removePeer(peerId: string, purgePrior = true): void {
    this.peerRemovalSeq.set(peerId, (this.peerRemovalSeq.get(peerId) ?? 0) + 1);
    this.peerActiveEpoch.delete(peerId);
    const map = this.peerEpochs.get(peerId);
    if (map) {
      for (const ek of map.values()) ek.dispose();
      this.peerEpochs.delete(peerId);
    }
    if (!this.closed) {
      this.worker.postMessage({ op: "remove_peer", peerId, purgePrior });
    }
  }

  private attachWorkerProxyPipe(
    readable: ReadableStream<EncodedFrameLike>,
    writable: WritableStream<EncodedFrameLike>,
    transformOpts: {
      direction: "encrypt" | "decrypt";
      streamSlot: number;
      peerId?: string;
      unencryptedPrefixBytes: number;
    },
  ): void {
    const ctrl = this;
    const ts = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
      async transform(frame, controller) {
        if (ctrl.closed) return;
        const out = await ctrl.processFrameInWorker(
          transformOpts.direction,
          new Uint8Array(frame.data),
          {
            streamSlot: transformOpts.streamSlot,
            peerId: transformOpts.peerId,
            unencryptedPrefixBytes: transformOpts.unencryptedPrefixBytes,
          },
        );
        if (out !== null) {
          const ab = new ArrayBuffer(out.byteLength);
          new Uint8Array(ab).set(out);
          frame.data = ab;
          controller.enqueue(frame);
        }
      },
    });
    readable.pipeThrough(ts).pipeTo(writable).catch(() => {});
  }

  attachSenderTransform(sender: RtcSenderLike, opts: AttachTransformOptions): void {
    this.ensureOpen();
    const transformOpts = {
      direction: "encrypt" as const,
      streamSlot: opts.streamSlot,
      unencryptedPrefixBytes: opts.unencryptedPrefixBytes ?? 0,
    };
    const ScriptTransform = (globalThis as unknown as {
      RTCRtpScriptTransform?: new (w: unknown, o: unknown) => unknown;
    }).RTCRtpScriptTransform;
    if (typeof ScriptTransform === "function") {
      sender.transform = new ScriptTransform(this.worker, transformOpts);
      return;
    }
    if (typeof sender.createEncodedStreams === "function") {
      const streams = sender.createEncodedStreams();
      try {
        this.worker.postMessage(
          {
            op: "attach_streams",
            readable: streams.readable,
            writable: streams.writable,
            options: transformOpts,
          },
          [streams.readable as unknown as Transferable, streams.writable as unknown as Transferable],
        );
      } catch {
        this.attachWorkerProxyPipe(streams.readable, streams.writable, transformOpts);
      }
      return;
    }
    throw new Error("WebRTC Encoded Transform is not supported");
  }

  attachReceiverTransform(
    receiver: RtcReceiverLike,
    peerId: string,
    opts: AttachTransformOptions,
  ): void {
    this.ensureOpen();
    const transformOpts = {
      direction: "decrypt" as const,
      peerId,
      streamSlot: opts.streamSlot,
      unencryptedPrefixBytes: opts.unencryptedPrefixBytes ?? 0,
    };
    const ScriptTransform = (globalThis as unknown as {
      RTCRtpScriptTransform?: new (w: unknown, o: unknown) => unknown;
    }).RTCRtpScriptTransform;
    if (typeof ScriptTransform === "function") {
      receiver.transform = new ScriptTransform(this.worker, transformOpts);
      return;
    }
    if (typeof receiver.createEncodedStreams === "function") {
      const streams = receiver.createEncodedStreams();
      try {
        this.worker.postMessage(
          {
            op: "attach_streams",
            readable: streams.readable,
            writable: streams.writable,
            options: transformOpts,
          },
          [streams.readable as unknown as Transferable, streams.writable as unknown as Transferable],
        );
      } catch {
        this.attachWorkerProxyPipe(streams.readable, streams.writable, transformOpts);
      }
      return;
    }
    throw new Error("WebRTC Encoded Transform is not supported");
  }

  /** Round-trips a single frame directly through the Worker for verification tests. */
  async processFrameInWorker(
    direction: "encrypt" | "decrypt",
    data: Uint8Array,
    opts: {
      streamSlot?: number;
      peerId?: string;
      unencryptedPrefixBytes?: number;
      metadata?: Uint8Array;
      nowMs?: number;
    } = {},
  ): Promise<Uint8Array | null> {
    this.ensureOpen();
    const reqId = this.nextTestReqId++;
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingTestFrames.delete(reqId);
        resolve(null);
      }, 3000);
      this.pendingTestFrames.set(reqId, { resolve, timer });
      this.worker.postMessage({
        op: "process_test_frame",
        reqId,
        direction,
        data: buf,
        streamSlot: opts.streamSlot ?? 0,
        peerId: opts.peerId ?? "",
        unencryptedPrefixBytes: opts.unencryptedPrefixBytes ?? 0,
        meta: opts.metadata ? Array.from(opts.metadata) : undefined,
        nowMs: opts.nowMs ?? Date.now(),
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.outboundKeys.values()) {
      entry.epoch.dispose();
    }
    this.outboundKeys.clear();
    for (const map of this.peerEpochs.values()) {
      for (const ek of map.values()) ek.dispose();
    }
    this.peerEpochs.clear();
    for (const p of this.pendingTestFrames.values()) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pendingTestFrames.clear();
    try {
      this.worker.postMessage({ op: "close" });
    } catch {}
    try {
      void this.worker.terminate();
    } catch {}
  }

  toString(): string {
    return "MediaTransformController(<redacted>)";
  }

  toJSON(): string {
    return "MediaTransformController(<redacted>)";
  }

  [INSPECT](): string {
    return "MediaTransformController(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error("MediaTransformController closed");
    }
  }
}

// ---------------------------------------------------------------------------
// RoomMediaSession (trusted_direct ICE/SDP firewall + E2E transform wiring)
// ---------------------------------------------------------------------------

export interface MediaPeerConnectionLike {
  readonly signalingState?: string;
  onicecandidate: ((ev: { candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null;
  ontrack: ((ev: { track: unknown; receiver: RtcReceiverLike; transceiver?: { mid?: string | null } }) => void) | null;
  addTrack(track: unknown): RtcSenderLike;
  removeTrack?(sender: RtcSenderLike): void;
  getTransceivers?(): Array<{ mid?: string | null; sender?: RtcSenderLike }>;
  createOffer(): Promise<{ type: "offer"; sdp?: string }>;
  createAnswer(): Promise<{ type: "answer"; sdp?: string }>;
  setLocalDescription(desc?: { type: "offer" | "answer" | "rollback"; sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { type: "offer" | "answer"; sdp?: string }): Promise<void>;
  addIceCandidate(cand: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | undefined): Promise<void>;
  close(): void;
}

export type MediaPeerConnectionFactory = (opts: {
  peerId: string;
  iceServers: RTCIceServer[];
  iceTransportPolicy: "relay" | "all";
  encodedInsertableStreams: boolean;
}) => MediaPeerConnectionLike;

export type RoomMediaEvent =
  | { type: "track"; peerId: string; track: unknown; streamSlot?: number }
  | { type: "policy_refused"; peerId: string; reason: string }
  | { type: "peer_closed"; peerId: string }
  | { type: "epoch_updated"; peerId: string; gen: number; purgePrior: boolean }
  | { type: "signal_error"; peerId: string; reason: string };

export interface RoomMediaSessionOptions {
  iceServers?: RTCIceServer[];
  pcFactory?: MediaPeerConnectionFactory;
  slots?: number[];
}

interface TrackSpec {
  slot: number;
  prefix: number;
  mid?: string;
}

interface MediaPeerEntry {
  pc: MediaPeerConnectionLike;
  relayOnly: boolean;
  makingOffer: boolean;
  remoteTracks: TrackSpec[];
  remoteTracksByMid: Map<string, TrackSpec>;
  senderBySlot: Map<number, RtcSenderLike>;
  rxTrackCount: number;
}

function defaultMediaPcFactory(): MediaPeerConnectionFactory {
  return ({ iceServers, iceTransportPolicy, encodedInsertableStreams }) => {
    const cfg: Record<string, unknown> = {
      iceServers,
      iceTransportPolicy,
    };
    if (encodedInsertableStreams) {
      cfg["encodedInsertableStreams"] = true;
    }
    return new globalThis.RTCPeerConnection(
      cfg as RTCConfiguration,
    ) as unknown as MediaPeerConnectionLike;
  };
}

function parseTrackSpecs(raw: unknown): TrackSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: TrackSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const slot = Number(o["slot"]);
    const prefix = Number(o["prefix"]);
    if (
      Number.isInteger(slot) &&
      slot >= 0 &&
      slot <= 255 &&
      Number.isInteger(prefix) &&
      prefix >= 0 &&
      prefix <= MAX_UNENCRYPTED_PREFIX_BYTES
    ) {
      const mid = typeof o["mid"] === "string" && o["mid"].length <= 64 ? o["mid"] : undefined;
      out.push(mid !== undefined ? { slot, prefix, mid } : { slot, prefix });
    }
  }
  return out.slice(0, MAX_ACTIVE_STREAM_SLOTS);
}

export class RoomMediaSession {
  readonly room: Room;
  readonly transforms: MediaTransformController;
  private readonly selfPeerId: string;
  private readonly iceServers: RTCIceServer[];
  private readonly pcFactory: MediaPeerConnectionFactory;
  private readonly slots: number[];
  private readonly pcs = new Map<string, MediaPeerEntry>();
  private readonly peerQueues = new Map<string, Promise<void>>();
  private readonly localTracks = new Map<number, { track: unknown; prefixBytes: number }>();
  private readonly listeners = new Set<(ev: RoomMediaEvent) => void>();
  private readonly unsub: () => void;
  private closed = false;

  private constructor(
    room: Room,
    transforms: MediaTransformController,
    opts: RoomMediaSessionOptions,
  ) {
    this.room = room;
    this.transforms = transforms;
    this.selfPeerId = room.peerId;
    this.iceServers = opts.iceServers ?? [];
    this.pcFactory = opts.pcFactory ?? defaultMediaPcFactory();
    this.slots = opts.slots ?? [0, 1, 2];
    this.unsub = this.room.on((ev) => {
      void this.onRoomEvent(ev).catch(() => {});
    });
  }

  static async create(room: Room, opts: RoomMediaSessionOptions = {}): Promise<RoomMediaSession> {
    if (!opts.pcFactory && !MediaTransformController.isSupported()) {
      throw new Error("WebRTC Encoded Transform API is unavailable; refusing unencrypted media");
    }
    room._attachMediaSession();
    let transforms: MediaTransformController | null = null;
    let session: RoomMediaSession | null = null;
    try {
      transforms = await MediaTransformController.create();
      session = new RoomMediaSession(room, transforms, opts);
      room.enableMedia(true);
      await session.syncLocalKeys();
      for (const pid of room.verifiedPeers()) {
        await session.syncPeerKeys(pid, false);
      }
      return session;
    } catch (err) {
      if (session) {
        session.close();
      } else {
        transforms?.close();
        room._detachMediaSession();
      }
      throw err;
    }
  }

  on(listener: (ev: RoomMediaEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(ev: RoomMediaEvent): void {
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {}
    }
  }

  private enqueuePeerOp(peerId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.peerQueues.get(peerId) ?? Promise.resolve();
    const next = prev
      .then(fn, fn)
      .catch((err) => {
        if (!this.closed) {
          this.emit({
            type: "signal_error",
            peerId,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      });
    this.peerQueues.set(peerId, next);
    return next;
  }

  private activeSenderSlots(): number[] {
    const out = new Set<number>(this.slots);
    for (const slot of this.localTracks.keys()) {
      out.add(slot);
    }
    return Array.from(out).sort((a, b) => a - b);
  }

  private localTrackSpecs(entry?: MediaPeerEntry): TrackSpec[] {
    const transceivers = entry?.pc.getTransceivers?.() ?? [];
    return Array.from(this.localTracks.entries()).map(([slot, info]) => {
      const sender = entry?.senderBySlot.get(slot);
      let mid: string | undefined;
      if (sender) {
        const match = transceivers.find((t) => t.sender === sender);
        if (typeof match?.mid === "string" && match.mid.length <= 64) {
          mid = match.mid;
        }
      }
      return mid !== undefined ? { slot, prefix: info.prefixBytes, mid } : { slot, prefix: info.prefixBytes };
    });
  }

  private async syncLocalKeys(): Promise<void> {
    if (this.closed) return;
    const allSlots = this.activeSenderSlots();
    try {
      for (const slot of allSlots) {
        const key = this.room.outboundMediaKey();
        await this.transforms.setSenderEpoch(slot, key);
      }
    } catch {
      for (const slot of allSlots) {
        this.transforms.clearSender(slot);
      }
      this.close();
      throw new Error("failed to synchronize outbound media keys");
    }
  }

  private async syncPeerKeys(peerId: string, purgePrior: boolean): Promise<void> {
    if (this.closed) return;
    const key = this.room.inboundMediaKey(peerId);
    if (key) {
      await this.transforms.setReceiverEpoch(peerId, key, purgePrior);
    }
  }

  private closePeer(peerId: string): void {
    const entry = this.pcs.get(peerId);
    if (entry) {
      this.pcs.delete(peerId);
      try {
        entry.pc.close();
      } catch {}
      this.emit({ type: "peer_closed", peerId });
    }
  }

  private ensurePeerConnection(peerId: string): MediaPeerEntry | null {
    const policy = this.room.peerMediaRtcPolicy(peerId);
    if (!policy.allowed) {
      this.closePeer(peerId);
      this.emit({ type: "policy_refused", peerId, reason: "media_rtc_disallowed" });
      return null;
    }
    const existing = this.pcs.get(peerId);
    if (existing) {
      if (existing.relayOnly === policy.relayOnly) return existing;
      this.closePeer(peerId);
    }
    const hasScriptTransform =
      typeof (globalThis as unknown as { RTCRtpScriptTransform?: unknown }).RTCRtpScriptTransform ===
      "function";
    const pc = this.pcFactory({
      peerId,
      iceServers: this.iceServers,
      iceTransportPolicy: policy.relayOnly ? "relay" : "all",
      encodedInsertableStreams: !hasScriptTransform,
    });
    const rec: MediaPeerEntry = {
      pc,
      relayOnly: policy.relayOnly,
      makingOffer: false,
      remoteTracks: [],
      remoteTracksByMid: new Map(),
      senderBySlot: new Map(),
      rxTrackCount: 0,
    };
    pc.onicecandidate = (ev) => {
      if (this.closed) return;
      const allowDirect = !rec.relayOnly;
      const cand = ev.candidate ? scrubIceCandidate(ev.candidate.candidate, allowDirect) : null;
      if (ev.candidate && cand === null) return;
      try {
        this.room.sendMediaSignal(peerId, {
          kind: "ice",
          candidate: cand,
          sdpMid: ev.candidate?.sdpMid ?? null,
          sdpMLineIndex: ev.candidate?.sdpMLineIndex ?? null,
        });
      } catch {}
    };
    pc.ontrack = (ev) => {
      if (this.closed) return;
      const mid = typeof ev.transceiver?.mid === "string" ? ev.transceiver.mid : undefined;
      const spec =
        (mid !== undefined ? rec.remoteTracksByMid.get(mid) : undefined) ??
        rec.remoteTracks[rec.rxTrackCount++] ?? {
          slot: this.slots[0] ?? 0,
          prefix: 0,
        };
      try {
        this.transforms.attachReceiverTransform(ev.receiver, peerId, {
          streamSlot: spec.slot,
          unencryptedPrefixBytes: spec.prefix,
        });
        this.emit({ type: "track", peerId, track: ev.track, streamSlot: spec.slot });
      } catch {
        this.closePeer(peerId);
      }
    };
    try {
      for (const [slot, info] of this.localTracks) {
        const sender = pc.addTrack(info.track);
        rec.senderBySlot.set(slot, sender);
        try {
          this.transforms.attachSenderTransform(sender, {
            streamSlot: slot,
            unencryptedPrefixBytes: info.prefixBytes,
          });
        } catch (err) {
          rec.senderBySlot.delete(slot);
          try {
            pc.removeTrack?.(sender);
          } catch {}
          throw err;
        }
      }
    } catch (err) {
      try {
        pc.close();
      } catch {}
      throw err;
    }
    this.pcs.set(peerId, rec);
    return rec;
  }

  async addLocalTrack(track: unknown, streamSlot = 0, unencryptedPrefixBytes = 0): Promise<void> {
    if (this.closed) throw new Error("RoomMediaSession closed");
    if (
      !Number.isInteger(unencryptedPrefixBytes) ||
      unencryptedPrefixBytes < 0 ||
      unencryptedPrefixBytes > MAX_UNENCRYPTED_PREFIX_BYTES
    ) {
      throw new Error("invalid unencryptedPrefixBytes");
    }
    this.localTracks.set(streamSlot, { track, prefixBytes: unencryptedPrefixBytes });
    if (!this.transforms.hasSenderSlot(streamSlot)) {
      await this.transforms.setSenderEpoch(streamSlot, this.room.outboundMediaKey());
    }
    for (const [pid, entry] of Array.from(this.pcs.entries())) {
      const sender = entry.pc.addTrack(track);
      entry.senderBySlot.set(streamSlot, sender);
      try {
        this.transforms.attachSenderTransform(sender, {
          streamSlot,
          unencryptedPrefixBytes,
        });
      } catch (err) {
        entry.senderBySlot.delete(streamSlot);
        try {
          entry.pc.removeTrack?.(sender);
        } catch {}
        this.closePeer(pid);
        throw err;
      }
      await this.enqueuePeerOp(pid, () => this.sendOffer(pid, entry));
    }
  }

  async connectPeer(peerId: string): Promise<boolean> {
    if (this.closed) return false;
    let ok = false;
    await this.enqueuePeerOp(peerId, async () => {
      if (this.closed) return;
      const entry = this.ensurePeerConnection(peerId);
      if (!entry) return;
      await this.sendOffer(peerId, entry);
      ok = true;
    });
    return ok;
  }

  private async sendOffer(peerId: string, entry: MediaPeerEntry): Promise<void> {
    if (this.closed) return;
    entry.makingOffer = true;
    try {
      const offer = await entry.pc.createOffer();
      if (this.closed) return;
      if (entry.pc.signalingState !== undefined && entry.pc.signalingState !== "stable") {
        return;
      }
      await entry.pc.setLocalDescription(offer);
      if (this.closed || !offer.sdp) return;
      const clean = sanitizeAndValidateSdp(offer.sdp, !entry.relayOnly);
      if (!clean) return;
      this.room.sendMediaSignal(peerId, {
        kind: "offer",
        sdp: clean,
        tracks: this.localTrackSpecs(entry),
      });
    } finally {
      entry.makingOffer = false;
    }
  }

  private async onRoomEvent(ev: RoomEvent): Promise<void> {
    if (this.closed) return;
    switch (ev.type) {
      case "media_epoch_changed":
        if (ev.peerId === this.selfPeerId) {
          if (ev.purgePrior) {
            this.transforms.purgeAllPriors();
          }
          await this.syncLocalKeys().catch(() => {});
        } else {
          await this.syncPeerKeys(ev.peerId, ev.purgePrior).catch(() => {});
        }
        this.emit({
          type: "epoch_updated",
          peerId: ev.peerId,
          gen: ev.gen,
          purgePrior: ev.purgePrior,
        });
        break;
      case "direct_policy_changed": {
        await this.enqueuePeerOp(ev.peerId, async () => {
          const entry = this.pcs.get(ev.peerId);
          if (entry && !ev.allowDirect && !entry.relayOnly) {
            this.closePeer(ev.peerId);
            const pol = this.room.peerMediaRtcPolicy(ev.peerId);
            if (pol.allowed) {
              const next = this.ensurePeerConnection(ev.peerId);
              if (next) await this.sendOffer(ev.peerId, next);
            }
          }
        });
        break;
      }
      case "identity_revoked":
        if (!this.room.selfDelegationUsable()) {
          this.close();
        }
        break;
      case "peer_left":
        this.closePeer(ev.peerId);
        this.transforms.removePeer(ev.peerId, true);
        break;
      case "self_delegation_invalid":
        this.close();
        break;
      case "ws_closed":
        this.close();
        break;
      case "media_signal": {
        const peerId = ev.from;
        const msg = ev.payload;
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) break;
        const kind = msg["kind"];
        await this.enqueuePeerOp(peerId, async () => {
          if (this.closed) return;
          if (kind === "offer" && typeof msg["sdp"] === "string") {
            const entry = this.ensurePeerConnection(peerId);
            if (!entry) return;
            const polite = this.selfPeerId > peerId;
            const offerCollision =
              entry.makingOffer ||
              (entry.pc.signalingState !== undefined && entry.pc.signalingState !== "stable");
            if (offerCollision && !polite) return;
            const clean = sanitizeAndValidateSdp(msg["sdp"], !entry.relayOnly);
            if (!clean) return;
            if (
              offerCollision &&
              polite &&
              entry.pc.signalingState !== undefined &&
              entry.pc.signalingState !== "stable"
            ) {
              try {
                await entry.pc.setLocalDescription({ type: "rollback" });
              } catch {}
            }
            if (this.closed) return;
            const parsed = parseTrackSpecs(msg["tracks"]);
            entry.remoteTracks = parsed;
            for (const spec of parsed) {
              if (spec.mid !== undefined) {
                entry.remoteTracksByMid.set(spec.mid, spec);
                while (entry.remoteTracksByMid.size > 32) {
                  const oldest = entry.remoteTracksByMid.keys().next().value;
                  if (oldest === undefined) break;
                  entry.remoteTracksByMid.delete(oldest);
                }
              }
            }
            entry.rxTrackCount = 0;
            await entry.pc.setRemoteDescription({ type: "offer", sdp: clean });
            if (this.closed) return;
            const ans = await entry.pc.createAnswer();
            if (this.closed) return;
            await entry.pc.setLocalDescription(ans);
            if (this.closed || !ans.sdp) return;
            const cleanAns = sanitizeAndValidateSdp(ans.sdp, !entry.relayOnly);
            if (!cleanAns) return;
            this.room.sendMediaSignal(peerId, {
              kind: "answer",
              sdp: cleanAns,
              tracks: this.localTrackSpecs(entry),
            });
          } else if (kind === "answer" && typeof msg["sdp"] === "string") {
            const entry = this.pcs.get(peerId);
            if (!entry) return;
            const clean = sanitizeAndValidateSdp(msg["sdp"], !entry.relayOnly);
            if (!clean) return;
            const parsed = parseTrackSpecs(msg["tracks"]);
            entry.remoteTracks = parsed;
            for (const spec of parsed) {
              if (spec.mid !== undefined) {
                entry.remoteTracksByMid.set(spec.mid, spec);
                while (entry.remoteTracksByMid.size > 32) {
                  const oldest = entry.remoteTracksByMid.keys().next().value;
                  if (oldest === undefined) break;
                  entry.remoteTracksByMid.delete(oldest);
                }
              }
            }
            entry.rxTrackCount = 0;
            await entry.pc.setRemoteDescription({ type: "answer", sdp: clean });
          } else if (kind === "ice") {
            const entry = this.pcs.get(peerId);
            if (!entry) return;
            if (msg["candidate"] === null) {
              await entry.pc.addIceCandidate(undefined);
            } else if (typeof msg["candidate"] === "string") {
              const clean = scrubIceCandidate(msg["candidate"], !entry.relayOnly);
              if (!clean) return;
              await entry.pc.addIceCandidate({
                candidate: clean,
                sdpMid: typeof msg["sdpMid"] === "string" ? msg["sdpMid"] : null,
                sdpMLineIndex:
                  typeof msg["sdpMLineIndex"] === "number" ? msg["sdpMLineIndex"] : null,
              });
            }
          }
        });
        break;
      }
      default:
        break;
    }
  }

  peerSafetyNumber(peerId: string): string[] | null {
    return this.room.peerSafetyNumber(peerId);
  }

  mediaSafetyNumber(): string[] | null {
    return this.room.mediaSafetyNumber();
  }

  async ratchetOutbound(): Promise<void> {
    if (this.closed) return;
    for (const slot of this.activeSenderSlots()) {
      await this.transforms.ratchetSender(slot);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsub();
    for (const pid of Array.from(this.pcs.keys())) {
      this.closePeer(pid);
    }
    this.peerQueues.clear();
    this.transforms.close();
    this.room._detachMediaSession();
  }
}
