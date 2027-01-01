import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocketServer } from "ws";
import {
  initWasm,
  NamespaceConfig,
  RoomSecret,
  encodeMultiInviteFragment,
  parseMultiInviteFragment,
  parseInviteFragment,
  consumeMultiInviteFromLocation,
  MailboxClient,
  Room,
} from "../dist/index.js";

test.before(async () => {
  await initWasm();
});

async function startRelay() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.once("listening", r));
  const { port } = wss.address();
  const rooms = new Map();
  wss.on("connection", (ws) => {
    let joined = null;
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      if (msg.t === "join") {
        let m = rooms.get(msg.room);
        if (!m) {
          m = new Map();
          rooms.set(msg.room, m);
        }
        const existing = Array.from(m.keys());
        for (const peerWs of m.values()) {
          try {
            peerWs.send(JSON.stringify({ t: "peer-joined", peer: msg.peer }));
          } catch {}
        }
        m.set(msg.peer, ws);
        joined = { room: msg.room, peer: msg.peer };
        ws.send(JSON.stringify({ t: "peers", peers: existing }));
      } else if (msg.t === "signal" && joined) {
        const target = rooms.get(joined.room)?.get(msg.to);
        if (target) {
          target.send(JSON.stringify({ t: "signal", from: joined.peer, payload: msg.payload }));
        }
      } else if (msg.t === "leave") {
        ws.close();
      }
    });
    ws.on("close", () => {
      if (!joined) return;
      const m = rooms.get(joined.room);
      if (!m) return;
      m.delete(joined.peer);
      for (const peerWs of m.values()) {
        try {
          peerWs.send(JSON.stringify({ t: "peer-left", peer: joined.peer }));
        } catch {}
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    async close() {
      for (const c of wss.clients) {
        try {
          c.terminate();
        } catch {}
      }
      await new Promise((r) => wss.close(r));
    },
  };
}

async function startMailbox(startSeq) {
  let online = true;
  let seq = startSeq;
  const store = new Map();
  const server = http.createServer((req, res) => {
    if (!online) {
      res.writeHead(503);
      res.end();
      return;
    }
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/mailbox-credentials") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "tok-mock", ttl: 3600 }));
      return;
    }
    if (req.method === "POST" && u.pathname.startsWith("/mailbox/v1/rooms/")) {
      const room = u.pathname.split("/")[4];
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const cur = seq++;
        if (!store.has(room)) store.set(room, []);
        store.get(room).push({ seq: cur, body: Buffer.concat(chunks) });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ seq: String(cur) }));
      });
      return;
    }
    if (req.method === "GET" && u.pathname.startsWith("/mailbox/v1/rooms/")) {
      const room = u.pathname.split("/")[4];
      const after = Number(u.searchParams.get("after") ?? "0");
      const list = store.get(room) ?? [];
      const oldest = list.length > 0 ? String(list[0].seq) : "0";
      const msgs = list
        .filter((x) => x.seq > after)
        .map((x) => ({ seq: String(x.seq), payload: x.body.toString("base64") }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ oldest_seq: oldest, messages: msgs }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    setOnline(v) {
      online = v;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

function waitForEvent(room, pred, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("timed out waiting for room event"));
    }, timeoutMs);
    const off = room.on((ev) => {
      if (pred(ev)) {
        clearTimeout(timer);
        off();
        resolve(ev);
      }
    });
  });
}

test("multi-endpoint invite fragment round-trip and scrubbing", () => {
  const sec = RoomSecret.generate();
  const eps = ["wss://op1.example/ws", "ws://examplehiddenserviceaddress.onion/ws"];
  const frag = encodeMultiInviteFragment(sec, eps, "r");
  const parsed = parseMultiInviteFragment(frag, "r");
  assert.ok(parsed);
  assert.equal(parsed.secret.toBase64Url(), sec.toBase64Url());
  assert.deepEqual(parsed.endpoints, eps);
  const onlySec = parseInviteFragment(frag, "r");
  assert.equal(onlySec.toBase64Url(), sec.toBase64Url());
  onlySec.dispose();
  parsed.secret.dispose();

  const loc = { href: `https://app.example/chat${frag}`, hash: frag };
  let scrubbed = "";
  const hist = {
    replaceState(_d, _u, url) {
      scrubbed = url;
      loc.href = url;
      loc.hash = "";
    },
  };
  const consumed = consumeMultiInviteFromLocation({ location: loc, history: hist, param: "r" });
  assert.ok(consumed);
  assert.deepEqual(consumed.endpoints, eps);
  assert.equal(scrubbed, "https://app.example/chat");
  consumed.secret.dispose();
  sec.dispose();
});

