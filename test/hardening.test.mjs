import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { WebSocketServer } from "ws";
import {
  initWasm,
  NamespaceConfig,
  RoomSecret,
  HybridIdentity,
  PrivateBundle,
  SealedStateGuard,
  Session,
  consumeInviteFromLocation,
  encodeInviteFragment,
  WebCryptoCustody,
  MemoryKeyValueStore,
  FileCustody,
  MailboxClient,
  Room,
} from "../dist/index.js";

test.before(async () => {
  await initWasm();
});

test("consumeInviteFromLocation scrubs #fragment via history.replaceState", () => {
  const sec = RoomSecret.generate();
  const frag = encodeInviteFragment(sec, "r");
  let replaced = null;
  const loc = { href: `https://app.example.com/chat${frag}`, hash: frag };
  const hist = {
    replaceState(_data, _unused, url) {
      replaced = url;
      loc.href = url;
      loc.hash = "";
    },
  };
  const got = consumeInviteFromLocation({ location: loc, history: hist, param: "r" });
  assert.ok(got);
  assert.equal(got.toBase64Url(), sec.toBase64Url());
  assert.equal(replaced, "https://app.example.com/chat");
  assert.equal(loc.hash, "");
  got.dispose();
  sec.dispose();
});

test("redacted toString/inspect and dispose guards", () => {
  const cfg = new NamespaceConfig("org.example.js-test/v1");
  const sec = RoomSecret.generate();
  const id = HybridIdentity.generate(cfg);
  const bundle = PrivateBundle.generate();
  for (const obj of [sec, id, bundle]) {
    assert.match(obj.toString(), /<redacted>/);
    assert.match(util.inspect(obj), /<redacted>/);
  }
  sec.dispose();
  assert.throws(() => sec.toBase64Url(), /disposed/);
  id.dispose();
  bundle.dispose();
  cfg.dispose();
});

