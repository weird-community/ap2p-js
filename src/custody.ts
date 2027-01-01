import { base64ToBytes, bytesToBase64, NamespaceConfig, SealedStateGuard, Session } from "./crypto.js";
import type { PublicBundle } from "./types.js";

export interface KeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export class MemoryKeyValueStore implements KeyValueStore {
  private readonly map = new Map<string, unknown>();
  async get(key: string): Promise<unknown> {
    return this.map.get(key);
  }
  async set(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
}

interface StoredSealedRecord {
  generation: string;
  saveTokenB64: string;
  blobB64: string;
}

interface WrappedStorageKey {
  ivB64: string;
  wrappedB64: string;
}

/**
 * Browser-safe custody using a non-extractable WebCrypto AES-GCM `CryptoKey`
 * to protect the 32-byte WASM storage key, serialized with Web Locks (`navigator.locks`)
 * and monotonic anti-rollback generation counters.
 */
export class WebCryptoCustody {
  #cfg: NamespaceConfig;
  #store: KeyValueStore;
  #locks?: { request<T>(name: string, cb: () => Promise<T>): Promise<T> };
  #mutexes = new Map<string, Promise<unknown>>();
  #storageKey: Uint8Array | null = null;
  #initPromise: Promise<Uint8Array> | null = null;

  constructor(
    cfg: NamespaceConfig,
    store: KeyValueStore,
    locks?: { request<T>(name: string, cb: () => Promise<T>): Promise<T> },
  ) {
    this.#cfg = cfg;
    this.#store = store;
    this.#locks = locks;
  }

