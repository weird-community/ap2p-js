import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocketServer } from "ws";
import {
  initWasm,
  CAP_ALL,
  CAP_ROOM,
  HybridIdentity,
  MailboxClient,
  NamespaceConfig,
  PrivateBundle,
  RevocationStore,
  Room,
  RoomSecret,
  Session,
  pairingSafetyNumber,
  verifyDelegationCert,
  verifyRevocationTombstone,
} from "../dist/index.js";

test.before(async () => {
  await initWasm();
});

test("live loopback room and mailbox device delegation and revocation", async () => {
  const peers = new Map();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  const wsPort = wss.address().port;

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
        ws.close();
      }
    });
    ws.on("close", () => {
      if (myId) peers.delete(myId);
    });
  });

  const mbxItems = new Map();
  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/mailbox-credentials") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: "test-tok", ttl: 3600 }));
      return;
    }
    const m = url.pathname.match(/^\/mailbox\/v1\/rooms\/([^/]+)\/messages$/);
    if (m) {
      const roomId = decodeURIComponent(m[1]);
      if (req.method === "POST") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const list = mbxItems.get(roomId) ?? [];
          const seq = String(list.length + 1);
          list.push({ seq, payload: Buffer.concat(chunks).toString("base64") });
          mbxItems.set(roomId, list);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ seq }));
        });
        return;
      }
      if (req.method === "GET") {
        const list = mbxItems.get(roomId) ?? [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ messages: list, oldest_seq: list[0]?.seq ?? null }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const httpPort = httpServer.address().port;

  const cfg = new NamespaceConfig("acme.delegation-live/v1");
  const secret = RoomSecret.fromBytes(new Uint8Array(32).fill(0x42));
  const nowS = Math.floor(Date.now() / 1000);

  const root = HybridIdentity.generate(cfg);
  const rootFp = root.fingerprint();
  const dev = HybridIdentity.generate(cfg);
  const devFp = dev.fingerprint();
  let devDel, rRoot, rDev, rObs, rTofu, mbxTx, mbxRx;
  const sharedRev = new RevocationStore();
  const tofuRev = new RevocationStore();
  const mbxRev = new RevocationStore();
  try {
  const req = dev.createDeviceLinkRequest(cfg, "laptop");
  assert.equal(pairingSafetyNumber(cfg, root.edPub(), root.mldsaPub(), req).length, 12);
  const cert = root.issueDelegationCert(cfg, req, 1, nowS - 5, nowS + 3600, CAP_ALL);
  assert.ok(verifyDelegationCert(cfg, cert, CAP_ROOM, { nowUnixS: nowS }));
  devDel = dev.withDelegation(cfg, cert);
  mbxRev.pinRoot(rootFp.hex);

  const wsUrl = `ws://127.0.0.1:${wsPort}/ws`;
  rRoot = await Room.connect({ wsUrl, config: cfg, secret, identity: root, ipPrivacy: "ws_only" });
  rDev = await Room.connect({ wsUrl, config: cfg, secret, identity: devDel, ipPrivacy: "ws_only" });
  rObs = await Room.connect({
    wsUrl,
    config: cfg,
    secret,
    ipPrivacy: "ws_only",
    revocations: sharedRev,
    pinnedRoots: [rootFp.hex],
  });
  rTofu = await Room.connect({
    wsUrl,
    config: cfg,
    secret,
    ipPrivacy: "ws_only",
    revocations: tofuRev,
  });

  const rootPid = rRoot.peerId;
  const obsPid = rObs.peerId;
  const tofuPid = rTofu.peerId;
  const devPid = rDev.peerId;
  let verifiedDel = false;
  let obsVerifiedRoot = false;
  let tofuVerified = false;
  let tofuVerifiedRoot = false;
  let rootVerifiedObs = false;
  let rootVerifiedTofu = false;
  let tofuRevoked = false;
  let sawRevoked = false;
  let sawLeft = false;
  let doneResolve;
  const donePromise = new Promise((resolve) => {
    doneResolve = resolve;
  });

  const maybeReady = () => {
    if (
      verifiedDel &&
      obsVerifiedRoot &&
      tofuVerified &&
      tofuVerifiedRoot &&
      rootVerifiedObs &&
      rootVerifiedTofu
    ) {
      doneResolve();
    }
  };

  rRoot.on((ev) => {
    if (ev.type === "peer_verified") {
      if (ev.peerId === obsPid) rootVerifiedObs = true;
      if (ev.peerId === tofuPid) rootVerifiedTofu = true;
      maybeReady();
    }
  });
  rObs.on((ev) => {
    if (ev.type === "peer_verified" && ev.peerId === devPid) {
      assert.equal(ev.identity?.hex, rootFp.hex);
      assert.equal(ev.delegation?.device.hex, devFp.hex);
      assert.equal(ev.delegation?.device_label, "laptop");
      verifiedDel = true;
      maybeReady();
    } else if (ev.type === "peer_verified" && ev.peerId === rootPid) {
      obsVerifiedRoot = true;
      maybeReady();
    } else if (ev.type === "identity_revoked" && ev.root.hex === rootFp.hex) {
      sawRevoked = true;
      if (sawRevoked && sawLeft && tofuRevoked) doneResolve();
    } else if (ev.type === "peer_left" && ev.peerId === devPid) {
      sawLeft = true;
      if (sawRevoked && sawLeft && tofuRevoked) doneResolve();
    }
  });
  rTofu.on((ev) => {
    if (ev.type === "peer_verified" && ev.peerId === devPid) {
      tofuVerified = true;
      maybeReady();
    } else if (ev.type === "peer_verified" && ev.peerId === rootPid) {
      tofuVerifiedRoot = true;
      maybeReady();
    } else if (ev.type === "identity_revoked" && ev.root.hex === rootFp.hex) {
      tofuRevoked = true;
      if (sawRevoked && sawLeft && tofuRevoked) doneResolve();
    }
  });
  if (rObs.peerDelegation(devPid)?.device_label === "laptop") verifiedDel = true;
  if (rObs.verifiedPeers().includes(rootPid)) obsVerifiedRoot = true;
  if (rTofu.verifiedPeers().includes(devPid)) tofuVerified = true;
  if (rTofu.verifiedPeers().includes(rootPid)) tofuVerifiedRoot = true;
  if (rRoot.verifiedPeers().includes(obsPid)) rootVerifiedObs = true;
  if (rRoot.verifiedPeers().includes(tofuPid)) rootVerifiedTofu = true;
  maybeReady();

  await Promise.race([
    donePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for peer_verified")), 5000)),
  ]);
  assert.ok(verifiedDel && tofuVerified);
  assert.equal(rObs.peerDelegation(devPid)?.device_label, "laptop");

  const tomb = root.issueRevocationTombstone(cfg, 1, nowS, 1, {
    revokedDeviceHex: devFp.hex,
    revokedSerial: 1,
  });
  assert.deepEqual(verifyRevocationTombstone(cfg, tomb), rootFp);

  const evictedPromise = new Promise((resolve) => {
    doneResolve = resolve;
  });
  rRoot.sendRevocation(tomb);
  await Promise.race([
    evictedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for eviction")), 5000)),
  ]);
  assert.ok(sawRevoked && sawLeft && tofuRevoked);
  assert.equal(sharedRev.isCertRevoked(cfg, cert), true);
  assert.equal(tofuRev.isCertRevoked(cfg, cert), true);

  // Mailbox revocation deposit/poll auto-ingest + live Room eviction via shared store.
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  mbxTx = new MailboxClient({ baseUrl, config: cfg, secret, rotation: { mode: "static" } });
  mbxRx = new MailboxClient({
    baseUrl,
    config: cfg,
    secret,
    rotation: { mode: "static" },
    revocations: mbxRev,
  });
  let dev2, dev2Del, rDev2, rMbxObs, anaB, bobB, anaSess;
  try {
    dev2 = HybridIdentity.generate(cfg);
    const dev2Fp = dev2.fingerprint();
    const req2 = dev2.createDeviceLinkRequest(cfg, "tablet");
    const cert2 = root.issueDelegationCert(cfg, req2, 2, nowS - 5, nowS + 3600, CAP_ALL);
    dev2Del = dev2.withDelegation(cfg, cert2);
    rDev2 = await Room.connect({ wsUrl, config: cfg, secret, identity: dev2Del, ipPrivacy: "ws_only" });
    rMbxObs = await Room.connect({ wsUrl, config: cfg, secret, ipPrivacy: "ws_only", revocations: mbxRev });
    const dev2Pid = rDev2.peerId;
    let d2VerifiedResolve;
    const d2Verified = new Promise((resolve) => {
      d2VerifiedResolve = resolve;
    });
    let d2LeftResolve;
    const d2Left = new Promise((resolve) => {
      d2LeftResolve = resolve;
    });
    rMbxObs.on((ev) => {
      if (ev.type === "peer_verified" && ev.peerId === dev2Pid) d2VerifiedResolve();
      else if (ev.type === "peer_left" && ev.peerId === dev2Pid) d2LeftResolve();
    });
    if (rMbxObs.verifiedPeers().includes(dev2Pid)) {
      d2VerifiedResolve();
    }
    await Promise.race([
      d2Verified,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for dev2 verify")), 5000)),
    ]);

    const tomb2 = root.issueRevocationTombstone(cfg, 2, nowS, 1, {
      revokedDeviceHex: dev2Fp.hex,
      revokedSerial: 2,
    });
    await mbxTx.depositRevocation(tomb);
    await mbxTx.depositRevocation(tomb2);
    const polled = await mbxRx.poll();
    assert.ok(polled.some((m) => m && m.kind === "revoke"));
    assert.equal(mbxRev.isCertRevoked(cfg, cert), true);
    assert.equal(mbxRev.isCertRevoked(cfg, cert2), true);
    await Promise.race([
      d2Left,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for mailbox-synced eviction")), 5000)),
    ]);

    // Session retains bound RevocationStore automatically across seal() calls.
    anaB = PrivateBundle.generate();
    bobB = PrivateBundle.generate();
    const sessRev = new RevocationStore();
    const anaId = anaB.signWithIdentity(dev2Del, cfg);
    anaSess = Session.begin(cfg, anaB, bobB.publicBundle(), "ctx", anaId, {
      nowUnixS: nowS,
      revocations: sessRev,
    });
    assert.ok(anaSess.seal(new Uint8Array([1, 2, 3]), { theirBundle: bobB.publicBundle(), context: "ctx" }, { nowUnixS: nowS }).length > 0);
    sessRev.ingest(cfg, tomb2);
    assert.throws(() =>
      anaSess.seal(new Uint8Array([4, 5, 6]), { theirBundle: bobB.publicBundle(), context: "ctx" }, { nowUnixS: nowS }),
    );
    sessRev.dispose();
  } finally {
    anaSess?.dispose();
    bobB?.dispose();
    anaB?.dispose();
    rMbxObs?.close();
    rDev2?.close();
    dev2Del?.dispose();
    dev2?.dispose();
  }
  } finally {
    mbxTx?.dispose();
    mbxRx?.dispose();
    mbxRev.dispose();
    rTofu?.close();
    rObs?.close();
    rDev?.close();
    rRoot?.close();
    tofuRev.dispose();
    sharedRev.dispose();
    devDel?.dispose();
    dev.dispose();
    root.dispose();
    secret.dispose();
    cfg.dispose();
    for (const c of wss.clients) c.terminate();
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
