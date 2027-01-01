import { getWasm } from "./wasm.js";
import { base64ToBytes, bytesToBase64, NamespaceConfig, RevocationStore, RoomSecret } from "./crypto.js";
import { nodeHttpRequest } from "./proxy.js";
import type { MailboxRotationOptions, ProxyOptions, RevocationTombstone } from "./types.js";

export interface MailboxEndpoint {
  baseUrl: string;
  hostHeader?: string;
  originHeader?: string;
  token?: string;
  proxy?: ProxyOptions;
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
  proxy?: ProxyOptions;
  revocations?: RevocationStore;
  pollTimeoutMs?: number;
}

interface EndpointState {
  id: string;
  baseUrl: string;
  hostHeader?: string;
  originHeader?: string;
  proxy?: ProxyOptions;
  token?: string;
  tokenExpiresMs: number;
  pageLimit: number;
}

export class MailboxClient {
  readonly #cfg: NamespaceConfig;
  readonly #revocations?: RevocationStore;
  readonly #endpoints: EndpointState[];
  readonly #engine: InstanceType<ReturnType<typeof getWasm>["WasmMailboxEngine"]>;
  readonly #pollTimeoutMs: number;
  #disposed = false;

  static #isOnionUrl(raw: string): boolean {
    try {
      const h = new URL(raw).hostname.replace(/\.$/, "").toLowerCase();
      return h.endsWith(".onion");
    } catch {
      return raw.toLowerCase().includes(".onion");
    }
  }

  constructor(opts: MailboxClientOptions) {
    const isNode =
      typeof process !== "undefined" &&
      typeof process.versions === "object" &&
      typeof process.versions.node === "string";
    const multi = Boolean(opts.endpoints && opts.endpoints.length > 1);
    const resolved: MailboxEndpoint[] =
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
      throw new Error("at least one mailbox endpoint is required");
    }
    const anyProxy = resolved.some((ep) => ep.proxy);
    for (const ep of resolved) {
      if (!ep.baseUrl || !ep.baseUrl.trim()) {
        throw new Error("mailbox endpoint baseUrl must not be empty");
      }
      if (MailboxClient.#isOnionUrl(ep.baseUrl) && !ep.proxy) {
        throw new Error(".onion mailbox endpoint requires a proxy");
      }
      if (anyProxy && !ep.proxy) {
        throw new Error("cannot mix proxied and direct mailbox endpoints");
      }
    }
    this.#endpoints = resolved.map((ep, idx) => {
      if (!isNode && (ep.proxy || ep.hostHeader || ep.originHeader)) {
        throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
      }
      const baseUrl = ep.baseUrl.replace(/\/+$/, "");
      return {
        id: `${idx}:${baseUrl}`,
        baseUrl,
        hostHeader: ep.hostHeader,
        originHeader: ep.originHeader,
        proxy: ep.proxy,
        token: ep.token,
        tokenExpiresMs: ep.token && ep.token.trim().length > 0 ? Number.POSITIVE_INFINITY : 0,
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
  }

  async #request(
    ep: EndpointState,
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: Uint8Array,
    timeoutMs = MAILBOX_META_TIMEOUT_MS,
  ): Promise<{ status: number; body: Uint8Array }> {
    const isNode =
      typeof process !== "undefined" &&
      typeof process.versions === "object" &&
      typeof process.versions.node === "string";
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
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > MAILBOX_MAX_RESPONSE_BYTES) {
      throw new Error("mailbox response exceeded size limit");
    }
    return { status: resp.status, body: new Uint8Array(ab) };
  }

  async #ensureToken(ep: EndpointState): Promise<string> {
    if (ep.token && ep.token.trim().length > 0 && Date.now() + 30_000 < ep.tokenExpiresMs) {
      return ep.token;
    }
    const url = `${ep.baseUrl}/mailbox-credentials`;
    const hdrs: Record<string, string> = {};
    if (ep.hostHeader) {
      hdrs["Host"] = ep.hostHeader;
    }
    if (ep.originHeader) {
      hdrs["Origin"] = ep.originHeader;
    }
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
        const tok = await this.#ensureToken(ep);
        const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
        if (ep.hostHeader) {
          hdrs["Host"] = ep.hostHeader;
        }
        if (ep.originHeader) {
          hdrs["Origin"] = ep.originHeader;
        }
        const url = `${ep.baseUrl}/mailbox/v1/rooms/${encodeURIComponent(dep.mailbox_room_id)}/messages`;
        const resp = await this.#request(ep, "POST", url, hdrs, blob, mailboxDepositTimeoutMs(blob.byteLength));
        if (resp.status !== 200 && resp.status !== 201) {
          throw new Error(`mailbox deposit failed: ${resp.status}`);
        }
        const parsed = JSON.parse(new TextDecoder().decode(resp.body)) as { seq?: string };
        return parsed.seq ?? "0";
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

  async #pollAll(): Promise<{ messages: unknown[]; error?: Error; healthy: number }> {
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
        let tok: string;
        try {
          tok = await this.#ensureToken(ep);
        } catch (err) {
          return {
            epId: ep.id,
            batches,
            epOk: false,
            epErr: err instanceof Error ? err : new Error(String(err)),
          };
        }
        const targets = JSON.parse(this.#engine.poll_targets_for_json(ep.id, nowS)) as Array<{
          bucket: string;
          mailbox_room_id: string;
          after_seq: string;
        }>;
        for (const t of targets) {
          try {
            const hdrs: Record<string, string> = { Authorization: `Bearer ${tok}` };
            if (ep.hostHeader) {
              hdrs["Host"] = ep.hostHeader;
            }
            if (ep.originHeader) {
              hdrs["Origin"] = ep.originHeader;
            }
            let cursor = t.after_seq;
            let oldestSeq: string | undefined;
            const items: Array<{ seq: string; payload_b64: string }> = [];
            let bucketBytes = 0;
            let pages = 0;
            while (pages < MAILBOX_MAX_PAGES_PER_BUCKET) {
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
              if (bucketBytes >= 16 * 1024 * 1024) {
                break;
              }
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
        return { epId: ep.id, batches, epOk, epErr };
      }),
    );

    const out: unknown[] = [];
    let firstErr: Error | undefined;
    let healthy = 0;
    for (const r of perEndpoint) {
      for (const b of r.batches) {
        const decoded = JSON.parse(
          this.#engine.ingest_polled_for_json(
            r.epId,
            b.bucket,
            b.oldestSeq,
            JSON.stringify(b.items),
          ),
        ) as Array<Record<string, unknown>>;
        if (this.#revocations) {
          for (const m of decoded) {
            if (m && m["kind"] === "revoke" && m["tombstone"]) {
              try {
                this.#revocations.ingestTracked(this.#cfg, m["tombstone"] as RevocationTombstone);
              } catch {}
            }
          }
        }
        out.push(...decoded);
      }
      if (r.epErr) {
        firstErr ??= r.epErr;
      }
      if (r.epOk) {
        healthy++;
      }
    }
    return { messages: out, error: firstErr, healthy };
  }

  async pollPartial(): Promise<{ messages: unknown[]; error?: Error }> {
    const res = await this.#pollAll();
    return res.error ? { messages: res.messages, error: res.error } : { messages: res.messages };
  }

  async poll(): Promise<unknown[]> {
    const res = await this.#pollAll();
    if (this.#endpoints.length === 1) {
      if (res.error) {
        throw res.error;
      }
      return res.messages;
    }
    if (res.healthy === 0) {
      throw res.error ?? new Error("all mailbox endpoints failed");
    }
    return res.messages;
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

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "MailboxClient(<redacted>)";
  }

  #ensureOpen(): void {
    if (this.#disposed) {
      throw new Error("MailboxClient disposed");
    }
  }
}