  #withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const lockName = `${this.#cfg.storagePrefix}:${name}`;
    const lockApi =
      this.#locks ??
      (typeof navigator !== "undefined" && navigator.locks ? navigator.locks : undefined);
    if (lockApi) {
      return lockApi.request(lockName, fn);
    }
    const prev = this.#mutexes.get(lockName) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    this.#mutexes.set(
      lockName,
      prev.then(() => next),
    );
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  #ensureStorageKey(): Promise<Uint8Array> {
    if (this.#storageKey) {
      return Promise.resolve(this.#storageKey);
    }
    if (this.#initPromise) {
      return this.#initPromise;
    }
    this.#initPromise = this.#withLock("init", async () => {
      if (this.#storageKey) {
        return this.#storageKey;
      }
      const subtle = globalThis.crypto.subtle;
      const wrapKeyName = `${this.#cfg.storagePrefix}:wrap_key`;
      const wrappedName = `${this.#cfg.storagePrefix}:wrapped_storage_key`;
      let wrapKey = (await this.#store.get(wrapKeyName)) as CryptoKey | undefined;
      if (!wrapKey) {
        wrapKey = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
          "encrypt",
          "decrypt",
        ]);
        await this.#store.set(wrapKeyName, wrapKey);
      }
      const existing = (await this.#store.get(wrappedName)) as WrappedStorageKey | undefined;
      if (existing) {
        const iv = base64ToBytes(existing.ivB64);
        const ct = base64ToBytes(existing.wrappedB64);
        const plain = await subtle.decrypt(
          { name: "AES-GCM", iv: iv as BufferSource },
          wrapKey,
          ct as BufferSource,
        );
        this.#storageKey = new Uint8Array(plain);
        return this.#storageKey;
      }
      const rawKey = new Uint8Array(32);
      globalThis.crypto.getRandomValues(rawKey);
      const iv = new Uint8Array(12);
      globalThis.crypto.getRandomValues(iv);
      const ct = await subtle.encrypt({ name: "AES-GCM", iv }, wrapKey, rawKey);
      await this.#store.set(wrappedName, {
        ivB64: bytesToBase64(iv),
        wrappedB64: bytesToBase64(new Uint8Array(ct)),
      } satisfies WrappedStorageKey);
      this.#storageKey = rawKey;
      return rawKey;
    }).catch((err) => {
      this.#initPromise = null;
      throw err;
    });
    return this.#initPromise;
  }

  async saveSession(sessionId: string, session: Session, guard: SealedStateGuard): Promise<void> {
    await this.#withLock(`session:${sessionId}`, async () => {
      const key = await this.#ensureStorageKey();
      const existing = (await this.#store.get(
        `${this.#cfg.storagePrefix}:session:${sessionId}`,
      )) as StoredSealedRecord | undefined;
      if (existing) {
        const storedGen = BigInt(existing.generation);
        const curGen = guard.lastGeneration ?? 0n;
        if (storedGen > curGen) {
          throw new Error("stored session generation is newer than local guard");
        }
      }
      const existingSlot = guard.slot;
      if (existingSlot !== undefined && existingSlot !== sessionId) {
        throw new Error("guard slot mismatch");
      }
      if (existingSlot === undefined) {
        guard.setSlot(sessionId);
      }
      const exported = session.exportSealed(key, guard);
      const rec: StoredSealedRecord = {
        generation: exported.generation.toString(),
        saveTokenB64: bytesToBase64(exported.saveToken),
        blobB64: bytesToBase64(exported.blob),
      };
      await this.#store.set(`${this.#cfg.storagePrefix}:session:${sessionId}`, rec);
    });
  }

  async loadSession(
    sessionId: string,
    expected: SealedStateGuard,
  ): Promise<{ session: Session; guard: SealedStateGuard }> {
    return this.#withLock(`session:${sessionId}`, async () => {
      const key = await this.#ensureStorageKey();
      const rec = (await this.#store.get(
        `${this.#cfg.storagePrefix}:session:${sessionId}`,
      )) as StoredSealedRecord | undefined;
      if (!rec) {
        throw new Error("missing session record");
      }
      const expSlot = expected.slot;
      if (expSlot !== undefined && expSlot !== sessionId) {
        throw new Error("guard slot mismatch");
      }
      const slotGuard =
        expected.lastGeneration !== undefined && expected.lastSaveToken !== undefined
          ? SealedStateGuard.withExpected(expected.lastGeneration, expected.lastSaveToken)
          : SealedStateGuard.forSlot(sessionId);
      slotGuard.setSlot(sessionId);
      try {
        return Session.importSealed(this.#cfg, key, base64ToBytes(rec.blobB64), slotGuard);
      } finally {
        slotGuard.dispose();
      }
    });
  }

  /** Save-before-send: seals, checks generation, persists atomically under lock, and returns the envelope only on success. */
  async sealAndSave(
    sessionId: string,
    session: Session,
    guard: SealedStateGuard,
    plaintext: Uint8Array,
    target?: { theirBundle: PublicBundle; context: string },
  ): Promise<Uint8Array> {
    return this.#withLock(`session:${sessionId}`, async () => {
      const key = await this.#ensureStorageKey();
      const existing = (await this.#store.get(
        `${this.#cfg.storagePrefix}:session:${sessionId}`,
      )) as StoredSealedRecord | undefined;
      if (existing) {
        const storedGen = BigInt(existing.generation);
        const curGen = guard.lastGeneration ?? 0n;
        if (storedGen > curGen) {
          throw new Error("stored session generation is newer than local guard");
        }
      }
      const existingSlot = guard.slot;
      if (existingSlot !== undefined && existingSlot !== sessionId) {
        throw new Error("guard slot mismatch");
      }
      if (existingSlot === undefined) {
        guard.setSlot(sessionId);
      }
      const env = session.seal(plaintext, target);
      const exported = session.exportSealed(key, guard);
      const rec: StoredSealedRecord = {
        generation: exported.generation.toString(),
        saveTokenB64: bytesToBase64(exported.saveToken),
        blobB64: bytesToBase64(exported.blob),
      };
      await this.#store.set(`${this.#cfg.storagePrefix}:session:${sessionId}`, rec);
      return env;
    });
  }

  toString(): string {
    return "WebCryptoCustody(<redacted>)";
  }

  toJSON(): string {
    return "WebCryptoCustody(<redacted>)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "WebCryptoCustody(<redacted>)";
  }
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function writePrivateAtomic(filePath: string, data: Uint8Array): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const rand = new Uint8Array(16);
  globalThis.crypto.getRandomValues(rand);
  const suffix = Array.from(rand, (b) => b.toString(16).padStart(2, "0")).join("");
  const parent = path.dirname(filePath);
  const tmp = path.join(parent, `.${path.basename(filePath)}.${suffix}.tmp`);
  const fh = await fs.open(tmp, "wx", 0o600);
  let committed = false;
  try {
    await fh.writeFile(data);
    if (process.platform !== "win32") {
      await fh.chmod(0o600);
    }
    await fh.sync();
    await fh.close();
    await fs.rename(tmp, filePath);
    committed = true;
    if (process.platform !== "win32") {
      try {
        const dh = await fs.open(parent, "r");
        try {
          await dh.sync();
        } finally {
          await dh.close();
        }
      } catch {}
    }
  } finally {
    if (!committed) {
      await fh.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
    }
  }
}

/**
 * Node.js `0600` file-backed custody enforcing strict keyfile permissions, atomic writes,
 * SHA-256 slot filenames, and `export_sealed` / `import_sealed` anti-rollback persistence.
 */
export class FileCustody {
  #dir: string;
  #storageKey: Uint8Array;
  #cfg: NamespaceConfig;

