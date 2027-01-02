import fs from "node:fs";
import net from "node:net";
import {
  initWasm,
  NamespaceConfig,
  RoomSecret,
  HybridIdentity,
  PrivateBundle,
  Session,
  MailboxClient,
  Room,
  parsePublicBundleBase64Url,
  bytesToBase64,
  base64ToBytes,
} from "./index.js";

const DTLS_FP =
  "00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F";

function arg(name: string): string {
  const flag = `--${name}`;
  const i = process.argv.indexOf(flag);
  if (i < 0 || i + 1 >= process.argv.length) {
    throw new Error(`missing required flag ${flag}`);
  }
  return process.argv[i + 1];
}

function chunkPayload(): Uint8Array {
  const out = new Uint8Array(70_000);
  for (let i = 0; i < out.length; i++) {
    out[i] = (i * 37 + 13) & 0xff;
  }
  return out;
}

function binPayload(): Uint8Array {
  const out = new Uint8Array(512);
  for (let i = 0; i < out.length; i++) {
    out[i] = (i * 17 + 0x42) & 0xff;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function makeSdp(role: string, port: number): string {
  return (
    `v=0\r\no=- 1 1 IN IP4 192.0.2.10\r\ns=-\r\nt=0 0\r\nc=IN IP4 192.0.2.10\r\n` +
    `m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${DTLS_FP}\r\n` +
    `a=setup:${role}\r\na=mid:0\r\na=sctp-port:${port}\r\n`
  );
}

interface TcpStats {
  textFrames: number;
  binaryFrames: number;
  dcOpen: boolean;
  peerVerified: boolean;
  bundleSent: boolean;
  onReady: (() => void) | null;
}

function maybeFireReady(st: TcpStats) {
  if (st.dcOpen && st.peerVerified && !st.bundleSent && st.onReady) {
    st.bundleSent = true;
    const fn = st.onReady;
    st.onReady = null;
    fn();
  }
}

function createTcpDcFactory(stats: TcpStats) {
  return () => {
    let onOffer: (sdp: string) => void = () => {};
    let onAnswer: (sdp: string) => void = () => {};
    let onIce: (c: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null) => void = () => {};
    let onOpen: () => void = () => {};
    let onClosed: () => void = () => {};
    let onText: (text: string) => void = () => {};
    let onBin: (data: Uint8Array) => void = () => {};
    let sock: net.Socket | null = null;
    let srv: net.Server | null = null;
    let closed = false;
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const attach = (s: net.Socket) => {
      if (closed) {
        s.destroy();
        return;
      }
      sock = s;
      // Fire onDcOpen BEFORE reading frames.
      onOpen();
      stats.dcOpen = true;
      maybeFireReady(stats);
      s.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 5) {
          const kind = buf[0];
          const len = buf.readUInt32BE(1);
          if (buf.length < 5 + len) break;
          const payload = buf.subarray(5, 5 + len);
          buf = buf.subarray(5 + len);
          if (kind === 0) {
            stats.textFrames++;
            onText(payload.toString("utf8"));
          } else {
            stats.binaryFrames++;
            onBin(new Uint8Array(payload));
          }
        }
      });
      s.on("close", () => onClosed());
      s.on("error", () => {});
    };

    const writeFrame = (kind: number, data: Uint8Array) => {
      if (closed || !sock) return;
      const hdr = Buffer.alloc(5);
      hdr[0] = kind;
      hdr.writeUInt32BE(data.length, 1);
      sock.write(Buffer.concat([hdr, Buffer.from(data)]));
    };

    return {
      onLocalOffer: (cb: (sdp: string) => void) => { onOffer = cb; },
      onLocalAnswer: (cb: (sdp: string) => void) => { onAnswer = cb; },
      onLocalIceCandidate: (cb: typeof onIce) => { onIce = cb; },
      onDcOpen: (cb: () => void) => { onOpen = cb; },
      onDcClosed: (cb: () => void) => { onClosed = cb; },
      onDcText: (cb: (text: string) => void) => { onText = cb; },
      onDcBinary: (cb: (data: Uint8Array) => void) => { onBin = cb; },
      createOffer: () => {
        srv = net.createServer((c) => {
          srv?.close();
          attach(c);
        });
        srv.listen(0, "127.0.0.1", () => {
          const port = (srv!.address() as net.AddressInfo).port;
          onOffer(makeSdp("actpass", port));
          onIce({ candidate: "candidate:1 1 udp 2122260223 192.0.2.10 54321 typ host", sdpMid: "0", sdpMLineIndex: 0 });
          onIce({ candidate: "candidate:2 1 udp 41885439 203.0.113.10 3478 typ relay raddr 192.0.2.10 rport 54321", sdpMid: "0", sdpMLineIndex: 0 });
        });
      },
      createAnswer: (remoteSdp: string) => {
        if (remoteSdp.includes("192.0.2.10") || !remoteSdp.includes("c=IN IP4 0.0.0.0")) {
          throw new Error(`leaked IP in remote offer SDP: ${remoteSdp}`);
        }
        const m = remoteSdp.match(/a=sctp-port:(\d+)/);
        if (!m) throw new Error("missing a=sctp-port");
        const port = Number(m[1]);
        const c = net.connect(port, "127.0.0.1", () => {
          onAnswer(makeSdp("active", port));
          onIce({ candidate: "candidate:1 1 udp 2122260223 192.0.2.10 54322 typ host", sdpMid: "0", sdpMLineIndex: 0 });
          onIce({ candidate: "candidate:2 1 udp 41885439 203.0.113.10 3478 typ relay raddr 192.0.2.10 rport 54322", sdpMid: "0", sdpMLineIndex: 0 });
          attach(c);
        });
        c.on("error", () => {});
      },
      setRemoteAnswer: (remoteSdp: string) => {
        if (remoteSdp.includes("192.0.2.10") || !remoteSdp.includes("c=IN IP4 0.0.0.0")) {
          throw new Error("leaked IP in remote answer SDP");
        }
      },
      addIceCandidate: (cand: { candidate: string } | null) => {
        if (cand && (cand.candidate.includes("192.0.2.10") || cand.candidate.includes("typ host"))) {
          throw new Error(`unscrubbed ICE candidate: ${cand.candidate}`);
        }
      },
      sendText: (text: string) => writeFrame(0, Buffer.from(text, "utf8")),
      sendBinary: (data: Uint8Array) => writeFrame(1, data),
      close: () => {
        closed = true;
        sock?.end();
        srv?.close();
      },
    };
  };
}

