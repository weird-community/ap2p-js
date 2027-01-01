import type { Socket } from "node:net";
import type { ProxyOptions } from "./types.js";

function isIP(host: string): 0 | 4 | 6 {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    return parts.every((n) => n >= 0 && n <= 255) ? 4 : 0;
  }
  if (host.includes(":")) {
    try {
      const u = new URL(`http://[${host}]/`);
      return u.hostname.startsWith("[") && u.hostname.endsWith("]") ? 6 : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

const MAX_HTTP_RESPONSE_BYTES = 8 * 1024 * 1024;
const IO_TIMEOUT_MS = 30_000;

function assertNoCtl(value: string, label: string): void {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} contains forbidden control character`);
  }
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function formatHostPort(host: string, port: number): string {
  const bare = stripBrackets(host);
  return isIP(bare) === 6 ? `[${bare}]:${port}` : `${bare}:${port}`;
}

function parsePort(portStr: string, defaultPort: number, label: string): number {
  const port = portStr === "" ? defaultPort : Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid ${label} port: ${portStr}`);
  }
  return port;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseProxy(proxyUrl: string): {
  scheme: "socks5" | "http";
  host: string;
  port: number;
  username?: string;
  password?: string;
} {
  const u = new URL(proxyUrl);
  const username = u.username ? safeDecode(u.username) : undefined;
  const password = u.password ? safeDecode(u.password) : undefined;
  if (username !== undefined) assertNoCtl(username, "proxy username");
  if (password !== undefined) assertNoCtl(password, "proxy password");
  if (u.protocol === "socks5:" || u.protocol === "socks5h:") {
    const host = stripBrackets(u.hostname);
    if (!host) throw new Error("proxy missing host");
    assertNoCtl(host, "proxy host");
    return { scheme: "socks5", host, port: parsePort(u.port, 1080, "proxy"), username, password };
  }
  if (u.protocol === "http:") {
    const host = stripBrackets(u.hostname);
    if (!host) throw new Error("proxy missing host");
    assertNoCtl(host, "proxy host");
    return { scheme: "http", host, port: parsePort(u.port, 8080, "proxy"), username, password };
  }
  throw new Error(`unsupported proxy scheme: ${u.protocol}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    if (typeof timer.unref === "function") timer.unref();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

class SocketReader {
  private buf = Buffer.alloc(0);
  private waiters: Array<{ len: number; resolve: (b: Buffer) => void; reject: (e: Error) => void }> = [];
  private ended = false;
  private err: Error | null = null;
  private readonly onData = (chunk: Buffer) => {
    this.buf = Buffer.concat([this.buf, chunk]);
    this.flush();
  };
  private readonly onErr = (err: Error) => {
    this.err = err;
    this.flush();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.flush();
  };

  constructor(private readonly sock: Socket) {
    sock.on("data", this.onData);
    sock.on("error", this.onErr);
    sock.on("end", this.onEnd);
  }

  readExact(len: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ len, resolve, reject });
      this.flush();
    });
  }

  readUntil(needle: string, maxLen: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const tryMatch = () => {
        const idx = this.buf.indexOf(needle);
        if (idx >= 0) {
          const out = this.buf.subarray(0, idx + needle.length);
          this.buf = this.buf.subarray(idx + needle.length);
          resolve(out);
          return true;
        }
        if (this.buf.length > maxLen) {
          reject(new Error("proxy response too large"));
          return true;
        }
        if (this.err) {
          reject(this.err);
          return true;
        }
        if (this.ended) {
          reject(new Error("unexpected EOF during proxy handshake"));
          return true;
        }
        return false;
      };
      if (tryMatch()) return;
      const poll = () => {
        if (tryMatch()) {
          this.sock.off("data", poll);
          this.sock.off("error", poll);
          this.sock.off("end", poll);
        }
      };
      this.sock.on("data", poll);
      this.sock.on("error", poll);
      this.sock.on("end", poll);
    });
  }

  release(): Buffer {
    this.sock.off("data", this.onData);
    this.sock.off("error", this.onErr);
    this.sock.off("end", this.onEnd);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const w = this.waiters[0];
      if (this.buf.length >= w.len) {
        this.waiters.shift();
        const out = this.buf.subarray(0, w.len);
        this.buf = this.buf.subarray(w.len);
        w.resolve(out);
      } else if (this.err) {
        this.waiters.shift();
        w.reject(this.err);
      } else if (this.ended) {
        this.waiters.shift();
        w.reject(new Error("unexpected EOF during proxy handshake"));
      } else {
        break;
      }
    }
  }
}

function encodeSocks5Addr(host: string): Buffer {
  const bare = stripBrackets(host);
  const ipVer = isIP(bare);
  if (ipVer === 4) {
    const octets = bare.split(".").map((s) => Number(s));
    return Buffer.from([0x01, octets[0], octets[1], octets[2], octets[3]]);
  }
  if (ipVer === 6) {
    const [head, tail] = bare.split("::");
    const headParts = head ? head.split(":").filter(Boolean) : [];
    const tailParts = tail !== undefined && tail !== "" ? tail.split(":").filter(Boolean) : [];
    const expandLast = (parts: string[]) => {
      if (parts.length > 0 && parts[parts.length - 1].includes(".")) {
        const v4 = parts.pop()!.split(".").map(Number);
        parts.push(((v4[0] << 8) | v4[1]).toString(16));
        parts.push(((v4[2] << 8) | v4[3]).toString(16));
      }
    };
    expandLast(headParts);
    expandLast(tailParts);
    const missing = 8 - headParts.length - tailParts.length;
    const words = [
      ...headParts,
      ...Array.from({ length: Math.max(0, missing) }, () => "0"),
      ...tailParts,
    ];
    const buf = Buffer.alloc(17);
    buf[0] = 0x04;
    for (let i = 0; i < 8; i++) {
      buf.writeUInt16BE(parseInt(words[i] || "0", 16), 1 + i * 2);
    }
    return buf;
  }
  const hostBuf = Buffer.from(bare, "utf8");
  if (hostBuf.length === 0 || hostBuf.length > 255) {
    throw new Error("SOCKS5 host length must be 1..255");
  }
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

async function socks5Connect(
  sock: Socket,
  host: string,
  port: number,
  auth?: { username?: string; password?: string },
): Promise<Buffer> {
  assertNoCtl(host, "SOCKS5 target host");
  const addrBuf = encodeSocks5Addr(host);
  const reader = new SocketReader(sock);
  try {
    const hasAuth = auth?.username !== undefined;
    if (hasAuth) {
      sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
    } else {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    }
    const greeting = await reader.readExact(2);
    if (greeting[0] !== 0x05) {
      throw new Error("SOCKS5 invalid version in greeting");
    }
    if (greeting[1] === 0x02) {
      if (!hasAuth) {
        throw new Error("SOCKS5 proxy requested username/password auth");
      }
      const userBuf = Buffer.from(auth!.username ?? "", "utf8");
      const passBuf = Buffer.from(auth!.password ?? "", "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("SOCKS5 credentials exceed 255 bytes");
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      sock.write(authReq);
      const authResp = await reader.readExact(2);
      if (authResp[0] !== 0x01 || authResp[1] !== 0x00) {
        throw new Error("SOCKS5 username/password authentication failed");
      }
    } else if (greeting[1] !== 0x00) {
      throw new Error(`SOCKS5 proxy rejected auth methods: 0x${greeting[1].toString(16)}`);
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port, 0);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    const hdr = await reader.readExact(4);
    if (hdr[0] !== 0x05 || hdr[1] !== 0x00) {
      throw new Error(`SOCKS5 connect failed: reply=0x${hdr[1].toString(16)}`);
    }
    if (hdr[3] === 0x01) {
      await reader.readExact(6);
    } else if (hdr[3] === 0x04) {
      await reader.readExact(18);
    } else if (hdr[3] === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0] + 2);
    } else {
      throw new Error(`SOCKS5 unknown ATYP 0x${hdr[3].toString(16)}`);
    }
    return reader.release();
  } catch (err) {
    reader.release();
    throw err;
  }
}

async function httpConnect(
  sock: Socket,
  host: string,
  port: number,
  auth?: { username?: string; password?: string },
): Promise<Buffer> {
  assertNoCtl(host, "HTTP CONNECT host");
  const hp = formatHostPort(host, port);
  let req = `CONNECT ${hp} HTTP/1.1\r\nHost: ${hp}\r\n`;
  if (auth?.username !== undefined) {
    const token = Buffer.from(`${auth.username}:${auth.password ?? ""}`, "utf8").toString("base64");
    req += `Proxy-Authorization: Basic ${token}\r\n`;
  }
  req += "\r\n";
  const reader = new SocketReader(sock);
  try {
    sock.write(req);
    const headBuf = await reader.readUntil("\r\n\r\n", 16384);
    const statusLine = headBuf.toString("utf8").split("\r\n")[0] ?? "";
    const code = Number(statusLine.split(/\s+/)[1] ?? "0");
    if (code < 200 || code >= 300) {
      throw new Error(`HTTP CONNECT rejected: ${statusLine}`);
    }
    return reader.release();
  } catch (err) {
    reader.release();
    throw err;
  }
}

export async function openProxiedSocket(
  targetHost: string,
  targetPort: number,
  useTls: boolean,
  proxy?: ProxyOptions,
): Promise<Socket> {
  const bareTarget = stripBrackets(targetHost);
  assertNoCtl(bareTarget, "target host");
  const net = await import("node:net");
  const tls = await import("node:tls");
  const parsedProxy = proxy ? parseProxy(proxy.url) : undefined;
  const rawSock = await withTimeout(
    new Promise<Socket>((resolve, reject) => {
      const s = parsedProxy
        ? net.connect({ host: parsedProxy.host, port: parsedProxy.port }, () => resolve(s))
        : net.connect({ host: bareTarget, port: targetPort }, () => resolve(s));
      s.once("error", reject);
    }),
    IO_TIMEOUT_MS,
    "socket connect",
  );

  if (parsedProxy) {
    try {
      const auth =
        parsedProxy.username !== undefined
          ? { username: parsedProxy.username, password: parsedProxy.password }
          : undefined;
      const extra = await withTimeout(
        parsedProxy.scheme === "socks5"
          ? socks5Connect(rawSock, bareTarget, targetPort, auth)
          : httpConnect(rawSock, bareTarget, targetPort, auth),
        IO_TIMEOUT_MS,
        "proxy handshake",
      );
      if (extra.length > 0) {
        rawSock.unshift(extra);
      }
    } catch (err) {
      rawSock.destroy();
      throw err;
    }
  }

  if (!useTls) {
    return rawSock;
  }
  try {
    return await withTimeout(
      new Promise<Socket>((resolve, reject) => {
        const tlsSock = tls.connect({ socket: rawSock, servername: bareTarget }, () =>
          resolve(tlsSock as unknown as Socket),
        );
        tlsSock.once("error", reject);
      }),
      IO_TIMEOUT_MS,
      "TLS handshake",
    );
  } catch (err) {
    rawSock.destroy();
    throw err;
  }
}

export async function nodeHttpRequest(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: Uint8Array,
  proxy?: ProxyOptions,
  maxResponseBytes = MAX_HTTP_RESPONSE_BYTES,
  timeoutMs = IO_TIMEOUT_MS,
): Promise<{ status: number; body: Uint8Array }> {
  assertNoCtl(method, "HTTP method");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`unsupported HTTP scheme: ${parsed.protocol}`);
  }
  const useTls = parsed.protocol === "https:";
  const port = parsePort(parsed.port, useTls ? 443 : 80, "HTTP");

  for (const [k, v] of Object.entries(headers)) {
    assertNoCtl(k, "HTTP header name");
    assertNoCtl(v, "HTTP header value");
  }

  if (!proxy && !headers["Host"] && !headers["host"]) {
    const fetchHeaders: Record<string, string> = { ...headers };
    if (!fetchHeaders["Accept-Encoding"] && !fetchHeaders["accept-encoding"]) {
      fetchHeaders["Accept-Encoding"] = "identity";
    }
    const resp = await fetch(url, {
      method,
      headers: fetchHeaders,
      redirect: "error",
      body: body ? (body as BodyInit) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const cl = resp.headers.get("content-length");
    if (cl && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxResponseBytes) {
      try { await resp.body?.cancel(); } catch {}
      throw new Error("HTTP response exceeded size limit");
    }
    if (!resp.body) {
      return { status: resp.status, body: new Uint8Array(0) };
    }
    const reader = resp.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxResponseBytes) {
            try { await reader.cancel(); } catch {}
            throw new Error("HTTP response exceeded size limit");
          }
          parts.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return { status: resp.status, body: out };
  }

  const sock = await openProxiedSocket(parsed.hostname, port, useTls, proxy);
  const reqPath = `${parsed.pathname}${parsed.search}`;
  assertNoCtl(reqPath, "HTTP path");
  const defaultHost =
    (useTls && port === 443) || (!useTls && port === 80)
      ? isIP(stripBrackets(parsed.hostname)) === 6
        ? `[${stripBrackets(parsed.hostname)}]`
        : stripBrackets(parsed.hostname)
      : formatHostPort(parsed.hostname, port);
  const reqHeaders: Record<string, string> = {
    Host: defaultHost,
    Connection: "close",
    "Accept-Encoding": "identity",
    ...headers,
  };
  if (body) {
    reqHeaders["Content-Length"] = String(body.byteLength);
  }
  const head =
    `${method} ${reqPath} HTTP/1.1\r\n` +
    Object.entries(reqHeaders)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("") +
    "\r\n";

  return withTimeout(
    new Promise<{ status: number; body: Uint8Array }>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      const fail = (err: Error) => {
        if (!done) {
          done = true;
          sock.destroy();
          reject(err);
        }
      };
      sock.on("data", (c: Buffer) => {
        if (done) return;
        total += c.length;
        if (total > maxResponseBytes + 16_384) {
          fail(new Error("HTTP response exceeded size limit"));
          return;
        }
        chunks.push(c);
      });
      sock.once("error", fail);
      sock.once("end", () => {
        if (done) return;
        done = true;
        try {
          const raw = Buffer.concat(chunks);
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) {
            reject(new Error("malformed HTTP response"));
            return;
          }
          const headText = raw.subarray(0, sep).toString("utf8");
          const statusLine = headText.split("\r\n")[0] ?? "";
          const status = Number(statusLine.split(/\s+/)[1] ?? "0");
          if (!Number.isInteger(status) || status < 100 || status > 599) {
            reject(new Error("malformed HTTP status line"));
            return;
          }
          let resBody = raw.subarray(sep + 4);
          if (/transfer-encoding:\s*chunked/i.test(headText)) {
            resBody = decodeChunked(resBody, maxResponseBytes);
          }
          resolve({ status, body: new Uint8Array(resBody) });
        } catch (err) {
          reject(err);
        }
      });
      sock.write(head);
      if (body) {
        sock.write(Buffer.from(body));
      }
      sock.resume();
    }),
    timeoutMs,
    "HTTP request",
  ).catch((err) => {
    sock.destroy();
    throw err;
  });
}

export function decodeChunked(buf: Buffer, maxResponseBytes = MAX_HTTP_RESPONSE_BYTES): Buffer {
  const parts: Buffer[] = [];
  let off = 0;
  let total = 0;
  while (off < buf.length) {
    const crlf = buf.indexOf("\r\n", off);
    if (crlf < 0) {
      throw new Error("truncated chunk header");
    }
    const lenHex = buf.subarray(off, crlf).toString("utf8").split(";")[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(lenHex)) {
      throw new Error("invalid chunk size");
    }
    const len = parseInt(lenHex, 16);
    if (!Number.isSafeInteger(len) || len < 0) {
      throw new Error("invalid chunk size");
    }
    if (len === 0) {
      break;
    }
    const start = crlf + 2;
    if (start + len + 2 > buf.length) {
      throw new Error("truncated chunk body");
    }
    if (buf[start + len] !== 0x0d || buf[start + len + 1] !== 0x0a) {
      throw new Error("missing chunk CRLF terminator");
    }
    total += len;
    if (total > maxResponseBytes) {
      throw new Error("chunked response exceeded size limit");
    }
    parts.push(buf.subarray(start, start + len));
    off = start + len + 2;
  }
  return Buffer.concat(parts);
}
