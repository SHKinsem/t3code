// oxlint-disable effecttsgo/node-builtin-import -- Spill security requires synchronous SHA-256 segment hashing, lstat symlink verification, private permissions (0700/0600), and O_CREAT|O_EXCL|O_NOFOLLOW exclusive file creation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

export const DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES = 24 * 1024;
export const DEFAULT_TOOL_OUTPUT_MAX_INLINE_LINES = 250;
export const DEFAULT_SPILL_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SPILL_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SPILL_TTL_MS = 24 * 60 * 60 * 1000;
export const TOOL_OUTPUT_SPILL_DIR_NAME = "tool-output-spill";

const DEFAULT_HEAD_LINES = 40;
const DEFAULT_TAIL_LINES = 60;
const DEFAULT_MAX_ERROR_LINES = 25;
const MAX_LINE_PREVIEW_CODE_POINTS = 400;
const ELLIPSIS = "…";
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS, "utf8");

const KEY_ERROR_LINE_PATTERN =
  /\b(?:error|err!|fail|failed|failure|exception|traceback|panic|fatal|assertionerror|syntaxerror|typeerror|referenceerror|unhandled|segfault|ts\d{4}|e[a-z]{3,})\b|^\s*(?:✗|×|✖|FAIL\s|ERROR\s|E\s{2,})/i;

const SENSITIVE_TOOL_NAME_PATTERN =
  /(?:^|[_.:-])(?:secret|secrets|credential|credentials|password|passwd|token|auth|keychain)(?:$|[_.:-])/i;

const SENSITIVE_LITERAL_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`]+/gi,
  /(\b(?:Set-Cookie|Cookie)\s*:\s*)[^\r\n]+/gi,
];

/**
 * High-confidence explicit credential suffixes that are always treated as credentials
 * even when concatenated without separators (e.g. `dbpassword`, `userpasswd`, `appsecret`,
 * `myapikey`, `accesstoken`, `refreshtoken`, `authtoken`, `clientsecret`, `privatekey`).
 */
const EXPLICIT_CREDENTIAL_SUFFIXES: ReadonlyArray<string> = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "authorization",
  "cookie",
  "apikey",
  "secretkey",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "sessiontoken",
  "secrettoken",
  "bearertoken",
  "apitoken",
  "oauthtoken",
  "bottoken",
  "csrftoken",
  "xsrftoken",
  "jwttoken",
];

/** Exact credential words that would risk substring false positives as arbitrary suffixes (e.g. `validtoken`). */
const EXPLICIT_CREDENTIAL_EXACT_WORDS = new Set(["idtoken"]);

const SENSITIVE_KEY_PREFIX_WORDS = new Set(["api", "secret", "private"]);

/** Prefixes that qualify `token` as an explicit credential (so numeric values are never exempted). */
const EXPLICIT_TOKEN_PREFIX_WORDS = new Set([
  "access",
  "refresh",
  "id",
  "auth",
  "session",
  "secret",
  "bearer",
  "api",
  "oauth",
  "bot",
  "csrf",
  "xsrf",
  "jwt",
  "private",
  "personal",
  "client",
  "service",
  "webhook",
  "signing",
  "pat",
]);

/** Parent object segments that qualify `.token` (e.g. `auth.token`) as an explicit credential. */
const EXPLICIT_TOKEN_PARENT_WORDS = new Set([
  ...EXPLICIT_TOKEN_PREFIX_WORDS,
  "credential",
  "credentials",
  "creds",
]);

/** Suffixes of a preceding word that still identify an explicit `*_token` credential (e.g. `myaccess_token`). */
const EXPLICIT_TOKEN_PREFIX_SUFFIXES: ReadonlyArray<string> = [
  "access",
  "refresh",
  "auth",
  "session",
  "secret",
  "bearer",
  "oauth",
];

/** Prefixes that qualify singular `token` as LLM usage/counting metadata rather than a credential. */
const NON_CREDENTIAL_TOKEN_PREFIXES = new Set([
  "input",
  "output",
  "cached",
  "uncached",
  "total",
  "max",
  "min",
  "prompt",
  "completion",
  "reasoning",
  "context",
  "used",
  "saved",
  "billed",
  "billable",
  "remaining",
  "available",
  "estimated",
  "creation",
  "usage",
]);

const NON_SECRET_UNQUOTED_VALUES = new Set([
  "null",
  "undefined",
  "true",
  "false",
  "nan",
  "infinity",
  "none",
  "nil",
  "string",
  "number",
  "boolean",
  "unknown",
  "any",
  "never",
  "void",
  "object",
  "symbol",
  "bigint",
  "bearer",
  "basic",
  "[redacted]",
  "redacted",
  "<redacted>",
]);

const NUMERIC_LITERAL_PATTERN = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const SENSITIVE_KEY_SUFFIX =
  "(?:password|passwd|passphrase|secret|authorization|cookie|(?:api|secret|private)[_$-]*key|token)";

/** Fast stateless pre-check so inputs without any candidate key suffix skip full field scanning. */
const SENSITIVE_KEY_HINT_PATTERN = new RegExp(SENSITIVE_KEY_SUFFIX, "i");

const AUTH_SCHEME_PREFIXES: ReadonlyArray<string> = ["bearer", "basic", "token", "apikey"];

interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface ParsedQuotedKey {
  readonly rawKey: string;
  readonly end: number;
  readonly openingLen: number;
}

interface ParsedQuotedValue {
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly afterCloseQuote: number;
}

type KeyValueSeparator =
  | { readonly kind: "="; readonly afterOp: number }
  | { readonly kind: ":"; readonly afterOp: number };

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 /* space */ || code === 9; /* \t */
}

function isVerticalWhitespace(code: number): boolean {
  return (
    code === 10 /* \n */ ||
    code === 13 /* \r */ ||
    code === 11 /* \v */ ||
    code === 12 /* \f */ ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isUnicodeSpace(code: number): boolean {
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isAnyWhitespace(code: number): boolean {
  return isHorizontalWhitespace(code) || isVerticalWhitespace(code) || isUnicodeSpace(code);
}

function isBoundaryChar(code: number): boolean {
  return (
    code === 10 /* \n */ ||
    code === 13 /* \r */ ||
    code === 59 /* ; */ ||
    code === 44 /* , */ ||
    code === 123 /* { */ ||
    code === 125 /* } */ ||
    code === 40 /* ( */ ||
    code === 41 /* ) */ ||
    code === 91 /* [ */ ||
    code === 93 /* ] */ ||
    code === 38 /* & */ ||
    code === 124 /* | */ ||
    code === 63 /* ? */ ||
    code === 60 /* < */ ||
    code === 62 /* > */ ||
    code === 33 /* ! */
  );
}

function isRhsTerminatorChar(code: number): boolean {
  return (
    code === 10 /* \n */ ||
    code === 13 /* \r */ ||
    code === 59 /* ; */ ||
    code === 44 /* , */ ||
    code === 125 /* } */ ||
    code === 41 /* ) */ ||
    code === 93 /* ] */ ||
    code === 38 /* & */ ||
    code === 124 /* | */ ||
    code === 63 /* ? */ ||
    code === 60 /* < */ ||
    code === 62 /* > */
  );
}

function isIdentStartChar(code: number): boolean {
  return isAsciiUpper(code) || isAsciiLower(code) || code === 95 /* _ */ || code === 36; /* $ */
}

function isKeyChar(code: number): boolean {
  return (
    isAsciiUpper(code) ||
    isAsciiLower(code) ||
    isAsciiDigit(code) ||
    code === 95 /* _ */ ||
    code === 36 /* $ */ ||
    code === 46 /* . */ ||
    code === 45 /* - */
  );
}

function isPrevWordChar(code: number): boolean {
  // Forbids starting an unquoted key mid-word (e.g. `123token=foo`) while allowing `.` after
  // `)` or `]` (e.g. `items[0].password = "secret"` or `getAuth().token = "secret"`).
  return (
    isAsciiUpper(code) ||
    isAsciiLower(code) ||
    isAsciiDigit(code) ||
    code === 95 /* _ */ ||
    code === 36 /* $ */ ||
    code === 45 /* - */
  );
}

function isUnquotedValueChar(code: number): boolean {
  // Mirrors [^\s"'`\\,;{}[\]()<>&]
  if (code <= 32) return false;
  if (
    code === 34 /* " */ ||
    code === 38 /* & */ ||
    code === 39 /* ' */ ||
    code === 40 /* ( */ ||
    code === 41 /* ) */ ||
    code === 44 /* , */ ||
    code === 59 /* ; */ ||
    code === 60 /* < */ ||
    code === 62 /* > */ ||
    code === 91 /* [ */ ||
    code === 92 /* \ */ ||
    code === 93 /* ] */ ||
    code === 96 /* ` */ ||
    code === 123 /* { */ ||
    code === 125 /* } */
  ) {
    return false;
  }
  if (isVerticalWhitespace(code) || isUnicodeSpace(code)) {
    return false;
  }
  return true;
}

/** O(n) single-pass identifier tokenizer without backtracking regexes. */
function splitIdentifierWords(identifier: string): ReadonlyArray<string> {
  const words: Array<string> = [];
  let start = -1;
  const length = identifier.length;
  for (let i = 0; i < length; i += 1) {
    const code = identifier.charCodeAt(i);
    if (code === 95 /* _ */ || code === 45 /* - */ || code === 36 /* $ */) {
      if (start !== -1) {
        words.push(identifier.slice(start, i).toLowerCase());
        start = -1;
      }
      continue;
    }
    if (start === -1) {
      start = i;
      continue;
    }
    if (isAsciiUpper(code)) {
      const prev = identifier.charCodeAt(i - 1);
      const next = i + 1 < length ? identifier.charCodeAt(i + 1) : -1;
      if (isAsciiLower(prev) || isAsciiDigit(prev) || (isAsciiUpper(prev) && isAsciiLower(next))) {
        words.push(identifier.slice(start, i).toLowerCase());
        start = i;
      }
    }
  }
  if (start !== -1) {
    words.push(identifier.slice(start).toLowerCase());
  }
  return words;
}

