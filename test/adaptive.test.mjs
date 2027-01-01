import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  initWasm,
  PinClient,
  pinTransferTimeoutMs,
  pinBlockTimeoutMs,
  MailboxClient,
  NamespaceConfig,
  RoomSecret,
} from "../dist/index.js";

function encodeUvarint(n) {
  const out = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return Buffer.from(out);
}

function readUvarint(buf, off) {
  let val = 0;
  let shift = 1;
  while (true) {
    const b = buf[off.i++];
    val += (b & 0x7f) * shift;
    if ((b & 0x80) === 0) return val;
    shift *= 128;
  }
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function b32enc(bytes) {
  let bits = 0;
  let val = 0;
  let out = "b";
  for (const byte of bytes) {
    val = (val << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32dec(s) {
  const raw = s.startsWith("b") ? s.slice(1) : s;
  let bits = 0;
  let val = 0;
  const out = [];
  for (const ch of raw) {
    const idx = B32.indexOf(ch);
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function packCar(rootCid, blocks) {
  const rootBytes = b32dec(rootCid);
  const hdr = Buffer.concat([
    Buffer.from([0xa2, 0x65, 0x72, 0x6f, 0x6f, 0x74, 0x73, 0x81, 0xd8, 42, 0x58, 37, 0x00]),
    rootBytes,
    Buffer.from([0x67, 0x76, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e, 0x01]),
  ]);
  const parts = [encodeUvarint(hdr.length), hdr];
  for (const blk of blocks) {
    const cidBytes = b32dec(blk.cid);
    parts.push(encodeUvarint(cidBytes.length + blk.data.length), cidBytes, blk.data);
  }
  return Buffer.concat(parts);
}

function unpackCar(buf) {
  const off = { i: 0 };
  const hlen = readUvarint(buf, off);
  const hdr = buf.subarray(off.i, off.i + hlen);
  const root = b32enc(hdr.subarray(13, 49));
  off.i += hlen;
  const blocks = [];
  while (off.i < buf.length) {
    const slen = readUvarint(buf, off);
    const cid = b32enc(buf.subarray(off.i, off.i + 36));
    const data = Buffer.from(buf.subarray(off.i + 36, off.i + slen));
    off.i += slen;
    blocks.push({ cid, data });
  }
  return { root, blocks };
}

describe("adaptive pins and mailbox", () => {
  it("scales CAR and block timeouts", () => {
    assert.equal(pinTransferTimeoutMs(0), 45_000);
    assert.equal(pinTransferTimeoutMs(64 * 1024 * 1024), 1_039_000);
    assert.equal(pinBlockTimeoutMs(0), 45_000);
    assert.equal(pinBlockTimeoutMs(65_536), 79_000);
  });

  it("handles fast CAR, chunked cross-mode, 413 fallback, HEAD resume, missing_blocks repair, 409, and Merkle fail-closed", async () => {
    await initWasm();
    const blocks = new Map();
    const pins = new Map();
    let forceCarPost = 0;
    let forceCarGet = 0;
    let forceCommit409 = false;
    let dropMissingOnce = false;
    let tamperCid = "";
    let headProbes = 0;
    let carPosts = 0;
    let carGets = 0;
    let manifestCommits = 0;

    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const u = req.url ?? "/";
        if (req.method === "POST" && u === "/pins/v1/car") {
          carPosts++;
          if (forceCarPost) {
            res.writeHead(forceCarPost, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "car_too_large" }));
            return;
          }
          const { root, blocks: bs } = unpackCar(body);
          for (const b of bs) blocks.set(b.cid, b.data);
          pins.set(root, bs.map((b) => b.cid));
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ cid: root }));
        } else if (req.method === "GET" && u.startsWith("/pins/v1/car/")) {
          carGets++;
          if (forceCarGet) {
            res.writeHead(forceCarGet, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "car_too_large" }));
            return;
          }
          const cid = u.slice("/pins/v1/car/".length);
          const refs = pins.get(cid);
          if (!refs) {
            res.writeHead(404);
            res.end();
            return;
          }
          const car = packCar(cid, refs.map((c) => ({ cid: c, data: blocks.get(c) })));
          res.writeHead(200, { "Content-Type": "application/vnd.ipld.car" });
          res.end(car);
        } else if (req.method === "HEAD" && u.startsWith("/pins/v1/blocks/")) {
          headProbes++;
          const cid = u.slice("/pins/v1/blocks/".length);
          res.writeHead(blocks.has(cid) ? 200 : 404);
          res.end();
        } else if (req.method === "PUT" && u.startsWith("/pins/v1/blocks/")) {
          const cid = u.slice("/pins/v1/blocks/".length);
          blocks.set(cid, body);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ cid }));
        } else if (req.method === "GET" && u.startsWith("/pins/v1/blocks/")) {
          const cid = u.slice("/pins/v1/blocks/".length);
          const d = blocks.get(cid);
          if (!d) {
            res.writeHead(404);
            res.end();
            return;
          }
          const out = Buffer.from(d);
          if (tamperCid && cid === tamperCid) out[out.length - 1] ^= 1;
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(out);
        } else if (req.method === "POST" && u.startsWith("/pins/v1/pins/")) {
          manifestCommits++;
          if (forceCommit409) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "pin_exists" }));
            return;
          }
          const cid = u.slice("/pins/v1/pins/".length);
          const parsed = JSON.parse(body.toString("utf8"));
          if (dropMissingOnce) {
            dropMissingOnce = false;
            blocks.delete(parsed.chunks[0]);
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "missing_blocks", missing: [parsed.chunks[0]] }));
            return;
          }
          const missing = parsed.chunks.filter((c) => !blocks.has(c));
          if (missing.length > 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "missing_blocks", missing }));
            return;
          }
          blocks.set(cid, body);
          pins.set(cid, [cid, ...Array.from(new Set(parsed.chunks))]);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ cid, deduped: false }));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;
    try {
      const client = new PinClient({ baseUrl: `http://127.0.0.1:${port}`, token: "tok" });
      const payload = new Uint8Array(20_000);
      for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

      const dCar = await client.putBlob(payload, 4096);
      assert.deepEqual(await client.getBlob(dCar), payload);
      assert.equal(carPosts, 1);
      assert.equal(carGets, 1);

      const dCh = await client.putBlobChunked(payload, { chunkSize: 4096 });
      assert.deepEqual(await client.getBlob(dCh), payload);
      assert.deepEqual(await client.getBlobChunked(dCar), payload);
      assert.ok(manifestCommits >= 1);

      forceCarPost = 413;
      forceCarGet = 413;
      dropMissingOnce = true;
      const dFb = await client.putBlob(payload, 4096);
      assert.deepEqual(await client.getBlob(dFb), payload);
      assert.ok(headProbes > 0);

      forceCommit409 = true;
      await assert.rejects(() => client.putBlobChunked(payload, { chunkSize: 4096 }), /409/);

      forceCommit409 = false;
      tamperCid = pins.get(dCar.cid)[1];
      await assert.rejects(() => client.getBlobChunked(dCar));
    } finally {
      srv.close();
    }
  });

  it("falls back mailbox poll from limit=50 to limit=5 on timeout and drains pages", async () => {
    await initWasm();
    const msgs = [];
    const limitsSeen = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.method === "POST") {
          const seq = String(msgs.length + 1);
          msgs.push({ seq, payload: body.toString("base64") });
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ seq }));
        } else if (req.method === "GET") {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          const after = Number(url.searchParams.get("after") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "50");
          limitsSeen.push(limit);
          if (limit > 5) {
            setTimeout(() => {
              if (!res.destroyed) {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ messages: [], has_more: false }));
              }
            }, 350);
            return;
          }
          const filtered = msgs.filter((m) => Number(m.seq) > after);
          const page = filtered.slice(0, limit);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            oldest_seq: msgs[0]?.seq ?? "0",
            messages: page,
            has_more: filtered.length > limit,
          }));
        }
      });
    });

    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;
    const cfg = new NamespaceConfig("app-a");
    const secret = RoomSecret.fromBytes(new Uint8Array(32).fill(7));
    const mb = new MailboxClient({
      baseUrl: `http://127.0.0.1:${port}`,
      config: cfg,
      secret,
      token: "tok",
      rotation: { mode: "daily_utc", lookbackDays: 0 },
      pollTimeoutMs: 120,
    });
    try {
      for (let i = 0; i < 7; i++) {
        await mb.depositJson({ n: i });
      }
      const got = await mb.poll();
      assert.equal(got.length, 7);
      assert.equal(limitsSeen[0], 50);
      assert.ok(limitsSeen.slice(1).every((l) => l === 5));
    } finally {
      mb.dispose();
      srv.close();
    }
  });
});
