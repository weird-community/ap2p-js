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
  const ra = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, identity: idA, ipPrivacy: "ws_only" });
  const rb = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, ipPrivacy: "ws_only" });
  const rc = await Room.connect({ wsUrl: relay.url, config: cfg, secret: sec, ipPrivacy: "ws_only" });

  let bSawA = null;
  let cMsgs = 0;
  rb.on((ev) => { if (ev.type === "peer_verified" && ev.peerId === ra.peerId) bSawA = ev; });
  rc.on((ev) => { if (ev.type === "message" || ev.type === "binary") cMsgs++; });
  await new Promise((r) => setTimeout(r, 400));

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
  await leftP;
  assert.throws(() => ra.sendBinaryTo(charliePid, new Uint8Array([1, 2])), (e) => e instanceof PeerNotFoundError);

  rb.close();
  ra.close();
  idA.dispose();
  sec.dispose();
  cfg.dispose();
  await relay.close();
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