function extractLastTwoDotSegments(rawKey: string): {
  readonly leaf: string | undefined;
  readonly parent: string | undefined;
} {
  let end = rawKey.length;
  let leaf: string | undefined;
  let parent: string | undefined;
  while (end > 0) {
    const dot = rawKey.lastIndexOf(".", end - 1);
    const segStart = dot + 1;
    if (segStart < end) {
      const segment = rawKey.slice(segStart, end);
      if (leaf === undefined) {
        leaf = segment;
      } else {
        parent = segment;
        break;
      }
    }
    end = dot;
  }
  return { leaf, parent };
}

type SensitiveFieldKeyKind = "none" | "explicit_credential" | "ambiguous_token";

function maxSensitiveFieldKeyKind(
  left: SensitiveFieldKeyKind,
  right: SensitiveFieldKeyKind,
): SensitiveFieldKeyKind {
  if (left === "explicit_credential" || right === "explicit_credential") {
    return "explicit_credential";
  }
  if (left === "ambiguous_token" || right === "ambiguous_token") {
    return "ambiguous_token";
  }
  return "none";
}

function hasExplicitCredentialSuffix(word: string): boolean {
  if (EXPLICIT_CREDENTIAL_EXACT_WORDS.has(word)) return true;
  for (const suffix of EXPLICIT_CREDENTIAL_SUFFIXES) {
    if (word.endsWith(suffix)) return true;
  }
  return false;
}

function classifySensitiveFieldKey(rawKey: string): SensitiveFieldKeyKind {
  const { leaf, parent } = extractLastTwoDotSegments(rawKey);
  if (leaf === undefined) return "none";
  const words = splitIdentifierWords(leaf);
  const last = words.at(-1);
  if (last === undefined) return "none";
  if (hasExplicitCredentialSuffix(last)) return "explicit_credential";
  if (last === "key") {
    const prev = words.at(-2);
    if (
      prev !== undefined &&
      (SENSITIVE_KEY_PREFIX_WORDS.has(prev) ||
        prev.endsWith("api") ||
        prev.endsWith("secret") ||
        prev.endsWith("private"))
    ) {
      return "explicit_credential";
    }
    return "none";
  }
  if (last === "token") {
    const prev = words.at(-2);
    if (prev !== undefined) {
      if (NON_CREDENTIAL_TOKEN_PREFIXES.has(prev)) {
        return "none";
      }
      if (
        EXPLICIT_TOKEN_PREFIX_WORDS.has(prev) ||
        EXPLICIT_TOKEN_PREFIX_SUFFIXES.some((suffix) => prev.endsWith(suffix))
      ) {
        return "explicit_credential";
      }
      return "ambiguous_token";
    }
    if (parent !== undefined) {
      const parentWords = splitIdentifierWords(parent);
      const parentLast = parentWords.at(-1);
      if (parentLast !== undefined) {
        if (NON_CREDENTIAL_TOKEN_PREFIXES.has(parentLast)) {
          return "none";
        }
        if (
          EXPLICIT_TOKEN_PARENT_WORDS.has(parentLast) ||
          EXPLICIT_TOKEN_PREFIX_SUFFIXES.some((suffix) => parentLast.endsWith(suffix))
        ) {
          return "explicit_credential";
        }
      }
    }
    return "ambiguous_token";
  }
  return "none";
}

function isSensitiveQuotedValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  return trimmed.length > 0 && trimmed !== "[REDACTED]" && trimmed !== "<REDACTED>";
}

function isSensitiveUnquotedValue(rawValue: string, allowNumericExemption: boolean): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length < 4) return false;
  if (allowNumericExemption && NUMERIC_LITERAL_PATTERN.test(trimmed)) return false;
  if (NON_SECRET_UNQUOTED_VALUES.has(trimmed.toLowerCase())) return false;
  return true;
}

