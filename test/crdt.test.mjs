import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import * as Automerge from "@automerge/automerge";
import {
  initWasm,
  NamespaceConfig,
  RoomSecret,
  Room,
  MailboxClient,
  isAp2cFrame,
  encodeAp2cFrame,
  decodeAp2cFrame,
  encodeSegmentBody,
  decodeSegmentBody,
  YjsProvider,
  AutomergeProvider,
} from "../dist/index.js";

test.before(async () => {
  await initWasm();
});

function startRelayServer() {
  const rooms = new Map();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws" });
  wss.on("connection", (ws) => {
    let roomId = null;
    let peerId = null;
    ws.on("message", (buf) => {
      const msg = JSON.parse(buf.toString("utf8"));
      if (msg.t === "join") {
        roomId = msg.room;
        peerId = msg.peer;
        if (!rooms.has(roomId)) rooms.set(roomId, new Map());
        const r = rooms.get(roomId);
        ws.send(JSON.stringify({ t: "peers", peers: Array.from(r.keys()) }));
        for (const other of r.values()) {
          other.send(JSON.stringify({ t: "peer-joined", peer: peerId }));
        }
        r.set(peerId, ws);
      } else if (msg.t === "signal" && roomId && peerId) {
        const target = rooms.get(roomId)?.get(msg.to);
        if (target) {
          target.send(JSON.stringify({ t: "signal", from: peerId, payload: msg.payload }));
        }
      } else if (msg.t === "leave" && roomId && peerId) {
        const r = rooms.get(roomId);
        if (r) {
          r.delete(peerId);
          for (const other of r.values()) {
            other.send(JSON.stringify({ t: "peer-left", peer: peerId }));
          }
        }
      }
    });
    ws.on("close", () => {
      if (roomId && peerId) {
        const r = rooms.get(roomId);
        if (r && r.get(peerId) === ws) {
          r.delete(peerId);
          for (const other of r.values()) {
            other.send(JSON.stringify({ t: "peer-left", peer: peerId }));
          }
        }
      }
    });
  });
  return new Promise((resolve) => {
    wss.once("listening", () => {
      const addr = wss.address();
      resolve({
        wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
        close: () => new Promise((res) => wss.close(() => res())),
      });
    });
  });
}

function startMailboxServer() {
  const rooms = new Map();
  let nextSeq = 1n;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/mailbox-credentials") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "test-tok", ttl: 3600 }));
      return;
    }
    const m = u.pathname.match(/^\/mailbox\/v1\/rooms\/([^/]+)\/messages$/);
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const roomId = decodeURIComponent(m[1]);
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const seq = nextSeq++;
        if (!rooms.has(roomId)) rooms.set(roomId, []);
        rooms.get(roomId).push({ seq: seq.toString(), payload: body.toString("base64") });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ seq: seq.toString(), deduped: false }));
      });
      return;
    }
    if (req.method === "GET") {
      const after = BigInt(u.searchParams.get("after") ?? "0");
      const all = rooms.get(roomId) ?? [];
      const msgs = all.filter((item) => BigInt(item.seq) > after);
      const oldest = all.length > 0 ? all[0].seq : "0";
      const latest = all.length > 0 ? all[all.length - 1].seq : "0";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ messages: msgs, has_more: false, oldest_seq: oldest, latest_seq: latest }));
      return;
    }
    res.writeHead(405);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

