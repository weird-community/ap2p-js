import * as wasmModule from "../wasm/ap2p_wasm.js";

let initialized = false;
let initPromise: Promise<WasmModule> | null = null;

export type WasmModule = typeof wasmModule;

export function initWasm(input?: BufferSource | URL | Response): Promise<WasmModule> {
  if (initialized) {
    return Promise.resolve(wasmModule);
  }
  if (initPromise) {
    return initPromise;
  }
  initPromise = (async () => {
    try {
      if (input !== undefined) {
        await wasmModule.default(input);
      } else {
        const isNode =
          typeof process !== "undefined" &&
          typeof process.versions === "object" &&
          typeof process.versions.node === "string";
        if (isNode) {
          const fs = await import("node:fs/promises");
          const url = await import("node:url");
          const wasmUrl = new URL("../wasm/ap2p_wasm_bg.wasm", import.meta.url);
          const bytes = await fs.readFile(url.fileURLToPath(wasmUrl));
          await wasmModule.default({ module_or_path: bytes });
        } else {
          await wasmModule.default();
        }
      }
      initialized = true;
      return wasmModule;
    } catch (err) {
      initPromise = null;
      throw err;
    }
  })();
  return initPromise;
}

export function getWasm(): WasmModule {
  if (!initialized) {
    throw new Error("ap2p-js WASM not initialized; call await initWasm() first");
  }
  return wasmModule;
}
