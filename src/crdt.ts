import type { MailboxClient } from "./mailbox.js";
import type { Room } from "./room.js";
import type { RoomEvent } from "./types.js";
import { getWasm } from "./wasm.js";

/** 4-byte ASCII subprotocol magic `"AP2C"` identifying CRDT sync frames. */
export const AP2C_MAGIC = new Uint8Array([0x41, 0x50, 0x32, 0x43]);
export const AP2C_VERSION = 0x01;

const FLAG_HAS_TARGET_PEER = 0x01;
const MIN_HEADER_LEN = 10;
const SEGMENT_HEADER_LEN = 12;
const DEFAULT_MAX_INLINE_BYTES = 45_056;
const DEFAULT_COMPACT_EVERY_UPDATES = 32;
const DEFAULT_MAX_SNAPSHOT_SEGMENTS = 16;
const DEFAULT_BATCH_INTERVAL_MS = 300;
const DEFAULT_MAX_CONCURRENT_SNAPSHOTS = 8;
const DEFAULT_SNAPSHOT_TTL_MS = 300_000;
const DEFAULT_MAX_SEEN_DIGESTS = 4096;
const DEFAULT_MAX_PENDING_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_BLOB_BYTES = 16 * 1024 * 1024;
const DEFAULT_BLOB_FETCH_TIMEOUT_MS = 30_000;
const MAX_AWARENESS_CLIENTS_PER_FRAME = 64;
const MAX_AWARENESS_CLIENTS_PER_PEER = 64;
const SYNC_STEP1_COOLDOWN_MS = 500;
const MAX_DOC_ID_BYTES = 255;

export type Ap2cEngine = "yjs" | "automerge" | "custom";

export type Ap2cKind =
  | "sync_step1"
  | "sync_step2"
  | "live_update"
  | "awareness"
  | "mailbox_delta"
  | "mailbox_snapshot_inline"
  | "mailbox_snapshot_segment"
  | "mailbox_snapshot_blob_ref";

const ENGINE_TO_BYTE: Record<Ap2cEngine, number> = {
  yjs: 0x01,
  automerge: 0x02,
  custom: 0x03,
};

const BYTE_TO_ENGINE: Record<number, Ap2cEngine | undefined> = {
  0x01: "yjs",
  0x02: "automerge",
  0x03: "custom",
};

const KIND_TO_BYTE: Record<Ap2cKind, number> = {
  sync_step1: 0x01,
  sync_step2: 0x02,
  live_update: 0x03,
  awareness: 0x04,
  mailbox_delta: 0x10,
  mailbox_snapshot_inline: 0x11,
  mailbox_snapshot_segment: 0x12,
  mailbox_snapshot_blob_ref: 0x13,
};

const BYTE_TO_KIND: Record<number, Ap2cKind | undefined> = {
  0x01: "sync_step1",
  0x02: "sync_step2",
  0x03: "live_update",
  0x04: "awareness",
  0x10: "mailbox_delta",
  0x11: "mailbox_snapshot_inline",
  0x12: "mailbox_snapshot_segment",
  0x13: "mailbox_snapshot_blob_ref",
};

export interface Ap2cFrame {
  engine: Ap2cEngine;
  kind: Ap2cKind;
  docId: string;
  targetPeer?: string;
  body: Uint8Array;
}

export interface Ap2cSegment {
  snapId: Uint8Array;
  segIndex: number;
  segTotal: number;
  data: Uint8Array;
}

/**
 * External content-addressed descriptor carried inside `0x13` frames for
 * offloading compacted snapshots larger than the inline mailbox limit.
 */
export interface BlobDescriptor {
  v: 1;
  cid: string;
  key: string;
  size: number;
  merkle_root: string;
  chunk_size: number;
  url?: string;
}

export interface BlobStoreAdapter {
  put(data: Uint8Array): Promise<BlobDescriptor>;
  get(desc: BlobDescriptor): Promise<Uint8Array>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

// Pure-TS FIPS 180-4 SHA-256 for browser & Node compatibility without node:crypto.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const padLen = (64 - ((data.length + 9) % 64)) % 64;
  const buf = new Uint8Array(data.length + 9 + padLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const dv = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  dv.setUint32(buf.length - 8, hi, false);
  dv.setUint32(buf.length - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false);
  odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false);
  odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false);
  odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false);
  odv.setUint32(28, h7, false);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes16(hex: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error("invalid targetPeer: expected 32 lowercase hex characters");
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function b64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function base64UrlNoPad(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64url");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validateBlobUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > 512) return false;
  return getWasm().validate_blob_url(raw);
}

function parseBlobDescriptor(body: Uint8Array, maxBytes = DEFAULT_MAX_BLOB_BYTES): BlobDescriptor | null {
  try {
    const raw = JSON.parse(textDecoder.decode(body)) as Record<string, unknown>;
    if (
      !raw ||
      raw.v !== 1 ||
      typeof raw.cid !== "string" ||
      raw.cid.length === 0 ||
      raw.cid.length > 256 ||
      typeof raw.key !== "string" ||
      raw.key.length === 0 ||
      raw.key.length > 256 ||
      typeof raw.size !== "number" ||
      !Number.isSafeInteger(raw.size) ||
      raw.size <= 0 ||
      raw.size > maxBytes ||
      typeof raw.merkle_root !== "string" ||
      raw.merkle_root.length === 0 ||
      raw.merkle_root.length > 256 ||
      typeof raw.chunk_size !== "number" ||
      !Number.isSafeInteger(raw.chunk_size) ||
      raw.chunk_size <= 0 ||
      raw.chunk_size > maxBytes
    ) {
      return null;
    }
    const desc: BlobDescriptor = {
      v: 1,
      cid: raw.cid,
      key: raw.key,
      size: raw.size,
      merkle_root: raw.merkle_root,
      chunk_size: raw.chunk_size,
    };
    if (raw.url !== undefined) {
      if (typeof raw.url !== "string" || !validateBlobUrl(raw.url)) {
        return null;
      }
      desc.url = raw.url;
    }
    return desc;
  } catch {
    return null;
  }
}

function verifyBlobBytes(desc: BlobDescriptor, data: Uint8Array): boolean {
  if (data.byteLength !== desc.size) return false;
  if (base64UrlNoPad(sha256(data)) === desc.merkle_root) return true;
  if (desc.cid.startsWith("bafkrei")) {
    try {
      return getWasm().verify_blob_plaintext(JSON.stringify(desc), data);
    } catch {
      return false;
    }
  }
  return false;
}

function blobTransferTimeoutMs(bytes: number): number {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return Math.min(600_000, Math.max(45_000, Math.ceil(n / 1024) * 1000 + 30_000));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("blob fetch timed out")), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// lib0 varuint / byte-slice helpers for filtering y-protocols/awareness updates.
function readVarUint(buf: Uint8Array, pos: { i: number }): number | null {
  let num = 0;
  let mult = 1;
  for (let shift = 0; shift < 53; shift += 7) {
    if (pos.i >= buf.length) return null;
    const b = buf[pos.i++];
    num += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return num;
    mult *= 128;
  }
  return null;
}

function writeVarUint(out: number[], num: number): void {
  let n = Math.floor(num);
  while (n > 0x7f) {
    out.push(0x80 | (n & 0x7f));
    n = Math.floor(n / 128);
  }
  out.push(n & 0x7f);
}

function filterAwarenessUpdate(
  body: Uint8Array,
  from: string,
  localClientId: number,
  clientOwners: Map<number, string>,
  peerClients: Map<string, Set<number>>,
): Uint8Array | null {
  const pos = { i: 0 };
  const count = readVarUint(body, pos);
  if (count === null || count === 0 || count > MAX_AWARENESS_CLIENTS_PER_FRAME) return null;
  let owned = peerClients.get(from);
  if (!owned) {
    owned = new Set<number>();
    peerClients.set(from, owned);
  }
  const kept: Array<{ cid: number; clock: number; stateBytes: Uint8Array }> = [];
  for (let idx = 0; idx < count; idx++) {
    const cid = readVarUint(body, pos);
    const clock = readVarUint(body, pos);
    const slen = readVarUint(body, pos);
    if (cid === null || clock === null || slen === null || pos.i + slen > body.length) {
      return null;
    }
    const stateBytes = body.subarray(pos.i, pos.i + slen);
    pos.i += slen;
    if (cid === localClientId) continue;
    const existingOwner = clientOwners.get(cid);
    if (existingOwner !== undefined && existingOwner !== from) continue;
    if (existingOwner === undefined) {
      if (owned.size >= MAX_AWARENESS_CLIENTS_PER_PEER) continue;
      clientOwners.set(cid, from);
      owned.add(cid);
    }
    kept.push({ cid, clock, stateBytes });
  }
  if (kept.length === 0) return null;
  const out: number[] = [];
  writeVarUint(out, kept.length);
  for (const item of kept) {
    writeVarUint(out, item.cid);
    writeVarUint(out, item.clock);
    writeVarUint(out, item.stateBytes.length);
    for (let j = 0; j < item.stateBytes.length; j++) out.push(item.stateBytes[j]);
  }
  return new Uint8Array(out);
}

export function isAp2cFrame(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === AP2C_MAGIC[0] &&
    bytes[1] === AP2C_MAGIC[1] &&
    bytes[2] === AP2C_MAGIC[2] &&
    bytes[3] === AP2C_MAGIC[3]
  );
}