async function waitFor(pred, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

class MemoryBlobStore {
  constructor() {
    this.map = new Map();
    this.puts = 0;
    this.gets = 0;
  }
  async put(data) {
    this.puts++;
    const hash = crypto.createHash("sha256").update(data).digest("hex");
    const cid = `bafk-${hash.slice(0, 16)}`;
    this.map.set(cid, data.slice());
    return {
      v: 1,
      cid,
      key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      size: data.byteLength,
      merkle_root: crypto.createHash("sha256").update(data).digest("base64url"),
      chunk_size: 16384,
    };
  }
  async get(desc) {
    this.gets++;
    const found = this.map.get(desc.cid);
    if (!found) throw new Error(`missing blob ${desc.cid}`);
    return found.slice();
  }
}

test("AP2C v1 golden vector, validation, and segment round-trip", () => {
  const goldenHex = "41503243010102010005646f632d3100112233445566778899aabbccddeeffdeadbeef";
  const encoded = encodeAp2cFrame({
    engine: "yjs",
    kind: "sync_step2",
    docId: "doc-1",
    targetPeer: "00112233445566778899aabbccddeeff",
    body: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
  });
  assert.equal(Buffer.from(encoded).toString("hex"), goldenHex);
  assert.equal(isAp2cFrame(encoded), true);
  assert.equal(isAp2cFrame(new Uint8Array([1, 2, 3, 4])), false);

  const decoded = decodeAp2cFrame(encoded);
  assert.ok(decoded);
  assert.equal(decoded.engine, "yjs");
  assert.equal(decoded.kind, "sync_step2");
  assert.equal(decoded.docId, "doc-1");
  assert.equal(decoded.targetPeer, "00112233445566778899aabbccddeeff");
  assert.deepEqual(Array.from(decoded.body), [0xde, 0xad, 0xbe, 0xef]);

  // Malformed cases drop to null
  const badVer = encoded.slice();
  badVer[4] = 2;
  assert.equal(decodeAp2cFrame(badVer), null);
  const badEngine = encoded.slice();
  badEngine[5] = 0x99;
  assert.equal(decodeAp2cFrame(badEngine), null);
  const truncatedTarget = encoded.subarray(0, 20);
  assert.equal(decodeAp2cFrame(truncatedTarget), null);

  // Segment codec
  const segBody = encodeSegmentBody({
    snapId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    segIndex: 1,
    segTotal: 3,
    data: new Uint8Array([9, 10]),
  });
  const seg = decodeSegmentBody(segBody, 16);
  assert.ok(seg);
  assert.equal(seg.segIndex, 1);
  assert.equal(seg.segTotal, 3);
  assert.deepEqual(Array.from(seg.data), [9, 10]);
  assert.equal(decodeSegmentBody(segBody.subarray(0, 5)), null);
});

test("Yjs 3-peer live sync, awareness cleanup, doc multiplexing, and user binary coexistence", async () => {
  const relay = await startRelayServer();
  const cfg = new NamespaceConfig("org.example.crdt.yjs/v1");
  const secret = RoomSecret.generate();
  const r1 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });
  const r2 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });
  const r3 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });
  const userBins = [];
  r2.on((ev) => {
    if (ev.type === "binary" && !isAp2cFrame(ev.data)) userBins.push(ev.data);
  });

  const d1 = new Y.Doc();
  const d2 = new Y.Doc();
  const d3 = new Y.Doc();
  const a1 = new awarenessProtocol.Awareness(d1);
  const a2 = new awarenessProtocol.Awareness(d2);
  const a3 = new awarenessProtocol.Awareness(d3);
  const other1 = new Y.Doc();
  const other2 = new Y.Doc();

  const p1 = new YjsProvider({ doc: d1, Y, room: r1, docId: "notes", awareness: a1, awarenessProtocol });
  const p2 = new YjsProvider({ doc: d2, Y, room: r2, docId: "notes", awareness: a2, awarenessProtocol });
  const p3 = new YjsProvider({ doc: d3, Y, room: r3, docId: "notes", awareness: a3, awarenessProtocol });
  const o1 = new YjsProvider({ doc: other1, Y, room: r1, docId: "meta" });
  const o2 = new YjsProvider({ doc: other2, Y, room: r2, docId: "meta" });

  try {
    await waitFor(
      () => r1.verifiedPeers().length === 2 && r2.verifiedPeers().length === 2 && r3.verifiedPeers().length === 2,
      5000,
      "3-peer verification",
    );
    d1.getText("body").insert(0, "hello ");
    d2.getText("body").insert(0, "world ");
    other1.getMap("m").set("title", "multiplexed");
    a1.setLocalStateField("user", { name: "alice" });
    r1.sendBinary(new Uint8Array([0x01, 0x02, 0x03]));

    await waitFor(() => {
      const s1 = d1.getText("body").toString();
      const s2 = d2.getText("body").toString();
      const s3 = d3.getText("body").toString();
      return s1 === s2 && s2 === s3 && s1.includes("hello ") && s1.includes("world ");
    }, 5000, "3-peer Yjs convergence");
    await waitFor(() => other2.getMap("m").get("title") === "multiplexed", 5000, "multiplexed doc");
    await waitFor(() => a2.getStates().get(a1.clientID)?.user?.name === "alice", 5000, "awareness sync");
    await waitFor(() => userBins.length === 1, 5000, "non-AP2C binary passthrough");
    assert.deepEqual(Array.from(userBins[0]), [0x01, 0x02, 0x03]);

    // Closing r1 removes alice's awareness entry on r2
    p1.close();
    o1.close();
    r1.close();
    await waitFor(() => !a2.getStates().has(a1.clientID), 5000, "peer_left awareness cleanup");
  } finally {
    p1.close(); p2.close(); p3.close(); o1.close(); o2.close();
    r1.close(); r2.close(); r3.close();
    a1.destroy(); a2.destroy(); a3.destroy();
    secret.dispose(); cfg.dispose();
    await relay.close();
  }
});