test("room striping deduplicates, bridges disjoint relays, and survives relay kill", async () => {
  const cfg = new NamespaceConfig("org.example.js-multi/v1");
  const secret = RoomSecret.generate();

  await assert.rejects(() =>
    Room.connect({
      endpoints: [
        { wsUrl: "ws://127.0.0.1:1/ws" },
        { wsUrl: "ws://hidden.example.invalid/ws", proxy: { url: "socks5://127.0.0.1:9050" } },
      ],
      config: cfg,
      secret,
    }),
  );

  const r1 = await startRelay();
  const r2 = await startRelay();
  const roomA = await Room.connect({
    endpoints: [{ wsUrl: r1.url }, { wsUrl: r2.url }],
    config: cfg,
    secret,
    ipPrivacy: "ws_only",
  });
  const roomB = await Room.connect({
    endpoints: [{ wsUrl: r1.url }, { wsUrl: r2.url }],
    config: cfg,
    secret,
    ipPrivacy: "ws_only",
  });
  const roomC = await Room.connect({
    wsUrl: r2.url,
    config: cfg,
    secret,
    ipPrivacy: "ws_only",
  });

  const aMessages = [];
  const bMessages = [];
  let sawWsClosedA = false;
  roomA.on((ev) => {
    if (ev.type === "ws_closed") sawWsClosedA = true;
    if (ev.type === "message") aMessages.push(ev.payload);
  });
  roomB.on((ev) => {
    if (ev.type === "message") bMessages.push(ev.payload);
  });
  const cMsgP = waitForEvent(roomC, (e) => e.type === "message");

  const deadline = Date.now() + 5000;
  while (
    !(
      roomA.verifiedPeers().includes(roomB.peerId) &&
      roomA.verifiedPeers().includes(roomC.peerId) &&
      roomB.verifiedPeers().includes(roomA.peerId) &&
      roomC.verifiedPeers().includes(roomA.peerId)
    )
  ) {
    if (Date.now() > deadline) throw new Error("timed out verifying peers");
    await new Promise((r) => setTimeout(r, 25));
  }

  roomA.sendJson({ hello: "striped" });
  const cMsg = await cMsgP;
  assert.deepEqual(cMsg.payload, { hello: "striped" });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(bMessages.filter((m) => m.hello === "striped").length, 1);

  await r1.close();
  await new Promise((r) => setTimeout(r, 150));
  const afterP = waitForEvent(roomA, (e) => e.type === "message" && e.payload.after === 1);
  roomB.sendJson({ after: 1 });
  const afterEv = await afterP;
  assert.equal(afterEv.payload.after, 1);
  assert.equal(sawWsClosedA, false);

  // Dead primary endpoint startup failover
  const roomD = await Room.connect({
    endpoints: [{ wsUrl: "ws://127.0.0.1:1/ws" }, { wsUrl: r2.url }],
    config: cfg,
    secret,
    ipPrivacy: "ws_only",
  });
  assert.ok(roomD.roomId);

  roomD.close();
  roomC.close();
  roomB.close();
  roomA.close();
  await r2.close();
  secret.dispose();
  cfg.dispose();
});

test("mailbox striping handles skewed clocks, dedup, and operator outage", async () => {
  const cfg = new NamespaceConfig("org.example.js-multi-mbx/v1");
  const secret = RoomSecret.generate();
  const m1 = await startMailbox(5_000_000);
  const m2 = await startMailbox(1);

  const senderBoth = new MailboxClient({
    endpoints: [{ baseUrl: m1.url }, { baseUrl: m2.url }],
    config: cfg,
    secret,
    rotation: { mode: "static" },
  });
  const senderM2 = new MailboxClient({
    baseUrl: m2.url,
    config: cfg,
    secret,
    rotation: { mode: "static" },
  });
  const reader = new MailboxClient({
    endpoints: [{ baseUrl: m1.url }, { baseUrl: m2.url }],
    config: cfg,
    secret,
    rotation: { mode: "static" },
  });

  await senderBoth.depositJson({ msg: "shared" });
  const p1 = await reader.poll();
  assert.equal(p1.length, 1);
  assert.equal(p1[0].payload.msg, "shared");

  await senderM2.depositJson({ msg: "m2-only" });
  const p2 = await reader.poll();
  assert.equal(p2.length, 1);
  assert.equal(p2[0].payload.msg, "m2-only");

  m1.setOnline(false);
  await senderBoth.depositJson({ msg: "failover" });
  const p3 = await reader.poll();
  assert.equal(p3.length, 1);
  assert.equal(p3[0].payload.msg, "failover");

  senderBoth.dispose();
  senderM2.dispose();
  reader.dispose();
  await m1.close();
  await m2.close();
  secret.dispose();
  cfg.dispose();
});

test("multi-endpoint rejects onion without proxy, mixed proxy/direct, and isolates tokens", async () => {
  const cfg = new NamespaceConfig("org.example.js-multi-guard/v1");
  const secret = RoomSecret.generate();
  await assert.rejects(() =>
    Room.connect({
      wsUrl: "ws://examplehiddenserviceaddress.onion/ws",
      config: cfg,
      secret,
      ipPrivacy: "ws_only",
    }),
  );
  await assert.rejects(() =>
    Room.connect({
      endpoints: [
        { wsUrl: "wss://a.example/ws", proxy: { type: "socks5", url: "socks5://127.0.0.1:9050" } },
        { wsUrl: "wss://b.example/ws" },
      ],
      config: cfg,
      secret,
      ipPrivacy: "ws_only",
    }),
  );
  assert.throws(() =>
    new MailboxClient({
      baseUrl: "http://examplehiddenserviceaddress.onion",
      config: cfg,
      secret,
    }),
  );
  assert.throws(() =>
    new MailboxClient({
      endpoints: [
        { baseUrl: "https://a.example", proxy: { type: "socks5", url: "socks5://127.0.0.1:9050" } },
        { baseUrl: "https://b.example" },
      ],
      config: cfg,
      secret,
    }),
  );
  // Multi-endpoint mailbox must not leak top-level token to endpoints without their own token.
  const seenAuth = [];
  const srv = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? "");
    if (req.url === "/mailbox-credentials") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "ep-minted", ttl: 3600 }));
      return;
    }
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ seq: "1", deduped: false }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const addr = `http://127.0.0.1:${srv.address().port}`;
  const mbx = new MailboxClient({
    endpoints: [{ baseUrl: addr }, { baseUrl: addr }],
    token: "secret-top-level-token",
    config: cfg,
    secret,
    rotation: { mode: "static" },
  });
  await mbx.depositJson({ k: 1 });
  assert.equal(seenAuth.some((h) => h.includes("secret-top-level-token")), false);
  mbx.dispose();
  await new Promise((r) => srv.close(r));
  secret.dispose();
  cfg.dispose();
});
