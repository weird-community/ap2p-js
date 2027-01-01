import test from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import {
  initWasm,
  CAP_ALL,
  decodeSFrameHeader,
  HybridIdentity,
  MediaTransformController,
  NamespaceConfig,
  Room,
  RoomMediaSession,
  RoomSecret,
  SFrameReceiver,
  SFrameSender,
  splitSFrameKid,
} from "../dist/index.js";

test.before(async () => {
  await initWasm();
});

function startTestRelay() {
  const peers = new Map();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const ready = new Promise((resolve) => wss.once("listening", resolve));
  wss.on("connection", (ws) => {
    let myId = "";
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (msg.t === "join") {
        myId = msg.peer;
        ws.send(JSON.stringify({ t: "peers", peers: Array.from(peers.keys()) }));
        for (const other of peers.values()) {
          other.send(JSON.stringify({ t: "peer-joined", peer: myId }));
        }
        peers.set(myId, ws);
      } else if (msg.t === "signal") {
        const target = peers.get(msg.to);
        if (target) {
          target.send(JSON.stringify({ t: "signal", from: myId, payload: msg.payload }));
        }
      } else if (msg.t === "leave") {
        peers.delete(myId);
        for (const other of peers.values()) {
          other.send(JSON.stringify({ t: "peer-left", peer: myId }));
        }
        ws.close();
      }
    });
    ws.on("close", () => {
      if (myId && peers.has(myId)) {
        peers.delete(myId);
        for (const other of peers.values()) {
          other.send(JSON.stringify({ t: "peer-left", peer: myId }));
        }
      }
    });
  });
  return { wss, ready, url: () => `ws://127.0.0.1:${wss.address().port}/ws` };
}

function makeFakePcFactory(record) {
  const fp =
    "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF";
  const rawSdp = [
    "v=0",
    "o=- 123 2 IN IP4 192.168.1.42",
    "s=-",
    "t=0 0",
    "c=IN IP4 203.0.113.9",
    fp,
    "a=setup:actpass",
    "a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host generation 0",
    "a=candidate:2 1 udp 41885439 198.51.100.10 49152 typ relay raddr 203.0.113.9 rport 54321",
    "",
  ].join("\r\n");
  return (opts) => {
    const pcRec = {
      opts,
      localCandidates: [],
      remoteCandidates: [],
      remoteSdp: null,
      closed: false,
      senders: [],
      signalingState: "stable",
      onicecandidate: null,
      ontrack: null,
      addTrack(track) {
        const s = { track, transform: undefined };
        pcRec.senders.push(s);
        return s;
      },
      async createOffer() {
        return { type: "offer", sdp: rawSdp };
      },
      async createAnswer() {
        return { type: "answer", sdp: rawSdp };
      },
      async setLocalDescription(desc) {
        if (desc.type === "rollback") {
          pcRec.signalingState = "stable";
        } else if (desc.type === "offer") {
          pcRec.signalingState = "have-local-offer";
        } else {
          pcRec.signalingState = "stable";
        }
      },
      async setRemoteDescription(desc) {
        pcRec.remoteSdp = desc.sdp;
        if (desc.type === "offer") {
          pcRec.signalingState = "have-remote-offer";
        } else {
          pcRec.signalingState = "stable";
        }
      },
      async addIceCandidate(cand) {
        pcRec.remoteCandidates.push(cand);
      },
      close() {
        pcRec.closed = true;
      },
    };
    record.push(pcRec);
    return pcRec;
  };
}