test("Yjs offline catch-up via MailboxClient plus >64KiB blob offload and segmented fallback", async () => {
  const mbxSrv = await startMailboxServer();
  const cfg = new NamespaceConfig("org.example.crdt.yjs-mbx/v1");
  const secret = RoomSecret.generate();
  const blobStore = new MemoryBlobStore();

  // Offline inline sync
  const m1 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret });
  const m2 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret });
  const d1 = new Y.Doc();
  const d2 = new Y.Doc();
  const p1 = new YjsProvider({ doc: d1, Y, mailbox: m1, docId: "offline", batchIntervalMs: 5000 });
  const p2 = new YjsProvider({ doc: d2, Y, mailbox: m2, docId: "offline", batchIntervalMs: 5000 });
  try {
    d1.getMap("k").set("a", 1);
    await p1.flushMailbox();
    const applied2 = await p2.syncMailbox();
    assert.equal(applied2, 1);
    assert.equal(d2.getMap("k").get("a"), 1);

    d2.getMap("k").set("b", 2);
    await p2.flushMailbox();
    const applied1 = await p1.syncMailbox();
    assert.equal(applied1, 1);
    assert.equal(d1.getMap("k").get("b"), 2);
  } finally {
    p1.close(); p2.close(); m1.dispose(); m2.dispose();
  }

  // >64 KiB snapshot offload via BlobStoreAdapter (0x13)
  const secret2 = RoomSecret.generate();
  const mb1 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret: secret2 });
  const mb2 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret: secret2 });
  const big1 = new Y.Doc();
  const big2 = new Y.Doc();
  const bp1 = new YjsProvider({ doc: big1, Y, mailbox: mb1, docId: "big-blob", blobStore, batchIntervalMs: 5000 });
  const bp2 = new YjsProvider({ doc: big2, Y, mailbox: mb2, docId: "big-blob", blobStore, batchIntervalMs: 5000 });
  const bigText = "X".repeat(72_000);
  try {
    big1.getText("t").insert(0, bigText);
    await bp1.flushMailbox();
    assert.equal(blobStore.puts, 1);
    const n = await bp2.syncMailbox();
    assert.equal(n, 1);
    assert.equal(blobStore.gets, 1);
    assert.equal(big2.getText("t").toString().length, 72_000);
  } finally {
    bp1.close(); bp2.close(); mb1.dispose(); mb2.dispose(); secret2.dispose();
  }

  // >64 KiB segmented mailbox fallback (0x12, no blobStore)
  const secret3 = RoomSecret.generate();
  const ms1 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret: secret3 });
  const ms2 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret: secret3 });
  const seg1 = new Y.Doc();
  const seg2 = new Y.Doc();
  const sp1 = new YjsProvider({ doc: seg1, Y, mailbox: ms1, docId: "big-seg", batchIntervalMs: 5000, maxInlineBytes: 40_000 });
  const sp2 = new YjsProvider({ doc: seg2, Y, mailbox: ms2, docId: "big-seg", batchIntervalMs: 5000, maxInlineBytes: 40_000 });
  try {
    seg1.getText("t").insert(0, "Z".repeat(75_000));
    await sp1.flushMailbox();
    const n = await sp2.syncMailbox();
    assert.equal(n, 1);
    assert.equal(seg2.getText("t").toString().length, 75_000);
  } finally {
    sp1.close(); sp2.close(); ms1.dispose(); ms2.dispose(); secret3.dispose();
  }

  secret.dispose();
  cfg.dispose();
  await mbxSrv.close();
});

