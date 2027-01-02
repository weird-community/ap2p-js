import { getWasm } from "./wasm.js";
import {
  base64ToBytes,
  bytesToBase64,
  generatePeerId,
  HybridIdentity,
  NamespaceConfig,
  PeerNotFoundError,
  RevocationStore,
  RoomSecret,
} from "./crypto.js";
import { openProxiedSocket } from "./proxy.js";
import { MediaEpochKey } from "./media.js";
import { BlobSender, DEFAULT_BLOB_CHUNK_SIZE } from "./pins.js";
import type {
  CoverTrafficOptions,
  Fingerprint,
  IpPrivacyMode,
  MediaRtcPolicy,
  PeerDelegationInfo,
  PeerIdentityInfo,
  PeerPublicKeys,
  PeerTransport,
  ProxyOptions,
  RevocationTombstone,
  RoomConnectionStatus,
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
  autoReconnect?: boolean;
  maxReconnectDelayMs?: number;
  pingTimeoutMs?: number;
  wakeProbeTimeoutMs?: number;
}

const MAX_ROSTER_PEERS = 4096;
const MAX_EVENT_QUEUE = 512;
const MAX_STATE_EVENTS = 4096;
const MULTI_CONNECT_SETTLE_MS = 250;
const PING_INTERVAL_MS = 20_000;
const FATAL_RELAY_ERROR_CODES = new Set([
  "room-full",
  "too-many-rooms",
  "origin-not-allowed",
  "invalid-room",
  "invalid-peer",
  "app-suspended",
]);

function base64UrlDecode(s: string): Uint8Array {
  let str = s.replace(/-/g, "+").replace(/_/g, "/");
  const rem = str.length % 4;
  if (rem > 0) str += "=".repeat(4 - rem);
  return base64ToBytes(str);
}

function parsePeerPublicKeys(raw: string | undefined): PeerPublicKeys | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as {
      ed_pub?: string;
      mldsa_pub?: string;
      root_ed_pub?: string;
      root_mldsa_pub?: string;
    };
    if (!obj.ed_pub || !obj.mldsa_pub) return null;
    const ed25519 = base64UrlDecode(obj.ed_pub);
    const mldsa65 = base64UrlDecode(obj.mldsa_pub);
    const rootEd25519 = obj.root_ed_pub ? base64UrlDecode(obj.root_ed_pub) : undefined;
    const rootMldsa65 = obj.root_mldsa_pub ? base64UrlDecode(obj.root_mldsa_pub) : undefined;
    return {
      ed25519,
      mldsa65,
      rootEd25519,
      rootMldsa65,
      ed25519Base64Url: obj.ed_pub,
      mldsa65Base64Url: obj.mldsa_pub,
      rootEd25519Base64Url: obj.root_ed_pub,
      rootMldsa65Base64Url: obj.root_mldsa_pub,
      effectiveEd25519: rootEd25519 ?? ed25519,
      effectiveMldsa65: rootMldsa65 ?? mldsa65,
    };
  } catch {
    return null;
  }
}

interface WsLike {
  send(data: string): void;
  close(): void;
  terminate(): void;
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
  private readonly socketOpenedAt = new Map<number, number>();
  private readonly pingDeadlines = new Map<number, number>();
  private readonly wakeProbeActive = new Set<number>();
  private readonly probeTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly connectingEndpoints = new Set<number>();
  private readonly connectGens = new Map<number, number>();
  private readonly connectingAborts = new Map<number, () => void>();
  private nextConnectGen = 1;
  private readonly peerPcGens = new Map<string, number>();
  private readonly reconnectTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<number, number>();
  private readonly fatalEndpoints = new Set<number>();
  private readonly peerTransports = new Map<string, PeerTransport>();
  private readonly peerFingerprints = new Map<string, Fingerprint>();
  private readonly peerKeys = new Map<string, PeerPublicKeys>();
  private readonly endpointRosters = new Map<number, string[]>();
  private resolvedEndpoints: RoomEndpoint[] = [];
  private isNodeRuntime = false;
  private autoReconnect = true;
  private maxReconnectDelayMs = 30_000;
  private pingTimeoutMs = 12_000;
  private wakeProbeTimeoutMs = 3_500;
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
  private dataCount = 0;
  private stateCount = 0;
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