async function waitFor(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("worker transform cross-interop with WASM SFrame, replay, ratchet, and fail-closed", async () => {
  const relay = startTestRelay();
  await relay.ready;
  const cfg = new NamespaceConfig("acme.media-worker/v1");
  const secret = RoomSecret.generate();
  const idA = HybridIdentity.generate(cfg);
  const idB = HybridIdentity.generate(cfg);
  let roomA;
  let roomB;
  let ctrlA;
  let ctrlB;

  try {
    roomA = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idA, ipPrivacy: "ws_only" });
    roomB = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idB, ipPrivacy: "ws_only" });
    await waitFor(() => roomA.verifiedPeers().includes(roomB.peerId), "A verifies B");
    await waitFor(() => roomB.verifiedPeers().includes(roomA.peerId), "B verifies A");

    roomA.enableMedia(true);
    roomB.enableMedia(true);
    await waitFor(() => roomB.inboundMediaKey(roomA.peerId) !== null, "B has A media key");
    await waitFor(() => roomA.inboundMediaKey(roomB.peerId) !== null, "A has B media key");

    ctrlA = await MediaTransformController.create();
    ctrlB = await MediaTransformController.create();

    // Unkeyed sender/receiver fail closed.
    const unkeyedEnc = await ctrlA.processFrameInWorker("encrypt", new Uint8Array([1, 2, 3, 4]), { streamSlot: 0 });
    assert.equal(unkeyedEnc, null);

    await ctrlA.setSenderEpoch(0, roomA.outboundMediaKey());
    await ctrlA.setSenderEpoch(1, roomA.outboundMediaKey());
    await ctrlB.setReceiverEpoch(roomA.peerId, roomB.inboundMediaKey(roomA.peerId), false);

    // Worker encrypt -> Worker decrypt (slot 0 audio, slot 1 video w/ 4-byte prefix).
    const plain0 = new TextEncoder().encode("worker-opus-packet");
    const ct0 = await ctrlA.processFrameInWorker("encrypt", plain0, { streamSlot: 0 });
    assert.ok(ct0 && ct0.length > plain0.length);
    const dec0 = await ctrlB.processFrameInWorker("decrypt", ct0, { peerId: roomA.peerId });
    assert.deepEqual(dec0, plain0);
    // Replay rejected!
    assert.equal(await ctrlB.processFrameInWorker("decrypt", ct0, { peerId: roomA.peerId }), null);

    // Cross-interop: Worker encrypt -> WASM SFrameReceiver decrypt.
    const wasmRx = new SFrameReceiver(roomA.peerId);
    const keyB = roomB.inboundMediaKey(roomA.peerId);
    wasmRx.installEpoch(keyB, Date.now(), false);
    const plain1 = new Uint8Array([0x80, 0x01, 0x02, 0x03, 0xde, 0xad, 0xbe, 0xef]);
    const ct1 = await ctrlA.processFrameInWorker("encrypt", plain1, {
      streamSlot: 1,
      unencryptedPrefixBytes: 4,
    });
    assert.ok(ct1);
    assert.deepEqual(wasmRx.open(ct1, new Uint8Array(0), 4), plain1);
    // Tampered unencrypted prefix rejected!
    const badPrefix = new Uint8Array(ct1);
    badPrefix[0] ^= 0xff;
    assert.equal(wasmRx.open(badPrefix, new Uint8Array(0), 4), null);

    // Forward ratchet in Worker -> on-demand key fetch -> Worker decrypt.
    await ctrlA.ratchetSender(0);
    const plain2 = new TextEncoder().encode("post-ratchet-audio");
    const ct2 = await ctrlA.processFrameInWorker("encrypt", plain2, { streamSlot: 0 });
    assert.ok(ct2);
    assert.deepEqual(await ctrlB.processFrameInWorker("decrypt", ct2, { peerId: roomA.peerId }), plain2);

    // Cross-interop: WASM SFrameSender -> Worker decrypt.
    const wasmTx = new SFrameSender(roomA.outboundMediaKey(), 2);
    const plain3 = new TextEncoder().encode("wasm-screen-frame");
    const ct3 = wasmTx.seal(plain3, new Uint8Array(0), 0);
    assert.deepEqual(await ctrlB.processFrameInWorker("decrypt", ct3, { peerId: roomA.peerId }), plain3);
    wasmTx.dispose();
    wasmRx.dispose();
    keyB.dispose();

    // Unsupported Encoded Transform fails closed.
    const origScript = globalThis.RTCRtpScriptTransform;
    delete globalThis.RTCRtpScriptTransform;
    try {
      assert.throws(() => ctrlA.attachSenderTransform({}, { streamSlot: 0 }), /not supported/i);
      // Legacy createEncodedStreams fallback (including non-transferable proxy fallback!).
      const inputReadable = new ReadableStream({
        start(c) {
          const buf = new ArrayBuffer(4);
          new Uint8Array(buf).set([9, 8, 7, 6]);
          c.enqueue({ data: buf });
          c.close();
        },
      });
      const collected = [];
      const outputWritable = new WritableStream({
        write(frame) {
          collected.push(new Uint8Array(frame.data));
        },
      });
      ctrlA.attachSenderTransform(
        { createEncodedStreams: () => ({ readable: inputReadable, writable: outputWritable }) },
        { streamSlot: 0 },
      );
      await waitFor(() => collected.length === 1, "legacy encoded stream encrypted frame");
      const decLegacy = await ctrlB.processFrameInWorker("decrypt", collected[0], { peerId: roomA.peerId });
      assert.deepEqual(decLegacy, new Uint8Array([9, 8, 7, 6]));
    } finally {
      if (origScript !== undefined) globalThis.RTCRtpScriptTransform = origScript;
    }

    // Matching 60-digit safety numbers.
    assert.deepEqual(roomA.peerSafetyNumber(roomB.peerId), roomB.peerSafetyNumber(roomA.peerId));
    assert.deepEqual(roomA.mediaSafetyNumber(), roomB.mediaSafetyNumber());
  } finally {
    ctrlA?.close();
    ctrlB?.close();
    roomA?.close();
    roomB?.close();
    idA.dispose();
    idB.dispose();
    secret.dispose();
    cfg.dispose();
    await new Promise((r) => relay.wss.close(r));
  }
});