function parseQuotedKeyAt(text: string, start: number): ParsedQuotedKey | null {
  const len = text.length;
  if (start >= len) return null;
  const first = text.charCodeAt(start);

  let openingLen = 1;
  let isEscapedDouble = false;
  if (first === 92 /* \ */) {
    if (start + 1 >= len || text.charCodeAt(start + 1) !== 34 /* " */) return null;
    openingLen = 2;
    isEscapedDouble = true;
  } else if (first !== 34 /* " */ && first !== 39 /* ' */) {
    return null;
  }

  const keyStart = start + openingLen;
  let cursor = keyStart;
  while (cursor < len && isKeyChar(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === keyStart) return null;

  let afterClose: number;
  if (isEscapedDouble) {
    if (
      cursor + 1 >= len ||
      text.charCodeAt(cursor) !== 92 /* \ */ ||
      text.charCodeAt(cursor + 1) !== 34 /* " */
    ) {
      return null;
    }
    afterClose = cursor + 2;
  } else {
    if (cursor >= len || text.charCodeAt(cursor) !== first) return null;
    afterClose = cursor + 1;
  }

  // Optional closing bracket from bracket property access (e.g. `obj["token"] = ...`).
  if (afterClose < len && text.charCodeAt(afterClose) === 93 /* ] */) {
    afterClose += 1;
  }

  return {
    rawKey: text.slice(keyStart, cursor),
    end: afterClose,
    openingLen,
  };
}

function tryParseBracketKey(
  text: string,
  bracketPos: number,
): { readonly key: string; readonly nextPos: number } | null {
  const len = text.length;
  if (bracketPos >= len || text.charCodeAt(bracketPos) !== 91 /* [ */) return null;
  const parsed = parseQuotedKeyAt(text, bracketPos + 1);
  if (parsed === null || text.charCodeAt(parsed.end - 1) !== 93 /* ] */) return null;
  return { key: parsed.rawKey, nextPos: parsed.end };
}

function parseUnquotedKeyAt(
  text: string,
  start: number,
  allowCliDashPrefix: boolean,
): { readonly rawKey: string; readonly end: number; readonly endedWithDash: boolean } | null {
  const len = text.length;
  let cursor = start;
  if (cursor >= len) return null;
  const first = text.charCodeAt(cursor);
  if (first === 45 /* - */) {
    if (!allowCliDashPrefix) return null;
    cursor += 1;
    if (cursor < len && text.charCodeAt(cursor) === 45 /* - */) {
      cursor += 1;
    }
    if (cursor >= len || !isIdentStartChar(text.charCodeAt(cursor))) return null;
  } else if (!isIdentStartChar(first)) {
    return null;
  }

  const keyStart = cursor;
  cursor += 1;
  while (cursor < len && isKeyChar(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  let rawKey = text.slice(keyStart, cursor);
  let endedWithDash = text.charCodeAt(cursor - 1) === 45; /* - */

  // Support bracket and chained dot property paths such as `auth["token"]` or `cfg['api_key']`.
  while (cursor < len) {
    const ch = text.charCodeAt(cursor);
    if (ch === 91 /* [ */) {
      const bracket = tryParseBracketKey(text, cursor);
      if (bracket === null) break;
      rawKey = `${rawKey}.${bracket.key}`;
      cursor = bracket.nextPos;
      endedWithDash = false;
    } else if (ch === 46 /* . */ && cursor + 1 < len && isKeyChar(text.charCodeAt(cursor + 1))) {
      const dotStart = cursor;
      cursor += 1;
      while (cursor < len && isKeyChar(text.charCodeAt(cursor))) {
        cursor += 1;
      }
      rawKey = `${rawKey}${text.slice(dotStart, cursor)}`;
      endedWithDash = text.charCodeAt(cursor - 1) === 45; /* - */
    } else {
      break;
    }
  }

  return { rawKey, end: cursor, endedWithDash };
}

function matchKeyValueSeparator(
  text: string,
  pos: number,
  attachedDashBeforeOp: boolean,
): KeyValueSeparator | null {
  const len = text.length;
  if (pos >= len) return null;
  const code = text.charCodeAt(pos);
  if (code === 61 /* = */) {
    if (attachedDashBeforeOp) return null; // Reject compound `-=`
    const next = pos + 1 < len ? text.charCodeAt(pos + 1) : -1;
    if (next === 61 /* == */ || next === 62 /* => */) return null;
    return { kind: "=", afterOp: pos + 1 };
  }
  if (code === 58 /* : */) {
    const next = pos + 1 < len ? text.charCodeAt(pos + 1) : -1;
    if (next === 58 /* :: */) return null;
    if (next === 47 /* / */ && pos + 2 < len && text.charCodeAt(pos + 2) === 47 /* // */) {
      return null; // Reject URL scheme `://`
    }
    return { kind: ":", afterOp: pos + 1 };
  }
  return null;
}

function isQuoteValueStartAt(text: string, pos: number): boolean {
  const len = text.length;
  if (pos >= len) return false;
  const code = text.charCodeAt(pos);
  return (
    code === 34 /* " */ ||
    code === 39 /* ' */ ||
    code === 96 /* ` */ ||
    (code === 92 /* \ */ && pos + 1 < len && text.charCodeAt(pos + 1) === 34) /* \" */
  );
}

function isCommentStartAt(text: string, pos: number): boolean {
  const len = text.length;
  if (pos >= len) return false;
  const code = text.charCodeAt(pos);
  if (code === 35 /* # */) return true;
  if (code === 47 /* / */ && pos + 1 < len) {
    const next = text.charCodeAt(pos + 1);
    return next === 47 /* // */ || next === 42; /* /* */
  }
  return false;
}

function isUpperEnvKey(rawKey: string): boolean {
  let hasUpper = false;
  for (let idx = 0; idx < rawKey.length; idx += 1) {
    const code = rawKey.charCodeAt(idx);
    if (isAsciiUpper(code)) {
      hasUpper = true;
      continue;
    }
    if (isAsciiDigit(code) || code === 95 /* _ */) {
      continue;
    }
    return false;
  }
  return hasUpper;
}

function isPlainBase64Candidate(rawKey: string): boolean {
  if (rawKey.includes(".") || rawKey.includes("[") || rawKey.includes("$")) return false;
  return classifySensitiveFieldKey(rawKey) === "none";
}

function startsAssignmentAt(
  text: string,
  pos: number,
  requireUnspacedOp: boolean,
  allowColonOp: boolean,
): boolean {
  const len = text.length;
  if (pos >= len) return false;
  const first = text.charCodeAt(pos);

  if (
    first === 34 /* " */ ||
    first === 39 /* ' */ ||
    (first === 92 /* \ */ && pos + 1 < len && text.charCodeAt(pos + 1) === 34) /* \" */
  ) {
    const parsedKey = parseQuotedKeyAt(text, pos);
    if (parsedKey === null) return false;
    let opPos = parsedKey.end;
    if (!requireUnspacedOp) {
      while (opPos < len && isHorizontalWhitespace(text.charCodeAt(opPos))) {
        opPos += 1;
      }
    }
    const sep = matchKeyValueSeparator(text, opPos, false);
    return sep !== null && (sep.kind === "=" || allowColonOp);
  }

  if (isIdentStartChar(first) || first === 45 /* - */) {
    const parsedKey = parseUnquotedKeyAt(text, pos, true);
    if (parsedKey === null) return false;
    let opPos = parsedKey.end;
    if (!requireUnspacedOp) {
      while (opPos < len && isHorizontalWhitespace(text.charCodeAt(opPos))) {
        opPos += 1;
      }
    }
    const sep = matchKeyValueSeparator(
      text,
      opPos,
      parsedKey.endedWithDash && opPos === parsedKey.end,
    );
    if (sep === null) return false;
    if (sep.kind === "=") {
      return (
        !requireUnspacedOp ||
        sep.afterOp >= len ||
        !isHorizontalWhitespace(text.charCodeAt(sep.afterOp))
      );
    }
    return allowColonOp && opPos === parsedKey.end;
  }

  return false;
}

/**
 * Single-step lookahead checking whether the right-hand side of a `=` (or spaced/quoted `:`)
 * begins another assignment `nextKey = <valid-rhs>`. Because the main scanner immediately
 * advances to the returned `keyStart`, each character is visited O(1) times overall (O(n)).
 */
function peekChainedAssignment(
  text: string,
  { afterOp, kind: opKind }: KeyValueSeparator,
  effectiveSensitivity: SensitiveFieldKeyKind,
  isEnvCredential: boolean,
  hasBarePrefix: boolean,
  openQuotes: ReadonlySet<number>,
): {
  readonly keyStart: number;
  readonly possiblePaddingEnd?: number;
  readonly compactKeyLength?: number;
} | null {
  const len = text.length;
  let keyStart = afterOp;
  while (keyStart < len && isHorizontalWhitespace(text.charCodeAt(keyStart))) {
    keyStart += 1;
  }
  if (keyStart >= len || !isIdentStartChar(text.charCodeAt(keyStart))) return null;

  const hasSpaceAfterFirstOp = keyStart > afterOp;
  const nextKey = parseUnquotedKeyAt(text, keyStart, false);
  if (nextKey === null) return null;

  let nextOpPos = nextKey.end;
  while (nextOpPos < len && isHorizontalWhitespace(text.charCodeAt(nextOpPos))) {
    nextOpPos += 1;
  }
  if (nextOpPos >= len || text.charCodeAt(nextOpPos) !== 61 /* = */) return null;
  const hasSpaceBeforeSecondEq = nextOpPos > nextKey.end;
  if (nextKey.endedWithDash && !hasSpaceBeforeSecondEq) return null;

  const afterNextEq = nextOpPos + 1;
  if (afterNextEq < len) {
    const afterChar = text.charCodeAt(afterNextEq);
    if (afterChar === 61 /* == */ || afterChar === 62 /* => */) return null;
  }

  let rhsStart = afterNextEq;
  let rhsCrossedNewline = false;
  while (rhsStart < len && isAnyWhitespace(text.charCodeAt(rhsStart))) {
    if (isVerticalWhitespace(text.charCodeAt(rhsStart))) {
      rhsCrossedNewline = true;
    }
    rhsStart += 1;
  }
  const hasSpaceAfterSecondEq = rhsStart > afterNextEq;

  // Require a valid non-terminating, non-comment RHS after the second `=`; across a newline,
  // only quoted/backtick values may continue the chain (e.g. `auth.token = cached =\n  "secret"`).
  if (rhsStart >= len) return null;
  const rhsChar = text.charCodeAt(rhsStart);
  const rhsIsQuoted = isQuoteValueStartAt(text, rhsStart);
  if (rhsCrossedNewline) {
    if (!rhsIsQuoted || startsAssignmentAt(text, rhsStart, true, true)) return null;
  } else {
    if (isRhsTerminatorChar(rhsChar) || isCommentStartAt(text, rhsStart)) return null;
  }

  if (rhsIsQuoted) {
    const quoted = parseQuotedValueAt(text, rhsStart);
    if (quoted === null) return null;
    // A separator can include the next unquoted key (`" , user: "alice"`).
    // Check the enclosing string so a real quoted secret like " ,value=" still matches.
    if (!hasSpaceBeforeSecondEq && !hasSpaceAfterSecondEq) {
      if (isRhsTerminatorChar(text.charCodeAt(quoted.contentStart))) return null;
      const trimmed = text.slice(quoted.contentStart, quoted.contentEnd).trim();
      if (
        trimmed.length > 0 &&
        isRhsTerminatorChar(trimmed.charCodeAt(0)) &&
        (openQuotes.has(rhsChar) || isBoundaryChar(trimmed.charCodeAt(trimmed.length - 1)))
      ) {
        return null;
      }
    }
  }

  if (
    opKind === "=" &&
    !hasSpaceAfterFirstOp &&
    !hasSpaceBeforeSecondEq &&
    !hasSpaceAfterSecondEq &&
    !rhsIsQuoted
  ) {
    return { keyStart, compactKeyLength: nextKey.rawKey.length };
  }

  // Standalone env/CLI/config assignments with Base64 trailing `=` padding (e.g.
  // `DB_PASSWORD=YWJjZGU= DB_USER=alice`, `DB_PASSWORD=YWJjZGU= psql ...`, or
  // `--db-password=YWJjZGU= --user=alice`) must stay a single bare value instead of chaining.
  if (
    effectiveSensitivity !== "none" &&
    !hasSpaceBeforeSecondEq &&
    hasSpaceAfterSecondEq &&
    (hasBarePrefix || isEnvCredential || nextKey.rawKey.length >= 3)
  ) {
    const plain = isPlainBase64Candidate(nextKey.rawKey);
    if (
      (hasBarePrefix || (isEnvCredential && plain)) &&
      startsAssignmentAt(text, rhsStart, false, true)
    ) {
      return null;
    }
    if (plain) {
      if (hasBarePrefix || isEnvCredential) {
        if (!rhsIsQuoted) return null;
        if (nextKey.rawKey.length >= 3 && !isUpperEnvKey(nextKey.rawKey)) return null;
        // An uppercase padded value followed by a quoted command can also look like a
        // chained assignment. Protect both values when the padding fits a Base64 quartet.
        if ((nextKey.rawKey.length + 1) % 4 === 0) {
          return { keyStart, possiblePaddingEnd: afterNextEq };
        }
      } else if (opKind === "=" && !hasSpaceAfterFirstOp) {
        if (startsAssignmentAt(text, rhsStart, false, rhsCrossedNewline)) return null;
      } else if (startsAssignmentAt(text, rhsStart, true, opKind === ":")) {
        return null;
      }
    }
  }

  if (opKind === ":") {
    const hasSpaceAroundEq = hasSpaceBeforeSecondEq || hasSpaceAfterSecondEq;
    if (!hasSpaceAroundEq && !rhsIsQuoted) return null;
  }

  return { keyStart };
}

function parseQuotedValueAt(text: string, start: number): ParsedQuotedValue | null {
  const len = text.length;
  if (start >= len) return null;
  const first = text.charCodeAt(start);

  // Escaped JSON double-quoted string: \"...\"
  if (first === 92 /* \ */ && start + 1 < len && text.charCodeAt(start + 1) === 34 /* " */) {
    const contentStart = start + 2;
    let cursor = contentStart;
    while (cursor < len) {
      const ch = text.charCodeAt(cursor);
      if (ch === 10 /* \n */ || ch === 13 /* \r */ || ch === 34 /* " */) return null;
      if (ch === 92 /* \ */) {
        if (cursor + 1 >= len) return null;
        const next = text.charCodeAt(cursor + 1);
        if (next === 34 /* " */) {
          return { contentStart, contentEnd: cursor, afterCloseQuote: cursor + 2 };
        }
        if (next === 10 /* \n */ || next === 13 /* \r */) return null;
        cursor += 2;
        continue;
      }
      cursor += 1;
    }
    return null;
  }

  // Standard single-char quote delimiter: ", ', or `
  if (first !== 34 /* " */ && first !== 39 /* ' */ && first !== 96 /* ` */) return null;
  const contentStart = start + 1;
  let cursor = contentStart;
  while (cursor < len) {
    const ch = text.charCodeAt(cursor);
    if (ch === 10 /* \n */ || ch === 13 /* \r */) return null;
    if (ch === 92 /* \ */) {
      if (cursor + 1 >= len) return null;
      const next = text.charCodeAt(cursor + 1);
      if (next === 10 /* \n */ || next === 13 /* \r */) return null;
      cursor += 2;
      continue;
    }
    if (ch === first) {
      return { contentStart, contentEnd: cursor, afterCloseQuote: cursor + 1 };
    }
    cursor += 1;
  }
  return null;
}

function matchAsciiWordIgnoreCase(text: string, start: number, lowerWord: string): boolean {
  if (start + lowerWord.length > text.length) return false;
  for (let offset = 0; offset < lowerWord.length; offset += 1) {
    let code = text.charCodeAt(start + offset);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== lowerWord.charCodeAt(offset)) return false;
  }
  return true;
}

function skipAuthSchemePrefix(text: string, valStart: number): number {
  const len = text.length;
  for (const scheme of AUTH_SCHEME_PREFIXES) {
    if (!matchAsciiWordIgnoreCase(text, valStart, scheme)) continue;
    let cursor = valStart + scheme.length;
    if (cursor >= len || !isHorizontalWhitespace(text.charCodeAt(cursor))) continue;
    while (cursor < len && isHorizontalWhitespace(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    if (
      cursor < len &&
      (isUnquotedValueChar(text.charCodeAt(cursor)) || text.startsWith("[REDACTED]", cursor))
    ) {
      return cursor;
    }
  }
  return valStart;
}

/**
 * Single-pass O(n) scanner for sensitive key-value fields; propagates max chain sensitivity across
 * forward, reverse, and mixed-space `=` chains without regex backtracking.
 */
function scanSensitiveFieldRanges(text: string, stopAtFirst: boolean): Array<TextRange> {
  const ranges: Array<TextRange> = [];
  const len = text.length;
  let i = 0;
  let chainSensitivity: SensitiveFieldKeyKind = "none";
  let barePrefixStart: number | undefined;
  // Track delimiters independently so shell quotes inside a log string cannot hide its end.
  const openQuotes = new Set<number>();

  while (i < len) {
    const code = text.charCodeAt(i);

    if (isHorizontalWhitespace(code)) {
      i += 1;
      continue;
    }

    if (isBoundaryChar(code) || code === 61 /* = */ || code === 58 /* : */) {
      if (isVerticalWhitespace(code)) openQuotes.clear();
      chainSensitivity = "none";
      i += 1;
      continue;
    }

    // Preserve escaped backslash pairs (`\\`) so `\\"` is treated as `\\` followed by a real `"`.
    if (code === 92 /* \ */ && i + 1 < len && text.charCodeAt(i + 1) === 92 /* \ */) {
      chainSensitivity = "none";
      i += 2;
      continue;
    }

    let rawKey: string | undefined;
    let sep: KeyValueSeparator | null = null;

    // 1. Potential quoted key: "...", '...', or \"...\"
    if (isQuoteValueStartAt(text, i)) {
      const openingLen = code === 92 ? 2 : 1;
      const parsedKey = parseQuotedKeyAt(text, i);
      if (parsedKey !== null) {
        let opPos = parsedKey.end;
        while (opPos < len && isHorizontalWhitespace(text.charCodeAt(opPos))) {
          opPos += 1;
        }
        const matchedSep = matchKeyValueSeparator(text, opPos, false);
        if (matchedSep !== null) {
          rawKey = parsedKey.rawKey;
          sep = matchedSep;
        }
      }
      if (sep === null) {
        // Step inside the quote so embedded assignments like `{"log": "auth.token=secret"}` match.
        if (!openQuotes.delete(code)) openQuotes.add(code);
        chainSensitivity = "none";
        i += openingLen;
        continue;
      }
    } else if (
      (isIdentStartChar(code) || code === 45) /* - */ &&
      (i === 0 || !isPrevWordChar(text.charCodeAt(i - 1)))
    ) {
      // 2. Potential unquoted identifier / property path / CLI flag key.
      const parsedKey = parseUnquotedKeyAt(text, i, true);
      if (parsedKey === null) {
        chainSensitivity = "none";
        i += 1;
        continue;
      }
      let opPos = parsedKey.end;
      while (opPos < len && isHorizontalWhitespace(text.charCodeAt(opPos))) {
        opPos += 1;
      }
      const matchedSep = matchKeyValueSeparator(
        text,
        opPos,
        parsedKey.endedWithDash && opPos === parsedKey.end,
      );
      if (matchedSep === null) {
        chainSensitivity = "none";
        i = opPos;
        continue;
      }
      rawKey = parsedKey.rawKey;
      sep = matchedSep;
    } else {
      chainSensitivity = "none";
      i += 1;
      continue;
    }

    // 3. Key-value pair matched (`rawKey`, `sep`).
    const keySensitivity = classifySensitiveFieldKey(rawKey!);
    const effectiveSensitivity = maxSensitiveFieldKeyKind(chainSensitivity, keySensitivity);
    const isEnvCredential =
      effectiveSensitivity === "explicit_credential" &&
      sep.kind === "=" &&
      !isAnyWhitespace(text.charCodeAt(sep.afterOp)) &&
      (isUpperEnvKey(rawKey!) || rawKey!.includes("-"));

    // Chained assignment: inherit max sensitivity and advance straight to the next LHS key.
    const chain = peekChainedAssignment(
      text,
      sep,
      effectiveSensitivity,
      isEnvCredential,
      barePrefixStart !== undefined,
      openQuotes,
    );
    if (chain !== null) {
      if (chain.possiblePaddingEnd !== undefined) {
        ranges.push({ start: barePrefixStart ?? chain.keyStart, end: chain.possiblePaddingEnd });
        if (stopAtFirst) return ranges;
      }
      // A bare credential such as v1=abc or a=b=c must be checked as a whole.
      // Defer the decision until we know the chain doesn't end in a quoted assignment.
      if (chain.compactKeyLength === undefined) {
        barePrefixStart = undefined;
      } else if (effectiveSensitivity !== "none" && chain.compactKeyLength < 3) {
        barePrefixStart ??= chain.keyStart;
      }
      chainSensitivity = effectiveSensitivity;
      i = chain.keyStart;
      continue;
    }

    // Terminal value reached; reset chain state before evaluating the value.
    chainSensitivity = "none";
    const prefixStart = barePrefixStart;
    barePrefixStart = undefined;

    // Non-sensitive key at terminal position: advance only past the separator so nested objects
    // and string values (e.g. `{"log": "auth.token=secret"}`, `{ auth: { token: ... } }`) are scanned.
    if (effectiveSensitivity === "none") {
      i = sep.afterOp;
      continue;
    }

    let valStart = sep.afterOp;
    let crossedNewline = false;
    while (valStart < len && isAnyWhitespace(text.charCodeAt(valStart))) {
      if (isVerticalWhitespace(text.charCodeAt(valStart))) {
        crossedNewline = true;
      }
      valStart += 1;
    }
    if (valStart >= len) {
      i = valStart;
      continue;
    }

    if (
      isQuoteValueStartAt(text, valStart) &&
      (!crossedNewline || !startsAssignmentAt(text, valStart, true, true))
    ) {
      const valFirst = text.charCodeAt(valStart);
      const quoted = parseQuotedValueAt(text, valStart);
      if (quoted === null) {
        // Unclosed quote before EOL/EOF: step past opening delimiter so inner text is still scanned.
        i = valStart + (valFirst === 92 ? 2 : 1);
        continue;
      }
      const rawValue = text.slice(quoted.contentStart, quoted.contentEnd);
      if (isSensitiveQuotedValue(rawValue)) {
        ranges.push({ start: quoted.contentStart, end: quoted.contentEnd });
        if (stopAtFirst) return ranges;
      }
      i = quoted.afterCloseQuote;
      continue;
    }

    // Bare (unquoted) values must never cross a line break and swallow the next line
    // (e.g. `DB_PASSWORD=\nDB_USER=alice`).
    if (crossedNewline) {
      i = valStart;
      continue;
    }

    // Unquoted terminal value (preserving optional `Bearer` / `Basic` / `Token` / `ApiKey` scheme).
    const valueStart = skipAuthSchemePrefix(text, valStart);
    let bareEnd = valueStart;
    while (bareEnd < len && isUnquotedValueChar(text.charCodeAt(bareEnd))) {
      bareEnd += 1;
    }
    if (bareEnd === valueStart) {
      // E.g. `token = { ... }`, `token = (...)`, or `token = [REDACTED]`: land on delimiter to scan inside.
      i = valueStart;
      continue;
    }

    const bareStart = prefixStart ?? valueStart;
    const rawValue = text.slice(bareStart, bareEnd);
    if (
      (isEnvCredential && rawValue.endsWith("=")) ||
      isSensitiveUnquotedValue(rawValue, effectiveSensitivity === "ambiguous_token")
    ) {
      ranges.push({ start: bareStart, end: bareEnd });
      if (stopAtFirst) return ranges;
    }
    i = bareEnd;
  }

  return ranges;
}

const READ_CONTINUATION_SUFFIX = /^(.*?)[\\/]?#byteOffset=(\d+)$/;

// A regular file cannot have a child, so a sibling named `file#byteOffset=N` cannot
// shadow this selector. Continue accepting the original suffix on read.
export function formatReadContinuationPath(filePath: string, byteOffset: number): string {
  const offset = Math.max(0, Math.floor(byteOffset));
  return offset > 0 ? `${filePath}/#byteOffset=${offset}` : filePath;
}

/** Parses a `#byteOffset=<N>` continuation selector from a read path when present. */
export function parseReadContinuationPath(
  requestPath: string,
): { readonly filePath: string; readonly byteOffset: number } | null {
  const match = READ_CONTINUATION_SUFFIX.exec(requestPath);
  if (match === null) return null;
  const filePath = match[1]!;
  const parsed = Number.parseInt(match[2]!, 10);
  if (filePath.length === 0 || !Number.isSafeInteger(parsed) || parsed < 0) return null;
  return { filePath, byteOffset: parsed };
}

export interface ToolOutputSummaryOptions {
  readonly maxInlineBytes?: number | undefined;
  readonly maxInlineLines?: number | undefined;
  readonly headLines?: number | undefined;
  readonly tailLines?: number | undefined;
  readonly maxErrorLines?: number | undefined;
  /** File path where the full output lives (either original file or spill file). */
  readonly filePath?: string | undefined;
  /** Optional hint explaining how to read specific line ranges back on demand. */
  readonly readHint?: string | undefined;
}

export interface SummarizedToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly totalBytes: number;
  readonly errorLinesExtracted: number;
  readonly sensitiveRedacted?: boolean | undefined;
}

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** Slices at most `maxCodePoints` full Unicode code points without splitting UTF-16 surrogate pairs. */
export function sliceCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  let index = 0;
  let count = 0;
  while (index < text.length && count < maxCodePoints) {
    const codePoint = text.codePointAt(index)!;
    index += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return index >= text.length ? text : text.slice(0, index);
}

/**
 * Slices a prefix of `text` whose UTF-8 byte length is strictly <= `maxBytes`,
 * always ending on a complete Unicode code-point boundary (never producing lone surrogates).
 */
export function sliceUtf8ByCodePoints(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly bytes: number; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", bytes: 0, truncated: text.length > 0 };
  }
  const fullBytes = Buffer.byteLength(text, "utf8");
  if (fullBytes <= maxBytes) {
    return { text, bytes: fullBytes, truncated: false };
  }
  let index = 0;
  let bytes = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const stepBytes = utf8CodePointBytes(codePoint);
    if (bytes + stepBytes > maxBytes) break;
    bytes += stepBytes;
    index += codePoint > 0xffff ? 2 : 1;
  }
  return {
    text: text.slice(0, index),
    bytes,
    truncated: index < text.length,
  };
}

/**
 * Slices `text` starting at or after `byteOffset` (aligned forward to a full Unicode code-point
 * boundary) with a strict UTF-8 byte cap `maxBytes`.
 */
export function sliceUtf8FromByteOffset(
  text: string,
  byteOffset: number,
  maxBytes: number,
): {
  readonly text: string;
  readonly startByteOffset: number;
  readonly endByteOffset: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
} {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const targetStart = Math.max(0, Math.floor(byteOffset));
  if (targetStart >= totalBytes || maxBytes <= 0) {
    return {
      text: "",
      startByteOffset: Math.min(targetStart, totalBytes),
      endByteOffset: Math.min(targetStart, totalBytes),
      totalBytes,
      truncated: targetStart < totalBytes,
    };
  }
  let index = 0;
  let currentBytes = 0;
  while (index < text.length && currentBytes < targetStart) {
    const codePoint = text.codePointAt(index)!;
    currentBytes += utf8CodePointBytes(codePoint);
    index += codePoint > 0xffff ? 2 : 1;
  }
  const startIndex = index;
  const startByteOffset = currentBytes;
  let sliceBytes = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const stepBytes = utf8CodePointBytes(codePoint);
    if (sliceBytes + stepBytes > maxBytes) break;
    sliceBytes += stepBytes;
    index += codePoint > 0xffff ? 2 : 1;
  }
  const endByteOffset = startByteOffset + sliceBytes;
  return {
    text: text.slice(startIndex, index),
    startByteOffset,
    endByteOffset,
    totalBytes,
    truncated: endByteOffset < totalBytes,
  };
}

