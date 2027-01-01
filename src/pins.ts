import { getWasm } from "./wasm.js";
import { base64ToBytes, bytesToBase64 } from "./crypto.js";
import { nodeHttpRequest } from "./proxy.js";
import type { BlobDescriptor, BlobStoreAdapter } from "./crdt.js";
import type { ProxyOptions } from "./types.js";

export const DEFAULT_BLOB_CHUNK_SIZE = 65_536;
export const MIN_BLOB_CHUNK_SIZE = 4_096;
export const MAX_BLOB_CHUNK_SIZE = 1_048_576;
export const DEFAULT_MAX_CAR_BYTES = 64 * 1024 * 1024;
export const MAX_BLOB_BYTES = 256 * 1024 * 1024;
export const MAX_BLOB_CHUNKS = 16_384;
export const MAX_BLOCK_RESPONSE_BYTES = 1_052_672;
export const DEFAULT_MAX_STREAM_BLOB_BYTES = 16 * 1024 * 1024;
export const DEFAULT_STREAM_WINDOW_CHUNKS = 8;
export const DEFAULT_MAX_CONCURRENT_TRANSFERS = 8;
export const DEFAULT_CHUNKED_CONCURRENCY = 4;

const PIN_META_TIMEOUT_MS = 30_000;
const PIN_MIN_TRANSFER_TIMEOUT_MS = 30_000;
const PIN_CALL_HEADROOM_MS = 15_000;
const PIN_MIN_BYTES_PER_SEC = 65_536;
const PIN_BLOCK_MIN_BYTES_PER_SEC = 1_024;

export type PinTransferMode = "auto" | "car" | "chunked";

export interface PinTransferOptions {
  chunkSize?: number;
  transferMode?: PinTransferMode;
  concurrency?: number;
  /**
   * Resume-only blob key (44-byte base64url). MUST only be reused when
   * retrying or resuming the exact same plaintext; reusing a key across
   * different plaintexts breaks ChaCha20-Poly1305 nonce uniqueness.
   */
  key?: string;
  maxBytes?: number;
}

export function pinTransferTimeoutMs(bytes: number): number {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return Math.max(PIN_MIN_TRANSFER_TIMEOUT_MS, Math.ceil(n / PIN_MIN_BYTES_PER_SEC) * 1000) + PIN_CALL_HEADROOM_MS;
}

export function pinBlockTimeoutMs(bytes: number): number {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return Math.max(PIN_MIN_TRANSFER_TIMEOUT_MS, Math.ceil(n / PIN_BLOCK_MIN_BYTES_PER_SEC) * 1000) + PIN_CALL_HEADROOM_MS;
}

function estimatedCarBytes(size: number, chunkSize: number): number {
  const cs = Math.max(MIN_BLOB_CHUNK_SIZE, chunkSize);
  const n = size === 0 ? 1 : Math.ceil(size / cs);
  return size + n * 128 + 256;
}

function ctEq32(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== 32 || b.byteLength !== 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function ap2bSha256(buf: Uint8Array): Uint8Array {
  const w = getWasm();
  // raw CIDv1 = [0x01, 0x55, 0x12, 0x20, <32-byte sha256>]
  return w.cidv1_raw_from_bytes(buf).subarray(4, 36);
}

function ap2bMerkleRoot(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) {
    return ap2bSha256(textEncoder.encode("ap2b-v1-empty"));
  }
  let level: Uint8Array[] = chunks.map((ct) => {
    const buf = new Uint8Array(1 + ct.byteLength);
    buf[0] = 0x00;
    buf.set(ct, 1);
    return ap2bSha256(buf);
  });
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        const pair = new Uint8Array(65);
        pair[0] = 0x01;
        pair.set(level[i], 1);
        pair.set(level[i + 1], 33);
        next.push(ap2bSha256(pair));
      } else {
        next.push(level[i]);
      }
    }
    level = next;
  }
  return level[0];
}

class PinStatusError extends Error {
  readonly status: number;
  readonly code: string;
  readonly missing: string[];
  constructor(op: string, status: number, body: Uint8Array) {
    let code = "";
    let missing: string[] = [];
    try {
      const obj = JSON.parse(textDecoder.decode(body)) as { error?: unknown; missing?: unknown };
      if (typeof obj.error === "string") code = obj.error;
      if (Array.isArray(obj.missing)) {
        missing = obj.missing.filter((x): x is string => typeof x === "string");
      }
    } catch {}
    super(code ? `${op} returned status ${status} (${code})` : `${op} returned status ${status}`);
    this.status = status;
    this.code = code;
    this.missing = missing;
  }
}