test("RoomMediaSession enforces trusted_direct firewall, TURN scrubbing, trust teardown, and revocation", async () => {
  const relay = startTestRelay();
  await relay.ready;
  const cfg = new NamespaceConfig("acme.media-session/v1");
  const secret = RoomSecret.generate();
  const rootA = HybridIdentity.generate(cfg);
  const rootB = HybridIdentity.generate(cfg);
  const devB = HybridIdentity.generate(cfg);
  const nowS = Math.floor(Date.now() / 1000);
  const reqB = devB.createDeviceLinkRequest(cfg, "browser-cam");
  const certB = rootB.issueDelegationCert(cfg, reqB, 1, nowS - 10, nowS + 3600, CAP_ALL);
  const idB = devB.withDelegation(cfg, certB);

  const origScript = globalThis.RTCRtpScriptTransform;
  globalThis.RTCRtpScriptTransform = class FakeScriptTransform {
    constructor(worker, options) {
      this.worker = worker;
      this.options = options;
    }
  };

  let roomA;
  let roomB;
  let msA;
  let msB;
  const pcsA = [];
  const pcsB = [];

  try {
    // 1) Without TURN, trusted_direct refuses media PC for untrusted peer.
    roomA = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: rootA, hasTurnServers: false });
    roomB = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idB, hasTurnServers: false });
    await waitFor(() => roomA.verifiedPeers().includes(roomB.peerId), "A verifies B");
    await waitFor(() => roomB.verifiedPeers().includes(roomA.peerId), "B verifies A");

    msA = await RoomMediaSession.create(roomA, { pcFactory: makeFakePcFactory(pcsA) });
    msB = await RoomMediaSession.create(roomB, { pcFactory: makeFakePcFactory(pcsB) });
    assert.equal(await msA.connectPeer(roomB.peerId), false);
    assert.equal(pcsA.length, 0);

    msA.close();
    msB.close();
    roomA.close();
    roomB.close();

    // 2) With TURN, untrusted peer uses relay-only and scrubs host/srflx IPs from SDP.
    roomA = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: rootA, hasTurnServers: true });
    roomB = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idB, hasTurnServers: true });
    await waitFor(() => roomA.verifiedPeers().includes(roomB.peerId), "A verifies B (turn)");
    await waitFor(() => roomB.verifiedPeers().includes(roomA.peerId), "B verifies A (turn)");

    msA = await RoomMediaSession.create(roomA, { pcFactory: makeFakePcFactory(pcsA) });
    msB = await RoomMediaSession.create(roomB, { pcFactory: makeFakePcFactory(pcsB) });
    await waitFor(() => roomB.inboundMediaKey(roomA.peerId) !== null, "B got A key");
    await waitFor(() => roomA.inboundMediaKey(roomB.peerId) !== null, "A got B key");

    await msA.addLocalTrack({ kind: "audio" }, 0);
    assert.equal(await msA.connectPeer(roomB.peerId), true);
    await waitFor(() => pcsB.length === 1 && pcsB[0].remoteSdp !== null, "B received scrubbed offer");
    assert.equal(pcsA[0].opts.iceTransportPolicy, "relay");
    assert.equal(pcsB[0].opts.iceTransportPolicy, "relay");
    assert.ok(!pcsB[0].remoteSdp.includes("192.168.1.42"));
    assert.ok(!pcsB[0].remoteSdp.includes("203.0.113.9"));
    assert.ok(pcsB[0].remoteSdp.includes("c=IN IP4 0.0.0.0"));
    assert.ok(pcsA[0].senders[0].transform);

    // Promote to trusted direct, then revoke direct trust -> direct PC closed immediately.
    roomA.setPeerDirectTrust(roomB.peerId, true);
    await waitFor(() => roomA.peerAllowDirect(roomB.peerId), "A allows direct");
    await msA.connectPeer(roomB.peerId);
    assert.equal(pcsA[pcsA.length - 1].opts.iceTransportPolicy, "all");
    const directPc = pcsA[pcsA.length - 1];
    roomA.setPeerDirectTrust(roomB.peerId, false);
    await waitFor(() => directPc.closed, "direct PC torn down on untrust");

    // Device revocation tears down peer media connection and purges peer.
    const tomb = rootB.issueRevocationTombstone(cfg, 1, nowS + 5, 2, { revokedSerial: 1 });
    roomA.ingestRevocation(tomb);
    await waitFor(() => !roomA.verifiedPeers().includes(roomB.peerId), "B evicted after revocation");
    for (const pc of pcsA) assert.equal(pc.closed, true);
  } finally {
    if (origScript !== undefined) globalThis.RTCRtpScriptTransform = origScript;
    else delete globalThis.RTCRtpScriptTransform;
    msA?.close();
    msB?.close();
    roomA?.close();
    roomB?.close();
    idB.dispose();
    devB.dispose();
    rootB.dispose();
    rootA.dispose();
    secret.dispose();
    cfg.dispose();
    await new Promise((r) => relay.wss.close(r));
  }
});

