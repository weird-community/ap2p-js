import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocketServer } from "ws";
import {
  initWasm,
  NamespaceConfig,
  RoomSecret,
  HybridIdentity,
  Room,
  PeerNotFoundError,
  MailboxClient,
  OpenMintMailboxTokenProvider,
  TurnCredentialsProvider,
} from "../dist/index.js";

await initWasm();

function startMockRelay(getRejectCode) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const rooms = new Map();
  return new Promise((resolve) => {
    wss.once("listening", () => {
      const { port } = wss.address();
      wss.on("connection", (ws) => {
        let joined = null;
        ws.on("message", (raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
          if (msg.t === "join") {
            const rej = getRejectCode();
            if (rej) {
              ws.send(JSON.stringify({ t: "error", code: rej, message: "rejected" }));
              setTimeout(() => ws.close(), 20);
              return;
            }
            const rmap = rooms.get(msg.room) ?? new Map();
            const existing = Array.from(rmap.keys());
            for (const o of rmap.values()) {
              try { o.send(JSON.stringify({ t: "peer-joined", peer: msg.peer })); } catch {}
            }
            rmap.set(msg.peer, ws);
            rooms.set(msg.room, rmap);
            joined = { room: msg.room, peer: msg.peer };
            ws.send(JSON.stringify({ t: "peers", peers: existing }));
          } else if (msg.t === "signal" && joined) {
            const target = rooms.get(joined.room)?.get(msg.to);
            if (target) target.send(JSON.stringify({ t: "signal", from: joined.peer, payload: msg.payload }));
          } else if (msg.t === "ping") {
            ws.send(JSON.stringify({ t: "pong" }));
          } else if (msg.t === "leave") {
            ws.close();
          }
        });
        ws.on("close", () => {
          if (joined) {
            const rmap = rooms.get(joined.room);
            if (rmap) {
              rmap.delete(joined.peer);
              for (const o of rmap.values()) {
                try { o.send(JSON.stringify({ t: "peer-left", peer: joined.peer })); } catch {}
              }
            }
          }
        });
      });
      resolve({
        url: `ws://127.0.0.1:${port}/ws`,
        close: () => new Promise((res) => { for (const c of wss.clients) c.terminate(); wss.close(() => res()); }),
      });
    });
  });
}

function waitForEvent(room, pred, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error("timed out waiting for room event")); }, timeoutMs);
    const off = room.on((ev) => {
      if (pred(ev)) { clearTimeout(timer); off(); resolve(ev); }
    });
  });
}

