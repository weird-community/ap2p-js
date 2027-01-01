import { getWasm } from "./wasm.js";
import {
  base64ToBytes,
  bytesToBase64,
  generatePeerId,
  HybridIdentity,
  NamespaceConfig,
  RevocationStore,
  RoomSecret,
} from "./crypto.js";
import { openProxiedSocket } from "./proxy.js";
import { MediaEpochKey } from "./media.js";
import type {
  CoverTrafficOptions,
  Fingerprint,
  IpPrivacyMode,
  MediaRtcPolicy,
  PeerDelegationInfo,
  ProxyOptions,
  RevocationTombstone,
  RoomEvent,
  RoomLimitsOptions,
  RtcFactory,
  RtcPeerAdapter,
} from "./types.js";

export interface RoomEndpoint {
  wsUrl: string;
  hostHeader?: string;
  originHeader?: string;
  proxy?: ProxyOptions;
}

export interface RoomOptions {
  wsUrl?: string;
  /** Optional list of `1..N` independent signaling endpoints for multi-operator striping. */
  endpoints?: RoomEndpoint[];
  config: NamespaceConfig;
  secret: RoomSecret;
  peerId?: string;
  identity?: HybridIdentity;
  /** Defaults to `"trusted_direct"` (default-deny `allowsDirect = false`). */
  ipPrivacy?: IpPrivacyMode;
  hasTurnServers?: boolean;
  iceServers?: RTCIceServer[];
  limits?: RoomLimitsOptions;
  /** Optional cover-traffic configuration (merged into `limits.cover_traffic`). */
  coverTraffic?: CoverTrafficOptions;
  hostHeader?: string;
  originHeader?: string;
  proxy?: ProxyOptions;
  /** Must be explicitly set `true` to use WebRTC alongside `proxy`. */
  allowProxyWithRtc?: boolean;
  rtcFactory?: RtcFactory;
  allowsDirect?: (peerId: string, identity: Fingerprint | null) => boolean;
  revocations?: RevocationStore;
  pinnedRoots?: string[];
}

const MAX_ROSTER_PEERS = 4096;
const MAX_EVENT_QUEUE = 512;
const MULTI_CONNECT_SETTLE_MS = 250;

interface WsLike {
  send(data: string): void;
  close(): void;
}

interface WasmRoomCommand {
  type: string;
  to?: string;
  from?: string;
  peer_id?: string;
  payload?: unknown;
  text?: string;
  data_b64?: string;
  channel_label?: string;
  relay_only?: boolean;
  ice_restart?: boolean;
  remote_sdp?: string;
  candidate?: string | null;
  sdp_mid?: string | null;
  sdp_mline_index?: number | null;
  identity?: Fingerprint | null;
  delegation?: PeerDelegationInfo | null;
  root?: Fingerprint;
  tombstone?: RevocationTombstone;
  id?: string;
  reason?: string;
  allow_direct?: boolean;
  epoch?: string;
  gen?: number;
  purge_prior?: boolean;
}

function defaultRtcFactory(): RtcFactory | undefined {
  if (typeof globalThis.RTCPeerConnection !== "function") {
    return undefined;
  }
  return ({ channelLabel, relayOnly, iceServers }) => {
    const pc = new globalThis.RTCPeerConnection({
      iceServers,
      iceTransportPolicy: relayOnly ? "relay" : "all",
    });
    const dc = pc.createDataChannel(channelLabel, {
      negotiated: true,
      id: 0,
      ordered: true,
    });
    dc.binaryType = "arraybuffer";
    let onOffer: (sdp: string) => void = () => {};
    let onAnswer: (sdp: string) => void = () => {};
    let onIce: (c: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null) => void = () => {};
    let onOpen: () => void = () => {};
    let onClosed: () => void = () => {};
    let onText: (text: string) => void = () => {};
    let onBin: (data: Uint8Array) => void = () => {};

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        onIce({
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid,
          sdpMLineIndex: ev.candidate.sdpMLineIndex,
        });
      } else {
        onIce(null);
      }
    };
    dc.onopen = () => onOpen();
    dc.onclose = () => onClosed();
    dc.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        onText(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        onBin(new Uint8Array(ev.data));
      }
    };

    return {
      onLocalOffer: (cb) => {
        onOffer = cb;
      },
      onLocalAnswer: (cb) => {
        onAnswer = cb;
      },
      onLocalIceCandidate: (cb) => {
        onIce = cb;
      },
      onDcOpen: (cb) => {
        onOpen = cb;
      },
      onDcClosed: (cb) => {
        onClosed = cb;
      },
      onDcText: (cb) => {
        onText = cb;
      },
      onDcBinary: (cb) => {
        onBin = cb;
      },
      async createOffer() {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (offer.sdp) onOffer(offer.sdp);
      },
      async createAnswer(remoteSdp: string) {
        await pc.setRemoteDescription({ type: "offer", sdp: remoteSdp });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (answer.sdp) onAnswer(answer.sdp);
      },
      async setRemoteAnswer(remoteSdp: string) {
        await pc.setRemoteDescription({ type: "answer", sdp: remoteSdp });
      },
      async addIceCandidate(cand) {
        if (!cand) {
          await pc.addIceCandidate(undefined);
        } else {
          await pc.addIceCandidate(cand);
        }
      },
      sendText: (text) => dc.send(text),
      sendBinary: (data) => dc.send(data as unknown as ArrayBufferView<ArrayBuffer>),
      close: () => {
        try {
          dc.close();
        } catch {}
        pc.close();
      },
    };
  };
}