test("media session isolation, epoch rotation on recreate, prefix signaling, and fail-closed transform", async () => {
  const relay = startTestRelay();
  await relay.ready;
  const cfg = new NamespaceConfig("acme.media-sec/v1");
  const secret = RoomSecret.generate();
  const idA = HybridIdentity.generate(cfg);
  const idB = HybridIdentity.generate(cfg);
  const idC = HybridIdentity.generate(cfg);
  const origScript = globalThis.RTCRtpScriptTransform;
  globalThis.RTCRtpScriptTransform = class FakeScriptTransform {
    constructor(worker, options) {
      this.worker = worker;
      this.options = options;
    }
  };
  let roomA, roomB, roomC, msA, msB;
  const pcsA = [];
  const pcsB = [];
  const cBinOrSig = [];
  try {
    roomA = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idA, hasTurnServers: false });
    roomB = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idB, hasTurnServers: false });
    roomC = await Room.connect({ wsUrl: relay.url(), config: cfg, secret, identity: idC, hasTurnServers: false });
    roomC.on((ev) => {
      if (ev.type === "binary" || ev.type === "media_signal") cBinOrSig.push(ev);
    });
    await waitFor(() => roomA.verifiedPeers().length === 2, "A verifies B and C");
    await waitFor(() => roomB.verifiedPeers().length === 2, "B verifies A and C");
    await waitFor(() => roomC.verifiedPeers().length === 2, "C verifies A and B");

    // A trusts B only (not C).
    roomA.setPeerDirectTrust(roomB.peerId, true);
    roomB.setPeerDirectTrust(roomA.peerId, true);
    await waitFor(() => roomA.peerAllowDirect(roomB.peerId), "A trusts B");
    await waitFor(() => roomB.peerAllowDirect(roomA.peerId), "B trusts A");

    msA = await RoomMediaSession.create(roomA, { pcFactory: makeFakePcFactory(pcsA) });
    // Reject concurrent session on the same Room.
    await assert.rejects(() => RoomMediaSession.create(roomA, { pcFactory: makeFakePcFactory(pcsA) }), /already active/i);
    // Closing and recreating rotates the epoch even with zero chat messages.
    const k1 = roomA.outboundMediaKey();
    const g1 = k1.gen();
    k1.dispose();
    msA.close();
    msA = await RoomMediaSession.create(roomA, { pcFactory: makeFakePcFactory(pcsA) });
    const k2 = roomA.outboundMediaKey();
    assert.ok(k2.gen() > g1);
    k2.dispose();

    // clearSender retains the generation floor in the worker so reusing the same gen fails closed.
    const staleSameGen = roomA.outboundMediaKey();
    msA.transforms.clearSender(0);
    await msA.transforms.setSenderEpoch(0, staleSameGen);
    assert.equal(await msA.transforms.processFrameInWorker("encrypt", new Uint8Array([1, 2, 3]), { streamSlot: 0 }), null);

    // Prefix signaling attaches receiver transform with matching slot and prefix.
    msB = await RoomMediaSession.create(roomB, { pcFactory: makeFakePcFactory(pcsB) });
    await msA.addLocalTrack({ kind: "video" }, 1, 4);
    assert.equal(await msA.connectPeer(roomB.peerId), true);
    await waitFor(() => pcsB.length === 1 && pcsB[0].remoteSdp !== null, "B got A offer");
    const rxOpts = [];
    pcsB[0].ontrack({
      track: { kind: "video" },
      receiver: {
        set transform(t) {
          rxOpts.push(t.options);
        },
      },
    });
    assert.equal(rxOpts[0].streamSlot, 1);
    assert.equal(rxOpts[0].unencryptedPrefixBytes, 4);

    // Extra slot outside default [0,1,2] is re-keyed and ratcheted on epoch rotation.
    await msA.addLocalTrack({ kind: "screen" }, 3, 2);
    const f3Before = await msA.transforms.processFrameInWorker(
      "encrypt",
      new Uint8Array([1, 2, 3, 4, 5]),
      { streamSlot: 3, unencryptedPrefixBytes: 2 },
    );
    assert.ok(f3Before);
    const k3Before = splitSFrameKid(decodeSFrameHeader(f3Before.subarray(2)).kid);

    roomA.rotateMediaEpoch();
    await waitFor(async () => false, "noop", 0).catch(() => {});
    const f3AfterRot = await (async () => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const f = await msA.transforms.processFrameInWorker(
          "encrypt",
          new Uint8Array([1, 2, 3, 4, 5]),
          { streamSlot: 3, unencryptedPrefixBytes: 2 },
        );
        if (f) {
          const ep = splitSFrameKid(decodeSFrameHeader(f.subarray(2)).kid).epoch;
          if (Buffer.compare(Buffer.from(ep), Buffer.from(k3Before.epoch)) !== 0) {
            return f;
          }
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    })();
    assert.ok(f3AfterRot, "slot 3 must rotate to a new epoch");

    await msA.ratchetOutbound();
    const f3AfterRatchet = await msA.transforms.processFrameInWorker(
      "encrypt",
      new Uint8Array([1, 2, 3, 4, 5]),
      { streamSlot: 3, unencryptedPrefixBytes: 2 },
    );
    assert.ok(f3AfterRatchet);
    const k3Ratchet = splitSFrameKid(decodeSFrameHeader(f3AfterRatchet.subarray(2)).kid);
    assert.equal(k3Ratchet.ratchetStep, 1);

    // Renegotiation matches remote track specs by transceiver mid.
    roomB.sendMediaSignal(roomA.peerId, {
      kind: "offer",
      sdp: [
        "v=0",
        "o=- 999999 2 IN IP4 192.0.2.42",
        "s=-",
        "t=0 0",
        "c=IN IP4 198.51.100.9",
        "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
        "a=setup:actpass",
        "",
      ].join("\r\n"),
      tracks: [
        { slot: 0, prefix: 0, mid: "mid-a" },
        { slot: 2, prefix: 3, mid: "mid-v" },
      ],
    });
    const lastPcA = pcsA[pcsA.length - 1];
    assert.ok(lastPcA && typeof lastPcA.ontrack === "function");
    await waitFor(
      () => typeof lastPcA.remoteSdp === "string" && lastPcA.remoteSdp.includes("999999"),
      "A received renegotiation offer",
    );
    const midRxOpts = [];
    lastPcA.ontrack({
      track: { kind: "video" },
      transceiver: { mid: "mid-v" },
      receiver: {
        set transform(t) {
          midRxOpts.push(t.options);
        },
      },
    });
    assert.equal(midRxOpts.length, 1);
    assert.equal(midRxOpts[0].streamSlot, 2);
    assert.equal(midRxOpts[0].unencryptedPrefixBytes, 3);

    // C receives zero binary or media_signal events from A<->B media signaling.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(cBinOrSig.length, 0);

    // Invalid candidate signaling does not trigger unhandled rejections.
    const errEvents = [];
    msA.on((ev) => {
      if (ev.type === "signal_error") errEvents.push(ev);
    });
    roomA.sendMediaSignal(roomB.peerId, { kind: "ice", candidate: "not-a-valid-candidate" });
    await new Promise((r) => setTimeout(r, 50));

    // Transform attach failure removes the track and closes the peer connection.
    delete globalThis.RTCRtpScriptTransform;
    const removed = [];
    const badPc = makeFakePcFactory([])({});
    badPc.removeTrack = (s) => removed.push(s);
    msB.close();
    msB = await RoomMediaSession.create(roomB, { pcFactory: () => badPc });
    assert.equal(await msB.connectPeer(roomA.peerId), true);
    await assert.rejects(() => msB.addLocalTrack({ kind: "audio" }, 0), /not supported/i);
    assert.equal(removed.length, 1);
    assert.equal(badPc.closed, true);
  } finally {
    if (origScript !== undefined) globalThis.RTCRtpScriptTransform = origScript;
    else delete globalThis.RTCRtpScriptTransform;
    msA?.close();
    msB?.close();
    roomA?.close();
    roomB?.close();
    roomC?.close();
    idA.dispose();
    idB.dispose();
    idC.dispose();
    secret.dispose();
    cfg.dispose();
    await new Promise((r) => relay.wss.close(r));
  }
});