export function encodeAp2cFrame(frame: Ap2cFrame): Uint8Array {
  const engByte = ENGINE_TO_BYTE[frame.engine];
  const kindByte = KIND_TO_BYTE[frame.kind];
  if (engByte === undefined || kindByte === undefined) {
    throw new Error("invalid AP2C engine or kind");
  }
  const docBytes = textEncoder.encode(frame.docId);
  if (docBytes.length < 1 || docBytes.length > MAX_DOC_ID_BYTES) {
    throw new Error("docId must be 1..=255 UTF-8 bytes");
  }
  const hasTarget = frame.targetPeer !== undefined && frame.targetPeer.length > 0;
  const targetBytes = hasTarget ? hexToBytes16(frame.targetPeer!) : new Uint8Array(0);
  const out = new Uint8Array(MIN_HEADER_LEN + docBytes.length + targetBytes.length + frame.body.length);
  out.set(AP2C_MAGIC, 0);
  out[4] = AP2C_VERSION;
  out[5] = engByte;
  out[6] = kindByte;
  out[7] = hasTarget ? FLAG_HAS_TARGET_PEER : 0;
  out[8] = (docBytes.length >>> 8) & 0xff;
  out[9] = docBytes.length & 0xff;
  out.set(docBytes, 10);
  if (hasTarget) {
    out.set(targetBytes, 10 + docBytes.length);
  }
  out.set(frame.body, 10 + docBytes.length + targetBytes.length);
  return out;
}

export function decodeAp2cFrame(bytes: Uint8Array): Ap2cFrame | null {
  if (bytes.length < MIN_HEADER_LEN || !isAp2cFrame(bytes)) {
    return null;
  }
  if (bytes[4] !== AP2C_VERSION) {
    return null;
  }
  const engine = BYTE_TO_ENGINE[bytes[5]];
  const kind = BYTE_TO_KIND[bytes[6]];
  if (!engine || !kind) {
    return null;
  }
  const flags = bytes[7];
  if ((flags & ~FLAG_HAS_TARGET_PEER) !== 0) {
    return null;
  }
  const hasTarget = (flags & FLAG_HAS_TARGET_PEER) !== 0;
  const docLen = (bytes[8] << 8) | bytes[9];
  if (docLen < 1 || docLen > MAX_DOC_ID_BYTES) {
    return null;
  }
  const docEnd = 10 + docLen;
  if (bytes.length < docEnd) {
    return null;
  }
  let docId: string;
  try {
    docId = textDecoder.decode(bytes.subarray(10, docEnd));
  } catch {
    return null;
  }
  let offset = docEnd;
  let targetPeer: string | undefined;
  if (hasTarget) {
    if (bytes.length < offset + 16) {
      return null;
    }
    targetPeer = bytesToHex(bytes.subarray(offset, offset + 16));
    offset += 16;
  }
  return {
    engine,
    kind,
    docId,
    targetPeer,
    body: bytes.slice(offset),
  };
}

export function encodeSegmentBody(seg: Ap2cSegment): Uint8Array {
  if (seg.snapId.length !== 8) {
    throw new Error("snapId must be 8 bytes");
  }
  if (seg.segTotal < 1 || seg.segTotal > 65_535 || seg.segIndex < 0 || seg.segIndex >= seg.segTotal) {
    throw new Error("invalid segment index/total");
  }
  const out = new Uint8Array(SEGMENT_HEADER_LEN + seg.data.length);
  out.set(seg.snapId, 0);
  out[8] = (seg.segIndex >>> 8) & 0xff;
  out[9] = seg.segIndex & 0xff;
  out[10] = (seg.segTotal >>> 8) & 0xff;
  out[11] = seg.segTotal & 0xff;
  out.set(seg.data, SEGMENT_HEADER_LEN);
  return out;
}

