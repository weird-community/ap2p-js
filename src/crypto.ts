import { getWasm } from "./wasm.js";
import type {
  WasmHybridIdentity,
  WasmPrivateBundle,
  WasmRoomSecret,
  WasmSession,
} from "../wasm/ap2p_wasm.js";
import type {
  BundleIdentity,
  DelegationCert,
  DeviceLinkRequest,
  Fingerprint,
  PeerDelegationInfo,
  PublicBundle,
  RevocationTombstone,
} from "./types.js";

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

export class PeerNotFoundError extends Error {
  readonly peerId: string;
  constructor(peerId: string) {
    super(`peer not found: ${peerId}`);
    this.name = "PeerNotFoundError";
    this.peerId = peerId;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let s = "";
  for (let i = 0; i < bytes.length; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export class NamespaceConfig {
  /** @internal */
  readonly raw: InstanceType<ReturnType<typeof getWasm>["WasmNamespaceConfig"]>;
  private disposed = false;

  constructor(namespace: string, opts?: { channelLabel?: string; storagePrefix?: string }) {
    const w = getWasm();
    this.raw = new w.WasmNamespaceConfig(namespace, opts?.channelLabel, opts?.storagePrefix);
  }

  get namespace(): string {
    this.ensureOpen();
    return this.raw.namespace();
  }

  get channelLabel(): string {
    this.ensureOpen();
    return this.raw.channel_label();
  }

  get storagePrefix(): string {
    this.ensureOpen();
    return this.raw.storage_prefix();
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "NamespaceConfig(<redacted>)";
  }

  toJSON(): string {
    return "NamespaceConfig(<redacted>)";
  }

  [INSPECT](): string {
    return "NamespaceConfig(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("NamespaceConfig disposed");
    }
  }
}

export class RoomSecret {
  /** @internal */
  readonly raw: WasmRoomSecret;
  private disposed = false;

  /** @internal */
  constructor(raw: WasmRoomSecret) {
    this.raw = raw;
  }

  static generate(): RoomSecret {
    return new RoomSecret(getWasm().WasmRoomSecret.generate());
  }

  static fromBytes(bytes: Uint8Array): RoomSecret {
    return new RoomSecret(getWasm().WasmRoomSecret.from_bytes(bytes));
  }

  static fromBase64Url(s: string): RoomSecret {
    return new RoomSecret(getWasm().WasmRoomSecret.from_b64url(s));
  }

  toBase64Url(): string {
    this.ensureOpen();
    return this.raw.to_b64url();
  }

  asBytes(): Uint8Array {
    this.ensureOpen();
    return this.raw.as_bytes();
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "RoomSecret(<redacted>)";
  }

  toJSON(): string {
    return "RoomSecret(<redacted>)";
  }

  [INSPECT](): string {
    return "RoomSecret(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("RoomSecret disposed");
    }
  }
}

export class HybridIdentity {
  /** @internal */
  readonly raw: WasmHybridIdentity;
  private disposed = false;

  /** @internal */
  constructor(raw: WasmHybridIdentity) {
    this.raw = raw;
  }

  static generate(cfg: NamespaceConfig): HybridIdentity {
    return new HybridIdentity(getWasm().WasmHybridIdentity.generate(cfg.raw));
  }

  static fromSeed(seed: Uint8Array, cfg: NamespaceConfig): HybridIdentity {
    return new HybridIdentity(getWasm().WasmHybridIdentity.from_seed(seed, cfg.raw));
  }

  static fromSeedBase64Url(seedB64Url: string, cfg: NamespaceConfig): HybridIdentity {
    return new HybridIdentity(getWasm().WasmHybridIdentity.from_seed_b64url(seedB64Url, cfg.raw));
  }