async function main(): Promise<void> {
  await initWasm();
  const role = arg("role");
  const url = arg("url").replace(/\/+$/, "");
  const host = arg("host");
  const namespace = arg("namespace");
  const channelLabel = arg("channel-label");
  const secretB64 = arg("secret");
  const outFile = arg("out");
  const label = arg("label");

  const cfg = new NamespaceConfig(namespace, { channelLabel });
  const secret = RoomSecret.fromBase64Url(secretB64);
  const identity = HybridIdentity.generate(cfg);
  const myFp = identity.fingerprint();
  const myBundle = PrivateBundle.generate();
  const myBundleId = myBundle.signWithIdentity(identity, cfg);
  const myPubB64 = myBundle.publicBundleBase64Url(myBundleId);

  const stats: TcpStats = {
    textFrames: 0,
    binaryFrames: 0,
    dcOpen: false,
    peerVerified: false,
    bundleSent: false,
    onReady: null,
  };

  const wsUrl = `${url.replace(/^http:/, "ws:").replace(/^https:/, "wss:")}/ws`;
  const room = await Room.connect({
    wsUrl,
    hostHeader: host,
    config: cfg,
    secret,
    identity,
    ipPrivacy: "trusted_direct",
    hasTurnServers: true,
    rtcFactory: createTcpDcFactory(stats),
  });
  const mbx = new MailboxClient({
    baseUrl: url,
    hostHeader: host,
    config: cfg,
    secret,
    rotation: { mode: "daily_utc", lookbackDays: 1 },
  });

  const context = "interop-session/v1";
  const deadline = Date.now() + 25_000;
  const iter = room[Symbol.asyncIterator]();

  async function nextEvent() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`${role} timeout`);
    return Promise.race([
      iter.next(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${role} timeout`)), remaining)),
    ]);
  }

  if (role === "sender") {
    let peerFp = null;
    let sess: Session | null = null;
    let safety = "";
    let sentData = false;
    let gotS2 = false;
    while (!gotS2) {
      const { value: ev, done } = await nextEvent();
      if (done || !ev) throw new Error("stream closed");
      if (ev.type === "peer_verified") {
        peerFp = ev.identity;
      } else if (ev.type === "message" && typeof ev.payload === "object" && ev.payload !== null) {
        const p = ev.payload as Record<string, unknown>;
        if (p["t"] === "bundle" && typeof p["b"] === "string") {
          const pb = parsePublicBundleBase64Url(p["b"]);
          if (!pb) throw new Error("bad bundle");
          if (!sentData) {
            sentData = true;
            await mbx.depositJson({ kind_tag: "mailbox", from: label });
            room.sendJson({ t: "msg", from: label });
            room.sendBinary(binPayload());
            room.sendBinary(chunkPayload());
          }
          sess = Session.begin(cfg, myBundle, pb, context, myBundleId);
          const s1 = sess.seal(new TextEncoder().encode(`pq-start-${label}`), {
            theirBundle: pb,
            context,
          });
          safety = sess.safetyNumber();
          room.sendJson({ t: "s1", env: bytesToBase64(s1) });
        } else if (p["t"] === "s2" && typeof p["env"] === "string" && sess) {
          const out = sess.open(base64ToBytes(p["env"]));
          if (out.status !== "opened") throw new Error(`bad s2 outcome: ${out.status}`);
          const txt = new TextDecoder().decode(out.plaintext);
          if (!txt.startsWith("pq-reply-")) throw new Error(`bad s2 text: ${txt}`);
          gotS2 = true;
        }
      }
    }
    if (!peerFp) throw new Error("peer identity missing");
    fs.writeFileSync(
      outFile,
      JSON.stringify(
        {
          role: "sender",
          label,
          self_fp_hex: myFp.hex,
          self_fp_emoji: myFp.emoji,
          peer_fp_hex: peerFp.hex,
          peer_fp_emoji: peerFp.emoji,
          safety_number: safety,
          dc_text_frames: stats.textFrames,
          dc_binary_frames: stats.binaryFrames,
        },
        null,
        2,
      ),
    );
    room.close();
  } else if (role === "receiver") {
    let peerFp = null;
    let gotMsg = false;
    let gotBin = false;
    let gotChunk = false;
    let gotMbx = false;
    let gotS1 = false;
    let safety = "";
    const wantBin = binPayload();
    const wantChunk = chunkPayload();

    stats.onReady = () => {
      room.sendJson({ t: "bundle", b: myPubB64 });
    };

    while (!(gotMsg && gotBin && gotChunk && gotMbx && gotS1)) {
      const { value: ev, done } = await nextEvent();
      if (done || !ev) throw new Error("stream closed");
      if (ev.type === "peer_verified") {
        peerFp = ev.identity;
        stats.peerVerified = true;
        maybeFireReady(stats);
      } else if (ev.type === "message" && typeof ev.payload === "object" && ev.payload !== null) {
        const p = ev.payload as Record<string, unknown>;
        if (p["t"] === "msg") {
          gotMsg = true;
          for (let i = 0; i < 20; i++) {
            const polled = await mbx.poll();
            if (
              polled.some(
                (v) =>
                  typeof v === "object" &&
                  v !== null &&
                  ((v as { payload?: { kind_tag?: string } }).payload?.kind_tag === "mailbox"),
              )
            ) {
              gotMbx = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!gotMbx) throw new Error("missing mailbox deposit");
        } else if (p["t"] === "s1" && typeof p["env"] === "string") {
          const accepted = Session.accept(
            cfg,
            myBundle,
            base64ToBytes(p["env"]),
            context,
            myBundleId,
          );
          if (!accepted) throw new Error("failed to accept s1");
          const txt = new TextDecoder().decode(accepted.plaintext);
          if (!txt.startsWith("pq-start-")) throw new Error(`bad s1 text: ${txt}`);
          safety = accepted.session.safetyNumber();
          accepted.session.prepareResponderTurn();
          const s2 = accepted.session.seal(new TextEncoder().encode(`pq-reply-${label}`));
          room.sendJson({ t: "s2", env: bytesToBase64(s2) });
          gotS1 = true;
        }
      } else if (ev.type === "binary") {
        if (ev.data.length === wantBin.length) {
          if (!bytesEqual(ev.data, wantBin)) throw new Error("binary mismatch");
          gotBin = true;
        } else if (ev.data.length === wantChunk.length) {
          if (!bytesEqual(ev.data, wantChunk)) throw new Error("chunk mismatch");
          gotChunk = true;
        } else {
          throw new Error(`unexpected binary len ${ev.data.length}`);
        }
      }
    }
    if (!peerFp) throw new Error("peer identity missing");
    fs.writeFileSync(
      outFile,
      JSON.stringify(
        {
          role: "receiver",
          label,
          self_fp_hex: myFp.hex,
          self_fp_emoji: myFp.emoji,
          peer_fp_hex: peerFp.hex,
          peer_fp_emoji: peerFp.emoji,
          safety_number: safety,
          dc_text_frames: stats.textFrames,
          dc_binary_frames: stats.binaryFrames,
        },
        null,
        2,
      ),
    );
    const waitEnd = Date.now() + 500;
    while (Date.now() < waitEnd) {
      const rem = waitEnd - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const step = await Promise.race([
        iter.next(),
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), rem);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!step || step.done) break;
      if (step.value.type === "peer_left" || step.value.type === "ws_closed") break;
    }
    room.close();
  } else {
    throw new Error(`unknown role ${role}`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