export function decodeSegmentBody(body: Uint8Array, maxSegments = DEFAULT_MAX_SNAPSHOT_SEGMENTS): Ap2cSegment | null {
  if (body.length < SEGMENT_HEADER_LEN) {
    return null;
  }
  const snapId = body.subarray(0, 8);
  const segIndex = (body[8] << 8) | body[9];
  const segTotal = (body[10] << 8) | body[11];
  if (segTotal < 1 || segTotal > maxSegments || segIndex >= segTotal) {
    return null;
  }
  return {
    snapId,
    segIndex,
    segTotal,
    data: body.subarray(SEGMENT_HEADER_LEN),
  };
}

class SeenDigestSet {
  private readonly max: number;
  private readonly set = new Set<string>();
  private readonly order: string[] = [];

  constructor(max = DEFAULT_MAX_SEEN_DIGESTS) {
    this.max = max;
  }

  has(digest: string): boolean {
    return this.set.has(digest);
  }

  add(digest: string): boolean {
    if (this.set.has(digest)) return false;
    this.set.add(digest);
    this.order.push(digest);
    while (this.order.length > this.max) {
      const oldest = this.order.shift()!;
      this.set.delete(oldest);
    }
    return true;
  }
}

interface PendingSnapshot {
  snapId: Uint8Array;
  segTotal: number;
  createdAt: number;
  totalBytes: number;
  parts: Map<number, Uint8Array>;
}

class SnapshotReassembler {
  private readonly maxSegments: number;
  private readonly maxConcurrent: number;
  private readonly ttlMs: number;
  private readonly maxTotalBytes: number;
  private bufferedBytes = 0;
  private readonly pending = new Map<string, PendingSnapshot>();

  constructor(
    maxSegments = DEFAULT_MAX_SNAPSHOT_SEGMENTS,
    maxConcurrent = DEFAULT_MAX_CONCURRENT_SNAPSHOTS,
    ttlMs = DEFAULT_SNAPSHOT_TTL_MS,
    maxTotalBytes = DEFAULT_MAX_PENDING_SNAPSHOT_BYTES,
  ) {
    this.maxSegments = Math.min(maxSegments, 65_535);
    this.maxConcurrent = maxConcurrent;
    this.ttlMs = ttlMs;
    this.maxTotalBytes = maxTotalBytes;
  }

  push(body: Uint8Array, nowMs = Date.now()): Uint8Array | null {
    for (const [id, entry] of this.pending) {
      if (nowMs - entry.createdAt > this.ttlMs) {
        this.bufferedBytes = Math.max(0, this.bufferedBytes - entry.totalBytes);
        this.pending.delete(id);
      }
    }
    const seg = decodeSegmentBody(body, this.maxSegments);
    if (!seg) return null;
    const key = bytesToHex(seg.snapId);
    let entry = this.pending.get(key);
    if (!entry) {
      if (this.pending.size >= this.maxConcurrent) {
        let oldestKey: string | undefined;
        let oldestTs = Infinity;
        for (const [k, v] of this.pending) {
          if (v.createdAt < oldestTs) {
            oldestTs = v.createdAt;
            oldestKey = k;
          }
        }
        if (oldestKey !== undefined) {
          const old = this.pending.get(oldestKey)!;
          this.bufferedBytes = Math.max(0, this.bufferedBytes - old.totalBytes);
          this.pending.delete(oldestKey);
        }
      }
      entry = {
        snapId: seg.snapId.slice(),
        segTotal: seg.segTotal,
        createdAt: nowMs,
        totalBytes: 0,
        parts: new Map(),
      };
      this.pending.set(key, entry);
    } else if (entry.segTotal !== seg.segTotal) {
      return null;
    }
    if (!entry.parts.has(seg.segIndex)) {
      if (this.bufferedBytes + seg.data.byteLength > this.maxTotalBytes) {
        return null;
      }
      const copy = seg.data.slice();
      entry.parts.set(seg.segIndex, copy);
      entry.totalBytes += copy.byteLength;
      this.bufferedBytes += copy.byteLength;
    }
    if (entry.parts.size < entry.segTotal) {
      return null;
    }
    const ordered: Uint8Array[] = [];
    for (let i = 0; i < entry.segTotal; i++) {
      const part = entry.parts.get(i);
      if (!part) return null;
      ordered.push(part);
    }
    this.bufferedBytes = Math.max(0, this.bufferedBytes - entry.totalBytes);
    this.pending.delete(key);
    const full = concatBytes(ordered);
    const digest = sha256(full).subarray(0, 8);
    if (!bytesEqual(digest, entry.snapId)) {
      return null;
    }
    return full;
  }
}

function namespacedDigestKey(prefix: string, bytes: Uint8Array): string {
  const p = textEncoder.encode(prefix);
  return bytesToHex(sha256(concatBytes([p, bytes])).subarray(0, 16));
}

function validatePositiveInt(n: number | undefined, fallback: number, name: string, max?: number): number {
  const v = n ?? fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < 1 || (max !== undefined && v > max)) {
    throw new Error(`invalid ${name}: expected positive integer`);
  }
  return v;
}

function validateDocId(docId: string): string {
  const len = textEncoder.encode(docId).byteLength;
  if (len < 1 || len > MAX_DOC_ID_BYTES) {
    throw new Error("docId must be 1..=255 UTF-8 bytes");
  }
  return docId;
}

async function depositSnapshotToMailbox(opts: {
  mailbox: MailboxClient;
  engine: Ap2cEngine;
  docId: string;
  snapshot: Uint8Array;
  maxInlineBytes: number;
  maxSnapshotSegments: number;
  blobStore?: BlobStoreAdapter;
  seen: SeenDigestSet;
}): Promise<void> {
  const { mailbox, engine, docId, snapshot, maxInlineBytes, maxSnapshotSegments, blobStore, seen } = opts;
  const headerOverhead = MIN_HEADER_LEN + textEncoder.encode(docId).byteLength;
  const bodyCap = Math.max(1, maxInlineBytes - headerOverhead);
  if (snapshot.byteLength <= bodyCap) {
    const frame = encodeAp2cFrame({
      engine,
      kind: "mailbox_snapshot_inline",
      docId,
      body: snapshot,
    });
    await mailbox.depositBinary(frame);
    seen.add(namespacedDigestKey("mbx:", snapshot));
    return;
  }
  if (blobStore) {
    if (snapshot.byteLength > DEFAULT_MAX_BLOB_BYTES) {
      throw new Error(`snapshot (${snapshot.byteLength} bytes) exceeds maximum blob size (${DEFAULT_MAX_BLOB_BYTES})`);
    }
    const desc = await withTimeout(blobStore.put(snapshot), blobTransferTimeoutMs(snapshot.byteLength));
    const encodedDesc = textEncoder.encode(JSON.stringify(desc));
    if (!parseBlobDescriptor(encodedDesc) || !verifyBlobBytes(desc, snapshot)) {
      throw new Error("blobStore.put returned descriptor failing validation");
    }
    const frame = encodeAp2cFrame({
      engine,
      kind: "mailbox_snapshot_blob_ref",
      docId,
      body: encodedDesc,
    });
    await mailbox.depositBinary(frame);
    seen.add(namespacedDigestKey("mbx:", snapshot));
    seen.add(namespacedDigestKey("blob-ok:", textEncoder.encode(desc.cid)));
    return;
  }
  const chunkCap = Math.max(1, bodyCap - SEGMENT_HEADER_LEN);
  const segTotal = Math.ceil(snapshot.byteLength / chunkCap);
  if (segTotal > maxSnapshotSegments || segTotal > 65_535) {
    throw new Error(
      `snapshot (${snapshot.byteLength} bytes) requires ${segTotal} segments, exceeding maxSnapshotSegments (${maxSnapshotSegments}); configure blobStore`,
    );
  }
  const snapId = sha256(snapshot).subarray(0, 8);
  for (let i = 0; i < segTotal; i++) {
    const start = i * chunkCap;
    const slice = snapshot.subarray(start, Math.min(snapshot.byteLength, start + chunkCap));
    const body = encodeSegmentBody({ snapId, segIndex: i, segTotal, data: slice });
    const frame = encodeAp2cFrame({
      engine,
      kind: "mailbox_snapshot_segment",
      docId,
      body,
    });
    await mailbox.depositBinary(frame);
  }
  seen.add(namespacedDigestKey("mbx:", snapshot));
}