  static fromKeySeeds(edSeed: Uint8Array, mldsaSeed: Uint8Array): HybridIdentity {
    const edCopy = new Uint8Array(edSeed);
    const mlCopy = new Uint8Array(mldsaSeed);
    try {
      return new HybridIdentity(getWasm().WasmHybridIdentity.from_key_seeds(edCopy, mlCopy));
    } finally {
      edCopy.fill(0);
      mlCopy.fill(0);
    }
  }

  static fromKeySeedsBase64Url(edSeedB64Url: string, mldsaSeedB64Url: string): HybridIdentity {
    return new HybridIdentity(
      getWasm().WasmHybridIdentity.from_key_seeds_b64url(edSeedB64Url, mldsaSeedB64Url),
    );
  }

  cloneHandle(): HybridIdentity {
    this.ensureOpen();
    return new HybridIdentity(this.raw.clone_handle());
  }

  withDelegation(cfg: NamespaceConfig, cert: DelegationCert): HybridIdentity {
    this.ensureOpen();
    return new HybridIdentity(this.raw.with_delegation_json(cfg.raw, JSON.stringify(cert)));
  }

  delegation(): DelegationCert | null {
    this.ensureOpen();
    const raw = this.raw.delegation_json();
    return raw ? (JSON.parse(raw) as DelegationCert) : null;
  }

  effectiveFingerprint(): Fingerprint {
    this.ensureOpen();
    return JSON.parse(this.raw.effective_fingerprint_json()) as Fingerprint;
  }

  createDeviceLinkRequest(cfg: NamespaceConfig, deviceLabel: string): DeviceLinkRequest {
    this.ensureOpen();
    return JSON.parse(
      this.raw.create_device_link_request_json(cfg.raw, deviceLabel),
    ) as DeviceLinkRequest;
  }

  issueDelegationCert(
    cfg: NamespaceConfig,
    req: DeviceLinkRequest,
    serial: number,
    issuedAt: number,
    expiresAt: number,
    capabilities: number,
  ): DelegationCert {
    this.ensureOpen();
    return JSON.parse(
      this.raw.issue_delegation_cert_json(
        cfg.raw,
        JSON.stringify(req),
        serial,
        issuedAt,
        expiresAt,
        capabilities,
      ),
    ) as DelegationCert;
  }

  issueRevocationTombstone(
    cfg: NamespaceConfig,
    revSeq: number,
    issuedAt: number,
    minValidSerial: number,
    opts?: { revokedDeviceHex?: string; revokedSerial?: number },
  ): RevocationTombstone {
    this.ensureOpen();
    return JSON.parse(
      this.raw.issue_revocation_tombstone_json(
        cfg.raw,
        revSeq,
        issuedAt,
        opts?.revokedDeviceHex,
        opts?.revokedSerial,
        minValidSerial,
      ),
    ) as RevocationTombstone;
  }

  fingerprint(): Fingerprint {
    this.ensureOpen();
    return JSON.parse(this.raw.fingerprint_json()) as Fingerprint;
  }

  edPub(): Uint8Array {
    this.ensureOpen();
    return this.raw.ed_pub();
  }

  mldsaPub(): Uint8Array {
    this.ensureOpen();
    return this.raw.mldsa_pub();
  }

  assertForRoom(
    cfg: NamespaceConfig,
    roomId: string,
    peerId: string,
    rkB64Url: string,
  ): Record<string, unknown> {
    this.ensureOpen();
    return JSON.parse(this.raw.assert_for_room(cfg.raw, roomId, peerId, rkB64Url)) as Record<
      string,
      unknown
    >;
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "HybridIdentity(<redacted>)";
  }

  toJSON(): string {
    return "HybridIdentity(<redacted>)";
  }

  [INSPECT](): string {
    return "HybridIdentity(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("HybridIdentity disposed");
    }
  }
}

export class PrivateBundle {
  /** @internal */
  readonly raw: WasmPrivateBundle;
  private disposed = false;

  /** @internal */
  constructor(raw: WasmPrivateBundle) {
    this.raw = raw;
  }

  static generate(): PrivateBundle {
    return new PrivateBundle(getWasm().WasmPrivateBundle.generate());
  }