function isCarFallbackError(err: unknown): boolean {
  if (err instanceof PinStatusError) {
    return err.status === 408 || err.status === 413 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  if (err instanceof Error) {
    if (/redirect|exceeded|size limit|digest|merkle/i.test(err.message)) return false;
    return err.name === "TimeoutError" || err.name === "AbortError" || /timed?\s*out|timeout|aborted|failed to fetch|load failed|networkerror|fetch failed|socket hang up|network|econn|epipe|eof/i.test(err.message);
  }
  return false;
}

function isTransientPinError(err: unknown): boolean {
  if (err instanceof PinStatusError) {
    return err.status === 408 || err.status === 429 || err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  return isCarFallbackError(err);
}

function pinBackoffMs(status: number | undefined, attempt: number): number {
  const secs = status === 429 ? Math.min(32, 1 << Math.min(5, attempt)) : Math.min(4, 1 << Math.min(2, attempt));
  return secs * 1000;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildCanonicalManifest(chunkSize: number, totalSize: number, merkleRootB64u: string, chunkCids: string[]): { bytes: Uint8Array; cid: string } {
  const w = getWasm();
  const expected = w.canonical_manifest_cid(chunkSize, totalSize, merkleRootB64u, JSON.stringify(chunkCids));
  const json = `{"v":1,"chunk_size":${chunkSize},"size":${totalSize},"merkle_root":"${merkleRootB64u}","chunks":[${chunkCids.map((c) => `"${c}"`).join(",")}]}`;
  const bytes = textEncoder.encode(json);
  const actual = w.cidv1_to_base32(w.cidv1_raw_from_bytes(bytes));
  if (actual !== expected) {
    throw new Error("manifest canonical CID mismatch");
  }
  return { bytes, cid: actual };
}

export interface PinEndpoint {
  baseUrl: string;
  hostHeader?: string;
  originHeader?: string;
  token?: string;
  proxy?: ProxyOptions;
}

export interface PinClientOptions {
  baseUrl?: string;
  endpoints?: PinEndpoint[];
  hostHeader?: string;
  originHeader?: string;
  token?: string;
  proxy?: ProxyOptions;
  allowWireUrl?: boolean;
}

interface PinEndpointState {
  baseUrl: string;
  hostHeader?: string;
  originHeader?: string;
  proxy?: ProxyOptions;
  token?: string;
  tokenExpiresMs: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64url");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64u: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64u, "base64url"));
  }
  const pad = b64u.length % 4 === 2 ? "==" : b64u.length % 4 === 3 ? "=" : "";
  const bin = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
  return s;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function isOnionUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname.replace(/\.$/, "").toLowerCase();
    return h.endsWith(".onion");
  } catch {
    return raw.toLowerCase().includes(".onion");
  }
}

export class PinClient {
  readonly #endpoints: PinEndpointState[];
  readonly #allowWireUrl: boolean;

  constructor(opts: PinClientOptions) {
    const isNode =
      typeof process !== "undefined" &&
      typeof process.versions === "object" &&
      typeof process.versions.node === "string";
    const multi = Boolean(opts.endpoints && opts.endpoints.length > 1);
    const resolved: PinEndpoint[] =
      opts.endpoints && opts.endpoints.length > 0
        ? opts.endpoints.map((ep) => ({
            baseUrl: ep.baseUrl,
            hostHeader: multi ? ep.hostHeader : (ep.hostHeader ?? opts.hostHeader),
            originHeader: ep.originHeader ?? opts.originHeader,
            token: multi ? ep.token : (ep.token ?? opts.token),
            proxy: ep.proxy ?? opts.proxy,
          }))
        : opts.baseUrl
          ? [
              {
                baseUrl: opts.baseUrl,
                hostHeader: opts.hostHeader,
                originHeader: opts.originHeader,
                token: opts.token,
                proxy: opts.proxy,
              },
            ]
          : [];
    if (resolved.length === 0) {
      throw new Error("at least one pin endpoint is required");
    }
    const anyProxy = resolved.some((ep) => ep.proxy);
    const w = getWasm();
    for (const ep of resolved) {
      if (!ep.baseUrl || !ep.baseUrl.trim()) {
        throw new Error("pin endpoint baseUrl must not be empty");
      }
      if (!w.validate_blob_url(ep.baseUrl)) {
        throw new Error("pin endpoint baseUrl must be https:// (or http:// for .onion or loopback) without userinfo");
      }
      if (isOnionUrl(ep.baseUrl) && !ep.proxy) {
        throw new Error(".onion pin endpoint requires a proxy");
      }
      if (anyProxy && !ep.proxy) {
        throw new Error("cannot mix proxied and direct pin endpoints");
      }
      if (!isNode && (ep.proxy || ep.hostHeader || ep.originHeader)) {
        throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
      }
    }
    this.#endpoints = resolved.map((ep) => ({
      baseUrl: ep.baseUrl.replace(/\/+$/, ""),
      hostHeader: ep.hostHeader,
      originHeader: ep.originHeader,
      proxy: ep.proxy,
      token: ep.token,
      tokenExpiresMs: ep.token && ep.token.trim().length > 0 ? Number.POSITIVE_INFINITY : 0,
    }));
    this.#allowWireUrl = opts.allowWireUrl === true;
  }

  async #request(
    ep: PinEndpointState,
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: Uint8Array,
    maxBytes = DEFAULT_MAX_CAR_BYTES,
    timeoutMs = PIN_META_TIMEOUT_MS,
  ): Promise<{ status: number; body: Uint8Array }> {
    const isNode =
      typeof process !== "undefined" &&
      typeof process.versions === "object" &&
      typeof process.versions.node === "string";
    if (isNode && (ep.proxy || ep.hostHeader || ep.originHeader)) {
      return nodeHttpRequest(method, url, headers, body, ep.proxy, maxBytes, timeoutMs);
    }
    const fetchHeaders: Record<string, string> = { ...headers };
    if (!fetchHeaders["Accept-Encoding"] && !fetchHeaders["accept-encoding"]) {
      fetchHeaders["Accept-Encoding"] = "identity";
    }
    const resp = await fetch(url, {
      method,
      headers: fetchHeaders,
      redirect: "error",
      body: body ? (body as BodyInit) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const cl = resp.headers.get("content-length");
    if (cl && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
      try { await resp.body?.cancel(); } catch {}
      throw new Error("pin response exceeded size limit");
    }
    if (!resp.body) {
      return { status: resp.status, body: new Uint8Array(0) };
    }
    const reader = resp.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw new Error("pin response exceeded size limit");
          }
          parts.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return { status: resp.status, body: out };
  }

  async #ensureToken(ep: PinEndpointState): Promise<string> {
    if (ep.token && ep.token.trim().length > 0 && Date.now() + 30_000 < ep.tokenExpiresMs) {
      return ep.token;
    }
    const hdrs: Record<string, string> = {};
    if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
    if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
    const resp = await this.#request(ep, "GET", `${ep.baseUrl}/pin-credentials`, hdrs, undefined, 65_536);
    if (resp.status !== 200) {
      throw new Error(`pin-credentials returned status ${resp.status}`);
    }
    const parsed = JSON.parse(textDecoder.decode(resp.body)) as { token?: unknown; ttl?: unknown };
    if (typeof parsed.token !== "string" || !parsed.token.trim()) {
      throw new Error("pin-credentials returned empty token");
    }
    const ttlSec = typeof parsed.ttl === "number" && parsed.ttl > 0 ? parsed.ttl : 3600;
    ep.token = parsed.token;
    ep.tokenExpiresMs = Date.now() + ttlSec * 1000;
    return parsed.token;
  }

  #invalidateToken(ep: PinEndpointState, used: string): boolean {
    if (!Number.isFinite(ep.tokenExpiresMs)) return false;
    if (ep.token === used) {
      ep.token = undefined;
      ep.tokenExpiresMs = 0;
    }
    return true;
  }

  #prepareChunked(plaintext: Uint8Array, key: string, chunkSize: number): { desc: BlobDescriptor; manifestBytes: Uint8Array; chunks: Array<{ cid: string; data: Uint8Array }> } {
    const w = getWasm();
    const totalSize = plaintext.byteLength;
    const count = totalSize === 0 ? 1 : Math.ceil(totalSize / chunkSize);
    const chunks: Array<{ cid: string; data: Uint8Array }> = [];
    const encOnly: Uint8Array[] = [];
    const chunkCids: string[] = [];
    for (let i = 0; i < count; i++) {
      const slice = totalSize === 0 ? new Uint8Array(0) : plaintext.subarray(i * chunkSize, Math.min(totalSize, (i + 1) * chunkSize));
      const ct = w.encrypt_blob_chunk(key, chunkSize, totalSize, i, i + 1 === count, slice);
      const cid = w.cidv1_to_base32(w.cidv1_raw_from_bytes(ct));
      chunks.push({ cid, data: ct });
      encOnly.push(ct);
      chunkCids.push(cid);
    }
    const rootB64u = bytesToBase64Url(ap2bMerkleRoot(encOnly));
    const manifest = buildCanonicalManifest(chunkSize, totalSize, rootB64u, chunkCids);
    const desc: BlobDescriptor = {
      v: 1,
      cid: manifest.cid,
      key,
      size: totalSize,
      merkle_root: rootB64u,
      chunk_size: chunkSize,
    };
    return { desc, manifestBytes: manifest.bytes, chunks };
  }

  async #putBlockOn(ep: PinEndpointState, cidStr: string, data: Uint8Array): Promise<void> {
    let lastErr: unknown;
    let refreshed = false;
    for (let attempt = 0; attempt < 7; ) {
      const tok = await this.#ensureToken(ep);
      const hdrs: Record<string, string> = {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/octet-stream",
      };
      if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
      if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
      try {
        const r = await this.#request(ep, "PUT", `${ep.baseUrl}/pins/v1/blocks/${cidStr}`, hdrs, data, 65_536, pinBlockTimeoutMs(data.byteLength));
        if (r.status === 200 || r.status === 201) return;
        if (r.status === 401 && !refreshed && this.#invalidateToken(ep, tok)) {
          refreshed = true;
          continue;
        }
        const err = new PinStatusError("PUT /pins/v1/blocks", r.status, r.body);
        if (r.status === 429 && attempt < 6) {
          lastErr = err;
          await sleepMs(pinBackoffMs(429, attempt));
          attempt++;
          continue;
        }
        if (isTransientPinError(err) && attempt < 2) {
          lastErr = err;
          await sleepMs(pinBackoffMs(r.status, attempt));
          attempt++;
          continue;
        }
        throw err;
      } catch (err) {
        if (!(err instanceof PinStatusError) && isTransientPinError(err) && attempt < 2) {
          lastErr = err;
          await sleepMs(pinBackoffMs(undefined, attempt));
          attempt++;
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error("PUT /pins/v1/blocks failed");
  }

  async #hasBlockOn(ep: PinEndpointState, cidStr: string): Promise<boolean> {
    try {
      const tok = await this.#ensureToken(ep);
      const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
      if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
      if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
      const r = await this.#request(ep, "HEAD", `${ep.baseUrl}/pins/v1/blocks/${cidStr}`, hdrs, undefined, 4096, PIN_META_TIMEOUT_MS);
      return r.status === 200;
    } catch {
      return false;
    }
  }

  async #commitManifestOn(ep: PinEndpointState, rootCid: string, manifestBytes: Uint8Array): Promise<void> {
    let lastErr: unknown;
    let refreshed = false;
    for (let attempt = 0; attempt < 7; ) {
      const tok = await this.#ensureToken(ep);
      const hdrs: Record<string, string> = {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/octet-stream",
      };
      if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
      if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
      const r = await this.#request(ep, "POST", `${ep.baseUrl}/pins/v1/pins/${rootCid}`, hdrs, manifestBytes, 262_144, pinBlockTimeoutMs(manifestBytes.byteLength));
      if (r.status === 200 || r.status === 201) return;
      if (r.status === 401 && !refreshed && this.#invalidateToken(ep, tok)) {
        refreshed = true;
        continue;
      }
      const err = new PinStatusError("POST /pins/v1/pins", r.status, r.body);
      if (r.status === 429 && attempt < 6) {
        lastErr = err;
        await sleepMs(pinBackoffMs(429, attempt));
        attempt++;
        continue;
      }
      throw err;
    }
    throw lastErr ?? new Error("POST /pins/v1/pins failed");
  }

  async #uploadChunkedTo(
    ep: PinEndpointState,
    rootCid: string,
    manifestBytes: Uint8Array,
    chunks: Array<{ cid: string; data: Uint8Array }>,
    concurrency: number,
    probeFirst: boolean,
  ): Promise<void> {
    const seen = new Set<string>();
    const unique: Array<{ cid: string; data: Uint8Array }> = [];
    for (const c of chunks) {
      if (!seen.has(c.cid)) {
        seen.add(c.cid);
        unique.push(c);
      }
    }
    const confirmed = new Set<string>();
    const conc = Math.min(8, Math.max(1, concurrency));
    for (let repair = 0; repair <= 1; repair++) {
      const todo = unique.filter((c) => !confirmed.has(c.cid));
      const doProbe = probeFirst || repair > 0;
      for (let i = 0; i < todo.length; i += conc) {
        const batch = todo.slice(i, i + conc);
        await Promise.all(
          batch.map(async (c) => {
            if (doProbe && (await this.#hasBlockOn(ep, c.cid))) {
              confirmed.add(c.cid);
              return;
            }
            await this.#putBlockOn(ep, c.cid, c.data);
            confirmed.add(c.cid);
          }),
        );
      }
      try {
        await this.#commitManifestOn(ep, rootCid, manifestBytes);
        return;
      } catch (err) {
        if (repair === 0 && err instanceof PinStatusError && err.status === 400 && err.code === "missing_blocks") {
          if (err.missing.length === 0) confirmed.clear();
          else for (const m of err.missing) confirmed.delete(m);
          continue;
        }
        throw err;
      }
    }
  }

  async commitManifest(rootCid: string, manifestBytes: Uint8Array): Promise<void> {
    const w = getWasm();
    const expected = w.cidv1_from_base32(rootCid);
    if (!w.cidv1_verify_bytes(expected, manifestBytes)) {
      throw new Error("manifest bytes do not match rootCid");
    }
    let ok = 0;
    let lastErr: unknown;
    for (const ep of this.#endpoints) {
      try {
        await this.#commitManifestOn(ep, rootCid, manifestBytes);
        ok++;
      } catch (err) {
        lastErr = err;
      }
    }
    if (ok === 0) throw lastErr ?? new Error("commitManifest failed");
  }

  async putBlob(plaintext: Uint8Array, chunkSize = DEFAULT_BLOB_CHUNK_SIZE): Promise<BlobDescriptor> {
    return this.putBlobWithOptions(plaintext, { chunkSize, transferMode: "auto" });
  }

  async putBlobChunked(plaintext: Uint8Array, opts: PinTransferOptions = {}): Promise<BlobDescriptor> {
    return this.putBlobWithOptions(plaintext, { ...opts, transferMode: "chunked" });
  }

  async putBlobWithOptions(plaintext: Uint8Array, opts: PinTransferOptions = {}): Promise<BlobDescriptor> {
    if (plaintext.byteLength > MAX_BLOB_BYTES) {
      throw new Error("blob exceeds 256 MiB limit");
    }
    const chunkSize = opts.chunkSize ?? DEFAULT_BLOB_CHUNK_SIZE;
    if (!Number.isInteger(chunkSize) || chunkSize < MIN_BLOB_CHUNK_SIZE || chunkSize > MAX_BLOB_CHUNK_SIZE) {
      throw new Error("chunkSize must be an integer between 4096 and 1048576");
    }
    const chunkCount = plaintext.byteLength === 0 ? 1 : Math.ceil(plaintext.byteLength / chunkSize);
    if (chunkCount > MAX_BLOB_CHUNKS) {
      throw new Error("blob exceeds maximum chunk count (16384); increase chunkSize");
    }
    const mode = opts.transferMode ?? "auto";
    const trimmedKey = typeof opts.key === "string" ? opts.key.trim() : "";
    const callerKey = trimmedKey.length > 0;
    const w = getWasm();
    const key = callerKey ? trimmedKey : w.generate_blob_key();
    const estCar = estimatedCarBytes(plaintext.byteLength, chunkSize);
    const tryCar = mode === "car" || (mode === "auto" && estCar <= DEFAULT_MAX_CAR_BYTES);
    let carPack: { desc: BlobDescriptor; carBytes: Uint8Array } | undefined;
    if (tryCar) {
      const packed = w.pack_encrypted_blob_to_car(plaintext, key, chunkSize) as {
        descriptor_json: string;
        car_bytes: Uint8Array;
      };
      if (packed.car_bytes.byteLength <= DEFAULT_MAX_CAR_BYTES) {
        carPack = { desc: JSON.parse(packed.descriptor_json) as BlobDescriptor, carBytes: packed.car_bytes };
      } else if (mode === "car") {
        throw new Error("CAR exceeds 64 MiB limit");
      }
    }
    let prepared: { desc: BlobDescriptor; manifestBytes: Uint8Array; chunks: Array<{ cid: string; data: Uint8Array }> } | undefined;
    let ok = 0;
    let lastErr: unknown;
    for (const ep of this.#endpoints) {
      let fallback = false;
      let epHandled = false;
      if (carPack) {
        let refreshed = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          let tok: string;
          try {
            tok = await this.#ensureToken(ep);
          } catch (err) {
            lastErr = err;
            epHandled = true;
            break;
          }
          try {
            const hdrs: Record<string, string> = {
              Authorization: `Bearer ${tok}`,
              "Content-Type": "application/vnd.ipld.car",
            };
            if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
            if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
            const r = await this.#request(
              ep,
              "POST",
              `${ep.baseUrl}/pins/v1/car`,
              hdrs,
              carPack.carBytes,
              1_048_576,
              pinTransferTimeoutMs(carPack.carBytes.byteLength),
            );
            if (r.status === 200 || r.status === 201) {
              ok++;
              epHandled = true;
              break;
            }
            if (r.status === 401 && !refreshed && this.#invalidateToken(ep, tok)) {
              refreshed = true;
              continue;
            }
            const err = new PinStatusError("POST /pins/v1/car", r.status, r.body);
            if (mode === "auto" && isCarFallbackError(err)) {
              fallback = true;
            } else {
              lastErr = err;
              epHandled = true;
            }
            break;
          } catch (err) {
            if (mode === "auto" && isCarFallbackError(err)) {
              fallback = true;
            } else {
              lastErr = err;
              epHandled = true;
            }
            break;
          }
        }
        if (epHandled) {
          continue;
        }
      }
      if (!prepared) {
        prepared = this.#prepareChunked(plaintext, key, chunkSize);
      }
      try {
        await this.#uploadChunkedTo(
          ep,
          prepared.desc.cid,
          prepared.manifestBytes,
          prepared.chunks,
          fallback ? 1 : (opts.concurrency ?? DEFAULT_CHUNKED_CONCURRENCY),
          fallback || callerKey,
        );
        ok++;
      } catch (err) {
        lastErr = err;
      }
    }
    if (ok === 0) throw lastErr ?? new Error("all pin endpoints failed");
    return prepared ? prepared.desc : carPack!.desc;
  }

  async #getBlockOn(ep: PinEndpointState, cidStr: string, maxBytes: number): Promise<Uint8Array> {
    const w = getWasm();
    const expectedCid = w.cidv1_from_base32(cidStr);
    let lastErr: unknown;
    let refreshed = false;
    for (let attempt = 0; attempt < 7; ) {
      const tok = await this.#ensureToken(ep);
      const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
      if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
      if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
      try {
        const r = await this.#request(ep, "GET", `${ep.baseUrl}/pins/v1/blocks/${cidStr}`, hdrs, undefined, maxBytes, pinBlockTimeoutMs(maxBytes));
        if (r.status === 200) {
          if (!w.cidv1_verify_bytes(expectedCid, r.body)) {
            throw new Error("block digest mismatch");
          }
          return r.body;
        }
        if (r.status === 401 && !refreshed && this.#invalidateToken(ep, tok)) {
          refreshed = true;
          continue;
        }
        const err = new PinStatusError("GET /pins/v1/blocks", r.status, r.body);
        if (r.status === 429 && attempt < 6) {
          lastErr = err;
          await sleepMs(pinBackoffMs(429, attempt));
          attempt++;
          continue;
        }
        if (isTransientPinError(err) && attempt < 2) {
          lastErr = err;
          await sleepMs(pinBackoffMs(r.status, attempt));
          attempt++;
          continue;
        }
        throw err;
      } catch (err) {
        if (!(err instanceof PinStatusError) && isTransientPinError(err) && attempt < 2) {
          lastErr = err;
          await sleepMs(pinBackoffMs(undefined, attempt));
          attempt++;
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error("GET /pins/v1/blocks failed");
  }

  async #downloadChunkedFrom(ep: PinEndpointState, desc: BlobDescriptor, concurrency: number): Promise<Uint8Array> {
    const w = getWasm();
    const manifestBytes = await this.#getBlockOn(ep, desc.cid, MAX_BLOCK_RESPONSE_BYTES);
    const manifest = JSON.parse(textDecoder.decode(manifestBytes)) as {
      v?: unknown;
      chunk_size?: unknown;
      size?: unknown;
      merkle_root?: unknown;
      chunks?: unknown;
    };
    if (
      manifest.v !== 1 ||
      manifest.chunk_size !== desc.chunk_size ||
      manifest.size !== desc.size ||
      manifest.merkle_root !== desc.merkle_root ||
      !Array.isArray(manifest.chunks)
    ) {
      throw new Error("manifest does not match descriptor");
    }
    const expectedCount = desc.size === 0 ? 1 : Math.ceil(desc.size / desc.chunk_size);
    if (manifest.chunks.length !== expectedCount || !manifest.chunks.every((x): x is string => typeof x === "string")) {
      throw new Error("manifest chunk count mismatch");
    }
    const chunkCids = manifest.chunks as string[];
    const canonCid = w.canonical_manifest_cid(desc.chunk_size, desc.size, desc.merkle_root, JSON.stringify(chunkCids));
    if (canonCid !== desc.cid) {
      throw new Error("manifest CID does not match descriptor");
    }
    const maxChunkBytes = desc.chunk_size + 16;
    const conc = Math.min(8, Math.max(1, concurrency));
    const encChunks: Uint8Array[] = [];
    for (let i = 0; i < chunkCids.length; i += conc) {
      const batch = chunkCids.slice(i, i + conc);
      const got = await Promise.all(batch.map((c) => this.#getBlockOn(ep, c, maxChunkBytes)));
      for (const b of got) encChunks.push(b);
    }
    // Fail-closed: verify full Merkle root BEFORE decrypting any chunk.
    const expectedRoot = base64UrlToBytes(desc.merkle_root);
    const computedRoot = ap2bMerkleRoot(encChunks);
    if (!ctEq32(computedRoot, expectedRoot)) {
      throw new Error("blob merkle_root mismatch");
    }
    const out = new Uint8Array(desc.size);
    let off = 0;
    for (let i = 0; i < expectedCount; i++) {
      const pt = w.decrypt_blob_chunk(desc.key, desc.chunk_size, desc.size, i, i + 1 === expectedCount, encChunks[i]);
      if (!pt) throw new Error("chunk decryption failed");
      if (off + pt.byteLength > out.byteLength) throw new Error("decrypted blob size mismatch");
      out.set(pt, off);
      off += pt.byteLength;
    }
    if (off !== desc.size) throw new Error("decrypted blob size mismatch");
    return out;
  }

  async getBlob(desc: BlobDescriptor, maxCarBytes?: number): Promise<Uint8Array> {
    return this.getBlobWithOptions(desc, { maxBytes: maxCarBytes, transferMode: "auto" });
  }

  async getBlobChunked(desc: BlobDescriptor, opts: PinTransferOptions = {}): Promise<Uint8Array> {
    return this.getBlobWithOptions(desc, { ...opts, transferMode: "chunked" });
  }

  async getBlobWithOptions(desc: BlobDescriptor, opts: PinTransferOptions = {}): Promise<Uint8Array> {
    const clean: BlobDescriptor = { ...desc };
    if (!this.#allowWireUrl) delete clean.url;
    const descJson = JSON.stringify(clean);
    const w = getWasm();
    w.cidv1_from_base32(clean.cid);
    const effMax = opts.maxBytes && opts.maxBytes > 0 ? Math.min(opts.maxBytes, MAX_BLOB_BYTES) : MAX_BLOB_BYTES;
    if (
      clean.v !== 1 ||
      !Number.isInteger(clean.chunk_size) ||
      clean.chunk_size < MIN_BLOB_CHUNK_SIZE ||
      clean.chunk_size > MAX_BLOB_CHUNK_SIZE ||
      !Number.isInteger(clean.size) ||
      clean.size < 0 ||
      clean.size > effMax
    ) {
      throw new Error("invalid blob descriptor or size exceeds maxBytes");
    }
    const carCap = Math.min(effMax, DEFAULT_MAX_CAR_BYTES);
    const estCar = estimatedCarBytes(clean.size, clean.chunk_size);
    const mode = opts.transferMode ?? "auto";
    const tryCar = mode === "car" || (mode === "auto" && estCar <= carCap);
    const carTimeoutBytes = Math.min(carCap, estCar + 65_536);
    let lastErr: unknown;
    for (const ep of this.#endpoints) {
      let fallback = false;
      let epHandled = false;
      if (tryCar) {
        let refreshed = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          let tok: string;
          try {
            tok = await this.#ensureToken(ep);
          } catch (err) {
            lastErr = err;
            epHandled = true;
            break;
          }
          try {
            const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
            if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
            if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
            const r = await this.#request(
              ep,
              "GET",
              `${ep.baseUrl}/pins/v1/car/${encodeURIComponent(clean.cid)}`,
              hdrs,
              undefined,
              carCap,
              pinTransferTimeoutMs(carTimeoutBytes),
            );
            if (r.status === 200) {
              try {
                return w.unpack_and_decrypt_car(r.body, descJson, carCap);
              } catch (err) {
                lastErr = err;
                epHandled = true;
                break;
              }
            }
            if (r.status === 401 && !refreshed && this.#invalidateToken(ep, tok)) {
              refreshed = true;
              continue;
            }
            const err = new PinStatusError("GET /pins/v1/car", r.status, r.body);
            if (mode === "auto" && isCarFallbackError(err)) {
              fallback = true;
            } else {
              lastErr = err;
              epHandled = true;
            }
            break;
          } catch (err) {
            if (mode === "auto" && isCarFallbackError(err)) {
              fallback = true;
            } else {
              lastErr = err;
              epHandled = true;
            }
            break;
          }
        }
      }
      if (epHandled || (!fallback && mode === "car")) continue;
      try {
        return await this.#downloadChunkedFrom(ep, clean, fallback ? 1 : (opts.concurrency ?? DEFAULT_CHUNKED_CONCURRENCY));
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("blob not found on any pin endpoint");
  }

  async putBlock(data: Uint8Array): Promise<string> {
    const w = getWasm();
    const cidStr = w.cidv1_to_base32(w.cidv1_raw_from_bytes(data));
    let ok = 0;
    let lastErr: unknown;
    for (const ep of this.#endpoints) {
      try {
        const tok = await this.#ensureToken(ep);
        const hdrs: Record<string, string> = {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/octet-stream",
        };
        if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
        if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
        const r = await this.#request(
          ep,
          "PUT",
          `${ep.baseUrl}/pins/v1/blocks/${cidStr}`,
          hdrs,
          data,
          65_536,
          pinBlockTimeoutMs(data.byteLength),
        );
        if (r.status === 200 || r.status === 201) ok++;
        else lastErr = new Error(`PUT /pins/v1/blocks returned status ${r.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    if (ok === 0) throw lastErr ?? new Error("all pin endpoints failed");
    return cidStr;
  }

  async getBlock(cidStr: string): Promise<Uint8Array> {
    const w = getWasm();
    const expectedCid = w.cidv1_from_base32(cidStr);
    let lastErr: unknown;
    for (const ep of this.#endpoints) {
      try {
        const tok = await this.#ensureToken(ep);
        const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
        if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
        if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
        const r = await this.#request(
          ep,
          "GET",
          `${ep.baseUrl}/pins/v1/blocks/${cidStr}`,
          hdrs,
          undefined,
          MAX_BLOCK_RESPONSE_BYTES,
          pinBlockTimeoutMs(MAX_BLOCK_RESPONSE_BYTES),
        );
        if (r.status !== 200) {
          lastErr = new Error(`GET /pins/v1/blocks returned status ${r.status}`);
          continue;
        }
        if (!w.cidv1_verify_bytes(expectedCid, r.body)) {
          lastErr = new Error("block digest mismatch");
          continue;
        }
        return r.body;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("block not found on any pin endpoint");
  }

  async hasBlock(cidStr: string): Promise<boolean> {
    const w = getWasm();
    w.cidv1_from_base32(cidStr);
    for (const ep of this.#endpoints) {
      try {
        const tok = await this.#ensureToken(ep);
        const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
        if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
        if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
        const r = await this.#request(ep, "HEAD", `${ep.baseUrl}/pins/v1/blocks/${cidStr}`, hdrs, undefined, 4096);
        if (r.status === 200) return true;
      } catch {}
    }
    return false;
  }

  async deletePin(cidStr: string): Promise<void> {
    const w = getWasm();
    w.cidv1_from_base32(cidStr);
    let ok = false;
    let lastErr: unknown;
    for (const ep of this.#endpoints) {
      try {
        const tok = await this.#ensureToken(ep);
        const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
        if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
        if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
        const r = await this.#request(ep, "DELETE", `${ep.baseUrl}/pins/v1/pins/${cidStr}`, hdrs, undefined, 65_536);
        if (r.status === 200 || r.status === 204) ok = true;
        else lastErr = new Error(`DELETE /pins/v1/pins returned status ${r.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    if (!ok) throw lastErr ?? new Error("deletePin failed");
  }

  toString(): string { return "PinClient(<redacted>)"; }
  toJSON(): string { return "PinClient(<redacted>)"; }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return "PinClient(<redacted>)"; }
}

export class PinBlobStore implements BlobStoreAdapter {
  readonly #client: PinClient;
  readonly #chunkSize: number;

  constructor(client: PinClient, chunkSize = DEFAULT_BLOB_CHUNK_SIZE) {
    this.#client = client;
    this.#chunkSize = chunkSize;
  }

  put(data: Uint8Array): Promise<BlobDescriptor> {
    return this.#client.putBlob(data, this.#chunkSize);
  }

  get(desc: BlobDescriptor): Promise<Uint8Array> {
    return this.#client.getBlob(desc);
  }
}

// ---------------------------------------------------------------------------
// Resumable AP2F v1 live DataChannel streaming
// ---------------------------------------------------------------------------

interface DecodedAp2f {
  kind: number;
  transfer_id_b64: string;
  index: number;
  total: number;
  target_peer: string | null;
  body_b64: string;
}

export class BlobSender {
  readonly transferId: Uint8Array;
  readonly transferIdHex: string;
  readonly targetPeer: string;
  readonly descriptor: BlobDescriptor;
  readonly #encChunks: Uint8Array[];
  readonly #proofs: Uint8Array[];
  readonly #windowChunks: number;
  #nextToSend = 0;
  #rangeEnd: number;
  #ackedContiguous = 0;
  #highWaterSent = 0;
  #rangeRequests = 0;
  readonly #maxRangeRequests: number;

  constructor(targetPeer: string, plaintext: Uint8Array, chunkSize = DEFAULT_BLOB_CHUNK_SIZE, windowChunks = DEFAULT_STREAM_WINDOW_CHUNKS) {
    const w = getWasm();
    this.transferId = randomBytes(16);
    this.transferIdHex = bytesToHex(this.transferId);
    this.targetPeer = targetPeer;
    this.#windowChunks = Math.max(1, windowChunks);
    const key = w.generate_blob_key();
    const totalSize = plaintext.byteLength;
    const count = totalSize === 0 ? 1 : Math.ceil(totalSize / chunkSize);
    const encChunks: Uint8Array[] = [];
    const chunkCids: string[] = [];
    for (let i = 0; i < count; i++) {
      const slice = totalSize === 0 ? new Uint8Array(0) : plaintext.subarray(i * chunkSize, Math.min(totalSize, (i + 1) * chunkSize));
      const ct = w.encrypt_blob_chunk(key, chunkSize, totalSize, i, i + 1 === count, slice);
      encChunks.push(ct);
      chunkCids.push(w.cidv1_to_base32(w.cidv1_raw_from_bytes(ct)));
    }
    const leavesJson = JSON.stringify(encChunks.map((c) => bytesToBase64(c)));
    const rootB64Url = bytesToBase64Url(w.blob_merkle_root(leavesJson));
    const manifestCid = w.canonical_manifest_cid(chunkSize, totalSize, rootB64Url, JSON.stringify(chunkCids));
    const proofs = encChunks.map((_, i) => w.blob_merkle_proof(leavesJson, i));
    this.#encChunks = encChunks;
    this.#proofs = proofs;
    this.#rangeEnd = count;
    this.#maxRangeRequests = Math.max(16, count * 2);
    this.descriptor = {
      v: 1,
      cid: manifestCid,
      key,
      size: totalSize,
      merkle_root: rootB64Url,
      chunk_size: chunkSize,
    };
  }

  offerFrame(): Uint8Array {
    return getWasm().encode_ap2f_frame(
      0x01,
      this.transferId,
      0,
      this.#encChunks.length,
      this.targetPeer,
      textEncoder.encode(JSON.stringify(this.descriptor)),
    );
  }

  handleFrame(fromPeer: string, raw: Uint8Array): Uint8Array[] {
    try {
      if (fromPeer !== this.targetPeer) return [];
      const decJson = getWasm().decode_ap2f_frame(raw);
      if (!decJson) return [];
      const frame = JSON.parse(decJson) as DecodedAp2f;
      if (bytesToHex(base64ToBytes(frame.transfer_id_b64)) !== this.transferIdHex) return [];
      if (!frame.target_peer || frame.target_peer === this.targetPeer) return [];
      const body = base64ToBytes(frame.body_b64);
      const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      if (frame.kind === 0x02 && body.byteLength === 8) {
        if (this.#rangeRequests >= this.#maxRangeRequests) return [];
        const start = dv.getUint32(0, false);
        const end = Math.min(dv.getUint32(4, false), this.#encChunks.length);
        if (start >= end) return [];
        this.#rangeRequests++;
        this.#nextToSend = start;
        this.#rangeEnd = end;
        this.#ackedContiguous = start;
        this.#highWaterSent = Math.max(this.#highWaterSent, start);
        return this.drainWindow();
      }
      if (frame.kind === 0x04 && body.byteLength === 4) {
        const next = dv.getUint32(0, false);
        if (next > this.#highWaterSent || next <= this.#ackedContiguous) return [];
        this.#ackedContiguous = next;
        if (this.#ackedContiguous === this.#encChunks.length && this.#highWaterSent === this.#encChunks.length) {
          return [
            getWasm().encode_ap2f_frame(0x05, this.transferId, this.#encChunks.length, this.#encChunks.length, this.targetPeer, new Uint8Array(0)),
          ];
        }
        return this.drainWindow();
      }
      return [];
    } catch {
      return [];
    }
  }

  drainWindow(): Uint8Array[] {
    const out: Uint8Array[] = [];
    const w = getWasm();
    while (
      this.#nextToSend < this.#rangeEnd &&
      this.#nextToSend >= this.#ackedContiguous &&
      this.#nextToSend - this.#ackedContiguous < this.#windowChunks &&
      out.length < this.#windowChunks
    ) {
      const i = this.#nextToSend++;
      this.#highWaterSent = Math.max(this.#highWaterSent, this.#nextToSend);
      const proof = this.#proofs[i];
      const ct = this.#encChunks[i];
      const body = new Uint8Array(2 + proof.byteLength + ct.byteLength);
      body[0] = (proof.byteLength >>> 8) & 0xff;
      body[1] = proof.byteLength & 0xff;
      body.set(proof, 2);
      body.set(ct, 2 + proof.byteLength);
      out.push(w.encode_ap2f_frame(0x03, this.transferId, i, this.#encChunks.length, this.targetPeer, body));
    }
    return out;
  }
}

interface IncomingTransfer {
  fromPeer: string;
  tidHex: string;
  desc: BlobDescriptor;
  expectedRoot: Uint8Array;
  totalChunks: number;
  verifiedChunks: Map<number, { cid: string; pt: Uint8Array }>;
  complete: boolean;
  seq: number;
}

export class BlobReceiver {
  readonly #selfPeer: string;
  readonly #maxBlobBytes: number;
  readonly #maxConcurrent: number;
  #seq = 0;
  readonly #transfers = new Map<string, IncomingTransfer>();

  constructor(selfPeer: string, maxBlobBytes = DEFAULT_MAX_STREAM_BLOB_BYTES, maxConcurrent = DEFAULT_MAX_CONCURRENT_TRANSFERS) {
    this.#selfPeer = selfPeer;
    this.#maxBlobBytes = maxBlobBytes;
    this.#maxConcurrent = Math.max(1, maxConcurrent);
  }

  #slotKey(fromPeer: string, tidHex: string): string {
    return `${fromPeer}|${tidHex}`;
  }

  #nextContiguous(tr: IncomingTransfer): number {
    let n = 0;
    while (tr.verifiedChunks.has(n)) n++;
    return n;
  }

  #evictForPeer(peer: string): void {
    let peerCount = 0;
    for (const v of this.#transfers.values()) {
      if (v.fromPeer === peer) peerCount++;
    }
    const evictFrom = (targetPeer: string): boolean => {
      let victimKey: string | null = null;
      let victimSeq = Number.POSITIVE_INFINITY;
      let victimIncomplete = false;
      for (const [k, v] of this.#transfers) {
        if (v.fromPeer !== targetPeer) continue;
        const inc = !v.complete;
        if (
          victimKey === null ||
          (inc && !victimIncomplete) ||
          (inc === victimIncomplete && v.seq < victimSeq)
        ) {
          victimKey = k;
          victimSeq = v.seq;
          victimIncomplete = inc;
        }
      }
      if (victimKey !== null) {
        this.#transfers.delete(victimKey);
        return true;
      }
      return false;
    };
    if (peerCount >= this.#maxConcurrent) {
      if (evictFrom(peer)) return;
    }
    if (this.#transfers.size >= this.#maxConcurrent * 8) {
      const counts = new Map<string, number>();
      for (const v of this.#transfers.values()) {
        counts.set(v.fromPeer, (counts.get(v.fromPeer) ?? 0) + 1);
      }
      let heavyPeer: string | null = null;
      let maxCnt = 0;
      for (const [p, c] of counts) {
        if (c > maxCnt) {
          heavyPeer = p;
          maxCnt = c;
        }
      }
      if (heavyPeer !== null) evictFrom(heavyPeer);
    }
  }

  resumeRequest(transferIdHex: string): Uint8Array | null {
    let tr: IncomingTransfer | null = null;
    for (const v of this.#transfers.values()) {
      if (v.tidHex === transferIdHex && !v.complete && (tr === null || v.seq > tr.seq)) {
        tr = v;
      }
    }
    if (!tr) return null;
    const start = this.#nextContiguous(tr);
    const body = new Uint8Array(8);
    const dv = new DataView(body.buffer);
    dv.setUint32(0, start, false);
    dv.setUint32(4, tr.totalChunks, false);
    return getWasm().encode_ap2f_frame(0x02, hexToBytes(transferIdHex), start, tr.totalChunks, tr.fromPeer, body);
  }

  takeCompleted(transferIdHex: string): Uint8Array | null {
    let bestKey: string | null = null;
    let best: IncomingTransfer | null = null;
    for (const [k, v] of this.#transfers) {
      if (v.tidHex === transferIdHex && v.complete && (best === null || v.seq > best.seq)) {
        bestKey = k;
        best = v;
      }
    }
    if (!bestKey || !best) return null;
    this.#transfers.delete(bestKey);
    const out = new Uint8Array(best.desc.size);
    let off = 0;
    for (let i = 0; i < best.totalChunks; i++) {
      const part = best.verifiedChunks.get(i);
      if (!part) return null;
      out.set(part.pt, off);
      off += part.pt.byteLength;
    }
    return out;
  }

  handleFrame(fromPeer: string, raw: Uint8Array): { replies: Uint8Array[]; completedTransferId: string | null } {
    try {
      if (!fromPeer || fromPeer === this.#selfPeer) {
        return { replies: [], completedTransferId: null };
      }
      const w = getWasm();
      const decJson = w.decode_ap2f_frame(raw);
      if (!decJson) return { replies: [], completedTransferId: null };
      const frame = JSON.parse(decJson) as DecodedAp2f;
      if (frame.target_peer !== this.#selfPeer) {
        return { replies: [], completedTransferId: null };
      }
      const tidBytes = base64ToBytes(frame.transfer_id_b64);
      const tidHex = bytesToHex(tidBytes);
      const slotKey = this.#slotKey(fromPeer, tidHex);
      const body = base64ToBytes(frame.body_b64);
      if (frame.kind === 0x01) {
        const canonical = w.validate_blob_descriptor_json(body, this.#maxBlobBytes, false);
        if (!canonical) return { replies: [], completedTransferId: null };
        const desc = JSON.parse(canonical) as BlobDescriptor;
        const existing = this.#transfers.get(slotKey);
        if (existing) {
          if (existing.complete) return { replies: [], completedTransferId: null };
          const start = this.#nextContiguous(existing);
          const rb = new Uint8Array(8);
          const dv = new DataView(rb.buffer);
          dv.setUint32(0, start, false);
          dv.setUint32(4, existing.totalChunks, false);
          return { replies: [w.encode_ap2f_frame(0x02, tidBytes, start, existing.totalChunks, fromPeer, rb)], completedTransferId: null };
        }
        this.#evictForPeer(fromPeer);
        const totalChunks = desc.size === 0 ? 1 : Math.ceil(desc.size / desc.chunk_size);
        const expectedRoot = base64UrlToBytes(desc.merkle_root);
        if (expectedRoot.byteLength !== 32) return { replies: [], completedTransferId: null };
        this.#seq++;
        this.#transfers.set(slotKey, {
          fromPeer,
          tidHex,
          desc,
          expectedRoot,
          totalChunks,
          verifiedChunks: new Map(),
          complete: false,
          seq: this.#seq,
        });
        const rb = new Uint8Array(8);
        const dv = new DataView(rb.buffer);
        dv.setUint32(0, 0, false);
        dv.setUint32(4, totalChunks, false);
        return { replies: [w.encode_ap2f_frame(0x02, tidBytes, 0, totalChunks, fromPeer, rb)], completedTransferId: null };
      }
      if (frame.kind === 0x03) {
        const tr = this.#transfers.get(slotKey);
        if (!tr || tr.complete || frame.index >= tr.totalChunks || body.byteLength < 2) {
          return { replies: [], completedTransferId: null };
        }
        const proofLen = (body[0] << 8) | body[1];
        if (body.byteLength < 2 + proofLen) return { replies: [], completedTransferId: null };
        const proof = body.subarray(2, 2 + proofLen);
        const ct = body.subarray(2 + proofLen);
        if (!w.verify_blob_merkle_proof(ct, proof, tr.expectedRoot)) {
          return { replies: [], completedTransferId: null };
        }
        const pt = w.decrypt_blob_chunk(tr.desc.key, tr.desc.chunk_size, tr.desc.size, frame.index, frame.index + 1 === tr.totalChunks, ct);
        if (!pt) return { replies: [], completedTransferId: null };
        if (!tr.verifiedChunks.has(frame.index)) {
          const cid = w.cidv1_to_base32(w.cidv1_raw_from_bytes(ct));
          tr.verifiedChunks.set(frame.index, { cid, pt });
        }
        const next = this.#nextContiguous(tr);
        let completedTransferId: string | null = null;
        if (next === tr.totalChunks) {
          const cids: string[] = [];
          for (let i = 0; i < tr.totalChunks; i++) {
            cids.push(tr.verifiedChunks.get(i)!.cid);
          }
          const expectedCid = w.canonical_manifest_cid(tr.desc.chunk_size, tr.desc.size, tr.desc.merkle_root, JSON.stringify(cids));
          if (expectedCid !== tr.desc.cid) {
            this.#transfers.delete(slotKey);
            return { replies: [], completedTransferId: null };
          }
          tr.complete = true;
          completedTransferId = tidHex;
        }
        const ackBody = new Uint8Array(4);
        new DataView(ackBody.buffer).setUint32(0, next, false);
        return {
          replies: [w.encode_ap2f_frame(0x04, tidBytes, next, tr.totalChunks, fromPeer, ackBody)],
          completedTransferId,
        };
      }
      if (frame.kind === 0x06) {
        this.#transfers.delete(slotKey);
      }
      return { replies: [], completedTransferId: null };
    } catch {
      return { replies: [], completedTransferId: null };
    }
  }
}
