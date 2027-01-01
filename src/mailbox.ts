import { getWasm } from "./wasm.js";
import { base64ToBytes, bytesToBase64, NamespaceConfig, RevocationStore, RoomSecret } from "./crypto.js";
import { nodeHttpRequest } from "./proxy.js";
import type { MailboxRotationOptions, ProxyOptions, RevocationTombstone } from "./types.js";

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

async function readFetchLimited(resp: Response, maxBytes: number, label: string): Promise<Uint8Array> {
  const cl = Number(resp.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await resp.body?.cancel(); } catch {}
    throw new Error(`${label} response exceeded size limit`);
  }
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`${label} response exceeded size limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export class MailboxToken {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly room?: string;

  constructor(token: string, expiresAtMs: number, room?: string) {
    this.token = token;
    this.expiresAtMs = expiresAtMs;
    this.room = room;
  }

  toString(): string {
    return "MailboxToken(<redacted>)";
  }

  toJSON(): string {
    return "MailboxToken(<redacted>)";
  }

  [INSPECT](): string {
    return "MailboxToken(<redacted>)";
  }
}

export interface MailboxTokenProvider {
  token(baseUrl: string, room?: string): Promise<MailboxToken>;
  invalidate(baseUrl: string, room?: string, failedToken?: string): Promise<void> | void;
  configuredProxyUrl?(): string | undefined;
}

export interface OpenMintMailboxTokenProviderOptions {
  originHeader?: string;
  hostHeader?: string;
  proxy?: ProxyOptions;
  ttlSeconds?: number;
  scopeToRoom?: boolean;
  renewBeforeSeconds?: number;
  nowMs?: () => number;
}

function isOnionUrl(raw: string): boolean {
  try {
    return new URL(raw).hostname.replace(/\.$/, "").toLowerCase().endsWith(".onion");
  } catch {
    return raw.toLowerCase().includes(".onion");
  }
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    typeof process.versions.node === "string"
  );
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

export class OpenMintMailboxTokenProvider implements MailboxTokenProvider {
  readonly #originHeader?: string;
  readonly #hostHeader?: string;
  readonly #proxy?: ProxyOptions;
  readonly #ttlSeconds?: number;
  readonly #scopeToRoom: boolean;
  readonly #renewBeforeMs: number;
  readonly #nowMs: () => number;
  readonly #cache = new Map<string, MailboxToken>();
  readonly #inflight = new Map<string, Promise<MailboxToken>>();

  constructor(opts: OpenMintMailboxTokenProviderOptions = {}) {
    this.#originHeader = opts.originHeader;
    this.#hostHeader = opts.hostHeader;
    this.#proxy = opts.proxy;
    this.#ttlSeconds = opts.ttlSeconds;
    this.#scopeToRoom = Boolean(opts.scopeToRoom);
    this.#renewBeforeMs = Math.max(0, opts.renewBeforeSeconds ?? 300) * 1000;
    this.#nowMs = opts.nowMs ?? (() => Date.now());
  }

  configuredProxyUrl(): string | undefined {
    return this.#proxy?.url;
  }

  #cacheKey(baseUrl: string, room?: string): string {
    const norm = baseUrl.replace(/\/+$/, "");
    return this.#scopeToRoom && room ? `${norm}|${room}` : `${norm}|*`;
  }

  async token(baseUrl: string, room?: string): Promise<MailboxToken> {
    const norm = baseUrl.replace(/\/+$/, "");
    if (isOnionUrl(norm) && !this.#proxy) {
      throw new Error(".onion mailbox-credentials endpoint requires a proxy");
    }
    const key = this.#cacheKey(norm, room);
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAtMs - this.#nowMs() > this.#renewBeforeMs) {
      return cached;
    }
    const pending = this.#inflight.get(key);
    if (pending) return pending;

    const p = (async () => {
      const isNode = isNodeRuntime();
      if (!isNode && (this.#proxy || this.#hostHeader || this.#originHeader)) {
        throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
      }
      const query: string[] = [];
      if (this.#scopeToRoom && room) query.push(`room=${encodeURIComponent(room)}`);
      if (this.#ttlSeconds !== undefined) query.push(`ttl=${this.#ttlSeconds}`);
      const url = `${norm}/mailbox-credentials${query.length ? `?${query.join("&")}` : ""}`;
      const hdrs: Record<string, string> = {};
      if (this.#hostHeader) hdrs["Host"] = this.#hostHeader;
      if (this.#originHeader) hdrs["Origin"] = this.#originHeader;

      let status: number;
      let body: Uint8Array;
      if (isNode && (this.#proxy || this.#hostHeader || this.#originHeader)) {
        const resp = await nodeHttpRequest("GET", url, hdrs, undefined, this.#proxy, 65_536, MAILBOX_META_TIMEOUT_MS);
        status = resp.status;
        body = resp.body;
      } else {
        const resp = await fetch(url, {
          method: "GET",
          headers: hdrs,
          redirect: "error",
          signal: AbortSignal.timeout(MAILBOX_META_TIMEOUT_MS),
        });
        status = resp.status;
        body = await readFetchLimited(resp, 65_536, "mailbox-credentials");
      }
      if (status < 200 || status >= 300) {
        throw new Error(`mailbox-credentials returned ${status}`);
      }
      const parsed = JSON.parse(new TextDecoder().decode(body)) as {
        token?: string;
        ttl?: number;
        ttl_s?: number;
        expires_at?: number;
        room?: string;
      };
      if (!parsed.token || !parsed.token.trim() || hasControlChars(parsed.token)) {
        throw new Error("mailbox-credentials missing or invalid token");
      }
      let expiresAtMs: number;
      if (typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at)) {
        expiresAtMs = parsed.expires_at * 1000;
      } else {
        const rawTtl = Number(parsed.ttl ?? parsed.ttl_s ?? 3600);
        const ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.min(rawTtl, 86_400) : 3600;
        expiresAtMs = this.#nowMs() + ttl * 1000;
      }
      const tok = new MailboxToken(parsed.token, expiresAtMs, parsed.room);
      this.#cache.set(key, tok);
      return tok;
    })();
    this.#inflight.set(key, p);
    try {
      return await p;
    } finally {
      if (this.#inflight.get(key) === p) {
        this.#inflight.delete(key);
      }
    }
  }

  invalidate(baseUrl: string, room?: string, failedToken?: string): void {
    const key = this.#cacheKey(baseUrl, room);
    const cur = this.#cache.get(key);
    if (failedToken !== undefined && cur && cur.token !== failedToken) {
      return;
    }
    this.#cache.delete(key);
  }
}