  static fromSeeds(kx: Uint8Array, xw: Uint8Array, mk: Uint8Array): PrivateBundle {
    return new PrivateBundle(getWasm().WasmPrivateBundle.from_seeds(kx, xw, mk));
  }

  signWithIdentity(identity: HybridIdentity, cfg: NamespaceConfig): BundleIdentity {
    this.ensureOpen();
    return JSON.parse(this.raw.sign_with_identity(identity.raw, cfg.raw)) as BundleIdentity;
  }

  publicBundle(id?: BundleIdentity): PublicBundle {
    this.ensureOpen();
    return JSON.parse(this.raw.public_bundle_json(id ? JSON.stringify(id) : undefined)) as PublicBundle;
  }

  publicBundleBase64Url(id?: BundleIdentity): string {
    this.ensureOpen();
    return this.raw.public_bundle_b64url(id ? JSON.stringify(id) : undefined);
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "PrivateBundle(<redacted>)";
  }

  toJSON(): string {
    return "PrivateBundle(<redacted>)";
  }

  [INSPECT](): string {
    return "PrivateBundle(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("PrivateBundle disposed");
    }
  }
}

export class SealedStateGuard {
  /** @internal */
  readonly raw: InstanceType<ReturnType<typeof getWasm>["WasmSealedStateGuard"]>;
  private disposed = false;

  /** @internal */
  constructor(raw?: InstanceType<ReturnType<typeof getWasm>["WasmSealedStateGuard"]>) {
    this.raw = raw ?? new (getWasm().WasmSealedStateGuard)();
  }

  static forSlot(slot: string): SealedStateGuard {
    return new SealedStateGuard(getWasm().WasmSealedStateGuard.for_slot(slot));
  }

  setSlot(slot: string): void {
    this.ensureOpen();
    this.raw.set_slot(slot);
  }

  get slot(): string | undefined {
    this.ensureOpen();
    return this.raw.slot();
  }

  static withExpected(generation: bigint | number, saveToken: Uint8Array): SealedStateGuard {
    return new SealedStateGuard(
      getWasm().WasmSealedStateGuard.with_expected(BigInt(generation), saveToken),
    );
  }

  get lastGeneration(): bigint | undefined {
    this.ensureOpen();
    return this.raw.last_generation();
  }

  get lastSaveToken(): Uint8Array | undefined {
    this.ensureOpen();
    return this.raw.last_save_token();
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "SealedStateGuard(<redacted>)";
  }

  toJSON(): string {
    return "SealedStateGuard(<redacted>)";
  }

  [INSPECT](): string {
    return "SealedStateGuard(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("SealedStateGuard disposed");
    }
  }
}

export type OpenOutcome =
  | { status: "opened"; plaintext: Uint8Array }
  | { status: "again" }
  | { status: "drop" };

export class Session {
  /** @internal */
  readonly raw: WasmSession;
  private readonly revocations?: RevocationStore;
  private disposed = false;

  /** @internal */
  constructor(raw: WasmSession, revocations?: RevocationStore) {
    this.raw = raw;
    this.revocations = revocations;
  }

  static begin(
    cfg: NamespaceConfig,
    me: PrivateBundle,
    their: PublicBundle,
    context: string,
    myId?: BundleIdentity,
    opts?: { nowUnixS?: number; revocations?: RevocationStore },
  ): Session {
    const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
    const raw = opts?.revocations
      ? getWasm().WasmSession.begin_with_revocations(
          cfg.raw,
          me.raw,
          myId ? JSON.stringify(myId) : undefined,
          JSON.stringify(their),
          context,
          nowS,
          opts.revocations.raw,
        )
      : getWasm().WasmSession.begin_at(
          cfg.raw,
          me.raw,
          myId ? JSON.stringify(myId) : undefined,
          JSON.stringify(their),
          context,
          nowS,
        );
    return new Session(raw, opts?.revocations);
  }