// ---------------------------------------------------------------------------
// Structural duck-typed Yjs interfaces (zero hard runtime dependency)
// ---------------------------------------------------------------------------

export interface YDocLike {
  on(event: "update", cb: (update: Uint8Array, origin: unknown) => void): void;
  off(event: "update", cb: (update: Uint8Array, origin: unknown) => void): void;
}

export interface YjsModuleLike {
  encodeStateVector(doc: YDocLike): Uint8Array;
  encodeStateAsUpdate(doc: YDocLike, encodedTargetStateVector?: Uint8Array): Uint8Array;
  applyUpdate(doc: YDocLike, update: Uint8Array, transactionOrigin?: unknown): void;
  mergeUpdates?(updates: Uint8Array[]): Uint8Array;
}

export interface AwarenessLike {
  clientID: number;
  getStates(): Map<number, Record<string, unknown>>;
  on(
    event: "update" | "change",
    cb: (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => void,
  ): void;
  off(
    event: "update" | "change",
    cb: (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => void,
  ): void;
}

export interface AwarenessProtocolLike {
  encodeAwarenessUpdate(awareness: AwarenessLike, clients: number[]): Uint8Array;
  applyAwarenessUpdate(awareness: AwarenessLike, update: Uint8Array, origin: unknown): void;
  removeAwarenessStates?(awareness: AwarenessLike, clients: number[], origin: unknown): void;
}

export interface YjsProviderOptions {
  doc: YDocLike;
  Y: YjsModuleLike;
  room?: Room;
  mailbox?: MailboxClient;
  docId?: string;
  awareness?: AwarenessLike;
  awarenessProtocol?: AwarenessProtocolLike;
  blobStore?: BlobStoreAdapter;
  allowWireBlobUrls?: boolean;
  batchIntervalMs?: number;
  maxInlineBytes?: number;
  compactEveryUpdates?: number;
  maxSnapshotSegments?: number;
  pollIntervalMs?: number;
  syncOnStart?: boolean;
}

export class YjsProvider {
  readonly docId: string;
  private readonly doc: YDocLike;
  private readonly Y: YjsModuleLike;
  private readonly room?: Room;
  private readonly mailbox?: MailboxClient;
  private readonly awareness?: AwarenessLike;
  private readonly awarenessProtocol?: AwarenessProtocolLike;
  private readonly blobStore?: BlobStoreAdapter;
  private readonly allowWireBlobUrls: boolean;
  private readonly batchIntervalMs: number;
  private readonly maxInlineBytes: number;
  private readonly compactEveryUpdates: number;
  private readonly maxSnapshotSegments: number;
  private readonly seen = new SeenDigestSet();
  private readonly reassembler: SnapshotReassembler;
  private readonly peerAwarenessClients = new Map<string, Set<number>>();
  private readonly awarenessClientOwners = new Map<number, string>();
  private readonly syncStep1Cooldown = new Map<string, number>();
  private pendingUpdates: Uint8Array[] = [];
  private updatesSinceCompact = 0;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private unsubRoom?: () => void;
  private closed = false;
  private syncInFlight = false;
  private flushInFlight: Promise<void> = Promise.resolve();
  private flushRetryCount = 0;

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (this.closed || origin === this) return;
    if (this.room) {
      const frame = encodeAp2cFrame({
        engine: "yjs",
        kind: "live_update",
        docId: this.docId,
        body: update,
      });
      this.seen.add(namespacedDigestKey("live:", update));
      this.room.sendBinary(frame);
    }
    if (this.mailbox) {
      this.flushRetryCount = 0;
      this.pendingUpdates.push(update.slice());
      this.scheduleFlush();
    }
  };

  private readonly onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (this.closed || !this.awareness || !this.awarenessProtocol) return;
    if (origin === this) return;
    if (typeof origin === "string" && this.peerAwarenessClients.has(origin)) {
      return;
    }
    if (this.room) {
      const changed = [...changes.added, ...changes.updated, ...changes.removed];
      if (changed.length > 0) {
        this.broadcastAwareness(changed);
      }
    }
  };

