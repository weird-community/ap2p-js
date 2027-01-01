import { getWasm } from "./wasm.js";
import { RoomSecret } from "./crypto.js";

export interface InviteData {
  secret: RoomSecret;
  endpoints: string[];
}

export function encodeInviteFragment(secret: RoomSecret, param?: string): string {
  return getWasm().wasm_encode_invite_fragment(secret.raw, param);
}

export function encodeMultiInviteFragment(
  secret: RoomSecret,
  endpoints: string[],
  param?: string,
): string {
  return getWasm().wasm_encode_multi_invite_fragment(
    secret.raw,
    JSON.stringify(endpoints),
    param,
  );
}

export function parseInviteFragment(fragment: string, param?: string): RoomSecret | null {
  const raw = getWasm().wasm_parse_invite_fragment(fragment, param);
  return raw ? new RoomSecret(raw) : null;
}

export function parseMultiInviteFragment(fragment: string, param?: string): InviteData | null {
  const data = getWasm().wasm_parse_multi_invite_fragment(fragment, param);
  if (!data) {
    return null;
  }
  try {
    const rawSecret = data.take_secret();
    const endpoints = JSON.parse(data.endpoints_json()) as string[];
    return { secret: new RoomSecret(rawSecret), endpoints };
  } finally {
    data.free();
  }
}

export function scrubbedUrlWithoutFragment(url: string): string {
  return getWasm().wasm_scrubbed_url_without_fragment(url);
}

export interface LocationLike {
  href: string;
  hash: string;
}

export interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

/**
 * Reads a room secret from the URL `#fragment` and immediately removes the fragment
 * via `history.replaceState` so analytics, extensions, or crash reporters never capture it.
 */
export function consumeInviteFromLocation(opts?: {
  location?: LocationLike;
  history?: HistoryLike;
  param?: string;
}): RoomSecret | null {
  const loc = opts?.location ?? (typeof globalThis !== "undefined" ? (globalThis as { location?: LocationLike }).location : undefined);
  const hist = opts?.history ?? (typeof globalThis !== "undefined" ? (globalThis as { history?: HistoryLike }).history : undefined);
  if (!loc || !loc.hash) {
    return null;
  }
  try {
    return parseInviteFragment(loc.hash, opts?.param);
  } finally {
    if (hist) {
      try {
        const clean = scrubbedUrlWithoutFragment(loc.href);
        hist.replaceState(null, "", clean);
      } catch {}
    }
  }
}

/**
 * Reads a room secret and optional operator endpoint list from the URL `#fragment`
 * and immediately removes the fragment via `history.replaceState`.
 */
export function consumeMultiInviteFromLocation(opts?: {
  location?: LocationLike;
  history?: HistoryLike;
  param?: string;
}): InviteData | null {
  const loc = opts?.location ?? (typeof globalThis !== "undefined" ? (globalThis as { location?: LocationLike }).location : undefined);
  const hist = opts?.history ?? (typeof globalThis !== "undefined" ? (globalThis as { history?: HistoryLike }).history : undefined);
  if (!loc || !loc.hash) {
    return null;
  }
  try {
    return parseMultiInviteFragment(loc.hash, opts?.param);
  } finally {
    if (hist) {
      try {
        const clean = scrubbedUrlWithoutFragment(loc.href);
        hist.replaceState(null, "", clean);
      } catch {}
    }
  }
}
