export type IpPrivacyMode = "ws_only" | "turn_only" | "trusted_direct" | "direct";

export type MailboxRotationOptions =
  | { mode: "daily_utc"; lookbackDays?: number }
  | { mode: "static" };

export interface Fingerprint {
  hex: string;
  emoji: string;
}

export const CAP_ROOM = 0x01;
export const CAP_SESSION = 0x02;
export const CAP_MAILBOX = 0x04;
export const CAP_ALL = CAP_ROOM | CAP_SESSION | CAP_MAILBOX;

export interface DeviceLinkRequest {
  v: number;
  device_ed_pub: string;
  device_mldsa_pub: string;
  device_label: string;
  challenge_nonce: string;
  pop_ed_sig: string;
  pop_mldsa_sig: string;
}

export interface DelegationCert {
  v: number;
  root_ed_pub: string;
  root_mldsa_pub: string;
  device_ed_pub: string;
  device_mldsa_pub: string;
  device_label: string;
  serial: number;
  issued_at: number;
  expires_at: number;
  capabilities: number;
  root_ed_sig: string;
  root_mldsa_sig: string;
}

export interface PeerDelegationInfo {
  root: Fingerprint;
  device: Fingerprint;
  device_label: string;
  serial: number;
  issued_at: number;
  expires_at: number;
  capabilities: number;
}

export interface RevocationTombstone {
  v: number;
  root_ed_pub: string;
  root_mldsa_pub: string;
  rev_seq: number;
  issued_at: number;
  revoked_device_hex?: string;
  revoked_serial?: number;
  min_valid_serial: number;
  root_ed_sig: string;
  root_mldsa_sig: string;
}

export interface BundleIdentity {
  ed_pub: string;
  mldsa_pub: string;
  ed_sig: string;
  mldsa_sig: string;
  delegation?: DelegationCert;
}

export interface PublicBundle {
  kx: string;
  xw: string;
  mk: string;
  id?: BundleIdentity;
}

export interface ProxyOptions {
  /** Proxy URL: `socks5://host:port` (RFC 1928 ATYP=0x03) or `http://host:port` (CONNECT). */
  url: string;
}

export interface RtcIceCandidateLike {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export interface RtcPeerAdapter {
  onLocalOffer(cb: (sdp: string) => void): void;
  onLocalAnswer(cb: (sdp: string) => void): void;
  onLocalIceCandidate(cb: (cand: RtcIceCandidateLike | null) => void): void;
  onDcOpen(cb: () => void): void;
  onDcClosed(cb: () => void): void;
  onDcText(cb: (text: string) => void): void;
  onDcBinary(cb: (data: Uint8Array) => void): void;
  createOffer(): void | Promise<void>;
  createAnswer(remoteSdp: string): void | Promise<void>;
  setRemoteAnswer(remoteSdp: string): void | Promise<void>;
  addIceCandidate(cand: RtcIceCandidateLike | null): void | Promise<void>;
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
  close(): void;
}

export type RtcFactory = (opts: {
  peerId: string;
  channelLabel: string;
  relayOnly: boolean;
  iceRestart: boolean;
  iceServers: RTCIceServer[];
}) => RtcPeerAdapter;

export interface PeerPublicKeys {
  ed25519: Uint8Array;
  mldsa65: Uint8Array;
  rootEd25519?: Uint8Array;
  rootMldsa65?: Uint8Array;
  ed25519Base64Url: string;
  mldsa65Base64Url: string;
  rootEd25519Base64Url?: string;
  rootMldsa65Base64Url?: string;
  effectiveEd25519: Uint8Array;
  effectiveMldsa65: Uint8Array;
}

export interface PeerIdentityInfo {
  fingerprint: Fingerprint;
  publicKeys: PeerPublicKeys;
  delegation: PeerDelegationInfo | null;
}

export type PeerTransport = "signaling" | "relayed_rtc" | "direct_rtc";

export type RoomConnectionStatus =
  | { state: "connecting" }
  | { state: "joined"; activeEndpoints: number; totalEndpoints: number }
  | { state: "reconnecting"; attempt: number }
  | { state: "closed"; reason: string };

export type RoomEvent =
  | {
      type: "peer_verified";
      peerId: string;
      identity: Fingerprint | null;
      publicKeys?: PeerPublicKeys | null;
      delegation?: PeerDelegationInfo | null;
    }
  | { type: "peer_transport_changed"; peerId: string; transport: PeerTransport }
  | { type: "connection_status"; status: RoomConnectionStatus }
  | { type: "relay_error"; code: string; message?: string; endpointIndex: number }
  | { type: "identity_revoked"; root: Fingerprint; tombstone: RevocationTombstone }
  | { type: "self_delegation_invalid"; reason: string }
  | { type: "peer_left"; peerId: string }
  | { type: "message"; from: string; payload: unknown }
  | { type: "binary"; from: string; data: Uint8Array }
  | { type: "assembly_dropped"; from: string; id: string; reason: string }
  | { type: "direct_policy_changed"; peerId: string; allowDirect: boolean }
  | {
      type: "media_epoch_changed";
      peerId: string;
      epoch: string;
      gen: number;
      purgePrior: boolean;
    }
  | { type: "media_signal"; from: string; payload: Record<string, unknown> }
  | { type: "events_dropped"; count: number }
  | { type: "ws_closed" };

export interface MediaRtcPolicy {
  allowed: boolean;
  relayOnly: boolean;
}

export interface SFrameHeader {
  kid: bigint;
  ctr: bigint;
  encodedLen: number;
}

export interface DerivedSFrameKey {
  kid: bigint;
  kidHex: string;
  key: Uint8Array;
  salt: Uint8Array;
}

export type CoverSchedule = "steady" | "poisson";

export interface CoverTrafficOptions {
  enabled?: boolean;
  schedule?: CoverSchedule;
  intervalMs?: number;
  jitterMs?: number;
  minPadBytes?: number;
  maxPadBytes?: number;
  maxBytesPerSec?: number;
  suppressWhenActive?: boolean;
  shapeRealTraffic?: boolean;
}

export interface RoomLimitsOptions {
  max_unverified_peers?: number;
  hello_timeout_ms?: number;
  max_direct_peers?: number | null;
  max_concurrent_assemblies?: number;
  max_assembly_bytes?: number;
  max_assembly_age_ms?: number;
  max_json_depth?: number;
  max_frame_bytes?: number;
  restart_cooldown_ms?: number;
  dc_open_timeout_ms?: number;
  skey_rotate_frames?: number;
  skey_rotate_age_ms?: number;
  cover_traffic?: {
    enabled?: boolean;
    schedule?: CoverSchedule;
    interval_ms?: number;
    jitter_ms?: number;
    min_pad_bytes?: number;
    max_pad_bytes?: number;
    max_bytes_per_sec?: number;
    suppress_when_active?: boolean;
    shape_real_traffic?: boolean;
  };
}