  private readonly onRoomEvent = (ev: RoomEvent): void => {
    if (this.closed || !this.room) return;
    switch (ev.type) {
      case "peer_verified": {
        const sv = this.Y.encodeStateVector(this.doc);
        const frame = encodeAp2cFrame({
          engine: "yjs",
          kind: "sync_step1",
          docId: this.docId,
          targetPeer: ev.peerId,
          body: sv,
        });
        this.room.sendBinary(frame);
        this.sendLocalAwareness(ev.peerId);
        break;
      }
      case "peer_left": {
        const clients = this.peerAwarenessClients.get(ev.peerId);
        if (clients && clients.size > 0) {
          if (this.awareness && this.awarenessProtocol?.removeAwarenessStates) {
            this.awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(clients), this);
          }
          for (const cid of clients) {
            if (this.awarenessClientOwners.get(cid) === ev.peerId) {
              this.awarenessClientOwners.delete(cid);
            }
          }
        }
        this.peerAwarenessClients.delete(ev.peerId);
        this.syncStep1Cooldown.delete(ev.peerId);
        break;
      }
      case "binary": {
        if (!isAp2cFrame(ev.data)) return;
        const frame = decodeAp2cFrame(ev.data);
        if (!frame || frame.engine !== "yjs" || frame.docId !== this.docId) return;
        if (frame.targetPeer && frame.targetPeer !== this.room.peerId) return;
        this.handleIncomingFrame(ev.from, frame);
        break;
      }
      default:
        break;
    }
  };

  constructor(opts: YjsProviderOptions) {
    this.docId = validateDocId(opts.docId ?? "default");
    this.batchIntervalMs = validatePositiveInt(opts.batchIntervalMs, DEFAULT_BATCH_INTERVAL_MS, "batchIntervalMs");
    this.maxInlineBytes = validatePositiveInt(opts.maxInlineBytes, DEFAULT_MAX_INLINE_BYTES, "maxInlineBytes");
    this.compactEveryUpdates = validatePositiveInt(opts.compactEveryUpdates, DEFAULT_COMPACT_EVERY_UPDATES, "compactEveryUpdates");
    this.maxSnapshotSegments = validatePositiveInt(opts.maxSnapshotSegments, DEFAULT_MAX_SNAPSHOT_SEGMENTS, "maxSnapshotSegments", 65_535);
    this.doc = opts.doc;
    this.Y = opts.Y;
    this.room = opts.room;
    this.mailbox = opts.mailbox;
    this.awareness = opts.awareness;
    this.awarenessProtocol = opts.awarenessProtocol;
    this.blobStore = opts.blobStore;
    this.allowWireBlobUrls = opts.allowWireBlobUrls === true;
    this.reassembler = new SnapshotReassembler(this.maxSnapshotSegments);

    this.doc.on("update", this.onDocUpdate);
    if (this.awareness && this.awarenessProtocol) {
      this.awareness.on("update", this.onAwarenessUpdate);
    }
    if (this.room) {
      this.unsubRoom = this.room.on(this.onRoomEvent);
      if (opts.syncOnStart !== false) {
        const verified = this.room.verifiedPeers();
        for (const pid of verified) {
          const sv = this.Y.encodeStateVector(this.doc);
          const frame = encodeAp2cFrame({
            engine: "yjs",
            kind: "sync_step1",
            docId: this.docId,
            targetPeer: pid,
            body: sv,
          });
          this.room.sendBinary(frame);
          this.sendLocalAwareness(pid);
        }
      }
    }
    if (this.mailbox && (opts.pollIntervalMs ?? 0) > 0) {
      const interval = validatePositiveInt(opts.pollIntervalMs, 1000, "pollIntervalMs");
      this.pollTimer = setInterval(() => {
        if (!this.closed && !this.syncInFlight) {
          this.syncMailbox().catch(() => {});
        }
      }, interval);
      if (typeof this.pollTimer.unref === "function") this.pollTimer.unref();
    }
  }

  private handleIncomingFrame(from: string, frame: Ap2cFrame): void {
    switch (frame.kind) {
      case "sync_step1": {
        if (!this.room || frame.targetPeer !== this.room.peerId) return;
        const now = Date.now();
        const prev = this.syncStep1Cooldown.get(from);
        if (prev !== undefined && now - prev < SYNC_STEP1_COOLDOWN_MS) return;
        if (this.syncStep1Cooldown.size >= 1024) {
          for (const [k, ts] of this.syncStep1Cooldown) {
            if (now - ts >= SYNC_STEP1_COOLDOWN_MS) this.syncStep1Cooldown.delete(k);
          }
        }
        this.syncStep1Cooldown.set(from, now);
        const diff = this.Y.encodeStateAsUpdate(this.doc, frame.body);
        const reply = encodeAp2cFrame({
          engine: "yjs",
          kind: "sync_step2",
          docId: this.docId,
          targetPeer: from,
          body: diff,
        });
        this.room.sendBinary(reply);
        break;
      }
      case "sync_step2": {
        try {
          this.Y.applyUpdate(this.doc, frame.body, this);
          this.seen.add(namespacedDigestKey("live:", frame.body));
        } catch {}
        break;
      }
      case "live_update": {
        const d = namespacedDigestKey("live:", frame.body);
        if (this.seen.has(d)) return;
        try {
          this.Y.applyUpdate(this.doc, frame.body, this);
          this.seen.add(d);
        } catch {}
        break;
      }
      case "awareness": {
        if (!this.awareness || !this.awarenessProtocol) return;
        const filtered = filterAwarenessUpdate(
          frame.body,
          from,
          this.awareness.clientID,
          this.awarenessClientOwners,
          this.peerAwarenessClients,
        );
        if (!filtered) return;
        try {
          this.awarenessProtocol.applyAwarenessUpdate(this.awareness, filtered, from);
        } catch {}
        break;
      }
      default:
        break;
    }
  }

  private sendLocalAwareness(targetPeer?: string): void {
    if (!this.awareness || !this.awarenessProtocol || !this.room) return;
    if (!this.awareness.getStates().has(this.awareness.clientID)) return;
    this.broadcastAwareness([this.awareness.clientID], targetPeer);
  }

  private broadcastAwareness(clients: number[], targetPeer?: string): void {
    if (!this.awareness || !this.awarenessProtocol || !this.room) return;
    const body = this.awarenessProtocol.encodeAwarenessUpdate(this.awareness, clients);
    const frame = encodeAp2cFrame({
      engine: "yjs",
      kind: "awareness",
      docId: this.docId,
      targetPeer,
      body,
    });
    this.room.sendBinary(frame);
  }

  private scheduleFlush(delayMs = this.batchIntervalMs): void {
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      this.flushMailbox().catch(() => {
        if (!this.closed && this.pendingUpdates.length > 0 && this.flushRetryCount < 5) {
          const attempt = this.flushRetryCount++;
          const backoffMs = Math.min(60_000, this.batchIntervalMs * (1 << Math.min(attempt + 1, 8)));
          this.scheduleFlush(backoffMs);
        }
      });
    }, delayMs);
    if (typeof this.batchTimer.unref === "function") this.batchTimer.unref();
  }

  async flushMailbox(): Promise<void> {
    if (!this.mailbox || this.closed) return;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = undefined;
    }
    const task = this.flushInFlight.then(async () => {
      if (this.closed || !this.mailbox || this.pendingUpdates.length === 0) return;
      const batch = this.pendingUpdates.splice(0, this.pendingUpdates.length);
      const headerOverhead = MIN_HEADER_LEN + textEncoder.encode(this.docId).byteLength;
      const bodyCap = Math.max(1, this.maxInlineBytes - headerOverhead);
      try {
        const projected = this.updatesSinceCompact + batch.length;
        const merged =
          batch.length === 1
            ? batch[0]
            : this.Y.mergeUpdates
              ? this.Y.mergeUpdates(batch)
              : null;
        const shouldCompact =
          !merged ||
          projected >= this.compactEveryUpdates ||
          merged.byteLength > bodyCap;
        if (shouldCompact) {
          const snapshot = this.Y.encodeStateAsUpdate(this.doc);
          await depositSnapshotToMailbox({
            mailbox: this.mailbox,
            engine: "yjs",
            docId: this.docId,
            snapshot,
            maxInlineBytes: this.maxInlineBytes,
            maxSnapshotSegments: this.maxSnapshotSegments,
            blobStore: this.blobStore,
            seen: this.seen,
          });
          this.updatesSinceCompact = 0;
        } else {
          const frame = encodeAp2cFrame({
            engine: "yjs",
            kind: "mailbox_delta",
            docId: this.docId,
            body: merged,
          });
          await this.mailbox.depositBinary(frame);
          this.updatesSinceCompact = projected;
          this.seen.add(namespacedDigestKey("mbx:", merged));
        }
        this.flushRetryCount = 0;
      } catch (err) {
        this.pendingUpdates = [...batch, ...this.pendingUpdates];
        throw err;
      }
    });
    this.flushInFlight = task.catch(() => {});
    return task;
  }

  async syncMailbox(): Promise<number> {
    if (!this.mailbox || this.closed || this.syncInFlight) return 0;
    this.syncInFlight = true;
    try {
      const { messages: msgs, error: pollErr } = await this.mailbox.pollPartial();
      let applied = 0;
      for (const raw of msgs) {
        if (this.closed) break;
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as { kind?: unknown; d?: unknown };
        if (entry.kind !== "bin" || typeof entry.d !== "string") continue;
        let bin: Uint8Array;
        try {
          bin = b64ToBytes(entry.d);
        } catch {
          continue;
        }
        if (!isAp2cFrame(bin)) continue;
        const frame = decodeAp2cFrame(bin);
        if (!frame || frame.engine !== "yjs" || frame.docId !== this.docId) continue;
        if (frame.kind === "mailbox_delta" || frame.kind === "mailbox_snapshot_inline") {
          const d = namespacedDigestKey("mbx:", frame.body);
          if (this.seen.has(d)) continue;
          try {
            this.Y.applyUpdate(this.doc, frame.body, this);
            this.seen.add(d);
            applied++;
          } catch {}
        } else if (frame.kind === "mailbox_snapshot_segment") {
          const full = this.reassembler.push(frame.body);
          if (full) {
            const d = namespacedDigestKey("mbx:", full);
            if (!this.seen.has(d)) {
              try {
                this.Y.applyUpdate(this.doc, full, this);
                this.seen.add(d);
                applied++;
              } catch {}
            }
          }
        } else if (frame.kind === "mailbox_snapshot_blob_ref" && this.blobStore) {
          const desc = parseBlobDescriptor(frame.body);
          if (!desc) continue;
          if (!this.allowWireBlobUrls) {
            delete desc.url;
          }
          const cidKey = namespacedDigestKey("blob-ok:", textEncoder.encode(desc.cid));
          const badKey = namespacedDigestKey("blob-bad:", textEncoder.encode(`${desc.cid}:${desc.merkle_root}`));
          if (this.seen.has(cidKey) || this.seen.has(badKey)) continue;
          let full: Uint8Array;
          try {
            full = await withTimeout(this.blobStore.get(desc), blobTransferTimeoutMs(desc.size));
          } catch {
            continue;
          }
          if (this.closed) break;
          if (!verifyBlobBytes(desc, full)) {
            this.seen.add(badKey);
            continue;
          }
          const d = namespacedDigestKey("mbx:", full);
          if (!this.seen.has(d)) {
            try {
              this.Y.applyUpdate(this.doc, full, this);
              this.seen.add(d);
              this.seen.add(cidKey);
              applied++;
            } catch {}
          }
        }
      }
      if (applied === 0 && pollErr) {
        throw pollErr;
      }
      return applied;
    } finally {
      this.syncInFlight = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.doc.off("update", this.onDocUpdate);
    if (this.awareness && this.awarenessProtocol) {
      this.awareness.off("update", this.onAwarenessUpdate);
    }
    if (this.unsubRoom) {
      this.unsubRoom();
      this.unsubRoom = undefined;
    }
    this.peerAwarenessClients.clear();
    this.awarenessClientOwners.clear();
    this.syncStep1Cooldown.clear();
  }

  destroy(): void {
    this.close();
  }

  toString(): string {
    return "YjsProvider(<redacted>)";
  }

  toJSON(): string {
    return "YjsProvider(<redacted>)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "YjsProvider(<redacted>)";
  }
}