  private emitWsClosedOnce(reason = "ws_closed"): void {
    if (!this.wsClosedEmitted && !this.closed) {
      this.wsClosedEmitted = true;
      this.emit({ type: "connection_status", status: { state: "closed", reason } });
      this.emit({ type: "ws_closed" });
    }
  }

  private emitJoinedStatus(): void {
    if (this.closed) return;
    this.wsClosedEmitted = false;
    this.emit({
      type: "connection_status",
      status: {
        state: "joined",
        activeEndpoints: this.openSockets.size,
        totalEndpoints: this.resolvedEndpoints.length,
      },
    });
  }

  private refreshPeerTransport(peerId: string): void {
    if (this.closed) return;
    const raw = this.engine.peer_transport(peerId) as PeerTransport | undefined;
    if (!raw) {
      this.peerTransports.delete(peerId);
      return;
    }
    if (this.peerTransports.get(peerId) !== raw) {
      this.peerTransports.set(peerId, raw);
      this.emit({ type: "peer_transport_changed", peerId, transport: raw });
    }
  }

  private scheduleReconnect(idx: number): void {
    if (
      this.closed ||
      !this.autoReconnect ||
      this.fatalEndpoints.has(idx) ||
      this.openSockets.has(idx) ||
      this.connectingEndpoints.has(idx) ||
      this.reconnectTimers.has(idx) ||
      idx < 0 ||
      idx >= this.resolvedEndpoints.length
    ) {
      return;
    }
    const attempt = (this.reconnectAttempts.get(idx) ?? 0) + 1;
    this.reconnectAttempts.set(idx, attempt);
    if (this.openSockets.size === 0) {
      this.emit({ type: "connection_status", status: { state: "reconnecting", attempt } });
    }
    const base = Math.min(this.maxReconnectDelayMs, 500 * Math.pow(2, Math.max(0, attempt - 1)));
    const delayMs = Math.max(100, Math.floor(base * (0.75 + 0.5 * Math.random())));
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(idx);
      void this.attemptReconnectEndpoint(idx);
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    this.reconnectTimers.set(idx, timer);
  }

  private allocConnectGen(idx: number): number {
    const g = this.nextConnectGen++;
    this.connectGens.set(idx, g);
    return g;
  }