function clipLine(line: string, maxBytes?: number): string {
  const cpClipped = sliceCodePoints(line, MAX_LINE_PREVIEW_CODE_POINTS - 1);
  let candidate = cpClipped.length < line.length ? `${cpClipped}${ELLIPSIS}` : line;
  if (maxBytes === undefined) return candidate;
  if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  if (maxBytes <= ELLIPSIS_BYTES) {
    return sliceUtf8ByCodePoints(candidate, maxBytes).text;
  }
  const body = sliceUtf8ByCodePoints(line, maxBytes - ELLIPSIS_BYTES).text;
  candidate = `${body}${ELLIPSIS}`;
  return candidate;
}

function fitBudget(
  lines: ReadonlyArray<string>,
  startLineNumber: number,
  budgetBytes: number,
): {
  readonly rendered: string;
  readonly count: number;
} {
  if (budgetBytes <= 0 || lines.length === 0) return { rendered: "", count: 0 };
  const kept: Array<string> = [];
  let bytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const prefix = `L${startLineNumber + index}: `;
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    const availableForLine = budgetBytes - bytes - separatorBytes - prefixBytes;
    if (availableForLine <= 0) break;
    const formatted = `${prefix}${clipLine(lines[index]!, availableForLine)}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + separatorBytes;
    if (bytes + lineBytes > budgetBytes) break;
    kept.push(formatted);
    bytes += lineBytes;
  }
  return { rendered: kept.join("\n"), count: kept.length };
}

function fitTailBudget(
  lines: ReadonlyArray<string>,
  startLineNumber: number,
  budgetBytes: number,
): {
  readonly rendered: string;
  readonly startIndex: number;
} {
  if (budgetBytes <= 0 || lines.length === 0) return { rendered: "", startIndex: lines.length };
  const kept: Array<string> = [];
  let bytes = 0;
  let startIndex = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const prefix = `L${startLineNumber + index}: `;
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    const availableForLine = budgetBytes - bytes - separatorBytes - prefixBytes;
    if (availableForLine <= 0) break;
    const formatted = `${prefix}${clipLine(lines[index]!, availableForLine)}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + separatorBytes;
    if (bytes + lineBytes > budgetBytes) break;
    kept.unshift(formatted);
    bytes += lineBytes;
    startIndex = index;
  }
  return { rendered: kept.join("\n"), startIndex };
}

