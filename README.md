> **Warranty Disclaimer:** This software is provided **"AS IS"**, without warranty
> of any kind, express or implied, including but not limited to merchantability,
> fitness for a particular purpose, and non-infringement. It has **not** undergone
> an independent security audit, may contain bugs, and is published with no support
> guarantee or SLA. See [LICENSE](LICENSE) (Apache License 2.0).

# ap2p-js

TypeScript/ESM SDK for the white-label AP2P E2E v1 protocol, powered by the
`ap2p-wasm` Rust/WASM core (zero external JS crypto dependencies).

## Highlights

- **White-label only:** callers must supply an explicit `namespace`.
- **Hybrid post-quantum E2E:** `X25519 + ML-KEM-1024` key agreement, `Ed25519 + ML-DSA-65` signatures, 60-digit safety numbers, `Room`, `Session`, and `MailboxClient`.
- **Private by default:** `ipPrivacy: "trusted_direct"` with default-deny `allowsDirect: () => false`, plus `"turn_only"` and `"ws_only"`.
- **Browser `#fragment` scrubbing:** `consumeInviteFromLocation()` and `consumeMultiInviteFromLocation()` parse and immediately remove `#...` via `history.replaceState`.
- **Sealed anti-rollback custody:** `WebCryptoCustody` (non-extractable AES-GCM `CryptoKey` + Web Locks) and Node `FileCustody` (`0600` keyfile).
- **Proxy support for `ws_only` (Node.js):** SOCKS5 (RFC 1928 `ATYP=0x03`) and HTTP `CONNECT`.
- **Redacted formatting:** every secret and engine class returns `<redacted>` from `toString()` and `util.inspect`.
- **Multi-home striping & failover:** pass `endpoints` (`RoomEndpoint`, `MailboxEndpoint`, `PinEndpoint`) for failover and AEAD-verified deduplication across independent servers.
- **Encrypted blobs & CAR/CID pinning:** `PinClient` encrypts chunks client-side with a Merkle tree, uses single-shot CARv1 (`<= 64 MiB`) on fast links, and falls back to resumable block-by-block transfers with atomic `POST /pins/v1/pins/<cid>` commits (`<= 256 MiB`). Also exports `PinBlobStore`, `BlobSender`, and `BlobReceiver`.
- **CRDT sync (`AP2C` v1):** `YjsProvider` and `AutomergeProvider` bind caller-supplied `yjs` / `y-protocols` / `@automerge/automerge` instances to a `Room` and/or `MailboxClient` (with optional `BlobStoreAdapter` snapshot offload and segmented mailbox fallback). Zero hard runtime CRDT lock-in.
- **Opt-in cover traffic:** `coverTraffic` (`"steady"` or `"poisson"`) emits padded AEAD-encrypted chaff frames driven by room ticks.
- **Multi-device delegation & revocation:** root `HybridIdentity` issues `DelegationCert`s via `issueDelegationCert`, computes `pairingSafetyNumber`, and broadcasts `RevocationTombstone`s tracked by `RevocationStore`.
- **Post-quantum E2E media (`SFrame`):** RFC 9605 `AES_256_GCM_SHA512_128` via `MediaEpochKey`, `SFrameSender`, `SFrameReceiver`, `MediaTransformController` (WebRTC Encoded Transform worker), and `RoomMediaSession`.
- **Full SDK parity:** pairwise unicast (`sendJsonTo` / `sendBinaryTo` / `sendBlob` throwing `PeerNotFoundError`), raw key-seed import (`HybridIdentity.fromKeySeeds`), verified peer keys and transport status (`peerPublicKeys`, `peerIdentity`, `peerTransport`), auto-reconnect with `wake()` and `relay_error`, persistent mailbox cursors / `pollMessages` / paged `replay` / shared `OpenMintMailboxTokenProvider`, `64 MiB` default stream ceiling, and `TurnCredentialsProvider`.

## Quick Start

```ts
import { initWasm, NamespaceConfig, RoomSecret, Room } from "ap2p-js";

await initWasm();
const cfg = new NamespaceConfig("org.example.app/v1");
const secret = RoomSecret.generate();
const room = await Room.connect({
  wsUrl: "wss://p2p.example.com/ws",
  config: cfg,
  secret,
  ipPrivacy: "trusted_direct",
});
await room.sendJson({ hello: "world" });
```

## Verification

```sh
npm test
```