  private async openSocketForEndpoint(idx: number, ep: RoomEndpoint, gen: number): Promise<WsLike> {
    const roomId = this.roomId;
    const peerId = this.peerId;
    const isStale = () => this.closed || this.fatalEndpoints.has(idx) || this.connectGens.get(idx) !== gen;
    if (this.isNodeRuntime) {
      const { default: WebSocketImpl } = await import("ws");
      if (isStale()) throw new Error("connect superseded");
      const headers: Record<string, string> = {};
      if (ep.hostHeader) headers["Host"] = ep.hostHeader;
      if (ep.originHeader) headers["Origin"] = ep.originHeader;

      let wsOpts: Record<string, unknown> = {
        headers,
        maxPayload: 1_048_576,
        handshakeTimeout: 10_000,
      };
      if (ep.proxy) {
        const parsed = new URL(ep.wsUrl);
        const useTls = parsed.protocol === "wss:";
        const port = Number(parsed.port || (useTls ? "443" : "80"));
        let cancelled = false;
        const preAbort = () => {
          cancelled = true;
        };
        this.connectingAborts.set(idx, preAbort);
        const sock = await openProxiedSocket(parsed.hostname, port, useTls, ep.proxy);
        if (this.connectingAborts.get(idx) === preAbort) this.connectingAborts.delete(idx);
        if (cancelled || isStale()) {
          try { sock.destroy(); } catch {}
          throw new Error("connect superseded");
        }
        wsOpts = {
          headers,
          maxPayload: 1_048_576,
          handshakeTimeout: 10_000,
          createConnection: () => sock,
        };
      }
      const ws = new WebSocketImpl(ep.wsUrl, wsOpts);
      const wsObj: WsLike = {
        send: (d) => ws.send(d),
        close: () => ws.close(),
        terminate: () => {
          try { ws.terminate(); } catch { try { ws.close(); } catch {} }
        },
      };
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const doneErr = (e: unknown) => {
          if (settled) return;
          settled = true;
          if (this.connectingAborts.get(idx) === abortFn) this.connectingAborts.delete(idx);
          reject(e);
        };
        const abortFn = () => {
          try { ws.terminate(); } catch { try { ws.close(); } catch {} }
          doneErr(new Error("connect cancelled"));
        };
        this.connectingAborts.set(idx, abortFn);
        if (isStale()) {
          abortFn();
          return;
        }
        ws.once("open", () => {
          if (settled) {
            try { ws.close(); } catch {}
            return;
          }
          settled = true;
          if (this.connectingAborts.get(idx) === abortFn) this.connectingAborts.delete(idx);
          if (isStale() || this.openSockets.has(idx)) {
            try { ws.close(); } catch {}
            resolve();
            return;
          }
          this.openSockets.set(idx, wsObj);
          this.socketOpenedAt.set(idx, Date.now());
          ws.on("error", () => {});
          ws.on("message", (data: Buffer | string) => {
            this.handleEndpointMessage(idx, wsObj, typeof data === "string" ? data : data.toString("utf8"));
          });
          ws.on("close", () => this.handleEndpointClosed(idx, wsObj));
          wsObj.send(JSON.stringify({ t: "join", room: roomId, peer: peerId }));
          resolve();
        });
        ws.once("error", doneErr);
      });
      return wsObj;
    } else {
      const ws = new globalThis.WebSocket(ep.wsUrl);
      const wsObj: WsLike = {
        send: (d) => ws.send(d),
        close: () => ws.close(),
        terminate: () => {
          try { ws.close(); } catch {}
        },
      };
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const doneErr = (e: unknown) => {
          if (settled) return;
          settled = true;
          if (this.connectingAborts.get(idx) === abortFn) this.connectingAborts.delete(idx);
          reject(e);
        };
        const abortFn = () => {
          try { ws.close(); } catch {}
          doneErr(new Error("connect cancelled"));
        };
        this.connectingAborts.set(idx, abortFn);
        if (isStale()) {
          abortFn();
          return;
        }
        ws.onopen = () => {
          if (settled) {
            try { ws.close(); } catch {}
            return;
          }
          settled = true;
          if (this.connectingAborts.get(idx) === abortFn) this.connectingAborts.delete(idx);
          if (isStale() || this.openSockets.has(idx)) {
            try { ws.close(); } catch {}
            resolve();
            return;
          }
          this.openSockets.set(idx, wsObj);
          this.socketOpenedAt.set(idx, Date.now());
          ws.onmessage = (ev) => {
            if (typeof ev.data === "string") this.handleEndpointMessage(idx, wsObj, ev.data);
          };
          ws.onclose = () => this.handleEndpointClosed(idx, wsObj);
          wsObj.send(JSON.stringify({ t: "join", room: roomId, peer: peerId }));
          resolve();
        };
        ws.onerror = doneErr;
      });
      return wsObj;
    }
  }

  private async attemptReconnectEndpoint(idx: number): Promise<void> {
    if (
      this.closed ||
      this.fatalEndpoints.has(idx) ||
      this.openSockets.has(idx) ||
      this.connectingEndpoints.has(idx)
    ) {
      return;
    }
    const ep = this.resolvedEndpoints[idx];
    if (!ep) return;
    this.connectingEndpoints.add(idx);
    const gen = this.allocConnectGen(idx);
    try {
      await this.openSocketForEndpoint(idx, ep, gen);
      if (this.connectGens.get(idx) !== gen) return;
      this.connectingEndpoints.delete(idx);
      if (this.openSockets.has(idx) && !this.closed && !this.fatalEndpoints.has(idx)) {
        this.emitJoinedStatus();
      }
    } catch {
      if (this.connectGens.get(idx) !== gen) return;
      this.connectingEndpoints.delete(idx);
      if (!this.closed && this.autoReconnect && !this.fatalEndpoints.has(idx) && !this.openSockets.has(idx)) {
        this.scheduleReconnect(idx);
      } else if (
        !this.closed &&
        this.openSockets.size === 0 &&
        this.pendingInitial === 0 &&
        this.reconnectTimers.size === 0 &&
        this.connectingEndpoints.size === 0
      ) {
        this.emitWsClosedOnce(this.fatalEndpoints.size === 0 ? "ws_closed" : "relay_rejected");
      }
    }
  }

  private clearPingState(idx: number): void {
    this.pingDeadlines.delete(idx);
    this.wakeProbeActive.delete(idx);
    const tm = this.probeTimers.get(idx);
    if (tm) {
      clearTimeout(tm);
      this.probeTimers.delete(idx);
    }
  }

  private armPingDeadline(idx: number, wsObj: WsLike, isWakeProbe: boolean): void {
    const now = Date.now();
    const timeoutMs = isWakeProbe ? this.wakeProbeTimeoutMs : this.pingTimeoutMs;
    const newDeadline = now + timeoutMs;
    if (isWakeProbe) {
      this.wakeProbeActive.add(idx);
    }
    const existing = this.pingDeadlines.get(idx);
    if (existing !== undefined && existing <= newDeadline) {
      return;
    }
    this.pingDeadlines.set(idx, newDeadline);
    const prev = this.probeTimers.get(idx);
    if (prev) clearTimeout(prev);
    const tm = setTimeout(() => {
      this.probeTimers.delete(idx);
      this.handlePingTimeout(idx, wsObj);
    }, timeoutMs);
    if (typeof tm.unref === "function") tm.unref();
    this.probeTimers.set(idx, tm);
  }

  private handlePingTimeout(idx: number, wsObj: WsLike): void {
    if (this.closed || this.openSockets.get(idx) !== wsObj || !this.pingDeadlines.has(idx)) {
      return;
    }
    const wasWake = this.wakeProbeActive.has(idx);
    this.clearPingState(idx);
    this.handleEndpointClosed(idx, wsObj, true, wasWake);
  }

  async wake(): Promise<void> {
    if (this.closed) return;
    const wasFatal = Array.from(this.fatalEndpoints);
    this.fatalEndpoints.clear();
    let hadFatalRoster = false;
    for (const idx of wasFatal) {
      this.clearPingState(idx);
      if (this.endpointRosters.delete(idx)) hadFatalRoster = true;
      const s = this.openSockets.get(idx);
      if (s) {
        this.openSockets.delete(idx);
        this.socketOpenedAt.delete(idx);
        try { s.terminate(); } catch {}
      }
    }
    if (hadFatalRoster) {
      try {
        this.feed({ type: "roster_update", peers: this.unionRoster() });
      } catch {}
    }
    const pingFrame = JSON.stringify({ t: "ping" });
    const now = Date.now();
    for (const [idx, s] of Array.from(this.openSockets.entries())) {
      const opened = this.socketOpenedAt.get(idx);
      if (opened !== undefined && now - opened >= 10_000) {
        this.reconnectAttempts.set(idx, 0);
      }
      try {
        s.send(pingFrame);
        this.armPingDeadline(idx, s, true);
      } catch {
        this.handleEndpointClosed(idx, s, true, true);
      }
    }
    for (let idx = 0; idx < this.resolvedEndpoints.length; idx++) {
      if (!this.openSockets.has(idx)) {
        const t = this.reconnectTimers.get(idx);
        if (t) {
          clearTimeout(t);
          this.reconnectTimers.delete(idx);
        }
        const abort = this.connectingAborts.get(idx);
        this.connectingAborts.delete(idx);
        this.allocConnectGen(idx);
        this.connectingEndpoints.delete(idx);
        if (abort) {
          try { abort(); } catch {}
        }
        this.reconnectAttempts.set(idx, 0);
        void this.attemptReconnectEndpoint(idx);
      }
    }
  }

  private handleEndpointMessage(idx: number, wsObj: WsLike, rawText: string): void {
    if (this.closed || this.openSockets.get(idx) !== wsObj) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const frame = parsed as Record<string, unknown>;
    const t = frame["t"] ?? frame["type"];
    const isRateLimitedErr =
      t === "error" && (frame["code"] === "rate-limited" || frame["code"] === "app-rate-limited");
    if (!this.wakeProbeActive.has(idx) || t === "pong" || isRateLimitedErr) {
      this.clearPingState(idx);
    }
    if (t === "pong") {
      this.reconnectAttempts.set(idx, 0);
      return;
    }
    const selfPid = this.peerId;
    try {
      if (t === "error") {
        const code = typeof frame["code"] === "string" ? frame["code"] : "unknown";
        const message = typeof frame["message"] === "string" ? frame["message"] : undefined;
        if (FATAL_RELAY_ERROR_CODES.has(code)) {
          this.fatalEndpoints.add(idx);
          const timer = this.reconnectTimers.get(idx);
          if (timer) {
            clearTimeout(timer);
            this.reconnectTimers.delete(idx);
          }
        } else {
          this.reconnectAttempts.set(idx, Math.max(1, (this.reconnectAttempts.get(idx) ?? 0) + 1));
        }
        this.emit({ type: "relay_error", code, message, endpointIndex: idx });
        return;
      }
      if (t === "peers" && Array.isArray(frame["peers"])) {
        this.reconnectAttempts.set(idx, 0);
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

  private handleEndpointClosed(
    idx: number,
    wsObj?: WsLike,
    abort = false,
    immediateReconnect = false,
  ): void {
    if (this.closed) return;
    if (wsObj && this.openSockets.get(idx) !== wsObj) return;
    this.clearPingState(idx);
    const old = this.openSockets.get(idx);
    this.openSockets.delete(idx);
    this.socketOpenedAt.delete(idx);
    if (abort && old) {
      try { old.terminate(); } catch {}
    }
    if (this.endpointRosters.delete(idx)) {
      try {
        this.feed({ type: "roster_update", peers: this.unionRoster() });
      } catch {}
    }
    if (immediateReconnect && !this.fatalEndpoints.has(idx) && idx >= 0 && idx < this.resolvedEndpoints.length) {
      const t = this.reconnectTimers.get(idx);
      if (t) {
        clearTimeout(t);
        this.reconnectTimers.delete(idx);
      }
      const ab = this.connectingAborts.get(idx);
      this.connectingAborts.delete(idx);
      this.allocConnectGen(idx);
      this.connectingEndpoints.delete(idx);
      if (ab) {
        try { ab(); } catch {}
      }
      this.reconnectAttempts.set(idx, 0);
      if (this.openSockets.size === 0) {
        this.emit({ type: "connection_status", status: { state: "reconnecting", attempt: 1 } });
      }
      void this.attemptReconnectEndpoint(idx);
    } else if (this.autoReconnect && !this.fatalEndpoints.has(idx)) {
      this.scheduleReconnect(idx);
    } else if (
      this.openSockets.size === 0 &&
      this.pendingInitial === 0 &&
      this.reconnectTimers.size === 0 &&
      this.connectingEndpoints.size === 0
    ) {
      const reason = this.fatalEndpoints.size === 0 ? "ws_closed" : "relay_rejected";
      this.emitWsClosedOnce(reason);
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
    room.resolvedEndpoints = endpoints;
    room.isNodeRuntime = isNode;
    room.autoReconnect = opts.autoReconnect ?? true;
    room.maxReconnectDelayMs = Math.max(250, opts.maxReconnectDelayMs ?? 30_000);
    room.pingTimeoutMs = Math.max(200, opts.pingTimeoutMs ?? 12_000);
    room.wakeProbeTimeoutMs = Math.max(100, opts.wakeProbeTimeoutMs ?? 3_500);
    room.pendingInitial = endpoints.length;
    room.emit({ type: "connection_status", status: { state: "connecting" } });

    const connectOne = async (idx: number, ep: RoomEndpoint): Promise<void> => {
      room.connectingEndpoints.add(idx);
      const gen = room.allocConnectGen(idx);
      try {
        await room.openSocketForEndpoint(idx, ep, gen);
      } finally {
        if (room.connectGens.get(idx) === gen) {
          room.connectingEndpoints.delete(idx);
        }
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
                if (room.autoReconnect && !room.fatalEndpoints.has(idx) && !room.closed) {
                  room.scheduleReconnect(idx);
                } else if (
                  room.openSockets.size === 0 &&
                  room.pendingInitial === 0 &&
                  room.reconnectTimers.size === 0 &&
                  !room.closed
                ) {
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

    room.emitJoinedStatus();
    if (room.autoReconnect) {
      for (let idx = 0; idx < endpoints.length; idx++) {
        if (
          !room.openSockets.has(idx) &&
          !room.connectingEndpoints.has(idx) &&
          !room.fatalEndpoints.has(idx)
        ) {
          room.scheduleReconnect(idx);
        }
      }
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
    const pingIntervalMs = Math.min(PING_INTERVAL_MS, room.pingTimeoutMs * 2);
    room.pingTimer = setInterval(() => {
      if (!room.closed) {
        const pingFrame = JSON.stringify({ t: "ping" });
        const now = Date.now();
        for (const [idx, s] of Array.from(room.openSockets.entries())) {
          const opened = room.socketOpenedAt.get(idx);
          if (opened !== undefined && now - opened >= 10_000) {
            room.reconnectAttempts.set(idx, 0);
          }
          try {
            s.send(pingFrame);
            room.armPingDeadline(idx, s, false);
          } catch {
            room.handleEndpointClosed(idx, s, true);
          }
        }
      }
    }, pingIntervalMs);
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

  private flushPendingCommands(): void {
    if (this.closed) return;
    try {
      const cmds = JSON.parse(this.engine.drain_pending_commands_json()) as WasmRoomCommand[];
      if (cmds.length > 0) this.dispatchBatch(cmds);
    } catch {}
  }

  sendJsonTo(to: string, payload: unknown): void {
    if (this.closed) throw new Error("room closed");
    try {
      const cmds = JSON.parse(
        this.engine.send_json_to_json(Date.now(), to, JSON.stringify(payload)),
      ) as WasmRoomCommand[];
      this.dispatchBatch(cmds);
    } catch (err) {
      this.flushPendingCommands();
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("PEER_NOT_FOUND:")) {
        throw new PeerNotFoundError(msg.slice("PEER_NOT_FOUND:".length));
      }
      throw err;
    }
  }

  sendBinaryTo(to: string, data: Uint8Array): void {
    if (this.closed) throw new Error("room closed");
    try {
      const cmds = JSON.parse(
        this.engine.send_binary_to_json(Date.now(), to, data),
      ) as WasmRoomCommand[];
      this.dispatchBatch(cmds);
    } catch (err) {
      this.flushPendingCommands();
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("PEER_NOT_FOUND:")) {
        throw new PeerNotFoundError(msg.slice("PEER_NOT_FOUND:".length));
      }
      throw err;
    }
  }

  sendBlob(to: string, plaintext: Uint8Array, chunkSize = DEFAULT_BLOB_CHUNK_SIZE): BlobSender {
    const sender = new BlobSender(to, plaintext, chunkSize);
    this.sendBinaryTo(to, sender.offerFrame());
    return sender;
  }

  peerPublicKeys(peerId: string): PeerPublicKeys | null {
    if (this.closed) return null;
    return this.peerKeys.get(peerId) ?? parsePeerPublicKeys(this.engine.peer_public_keys_json(peerId));
  }

  peerIdentity(peerId: string): PeerIdentityInfo | null {
    if (this.closed) return null;
    const fp = this.peerFingerprints.get(peerId);
    const pks = this.peerPublicKeys(peerId);
    if (!fp || !pks) return null;
    return { fingerprint: fp, publicKeys: pks, delegation: this.peerDelegation(peerId) };
  }

  peerTransport(peerId: string): PeerTransport | null {
    if (this.closed) return null;
    return (this.engine.peer_transport(peerId) as PeerTransport | undefined) ?? null;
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
    for (const t of this.reconnectTimers.values()) clearTimeout(t);
    this.reconnectTimers.clear();
    for (const t of this.probeTimers.values()) clearTimeout(t);
    this.probeTimers.clear();
    this.pingDeadlines.clear();
    this.wakeProbeActive.clear();
    for (const abort of this.connectingAborts.values()) {
      try { abort(); } catch {}
    }
    this.connectingAborts.clear();
    this.connectingEndpoints.clear();
    this.peerTransports.clear();
    this.peerFingerprints.clear();
    this.peerKeys.clear();
    for (const adapter of this.peers.values()) {
      adapter.close();
    }
    this.peers.clear();
    this.peerPcGens.clear();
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

  private static isDataEvent(ev: RoomEvent): boolean {
    return (
      ev.type === "message" ||
      ev.type === "binary" ||
      ev.type === "assembly_dropped" ||
      ev.type === "identity_revoked"
    );
  }

  private popQueueFront(): RoomEvent | undefined {
    const ev = this.queue.shift();
    if (!ev) return undefined;
    if (Room.isDataEvent(ev)) this.dataCount--;
    else if (ev.type !== "events_dropped") this.stateCount--;
    return ev;
  }

  [Symbol.asyncIterator](): AsyncIterator<RoomEvent> {
    this.iteratorActive = true;
    return {
      next: () => {
        const ev = this.popQueueFront();
        if (ev) {
          return Promise.resolve({ value: ev, done: false });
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
    if (this.waiters.length > 0 && this.queue.length === 0 && this.droppedEvents === 0) {
      this.waiters.shift()!({ value: ev, done: false });
      return;
    }
    const isData = Room.isDataEvent(ev);
    if (isData) {
      if (this.dataCount >= MAX_EVENT_QUEUE) {
        this.droppedEvents++;
        return;
      }
      if (this.droppedEvents > 0) {
        this.queue.push({ type: "events_dropped", count: this.droppedEvents });
        this.droppedEvents = 0;
      }
      this.queue.push(ev);
      this.dataCount++;
    } else {
      if (this.droppedEvents > 0) {
        this.queue.push({ type: "events_dropped", count: this.droppedEvents });
        this.droppedEvents = 0;
      }
      let headEvicted = 0;
      while (
        (this.stateCount >= MAX_STATE_EVENTS || this.queue.length >= MAX_EVENT_QUEUE + MAX_STATE_EVENTS) &&
        this.queue.length > 0
      ) {
        const front = this.queue[0]!;
        if (front.type === "events_dropped" && this.queue.length > 1) {
          const second = this.queue.splice(1, 1)[0]!;
          if (Room.isDataEvent(second)) this.dataCount--;
          else if (second.type !== "events_dropped") this.stateCount--;
          headEvicted += second.type === "events_dropped" ? second.count : 1;
        } else {
          const old = this.popQueueFront();
          if (old) {
            headEvicted += old.type === "events_dropped" ? old.count : 1;
          }
        }
      }
      if (headEvicted > 0) {
        if (this.queue.length > 0 && this.queue[0]!.type === "events_dropped") {
          (this.queue[0] as { type: "events_dropped"; count: number }).count += headEvicted;
        } else {
          this.queue.unshift({ type: "events_dropped", count: headEvicted });
        }
      }
      this.queue.push(ev);
      this.stateCount++;
    }
    if (this.waiters.length > 0) {
      const next = this.popQueueFront();
      if (next) this.waiters.shift()!({ value: next, done: false });
    }
  }

  private dispatchBatch(cmds: WasmRoomCommand[]): void {
    const trustUpdates: Array<[string, boolean]> = [];
    for (const cmd of cmds) {
      try {
        this.dispatch(cmd, trustUpdates);
      } catch {}
    }
    for (const [pid, trusted] of trustUpdates) {
      this.feed({ type: "set_peer_direct_trust", peer_id: pid, trusted });
    }
  }

  private feed(input: Record<string, unknown>): void {
    if (this.closed) return;
    const cmds = JSON.parse(
      this.engine.handle_input_json(Date.now(), JSON.stringify(input)),
    ) as WasmRoomCommand[];
    this.dispatchBatch(cmds);
    if (
      (input["type"] === "dc_open" || input["type"] === "dc_closed") &&
      typeof input["peer_id"] === "string"
    ) {
      this.refreshPeerTransport(input["peer_id"]);
    }
  }

  private dispatch(cmd: WasmRoomCommand, trustUpdates: Array<[string, boolean]>): void {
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
        const old = this.peers.get(pid);
        if (old) {
          this.peers.delete(pid);
          try { old.close(); } catch {}
        }
        const pcGen = (this.peerPcGens.get(pid) ?? 0) + 1;
        this.peerPcGens.set(pid, pcGen);
        const adapter = this.rtcFactory({
          peerId: pid,
          channelLabel: cmd.channel_label ?? "",
          relayOnly: Boolean(cmd.relay_only),
          iceRestart: Boolean(cmd.ice_restart),
          iceServers: this.iceServers,
        });
        const active = () => this.peerPcGens.get(pid) === pcGen && this.peers.get(pid) === adapter;
        adapter.onLocalOffer((sdp) => { if (active()) this.feed({ type: "local_offer", peer_id: pid, sdp }); });
        adapter.onLocalAnswer((sdp) => { if (active()) this.feed({ type: "local_answer", peer_id: pid, sdp }); });
        adapter.onLocalIceCandidate((c) => {
          if (!active()) return;
          this.feed({
            type: "local_ice_candidate",
            peer_id: pid,
            candidate: c ? c.candidate : null,
            sdp_mid: c?.sdpMid ?? null,
            sdp_mline_index: c?.sdpMLineIndex ?? null,
          });
        });
        adapter.onDcOpen(() => { if (active()) this.feed({ type: "dc_open", peer_id: pid }); });
        adapter.onDcClosed(() => { if (active()) this.feed({ type: "dc_closed", peer_id: pid }); });
        adapter.onDcText((text) => { if (active()) this.feed({ type: "dc_text", from: pid, text }); });
        adapter.onDcBinary((data) => {
          if (active()) this.feed({ type: "dc_binary", from: pid, data_b64: bytesToBase64(data) });
        });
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
        const pid = cmd.peer_id!;
        this.peerPcGens.set(pid, (this.peerPcGens.get(pid) ?? 0) + 1);
        const a = this.peers.get(pid);
        if (a) {
          this.peers.delete(pid);
          a.close();
        }
        this.refreshPeerTransport(pid);
        break;
      }
      case "emit_peer_verified": {
        const pid = cmd.peer_id!;
        const identity = cmd.identity ?? null;
        const delegation = cmd.delegation ?? null;
        if (identity) this.peerFingerprints.set(pid, identity);
        const publicKeys = parsePeerPublicKeys(this.engine.peer_public_keys_json(pid));
        if (publicKeys) this.peerKeys.set(pid, publicKeys);
        if (this.revocations && identity) {
          try {
            this.engine.export_revocations_into(this.revocations.raw);
          } catch {}
        }
        this.emit({ type: "peer_verified", peerId: pid, identity, publicKeys, delegation });
        this.refreshPeerTransport(pid);
        let trusted = false;
        if (this.allowsDirect) {
          try {
            trusted = this.allowsDirect(pid, identity) === true;
          } catch {}
        }
        trustUpdates.push([pid, trusted]);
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
        this.peerPcGens.set(cmd.peer_id!, (this.peerPcGens.get(cmd.peer_id!) ?? 0) + 1);
        this.peerTransports.delete(cmd.peer_id!);
        this.peerFingerprints.delete(cmd.peer_id!);
        this.peerKeys.delete(cmd.peer_id!);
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
        this.refreshPeerTransport(cmd.peer_id!);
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