/** True when a tool name indicates credential/secret retrieval that must never spill to disk. */
export function isSensitiveToolName(toolName: string | undefined): boolean {
  if (toolName === undefined || toolName.trim().length === 0) return false;
  return SENSITIVE_TOOL_NAME_PATTERN.test(toolName.trim());
}

/** Detects high-confidence secret/credential material in tool output. */
export function containsSensitiveToolOutput(text: string): boolean {
  for (const pattern of SENSITIVE_LITERAL_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      pattern.lastIndex = 0;
      return true;
    }
  }
  if (!SENSITIVE_KEY_HINT_PATTERN.test(text)) {
    return false;
  }
  return scanSensitiveFieldRanges(text, true).length > 0;
}

/** Redacts detected secret/credential patterns in-place for inline previews. */
export function redactSensitiveToolOutput(text: string): string {
  let redacted = text;
  for (const pattern of SENSITIVE_LITERAL_PATTERNS) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, (match, group1?: string) => {
      if (typeof group1 === "string" && match.startsWith(group1) && group1.length < match.length) {
        return `${group1}[REDACTED]`;
      }
      return "[REDACTED]";
    });
    pattern.lastIndex = 0;
  }
  if (!SENSITIVE_KEY_HINT_PATTERN.test(redacted)) {
    return redacted;
  }

  const ranges = scanSensitiveFieldRanges(redacted, false);
  if (ranges.length === 0) {
    return redacted;
  }

  const chunks: Array<string> = [];
  let cursor = 0;
  for (const range of ranges) {
    chunks.push(redacted.slice(cursor, range.start));
    chunks.push("[REDACTED]");
    cursor = range.end;
  }
  chunks.push(redacted.slice(cursor));
  return chunks.join("");
}

/**
 * Keeps oversized logs, test runs, or large file reads from snowballing repeated prompt prefixes.
 * Returns text unchanged when within inline bounds; otherwise returns numbered head + key errors +
 * tail summary strictly bounded to `maxInlineBytes` UTF-8 bytes on valid Unicode boundaries.
 */
export function summarizeOversizedToolOutput(
  text: string,
  options: ToolOutputSummaryOptions = {},
): SummarizedToolOutput {
  const maxInlineBytes = Math.max(
    64,
    options.maxInlineBytes ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES,
  );
  const maxInlineLines = Math.max(
    1,
    options.maxInlineLines ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_LINES,
  );
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;

  if (totalBytes <= maxInlineBytes && totalLines <= maxInlineLines) {
    return {
      text,
      truncated: false,
      totalLines,
      totalBytes,
      errorLinesExtracted: 0,
    };
  }

  const header = `[Output truncated to protect context budget: ${totalLines} lines, ${totalBytes} bytes${
    options.filePath === undefined ? "" : `, full output at ${options.filePath}`
  }]`;
  const footer =
    options.readHint !== undefined
      ? options.readHint
      : options.filePath !== undefined
        ? `Read specific line ranges from ${options.filePath} on demand instead of loading the entire output.`
        : undefined;

  const headerBytes = Buffer.byteLength(header, "utf8");
  const footerBytes = footer === undefined ? 0 : Buffer.byteLength(footer, "utf8") + 2;
  // Reserve space for section headers + separators so assembled output stays within `maxInlineBytes`.
  const reservedFramingBytes = headerBytes + footerBytes + 256;
  const bodyBudget = Math.max(0, maxInlineBytes - reservedFramingBytes);

  const headTarget = Math.min(options.headLines ?? DEFAULT_HEAD_LINES, totalLines);
  const tailTarget = Math.min(options.tailLines ?? DEFAULT_TAIL_LINES, totalLines);
  const maxErrorLines = options.maxErrorLines ?? DEFAULT_MAX_ERROR_LINES;

  const headBudget = Math.floor(bodyBudget * 0.4);
  const tailBudget = Math.floor(bodyBudget * 0.4);
  const errorBudget = Math.max(0, bodyBudget - headBudget - tailBudget);

  const head = fitBudget(lines.slice(0, headTarget), 1, headBudget);
  const headEndExclusive = head.count;
  const tailSliceStart = Math.max(headEndExclusive, totalLines - tailTarget);
  const tail = fitTailBudget(lines.slice(tailSliceStart), tailSliceStart + 1, tailBudget);
  const tailStartIndex = tailSliceStart + tail.startIndex;

  const errorEntries: Array<string> = [];
  const seenErrors = new Set<string>();
  let errorBytes = 0;
  for (let index = headEndExclusive; index < tailStartIndex; index += 1) {
    if (errorEntries.length >= maxErrorLines) break;
    const raw = lines[index]!;
    if (!KEY_ERROR_LINE_PATTERN.test(raw)) continue;
    const normalized = raw.trim().replace(/\s+/g, " ");
    if (normalized.length === 0 || seenErrors.has(normalized)) continue;
    seenErrors.add(normalized);
    const prefix = `L${index + 1}: `;
    const separatorBytes = errorEntries.length > 0 ? 1 : 0;
    const available = errorBudget - errorBytes - separatorBytes - Buffer.byteLength(prefix, "utf8");
    if (available <= 0) break;
    const formatted = `${prefix}${clipLine(raw, available)}`;
    const nextBytes = Buffer.byteLength(formatted, "utf8") + separatorBytes;
    if (errorBytes + nextBytes > errorBudget) break;
    errorEntries.push(formatted);
    errorBytes += nextBytes;
  }

  const omittedMiddleCount = Math.max(0, tailStartIndex - headEndExclusive);
  const sections: Array<string> = [header];
  if (head.count > 0) {
    sections.push(`--- Head (L1-L${head.count}) ---\n${head.rendered}`);
  }
  if (errorEntries.length > 0) {
    sections.push(
      `--- Key errors/failures in omitted lines (L${headEndExclusive + 1}-L${tailStartIndex}) ---\n${errorEntries.join("\n")}`,
    );
  } else if (omittedMiddleCount > 0) {
    sections.push(
      `--- Omitted ${omittedMiddleCount} middle lines (L${headEndExclusive + 1}-L${tailStartIndex}) ---`,
    );
  }
  if (tailStartIndex < totalLines && tail.rendered.length > 0) {
    sections.push(`--- Tail (L${tailStartIndex + 1}-L${totalLines}) ---\n${tail.rendered}`);
  }
  if (footer !== undefined) {
    sections.push(footer);
  }

  let rendered = sections.join("\n\n");
  if (Buffer.byteLength(rendered, "utf8") > maxInlineBytes) {
    // Hard cap guarantee: keep header + footer when possible, otherwise slice cleanly by code points.
    if (footer !== undefined && headerBytes + footerBytes + 4 <= maxInlineBytes) {
      const middleBudget = maxInlineBytes - headerBytes - footerBytes - 4;
      const bodyOnly = sections.slice(1, -1).join("\n\n");
      const trimmedBody =
        middleBudget > ELLIPSIS_BYTES
          ? `${sliceUtf8ByCodePoints(bodyOnly, middleBudget - ELLIPSIS_BYTES).text}${ELLIPSIS}`
          : "";
      rendered = trimmedBody
        ? `${header}\n\n${trimmedBody}\n\n${footer}`
        : `${header}\n\n${footer}`;
    }
    if (Buffer.byteLength(rendered, "utf8") > maxInlineBytes) {
      rendered = sliceUtf8ByCodePoints(rendered, maxInlineBytes).text;
    }
  }

  return {
    text: rendered,
    truncated: true,
    totalLines,
    totalBytes,
    errorLinesExtracted: errorEntries.length,
  };
}

