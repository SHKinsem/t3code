import { sha256 } from "@noble/hashes/sha2";

import { ENV_LINK_NAMESPACE } from "./envShortId.ts";

const encoder = new TextEncoder();

// 48 bits fit exactly in a JS number. The project scopes lookup, so peers can
// use their own project ids without changing a thread's code.
export function threadCode(environmentId: string, threadId: string): string {
  const bytes = sha256(encoder.encode(JSON.stringify([environmentId, threadId])));
  let value = 0;
  for (const byte of bytes.subarray(0, 6)) value = value * 256 + byte;
  return (value % 36 ** 8).toString(36).padStart(8, "0");
}

export function uniqueThreadCode(code: string, peers: readonly string[]): string | undefined {
  for (let size = 6; size <= 8; size++) {
    const prefix = code.slice(0, size);
    if (!peers.some((other) => other.startsWith(prefix))) return prefix;
  }
  return undefined;
}

export function shortThreadLink(code: string, projectId?: string): string {
  return projectId === undefined ? `t3://${code}` : `t3://${encodeURIComponent(projectId)}/${code}`;
}

export function parseShortThreadId(value: string) {
  const match = /^(?:t3:\/\/(?:([^/]+)\/)?)?([a-z0-9]{6,8})$/iu.exec(value);
  if (!match) return undefined;
  try {
    const projectId = match[1] === undefined ? undefined : decodeURIComponent(match[1]);
    // Reserve `t3://env/<code>` for environment short links so it never parses as projectId="env".
    if (projectId !== undefined && projectId.toLowerCase() === ENV_LINK_NAMESPACE) {
      return undefined;
    }
    return {
      projectId,
      code: match[2]!.toLowerCase(),
    };
  } catch {
    return undefined;
  }
}