test("Automerge live Room sync, awareness, and offline MailboxClient catch-up", async () => {
  const relay = await startRelayServer();
  const mbxSrv = await startMailboxServer();
  const cfg = new NamespaceConfig("org.example.crdt.am/v1");
  const secret = RoomSecret.generate();
  const r1 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });
  const r2 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });

  const p1 = new AutomergeProvider({ Automerge, doc: Automerge.init(), room: r1, docId: "board" });
  const p2 = new AutomergeProvider({ Automerge, doc: Automerge.init(), room: r2, docId: "board" });
  try {
    await waitFor(() => r1.verifiedPeers().length === 1 && r2.verifiedPeers().length === 1, 5000, "AM verify");
    p1.change((d) => { d.alpha = "one"; });
    p2.change((d) => { d.beta = "two"; });
    p1.setAwareness({ cursor: 4 });
    await waitFor(
      () => p1.doc.alpha === "one" && p1.doc.beta === "two" && p2.doc.alpha === "one" && p2.doc.beta === "two",
      5000,
      "AM live convergence",
    );
    await waitFor(() => p2.getRemoteAwareness().get(r1.peerId)?.cursor === 4, 5000, "AM awareness");
  } finally {
    p1.close(); p2.close(); r1.close(); r2.close();
  }

  // Offline Automerge mailbox catch-up
  const secret2 = RoomSecret.generate();
  const m1 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret: secret2 });
  const m2 = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret: secret2 });
  const o1 = new AutomergeProvider({ Automerge, doc: Automerge.init(), mailbox: m1, docId: "board-off", batchIntervalMs: 5000 });
  const o2 = new AutomergeProvider({ Automerge, doc: Automerge.init(), mailbox: m2, docId: "board-off", batchIntervalMs: 5000 });
  try {
    o1.change((d) => { d.note = "offline-a"; });
    await o1.flushMailbox();
    assert.equal(await o2.syncMailbox(), 1);
    assert.equal(o2.doc.note, "offline-a");
    o2.change((d) => { d.reply = "offline-b"; });
    await o2.flushMailbox();
    assert.equal(await o1.syncMailbox(), 1);
    assert.equal(o1.doc.reply, "offline-b");
  } finally {
    o1.close(); o2.close(); m1.dispose(); m2.dispose(); secret2.dispose();
  }

  secret.dispose();
  cfg.dispose();
  await relay.close();
  await mbxSrv.close();
});