test("unicast isolation, verified peer keys, transport, and fromKeySeeds", async () => {
  const edSeed = new Uint8Array(32).fill(0x11);
  const mlSeed = new Uint8Array(32).fill(0x22);
  const idA = HybridIdentity.fromKeySeeds(edSeed, mlSeed);
  const expectedEd = new Uint8Array(idA.edPub());
  const expectedMl = new Uint8Array(idA.mldsaPub());
  assert.throws(() => HybridIdentity.fromKeySeeds(new Uint8Array(32), mlSeed));

  const relay = await startMockRelay(() => null);
  const cfg = new NamespaceConfig("org.example.js-parity/v1");
  const sec = RoomSecret.generate();
  let ra, rb, rc;
  try {
    rb = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, ipPrivacy: "ws_only" });
    rc = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, ipPrivacy: "ws_only" });
    let cMsgs = 0;
    rc.on((ev) => { if (ev.type === "message" || ev.type === "binary") cMsgs++; });
    const raPid = "000000000000000000000000000000a1";
    const rbPid = rb.peerId;
    const rcPid = rc.peerId;
    const bSawAP = waitForEvent(rb, (ev) => ev.type === "peer_verified" && ev.peerId === raPid, 4000);
    ra = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, identity: idA, peerId: raPid, ipPrivacy: "ws_only" });
    const aSawBP = waitForEvent(ra, (ev) => ev.type === "peer_verified" && ev.peerId === rbPid, 4000);
    const aSawCP = waitForEvent(ra, (ev) => ev.type === "peer_verified" && ev.peerId === rcPid, 4000);
    const [bSawA] = await Promise.all([bSawAP, aSawBP, aSawCP]);

    assert.ok(bSawA && bSawA.publicKeys);
    assert.deepEqual(bSawA.publicKeys.ed25519, expectedEd);
    assert.deepEqual(bSawA.publicKeys.mldsa65, expectedMl);
    assert.deepEqual(rb.peerPublicKeys(ra.peerId).ed25519, expectedEd);
    assert.deepEqual(rb.peerIdentity(ra.peerId).publicKeys.mldsa65, expectedMl);
    assert.equal(ra.peerTransport(rb.peerId), "signaling");

    const bobJsonP = waitForEvent(rb, (e) => e.type === "message" && e.payload?.secret === "for-bob");
    const bobBinP = waitForEvent(rb, (e) => e.type === "binary");
    ra.sendJsonTo(rb.peerId, { secret: "for-bob" });
    ra.sendBinaryTo(rb.peerId, new TextEncoder().encode("bob-bin"));
    const bobJson = await bobJsonP;
    const bobBin = await bobBinP;
    assert.equal(bobJson.payload.secret, "for-bob");
    assert.equal(new TextDecoder().decode(bobBin.data), "bob-bin");

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(cMsgs, 0);
    assert.throws(() => ra.sendJsonTo("0123456789abcdef0123456789abcdef", {}), (e) => e instanceof PeerNotFoundError);

    const charliePid = rc.peerId;
    const leftP = waitForEvent(ra, (e) => e.type === "peer_left" && e.peerId === charliePid);
    rc.close();
    rc = undefined;
    await leftP;
    assert.throws(() => ra.sendBinaryTo(charliePid, new Uint8Array([1, 2])), (e) => e instanceof PeerNotFoundError);
  } finally {
    rc?.close();
    rb?.close();
    ra?.close();
    idA.dispose();
    sec.dispose();
    cfg.dispose();
    await relay.close();
  }
});

test("relay_error room-full pauses reconnect and wake recovers after close", async () => {
  let rej = "room-full";
  const relay = await startMockRelay(() => rej);
  const cfg = new NamespaceConfig("org.example.js-err/v1");
  const sec = RoomSecret.generate();
  const room = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, ipPrivacy: "ws_only" });
  const errEv = await waitForEvent(room, (e) => e.type === "relay_error");
  assert.equal(errEv.code, "room-full");
  assert.equal(errEv.endpointIndex, 0);
  await new Promise((r) => setTimeout(r, 100));
  rej = null;
  const joinedP = waitForEvent(room, (e) => e.type === "connection_status" && e.status.state === "joined");
  await room.wake();
  await joinedP;
  room.close();
  sec.dispose();
  cfg.dispose();
  await relay.close();
});

test("wake cancels stalled in-flight WebSocket handshake and rejoins fast", async () => {
  const net = await import("node:net");
  const relay = await startMockRelay(() => null);
  const relayPort = Number(new URL(relay.url).port);
  let stall = false;
  const active = new Set();
  const fwd = net.createServer((client) => {
    active.add(client);
    client.on("close", () => active.delete(client));
    if (stall) {
      client.on("error", () => {});
      return;
    }
    const up = net.connect(relayPort, "127.0.0.1");
    active.add(up);
    up.on("close", () => active.delete(up));
    client.pipe(up);
    up.pipe(client);
    client.on("error", () => up.destroy());
    up.on("error", () => client.destroy());
  });
  await new Promise((r) => fwd.listen(0, "127.0.0.1", r));
  const fwdPort = fwd.address().port;
  const cfg = new NamespaceConfig("org.example.js-stall/v1");
  const sec = RoomSecret.generate();
  const room = await Room.connect({ wsUrl: `ws://127.0.0.1:${fwdPort}/ws`, config: cfg, secret: sec, ipPrivacy: "ws_only" });
  stall = true;
  for (const s of Array.from(active)) s.destroy();
  await new Promise((r) => setTimeout(r, 900));
  stall = false;
  const t0 = Date.now();
  const rejoinedP = waitForEvent(room, (e) => e.type === "connection_status" && e.status.state === "joined", 2500);
  await room.wake();
  await rejoinedP;
  assert.ok(Date.now() - t0 < 2500);
  room.close();
  sec.dispose();
  cfg.dispose();
  for (const s of Array.from(active)) s.destroy();
  await new Promise((r) => fwd.close(r));
  await relay.close();
});