export interface CustomMailboxTokenProviderOptions {
  fetcher: (baseUrl: string, room?: string) => Promise<MailboxToken>;
  scopeToRoom?: boolean;
  renewBeforeSeconds?: number;
  nowMs?: () => number;
}

export class CustomMailboxTokenProvider implements MailboxTokenProvider {
  readonly #fetcher: (baseUrl: string, room?: string) => Promise<MailboxToken>;
  readonly #scopeToRoom: boolean;
  readonly #renewBeforeMs: number;
  readonly #nowMs: () => number;
  readonly #cache = new Map<string, MailboxToken>();
  readonly #inflight = new Map<string, Promise<MailboxToken>>();

  constructor(opts: CustomMailboxTokenProviderOptions) {
    this.#fetcher = opts.fetcher;
    this.#scopeToRoom = Boolean(opts.scopeToRoom);
    this.#renewBeforeMs = Math.max(0, opts.renewBeforeSeconds ?? 30) * 1000;
    this.#nowMs = opts.nowMs ?? (() => Date.now());
  }

  #cacheKey(baseUrl: string, room?: string): string {
    const norm = baseUrl.replace(/\/+$/, "");
    return this.#scopeToRoom && room ? `${norm}|${room}` : `${norm}|*`;
  }

  async token(baseUrl: string, room?: string): Promise<MailboxToken> {
    const norm = baseUrl.replace(/\/+$/, "");
    const key = this.#cacheKey(norm, room);
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAtMs - this.#nowMs() > this.#renewBeforeMs) {
      return cached;
    }
    const pending = this.#inflight.get(key);
    if (pending) return pending;
    const reqRoom = this.#scopeToRoom ? room : undefined;
    const p = this.#fetcher(norm, reqRoom).then((tok) => {
      this.#cache.set(key, tok);
      return tok;
    });
    this.#inflight.set(key, p);
    try {
      return await p;
    } finally {
      if (this.#inflight.get(key) === p) {
        this.#inflight.delete(key);
      }
    }
  }

  invalidate(baseUrl: string, room?: string, failedToken?: string): void {
    const key = this.#cacheKey(baseUrl, room);
    const cur = this.#cache.get(key);
    if (failedToken !== undefined && cur && cur.token !== failedToken) {
      return;
    }
    this.#cache.delete(key);
  }
}