/**
 * Bounds an explicit line slice strictly within `input.maxBytes` UTF-8 bytes (including line 1),
 * never splits UTF-16 surrogate pairs, and emits executable `#byteOffset=` continuation paths
 * supported by `readTextFile` and `readAuthorizedSpillFile`.
 */
export function boundExplicitLineSlice(input: {
  readonly lines: ReadonlyArray<string>;
  readonly startLine: number;
  readonly totalFileLines: number;
  readonly filePath: string;
  readonly maxBytes: number;
  readonly byteOffset?: number | undefined;
}): {
  readonly content: string;
  readonly truncated: boolean;
  readonly nextByteOffset?: number | undefined;
  readonly nextContinuationPath?: string | undefined;
} {
  const maxBytes = Math.max(64, Math.floor(input.maxBytes));
  const byteOffset =
    input.byteOffset !== undefined && Number.isFinite(input.byteOffset) && input.byteOffset > 0
      ? Math.floor(input.byteOffset)
      : 0;

  if (input.lines.length === 0) {
    return { content: "", truncated: false };
  }

  const makeSingleLineContinuationNotice = (endOffset: number, lineTotalBytes: number): string => {
    const nextLineHint =
      input.startLine < input.totalFileLines ? ` or line=${input.startLine + 1}` : "";
    const nextPath = formatReadContinuationPath(input.filePath, endOffset);
    const fullNotice = `\n\n[Line ${input.startLine} truncated at ${endOffset}/${lineTotalBytes} UTF-8 bytes of ${input.totalFileLines} total line(s) in ${input.filePath}. Continue with path="${nextPath}", line=${input.startLine}${nextLineHint}.]`;
    if (Buffer.byteLength(fullNotice, "utf8") + 4 <= maxBytes) {
      return fullNotice;
    }
    return `\n\n[Truncated at ${endOffset}/${lineTotalBytes}B. Continue with path="${nextPath}", line=${input.startLine}.]`;
  };

  // Offset-based continuation into a single oversized line.
  if (byteOffset > 0) {
    const firstLine = input.lines[0]!;
    const lineTotalBytes = Buffer.byteLength(firstLine, "utf8");
    const fullFit = sliceUtf8FromByteOffset(firstLine, byteOffset, maxBytes);
    if (!fullFit.truncated) {
      if (input.lines.length <= 1) {
        return { content: fullFit.text, truncated: false };
      }
      const nextLineNotice = `\n\n[End of line ${input.startLine} of ${input.totalFileLines} total line(s) in ${input.filePath}. Continue with line=${input.startLine + 1} for remaining lines.]`;
      const combinedTail = `${fullFit.text}${nextLineNotice}`;
      if (Buffer.byteLength(combinedTail, "utf8") <= maxBytes) {
        return { content: combinedTail, truncated: true };
      }
    }
    const probeNotice = makeSingleLineContinuationNotice(lineTotalBytes, lineTotalBytes);
    const probeNoticeBytes = Buffer.byteLength(probeNotice, "utf8");
    const availableForContent = Math.max(0, maxBytes - probeNoticeBytes);
    const sliced = sliceUtf8FromByteOffset(firstLine, byteOffset, availableForContent);
    if (!sliced.truncated) {
      return { content: sliced.text, truncated: false };
    }
    const notice = makeSingleLineContinuationNotice(sliced.endByteOffset, lineTotalBytes);
    let combined = `${sliced.text}${notice}`;
    let nextByteOffset = sliced.endByteOffset;
    if (Buffer.byteLength(combined, "utf8") > maxBytes) {
      const exactBudget = Math.max(0, maxBytes - Buffer.byteLength(notice, "utf8"));
      const resliced = sliceUtf8FromByteOffset(firstLine, byteOffset, exactBudget);
      nextByteOffset = resliced.endByteOffset;
      combined = `${resliced.text}${makeSingleLineContinuationNotice(nextByteOffset, lineTotalBytes)}`;
      if (Buffer.byteLength(combined, "utf8") > maxBytes) {
        combined = sliceUtf8ByCodePoints(combined, maxBytes).text;
      }
    }
    return {
      content: combined,
      truncated: true,
      nextByteOffset,
      nextContinuationPath: formatReadContinuationPath(input.filePath, nextByteOffset),
    };
  }

  const joined = input.lines.join("\n");
  if (Buffer.byteLength(joined, "utf8") <= maxBytes) {
    return { content: joined, truncated: false };
  }

  // First check whether line 0 itself exceeds available budget after reserving notice bytes.
  const firstLine = input.lines[0]!;
  const firstLineBytes = Buffer.byteLength(firstLine, "utf8");
  const makeMultiLineNotice = (keptLines: number, keptBytes: number): string => {
    const nextLine = input.startLine + keptLines;
    const continuation =
      nextLine <= input.totalFileLines
        ? ` Continue with line=${nextLine} and a smaller limit.`
        : "";
    return `\n\n[Read slice truncated at ${keptLines} line(s) (${keptBytes} bytes) of ${input.totalFileLines} total line(s) in ${input.filePath}.${continuation}]`;
  };
  const maxMultiLineNoticeBytes = Buffer.byteLength(
    makeMultiLineNotice(input.lines.length, maxBytes),
    "utf8",
  );

  if (firstLineBytes + maxMultiLineNoticeBytes > maxBytes) {
    const worstNoticeBytes = Buffer.byteLength(
      makeSingleLineContinuationNotice(firstLineBytes, firstLineBytes),
      "utf8",
    );
    const availableForLine = Math.max(0, maxBytes - worstNoticeBytes);
    const sliced = sliceUtf8ByCodePoints(firstLine, availableForLine);
    const notice = makeSingleLineContinuationNotice(sliced.bytes, firstLineBytes);
    let combined = `${sliced.text}${notice}`;
    let nextByteOffset = sliced.bytes;
    if (Buffer.byteLength(combined, "utf8") > maxBytes) {
      const exactBudget = Math.max(0, maxBytes - Buffer.byteLength(notice, "utf8"));
      const resliced = sliceUtf8ByCodePoints(firstLine, exactBudget);
      nextByteOffset = resliced.bytes;
      combined = `${resliced.text}${makeSingleLineContinuationNotice(nextByteOffset, firstLineBytes)}`;
      if (Buffer.byteLength(combined, "utf8") > maxBytes) {
        combined = sliceUtf8ByCodePoints(combined, maxBytes).text;
      }
    }
    return {
      content: combined,
      truncated: true,
      nextByteOffset,
      nextContinuationPath: formatReadContinuationPath(input.filePath, nextByteOffset),
    };
  }

  const kept: Array<string> = [];
  let bytes = 0;
  for (let index = 0; index < input.lines.length; index += 1) {
    const line = input.lines[index]!;
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8") + separatorBytes;
    const notice = makeMultiLineNotice(kept.length + 1, bytes + lineBytes);
    const noticeBytes = Buffer.byteLength(notice, "utf8");
    if (bytes + lineBytes + noticeBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }

  const notice = makeMultiLineNotice(kept.length, bytes);
  let combined = `${kept.join("\n")}${notice}`;
  if (Buffer.byteLength(combined, "utf8") > maxBytes) {
    combined = sliceUtf8ByCodePoints(combined, maxBytes).text;
  }
  return { content: combined, truncated: true };
}

/** Produces a deterministic, collision-free, path-traversal-proof directory segment. */
export function safeSpillSegment(id: string): string {
  const cleanPrefix = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "scope";
  const digest = NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 16);
  return `${cleanPrefix}-${digest}`;
}

/** Computes the isolated spill root and per-(project, thread) directory path. */
export function spillDirectoryForThread(input: {
  readonly stateDir: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly path: Path.Path;
}): {
  readonly spillRoot: string;
  readonly projectDir: string;
  readonly threadDir: string;
} {
  const spillRoot = input.path.join(input.stateDir, TOOL_OUTPUT_SPILL_DIR_NAME);
  const projectDir = input.path.join(spillRoot, safeSpillSegment(input.projectId));
  const threadDir = input.path.join(projectDir, safeSpillSegment(input.threadId));
  return { spillRoot, projectDir, threadDir };
}