  static accept(
    cfg: NamespaceConfig,
    me: PrivateBundle,
    envelope: Uint8Array,
    context: string,
    myId?: BundleIdentity,
    opts?: { nowUnixS?: number; revocations?: RevocationStore },
  ): { session: Session; plaintext: Uint8Array } | null {
    const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
    const res = opts?.revocations
      ? getWasm().WasmSession.accept_with_revocations(
          cfg.raw,
          me.raw,
          myId ? JSON.stringify(myId) : undefined,
          envelope,
          context,
          nowS,
          opts.revocations.raw,
        )
      : getWasm().WasmSession.accept_at(
          cfg.raw,
          me.raw,
          myId ? JSON.stringify(myId) : undefined,
          envelope,
          context,
          nowS,
        );
    if (!res) {
      return null;
    }
    const plaintext = res.take_plaintext();
    const session = new Session(res.take_session(), opts?.revocations);
    res.free();
    return { session, plaintext };
  }

  prepareResponderTurn(): void {
    this.ensureOpen();
    this.raw.prepare_responder_turn();
  }

  get canSeal(): boolean {
    this.ensureOpen();
    return this.raw.can_seal();
  }

  seal(
    plaintext: Uint8Array,
    target?: { theirBundle: PublicBundle; context: string },
    opts?: { nowUnixS?: number; revocations?: RevocationStore },
  ): Uint8Array {
    this.ensureOpen();
    const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
    const rev = opts?.revocations ?? this.revocations;
    return rev
      ? this.raw.seal_with_revocations(
          target ? JSON.stringify(target.theirBundle) : undefined,
          target?.context,
          plaintext,
          nowS,
          rev.raw,
        )
      : this.raw.seal_at(
          target ? JSON.stringify(target.theirBundle) : undefined,
          target?.context,
          plaintext,
          nowS,
        );
  }

  open(
    envelope: Uint8Array,
    opts?: { nowUnixS?: number; revocations?: RevocationStore },
  ): OpenOutcome {
    this.ensureOpen();
    const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
    const rev = opts?.revocations ?? this.revocations;
    const json = rev
      ? this.raw.open_with_revocations_json(envelope, nowS, rev.raw)
      : this.raw.open_at_json(envelope, nowS);
    const parsed = JSON.parse(json) as {
      status: "opened" | "again" | "drop";
      plaintext_b64?: string;
    };
    if (parsed.status === "opened" && parsed.plaintext_b64 !== undefined) {
      return { status: "opened", plaintext: base64ToBytes(parsed.plaintext_b64) };
    }
    return { status: parsed.status === "again" ? "again" : "drop" };
  }

  peerDelegationValid(opts?: { nowUnixS?: number; revocations?: RevocationStore }): boolean {
    this.ensureOpen();
    const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
    const rev = opts?.revocations ?? this.revocations;
    return rev
      ? this.raw.peer_delegation_valid_with_revocations(nowS, rev.raw)
      : this.raw.peer_delegation_valid(nowS);
  }

  matchesHeaderTag(envelope: Uint8Array): boolean {
    this.ensureOpen();
    return this.raw.matches_header_tag(envelope);
  }

  safetyNumber(): string {
    this.ensureOpen();
    return this.raw.safety_number();
  }

  safetyNumberGroups(): string[] {
    this.ensureOpen();
    return JSON.parse(this.raw.safety_number_json()) as string[];
  }

  peerIdentity(): Fingerprint | null {
    this.ensureOpen();
    const raw = this.raw.peer_identity_json();
    return raw ? (JSON.parse(raw) as Fingerprint) : null;
  }

  peerDelegation(): PeerDelegationInfo | null {
    this.ensureOpen();
    const raw = this.raw.peer_delegation_json();
    return raw ? (JSON.parse(raw) as PeerDelegationInfo) : null;
  }