export interface MailboxEndpoint {
  baseUrl: string;
  hostHeader?: string;
  originHeader?: string;
  token?: string;
  tokenProvider?: MailboxTokenProvider;
  proxy?: ProxyOptions;
}

export interface MailboxEnvelope {
  endpointIndex: number;
  bucket: string;
  seq: string;
  id?: string;
  timestampMs?: number;
  kind: string;
  payload: unknown;
  binaryData?: Uint8Array;
}

export interface MailboxReplayOptions {
  bucket?: string;
  after?: string;
  before?: string;
  limit?: number;
  endpointIndex?: number;
}

export interface MailboxReplayPage {
  items: MailboxEnvelope[];
  hasMore: boolean;
  oldestSeq?: string;
  latestSeq?: string;
  gap: boolean;
}

function normalizeDecimalSeq(s: string, label: string): string {
  const d = s.trim();
  if (!/^\d+$/.test(d)) {
    throw new Error(`${label} must be an unsigned decimal integer string`);
  }
  return d.replace(/^0+/, "") || "0";
}

function valueToEnvelope(
  endpointIndex: number,
  bucket: string,
  seq: string,
  value: Record<string, unknown>,
): MailboxEnvelope {
  const kind = typeof value["kind"] === "string" ? value["kind"] : "msg";
  const id = typeof value["id"] === "string" ? value["id"] : undefined;
  const tsRaw = value["ts"] ?? value["timestamp_ms"];
  const timestampMs = typeof tsRaw === "number" && Number.isFinite(tsRaw) ? tsRaw : undefined;
  let binaryData: Uint8Array | undefined;
  if (kind === "bin" && typeof value["d"] === "string") {
    try {
      binaryData = base64ToBytes(value["d"]);
    } catch {}
  }
  return { endpointIndex, bucket, seq, id, timestampMs, kind, payload: value, binaryData };
}

const MAILBOX_META_TIMEOUT_MS = 30_000;
const MAILBOX_POLL_TIMEOUT_MS = 60_000;
const MAILBOX_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAILBOX_DEFAULT_PAGE_LIMIT = 50;
const MAILBOX_SLOW_PAGE_LIMIT = 5;
const MAILBOX_MAX_PAGES_PER_BUCKET = 64;

function mailboxDepositTimeoutMs(bytes: number): number {
  return Math.max(30_000, Math.ceil(Math.max(0, bytes) / 1024) * 1000) + 15_000;
}

function isTimeoutErr(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  return name === "TimeoutError" || name === "AbortError" || /timed?\s*out|timeout|aborted/i.test(msg);
}

export interface MailboxClientOptions {
  baseUrl?: string;
  /** Optional list of `1..N` independent mailbox endpoints for multi-operator striping. */
  endpoints?: MailboxEndpoint[];
  config: NamespaceConfig;
  secret: RoomSecret;
  rotation?: MailboxRotationOptions;
  hostHeader?: string;
  originHeader?: string;
  token?: string;
  tokenProvider?: MailboxTokenProvider;
  cursorsJson?: string;
  proxy?: ProxyOptions;
  revocations?: RevocationStore;
  pollTimeoutMs?: number;
}

interface EndpointState {
  index: number;
  id: string;
  baseUrl: string;
  hostHeader?: string;
  originHeader?: string;
  proxy?: ProxyOptions;
  token?: string;
  tokenExpiresMs: number;
  tokenProvider?: MailboxTokenProvider;
  pageLimit: number;
}

export class MailboxClient {
  readonly #cfg: NamespaceConfig;
  readonly #revocations?: RevocationStore;
  readonly #endpoints: EndpointState[];
  readonly #engine: InstanceType<ReturnType<typeof getWasm>["WasmMailboxEngine"]>;
  readonly #pollTimeoutMs: number;
  #disposed = false;