// ---------------------------------------------------------------------------
// Structural duck-typed Automerge interfaces (zero hard runtime dependency)
// ---------------------------------------------------------------------------

export interface AutomergeModuleLike<T = unknown> {
  initSyncState(): unknown;
  generateSyncMessage(doc: T, syncState: unknown): [unknown, Uint8Array | null];
  receiveSyncMessage(doc: T, syncState: unknown, message: Uint8Array): [T, unknown];
  save(doc: T): Uint8Array;
  loadIncremental(doc: T, data: Uint8Array): T;
  saveIncremental?(doc: T): Uint8Array;
  change?(doc: T, callback: (d: T) => void): T;
  getHeads?(doc: T): string[];
}

export type CrdtProviderEvent<T = unknown> =
  | { type: "change"; doc: T; source: "local" | "room" | "mailbox" }
  | { type: "awareness"; peerId: string; state: unknown };

export interface AutomergeProviderOptions<T = unknown> {
  Automerge: AutomergeModuleLike<T>;
  doc: T;
  room?: Room;
  mailbox?: MailboxClient;
  docId?: string;
  blobStore?: BlobStoreAdapter;
  allowWireBlobUrls?: boolean;
  batchIntervalMs?: number;
  maxInlineBytes?: number;
  compactEveryUpdates?: number;
  maxSnapshotSegments?: number;
  pollIntervalMs?: number;
  syncOnStart?: boolean;
}

export class AutomergeProvider<T = unknown> {
  readonly docId: string;
  private readonly AM: AutomergeModuleLike<T>;
  private currentDoc: T;
  private readonly room?: Room;
  private readonly mailbox?: MailboxClient;
  private readonly blobStore?: BlobStoreAdapter;
  private readonly allowWireBlobUrls: boolean;
  private readonly batchIntervalMs: number;
  private readonly maxInlineBytes: number;
  private readonly compactEveryUpdates: number;
  private readonly maxSnapshotSegments: number;
  private readonly seen = new SeenDigestSet();
  private readonly reassembler: SnapshotReassembler;
  private readonly syncStates = new Map<string, unknown>();
  private readonly remoteAwarenessMap = new Map<string, unknown>();
  private readonly syncStep1Cooldown = new Map<string, number>();
  private readonly listeners = new Set<(ev: CrdtProviderEvent<T>) => void>();
  private pendingUpdates: Uint8Array[] = [];
  private updatesSinceCompact = 0;
  private localAwareness: unknown = undefined;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private unsubRoom?: () => void;
  private closed = false;
  private syncInFlight = false;
  private flushInFlight: Promise<void> = Promise.resolve();
  private flushRetryCount = 0;