  private constructor(dir: string, storageKey: Uint8Array, cfg: NamespaceConfig) {
    this.#dir = dir;
    this.#storageKey = storageKey;
    this.#cfg = cfg;
  }

  static async open(dir: string, cfg: NamespaceConfig): Promise<FileCustody> {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const isUnix = process.platform !== "win32";
    const myUid = isUnix && typeof process.getuid === "function" ? process.getuid() : undefined;

    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (isUnix) {
      const dst = await fs.lstat(dir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) {
        throw new Error("custody directory must be a real directory, not a symlink");
      }
      if ((dst.mode & 0o077) !== 0) {
        throw new Error("custody directory permissions too permissive (expected 0700)");
      }
      if (myUid !== undefined && dst.uid !== myUid) {
        throw new Error("custody directory owner mismatch");
      }
    }

    const keyHash = await sha256Hex(cfg.storagePrefix);
    const keyPath = path.join(dir, `${keyHash}.key`);
    let key: Uint8Array;
    try {
      const st = await fs.lstat(keyPath);
      if (isUnix) {
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error("keyfile must be a regular file, not a symlink");
        }
        if ((st.mode & 0o077) !== 0) {
          throw new Error("keyfile permissions too permissive (expected 0600)");
        }
        if (myUid !== undefined && st.uid !== myUid) {
          throw new Error("keyfile owner mismatch");
        }
      }
      const raw = await fs.readFile(keyPath);
      if (raw.length !== 32) {
        throw new Error("keyfile must be 32 bytes");
      }
      key = new Uint8Array(raw);
    } catch (err: unknown) {
      if ((err as { code?: string })?.code !== "ENOENT") {
        throw err;
      }
      key = new Uint8Array(32);
      globalThis.crypto.getRandomValues(key);
      await writePrivateAtomic(keyPath, key);
    }
    return new FileCustody(dir, key, cfg);
  }

  async #recordPath(sessionId: string): Promise<string> {
    const path = await import("node:path");
    const hash = await sha256Hex(sessionId);
    return path.join(this.#dir, `${hash}.sealed`);
  }

  async saveSession(sessionId: string, session: Session, guard: SealedStateGuard): Promise<void> {
    const existingSlot = guard.slot;
    if (existingSlot !== undefined && existingSlot !== sessionId) {
      throw new Error("guard slot mismatch");
    }
    if (existingSlot === undefined) {
      guard.setSlot(sessionId);
    }
    const exported = session.exportSealed(this.#storageKey, guard);
    const rec: StoredSealedRecord = {
      generation: exported.generation.toString(),
      saveTokenB64: bytesToBase64(exported.saveToken),
      blobB64: bytesToBase64(exported.blob),
    };
    const file = await this.#recordPath(sessionId);
    await writePrivateAtomic(file, new TextEncoder().encode(JSON.stringify(rec)));
  }

  async loadSession(
    sessionId: string,
    expected: SealedStateGuard,
  ): Promise<{ session: Session; guard: SealedStateGuard }> {
    const fs = await import("node:fs/promises");
    const file = await this.#recordPath(sessionId);
    if (process.platform !== "win32") {
      const st = await fs.lstat(file);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("session record must be a regular file, not a symlink");
      }
      if ((st.mode & 0o077) !== 0) {
        throw new Error("session record permissions too permissive (expected 0600)");
      }
    }
    const expSlot = expected.slot;
    if (expSlot !== undefined && expSlot !== sessionId) {
      throw new Error("guard slot mismatch");
    }
    const slotGuard =
      expected.lastGeneration !== undefined && expected.lastSaveToken !== undefined
        ? SealedStateGuard.withExpected(expected.lastGeneration, expected.lastSaveToken)
        : SealedStateGuard.forSlot(sessionId);
    slotGuard.setSlot(sessionId);
    try {
      const rec = JSON.parse(await fs.readFile(file, "utf8")) as StoredSealedRecord;
      return Session.importSealed(
        this.#cfg,
        this.#storageKey,
        base64ToBytes(rec.blobB64),
        slotGuard,
      );
    } finally {
      slotGuard.dispose();
    }
  }

  async sealAndSave(
    sessionId: string,
    session: Session,
    guard: SealedStateGuard,
    plaintext: Uint8Array,
    target?: { theirBundle: PublicBundle; context: string },
  ): Promise<Uint8Array> {
    const env = session.seal(plaintext, target);
    await this.saveSession(sessionId, session, guard);
    return env;
  }

  toString(): string {
    return "FileCustody(<redacted>)";
  }

  toJSON(): string {
    return "FileCustody(<redacted>)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "FileCustody(<redacted>)";
  }
}