export class Room implements AsyncIterable<RoomEvent> {
  private readonly engine: InstanceType<ReturnType<typeof getWasm>["WasmRoomEngine"]>;
  private readonly openSockets = new Map<number, WsLike>();
  private readonly endpointRosters = new Map<number, string[]>();
  private readonly rtcFactory?: RtcFactory;
  private readonly iceServers: RTCIceServer[];
  private readonly allowsDirect?: (peerId: string, identity: Fingerprint | null) => boolean;
  private readonly cfg: NamespaceConfig;
  private readonly revocations?: RevocationStore;
  private lastRevGen = 0;
  private cachedRevocationsJson?: string;
  private readonly peers = new Map<string, RtcPeerAdapter>();
  private readonly listeners = new Set<(ev: RoomEvent) => void>();
  private readonly queue: RoomEvent[] = [];
  private readonly waiters: Array<(res: IteratorResult<RoomEvent>) => void> = [];
  private iteratorActive = false;
  private droppedEvents = 0;
  private pendingInitial = 0;
  private closed = false;
  private wsClosedEmitted = false;
  private mediaSessionActive = false;
  private tickTimer?: ReturnType<typeof setInterval>;
  private pingTimer?: ReturnType<typeof setInterval>;

  private constructor(
    engine: InstanceType<ReturnType<typeof getWasm>["WasmRoomEngine"]>,
    cfg: NamespaceConfig,
    revocations: RevocationStore | undefined,
    rtcFactory: RtcFactory | undefined,
    iceServers: RTCIceServer[],
    allowsDirect: ((peerId: string, identity: Fingerprint | null) => boolean) | undefined,
  ) {
    this.engine = engine;
    this.cfg = cfg;
    this.revocations = revocations;
    this.rtcFactory = rtcFactory;
    this.iceServers = iceServers;
    this.allowsDirect = allowsDirect;
  }

  private static isValidPeerId(p: string): boolean {
    return /^[0-9a-f]{32}$/.test(p);
  }

  private static isOnionUrl(raw: string): boolean {
    try {
      const h = new URL(raw).hostname.replace(/\.$/, "").toLowerCase();
      return h.endsWith(".onion");
    } catch {
      return raw.toLowerCase().includes(".onion");
    }
  }