test("mailbox cursors, replay gap, shared origin token provider, and turn provider", async () => {
  const origin = "https://app.example";
  let mintCount = 0;
  let revokedTok = null;
  let seqCtr = 100n;
  const store = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/mailbox-credentials") {
      if (req.headers.origin !== origin) { res.writeHead(403); res.end("{}"); return; }
      mintCount++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: `tok-${mintCount}`, ttl: 3600 }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/turn-credentials") {
      if (req.headers.origin !== origin) { res.writeHead(403); res.end("{}"); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        urls: ["stun:bad.example:3478", "turns:relay.example:5349"],
        username: "u1",
        credential: "supersecret",
        ttl: 10,
      }));
      return;
    }
    if (u.pathname.startsWith("/mailbox/v1/rooms/")) {
      if (revokedTok && req.headers.authorization === `Bearer ${revokedTok}`) {
        res.writeHead(401); res.end("{}"); return;
      }
      const rm = u.pathname.split("/")[4];
      if (req.method === "POST") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const s = (seqCtr++).toString();
          const list = store.get(rm) ?? [];
          list.push({ seq: s, body: Buffer.concat(chunks) });
          store.set(rm, list);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ seq: s }));
        });
        return;
      }
      if (req.method === "GET") {
        const after = BigInt(u.searchParams.get("after") ?? "0");
        const limit = Number(u.searchParams.get("limit") ?? "50");
        const list = store.get(rm) ?? [];
        if (list.length === 0) { res.writeHead(404); res.end("{}"); return; }
        const filtered = list.filter((it) => BigInt(it.seq) > after);
        const page = filtered.slice(0, limit).map((it) => ({ seq: it.seq, payload: it.body.toString("base64") }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ oldest_seq: list[0].seq, has_more: filtered.length > limit, messages: page }));
        return;
      }
    }
    res.writeHead(404); res.end("{}");
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const provider = new OpenMintMailboxTokenProvider({ originHeader: origin });

  const toks = await Promise.all(Array.from({ length: 15 }, (_, i) => provider.token(baseUrl, `room-${i}`)));
  assert.equal(mintCount, 1);
  assert.ok(toks.every((t) => t.token === "tok-1"));
  assert.ok(!String(toks[0]).includes("tok-1"));

  const cfg = new NamespaceConfig("org.example.js-mbx/v1");
  const sec = RoomSecret.generate();
  const c1 = new MailboxClient({ baseUrl, originHeader: origin, tokenProvider: provider, config: cfg, secret: sec, rotation: { mode: "static" } });
  await c1.depositJson({ n: 1 });
  await c1.depositJson({ n: 2 });
  const envs = await c1.pollMessages();
  assert.equal(envs.length, 2);
  assert.equal(envs[0].bucket, "static");
  assert.equal(envs[0].seq, "100");
  assert.equal(envs[1].seq, "101");

  const saved = c1.exportCursorsJson();
  const c2 = new MailboxClient({ baseUrl, originHeader: origin, tokenProvider: provider, cursorsJson: saved, config: cfg, secret: sec, rotation: { mode: "static" } });
  assert.equal((await c2.pollMessages()).length, 0);

  const page = await c2.replay({ after: "10", limit: 1 });
  assert.equal(page.gap, true);
  assert.equal(page.hasMore, true);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].seq, "100");

  revokedTok = "tok-1";
  await c2.depositJson({ n: 3 });
  assert.equal(mintCount, 2);

  const tp = new TurnCredentialsProvider({ baseUrl, originHeader: origin });
  const srvs = await tp.servers();
  assert.equal(srvs.length, 1);
  assert.deepEqual(srvs[0].urls, ["turns:relay.example:5349"]);
  assert.ok(!String(srvs[0]).includes("supersecret"));

  c1.dispose();
  c2.dispose();
  sec.dispose();
  cfg.dispose();
  await new Promise((res) => server.close(res));
});