  exportSealed(
    storageKey: Uint8Array,
    guard: SealedStateGuard,
  ): { blob: Uint8Array; generation: bigint; saveToken: Uint8Array } {
    this.ensureOpen();
    const dto = JSON.parse(this.raw.export_sealed_json(storageKey, guard.raw)) as {
      blob_b64: string;
      generation: number | string;
      save_token_b64: string;
    };
    return {
      blob: base64ToBytes(dto.blob_b64),
      generation: BigInt(dto.generation),
      saveToken: base64ToBytes(dto.save_token_b64),
    };
  }

  static importSealed(
    cfg: NamespaceConfig,
    storageKey: Uint8Array,
    blob: Uint8Array,
    expected: SealedStateGuard,
    opts?: { nowUnixS?: number; revocations?: RevocationStore },
  ): { session: Session; guard: SealedStateGuard } {
    const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
    const res = opts?.revocations
      ? getWasm().WasmSession.import_sealed_with_revocations(
          cfg.raw,
          storageKey,
          blob,
          expected.raw,
          nowS,
          opts.revocations.raw,
        )
      : getWasm().WasmSession.import_sealed_at(
          cfg.raw,
          storageKey,
          blob,
          expected.raw,
          nowS,
        );
    const session = new Session(res.take_session(), opts?.revocations);
    const guard = new SealedStateGuard(res.take_guard());
    res.free();
    return { session, guard };
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "Session(<redacted>)";
  }

  toJSON(): string {
    return "Session(<redacted>)";
  }

  [INSPECT](): string {
    return "Session(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("Session disposed");
    }
  }
}

export function generatePeerId(): string {
  return getWasm().wasm_generate_peer_id();
}

export function isValidPeerId(peerId: string): boolean {
  return getWasm().wasm_is_valid_peer_id(peerId);
}

export function parsePublicBundleBase64Url(s: string): PublicBundle | null {
  const json = getWasm().wasm_parse_public_bundle_b64url(s);
  return json ? (JSON.parse(json) as PublicBundle) : null;
}

export class RevocationStore {
  /** @internal */
  readonly raw: InstanceType<ReturnType<typeof getWasm>["WasmRevocationStore"]>;
  private disposed = false;

  /** @internal */
  constructor(raw?: InstanceType<ReturnType<typeof getWasm>["WasmRevocationStore"]>) {
    this.raw = raw ?? new (getWasm().WasmRevocationStore)();
  }

  static fromJson(cfg: NamespaceConfig, storeJson: string): RevocationStore {
    return new RevocationStore(getWasm().WasmRevocationStore.from_json(cfg.raw, storeJson));
  }

  toJson(): string {
    this.ensureOpen();
    return this.raw.to_json();
  }

  pinRoot(rootFpHex: string): void {
    this.ensureOpen();
    this.raw.pin_root(rootFpHex);
  }

  unpinRoot(rootFpHex: string): void {
    this.ensureOpen();
    this.raw.unpin_root(rootFpHex);
  }

  isPinned(rootFpHex: string): boolean {
    this.ensureOpen();
    return this.raw.is_pinned(rootFpHex);
  }

  ingest(cfg: NamespaceConfig, tombstone: RevocationTombstone): boolean {
    this.ensureOpen();
    return this.raw.ingest_json(cfg.raw, JSON.stringify(tombstone));
  }

  ingestTracked(cfg: NamespaceConfig, tombstone: RevocationTombstone): boolean {
    this.ensureOpen();
    return this.raw.ingest_tracked_json(cfg.raw, JSON.stringify(tombstone));
  }

  observeRoot(rootFpHex: string): void {
    this.ensureOpen();
    this.raw.observe_root(rootFpHex);
  }

  isCertRevoked(cfg: NamespaceConfig, cert: DelegationCert): boolean {
    this.ensureOpen();
    return this.raw.is_cert_revoked_json(cfg.raw, JSON.stringify(cert));
  }

  generation(): number {
    this.ensureOpen();
    return this.raw.generation();
  }