/**
 * Resolves the canonical thread-private spill directory ONLY if `spillRoot`, `projectDir`, and
 * `threadDir` already exist as real, non-symlink directories contained within `spillRoot`.
 * Never creates directories and never follows symlinks.
 */
export const resolveAuthorizedThreadSpillRoot = Effect.fn(
  "ToolOutputGuard.resolveAuthorizedThreadSpillRoot",
)(function* (input: {
  readonly stateDir: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly path: Path.Path;
}): Effect.fn.Return<string | undefined> {
  const { spillRoot, projectDir, threadDir } = spillDirectoryForThread(input);
  return yield* Effect.promise(async (): Promise<string | undefined> => {
    try {
      for (const dir of [spillRoot, projectDir, threadDir]) {
        const stat = await NodeFSP.lstat(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
      }
      const canonicalRoot = await NodeFSP.realpath(spillRoot);
      const canonicalThread = await NodeFSP.realpath(threadDir);
      return isInsideCanonicalDir(input.path, canonicalRoot, canonicalThread)
        ? canonicalThread
        : undefined;
    } catch {
      return undefined;
    }
  });
});

function isInsideCanonicalDir(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * Ensures every directory segment from `baseDir` down to `targetDir` exists with private `0o700`
 * permissions and contains NO symbolic links or non-directory redirects.
 */
async function ensurePrivateNoSymlinkDirChain(
  path: Path.Path,
  baseDir: string,
  segments: ReadonlyArray<string>,
): Promise<string | null> {
  const checkOrCreateDir = async (dirPath: string): Promise<boolean> => {
    try {
      const stat = await NodeFSP.lstat(dirPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
      await NodeFSP.chmod(dirPath, 0o700).catch(() => {});
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return false;
      try {
        await NodeFSP.mkdir(dirPath, { mode: 0o700 });
      } catch (mkdirError) {
        const mkdirCode = (mkdirError as NodeJS.ErrnoException | null)?.code;
        if (mkdirCode !== "EEXIST") return false;
      }
      try {
        const created = await NodeFSP.lstat(dirPath);
        if (created.isSymbolicLink() || !created.isDirectory()) return false;
        await NodeFSP.chmod(dirPath, 0o700).catch(() => {});
        return true;
      } catch {
        return false;
      }
    }
  };

  if (!(await checkOrCreateDir(baseDir))) return null;
  let canonicalBase: string;
  try {
    canonicalBase = await NodeFSP.realpath(baseDir);
  } catch {
    return null;
  }

  let current = baseDir;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.includes(path.sep)) {
      return null;
    }
    current = path.join(current, segment);
    if (!(await checkOrCreateDir(current))) return null;
  }

  try {
    const canonicalTarget = await NodeFSP.realpath(current);
    if (!isInsideCanonicalDir(path, canonicalBase, canonicalTarget)) return null;
    return canonicalTarget;
  } catch {
    return null;
  }
}

interface SpillFileEntry {
  readonly filePath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * Walks `spillRoot` without following symlinks, removes expired files (older than `ttlMs`) and
 * empty subdirectories, then evicts oldest files until `remainingBytes + incomingBytes <= maxTotalBytes`.
 */
export async function pruneSpillRoot(input: {
  readonly spillRoot: string;
  readonly incomingBytes: number;
  readonly maxTotalBytes: number;
  readonly ttlMs: number;
  readonly nowMs: number;
  readonly path: Path.Path;
}): Promise<{
  readonly allowed: boolean;
  readonly remainingBytes: number;
  readonly deletedCount: number;
}> {
  const entries: Array<SpillFileEntry> = [];
  let deletedCount = 0;

  const walk = async (dir: string, depth: number): Promise<boolean> => {
    let dirents: Array<NodeFS.Dirent>;
    try {
      const stat = await NodeFSP.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
      dirents = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let hasLiveChild = false;
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const fullPath = input.path.join(dir, dirent.name);
      try {
        const stat = await NodeFSP.lstat(fullPath);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          const childLive = await walk(fullPath, depth + 1);
          if (!childLive) {
            await NodeFSP.rmdir(fullPath).catch(() => {});
          } else {
            hasLiveChild = true;
          }
        } else if (stat.isFile()) {
          if (input.ttlMs > 0 && input.nowMs - stat.mtimeMs >= input.ttlMs) {
            await NodeFSP.unlink(fullPath).catch(() => {});
            deletedCount += 1;
          } else {
            entries.push({ filePath: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
            hasLiveChild = true;
          }
        }
      } catch {
        // Ignore racing deletions.
      }
    }
    return depth === 0 ? true : hasLiveChild;
  };

  await walk(input.spillRoot, 0);

  let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (input.incomingBytes > input.maxTotalBytes) {
    return { allowed: false, remainingBytes: totalBytes, deletedCount };
  }
  if (totalBytes + input.incomingBytes > input.maxTotalBytes) {
    entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
    for (const entry of entries) {
      if (totalBytes + input.incomingBytes <= input.maxTotalBytes) break;
      try {
        await NodeFSP.unlink(entry.filePath);
        totalBytes = Math.max(0, totalBytes - entry.size);
        deletedCount += 1;
      } catch {
        // Ignore already-deleted files.
      }
    }
  }

  return {
    allowed: totalBytes + input.incomingBytes <= input.maxTotalBytes,
    remainingBytes: totalBytes,
    deletedCount,
  };
}

/** Per-spill-root mutexes serialize pruning, quota reservation, and exclusive writes. */
const spillRootLocks = new Map<string, Promise<void>>();

async function withSpillRootLock<A>(rootKey: string, fn: () => Promise<A>): Promise<A> {
  const previous = spillRootLocks.get(rootKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  spillRootLocks.set(rootKey, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (spillRootLocks.get(rootKey) === tail) {
      spillRootLocks.delete(rootKey);
    }
  }
}

async function resolveSpillRootLockKey(path: Path.Path, spillRoot: string): Promise<string> {
  const resolved = path.resolve(spillRoot);
  try {
    // Canonicalize parent only (never follow a symlink at spillRoot itself).
    const canonicalParent = await NodeFSP.realpath(path.dirname(resolved));
    return path.join(canonicalParent, path.basename(resolved));
  } catch {
    return resolved;
  }
}

/** Exclusively creates and writes a private (`0o600`) spill file without following symlinks. */
async function writeExclusivePrivateSpillFile(filePath: string, content: string): Promise<boolean> {
  const flags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_EXCL |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  let handle: NodeFSP.FileHandle | undefined;
  let created = false;
  try {
    handle = await NodeFSP.open(filePath, flags, 0o600);
    created = true;
    await handle.writeFile(content, "utf8");
    await handle.chmod(0o600).catch(() => {});
    return true;
  } catch {
    if (created) {
      await NodeFSP.unlink(filePath).catch(() => {});
    }
    return false;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
  }
}

export interface SpillOversizedTextInput {
  readonly text: string;
  /** Legacy direct directory (still verified symlink-free + private). Prefer `stateDir` + `projectId` + `threadId`. */
  readonly spillDir?: string | undefined;
  /** Server state directory used with `projectId` + `threadId` for isolated spill storage. */
  readonly stateDir?: string | undefined;
  /** Optional explicit spill root override (defaults to `<stateDir>/tool-output-spill`). */
  readonly spillRoot?: string | undefined;
  readonly projectId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly prefix?: string | undefined;
  readonly toolName?: string | undefined;
  readonly maxInlineBytes?: number | undefined;
  readonly maxInlineLines?: number | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export const spillOversizedTextOutput = Effect.fn("ToolOutputGuard.spillOversizedTextOutput")(
  function* (
    input: SpillOversizedTextInput,
  ): Effect.fn.Return<
    SummarizedToolOutput & { readonly spillPath?: string },
    never,
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  > {
    const maxInlineBytes = Math.max(
      64,
      input.maxInlineBytes ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES,
    );
    const maxInlineLines = Math.max(
      1,
      input.maxInlineLines ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_LINES,
    );
    const maxFileBytes = input.maxFileBytes ?? DEFAULT_SPILL_MAX_FILE_BYTES;
    const maxTotalBytes = input.maxTotalBytes ?? DEFAULT_SPILL_MAX_TOTAL_BYTES;
    const ttlMs = input.ttlMs ?? DEFAULT_SPILL_TTL_MS;

    const totalBytes = Buffer.byteLength(input.text, "utf8");
    const lineCount = input.text.split(/\r?\n/).length;
    if (totalBytes <= maxInlineBytes && lineCount <= maxInlineLines) {
      return {
        text: input.text,
        truncated: false,
        totalLines: lineCount,
        totalBytes,
        errorLinesExtracted: 0,
      };
    }

    // Sensitive content boundary: never persist credentials/secrets to disk; redact inline preview.
    if (
      isSensitiveToolName(input.toolName ?? input.prefix) ||
      containsSensitiveToolOutput(input.text)
    ) {
      const redactedText = redactSensitiveToolOutput(input.text);
      const summary = summarizeOversizedToolOutput(redactedText, {
        maxInlineBytes,
        maxInlineLines,
        readHint: "Sensitive content detected: output was redacted and not persisted to disk.",
      });
      return { ...summary, sensitiveRedacted: true };
    }

    // Per-file quota check: never dump unbounded payloads to disk.
    if (totalBytes > maxFileBytes) {
      return summarizeOversizedToolOutput(input.text, {
        maxInlineBytes,
        maxInlineLines,
        readHint: `Full output (${totalBytes} bytes) exceeded the per-file spill quota (${maxFileBytes} bytes) and was not saved to disk.`,
      });
    }

    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);

    let spillRoot: string | undefined;
    let relativeSegments: ReadonlyArray<string> = [];
    if (input.projectId !== undefined && input.threadId !== undefined) {
      spillRoot =
        input.spillRoot ??
        (input.stateDir !== undefined
          ? path.join(input.stateDir, TOOL_OUTPUT_SPILL_DIR_NAME)
          : undefined);
      if (spillRoot !== undefined) {
        relativeSegments = [safeSpillSegment(input.projectId), safeSpillSegment(input.threadId)];
      }
    } else if (input.spillDir !== undefined) {
      spillRoot = input.spillRoot ?? input.spillDir;
      if (input.spillRoot !== undefined && input.spillRoot !== input.spillDir) {
        const rel = path.relative(input.spillRoot, input.spillDir);
        if (rel === "" || rel === ".") {
          relativeSegments = [];
        } else if (rel.startsWith("..") || path.isAbsolute(rel)) {
          spillRoot = undefined;
        } else {
          relativeSegments = rel.split(path.sep);
        }
      }
    }

    if (spillRoot === undefined) {
      return summarizeOversizedToolOutput(input.text, {
        maxInlineBytes,
        maxInlineLines,
      });
    }

    const id = yield* random.uuidV4();
    const safePrefix = (input.prefix ?? input.toolName ?? "tool-output")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 48);

    const writtenPath = yield* Effect.promise(async (): Promise<string | undefined> => {
      const lockKey = await resolveSpillRootLockKey(path, spillRoot);
      return await withSpillRootLock(lockKey, async (): Promise<string | undefined> => {
        // Verify no symlink exists on any directory segment from spillRoot down to threadDir.
        const canonicalTargetDir = await ensurePrivateNoSymlinkDirChain(
          path,
          spillRoot,
          relativeSegments,
        );
        if (canonicalTargetDir === null) return undefined;

        // Enforce TTL and global disk capacity quota across spillRoot before writing.
        const pruneResult = await pruneSpillRoot({
          spillRoot,
          incomingBytes: totalBytes,
          maxTotalBytes,
          ttlMs,
          nowMs,
          path,
        });
        if (!pruneResult.allowed) return undefined;

        // Re-ensure target directory in case pruning removed an empty leaf directory.
        const recheckedDir = await ensurePrivateNoSymlinkDirChain(
          path,
          spillRoot,
          relativeSegments,
        );
        if (recheckedDir === null) return undefined;

        const spillPath = path.join(recheckedDir, `${safePrefix}-${id}.log`);
        const created = await writeExclusivePrivateSpillFile(spillPath, input.text);
        return created ? spillPath : undefined;
      });
    }).pipe(Effect.catchCause(() => Effect.undefined));

    const summary = summarizeOversizedToolOutput(input.text, {
      maxInlineBytes,
      maxInlineLines,
      ...(writtenPath === undefined ? {} : { filePath: writtenPath }),
    });
    return writtenPath === undefined ? summary : { ...summary, spillPath: writtenPath };
  },
);

export type McpLikeContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: string; readonly [key: string]: unknown };

/**
 * Enforces a combined UTF-8 byte cap and combined line cap across ALL text blocks of an MCP tool
 * result (preventing multi-block responses from multiplying past the inline budget).
 */
export const boundMcpTextBlocks = Effect.fn("ToolOutputGuard.boundMcpTextBlocks")(function* <
  Block extends McpLikeContentBlock,
>(input: {
  readonly blocks: ReadonlyArray<Block>;
  readonly maxTotalBytes: number;
  readonly maxTotalLines: number;
  readonly toolName?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly spillRoot?: string | undefined;
  readonly projectId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxTotalSpillBytes?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowSpill?: boolean | undefined;
}): Effect.fn.Return<
  {
    readonly blocks: ReadonlyArray<Block>;
    readonly truncated: boolean;
    readonly spillPath?: string;
  },
  never,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> {
  const textBlocks: Array<{ readonly index: number; readonly text: string }> = [];
  let totalBytes = 0;
  let totalLines = 0;
  for (let index = 0; index < input.blocks.length; index += 1) {
    const block = input.blocks[index]!;
    if (block.type === "text" && typeof block.text === "string") {
      textBlocks.push({ index, text: block.text });
      totalBytes += Buffer.byteLength(block.text, "utf8");
      totalLines += block.text.split(/\r?\n/).length;
    }
  }

  if (
    textBlocks.length === 0 ||
    (totalBytes <= input.maxTotalBytes && totalLines <= input.maxTotalLines)
  ) {
    return { blocks: input.blocks, truncated: false };
  }

  const combinedText =
    textBlocks.length === 1
      ? textBlocks[0]!.text
      : textBlocks
          .map((entry, i) => `--- [Text block ${i + 1}/${textBlocks.length}] ---\n${entry.text}`)
          .join("\n\n");

  const canSpill =
    input.allowSpill !== false &&
    input.projectId !== undefined &&
    input.threadId !== undefined &&
    (input.stateDir !== undefined || input.spillRoot !== undefined);

  const bounded = canSpill
    ? yield* spillOversizedTextOutput({
        text: combinedText,
        stateDir: input.stateDir,
        spillRoot: input.spillRoot,
        projectId: input.projectId,
        threadId: input.threadId,
        prefix: input.toolName,
        toolName: input.toolName,
        maxInlineBytes: input.maxTotalBytes,
        maxInlineLines: input.maxTotalLines,
        maxFileBytes: input.maxFileBytes,
        maxTotalBytes: input.maxTotalSpillBytes,
        ttlMs: input.ttlMs,
      })
    : (() => {
        const sensitive =
          isSensitiveToolName(input.toolName) || containsSensitiveToolOutput(combinedText);
        const targetText = sensitive ? redactSensitiveToolOutput(combinedText) : combinedText;
        return summarizeOversizedToolOutput(targetText, {
          maxInlineBytes: input.maxTotalBytes,
          maxInlineLines: input.maxTotalLines,
          ...(sensitive
            ? {
                readHint:
                  "Sensitive content detected: output was redacted and not persisted to disk.",
              }
            : {}),
        });
      })();

  // Replace all text blocks with a single strictly bounded text block, keeping non-text blocks intact.
  const firstTextIndex = textBlocks[0]!.index;
  const nextBlocks: Array<Block> = [];
  for (let index = 0; index < input.blocks.length; index += 1) {
    const block = input.blocks[index]!;
    if (block.type === "text") {
      if (index === firstTextIndex) {
        nextBlocks.push({ ...block, text: bounded.text });
      }
      continue;
    }
    nextBlocks.push(block);
  }
  const spillPath =
    "spillPath" in bounded && typeof bounded.spillPath === "string" ? bounded.spillPath : undefined;
  return {
    blocks: nextBlocks,
    truncated: true,
    ...(spillPath === undefined ? {} : { spillPath }),
  };
});

/**
 * Controlled authorized read-back strictly confined to the caller's own `(projectId, threadId)`
 * spill directory: rejects symlinks, path traversal, other threads/projects, and non-regular files.
 */
export const readAuthorizedSpillFile = Effect.fn("ToolOutputGuard.readAuthorizedSpillFile")(
  function* (input: {
    readonly stateDir: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly filePath: string;
    readonly line?: number | undefined;
    readonly limit?: number | undefined;
    readonly byteOffset?: number | undefined;
    readonly maxBytes?: number | undefined;
  }): Effect.fn.Return<
    | { readonly ok: true; readonly content: string; readonly truncated: boolean }
    | { readonly ok: false; readonly reason: string },
    never,
    Path.Path
  > {
    const path = yield* Path.Path;
    const { spillRoot, projectDir, threadDir } = spillDirectoryForThread({
      stateDir: input.stateDir,
      projectId: input.projectId,
      threadId: input.threadId,
      path,
    });
    const maxBytes = input.maxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_INLINE_BYTES;
    return yield* Effect.promise(async () => {
      try {
        for (const dir of [spillRoot, projectDir, threadDir]) {
          const stat = await NodeFSP.lstat(dir);
          if (stat.isSymbolicLink() || !stat.isDirectory()) {
            return { ok: false as const, reason: "Spill directory chain is invalid." };
          }
        }
        const canonicalThreadDir = await NodeFSP.realpath(threadDir);
        let requestedPath = input.filePath;
        let effectiveByteOffset = input.byteOffset;
        if (effectiveByteOffset === undefined) {
          const parsedContinuation = parseReadContinuationPath(requestedPath);
          if (parsedContinuation !== null) {
            const literalExists = await NodeFSP.lstat(path.resolve(requestedPath))
              .then(() => true)
              .catch(() => false);
            if (!literalExists) {
              requestedPath = parsedContinuation.filePath;
              effectiveByteOffset = parsedContinuation.byteOffset;
            }
          }
        }
        const resolved = path.resolve(requestedPath);
        if (!isInsideCanonicalDir(path, canonicalThreadDir, resolved)) {
          return {
            ok: false as const,
            reason: "Requested file is outside this thread's spill scope.",
          };
        }
        // Reject symlinks on every path component from threadDir to target file.
        const rel = path.relative(canonicalThreadDir, resolved);
        if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
          return {
            ok: false as const,
            reason: "Requested file is outside this thread's spill scope.",
          };
        }
        let cursor = canonicalThreadDir;
        for (const segment of rel.split(path.sep)) {
          cursor = path.join(cursor, segment);
          const segStat = await NodeFSP.lstat(cursor);
          if (segStat.isSymbolicLink()) {
            return { ok: false as const, reason: "Symlinks are forbidden inside spill storage." };
          }
        }
        const targetStat = await NodeFSP.lstat(resolved);
        if (!targetStat.isFile()) {
          return { ok: false as const, reason: "Target is not a regular spill file." };
        }
        const raw = await NodeFSP.readFile(resolved, "utf8");
        const lines = raw.split(/\r?\n/);
        const start = Math.max(0, (input.line ?? 1) - 1);
        const end =
          input.limit === undefined ? lines.length : Math.min(lines.length, start + input.limit);
        const bounded = boundExplicitLineSlice({
          lines: lines.slice(start, end),
          startLine: start + 1,
          totalFileLines: lines.length,
          filePath: resolved,
          maxBytes,
          byteOffset: effectiveByteOffset,
        });
        return { ok: true as const, content: bounded.content, truncated: bounded.truncated };
      } catch {
        return { ok: false as const, reason: "Spill file could not be read." };
      }
    });
  },
);