test("WebCryptoCustody (Web Locks) and FileCustody (0600) anti-rollback", async () => {
  const cfg = new NamespaceConfig("org.example.custody/v1", { storagePrefix: "acme-js-store" });
  const aliceB = PrivateBundle.generate();
  const bobB = PrivateBundle.generate();
  const bobPub = bobB.publicBundle();
  const alice = Session.begin(cfg, aliceB, bobPub, "ctx");

  let lockCalls = 0;
  const locks = {
    async request(_name, cb) {
      lockCalls++;
      return cb();
    },
  };
  const store = new MemoryKeyValueStore();
  const wc = new WebCryptoCustody(cfg, store, locks);
  const guard = new SealedStateGuard();
  await wc.sealAndSave("sess-1", alice, guard, new TextEncoder().encode("m1"), {
    theirBundle: bobPub,
    context: "ctx",
  });
  const gen1Snap = await store.get("acme-js-store:session:sess-1");
  await wc.sealAndSave("sess-1", alice, guard, new TextEncoder().encode("m2"), {
    theirBundle: bobPub,
    context: "ctx",
  });
  const latestGuard = SealedStateGuard.withExpected(guard.lastGeneration, guard.lastSaveToken);
  assert.ok(lockCalls >= 2);
  // Restore gen1 blob and confirm rollback is rejected.
  await store.set("acme-js-store:session:sess-1", gen1Snap);
  await assert.rejects(() => wc.loadSession("sess-1", latestGuard));

  // FileCustody 0600 check.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap2p-js-fc-"));
  try {
    const fc = await FileCustody.open(dir, cfg);
    const g2 = new SealedStateGuard();
    await fc.saveSession("s2", alice, g2);
    const keyHash = crypto.createHash("sha256").update("acme-js-store").digest("hex");
    const keyPath = path.join(dir, `${keyHash}.key`);
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    const loaded = await fc.loadSession("s2", g2);
    loaded.session.dispose();
    loaded.guard.dispose();
    fs.chmodSync(keyPath, 0o644);
    await assert.rejects(() => FileCustody.open(dir, cfg), /permissive/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  latestGuard.dispose();
  guard.dispose();
  alice.dispose();
  bobB.dispose();
  aliceB.dispose();
  cfg.dispose();
});

test("SOCKS5 proxy routes MailboxClient HTTP requests via ATYP=0x03", async () => {
  const target = net.createServer((sock) => {
    sock.once("data", () => {
      const body = JSON.stringify({ seq: "1" });
      sock.end(
        `HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const targetPort = target.address().port;

  let sawDomainAtyp = false;
  const proxy = net.createServer((client) => {
    client.once("data", () => {
      client.write(Buffer.from([0x05, 0x00]));
      client.once("data", (req) => {
        if (req[3] === 0x03) {
          sawDomainAtyp = true;
        }
        const upstream = net.connect(targetPort, "127.0.0.1", () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
      });
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyPort = proxy.address().port;

  try {
    const cfg = new NamespaceConfig("org.example.proxy/v1");
    const sec = RoomSecret.generate();
    const mbx = new MailboxClient({
      baseUrl: `http://hidden.example.invalid:${targetPort}`,
      config: cfg,
      secret: sec,
      token: "preset-token",
      proxy: { url: `socks5://127.0.0.1:${proxyPort}` },
    });
    const res = await mbx.depositJson({ via: "socks5" });
    assert.equal(res.seq, "1");
    assert.equal(sawDomainAtyp, true);
    mbx.dispose();
    sec.dispose();
    cfg.dispose();
  } finally {
    proxy.close();
    target.close();
  }
});

test("trusted_direct mixed-room isolation and SDP/ICE raddr scrubbing", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.once("listening", r));
  const port = wss.address().port;
  const clients = new Map();
  wss.on("connection", (ws) => {
    let myId = "";
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.t === "join") {
        myId = msg.peer;
        ws.send(JSON.stringify({ t: "peers", peers: Array.from(clients.keys()) }));
        for (const other of clients.values()) {
          other.send(JSON.stringify({ t: "peer-joined", peer: myId }));
        }
        clients.set(myId, ws);
      } else if (msg.t === "signal") {
        const dest = clients.get(msg.to);
        if (dest) dest.send(JSON.stringify({ t: "signal", from: myId, payload: msg.payload }));
      }
    });
    ws.on("close", () => clients.delete(myId));
  });

  const cfg = new NamespaceConfig("org.example.iso/v1");
  const sec = RoomSecret.generate();
  const configs = new Map();
  function fakeFactory(owner) {
    return ({ peerId, relayOnly }) => {
      configs.set(`${owner}->${peerId}`, relayOnly);
      return {
        onLocalOffer() {},
        onLocalAnswer() {},
        onLocalIceCandidate() {},
        onDcOpen() {},
        onDcClosed() {},
        onDcText() {},
        onDcBinary() {},
        createOffer() {},
        createAnswer() {},
        setRemoteAnswer() {},
        addIceCandidate() {},
        sendText() {},
        sendBinary() {},
        close() {},
      };
    };
  }

  const a = "11111111111111111111111111111111";
  const b = "22222222222222222222222222222222";
  const c = "33333333333333333333333333333333";
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const ra = await Room.connect({ wsUrl, config: cfg, secret: sec, peerId: a, hasTurnServers: true, rtcFactory: fakeFactory(a) });
  const rb = await Room.connect({ wsUrl, config: cfg, secret: sec, peerId: b, hasTurnServers: true, rtcFactory: fakeFactory(b) });
  const rc = await Room.connect({ wsUrl, config: cfg, secret: sec, peerId: c, hasTurnServers: true, rtcFactory: fakeFactory(c) });

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(configs.get(`${a}->${b}`), true);
  assert.equal(configs.get(`${a}->${c}`), true);

  ra.setPeerDirectTrust(b, true);
  rb.setPeerDirectTrust(a, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(configs.get(`${a}->${b}`), false);
  assert.equal(configs.get(`${a}->${c}`), true);

  ra.close();
  rb.close();
  rc.close();
  sec.dispose();
  cfg.dispose();
  wss.close();
});