  private unionRoster(): string[] {
    const keys = Array.from(this.endpointRosters.keys()).sort((a, b) => a - b);
    let maxLen = 0;
    for (const k of keys) {
      const l = this.endpointRosters.get(k)?.length ?? 0;
      if (l > maxLen) maxLen = l;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    const selfPid = this.peerId;
    for (let pos = 0; pos < maxLen; pos++) {
      for (const k of keys) {
        const p = this.endpointRosters.get(k)?.[pos];
        if (!p || p === selfPid || !Room.isValidPeerId(p) || seen.has(p)) continue;
        seen.add(p);
        out.push(p);
        if (out.length >= MAX_ROSTER_PEERS) return out;
      }
    }
    return out;
  }

  private emitWsClosedOnce(): void {
    if (!this.wsClosedEmitted && !this.closed) {
      this.wsClosedEmitted = true;
      this.emit({ type: "ws_closed" });
    }
  }

  private handleEndpointMessage(idx: number, rawText: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const frame = parsed as Record<string, unknown>;
    const t = frame["t"];
    const selfPid = this.peerId;
    try {
      if (t === "peers" && Array.isArray(frame["peers"])) {
        const list = frame["peers"]
          .filter((p): p is string => typeof p === "string" && p !== selfPid && Room.isValidPeerId(p))
          .slice(0, MAX_ROSTER_PEERS);
        this.endpointRosters.set(idx, list);
        this.feed({ type: "roster_update", peers: this.unionRoster() });
      } else if (t === "peer-joined" && typeof frame["peer"] === "string") {
        const p = frame["peer"];
        if (p !== selfPid && Room.isValidPeerId(p)) {
          const cur = this.endpointRosters.get(idx) ?? [];
          if (!cur.includes(p) && cur.length < MAX_ROSTER_PEERS) {
            cur.push(p);
          }
          this.endpointRosters.set(idx, cur);
          this.feed({ type: "roster_update", peers: this.unionRoster() });
        }
      } else if (t === "peer-left" && typeof frame["peer"] === "string") {
        const cur = (this.endpointRosters.get(idx) ?? []).filter((p) => p !== frame["peer"]);
        this.endpointRosters.set(idx, cur);
        this.feed({ type: "roster_update", peers: this.unionRoster() });
      } else if (t === "signal" && typeof frame["from"] === "string" && frame["payload"] !== undefined) {
        const p = frame["payload"];
        const payload = typeof p === "string" ? p : JSON.stringify(p);
        this.feed({ type: "ws_signal", from: frame["from"], payload });
      }
    } catch {}
  }

  private handleEndpointClosed(idx: number): void {
    if (this.closed) return;
    this.openSockets.delete(idx);
    if (this.endpointRosters.delete(idx)) {
      try {
        this.feed({ type: "roster_update", peers: this.unionRoster() });
      } catch {}
    }
    if (this.openSockets.size === 0 && this.pendingInitial === 0) {
      this.emitWsClosedOnce();
    }
  }

  static async connect(opts: RoomOptions): Promise<Room> {
    const ipPrivacy: IpPrivacyMode = opts.ipPrivacy ?? "trusted_direct";
    const isNode =
      typeof process !== "undefined" &&
      typeof process.versions === "object" &&
      typeof process.versions.node === "string";
    const multi = Boolean(opts.endpoints && opts.endpoints.length > 1);
    const endpoints: RoomEndpoint[] =
      opts.endpoints && opts.endpoints.length > 0
        ? opts.endpoints.map((ep) => ({
            wsUrl: ep.wsUrl,
            hostHeader: multi ? ep.hostHeader : (ep.hostHeader ?? opts.hostHeader),
            originHeader: ep.originHeader ?? opts.originHeader,
            proxy: ep.proxy ?? opts.proxy,
          }))
        : opts.wsUrl
          ? [
              {
                wsUrl: opts.wsUrl,
                hostHeader: opts.hostHeader,
                originHeader: opts.originHeader,
                proxy: opts.proxy,
              },
            ]
          : [];
    if (endpoints.length === 0) {
      throw new Error("at least one room endpoint is required");
    }
    const anyProxy = endpoints.some((ep) => ep.proxy);
    for (const ep of endpoints) {
      if (!ep.wsUrl || !ep.wsUrl.trim()) {
        throw new Error("room endpoint wsUrl must not be empty");
      }
      if (Room.isOnionUrl(ep.wsUrl) && !ep.proxy) {
        throw new Error(".onion room endpoint requires a proxy");
      }
      if (anyProxy && !ep.proxy) {
        throw new Error("cannot mix proxied and direct room endpoints");
      }
    }
    if (anyProxy && ipPrivacy !== "ws_only" && opts.allowProxyWithRtc !== true) {
      throw new Error(
        "proxy requires ipPrivacy = 'ws_only' unless allowProxyWithRtc is explicitly true",
      );
    }
    if (!isNode && endpoints.some((ep) => ep.proxy || ep.hostHeader || ep.originHeader)) {
      throw new Error("proxy, hostHeader, and originHeader require Node.js runtime");
    }

    const w = getWasm();
    const peerId = opts.peerId ?? generatePeerId();
    const iceServers = opts.iceServers ?? [];
    const hasTurn =
      opts.hasTurnServers ??
      iceServers.some((s) => {
        const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
        return urls.some((u) => /^turns?:/i.test(u));
      });
    const localDel = opts.identity?.delegation();
    if (localDel && opts.revocations?.isCertRevoked(opts.config, localDel)) {
      throw new Error("local delegated identity is revoked");
    }
    const identityRaw = opts.identity ? opts.identity.cloneHandle().raw : undefined;
    let limitsJson: string | undefined;
    if (opts.limits || opts.coverTraffic) {
      const merged: Record<string, unknown> = opts.limits ? { ...opts.limits } : {};
      if (opts.coverTraffic) {
        const ct = opts.coverTraffic;
        const existing =
          merged["cover_traffic"] && typeof merged["cover_traffic"] === "object"
            ? (merged["cover_traffic"] as Record<string, unknown>)
            : {};
        const next: Record<string, unknown> = { ...existing };
        if (ct.enabled !== undefined) next["enabled"] = ct.enabled;
        else if (next["enabled"] === undefined) next["enabled"] = true;
        if (ct.schedule !== undefined) next["schedule"] = ct.schedule;
        if (ct.intervalMs !== undefined) next["interval_ms"] = ct.intervalMs;
        if (ct.jitterMs !== undefined) next["jitter_ms"] = ct.jitterMs;
        if (ct.minPadBytes !== undefined) next["min_pad_bytes"] = ct.minPadBytes;
        if (ct.maxPadBytes !== undefined) next["max_pad_bytes"] = ct.maxPadBytes;
        if (ct.maxBytesPerSec !== undefined) next["max_bytes_per_sec"] = ct.maxBytesPerSec;
        if (ct.suppressWhenActive !== undefined) next["suppress_when_active"] = ct.suppressWhenActive;
        if (ct.shapeRealTraffic !== undefined) next["shape_real_traffic"] = ct.shapeRealTraffic;
        merged["cover_traffic"] = next;
      }
      limitsJson = JSON.stringify(merged);
    }
    const engine = new w.WasmRoomEngine(
      opts.config.raw,
      opts.secret.raw,
      peerId,
      identityRaw,
      ipPrivacy,
      hasTurn,
      limitsJson,
      Date.now(),
    );
    const roomId = engine.room_id();
    const room = new Room(
      engine,
      opts.config,
      opts.revocations,
      opts.rtcFactory ?? defaultRtcFactory(),
      iceServers,
      opts.allowsDirect,
    );
    try {
      if (opts.revocations) {
        if (opts.identity) {
          try {
            opts.revocations.observeRoot(opts.identity.effectiveFingerprint().hex);
          } catch {}
        }
        for (const rootHex of opts.pinnedRoots ?? []) {
          opts.revocations.pinRoot(rootHex);
        }
        const impCmds = JSON.parse(
          engine.import_revocations_store(Date.now(), opts.revocations.raw),
        ) as WasmRoomCommand[];
        if (opts.identity) {
          try {
            engine.export_revocations_into(opts.revocations.raw);
          } catch {}
        }
        room.lastRevGen = opts.revocations.generation();
        room.dispatchBatch(impCmds);
      }
      for (const rootHex of opts.pinnedRoots ?? []) {
        engine.pin_root(rootHex);
      }
    } catch (err) {
      room.closed = true;
      engine.free();
      throw err;
    }
    room.pendingInitial = endpoints.length;

    const connectOne = async (idx: number, ep: RoomEndpoint): Promise<void> => {
      if (isNode) {
        const { default: WebSocketImpl } = await import("ws");
        const headers: Record<string, string> = {};
        if (ep.hostHeader) headers["Host"] = ep.hostHeader;
        if (ep.originHeader) headers["Origin"] = ep.originHeader;

        let wsOpts: Record<string, unknown> = {
          headers,
          maxPayload: 1_048_576,
          handshakeTimeout: 30_000,
        };
        if (ep.proxy) {
          const parsed = new URL(ep.wsUrl);
          const useTls = parsed.protocol === "wss:";
          const port = Number(parsed.port || (useTls ? "443" : "80"));
          const sock = await openProxiedSocket(parsed.hostname, port, useTls, ep.proxy);
          wsOpts = {
            headers,
            maxPayload: 1_048_576,
            handshakeTimeout: 30_000,
            createConnection: () => sock,
          };
        }
        const ws = new WebSocketImpl(ep.wsUrl, wsOpts);
        const wsObj: WsLike = {
          send: (d) => ws.send(d),
          close: () => ws.close(),
        };
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => {
            if (room.closed) {
              try {
                ws.close();
              } catch {}
              resolve();
              return;
            }
            room.openSockets.set(idx, wsObj);
            ws.on("error", () => {});
            ws.on("message", (data: Buffer | string) => {
              room.handleEndpointMessage(idx, typeof data === "string" ? data : data.toString("utf8"));
            });
            ws.on("close", () => room.handleEndpointClosed(idx));
            wsObj.send(JSON.stringify({ t: "join", room: roomId, peer: peerId }));
            resolve();
          });
          ws.once("error", reject);
        });
      } else {
        const ws = new globalThis.WebSocket(ep.wsUrl);
        const wsObj: WsLike = {
          send: (d) => ws.send(d),
          close: () => ws.close(),
        };
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => {
            if (room.closed) {
              try {
                ws.close();
              } catch {}
              resolve();
              return;
            }
            room.openSockets.set(idx, wsObj);
            ws.onmessage = (ev) => {
              if (typeof ev.data === "string") room.handleEndpointMessage(idx, ev.data);
            };
            ws.onclose = () => room.handleEndpointClosed(idx);
            wsObj.send(JSON.stringify({ t: "join", room: roomId, peer: peerId }));
            resolve();
          };
          ws.onerror = (e) => reject(e);
        });
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = 0;
        let lastErr: unknown;
        let finished = false;
        let settleTimer: ReturnType<typeof setTimeout> | undefined;

        const finishOk = () => {
          if (finished) return;
          finished = true;
          if (settleTimer) clearTimeout(settleTimer);
          resolve();
        };

        const finishErr = () => {
          if (finished) return;
          finished = true;
          if (settleTimer) clearTimeout(settleTimer);
          reject(lastErr ?? new Error("all room endpoints failed"));
        };

        endpoints.forEach((ep, idx) => {
          connectOne(idx, ep)
            .then(() => {
              room.pendingInitial = Math.max(0, room.pendingInitial - 1);
              settled++;
              if (finished) return;
              if (settled === endpoints.length) {
                finishOk();
              } else if (endpoints.length > 1 && !settleTimer) {
                settleTimer = setTimeout(finishOk, MULTI_CONNECT_SETTLE_MS);
                if (typeof settleTimer.unref === "function") settleTimer.unref();
              }
            })
            .catch((err) => {
              room.pendingInitial = Math.max(0, room.pendingInitial - 1);
              settled++;
              lastErr = err;
              if (finished) {
                if (room.openSockets.size === 0 && room.pendingInitial === 0 && !room.closed) {
                  room.emitWsClosedOnce();
                }
                return;
              }
              if (settled === endpoints.length) {
                if (room.openSockets.size > 0) finishOk();
                else finishErr();
              }
            });
        });
      });
    } catch (err) {
      room.closed = true;
      for (const s of room.openSockets.values()) {
        try {
          s.close();
        } catch {}
      }
      room.openSockets.clear();
      engine.free();
      throw err;
    }

    const tickMs = Math.max(50, engine.recommended_tick_ms());
    room.tickTimer = setInterval(() => {
      if (room.closed) return;
      if (room.revocations) {
        try {
          const g = room.revocations.generation();
          if (g !== room.lastRevGen) {
            const scmds = JSON.parse(
              room.engine.sync_from_revocations_json(Date.now(), room.revocations.raw),
            ) as WasmRoomCommand[];
            room.lastRevGen = g;
            room.dispatchBatch(scmds);
          }
        } catch {}
      }
      room.feed({ type: "timer_tick" });
    }, tickMs);
    room.pingTimer = setInterval(() => {
      if (!room.closed) {
        const pingFrame = JSON.stringify({ t: "ping" });
        for (const s of room.openSockets.values()) {
          try {
            s.send(pingFrame);
          } catch {}
        }
      }
    }, 20000);
    if (typeof room.tickTimer.unref === "function") room.tickTimer.unref();
    if (typeof room.pingTimer.unref === "function") room.pingTimer.unref();

    return room;
  }

  get roomId(): string {
    return this.engine.room_id();
  }

  get peerId(): string {
    return this.engine.self_peer_id();
  }

  get pubsubTopic(): string {
    return this.engine.pubsub_topic();
  }

  verifiedPeers(): string[] {
    if (this.closed) return [];
    return JSON.parse(this.engine.verified_peers_json()) as string[];
  }

  peerAllowDirect(peerId: string): boolean {
    if (this.closed) return false;
    return this.engine.peer_allow_direct(peerId);
  }

  on(listener: (ev: RoomEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  selfDelegationUsable(): boolean {
    if (this.closed) return false;
    return this.engine.self_delegation_usable(Date.now());
  }

  sendJson(payload: unknown): void {
    if (!this.closed && !this.engine.self_delegation_usable(Date.now())) {
      this.feed({ type: "send_json", payload });
      throw new Error("local delegated identity expired or revoked");
    }
    this.feed({ type: "send_json", payload });
  }

  sendBinary(data: Uint8Array): void {
    if (!this.closed && !this.engine.self_delegation_usable(Date.now())) {
      this.feed({ type: "send_binary", data_b64: bytesToBase64(data) });
      throw new Error("local delegated identity expired or revoked");
    }
    this.feed({ type: "send_binary", data_b64: bytesToBase64(data) });
  }

  setPeerDirectTrust(peerId: string, trusted: boolean): void {
    this.feed({ type: "set_peer_direct_trust", peer_id: peerId, trusted });
  }

  sendRevocation(tombstone: RevocationTombstone): void {
    this.feed({ type: "send_revocation", tombstone });
  }

  ingestRevocation(tombstone: RevocationTombstone): void {
    this.feed({ type: "ingest_revocation", tombstone });
  }

  pinRoot(rootFpHex: string): void {
    if (this.closed) {
      throw new Error("room closed");
    }
    this.engine.pin_root(rootFpHex);
    if (this.revocations) {
      try {
        this.revocations.pinRoot(rootFpHex);
      } catch {}
    }
  }

  revocationsJson(): string {
    if (this.closed) {
      if (this.cachedRevocationsJson !== undefined) {
        return this.cachedRevocationsJson;
      }
      throw new Error("room closed");
    }
    return this.engine.revocations_json();
  }

  peerDelegation(peerId: string): PeerDelegationInfo | null {
    if (this.closed) return null;
    const raw = this.engine.peer_delegation_json(peerId);
    return raw ? (JSON.parse(raw) as PeerDelegationInfo) : null;
  }

  enableMedia(enabled = true): void {
    if (this.closed) throw new Error("room closed");
    const cmds = JSON.parse(this.engine.enable_media(Date.now(), enabled)) as WasmRoomCommand[];
    this.dispatchBatch(cmds);
  }

  sendMediaSignal(to: string, payload: Record<string, unknown>): void {
    if (this.closed) throw new Error("room closed");
    const cmds = JSON.parse(
      this.engine.send_media_signal_json(Date.now(), to, JSON.stringify(payload)),
    ) as WasmRoomCommand[];
    this.dispatchBatch(cmds);
  }

  /** @internal */
  _attachMediaSession(): void {
    if (this.closed) throw new Error("room closed");
    if (this.mediaSessionActive) {
      throw new Error("a RoomMediaSession is already active on this Room");
    }
    this.mediaSessionActive = true;
  }

  /** @internal */
  _detachMediaSession(): void {
    this.mediaSessionActive = false;
  }

  mediaEnabled(): boolean {
    if (this.closed) return false;
    return this.engine.media_enabled();
  }

  rotateMediaEpoch(): void {
    if (this.closed) throw new Error("room closed");
    const cmds = JSON.parse(this.engine.rotate_media_epoch_json(Date.now())) as WasmRoomCommand[];
    this.dispatchBatch(cmds);
  }

  outboundMediaKey(): MediaEpochKey {
    if (this.closed) throw new Error("room closed");
    return new MediaEpochKey(this.engine.outbound_media_key(Date.now()));
  }

  inboundMediaKey(peerId: string): MediaEpochKey | null {
    if (this.closed) return null;
    const raw = this.engine.inbound_media_key(peerId, Date.now());
    return raw ? new MediaEpochKey(raw) : null;
  }

  peerMediaRtcPolicy(peerId: string): MediaRtcPolicy {
    if (this.closed) return { allowed: false, relayOnly: true };
    const p = JSON.parse(this.engine.peer_media_rtc_policy_json(peerId, Date.now())) as {
      allowed: boolean;
      relay_only: boolean;
    };
    return { allowed: Boolean(p.allowed), relayOnly: Boolean(p.relay_only) };
  }

  peerSafetyNumber(peerId: string): string[] | null {
    if (this.closed) return null;
    const raw = this.engine.peer_safety_number_json(peerId, Date.now());
    return raw ? (JSON.parse(raw) as string[]) : null;
  }

  mediaSafetyNumber(): string[] | null {
    if (this.closed) return null;
    const raw = this.engine.media_safety_number_json(Date.now());
    return raw ? (JSON.parse(raw) as string[]) : null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const adapter of this.peers.values()) {
      adapter.close();
    }
    this.peers.clear();
    const leaveFrame = JSON.stringify({ t: "leave" });
    for (const s of this.openSockets.values()) {
      try {
        s.send(leaveFrame);
      } catch {}
      try {
        s.close();
      } catch {}
    }
    this.openSockets.clear();
    this.endpointRosters.clear();
    try {
      this.cachedRevocationsJson = this.engine.revocations_json();
    } catch {}
    this.engine.free();
    this.queue.length = 0;
    this.droppedEvents = 0;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<RoomEvent> {
    this.iteratorActive = true;
    return {
      next: () => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift()!, done: false });
        }
        if (this.droppedEvents > 0) {
          const count = this.droppedEvents;
          this.droppedEvents = 0;
          return Promise.resolve({ value: { type: "events_dropped", count }, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }

  private emit(ev: RoomEvent): void {
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {}
    }
    if (!this.iteratorActive && this.waiters.length === 0) {
      return;
    }
    if (this.waiters.length > 0) {
      this.waiters.shift()!({ value: ev, done: false });
      return;
    }
    const critical =
      ev.type === "peer_verified" ||
      ev.type === "peer_left" ||
      ev.type === "ws_closed" ||
      ev.type === "self_delegation_invalid" ||
      ev.type === "media_epoch_changed" ||
      ev.type === "media_signal";
    if (this.queue.length >= MAX_EVENT_QUEUE && !critical) {
      this.droppedEvents++;
      return;
    }
    this.queue.push(ev);
  }

  private dispatchBatch(cmds: WasmRoomCommand[]): void {
    const promote: string[] = [];
    for (const cmd of cmds) {
      try {
        this.dispatch(cmd, promote);
      } catch {}
    }
    for (const pid of promote) {
      this.feed({ type: "set_peer_direct_trust", peer_id: pid, trusted: true });
    }
  }

  private feed(input: Record<string, unknown>): void {
    if (this.closed) return;
    const cmds = JSON.parse(
      this.engine.handle_input_json(Date.now(), JSON.stringify(input)),
    ) as WasmRoomCommand[];
    this.dispatchBatch(cmds);
  }

  private dispatch(cmd: WasmRoomCommand, promote: string[]): void {
    switch (cmd.type) {
      case "send_ws_signal": {
        let payloadVal: unknown = cmd.payload;
        if (typeof cmd.payload === "string") {
          try {
            payloadVal = JSON.parse(cmd.payload);
          } catch {}
        }
        const frame = JSON.stringify({ t: "signal", to: cmd.to, payload: payloadVal });
        for (const sock of this.openSockets.values()) {
          try {
            sock.send(frame);
          } catch {}
        }
        break;
      }
      case "send_dc_text":
        this.peers.get(cmd.to!)?.sendText(cmd.text!);
        break;
      case "send_dc_binary":
        this.peers.get(cmd.to!)?.sendBinary(base64ToBytes(cmd.data_b64!));
        break;
      case "create_peer_connection": {
        if (!this.rtcFactory || !cmd.peer_id) break;
        const pid = cmd.peer_id;
        const adapter = this.rtcFactory({
          peerId: pid,
          channelLabel: cmd.channel_label ?? "",
          relayOnly: Boolean(cmd.relay_only),
          iceRestart: Boolean(cmd.ice_restart),
          iceServers: this.iceServers,
        });
        adapter.onLocalOffer((sdp) => this.feed({ type: "local_offer", peer_id: pid, sdp }));
        adapter.onLocalAnswer((sdp) => this.feed({ type: "local_answer", peer_id: pid, sdp }));
        adapter.onLocalIceCandidate((c) =>
          this.feed({
            type: "local_ice_candidate",
            peer_id: pid,
            candidate: c ? c.candidate : null,
            sdp_mid: c?.sdpMid ?? null,
            sdp_mline_index: c?.sdpMLineIndex ?? null,
          }),
        );
        adapter.onDcOpen(() => this.feed({ type: "dc_open", peer_id: pid }));
        adapter.onDcClosed(() => this.feed({ type: "dc_closed", peer_id: pid }));
        adapter.onDcText((text) => this.feed({ type: "dc_text", from: pid, text }));
        adapter.onDcBinary((data) =>
          this.feed({ type: "dc_binary", from: pid, data_b64: bytesToBase64(data) }),
        );
        this.peers.set(pid, adapter);
        break;
      }
      case "create_offer": {
        const res = this.peers.get(cmd.peer_id!)?.createOffer();
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
        break;
      }
      case "create_answer": {
        const res = this.peers.get(cmd.peer_id!)?.createAnswer(cmd.remote_sdp!);
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
        break;
      }
      case "set_remote_answer": {
        const res = this.peers.get(cmd.peer_id!)?.setRemoteAnswer(cmd.remote_sdp!);
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
        break;
      }
      case "add_ice_candidate": {
        const res = this.peers.get(cmd.peer_id!)?.addIceCandidate(
          cmd.candidate
            ? {
                candidate: cmd.candidate,
                sdpMid: cmd.sdp_mid ?? null,
                sdpMLineIndex: cmd.sdp_mline_index ?? null,
              }
            : null,
        );
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
        break;
      }
      case "close_peer_connection": {
        const a = this.peers.get(cmd.peer_id!);
        if (a) {
          this.peers.delete(cmd.peer_id!);
          a.close();
        }
        break;
      }
      case "emit_peer_verified": {
        const identity = cmd.identity ?? null;
        const delegation = cmd.delegation ?? null;
        if (this.revocations && identity) {
          try {
            this.engine.export_revocations_into(this.revocations.raw);
          } catch {}
        }
        this.emit({ type: "peer_verified", peerId: cmd.peer_id!, identity, delegation });
        if (this.allowsDirect) {
          try {
            if (this.allowsDirect(cmd.peer_id!, identity) === true) {
              promote.push(cmd.peer_id!);
            }
          } catch {}
        }
        break;
      }
      case "emit_identity_revoked": {
        if (this.revocations) {
          try {
            this.engine.export_revocations_into(this.revocations.raw);
          } catch {}
        }
        if (cmd.root && cmd.tombstone) {
          this.emit({
            type: "identity_revoked",
            root: cmd.root,
            tombstone: cmd.tombstone,
          });
        }
        break;
      }
      case "emit_self_delegation_invalid": {
        this.emit({
          type: "self_delegation_invalid",
          reason: String((cmd as { reason?: unknown }).reason ?? "invalid"),
        });
        break;
      }
      case "emit_peer_left":
        this.emit({ type: "peer_left", peerId: cmd.peer_id! });
        break;
      case "emit_message":
        this.emit({ type: "message", from: cmd.from!, payload: cmd.payload });
        break;
      case "emit_binary":
        this.emit({ type: "binary", from: cmd.from!, data: base64ToBytes(cmd.data_b64!) });
        break;
      case "emit_assembly_dropped":
        this.emit({
          type: "assembly_dropped",
          from: cmd.from!,
          id: cmd.id!,
          reason: cmd.reason!,
        });
        break;
      case "emit_direct_policy_changed":
        this.emit({
          type: "direct_policy_changed",
          peerId: cmd.peer_id!,
          allowDirect: Boolean(cmd.allow_direct),
        });
        break;
      case "emit_media_epoch_changed":
        this.emit({
          type: "media_epoch_changed",
          peerId: cmd.peer_id!,
          epoch: String(cmd.epoch ?? ""),
          gen: Number(cmd.gen ?? 0),
          purgePrior: Boolean(cmd.purge_prior),
        });
        break;
      case "emit_media_signal":
        if (cmd.from && cmd.payload && typeof cmd.payload === "object" && !Array.isArray(cmd.payload)) {
          this.emit({
            type: "media_signal",
            from: cmd.from,
            payload: cmd.payload as Record<string, unknown>,
          });
        }
        break;
      default:
        break;
    }
  }

  toString(): string {
    return "Room(<redacted>)";
  }

  toJSON(): string {
    return "Room(<redacted>)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Room(<redacted>)";
  }
}
