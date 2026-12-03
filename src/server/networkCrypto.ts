import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  constants as cryptoConstants,
  createDecipheriv,
  createPrivateKey,
  privateDecrypt,
  type KeyObject,
} from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CryptoKeyStatus } from '../shared/types.js';

const KEY_FILE_NAME = 'network_rsa_private_key.pem';

function stripPemArmor(input: string): string {
  return input
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('-----'))
    .join('');
}

function wrapBase64Pem(base64: string, label: string): string {
  const clean = base64.replace(/\s+/g, '');
  const lines = clean.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function parseRsaPrivateKey(pemOrBase64: string): { key: KeyObject; bitSize: number; normalizedPem: string } {
  const trimmed = pemOrBase64.trim();
  if (!trimmed) {
    throw new Error('RSA 私钥为空');
  }

  // Try direct PEM parsing first (supports both PKCS#1 RSA PRIVATE KEY and PKCS#8 PRIVATE KEY)
  const candidates: string[] = [];
  if (trimmed.includes('-----BEGIN')) {
    candidates.push(trimmed);
  }
  const stripped = stripPemArmor(trimmed);
  if (stripped) {
    candidates.push(wrapBase64Pem(stripped, 'PRIVATE KEY'));
    candidates.push(wrapBase64Pem(stripped, 'RSA PRIVATE KEY'));
  }

  let lastErr: Error | null = null;
  for (const pem of candidates) {
    try {
      const key = createPrivateKey({ key: pem, format: 'pem' });
      if (key.asymmetricKeyType !== 'rsa') {
        throw new Error(`不是 RSA 私钥（类型为 ${key.asymmetricKeyType || 'unknown'}）`);
      }
      const bitSize = key.asymmetricKeyDetails?.modulusLength || 2048;
      return { key, bitSize, normalizedPem: pem };
    } catch (err) {
      lastErr = err as Error;
    }
  }
  throw new Error(`RSA 私钥解析失败：${lastErr?.message || '格式无效（需 PKCS#1 或 PKCS#8 PEM/Base64）'}`);
}

export function decryptAesKeyFromEk(ekBase64: string, privateKey: KeyObject): string {
  const clean = ekBase64.replace(/\s+/g, '');
  if (!clean) throw new Error('ek header is empty');
  const cipherBuf = Buffer.from(clean, 'base64');
  const plainBuf = privateDecrypt(
    {
      key: privateKey,
      padding: cryptoConstants.RSA_PKCS1_PADDING,
    },
    cipherBuf,
  );
  const aesKey = plainBuf.toString('utf-8');
  if (!aesKey) throw new Error('Decrypted AES key is empty');
  return aesKey;
}

export function aesEcbDecrypt(base64Ciphertext: string, aesKey: string): string {
  const clean = base64Ciphertext.replace(/\s+/g, '');
  if (!clean) throw new Error('Empty ciphertext');
  const input = Buffer.from(clean, 'base64');
  const keyBuf = Buffer.from(aesKey, 'utf-8');
  let alg: string;
  if (keyBuf.length === 16) alg = 'aes-128-ecb';
  else if (keyBuf.length === 24) alg = 'aes-192-ecb';
  else if (keyBuf.length === 32) alg = 'aes-256-ecb';
  else throw new Error(`Unsupported AES key length: ${keyBuf.length}`);

  const decipher = createDecipheriv(alg, keyBuf, null);
  decipher.setAutoPadding(true); // PKCS#7 padding
  const out = Buffer.concat([decipher.update(input), decipher.final()]);
  return out.toString('utf-8');
}

function unwrapOptionalJsonString(text: string): string {
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // ignore
    }
  }
  return text;
}

function prettyJsonIfPossible(text: string): string {
  const t = text.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      return text;
    }
  }
  return text;
}