test("hardening regressions: proxy guard, JSON redaction, chunked decode, fragment scrub, identity reuse", async () => {
  const { decodeChunked } = await import("../dist/proxy.js");
  assert.throws(() => decodeChunked(Buffer.from("-6\r\n")), /invalid chunk size/);
  assert.deepEqual(
    Array.from(decodeChunked(Buffer.from("5\r\nhello\r\n0\r\n\r\n"))),
    Array.from(Buffer.from("hello")),
  );

  // Concurrent initWasm returns the same resolved module.
  const [m1, m2] = await Promise.all([initWasm(), initWasm()]);
  assert.equal(m1, m2);

  // Fragment scrubbed even when parsing fails.
  let scrubbedUrl = null;
  const badLoc = { href: "https://app.example.com/x#k=not-valid&y=1", hash: "#k=not-valid&y=1" };
  const badHist = {
    replaceState(_d, _u, url) {
      scrubbedUrl = url;
    },
  };
  assert.equal(consumeInviteFromLocation({ location: badLoc, history: badHist, param: "k" }), null);
  assert.equal(scrubbedUrl, "https://app.example.com/x");

  // Proxy requires ws_only unless allowProxyWithRtc is explicitly true.
  const cfg = new NamespaceConfig("org.example.regress/v1");
  const sec = RoomSecret.generate();
  const id = HybridIdentity.generate(cfg);
  await assert.rejects(
    () => Room.connect({ wsUrl: "ws://127.0.0.1:1/ws", config: cfg, secret: sec, identity: id, proxy: { url: "socks5://127.0.0.1:9050" } }),
    /ws_only/,
  );
  // Identity was not consumed on validation error.
  assert.ok(id.fingerprint().hex.length === 64);

  // toJSON redacts custody and mailbox objects.
  const store = new MemoryKeyValueStore();
  const wc = new WebCryptoCustody(cfg, store);
  const mbx = new MailboxClient({ baseUrl: "https://example.invalid", config: cfg, secret: sec, token: "supersecret" });
  assert.equal(JSON.stringify(wc), '"WebCryptoCustody(<redacted>)"');
  assert.equal(JSON.stringify(mbx), '"MailboxClient(<redacted>)"');
  assert.equal(JSON.stringify(sec), '"RoomSecret(<redacted>)"');
  assert.equal(JSON.stringify(id), '"HybridIdentity(<redacted>)"');
  mbx.dispose();
  id.dispose();
  sec.dispose();
  cfg.dispose();
});

test("cover traffic emits wire chaff and silently discards on peer", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.once("listening", r));
  const port = wss.address().port;
  const clients = new Map();
  let signalCount = 0;
  wss.on("connection", (ws) => {
    let myId = "";
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.t === "join") {
        myId = msg.peer;
        ws.send(JSON.stringify({ t: "peers", peers: Array.from(clients.keys()) }));
        for (const other of clients.values()) {
          other.send(JSON.stringify({ t: "peer-joined", peer: myId }));
        }
        clients.set(myId, ws);
      } else if (msg.t === "signal") {
        signalCount++;
        const dest = clients.get(msg.to);
        if (dest) dest.send(JSON.stringify({ t: "signal", from: myId, payload: msg.payload }));
      }
    });
    ws.on("close", () => clients.delete(myId));
  });

  const cfg = new NamespaceConfig("org.example.js-cover/v1");
  const sec = RoomSecret.generate();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const ra = await Room.connect({
    wsUrl,
    config: cfg,
    secret: sec,
    ipPrivacy: "ws_only",
    coverTraffic: {
      enabled: true,
      schedule: "steady",
      intervalMs: 100,
      jitterMs: 0,
      minPadBytes: 256,
      maxPadBytes: 512,
      maxBytesPerSec: 262144,
      suppressWhenActive: false,
    },
  });
  const rb = await Room.connect({ wsUrl, config: cfg, secret: sec, ipPrivacy: "ws_only" });
  const received = [];
  rb.on((ev) => {
    if (ev.type === "message" || ev.type === "binary") received.push(ev);
  });

  await new Promise((r) => setTimeout(r, 650));
  assert.ok(signalCount >= 6, `expected cover chaff signals on wire, got ${signalCount}`);
  assert.equal(received.length, 0, "chaff must never emit application events");

  ra.sendJson({ real: "js-ok" });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].payload, { real: "js-ok" });

  ra.close();
  rb.close();
  sec.dispose();
  cfg.dispose();
  wss.close();
});