test("Yjs rejects malformed mailbox frames, strips wire blob URLs, and binds awareness clientIDs", async () => {
  const relay = await startRelayServer();
  const mbxSrv = await startMailboxServer();
  const cfg = new NamespaceConfig("org.example.crdt.harden/v1");
  const secret = RoomSecret.generate();

  // 1) Malformed delta + tampered blob + wire URL stripping do not drop valid messages
  const seenUrls = [];
  const store = {
    async put(data) {
      const hash = crypto.createHash("sha256").update(data).digest("hex");
      const cid = `bafk-${hash.slice(0, 16)}`;
      this.data = data.slice();
      return {
        v: 1, cid, key: "k", size: data.byteLength,
        merkle_root: crypto.createHash("sha256").update(data).digest("base64url"),
        chunk_size: 16384,
      };
    },
    async get(desc) {
      seenUrls.push(desc.url);
      if (desc.cid === "bafk-tampered") return new Uint8Array([1, 2, 3, 4]);
      throw new Error("missing");
    },
  };
  const mSend = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret });
  const mRecv = new MailboxClient({ baseUrl: mbxSrv.baseUrl, config: cfg, secret });
  await mSend.depositBinary(encodeAp2cFrame({
    engine: "yjs", kind: "mailbox_delta", docId: "res", body: new Uint8Array([0xff, 0xff]),
  }));
  await mSend.depositBinary(encodeAp2cFrame({
    engine: "yjs", kind: "mailbox_snapshot_blob_ref", docId: "res",
    body: new TextEncoder().encode(JSON.stringify({
      v: 1, cid: "bafk-tampered", key: "k", size: 4,
      merkle_root: "invalid", chunk_size: 16384, url: "https://example.invalid/blob",
    })),
  }));
  const srcDoc = new Y.Doc();
  srcDoc.getMap("m").set("ok", true);
  await mSend.depositBinary(encodeAp2cFrame({
    engine: "yjs", kind: "mailbox_delta", docId: "res", body: Y.encodeStateAsUpdate(srcDoc),
  }));
  const dstDoc = new Y.Doc();
  const prov = new YjsProvider({ doc: dstDoc, Y, mailbox: mRecv, docId: "res", blobStore: store });
  assert.equal(await prov.syncMailbox(), 1);
  assert.equal(dstDoc.getMap("m").get("ok"), true);
  assert.equal(seenUrls.length, 1);
  assert.equal(seenUrls[0], undefined);
  prov.close(); mSend.dispose(); mRecv.dispose();

  // 2) Awareness clientID ownership blocks spoofing local clientID
  const r1 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });
  const r2 = await Room.connect({ wsUrl: relay.wsUrl, config: cfg, secret, ipPrivacy: "ws_only" });
  const d1 = new Y.Doc();
  const d2 = new Y.Doc();
  const a1 = new awarenessProtocol.Awareness(d1);
  const a2 = new awarenessProtocol.Awareness(d2);
  const p1 = new YjsProvider({ doc: d1, Y, room: r1, docId: "aw-bind", awareness: a1, awarenessProtocol });
  const p2 = new YjsProvider({ doc: d2, Y, room: r2, docId: "aw-bind", awareness: a2, awarenessProtocol });
  try {
    await waitFor(() => r1.verifiedPeers().length === 1 && r2.verifiedPeers().length === 1, 5000, "aw verify");
    a1.setLocalStateField("user", { name: "real" });
    await waitFor(() => a2.getStates().get(a1.clientID)?.user?.name === "real", 5000, "initial aw");

    // Craft a spoofed awareness frame claiming a2's own clientID
    const spoofDoc = new Y.Doc();
    spoofDoc.clientID = a2.clientID;
    const spoofAw = new awarenessProtocol.Awareness(spoofDoc);
    spoofAw.setLocalStateField("user", { name: "spoofed" });
    const spoofUpdate = awarenessProtocol.encodeAwarenessUpdate(spoofAw, [a2.clientID]);
    r1.sendBinary(encodeAp2cFrame({ engine: "yjs", kind: "awareness", docId: "aw-bind", body: spoofUpdate }));
    await new Promise((r) => setTimeout(r, 100));
    assert.notEqual(a2.getStates().get(a2.clientID)?.user?.name, "spoofed");
    spoofAw.destroy();
  } finally {
    p1.close(); p2.close(); r1.close(); r2.close();
    a1.destroy(); a2.destroy();
    secret.dispose(); cfg.dispose();
    await relay.close(); await mbxSrv.close();
  }
});