test("direct trust withdraw and regrant emits peer_transport_changed on both roles", async () => {
  const offerSdp = "v=0\r\no=- 1 1 IN IP4 198.51.100.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:aaaa\r\na=ice-pwd:aaaaaaaaaaaaaaaaaaaaaa\r\na=fingerprint:sha-256 00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F\r\na=setup:actpass\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 198.51.100.1\r\na=candidate:1 1 udp 2122260223 198.51.100.1 54321 typ host\r\n";
  const ansSdp = "v=0\r\no=- 2 1 IN IP4 198.51.100.2\r\ns=-\r\nt=0 0\r\na=ice-ufrag:bbbb\r\na=ice-pwd:bbbbbbbbbbbbbbbbbbbbbb\r\na=fingerprint:sha-256 20:21:22:23:24:25:26:27:28:29:2A:2B:2C:2D:2E:2F:30:31:32:33:34:35:36:37:38:39:3A:3B:3C:3D:3E:3F\r\na=setup:active\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 198.51.100.2\r\na=candidate:1 1 udp 2122260223 198.51.100.2 54322 typ host\r\n";
  const relay = await startMockRelay(() => null);
  const cfg = new NamespaceConfig("org.example.js-retrust/v1");
  try {
    for (const xIsOfferer of [true, false]) {
      const sec = RoomSecret.generate();
      const idX = xIsOfferer ? "0000000000000000000000000000001a" : "0000000000000000000000000000002b";
      const idY = xIsOfferer ? "0000000000000000000000000000002b" : "0000000000000000000000000000001a";
      const hub = new Map();
      const mkFactory = (owner) => ({ peerId: remote }) => {
        const entry = { closed: false, cb: {}, paired: null };
        hub.set(`${owner}->${remote}`, entry);
        return {
          onLocalOffer: (fn) => { entry.cb.onLocalOffer = fn; },
          onLocalAnswer: (fn) => { entry.cb.onLocalAnswer = fn; },
          onLocalIceCandidate: (fn) => { entry.cb.onLocalIceCandidate = fn; },
          onDcOpen: (fn) => { entry.cb.onDcOpen = fn; },
          onDcClosed: (fn) => { entry.cb.onDcClosed = fn; },
          onDcText: (fn) => { entry.cb.onDcText = fn; },
          onDcBinary: (fn) => { entry.cb.onDcBinary = fn; },
          createOffer: () => queueMicrotask(() => { if (!entry.closed) entry.cb.onLocalOffer?.(offerSdp); }),
          createAnswer: () => queueMicrotask(() => {
            if (entry.closed) return;
            const peer = hub.get(`${remote}->${owner}`) ?? null;
            if (peer && !peer.closed) {
              entry.paired = peer;
              peer.paired = entry;
            }
            entry.cb.onLocalAnswer?.(ansSdp);
            setTimeout(() => {
              if (entry.closed) return;
              entry.cb.onDcOpen?.();
              if (peer && hub.get(`${remote}->${owner}`) === peer && !peer.closed) peer.cb.onDcOpen?.();
            }, 20);
          }),
          setRemoteAnswer: () => {},
          addIceCandidate: () => {},
          sendText: () => {},
          sendBinary: () => {},
          close: () => {
            if (entry.closed) return;
            entry.closed = true;
            if (hub.get(`${owner}->${remote}`) === entry) hub.delete(`${owner}->${remote}`);
            const peer = entry.paired;
            entry.paired = null;
            if (peer && !peer.closed) {
              setTimeout(() => {
                if (hub.get(`${remote}->${owner}`) === peer && !peer.closed) peer.cb.onDcClosed?.();
              }, 5);
            }
          },
        };
      };
      const xEvs = [];
      const yEvs = [];
      const rX = await Room.connect({
        wsUrl: relay.url, config: cfg, secret: sec, peerId: idX,
        ipPrivacy: "trusted_direct", hasTurnServers: false, rtcFactory: mkFactory(idX), allowsDirect: () => true,
      });
      rX.on((e) => { if (e.type === "peer_transport_changed" && e.peerId === idY) xEvs.push(e.transport); });
      const rY = await Room.connect({
        wsUrl: relay.url, config: cfg, secret: sec, peerId: idY,
        ipPrivacy: "trusted_direct", hasTurnServers: false, rtcFactory: mkFactory(idY), allowsDirect: () => true,
      });
      rY.on((e) => { if (e.type === "peer_transport_changed" && e.peerId === idX) yEvs.push(e.transport); });
      const waitSeq = async (arr, want) => {
        const dl = Date.now() + 4000;
        while (arr.length < want.length && Date.now() < dl) await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(arr, want);
      };
      await waitSeq(xEvs, ["signaling", "direct_rtc"]);
      await waitSeq(yEvs, ["signaling", "direct_rtc"]);

      rX.setPeerDirectTrust(idY, false);
      await waitSeq(xEvs, ["signaling", "direct_rtc", "signaling"]);
      await waitSeq(yEvs, ["signaling", "direct_rtc", "signaling"]);

      await new Promise((r) => setTimeout(r, 700));
      rX.setPeerDirectTrust(idY, true);
      await waitSeq(xEvs, ["signaling", "direct_rtc", "signaling", "direct_rtc"]);
      await waitSeq(yEvs, ["signaling", "direct_rtc", "signaling", "direct_rtc"]);

      rX.close();
      rY.close();
      sec.dispose();
    }
  } finally {
    cfg.dispose();
    await relay.close();
  }
});