export function decryptPayloadsWithRsa(params: {
  ekHeader: string;
  wireRequestBody?: string;
  wireResponseBody?: string;
  privateKey: KeyObject;
}): { requestPlaintext?: string; responsePlaintext?: string } {
  let aesKey: string;
  try {
    aesKey = decryptAesKeyFromEk(params.ekHeader, params.privateKey);
  } catch {
    return {};
  }

  let requestPlaintext: string | undefined;
  const rawReq = params.wireRequestBody?.trim();
  if (rawReq && rawReq !== '<empty>') {
    const candidate = unwrapOptionalJsonString(rawReq);
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) {
      try {
        requestPlaintext = prettyJsonIfPossible(aesEcbDecrypt(candidate, aesKey));
      } catch {
        // leave undefined
      }
    }
  }

  let responsePlaintext: string | undefined;
  const rawRes = params.wireResponseBody?.trim();
  if (rawRes && rawRes !== '<empty>') {
    let handled = false;
    try {
      const obj = JSON.parse(rawRes);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.result === 'string') {
        const decryptedResult = aesEcbDecrypt(obj.result, aesKey);
        try {
          obj.result = JSON.parse(decryptedResult);
        } catch {
          obj.result = decryptedResult;
        }
        responsePlaintext = JSON.stringify(obj, null, 2);
        handled = true;
      }
    } catch {
      // not outer JSON envelope
    }

    if (!handled) {
      const candidate = unwrapOptionalJsonString(rawRes);
      if (!candidate.startsWith('{') && !candidate.startsWith('[')) {
        try {
          responsePlaintext = prettyJsonIfPossible(aesEcbDecrypt(candidate, aesKey));
        } catch {
          // ignore
        }
      }
    }
  }

  return { requestPlaintext, responsePlaintext };
}

/**
 * Guard matching Ccmi/flunner: detect if a candidate response JSON still has an encrypted
 * base64 `result` field so encrypted payloads are never mislabeled as plaintext.
 */
export function isStillEncryptedResponsePayload(candidate?: string): boolean {
  const raw = candidate?.trim();
  if (!raw) return false;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (typeof obj.result !== 'string') return false;
    const res = obj.result.trim();
    if (res.length < 24 || res.length % 4 !== 0) return false;
    return /^[A-Za-z0-9+/=]+$/.test(res);
  } catch {
    return false;
  }
}

export class RsaKeyStore {
  private readonly pluginKeyPath: string;
  private readonly nativeFlunnerKeyPath: string;
  private cachedKey: KeyObject | null = null;
  private cachedStatus: CryptoKeyStatus = { configured: false };

  constructor(dataDir: string) {
    this.pluginKeyPath = join(dataDir, KEY_FILE_NAME);
    if (process.platform === 'darwin') {
      this.nativeFlunnerKeyPath = join(homedir(), 'Library', 'Application Support', 'Flunner', KEY_FILE_NAME);
    } else if (process.platform === 'win32') {
      this.nativeFlunnerKeyPath = join(
        process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
        'Flunner',
        KEY_FILE_NAME,
      );
    } else {
      this.nativeFlunnerKeyPath = join(
        process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
        'flunner',
        KEY_FILE_NAME,
      );
    }
    this.reload();
  }

  reload(): CryptoKeyStatus {
    this.cachedKey = null;
    this.cachedStatus = { configured: false };

    const candidates: Array<{ path: string; source: 'plugin' | 'flunner-native' }> = [
      { path: this.pluginKeyPath, source: 'plugin' },
      { path: this.nativeFlunnerKeyPath, source: 'flunner-native' },
    ];

    for (const c of candidates) {
      if (!existsSync(c.path)) continue;
      try {
        const pem = readFileSync(c.path, 'utf-8');
        const parsed = parseRsaPrivateKey(pem);
        this.cachedKey = parsed.key;
        this.cachedStatus = {
          configured: true,
          bitSize: parsed.bitSize,
          source: c.source,
        };
        return this.cachedStatus;
      } catch (err) {
        this.cachedStatus = {
          configured: false,
          source: c.source,
          error: (err as Error).message,
        };
      }
    }
    return this.cachedStatus;
  }

  getActiveKey(): KeyObject | null {
    return this.cachedKey;
  }

  getStatus(): CryptoKeyStatus {
    return { ...this.cachedStatus };
  }

  saveKey(pemOrBase64: string): CryptoKeyStatus {
    const parsed = parseRsaPrivateKey(pemOrBase64);
    mkdirSync(dirname(this.pluginKeyPath), { recursive: true });
    writeFileSync(this.pluginKeyPath, parsed.normalizedPem, { encoding: 'utf-8', mode: 0o600 });
    try {
      chmodSync(this.pluginKeyPath, 0o600);
    } catch {
      // ignore chmod errors on non-POSIX filesystems
    }
    this.cachedKey = parsed.key;
    this.cachedStatus = {
      configured: true,
      bitSize: parsed.bitSize,
      source: 'plugin',
    };
    return this.getStatus();
  }