  private readonly onRoomEvent = (ev: RoomEvent): void => {
    if (this.closed || !this.room) return;
    switch (ev.type) {
      case "peer_verified": {
        this.syncStates.set(ev.peerId, this.AM.initSyncState());
        this.stepPeerSync(ev.peerId);
        if (this.localAwareness !== undefined) {
          this.sendAwareness(this.localAwareness, ev.peerId);
        }
        break;
      }
      case "peer_left": {
        this.syncStates.delete(ev.peerId);
        this.remoteAwarenessMap.delete(ev.peerId);
        this.emit({ type: "awareness", peerId: ev.peerId, state: null });
        break;
      }
      case "binary": {
        if (!isAp2cFrame(ev.data)) return;
        const frame = decodeAp2cFrame(ev.data);
        if (!frame || frame.engine !== "automerge" || frame.docId !== this.docId) return;
        if (frame.targetPeer && frame.targetPeer !== this.room.peerId) return;
        this.handleIncomingFrame(ev.from, frame);
        break;
      }
      default:
        break;
    }
  };

  constructor(opts: AutomergeProviderOptions<T>) {
    this.docId = validateDocId(opts.docId ?? "default");
    this.batchIntervalMs = validatePositiveInt(opts.batchIntervalMs, DEFAULT_BATCH_INTERVAL_MS, "batchIntervalMs");
    this.maxInlineBytes = validatePositiveInt(opts.maxInlineBytes, DEFAULT_MAX_INLINE_BYTES, "maxInlineBytes");
    this.compactEveryUpdates = validatePositiveInt(opts.compactEveryUpdates, DEFAULT_COMPACT_EVERY_UPDATES, "compactEveryUpdates");
    this.maxSnapshotSegments = validatePositiveInt(opts.maxSnapshotSegments, DEFAULT_MAX_SNAPSHOT_SEGMENTS, "maxSnapshotSegments", 65_535);
    this.AM = opts.Automerge;
    this.currentDoc = opts.doc;
    this.room = opts.room;
    this.mailbox = opts.mailbox;
    this.blobStore = opts.blobStore;
    this.allowWireBlobUrls = opts.allowWireBlobUrls === true;
    this.reassembler = new SnapshotReassembler(this.maxSnapshotSegments);

    if (this.room) {
      this.unsubRoom = this.room.on(this.onRoomEvent);
      if (opts.syncOnStart !== false) {
        this.syncPeers();
      }
    }
    if (this.mailbox && (opts.pollIntervalMs ?? 0) > 0) {
      const interval = validatePositiveInt(opts.pollIntervalMs, 1000, "pollIntervalMs");
      this.pollTimer = setInterval(() => {
        if (!this.closed && !this.syncInFlight) {
          this.syncMailbox().catch(() => {});
        }
      }, interval);
      if (typeof this.pollTimer.unref === "function") this.pollTimer.unref();
    }
  }

  get doc(): T {
    return this.currentDoc;
  }