test("silent relay wake probe, FIFO event ordering, and dskey rotation over DC", async () => {
  const net = await import("node:net");
  const relay = await startMockRelay(() => null);
  const targetPort = Number(new URL(relay.url).port);
  let blackhole = false;
  const fwdSockets = new Set();
  const fwd = net.createServer((client) => {
    const up = net.connect(targetPort, "127.0.0.1");
    fwdSockets.add(client); fwdSockets.add(up);
    client.on("data", (d) => { if (!blackhole) up.write(d); });
    up.on("data", (d) => { if (!blackhole) client.write(d); });
    client.on("error", () => {}); up.on("error", () => {});
    client.on("close", () => { fwdSockets.delete(client); up.destroy(); });
    up.on("close", () => { fwdSockets.delete(up); client.destroy(); });
  });
  await new Promise((res) => fwd.listen(0, "127.0.0.1", res));
  const fwdUrl = `ws://127.0.0.1:${fwd.address().port}/ws`;
  const cfg = new NamespaceConfig("org.example.js-v014/v1");
  let rA, rB, rA2, rBReconn, rA3, rB3, sec, sec2, sec3;
  try {
    // 1) Silent blackholed relay detected by wake() probe quickly.
    sec = RoomSecret.generate();
    rA = await Room.connect({ wsUrl: fwdUrl, config: cfg, secret: sec, ipPrivacy: "ws_only", pingTimeoutMs: 500, wakeProbeTimeoutMs: 250 });
    rB = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, ipPrivacy: "ws_only" });
    await waitForEvent(rA, (e) => e.type === "peer_verified" && e.peerId === rB.peerId);
    // 1a) Passive ping timeout WITHOUT wake() (pingTimeoutMs=500 => pingInterval=1000).
    const passiveReconnP = waitForEvent(rA, (e) => e.type === "connection_status" && e.status.state === "reconnecting", 3500);
    blackhole = true;
    await passiveReconnP;
    const passiveJoinP = waitForEvent(rA, (e) => e.type === "connection_status" && e.status.state === "joined", 4000);
    const passiveVerifyP = waitForEvent(rA, (e) => e.type === "peer_verified" && e.peerId === rB.peerId, 4000);
    blackhole = false;
    await passiveJoinP;
    await passiveVerifyP;

    // 1b) Active wake() probe detects silent blackhole quickly.
    const reconnP = waitForEvent(rA, (e) => e.type === "connection_status" && e.status.state === "reconnecting", 2500);
    blackhole = true;
    await rA.wake();
    await reconnP;
    const rejoinedP = waitForEvent(rA, (e) => e.type === "connection_status" && e.status.state === "joined", 4000);
    const reVerified1bP = waitForEvent(rA, (e) => e.type === "peer_verified" && e.peerId === rB.peerId, 4000);
    const bMsgP = waitForEvent(rB, (e) => e.type === "message" && e.payload?.after === "wake", 4000);
    blackhole = false;
    await Promise.all([rejoinedP, reVerified1bP]);
    rA.sendJsonTo(rB.peerId, { after: "wake" });
    await bMsgP;
    rA.close(); rA = undefined; rB.close(); rB = undefined; sec.dispose(); sec = undefined;

    // 2) Slow consumer FIFO causal ordering across disconnect + reconnect with same peerId.
    sec2 = RoomSecret.generate();
    const fixedB = "000000000000000000000000000000b2";
    rA2 = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec2, ipPrivacy: "ws_only" });
    const it = rA2[Symbol.asyncIterator]();
    rBReconn = await Room.connect({ wsUrl: fwdUrl, config: cfg, secret: sec2, peerId: fixedB, ipPrivacy: "ws_only" });
    await waitForEvent(rBReconn, (e) => e.type === "peer_verified" && e.peerId === rA2.peerId, 4000);
    await new Promise((r) => setTimeout(r, 50));
    rBReconn.sendJson({ seq: 1 });
    rBReconn.sendJson({ seq: 2 });
    await new Promise((r) => setTimeout(r, 150));
    for (const s of fwdSockets) s.destroy();
    fwdSockets.clear();
    await new Promise((r) => setTimeout(r, 100));
    const reVerifiedP = waitForEvent(rBReconn, (e) => e.type === "peer_verified" && e.peerId === rA2.peerId, 4000);
    await rBReconn.wake();
    await reVerifiedP;
    await new Promise((r) => setTimeout(r, 50));
    rBReconn.sendJson({ seq: 3 });
    await new Promise((r) => setTimeout(r, 200));
    const order = [];
    for (let i = 0; i < 40; i++) {
      const next = await Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ done: true }), 50))]);
      if (next.done || !next.value) break;
      const e = next.value;
      if (e.type === "peer_verified" && e.peerId === fixedB) order.push("V");
      else if (e.type === "peer_left" && e.peerId === fixedB) order.push("L");
      else if (e.type === "message") order.push(`M${e.payload.seq}`);
    }
    assert.deepEqual(order, ["V", "M1", "M2", "L", "V", "M3"]);
    rA2.close(); rA2 = undefined; rBReconn.close(); rBReconn = undefined; sec2.dispose(); sec2 = undefined;

    // 3) dskey rotation over DataChannel with skey_rotate_frames = 2 delivers 8/8 binary frames.
    const offerSdp = "v=0\r\no=- 1 1 IN IP4 198.51.100.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:aaaa\r\na=ice-pwd:aaaaaaaaaaaaaaaaaaaaaa\r\na=fingerprint:sha-256 00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F\r\na=setup:actpass\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 198.51.100.1\r\na=candidate:1 1 udp 2122260223 198.51.100.1 54321 typ host\r\n";
    const ansSdp = "v=0\r\no=- 2 1 IN IP4 198.51.100.2\r\ns=-\r\nt=0 0\r\na=ice-ufrag:bbbb\r\na=ice-pwd:bbbbbbbbbbbbbbbbbbbbbb\r\na=fingerprint:sha-256 20:21:22:23:24:25:26:27:28:29:2A:2B:2C:2D:2E:2F:30:31:32:33:34:35:36:37:38:39:3A:3B:3C:3D:3E:3F\r\na=setup:active\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 198.51.100.2\r\na=candidate:1 1 udp 2122260223 198.51.100.2 54322 typ host\r\n";
    sec3 = RoomSecret.generate();
    const idA = "000000000000000000000000000000a5", idB = "000000000000000000000000000000b5";
    const hub = new Map();
    const mk = (owner) => ({ peerId: remote }) => {
      const e = { cb: {}, paired: null, closed: false };
      hub.set(`${owner}->${remote}`, e);
      return {
        onLocalOffer: (f) => (e.cb.onLocalOffer = f),
        onLocalAnswer: (f) => (e.cb.onLocalAnswer = f),
        onLocalIceCandidate: (f) => (e.cb.onLocalIceCandidate = f),
        onDcOpen: (f) => (e.cb.onDcOpen = f),
        onDcClosed: (f) => (e.cb.onDcClosed = f),
        onDcText: (f) => (e.cb.onDcText = f),
        onDcBinary: (f) => (e.cb.onDcBinary = f),
        createOffer: () => setTimeout(() => !e.closed && e.cb.onLocalOffer?.(offerSdp), 0),
        createAnswer: () => {
          const peer = hub.get(`${remote}->${owner}`);
          if (peer) { e.paired = peer; peer.paired = e; }
          e.cb.onLocalAnswer?.(ansSdp);
          setTimeout(() => { e.cb.onDcOpen?.(); peer?.cb.onDcOpen?.(); }, 20);
        },
        setRemoteAnswer: () => {},
        addIceCandidate: () => {},
        sendText: (t) => setTimeout(() => e.paired?.cb.onDcText?.(t), 1),
        sendBinary: (b) => setTimeout(() => e.paired?.cb.onDcBinary?.(b), 1),
        close: () => { e.closed = true; },
      };
    };
    rA3 = await Room.connect({
      wsUrl: relay.url, config: cfg, secret: sec3, peerId: idA,
      ipPrivacy: "trusted_direct", limits: { skey_rotate_frames: 2 },
      rtcFactory: mk(idA), allowsDirect: () => true,
    });
    rB3 = await Room.connect({
      wsUrl: relay.url, config: cfg, secret: sec3, peerId: idB,
      ipPrivacy: "trusted_direct", limits: { skey_rotate_frames: 2 },
      rtcFactory: mk(idB), allowsDirect: () => true,
    });
    const gotBins = [];
    rB3.on((e) => { if (e.type === "binary") gotBins.push(e.data[0]); });
    const a3DirectP = waitForEvent(rA3, (e) => e.type === "peer_transport_changed" && e.transport === "direct_rtc", 4000);
    const b3DirectP = waitForEvent(rB3, (e) => e.type === "peer_transport_changed" && e.transport === "direct_rtc", 4000);
    await Promise.all([a3DirectP, b3DirectP]);
    for (let i = 0; i < 8; i++) rA3.sendBinaryTo(idB, new Uint8Array(10).fill(i));
    const dl = Date.now() + 3000;
    while (gotBins.length < 8 && Date.now() < dl) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(gotBins, [0, 1, 2, 3, 4, 5, 6, 7]);
  } finally {
    rA?.close(); rB?.close(); rA2?.close(); rBReconn?.close(); rA3?.close(); rB3?.close();
    sec?.dispose(); sec2?.dispose(); sec3?.dispose();
    for (const s of fwdSockets) s.destroy();
    fwd.close();
    cfg.dispose();
    await relay.close();
  }
});
