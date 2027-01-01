import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initWasm, getWasm, PinClient, PinBlobStore, BlobSender, BlobReceiver } from "../dist/index.js";
import { pinTransferTimeoutMs } from "../dist/pins.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localVecPath = path.resolve(__dirname, "../spec/vectors/blob-merkle.json");
const vecPath = fs.existsSync(localVecPath)
  ? localVecPath
  : path.resolve(__dirname, "../../../spec/vectors/blob-merkle.json");

function fromHex(h) {
  return new Uint8Array(Buffer.from(h, "hex"));
}
function toHex(b) {
  return Buffer.from(b).toString("hex");
}

function startFakePinServer(expectedToken) {
  const cars = new Map();
  const blocks = new Map();
  let corruptNextGet = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url === "/pin-credentials") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token: expectedToken, ttl: 3600 }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "POST" && req.url === "/pins/v1/car") {
        const key = "root";
        cars.set(key, body);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/pins/v1/car/")) {
        let data = cars.get("root");
        if (!data) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (corruptNextGet) {
          corruptNextGet = false;
          data = Buffer.from(data);
          data[data.length - 1] ^= 0xff;
        }
        res.writeHead(200, { "Content-Type": "application/vnd.ipld.car" });
        res.end(data);
        return;
      }
      if (req.method === "PUT" && req.url?.startsWith("/pins/v1/blocks/")) {
        const cid = req.url.slice("/pins/v1/blocks/".length);
        blocks.set(cid, body);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/pins/v1/blocks/")) {
        const cid = req.url.slice("/pins/v1/blocks/".length);
        const data = blocks.get(cid);
        if (!data) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(data);
        return;
      }
      if (req.method === "HEAD" && req.url?.startsWith("/pins/v1/blocks/")) {
        const cid = req.url.slice("/pins/v1/blocks/".length);
        res.writeHead(blocks.has(cid) ? 200 : 404);
        res.end();
        return;
      }
      if (req.method === "DELETE" && req.url?.startsWith("/pins/v1/pins/")) {
        cars.delete("root");
        res.writeHead(200);
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        corruptNext() { corruptNextGet = true; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("blob-merkle golden vectors match byte-for-byte via WASM", async () => {
  await initWasm();
  const w = getWasm();
  const v = JSON.parse(fs.readFileSync(vecPath, "utf8"));
  const pt = fromHex(v.plaintext_hex);
  const packed = w.pack_encrypted_blob_to_car(pt, v.key_b64url, v.chunk_size);
  const desc = JSON.parse(packed.descriptor_json);
  assert.deepEqual(desc, v.descriptor);
  assert.equal(packed.car_bytes.byteLength, v.car_len);
  const round = w.unpack_and_decrypt_car(packed.car_bytes, packed.descriptor_json, 64 * 1024 * 1024);
  assert.deepEqual(round, pt);
  assert.equal(w.verify_blob_plaintext(packed.descriptor_json, pt), true);
  assert.equal(w.verify_blob_plaintext(packed.descriptor_json, new Uint8Array(pt.length)), false);

  const sampleCid = w.cidv1_raw_from_bytes(new TextEncoder().encode("ap2p-merkle-vector"));
  assert.equal(toHex(sampleCid), v.sample_raw_cid_hex);
  assert.equal(w.cidv1_to_base32(sampleCid), v.sample_raw_cid_base32);
  assert.deepEqual(w.cidv1_from_base32(v.sample_raw_cid_base32), sampleCid);

  const ct1 = new Uint8Array(Buffer.from(v.chunk_1_ct_b64, "base64"));
  const proof1 = fromHex(v.chunk_1_proof_hex);
  const root = new Uint8Array(Buffer.from(v.merkle_root_b64url, "base64url"));
  assert.equal(w.verify_blob_merkle_proof(ct1, proof1, root), true);
  assert.equal(w.verify_blob_merkle_proof(new Uint8Array([1, 2, 3]), proof1, root), false);

  const dec = JSON.parse(w.decode_ap2f_frame(fromHex(v.ap2f_sample_hex)));
  assert.equal(dec.kind, 3);
  assert.equal(dec.index, 1);
  assert.equal(dec.total, 3);
  assert.equal(dec.target_peer, "0f1e2d3c4b5a69788796a5b4c3d2e1f0");
});

test("PinClient multi-endpoint failover, PinBlobStore, and AP2F resume", async () => {
  await initWasm();
  const s1 = await startFakePinServer("tok-1");
  const s2 = await startFakePinServer("tok-2");
  try {
    const client = new PinClient({
      endpoints: [{ baseUrl: s1.url }, { baseUrl: s2.url }],
    });
    const data = new Uint8Array(20_000);
    for (let i = 0; i < data.length; i++) data[i] = (i * 19 + 5) & 0xff;
    const desc = await client.putBlob(data, 4096);
    assert.ok(desc.cid.startsWith("bafkrei"));
    s1.corruptNext();
    const got = await client.getBlob(desc);
    assert.deepEqual(got, data);

    const cid = await client.putBlock(new TextEncoder().encode("blk"));
    assert.equal(await client.hasBlock(cid), true);
    assert.deepEqual(await client.getBlock(cid), new TextEncoder().encode("blk"));

    const store = new PinBlobStore(client, 4096);
    const snap = new Uint8Array(70_000).fill(0x5a);
    const sd = await store.put(snap);
    assert.deepEqual(await store.get(sd), snap);
    await client.deletePin(desc.cid);

    assert.throws(() => new PinClient({ baseUrl: "http://abc.onion" }));

    // AP2F live transfer + resume + injection rejection
    const alice = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const bob = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mallory = "cccccccccccccccccccccccccccccccc";
    const sender = new BlobSender(bob, data, 4096, 3);
    const receiver = new BlobReceiver(bob);
    const offer = sender.offerFrame();
    const r0 = receiver.handleFrame(alice, offer);
    assert.equal(r0.replies.length, 1);
    const win = sender.handleFrame(bob, r0.replies[0]);
    assert.equal(win.length, 3);

    const forged = win[0].slice();
    forged[forged.length - 1] ^= 1;
    assert.equal(receiver.handleFrame(alice, forged).replies.length, 0);
    assert.equal(receiver.handleFrame(mallory, win[0]).replies.length, 0);

    receiver.handleFrame(alice, win[0]);
    const resume = receiver.resumeRequest(sender.transferIdHex);
    const q = [...sender.handleFrame(bob, resume)];
    let doneId = null;
    while (q.length > 0) {
      const f = q.shift();
      const rr = receiver.handleFrame(alice, f);
      if (rr.completedTransferId) doneId = rr.completedTransferId;
      for (const a of rr.replies) q.push(...sender.handleFrame(bob, a));
    }
    assert.equal(doneId, sender.transferIdHex);
    const received = receiver.takeCompleted(sender.transferIdHex);
    assert.deepEqual(received, data);
    assert.equal(getWasm().verify_blob_plaintext(JSON.stringify(sender.descriptor), received), true);

    // Forged Ack(total) + RangeRequest(0, total) stays bounded by window.
    const sw = new BlobSender(bob, data, 4096, 3);
    const total = Math.ceil(data.byteLength / 4096);
    const fakeAckBody = new Uint8Array(4);
    new DataView(fakeAckBody.buffer).setUint32(0, total, false);
    const fakeAck = getWasm().encode_ap2f_frame(0x04, sw.transferId, total, total, alice, fakeAckBody);
    assert.equal(sw.handleFrame(bob, fakeAck).length, 0);
    const rrBody = new Uint8Array(8);
    new DataView(rrBody.buffer).setUint32(4, total, false);
    const rrFrame = getWasm().encode_ap2f_frame(0x02, sw.transferId, 0, total, alice, rrBody);
    assert.equal(sw.handleFrame(bob, rrFrame).length, 3);

    // Hostile Offers ("[]", "null") and untargeted frames drop without throwing.
    for (const bad of ["[]", "null"]) {
      const f = getWasm().encode_ap2f_frame(0x01, new Uint8Array(16).fill(0x77), 0, 1, bob, new TextEncoder().encode(bad));
      assert.equal(receiver.handleFrame(alice, f).replies.length, 0);
    }
    const untargeted = getWasm().encode_ap2f_frame(0x01, new Uint8Array(16).fill(0x66), 0, 1, undefined, new TextEncoder().encode("{}"));
    assert.equal(receiver.handleFrame(alice, untargeted).replies.length, 0);
  } finally {
    await s1.close();
    await s2.close();
  }
});

test("pinTransferTimeoutMs scales by 64 KiB/s floor", () => {
  assert.equal(pinTransferTimeoutMs(0), 45_000);
  assert.equal(pinTransferTimeoutMs(1), 45_000);
  assert.equal(pinTransferTimeoutMs(-1), 45_000);
  assert.equal(pinTransferTimeoutMs(30 * 65_536), 45_000);
  assert.equal(pinTransferTimeoutMs(30 * 65_536 + 1), 46_000);
  assert.equal(pinTransferTimeoutMs(32 * 1024 * 1024), 527_000);
  assert.equal(pinTransferTimeoutMs(64 * 1024 * 1024), 1_039_000);
});