  constructor(opts: MailboxClientOptions) {
    const isNode = isNodeRuntime();
    const multi = Boolean(opts.endpoints && opts.endpoints.length > 1);
    const resolved: MailboxEndpoint[] =
      opts.endpoints && opts.endpoints.length > 0
        ? opts.endpoints.map((ep) => ({
            baseUrl: ep.baseUrl,
            hostHeader: multi ? ep.hostHeader : (ep.hostHeader ?? opts.hostHeader),
            originHeader: ep.originHeader ?? opts.originHeader,
            token: multi ? ep.token : (ep.token ?? opts.token),
            tokenProvider: ep.tokenProvider ?? opts.tokenProvider,
            proxy: ep.proxy ?? opts.proxy,
          }))
        : opts.baseUrl
          ? [
              {
                baseUrl: opts.baseUrl,
                hostHeader: opts.hostHeader,
                originHeader: opts.originHeader,
                token: opts.token,
                tokenProvider: opts.tokenProvider,
                proxy: opts.proxy,
              },
            ]
          : [];
    if (resolved.length === 0) {
      throw new Error("at least one mailbox endpoint is required");
    }
    const anyProxy = resolved.some((ep) => ep.proxy);
    for (const ep of resolved) {
      if (!ep.baseUrl || !ep.baseUrl.trim()) {
        throw new Error("mailbox endpoint baseUrl must not be empty");
      }
      if (isOnionUrl(ep.baseUrl) && !ep.proxy) {
        throw new Error(".onion mailbox endpoint requires a proxy");
      }
      if (anyProxy && !ep.proxy) {
        throw new Error("cannot mix proxied and direct mailbox endpoints");
      }
      if (ep.tokenProvider?.configuredProxyUrl) {
        const provProxy = ep.tokenProvider.configuredProxyUrl();
        if (provProxy !== ep.proxy?.url) {
          throw new Error("token provider proxy configuration must match mailbox endpoint proxy");
        }
      }
    }
    this.#endpoints = resolved.map((ep, idx) => {
      if (!isNode && (ep.proxy || ep.hostHeader || ep.originHeader)) {
        throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
      }
      const baseUrl = ep.baseUrl.replace(/\/+$/, "");
      return {
        index: idx,
        id: `${idx}:${baseUrl}`,
        baseUrl,
        hostHeader: ep.hostHeader,
        originHeader: ep.originHeader,
        proxy: ep.proxy,
        token: ep.token,
        tokenExpiresMs: ep.token && ep.token.trim().length > 0 ? Number.POSITIVE_INFINITY : 0,
        tokenProvider: ep.tokenProvider,
        pageLimit: MAILBOX_DEFAULT_PAGE_LIMIT,
      };
    });
    const rot = opts.rotation ?? { mode: "daily_utc", lookbackDays: 7 };
    const lookback = rot.mode === "daily_utc" ? (rot.lookbackDays ?? 7) : 0;
    this.#cfg = opts.config;
    this.#revocations = opts.revocations;
    this.#pollTimeoutMs =
      opts.pollTimeoutMs && opts.pollTimeoutMs > 0
        ? Math.max(50, opts.pollTimeoutMs)
        : MAILBOX_POLL_TIMEOUT_MS;
    this.#engine = new (getWasm().WasmMailboxEngine)(
      opts.config.raw,
      opts.secret.raw,
      rot.mode,
      lookback,
    );
    if (opts.cursorsJson) {
      this.#engine.import_cursors_json(opts.cursorsJson);
    }
  }

  exportCursorsJson(): string {
    this.#ensureOpen();
    return this.#engine.export_cursors_json();
  }

  importCursorsJson(cursorsJson: string): void {
    this.#ensureOpen();
    this.#engine.import_cursors_json(cursorsJson);
  }

  setCursor(bucket: string, seqDecimal: string, endpointIndex = 0): void {
    this.#ensureOpen();
    const ep = this.#endpoints[endpointIndex];
    if (!ep) throw new Error(`invalid endpoint index: ${endpointIndex}`);
    this.#engine.set_cursor_for(ep.id, bucket, seqDecimal);
  }

  activeBuckets(nowUnixS?: number, endpointIndex = 0): string[] {
    this.#ensureOpen();
    const ep = this.#endpoints[endpointIndex];
    if (!ep) throw new Error(`invalid endpoint index: ${endpointIndex}`);
    const nowS = nowUnixS ?? Math.floor(Date.now() / 1000);
    const targets = JSON.parse(this.#engine.poll_targets_for_json(ep.id, nowS)) as Array<{
      bucket: string;
    }>;
    return targets.map((t) => t.bucket);
  }

  async #request(
    ep: EndpointState,
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: Uint8Array,
    timeoutMs = MAILBOX_META_TIMEOUT_MS,
  ): Promise<{ status: number; body: Uint8Array }> {
    const isNode = isNodeRuntime();
    if (!isNode && (ep.proxy || ep.hostHeader || ep.originHeader)) {
      throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
    }
    if (isNode && (ep.proxy || ep.hostHeader || ep.originHeader)) {
      return nodeHttpRequest(method, url, headers, body, ep.proxy, MAILBOX_MAX_RESPONSE_BYTES, timeoutMs);
    }
    const resp = await fetch(url, {
      method,
      headers,
      redirect: "error",
      body: body ? (body as BodyInit) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const outBody = await readFetchLimited(resp, MAILBOX_MAX_RESPONSE_BYTES, "mailbox");
    return { status: resp.status, body: outBody };
  }

  async #ensureToken(ep: EndpointState, room?: string): Promise<string> {
    if (ep.tokenProvider) {
      return (await ep.tokenProvider.token(ep.baseUrl, room)).token;
    }
    if (ep.token && ep.token.trim().length > 0 && Date.now() + 30_000 < ep.tokenExpiresMs) {
      return ep.token;
    }
    const url = `${ep.baseUrl}/mailbox-credentials`;
    const hdrs: Record<string, string> = {};
    if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
    if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
    const resp = await this.#request(ep, "GET", url, hdrs);
    if (resp.status !== 200) {
      throw new Error(`mailbox-credentials returned ${resp.status}`);
    }
    const parsed = JSON.parse(new TextDecoder().decode(resp.body)) as {
      token?: string;
      ttl?: number;
      ttl_s?: number;
    };
    if (!parsed.token || !parsed.token.trim()) {
      throw new Error("mailbox-credentials missing or empty token");
    }
    const rawTtl = Number(parsed.ttl ?? parsed.ttl_s ?? 3600);
    const ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 3600;
    ep.token = parsed.token;
    ep.tokenExpiresMs = Date.now() + ttl * 1000;
    return parsed.token;
  }

  async #invalidateToken(ep: EndpointState, room: string | undefined, failedToken: string): Promise<void> {
    if (ep.tokenProvider) {
      await ep.tokenProvider.invalidate(ep.baseUrl, room, failedToken);
      return;
    }
    if (ep.token === failedToken && ep.tokenExpiresMs !== Number.POSITIVE_INFINITY) {
      ep.token = undefined;
      ep.tokenExpiresMs = 0;
    }
  }

  async depositJson(payload: unknown): Promise<{ bucket: string; seq: string }> {
    const inner = JSON.stringify({ kind: "msg", payload });
    return this.#depositInner(inner);
  }

  async depositBinary(data: Uint8Array): Promise<{ bucket: string; seq: string }> {
    const inner = JSON.stringify({ kind: "bin", d: bytesToBase64(data) });
    return this.#depositInner(inner);
  }

  async depositRevocation(tombstone: RevocationTombstone): Promise<{ bucket: string; seq: string }> {
    const inner = JSON.stringify({ kind: "revoke", tombstone });
    return this.#depositInner(inner);
  }

  async #depositInner(innerJson: string): Promise<{ bucket: string; seq: string }> {
    this.#ensureOpen();
    const nowS = Math.floor(Date.now() / 1000);
    const dep = JSON.parse(this.#engine.build_deposit_json(nowS, innerJson)) as {
      bucket: string;
      mailbox_room_id: string;
      blob_b64: string;
    };
    const blob = base64ToBytes(dep.blob_b64);
    const results = await Promise.all(
      this.#endpoints.map(async (ep) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const tok = await this.#ensureToken(ep, dep.mailbox_room_id);
          const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
          if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
          if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
          const url = `${ep.baseUrl}/mailbox/v1/rooms/${encodeURIComponent(dep.mailbox_room_id)}/messages`;
          const resp = await this.#request(ep, "POST", url, hdrs, blob, mailboxDepositTimeoutMs(blob.byteLength));
          if (resp.status === 401 && attempt === 0) {
            await this.#invalidateToken(ep, dep.mailbox_room_id, tok);
            continue;
          }
          if (resp.status !== 200 && resp.status !== 201) {
            throw new Error(`mailbox deposit failed: ${resp.status}`);
          }
          const parsed = JSON.parse(new TextDecoder().decode(resp.body)) as { seq?: string };
          return parsed.seq ?? "0";
        }
        throw new Error("mailbox deposit unauthorized");
      }).map((p) =>
        p.then(
          (seq) => ({ ok: true as const, seq }),
          (err) => ({ ok: false as const, err: err instanceof Error ? err : new Error(String(err)) }),
        ),
      ),
    );
    let firstSeq: string | undefined;
    let lastErr: Error | undefined;
    for (const r of results) {
      if (r.ok) {
        if (firstSeq === undefined) firstSeq = r.seq;
      } else {
        lastErr = r.err;
      }
    }
    if (firstSeq !== undefined) {
      return { bucket: dep.bucket, seq: firstSeq };
    }
    throw lastErr ?? new Error("all mailbox endpoints failed");
  }

  async #pollAllEnvelopes(allowPartial: boolean): Promise<{ messages: MailboxEnvelope[]; error?: Error; healthy: number }> {
    this.#ensureOpen();
    const nowS = Math.floor(Date.now() / 1000);
    const perEndpoint = await Promise.all(
      this.#endpoints.map(async (ep) => {
        const batches: Array<{
          bucket: string;
          oldestSeq?: string;
          items: Array<{ seq: string; payload_b64: string }>;
        }> = [];
        let epOk = true;
        let epErr: Error | undefined;
        const targets = JSON.parse(this.#engine.poll_targets_for_json(ep.id, nowS)) as Array<{
          bucket: string;
          mailbox_room_id: string;
          after_seq: string;
        }>;
        for (const t of targets) {
          try {
            let cursor = t.after_seq;
            let oldestSeq: string | undefined;
            const items: Array<{ seq: string; payload_b64: string }> = [];
            let bucketBytes = 0;
            let pages = 0;
            let authRetried = false;
            while (pages < MAILBOX_MAX_PAGES_PER_BUCKET) {
              const tok = await this.#ensureToken(ep, t.mailbox_room_id);
              const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
              if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
              if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
              const lim = Math.max(MAILBOX_SLOW_PAGE_LIMIT, ep.pageLimit);
              const url = `${ep.baseUrl}/mailbox/v1/rooms/${encodeURIComponent(t.mailbox_room_id)}/messages?after=${encodeURIComponent(cursor)}&limit=${lim}`;
              let resp: { status: number; body: Uint8Array };
              try {
                resp = await this.#request(ep, "GET", url, hdrs, undefined, this.#pollTimeoutMs);
              } catch (err) {
                if (isTimeoutErr(err) && lim > MAILBOX_SLOW_PAGE_LIMIT) {
                  ep.pageLimit = MAILBOX_SLOW_PAGE_LIMIT;
                  continue;
                }
                throw err;
              }
              if ((resp.status === 408 || resp.status === 504) && lim > MAILBOX_SLOW_PAGE_LIMIT) {
                ep.pageLimit = MAILBOX_SLOW_PAGE_LIMIT;
                continue;
              }
              if (resp.status === 401 && !authRetried) {
                authRetried = true;
                await this.#invalidateToken(ep, t.mailbox_room_id, tok);
                continue;
              }
              if (resp.status === 404) {
                break;
              }
              if (resp.status !== 200) {
                throw new Error(`mailbox poll failed: ${resp.status}`);
              }
              const parsed = JSON.parse(new TextDecoder().decode(resp.body)) as {
                oldest_seq?: string;
                has_more?: boolean;
                messages?: Array<{ seq: string; payload: string }>;
              };
              if (oldestSeq === undefined && parsed.oldest_seq !== undefined) {
                oldestSeq = parsed.oldest_seq;
              }
              const curNum = /^\d+$/.test(cursor) ? BigInt(cursor) : 0n;
              let maxSeqNum = curNum;
              let maxSeqStr: string | undefined;
              for (const m of parsed.messages ?? []) {
                if (!m || typeof m.seq !== "string" || typeof m.payload !== "string") continue;
                items.push({ seq: m.seq, payload_b64: m.payload });
                bucketBytes += Math.floor((m.payload.length * 3) / 4);
                if (/^\d+$/.test(m.seq)) {
                  const sn = BigInt(m.seq);
                  if (sn > maxSeqNum) {
                    maxSeqNum = sn;
                    maxSeqStr = m.seq;
                  }
                }
              }
              pages++;
              if (bucketBytes >= 16 * 1024 * 1024) break;
              if (parsed.has_more && maxSeqStr !== undefined && maxSeqNum > curNum) {
                cursor = maxSeqStr;
                continue;
              }
              break;
            }
            if (items.length > 0 || oldestSeq !== undefined) {
              batches.push({ bucket: t.bucket, oldestSeq, items });
            }
          } catch (err) {
            epOk = false;
            epErr = err instanceof Error ? err : new Error(String(err));
            break;
          }
        }
        return { epIndex: ep.index, epId: ep.id, batches, epOk, epErr };
      }),
    );

    const healthyCount = perEndpoint.filter((r) => r.epOk).length;
    const singleFailed = this.#endpoints.length === 1 && perEndpoint.some((r) => r.epErr !== undefined);
    if (!allowPartial && (singleFailed || healthyCount === 0)) {
      const err = perEndpoint.find((r) => r.epErr)?.epErr;
      return { messages: [], error: err, healthy: healthyCount };
    }

    const out: MailboxEnvelope[] = [];
    let firstErr: Error | undefined;
    for (const r of perEndpoint) {
      if (allowPartial || r.epOk) {
        for (const b of r.batches) {
          const decoded = JSON.parse(
            this.#engine.ingest_polled_items_for_json(
              r.epId,
              b.bucket,
              b.oldestSeq,
              JSON.stringify(b.items),
            ),
          ) as Array<{ bucket: string; seq: string; value: Record<string, unknown> }>;
          if (this.#revocations) {
            for (const it of decoded) {
              if (it.value && it.value["kind"] === "revoke" && it.value["tombstone"]) {
                try {
                  this.#revocations.ingestTracked(this.#cfg, it.value["tombstone"] as RevocationTombstone);
                } catch {}
              }
            }
          }
          for (const it of decoded) {
            out.push(valueToEnvelope(r.epIndex, it.bucket, it.seq, it.value));
          }
        }
      }
      if (r.epErr) firstErr ??= r.epErr;
    }
    return { messages: out, error: firstErr, healthy: healthyCount };
  }

  async pollMessagesPartial(): Promise<{ messages: MailboxEnvelope[]; error?: Error }> {
    const res = await this.#pollAllEnvelopes(true);
    return res.error ? { messages: res.messages, error: res.error } : { messages: res.messages };
  }

  async pollMessages(): Promise<MailboxEnvelope[]> {
    const res = await this.#pollAllEnvelopes(false);
    if (this.#endpoints.length === 1) {
      if (res.error) throw res.error;
      return res.messages;
    }
    if (res.healthy === 0) throw res.error ?? new Error("all mailbox endpoints failed");
    return res.messages;
  }

  async pollPartial(): Promise<{ messages: unknown[]; error?: Error }> {
    const res = await this.pollMessagesPartial();
    const payloads = res.messages.map((m) => m.payload);
    return res.error ? { messages: payloads, error: res.error } : { messages: payloads };
  }

  async poll(): Promise<unknown[]> {
    return (await this.pollMessages()).map((m) => m.payload);
  }

  async replay(opts: MailboxReplayOptions = {}): Promise<MailboxReplayPage> {
    this.#ensureOpen();
    const epIndex = opts.endpointIndex ?? 0;
    const ep = this.#endpoints[epIndex];
    if (!ep) throw new Error(`invalid endpoint index: ${epIndex}`);
    const targets = JSON.parse(this.#engine.poll_targets_for_json(ep.id, Math.floor(Date.now() / 1000))) as Array<{
      bucket: string;
      mailbox_room_id: string;
      after_seq: string;
    }>;
    const target = opts.bucket
      ? targets.find((t) => t.bucket === opts.bucket)
      : targets[targets.length - 1];
    if (!target) {
      throw new Error(opts.bucket ? `inactive bucket: ${opts.bucket}` : "no active buckets");
    }
    if (opts.after !== undefined && opts.before !== undefined) {
      throw new Error("pass either after or before, not both");
    }
    const after = opts.after !== undefined ? normalizeDecimalSeq(opts.after, "after") : undefined;
    const before = opts.before !== undefined ? normalizeDecimalSeq(opts.before, "before") : undefined;
    const limit = Math.max(1, Math.min(opts.limit ?? MAILBOX_DEFAULT_PAGE_LIMIT, 500));
    const query = [`limit=${limit}`];
    if (after !== undefined) query.push(`after=${encodeURIComponent(after)}`);
    if (before !== undefined) query.push(`before=${encodeURIComponent(before)}`);

    let resp: { status: number; body: Uint8Array } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const tok = await this.#ensureToken(ep, target.mailbox_room_id);
      const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
      if (ep.hostHeader) hdrs["Host"] = ep.hostHeader;
      if (ep.originHeader) hdrs["Origin"] = ep.originHeader;
      const url = `${ep.baseUrl}/mailbox/v1/rooms/${encodeURIComponent(target.mailbox_room_id)}/messages?${query.join("&")}`;
      resp = await this.#request(ep, "GET", url, hdrs, undefined, this.#pollTimeoutMs);
      if (resp.status === 401 && attempt === 0) {
        await this.#invalidateToken(ep, target.mailbox_room_id, tok);
        continue;
      }
      break;
    }
    if (!resp) throw new Error("mailbox replay unauthorized");
    if (resp.status === 404) {
      return {
        items: [],
        hasMore: false,
        gap: after !== undefined && BigInt(after) > 0n,
      };
    }
    if (resp.status !== 200) {
      throw new Error(`mailbox replay failed: ${resp.status}`);
    }
    const parsed = JSON.parse(new TextDecoder().decode(resp.body)) as {
      oldest_seq?: string;
      latest_seq?: string;
      has_more?: boolean;
      messages?: Array<{ seq: string; payload: string }>;
    };
    const gap =
      after !== undefined &&
      parsed.oldest_seq !== undefined &&
      /^\d+$/.test(parsed.oldest_seq) &&
      BigInt(parsed.oldest_seq) > BigInt(after) + 1n;
    const items: MailboxEnvelope[] = [];
    for (const m of parsed.messages ?? []) {
      if (!m || typeof m.seq !== "string" || typeof m.payload !== "string") continue;
      let raw: Uint8Array;
      try {
        raw = base64ToBytes(m.payload);
      } catch {
        continue;
      }
      const opened = this.#engine.open_blob_in_bucket_json(target.bucket, raw);
      if (!opened) continue;
      try {
        const val = JSON.parse(opened) as Record<string, unknown>;
        items.push(valueToEnvelope(epIndex, target.bucket, m.seq, val));
      } catch {}
    }
    return {
      items,
      hasMore: Boolean(parsed.has_more),
      oldestSeq: parsed.oldest_seq,
      latestSeq: parsed.latest_seq,
      gap,
    };
  }

  dispose(): void {
    if (!this.#disposed) {
      this.#disposed = true;
      for (const ep of this.#endpoints) {
        ep.token = undefined;
        ep.tokenExpiresMs = 0;
      }
      this.#engine.free();
    }
  }

  toString(): string {
    return "MailboxClient(<redacted>)";
  }

  toJSON(): string {
    return "MailboxClient(<redacted>)";
  }

  [INSPECT](): string {
    return "MailboxClient(<redacted>)";
  }

  #ensureOpen(): void {
    if (this.#disposed) {
      throw new Error("MailboxClient disposed");
    }
  }
}