  minValidSerial(rootFpHex: string): number {
    this.ensureOpen();
    return this.raw.min_valid_serial(rootFpHex);
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.raw.free();
    }
  }

  toString(): string {
    return "RevocationStore(<redacted>)";
  }

  toJSON(): string {
    return "RevocationStore(<redacted>)";
  }

  [INSPECT](): string {
    return "RevocationStore(<redacted>)";
  }

  private ensureOpen(): void {
    if (this.disposed) {
      throw new Error("RevocationStore disposed");
    }
  }
}

export function pairingSafetyNumber(
  cfg: NamespaceConfig,
  rootEdPub: Uint8Array,
  rootMldsaPub: Uint8Array,
  req: DeviceLinkRequest,
): string[] {
  return JSON.parse(
    getWasm().wasm_pairing_safety_number_json(
      cfg.raw,
      rootEdPub,
      rootMldsaPub,
      JSON.stringify(req),
    ),
  ) as string[];
}

export function verifyDelegationCert(
  cfg: NamespaceConfig,
  cert: DelegationCert,
  requiredCap: number,
  opts?: { nowUnixS?: number; revocations?: RevocationStore },
): PeerDelegationInfo | null {
  const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
  const res = opts?.revocations
    ? getWasm().wasm_verify_delegation_cert_with_revocations_json(
        cfg.raw,
        JSON.stringify(cert),
        requiredCap,
        nowS,
        opts.revocations.raw,
      )
    : getWasm().wasm_verify_delegation_cert_json(
        cfg.raw,
        JSON.stringify(cert),
        requiredCap,
        nowS,
      );
  return res ? (JSON.parse(res) as PeerDelegationInfo) : null;
}

export function verifyRevocationTombstone(
  cfg: NamespaceConfig,
  tombstone: RevocationTombstone,
): Fingerprint | null {
  const res = getWasm().wasm_verify_revocation_tombstone_json(cfg.raw, JSON.stringify(tombstone));
  return res ? (JSON.parse(res) as Fingerprint) : null;
}

export function verifyIdentityAssertionAt(
  cfg: NamespaceConfig,
  roomId: string,
  peerId: string,
  rkB64Url: string,
  assertionJson: string,
  opts?: { nowUnixS?: number; revocations?: RevocationStore },
): { identity: Fingerprint; delegation: PeerDelegationInfo | null } | null {
  const nowS = opts?.nowUnixS ?? Math.floor(Date.now() / 1000);
  const res = opts?.revocations
    ? getWasm().wasm_verify_identity_assertion_with_revocations_json(
        cfg.raw,
        roomId,
        peerId,
        rkB64Url,
        assertionJson,
        nowS,
        opts.revocations.raw,
      )
    : getWasm().wasm_verify_identity_assertion_at_json(
        cfg.raw,
        roomId,
        peerId,
        rkB64Url,
        assertionJson,
        nowS,
      );
  return res
    ? (JSON.parse(res) as { identity: Fingerprint; delegation: PeerDelegationInfo | null })
    : null;
}

export function verifyIdentityAssertion(
  cfg: NamespaceConfig,
  roomId: string,
  peerId: string,
  rkB64Url: string,
  assertionJson: string,
  opts?: { nowUnixS?: number; revocations?: RevocationStore },
): Fingerprint | null {
  return verifyIdentityAssertionAt(cfg, roomId, peerId, rkB64Url, assertionJson, opts)?.identity ?? null;
}

export function scrubIceCandidate(candidate: string, allowDirect: boolean): string | null {
  if (typeof candidate !== "string") {
    throw new TypeError("candidate must be a string");
  }
  return getWasm().wasm_scrub_ice_candidate(candidate, allowDirect) ?? null;
}

export function sanitizeAndValidateSdp(sdp: string, allowDirect: boolean): string | null {
  if (typeof sdp !== "string") {
    throw new TypeError("sdp must be a string");
  }
  return getWasm().wasm_sanitize_and_validate_sdp(sdp, allowDirect) ?? null;
}