  on(listener: (ev: CrdtProviderEvent<T>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(ev: CrdtProviderEvent<T>): void {
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {}
    }
  }

  private headsKey(doc: T): string | null {
    if (!this.AM.getHeads) return null;
    try {
      return this.AM.getHeads(doc).join(",");
    } catch {
      return null;
    }
  }

  change(mutator: (d: T) => void): T {
    if (!this.AM.change) {
      throw new Error("Automerge.change is required for provider.change()");
    }
    const next = this.AM.change(this.currentDoc, mutator);
    this.updateDoc(next);
    return this.currentDoc;
  }

  updateDoc(nextDoc: T): void {
    if (this.closed) return;
    this.currentDoc = nextDoc;
    this.emit({ type: "change", doc: this.currentDoc, source: "local" });
    this.syncPeers();
    if (this.mailbox) {
      const inc = this.AM.saveIncremental
        ? this.AM.saveIncremental(this.currentDoc)
        : this.AM.save(this.currentDoc);
      if (inc.byteLength > 0) {
        this.flushRetryCount = 0;
        this.pendingUpdates.push(inc.slice());
        this.scheduleFlush();
      }
    }
  }

  setAwareness(state: unknown): void {
    this.localAwareness = state;
    if (this.room && !this.closed) {
      this.sendAwareness(state);
    }
  }

  getRemoteAwareness(): ReadonlyMap<string, unknown> {
    return this.remoteAwarenessMap;
  }

  private sendAwareness(state: unknown, targetPeer?: string): void {
    if (!this.room) return;
    const frame = encodeAp2cFrame({
      engine: "automerge",
      kind: "awareness",
      docId: this.docId,
      targetPeer,
      body: textEncoder.encode(JSON.stringify(state)),
    });
    this.room.sendBinary(frame);
  }

  syncPeers(): void {
    if (!this.room || this.closed) return;
    for (const pid of this.room.verifiedPeers()) {
      this.stepPeerSync(pid);
    }
  }

  private stepPeerSync(peerId: string): void {
    if (!this.room || this.closed) return;
    let state = this.syncStates.get(peerId);
    if (!state) {
      state = this.AM.initSyncState();
    }
    const [nextState, msg] = this.AM.generateSyncMessage(this.currentDoc, state);
    this.syncStates.set(peerId, nextState);
    if (msg && msg.byteLength > 0) {
      const frame = encodeAp2cFrame({
        engine: "automerge",
        kind: "sync_step1",
        docId: this.docId,
        targetPeer: peerId,
        body: msg,
      });
      this.room.sendBinary(frame);
    }
  }

  private handleIncomingFrame(from: string, frame: Ap2cFrame): void {
    if (frame.kind === "sync_step1") {
      if (!this.room || frame.targetPeer !== this.room.peerId) return;
      const prevHeads = this.headsKey(this.currentDoc);
      const prevDoc = this.currentDoc;
      const state = this.syncStates.get(from) ?? this.AM.initSyncState();
      let nextDoc: T;
      let nextState: unknown;
      try {
        [nextDoc, nextState] = this.AM.receiveSyncMessage(this.currentDoc, state, frame.body);
      } catch {
        return;
      }
      this.currentDoc = nextDoc;
      this.syncStates.set(from, nextState);
      const nextHeads = this.headsKey(this.currentDoc);
      if ((prevHeads !== null && nextHeads !== prevHeads) || (prevHeads === null && nextDoc !== prevDoc)) {
        this.emit({ type: "change", doc: this.currentDoc, source: "room" });
        this.syncPeers();
      } else {
        this.stepPeerSync(from);
      }
    } else if (frame.kind === "awareness") {
      try {
        const parsed = JSON.parse(textDecoder.decode(frame.body));
        if (parsed === null) {
          this.remoteAwarenessMap.delete(from);
        } else {
          this.remoteAwarenessMap.set(from, parsed);
        }
        this.emit({ type: "awareness", peerId: from, state: parsed });
      } catch {}
    }
  }

  private scheduleFlush(delayMs = this.batchIntervalMs): void {
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      this.flushMailbox().catch(() => {
        if (!this.closed && this.pendingUpdates.length > 0 && this.flushRetryCount < 5) {
          const attempt = this.flushRetryCount++;
          const backoffMs = Math.min(60_000, this.batchIntervalMs * (1 << Math.min(attempt + 1, 8)));
          this.scheduleFlush(backoffMs);
        }
      });
    }, delayMs);
    if (typeof this.batchTimer.unref === "function") this.batchTimer.unref();
  }

  async flushMailbox(): Promise<void> {
    if (!this.mailbox || this.closed) return;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = undefined;
    }
    const task = this.flushInFlight.then(async () => {
      if (this.closed || !this.mailbox || this.pendingUpdates.length === 0) return;
      const batch = this.pendingUpdates.splice(0, this.pendingUpdates.length);
      const headerOverhead = MIN_HEADER_LEN + textEncoder.encode(this.docId).byteLength;
      const bodyCap = Math.max(1, this.maxInlineBytes - headerOverhead);
      try {
        const projected = this.updatesSinceCompact + batch.length;
        const single = batch.length === 1 ? batch[0] : null;
        const shouldCompact =
          !single ||
          projected >= this.compactEveryUpdates ||
          single.byteLength > bodyCap;
        if (shouldCompact) {
          const snapshot = this.AM.save(this.currentDoc);
          await depositSnapshotToMailbox({
            mailbox: this.mailbox,
            engine: "automerge",
            docId: this.docId,
            snapshot,
            maxInlineBytes: this.maxInlineBytes,
            maxSnapshotSegments: this.maxSnapshotSegments,
            blobStore: this.blobStore,
            seen: this.seen,
          });
          this.updatesSinceCompact = 0;
        } else {
          const frame = encodeAp2cFrame({
            engine: "automerge",
            kind: "mailbox_delta",
            docId: this.docId,
            body: single,
          });
          await this.mailbox.depositBinary(frame);
          this.updatesSinceCompact = projected;
          this.seen.add(namespacedDigestKey("mbx:", single));
        }
        this.flushRetryCount = 0;
      } catch (err) {
        this.pendingUpdates = [...batch, ...this.pendingUpdates];
        throw err;
      }
    });
    this.flushInFlight = task.catch(() => {});
    return task;
  }

  async syncMailbox(): Promise<number> {
    if (!this.mailbox || this.closed || this.syncInFlight) return 0;
    this.syncInFlight = true;
    try {
      const { messages: msgs, error: pollErr } = await this.mailbox.pollPartial();
      let applied = 0;
      for (const raw of msgs) {
        if (this.closed) break;
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as { kind?: unknown; d?: unknown };
        if (entry.kind !== "bin" || typeof entry.d !== "string") continue;
        let bin: Uint8Array;
        try {
          bin = b64ToBytes(entry.d);
        } catch {
          continue;
        }
        if (!isAp2cFrame(bin)) continue;
        const frame = decodeAp2cFrame(bin);
        if (!frame || frame.engine !== "automerge" || frame.docId !== this.docId) continue;
        let payload: Uint8Array | null = null;
        let digestToAdd: string | null = null;
        let cidToAdd: string | null = null;
        if (frame.kind === "mailbox_delta" || frame.kind === "mailbox_snapshot_inline") {
          const d = namespacedDigestKey("mbx:", frame.body);
          if (!this.seen.has(d)) {
            payload = frame.body;
            digestToAdd = d;
          }
        } else if (frame.kind === "mailbox_snapshot_segment") {
          const full = this.reassembler.push(frame.body);
          if (full) {
            const d = namespacedDigestKey("mbx:", full);
            if (!this.seen.has(d)) {
              payload = full;
              digestToAdd = d;
            }
          }
        } else if (frame.kind === "mailbox_snapshot_blob_ref" && this.blobStore) {
          const desc = parseBlobDescriptor(frame.body);
          if (!desc) continue;
          if (!this.allowWireBlobUrls) {
            delete desc.url;
          }
          const cidKey = namespacedDigestKey("blob-ok:", textEncoder.encode(desc.cid));
          const badKey = namespacedDigestKey("blob-bad:", textEncoder.encode(`${desc.cid}:${desc.merkle_root}`));
          if (this.seen.has(cidKey) || this.seen.has(badKey)) continue;
          let full: Uint8Array;
          try {
            full = await withTimeout(this.blobStore.get(desc), blobTransferTimeoutMs(desc.size));
          } catch {
            continue;
          }
          if (this.closed) break;
          if (!verifyBlobBytes(desc, full)) {
            this.seen.add(badKey);
            continue;
          }
          const d = namespacedDigestKey("mbx:", full);
          if (!this.seen.has(d)) {
            payload = full;
            digestToAdd = d;
            cidToAdd = cidKey;
          }
        }
        if (payload && digestToAdd) {
          try {
            this.currentDoc = this.AM.loadIncremental(this.currentDoc, payload);
            this.seen.add(digestToAdd);
            if (cidToAdd) this.seen.add(cidToAdd);
            applied++;
            this.emit({ type: "change", doc: this.currentDoc, source: "mailbox" });
          } catch {}
        }
      }
      if (applied === 0 && pollErr) {
        throw pollErr;
      }
      if (applied > 0 && !this.closed) {
        this.syncPeers();
      }
      return applied;
    } finally {
      this.syncInFlight = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.unsubRoom) {
      this.unsubRoom();
      this.unsubRoom = undefined;
    }
    this.syncStates.clear();
    this.remoteAwarenessMap.clear();
    this.syncStep1Cooldown.clear();
    this.listeners.clear();
  }

  destroy(): void {
    this.close();
  }

  toString(): string {
    return "AutomergeProvider(<redacted>)";
  }

  toJSON(): string {
    return "AutomergeProvider(<redacted>)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "AutomergeProvider(<redacted>)";
  }
}
