import { sha256 } from "@noble/hashes/sha2";

const encoder = new TextEncoder();

export const ENV_LINK_NAMESPACE = "env";
export const ENV_LINK_PROTOCOL = "t3-env";

export interface ShortEnvLink {
  readonly code: string;
}

/**
 * Deterministic 8-character lowercase base36 code for an environmentId using the
 * first 48 bits of SHA-256 (matching `threadCode` in `./threadShortId.ts`).
 */
export function envCode(environmentId: string): string {
  const bytes = sha256(encoder.encode(environmentId));
  let value = 0;
  for (const byte of bytes.subarray(0, 6)) value = value * 256 + byte;
  return (value % 36 ** 8).toString(36).padStart(8, "0");
}

/**
 * Picks the shortest 6–8 character prefix of `code` that does not collide with
 * any other code in `peers`.
 */
export function uniqueEnvCode(code: string, peers: readonly string[]): string | undefined {
  for (let size = 6; size <= 8; size++) {
    const prefix = code.slice(0, size);
    if (!peers.some((other) => other.startsWith(prefix))) return prefix;
  }
  return undefined;
}

export function shortEnvLink(code: string): string {
  return `t3://${ENV_LINK_NAMESPACE}/${code}`;
}

export function parseShortEnvId(value: string): ShortEnvLink | undefined {
  const match = /^(?:t3:\/\/env\/)?([a-z0-9]{6,8})$/iu.exec(value);
  if (!match) return undefined;
  return { code: match[1]!.toLowerCase() };
}