  clearPluginKey(): CryptoKeyStatus {
    try {
      if (existsSync(this.pluginKeyPath)) {
        unlinkSync(this.pluginKeyPath);
      }
    } catch {
      // ignore
    }
    return this.reload();
  }
}

// ============================================================================
// Console HTTP & TalkerDioLogger Plaintext Fusion Stream Parser
// Supports both `[HTTP] (i/n) ...` chunked/multiline logs and TalkerDioLogger
// `[http-response]` / `[http-error]` boxed logs.
// ============================================================================

export type ConsoleHttpEvent =
  | { type: 'requestStarted'; method: string; url: string; headers?: Record<string, unknown> }
  | { type: 'requestBody'; method: string; url: string; headers?: Record<string, unknown>; body?: string }
  | {
      type: 'responseCompleted';
      method: string;
      url: string;
      statusCode?: number;
      durationMs?: number;
      headers?: Record<string, unknown>;
      body?: string;
    }
  | {
      type: 'responseFailed';
      method: string;
      url: string;
      statusCode?: number;
      durationMs?: number;
      reason: string;
      headers?: Record<string, unknown>;
      body?: string;
    };

interface JsonScanState {
  depth: number;
  inString: boolean;
  isEscaped: boolean;
}

function scanJsonBalance(line: string, st: JsonScanState): void {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (st.inString) {
      if (st.isEscaped) {
        st.isEscaped = false;
      } else if (ch === '\\') {
        st.isEscaped = true;
      } else if (ch === '"') {
        st.inString = false;
      }
    } else if (ch === '"') {
      st.inString = true;
    } else if (ch === '{' || ch === '[') {
      st.depth++;
    } else if (ch === '}' || ch === ']') {
      st.depth--;
    }
  }
}

function stripPlatformLogPrefix(line: string): string {
  const trimmed = line.replace(/\r?\n$/, '');
  const leadingTrim = trimmed.trimStart();
  if (leadingTrim.startsWith('[HTTP]')) return leadingTrim;

  // Android `adb logcat -v threadtime`: `12-03 10:30:01.123  1234  5678 I TagName : message`
  const logcatMatch = /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}\s+\d+\s+\d+\s+[VDIWEF]\s+[^:]+:\s?(.*)$/.exec(trimmed);
  if (logcatMatch) {
    return logcatMatch[1];
  }

  // iOS NSLog / os_log: `2026-12-03 10:30:01.123456+0800 AppName[1234:5678] message`
  const iosLogMatch = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+(?:[+-]\d{4})?\s+\S+\[\d+:\d+\]\s?(.*)$/.exec(trimmed);
  if (iosLogMatch) {
    return iosLogMatch[1];
  }

  // Flutter Android/iOS prefix: `I/flutter (12345): message` or `flutter: message`
  const flutterIdx = trimmed.indexOf('flutter');
  if (flutterIdx >= 0) {
    const head = trimmed.slice(0, flutterIdx);
    if (!head || /^[IDWEV]\//.test(head)) {
      const colonIdx = trimmed.indexOf(':', flutterIdx + 7);
      if (colonIdx >= 0) {
        const after = trimmed.slice(colonIdx + 1);
        return after.startsWith(' ') ? after.slice(1) : after;
      }
    }
  }
  return trimmed;
}

function extractHttpTagPayload(line: string): string | null {
  const stripped = stripPlatformLogPrefix(line);
  if (stripped.startsWith('[HTTP] ')) return stripped.slice(7);
  if (stripped === '[HTTP]') return '';
  return null;
}

