import { nodeHttpRequest } from "./proxy.js";
import type { ProxyOptions } from "./types.js";

const INSPECT = Symbol.for("nodejs.util.inspect.custom");
const TURN_TIMEOUT_MS = 15_000;
const TURN_MAX_BODY_BYTES = 65_536;

async function readFetchBodyLimited(resp: Response, maxBytes: number, label: string): Promise<Uint8Array> {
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

export interface TurnIceServer {
  urls: string[];
  username: string;
  credential: string;
  toString(): string;
  toJSON(): string;
}

function makeTurnServer(urls: string[], username: string, credential: string): TurnIceServer {
  const s: TurnIceServer = {
    urls,
    username,
    credential,
    toString: () => `TurnIceServer(urls: ${urls.length}, <redacted>)`,
    toJSON: () => `TurnIceServer(urls: ${urls.length}, <redacted>)`,
  };
  Object.defineProperty(s, INSPECT, {
    value: () => `TurnIceServer(urls: ${urls.length}, <redacted>)`,
    enumerable: false,
  });
  return s;
}

export interface TurnCredentialsProviderOptions {
  baseUrl: string;
  originHeader?: string;
  hostHeader?: string;
  bearerToken?: string;
  proxy?: ProxyOptions;
  renewBeforeSeconds?: number;
}

function isOnionUrl(raw: string): boolean {
  try {
    return new URL(raw).hostname.replace(/\.$/, "").toLowerCase().endsWith(".onion");
  } catch {
    return raw.toLowerCase().includes(".onion");
  }
}

export class TurnCredentialsProvider {
  readonly #baseUrl: string;
  readonly #originHeader?: string;
  readonly #hostHeader?: string;
  readonly #bearerToken?: string;
  readonly #proxy?: ProxyOptions;
  readonly #renewBeforeMs: number;
  #cached: TurnIceServer[] = [];
  #expiresAtMs = 0;

  constructor(opts: TurnCredentialsProviderOptions) {
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#originHeader = opts.originHeader;
    this.#hostHeader = opts.hostHeader;
    this.#bearerToken = opts.bearerToken;
    this.#proxy = opts.proxy;
    this.#renewBeforeMs = Math.max(0, opts.renewBeforeSeconds ?? 60) * 1000;
    if (isOnionUrl(this.#baseUrl) && !this.#proxy) {
      throw new Error(".onion turn-credentials endpoint requires a proxy");
    }
  }

  async servers(): Promise<TurnIceServer[]> {
    if (this.#cached.length > 0 && this.#expiresAtMs - Date.now() > this.#renewBeforeMs) {
      return this.#cached;
    }
    const isNode =
      typeof process !== "undefined" &&
      typeof process.versions === "object" &&
      typeof process.versions.node === "string";
    if (!isNode && (this.#proxy || this.#hostHeader || this.#originHeader)) {
      throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
    }
    const headers: Record<string, string> = {};
    if (this.#hostHeader) headers["Host"] = this.#hostHeader;
    if (this.#originHeader) headers["Origin"] = this.#originHeader;
    if (this.#bearerToken) headers["Authorization"] = `Bearer ${this.#bearerToken}`;
    const url = `${this.#baseUrl}/turn-credentials`;
    let status: number;
    let body: Uint8Array;
    if (isNode && (this.#proxy || this.#hostHeader || this.#originHeader)) {
      const resp = await nodeHttpRequest(
        "GET",
        url,
        headers,
        undefined,
        this.#proxy,
        TURN_MAX_BODY_BYTES,
        TURN_TIMEOUT_MS,
      );
      status = resp.status;
      body = resp.body;
    } else {
      const resp = await fetch(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
      });
      status = resp.status;
      body = await readFetchBodyLimited(resp, TURN_MAX_BODY_BYTES, "turn-credentials");
    }
    if (status < 200 || status >= 300) {
      throw new Error(`turn-credentials returned ${status}`);
    }
    const parsed = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
    const inner =
      parsed["credentials"] && typeof parsed["credentials"] === "object" && !Array.isArray(parsed["credentials"])
        ? (parsed["credentials"] as Record<string, unknown>)
        : parsed;
    const rawUrls = Array.isArray(inner["urls"])
      ? inner["urls"].filter((u): u is string => typeof u === "string")
      : typeof inner["urls"] === "string"
        ? [inner["urls"]]
        : [];
    const urls = rawUrls.filter((u) => /^turns?:/i.test(u));
    if (urls.length === 0) {
      throw new Error("no valid turn:/turns: URLs in turn-credentials");
    }
    const username = typeof inner["username"] === "string" ? inner["username"] : "";
    const credential = typeof inner["credential"] === "string" ? inner["credential"] : "";
    if (!username || !credential) {
      throw new Error("empty TURN username or credential in turn-credentials");
    }
    const rawTtl = Number(inner["ttl"] ?? 3600);
    const ttl = Number.isFinite(rawTtl) ? Math.max(60, Math.min(rawTtl, 86_400)) : 3600;
    this.#cached = [makeTurnServer(urls, username, credential)];
    this.#expiresAtMs = Date.now() + ttl * 1000;
    return this.#cached;
  }

  currentServers(): TurnIceServer[] {
    return this.#cached;
  }

  toString(): string {
    return `TurnCredentialsProvider(baseUrl: ${this.#baseUrl}, <redacted>)`;
  }

  toJSON(): string {
    return this.toString();
  }

  [INSPECT](): string {
    return this.toString();
  }
}