function parseDurationMs(token: string): number | undefined {
  if (!token.endsWith('ms')) return undefined;
  const n = Number(token.slice(0, -2));
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

interface PendingHttpHeader {
  method: string;
  url: string;
  kind:
    | { tag: 'requestStarted' }
    | { tag: 'responseCompleted'; statusCode: number; durationMs?: number }
    | { tag: 'responseFailed'; statusCode?: number; durationMs?: number; reason: string };
}

interface BodyAcc {
  header: PendingHttpHeader;
  isRequestBody: boolean;
  lines: string[];
  isJson: boolean;
  scan: JsonScanState;
}

interface TalkerPending {
  method: string;
  url: string;
  isError: boolean;
  statusCode?: number;
  durationMs?: number;
  errorMessage?: string;
  isCollectingData: boolean;
  dataFinished: boolean;
  isJson: boolean;
  scan: JsonScanState;
  dataLines: string[];
}

interface OkHttpPending {
  direction: 'req' | 'res';
  method: string;
  url: string;
  statusCode?: number;
  durationMs?: number;
  inBody: boolean;
  headers: Record<string, string>;
  bodyLines: string[];
}

export class ConsoleHttpLogParser {
  private chunkBuffer: { total: number; parts: Map<number, string> } | null = null;
  private pendingHeader: PendingHttpHeader | null = null;
  private bodyAcc: BodyAcc | null = null;
  private talkerPending: TalkerPending | null = null;
  private okHttpPending: OkHttpPending | null = null;
  private lastOkHttpReq: { method: string; url: string } | null = null;

  ingest(line: string): ConsoleHttpEvent[] {
    const httpPayload = extractHttpTagPayload(line);
    if (httpPayload !== null) {
      const events = [...this.flushTalker(), ...this.flushOkHttp()];
      const chunk = this.parseChunkPrefix(httpPayload);
      if (chunk) {
        if (chunk.index === 1 || this.chunkBuffer?.total !== chunk.total) {
          this.chunkBuffer = { total: chunk.total, parts: new Map() };
        }
        this.chunkBuffer.parts.set(chunk.index, chunk.body);
        if (chunk.index === this.chunkBuffer.total) {
          let combined = '';
          for (let i = 1; i <= this.chunkBuffer.total; i++) {
            combined += this.chunkBuffer.parts.get(i) || '';
          }
          this.chunkBuffer = null;
          events.push(...this.processCompletePayload(combined));
        }
        return events;
      }

      if (this.chunkBuffer) {
        let orphan = '';
        for (let i = 1; i <= this.chunkBuffer.total; i++) {
          orphan += this.chunkBuffer.parts.get(i) || '';
        }
        this.chunkBuffer = null;
        if (orphan) events.push(...this.processCompletePayload(orphan));
      }
      events.push(...this.processCompletePayload(httpPayload));
      return events;
    }

    const okEvents = this.ingestOkHttpLine(line);
    if (okEvents !== null) return okEvents;

    return this.ingestTalkerLine(line);
  }

  flush(): ConsoleHttpEvent[] {
    const events: ConsoleHttpEvent[] = [];
    if (this.bodyAcc) {
      const acc = this.bodyAcc;
      this.bodyAcc = null;
      this.pendingHeader = null;
      events.push(this.makeBodyEvent(acc));
    } else if (this.pendingHeader) {
      const h = this.pendingHeader;
      this.pendingHeader = null;
      events.push(...this.finalizeHeaderWithoutBody(h));
    }
    events.push(...this.flushTalker());
    events.push(...this.flushOkHttp());
    return events;
  }

  private parseChunkPrefix(payload: string): { index: number; total: number; body: string } | null {
    const m = /^\((\d+)\/(\d+)\)\s([\s\S]*)$/.exec(payload);
    if (!m) return null;
    const index = Number(m[1]);
    const total = Number(m[2]);
    if (index <= 0 || total < index) return null;
    return { index, total, body: m[3] };
  }

  private parseEventHeader(payload: string): PendingHttpHeader | null {
    if (payload.startsWith('→ ')) {
      const parts = payload.slice(2).trim().split(/\s+/);
      if (parts.length < 2) return null;
      return { method: parts[0].toUpperCase(), url: parts[1], kind: { tag: 'requestStarted' } };
    }
    if (payload.startsWith('← ')) {
      const parts = payload.slice(2).trim().split(/\s+/);
      if (parts.length < 3) return null;
      const code = Number(parts[0]);
      if (!Number.isInteger(code)) return null;
      if (parts.length >= 4) {
        const dur = parseDurationMs(parts[1]);
        if (dur !== undefined) {
          return {
            method: parts[2].toUpperCase(),
            url: parts[3],
            kind: { tag: 'responseCompleted', statusCode: code, durationMs: dur },
          };
        }
      }
      return {
        method: parts[1].toUpperCase(),
        url: parts[2],
        kind: { tag: 'responseCompleted', statusCode: code },
      };
    }
    if (payload.startsWith('✕ ')) {
      const parts = payload.slice(2).trim().split(/\s+/);
      if (parts.length < 3) return null;
      const url = parts[parts.length - 1];
      const method = parts[parts.length - 2].toUpperCase();
      if (!url.includes('://') && !url.startsWith('/')) return null;
      let end = parts.length - 2;
      let durationMs: number | undefined;
      if (end >= 1) {
        const maybeDur = parseDurationMs(parts[end - 1]);
        if (maybeDur !== undefined) {
          durationMs = maybeDur;
          end--;
        }
      }
      const reasonTokens = parts.slice(0, end);
      const statusCode = reasonTokens[0] && /^\d{3}$/.test(reasonTokens[0]) ? Number(reasonTokens[0]) : undefined;
      return {
        method,
        url,
        kind: {
          tag: 'responseFailed',
          statusCode,
          durationMs,
          reason: reasonTokens.join(' ') || 'Error',
        },
      };
    }
    return null;
  }

  private processCompletePayload(payload: string): ConsoleHttpEvent[] {
    const events: ConsoleHttpEvent[] = [];
    const newHeader = this.parseEventHeader(payload);
    if (newHeader) {
      events.push(...this.flush());
      this.pendingHeader = newHeader;
      if (newHeader.kind.tag === 'requestStarted') {
        events.push({ type: 'requestStarted', method: newHeader.method, url: newHeader.url });
      }
      return events;
    }

    if (this.bodyAcc) {
      this.bodyAcc.lines.push(payload);
      scanJsonBalance(payload, this.bodyAcc.scan);
      if (this.bodyAcc.isJson && this.bodyAcc.scan.depth <= 0) {
        const acc = this.bodyAcc;
        this.bodyAcc = null;
        this.pendingHeader = null;
        events.push(this.makeBodyEvent(acc));
      }
      return events;
    }

    if (this.pendingHeader) {
      let isRequestBody: boolean | null = null;
      let slice = '';
      if (payload.startsWith('req ')) {
        isRequestBody = true;
        slice = payload.slice(4);
      } else if (payload === 'req') {
        isRequestBody = true;
      } else if (payload.startsWith('res ')) {
        isRequestBody = false;
        slice = payload.slice(4);
      } else if (payload === 'res') {
        isRequestBody = false;
      }

      if (isRequestBody !== null) {
        const norm = slice.trim();
        if (norm === '<empty>') {
          const h = this.pendingHeader;
          this.pendingHeader = null;
          events.push(
            this.makeBodyEvent({
              header: h,
              isRequestBody,
              lines: [],
              isJson: false,
              scan: { depth: 0, inString: false, isEscaped: false },
            }),
          );
          return events;
        }
        const isJson = norm.startsWith('{') || norm.startsWith('[');
        const scan: JsonScanState = { depth: 0, inString: false, isEscaped: false };
        if (isJson) scanJsonBalance(slice, scan);
        const acc: BodyAcc = {
          header: this.pendingHeader,
          isRequestBody,
          lines: [slice],
          isJson,
          scan,
        };
        if (!isJson || scan.depth <= 0) {
          this.bodyAcc = null;
          this.pendingHeader = null;
          events.push(this.makeBodyEvent(acc));
        } else {
          this.bodyAcc = acc;
        }
      }
    }
    return events;
  }

  private makeBodyEvent(acc: BodyAcc): ConsoleHttpEvent {
    const joined = acc.lines.join('\n').trim();
    const body = joined ? prettyJsonIfPossible(joined) : undefined;
    const h = acc.header;
    if (h.kind.tag === 'requestStarted') {
      return { type: 'requestBody', method: h.method, url: h.url, body };
    }
    if (h.kind.tag === 'responseCompleted') {
      return {
        type: 'responseCompleted',
        method: h.method,
        url: h.url,
        statusCode: h.kind.statusCode,
        durationMs: h.kind.durationMs,
        body,
      };
    }
    return {
      type: 'responseFailed',
      method: h.method,
      url: h.url,
      statusCode: h.kind.statusCode,
      durationMs: h.kind.durationMs,
      reason: h.kind.reason,
      body,
    };
  }

  private finalizeHeaderWithoutBody(h: PendingHttpHeader): ConsoleHttpEvent[] {
    if (h.kind.tag === 'requestStarted') return [];
    if (h.kind.tag === 'responseCompleted') {
      return [
        {
          type: 'responseCompleted',
          method: h.method,
          url: h.url,
          statusCode: h.kind.statusCode,
          durationMs: h.kind.durationMs,
        },
      ];
    }
    return [
      {
        type: 'responseFailed',
        method: h.method,
        url: h.url,
        statusCode: h.kind.statusCode,
        durationMs: h.kind.durationMs,
        reason: h.kind.reason,
      },
    ];
  }

  private normalizeTalkerLine(line: string): string {
    let cleaned = stripPlatformLogPrefix(line);
    if (cleaned.startsWith('│ ')) cleaned = cleaned.slice(2);
    else if (cleaned.startsWith('│')) cleaned = cleaned.slice(1);
    else if (cleaned.startsWith('┌') || cleaned.startsWith('└') || cleaned.startsWith('├')) {
      cleaned = cleaned.slice(1);
    }
    return cleaned;
  }

  private isTalkerBorder(trimmed: string): boolean {
    const ns = trimmed.replace(/\s+/g, '');
    return ns.length >= 8 && /^[─═\-┌┐└┘├┤]+$/.test(ns);
  }

  private ingestTalkerLine(line: string): ConsoleHttpEvent[] {
    const normalized = this.normalizeTalkerLine(line);
    const trimmed = normalized.trim();

    if (trimmed.startsWith('[http-request]')) {
      return this.flushTalker();
    }

    if (trimmed.startsWith('[http-response]') || trimmed.startsWith('[http-error]')) {
      const events = this.flushTalker();
      const isError = trimmed.startsWith('[http-error]');
      const rest = trimmed.slice(isError ? '[http-error]'.length : '[http-response]'.length);
      const m = /\[([A-Za-z]+)\]\s+(\S+)/.exec(rest);
      if (m && (m[2].includes('://') || m[2].startsWith('/'))) {
        this.talkerPending = {
          method: m[1].toUpperCase(),
          url: m[2].trim(),
          isError,
          isCollectingData: false,
          dataFinished: false,
          isJson: false,
          scan: { depth: 0, inString: false, isEscaped: false },
          dataLines: [],
        };
      }
      return events;
    }

    if (!this.talkerPending) return [];
    const p = this.talkerPending;

    if (this.isTalkerBorder(trimmed)) {
      return this.flushTalker();
    }

    if (p.isCollectingData && (!p.isJson || p.scan.depth <= 0) && (trimmed.startsWith('Headers:') || trimmed.startsWith('Redirects:'))) {
      p.isCollectingData = false;
      p.dataFinished = true;
      return [];
    }

    if (p.isCollectingData && !p.dataFinished) {
      p.dataLines.push(normalized);
      if (p.isJson) {
        scanJsonBalance(normalized, p.scan);
        if (p.scan.depth <= 0) {
          p.isCollectingData = false;
          p.dataFinished = true;
        }
      }
      return [];
    }

    if (trimmed.startsWith('Status:')) {
      const code = Number(trimmed.slice('Status:'.length).trim());
      if (Number.isInteger(code)) p.statusCode = code;
      return [];
    }
    if (trimmed.startsWith('Time:')) {
      const ms = Number(trimmed.slice('Time:'.length).replace(/ms/gi, '').trim());
      if (Number.isFinite(ms)) p.durationMs = Math.round(ms);
      return [];
    }
    if (trimmed.startsWith('Message:')) {
      const msg = trimmed.slice('Message:'.length).trim();
      if (msg) p.errorMessage = msg;
      return [];
    }
    if (trimmed.startsWith('Data:') && !p.dataFinished) {
      const first = trimmed.slice('Data:'.length).trim();
      const isJson = first.startsWith('{') || first.startsWith('[');
      p.isCollectingData = true;
      p.isJson = isJson;
      if (first) {
        p.dataLines.push(first);
        if (isJson) {
          scanJsonBalance(first, p.scan);
          if (p.scan.depth <= 0) {
            p.isCollectingData = false;
            p.dataFinished = true;
          }
        }
      }
      return [];
    }
    return [];
  }

  private ingestOkHttpLine(line: string): ConsoleHttpEvent[] | null {
    const stripped = stripPlatformLogPrefix(line).trim();
    if (!stripped) {
      if (this.okHttpPending && !this.okHttpPending.inBody) {
        this.okHttpPending.inBody = true;
        return [];
      }
      return null;
    }

    // Request start: `--> POST https://api.example.com/v1/user http/1.1`
    const reqStart = /^-->\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(https?:\/\/\S+)/i.exec(stripped);
    if (reqStart) {
      const events = this.flushOkHttp();
      const method = reqStart[1].toUpperCase();
      const url = reqStart[2];
      this.lastOkHttpReq = { method, url };
      this.okHttpPending = {
        direction: 'req',
        method,
        url,
        inBody: false,
        headers: {},
        bodyLines: [],
      };
      events.push({ type: 'requestStarted', method, url });
      return events;
    }

    // Request end: `--> END POST (123-byte body)`
    if (this.okHttpPending?.direction === 'req' && /^-->\s+END\b/i.test(stripped)) {
      return this.flushOkHttp();
    }

    // Response start: `<-- 200 OK https://api.example.com/v1/user (123ms)` or `<-- 200 https://... (123ms)`
    const resStart = /^<--\s+(\d{3})\s+(?:[^h\s]+\s+)?(https?:\/\/\S+)(?:\s+\((\d+)ms[^)]*\))?/i.exec(stripped);
    if (resStart) {
      const events = this.flushOkHttp();
      const statusCode = Number(resStart[1]);
      const url = resStart[2];
      const durationMs = resStart[3] ? Number(resStart[3]) : undefined;
      const method =
        this.lastOkHttpReq && this.lastOkHttpReq.url === url ? this.lastOkHttpReq.method : 'GET';
      this.okHttpPending = {
        direction: 'res',
        method,
        url,
        statusCode,
        durationMs,
        inBody: false,
        headers: {},
        bodyLines: [],
      };
      return events;
    }

    // Response failed: `<-- HTTP FAILED: java.io.IOException: ...`
    const resFail = /^<--\s+HTTP\s+FAILED:\s*(.+)$/i.exec(stripped);
    if (resFail) {
      const events = this.flushOkHttp();
      if (this.lastOkHttpReq) {
        events.push({
          type: 'responseFailed',
          method: this.lastOkHttpReq.method,
          url: this.lastOkHttpReq.url,
          reason: resFail[1].trim(),
        });
      }
      return events;
    }

    // Response end: `<-- END HTTP (456-byte body)`
    if (this.okHttpPending?.direction === 'res' && /^<--\s+END\s+HTTP\b/i.test(stripped)) {
      return this.flushOkHttp();
    }

    if (!this.okHttpPending) return null;

    const p = this.okHttpPending;
    if (!p.inBody) {
      const hdrMatch = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(stripped);
      if (hdrMatch) {
        p.headers[hdrMatch[1]] = hdrMatch[2];
        return [];
      }
      // Body started directly without blank line (some logcat wrappers drop empty lines)
      if (stripped.startsWith('{') || stripped.startsWith('[') || stripped.startsWith('<')) {
        p.inBody = true;
        p.bodyLines.push(stripped);
        return [];
      }
      return [];
    }

    p.bodyLines.push(stripped);
    return [];
  }

  private flushOkHttp(): ConsoleHttpEvent[] {
    if (!this.okHttpPending) return [];
    const p = this.okHttpPending;
    this.okHttpPending = null;
    const joined = p.bodyLines.join('\n').trim();
    const body = joined ? prettyJsonIfPossible(joined) : undefined;
    const headers = Object.keys(p.headers).length > 0 ? p.headers : undefined;

    if (p.direction === 'req') {
      if (!body && !headers) return [];
      return [
        {
          type: 'requestBody',
          method: p.method,
          url: p.url,
          headers,
          body,
        },
      ];
    }

    return [
      {
        type: 'responseCompleted',
        method: p.method,
        url: p.url,
        statusCode: p.statusCode,
        durationMs: p.durationMs,
        headers,
        body,
      },
    ];
  }

  private flushTalker(): ConsoleHttpEvent[] {
    if (!this.talkerPending) return [];
    const p = this.talkerPending;
    this.talkerPending = null;
    const joined = p.dataLines.join('\n').trim();
    const body = joined ? prettyJsonIfPossible(joined) : undefined;
    if (p.isError) {
      return [
        {
          type: 'responseFailed',
          method: p.method,
          url: p.url,
          statusCode: p.statusCode,
          durationMs: p.durationMs,
          reason: p.errorMessage || (p.statusCode ? String(p.statusCode) : 'Error'),
          body,
        },
      ];
    }
    return [
      {
        type: 'responseCompleted',
        method: p.method,
        url: p.url,
        statusCode: p.statusCode,
        durationMs: p.durationMs,
        body,
      },
    ];
  }
}
