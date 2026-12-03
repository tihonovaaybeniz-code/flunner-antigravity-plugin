import WebSocket from 'ws';
import type {
  DecryptionSource,
  NetworkEntryDetail,
  NetworkEntrySummary,
  NetworkSource,
} from '../shared/types.js';

export interface ExternalNetworkEvent {
  id: string;
  source: Exclude<NetworkSource, 'vm-service' | 'console' | 'umekit'>;
  method: string;
  url: string;
  startTimeMs?: number;
  statusCode?: number;
  durationMs?: number;
  responseSize?: number;
  contentType?: string;
  state?: 'pending' | 'completed' | 'error';
  error?: string;
  requestHeaders?: Record<string, unknown>;
  responseHeaders?: Record<string, unknown>;
  requestBody?: string;
  responseBody?: string;
  responseImageDataUrl?: string;
}
import {
  ConsoleHttpLogParser,
  decryptPayloadsWithRsa,
  isStillEncryptedResponsePayload,
  type ConsoleHttpEvent,
  type RsaKeyStore,
} from './networkCrypto.js';

const MAX_NETWORK_ENTRIES = 1000;
const MAX_BODY_CHARS = 120_000;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface UmeLogItem {
  id: string;
  url: string;
  method: string;
  startTimeMs: number;
  statusCode?: number;
  durationMs?: number;
  error?: string;
  requestHeaders?: Record<string, unknown>;
  responseHeaders?: Record<string, unknown>;
  requestData?: string;
  responseData?: string;
}

function normalizeVmWsUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  let wsUri = trimmed;
  if (wsUri.startsWith('http://')) {
    wsUri = `ws://${wsUri.slice('http://'.length)}`;
  } else if (wsUri.startsWith('https://')) {
    wsUri = `wss://${wsUri.slice('https://'.length)}`;
  }
  if (!wsUri.endsWith('/ws')) {
    wsUri = wsUri.endsWith('/') ? `${wsUri}ws` : `${wsUri}/ws`;
  }
  return wsUri;
}

function shellEscapeSingle(str: string): string {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

export function buildCurlCommand(entry: {
  method: string;
  url: string;
  requestHeaders?: Record<string, unknown>;
  requestBody?: string;
}): string {
  const parts = ['curl', '-X', entry.method || 'GET', shellEscapeSingle(entry.url)];
  if (entry.requestHeaders) {
    for (const [k, v] of Object.entries(entry.requestHeaders)) {
      if (k.toLowerCase() === 'content-length') continue;
      const val = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      parts.push('-H', shellEscapeSingle(`${k}: ${val}`));
    }
  }
  if (entry.requestBody && entry.requestBody.length > 0 && entry.requestBody.length <= 20_000) {
    parts.push('--data-raw', shellEscapeSingle(entry.requestBody));
  }
  return parts.join(' \\\n  ');
}

function parseUrlParts(rawUrl: string): { host: string; path: string } {
  try {
    const u = new URL(rawUrl);
    return { host: u.host, path: `${u.pathname}${u.search}` || '/' };
  } catch {
    return { host: '', path: rawUrl };
  }
}

function normalizeUrlForMatch(rawUrl: string): { full: string; path: string } {
  const trimmed = rawUrl.trim();
  try {
    const u = new URL(trimmed);
    const cleanPath = `${u.pathname.replace(/\/+$/, '') || '/'}${u.search}`;
    return { full: `${u.protocol}//${u.host.toLowerCase()}${cleanPath}`, path: cleanPath };
  } catch {
    const cleanPath = trimmed.replace(/\/+$/, '') || '/';
    return { full: cleanPath, path: cleanPath };
  }
}

function getHeaderValue(headers: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!headers) return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      const raw = Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
      return raw.trim() || undefined;
    }
  }
  return undefined;
}

function decodeByteArray(
  bytes: unknown,
  contentType?: string,
): { text?: string; imageDataUrl?: string; size: number } {
  if (!Array.isArray(bytes) || bytes.length === 0) {
    return { size: 0 };
  }
  const buf = Buffer.from(bytes as number[]);
  const ct = (contentType || '').toLowerCase();
  if (ct.startsWith('image/')) {
    const mime = ct.split(';')[0].trim();
    if (buf.length <= 2 * 1024 * 1024) {
      return {
        imageDataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        text: `[Binary image: ${mime}, ${buf.length} bytes]`,
        size: buf.length,
      };
    }
    return { text: `[Large binary image: ${mime}, ${buf.length} bytes]`, size: buf.length };
  }

  let text = buf.toString('utf-8');
  if (text.length > MAX_BODY_CHARS) {
    text = `${text.slice(0, MAX_BODY_CHARS)}\n... [truncated ${text.length - MAX_BODY_CHARS} chars]`;
  }
  return { text, size: buf.length };
}

function normalizeNonEmpty(s?: string): string | undefined {
  const t = s?.trim();
  if (!t || t === '<empty>') return undefined;
  return s;
}

const UME_EVAL_EXPRESSION = `(() {
  String? enc(dynamic v) {
    if (v == null) return null;
    if (v is String) return v;
    if (v is List<int>) return '<bytes ' + v.length.toString() + '>';
    try { return jsonEncode(v, toEncodable: (o) => o.toString()); } catch (_) { return v.toString(); }
  }
  Map<String, String>? hdr(Map<String, dynamic>? m) {
    if (m == null || m.isEmpty) return null;
    final out = <String, String>{};
    m.forEach((k, v) {
      if (v is List) { out[k] = v.map((x) => x.toString()).join(', '); }
      else if (v != null) { out[k] = v.toString(); }
    });
    return out;
  }
  return jsonEncode(UmeDioInterceptor.instance.logs.reversed.take(60).toList().reversed.map((e) => {
    'id': e.id,
    'url': e.url,
    'method': e.method,
    'startTimeMicros': e.startTime.microsecondsSinceEpoch,
    'statusCode': e.statusCode,
    'durationMs': e.durationMs,
    'error': e.error,
    'requestHeaders': hdr(e.requestHeaders),
    'responseHeaders': hdr(e.responseHeaders),
    'requestData': enc(e.requestData),
    'responseData': enc(e.responseData),
  }).toList());
})()`;

export class VmServiceInspector {
  private ws: WebSocket | null = null;
  private rpcId = 1;
  private pending = new Map<number, PendingRpc>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollCycle = 0;

  private isolateIds = new Set<string>();
  private enabledIsolates = new Set<string>();
  private lastUpdatedSinceMicros = new Map<string, number>();

  // UmeKit bridge state per isolate
  private umeExtensionSupported = new Map<string, boolean>();
  private umeLastMicros = new Map<string, number>();
  private umeServiceLibId = new Map<string, string>();
  private umeLibLookupFailures = new Map<string, number>();
  private umeEvalUnsupported = new Set<string>();
  private umeEvalFailures = new Map<string, number>();
  private umeSeenSignatures = new Map<string, string>();

  // Console [HTTP] + TalkerDioLogger parser
  private consoleParser = new ConsoleHttpLogParser();

  private seqCounter = 0;
  private entriesById = new Map<string, NetworkEntryDetail>();
  private orderedIds: string[] = [];
  private fetchedDetails = new Set<string>();

  public connected = false;
  public wsUri: string | null = null;

  constructor(
    private readonly rsaKeyStore?: RsaKeyStore,
    private readonly onStatusLog?: (msg: string, level?: 'system' | 'warn' | 'error') => void,
  ) {}

  async connect(rawUri: string): Promise<void> {
    this.disconnect();
    const wsUri = normalizeVmWsUri(rawUri);
    this.wsUri = wsUri;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUri);
      this.ws = ws;
      let settled = false;

      const openTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timeout connecting to Dart VM Service at ${wsUri}`));
        }
      }, 6000);

      ws.on('open', async () => {
        clearTimeout(openTimeout);
        this.connected = true;
        this.onStatusLog?.(`Connected to Dart VM Service (${wsUri})`, 'system');
        if (!settled) {
          settled = true;
          resolve();
        }
        try {
          await this.bootstrapVm();
        } catch (err) {
          this.onStatusLog?.(`VM Service bootstrap warning: ${(err as Error).message}`, 'warn');
        }
      });

      ws.on('message', (data) => {
        this.handleMessage(data.toString('utf-8'));
      });

      ws.on('error', (err) => {
        clearTimeout(openTimeout);
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.onStatusLog?.(`VM Service socket error: ${err.message}`, 'warn');
        }
      });

      ws.on('close', () => {
        clearTimeout(openTimeout);
        this.connected = false;
        this.stopPolling();
        this.rejectAllPending(new Error('VM Service disconnected'));
      });
    });
  }

  disconnect(): void {
    this.stopPolling();
    this.connected = false;
    this.isolateIds.clear();
    this.enabledIsolates.clear();
    this.lastUpdatedSinceMicros.clear();
    this.umeExtensionSupported.clear();
    this.umeLastMicros.clear();
    this.umeServiceLibId.clear();
    this.umeLibLookupFailures.clear();
    this.umeEvalUnsupported.clear();
    this.umeEvalFailures.clear();
    this.rejectAllPending(new Error('VM Service disconnected'));
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  clear(): void {
    this.entriesById.clear();
    this.orderedIds = [];
    this.fetchedDetails.clear();
    this.umeSeenSignatures.clear();
    this.seqCounter++;
  }

  getCount(): number {
    return this.orderedIds.length;
  }

  getLastSeq(): number {
    return this.seqCounter;
  }

  /**
   * Channel 2: Feed console log lines (`[HTTP]`, `TalkerDioLogger`, `OkHttp`, etc.) for live plaintext fusion & capture.
   */
  ingestConsoleLine(line: string): void {
    const events = this.consoleParser.ingest(line);
    for (const ev of events) {
      this.applyConsoleEvent(ev);
    }
  }

  /**
   * Channel 4: Ingest HTTP/HTTPS requests captured by Web CDP, Node Hook, or Local MITM Proxy.
   */
  ingestExternalRequest(ev: ExternalNetworkEvent): void {
    const compositeId = `${ev.source}::${ev.id}`;
    const existing = this.entriesById.get(compositeId);
    const method = (ev.method || existing?.method || 'GET').toUpperCase();
    const url = ev.url || existing?.url || '';
    if (!url) return;

    const { host, path } = parseUrlParts(url);
    const reqHeaders = ev.requestHeaders ?? existing?.requestHeaders;
    const resHeaders = ev.responseHeaders ?? existing?.responseHeaders;
    const contentType =
      ev.contentType ||
      getHeaderValue(resHeaders, 'content-type') ||
      existing?.contentType;

    const truncateBody = (s?: string): string | undefined => {
      if (s === undefined) return undefined;
      if (s.length > MAX_BODY_CHARS) {
        return `${s.slice(0, MAX_BODY_CHARS)}\n... [truncated ${s.length - MAX_BODY_CHARS} chars]`;
      }
      return s;
    };

    const nextReqBody = truncateBody(ev.requestBody);
    const nextResBody = truncateBody(ev.responseBody);

    const entry: NetworkEntryDetail = existing
      ? {
          ...existing,
          method,
          url,
          path,
          host,
          statusCode: ev.statusCode ?? existing.statusCode,
          durationMs: ev.durationMs ?? existing.durationMs,
          responseSize: ev.responseSize ?? existing.responseSize,
          contentType,
          state:
            ev.state ??
            (ev.error
              ? 'error'
              : ev.statusCode !== undefined
                ? 'completed'
                : existing.state),
          error: ev.error ?? existing.error,
          requestHeaders: reqHeaders,
          responseHeaders: resHeaders,
          wireRequestBody: nextReqBody ?? existing.wireRequestBody,
          wireResponseBody: nextResBody ?? existing.wireResponseBody,
          responseImageDataUrl: ev.responseImageDataUrl ?? existing.responseImageDataUrl,
        }
      : {
          seq: ++this.seqCounter,
          id: compositeId,
          method,
          url,
          path,
          host,
          startTimeMs: ev.startTimeMs ?? Date.now(),
          statusCode: ev.statusCode,
          durationMs: ev.durationMs,
          responseSize: ev.responseSize,
          contentType,
          state:
            ev.state ??
            (ev.error
              ? 'error'
              : ev.statusCode !== undefined
                ? 'completed'
                : 'pending'),
          error: ev.error,
          source: ev.source,
          requestHeaders: reqHeaders,
          responseHeaders: resHeaders,
          wireRequestBody: nextReqBody,
          wireResponseBody: nextResBody,
          responseImageDataUrl: ev.responseImageDataUrl,
          decryptionSource: 'none',
          curl: buildCurlCommand({
            method,
            url,
            requestHeaders: reqHeaders,
            requestBody: nextReqBody,
          }),
        };

    this.upsertEntry(entry);
    this.tryApplyLocalRsa(entry);
    this.refreshEffectiveFields(entry);
    entry.seq = ++this.seqCounter;
  }

  /**
   * Channel 3: Re-run local RSA decryption across all existing captured entries when key changes.
   */
  redecryptAll(): void {
    const key = this.rsaKeyStore?.getActiveKey() || null;
    for (const id of this.orderedIds) {
      const entry = this.entriesById.get(id);
      if (!entry) continue;
      if (!key) {
        if (entry.decryptionSource === 'local-rsa') {
          entry.decryptedRequestBody = undefined;
          entry.decryptedResponseBody = undefined;
          entry.decryptionSource = 'none';
          this.refreshEffectiveFields(entry);
          entry.seq = ++this.seqCounter;
        }
      } else if (
        (entry.decryptionSource === 'none' || !entry.decryptionSource || entry.decryptionSource === 'local-rsa') &&
        entry.hasEncryptedHeader
      ) {
        if (this.tryApplyLocalRsa(entry)) {
          entry.seq = ++this.seqCounter;
        }
      }
    }
  }

  listSummaries(sinceSeq = 0): { items: NetworkEntrySummary[]; reset: boolean; lastSeq: number } {
    const reset = sinceSeq > this.seqCounter;
    const items: NetworkEntrySummary[] = [];
    for (const id of this.orderedIds) {
      const e = this.entriesById.get(id);
      if (!e) continue;
      if (reset || sinceSeq === 0 || e.seq > sinceSeq) {
        items.push(this.toSummary(e));
      }
    }
    return { items, reset, lastSeq: this.seqCounter };
  }

  async getDetail(requestId: string): Promise<NetworkEntryDetail | undefined> {
    const existing = this.entriesById.get(requestId);
    if (!existing) return undefined;

    if (this.connected && !this.fetchedDetails.has(requestId) && existing.source === 'vm-service') {
      const [isolateId, rawId] = requestId.split('::');
      if (isolateId && rawId) {
        await this.fetchFullRequestDetail(isolateId, rawId, requestId);
      }
    }
    const latest = this.entriesById.get(requestId);
    if (latest) {
      this.tryApplyLocalRsa(latest);
      this.refreshEffectiveFields(latest);
    }
    return latest;
  }

  private toSummary(e: NetworkEntryDetail): NetworkEntrySummary {
    return {
      seq: e.seq,
      id: e.id,
      method: e.method,
      url: e.url,
      path: e.path,
      host: e.host,
      statusCode: e.statusCode,
      durationMs: e.durationMs,
      responseSize: e.responseSize,
      contentType: e.contentType,
      startTimeMs: e.startTimeMs,
      state: e.state,
      error: e.error,
      source: e.source,
      hasEncryptedHeader: e.hasEncryptedHeader,
      decryptionSource: e.decryptionSource || 'none',
      isEncryptedWireOnly: e.isEncryptedWireOnly,
    };
  }

  private refreshEffectiveFields(entry: NetworkEntryDetail): void {
    const ek = getHeaderValue(entry.requestHeaders, 'ek');
    entry.hasEncryptedHeader = Boolean(ek);

    // Guard: never mislabel still-encrypted response payloads as plaintext
    if (
      entry.hasEncryptedHeader &&
      entry.decryptionSource !== 'local-rsa' &&
      isStillEncryptedResponsePayload(entry.decryptedResponseBody)
    ) {
      entry.decryptedResponseBody = undefined;
      if (!normalizeNonEmpty(entry.decryptedRequestBody) || entry.decryptedRequestBody === entry.wireRequestBody) {
        entry.decryptionSource = 'none';
      }
    }

    entry.requestBody = normalizeNonEmpty(entry.decryptedRequestBody) ?? normalizeNonEmpty(entry.wireRequestBody);
    entry.responseBody = normalizeNonEmpty(entry.decryptedResponseBody) ?? normalizeNonEmpty(entry.wireResponseBody);

    const hasPlain = Boolean(normalizeNonEmpty(entry.decryptedResponseBody) || normalizeNonEmpty(entry.decryptedRequestBody));
    if (!hasPlain && entry.decryptionSource !== 'none') {
      entry.decryptionSource = 'none';
    }
    entry.isEncryptedWireOnly = Boolean(
      entry.hasEncryptedHeader &&
        !normalizeNonEmpty(entry.decryptedResponseBody) &&
        (!entry.decryptionSource || entry.decryptionSource === 'none'),
    );

    entry.curl = buildCurlCommand({
      method: entry.method,
      url: entry.url,
      requestHeaders: entry.requestHeaders,
      requestBody: entry.requestBody,
    });
  }

  private tryApplyLocalRsa(entry: NetworkEntryDetail): boolean {
    if (entry.decryptionSource && entry.decryptionSource !== 'none' && entry.decryptionSource !== 'local-rsa') {
      return false;
    }
    const ek = getHeaderValue(entry.requestHeaders, 'ek');
    const privateKey = this.rsaKeyStore?.getActiveKey();
    if (!ek || !privateKey) return false;

    const decrypted = decryptPayloadsWithRsa({
      ekHeader: ek,
      wireRequestBody: entry.wireRequestBody,
      wireResponseBody: entry.wireResponseBody,
      privateKey,
    });

    let changed = false;
    if (decrypted.requestPlaintext && decrypted.requestPlaintext !== entry.decryptedRequestBody) {
      entry.decryptedRequestBody = decrypted.requestPlaintext;
      changed = true;
    }
    if (decrypted.responsePlaintext && decrypted.responsePlaintext !== entry.decryptedResponseBody) {
      entry.decryptedResponseBody = decrypted.responsePlaintext;
      changed = true;
    }
    if (changed) {
      entry.decryptionSource = 'local-rsa';
      this.refreshEffectiveFields(entry);
    }
    return changed;
  }

  private findMatchingEntry(method: string, url: string, nearTsMs: number, windowMs = 15_000): NetworkEntryDetail | undefined {
    const normTarget = normalizeUrlForMatch(url);
    const upperMethod = method.toUpperCase();
    let best: NetworkEntryDetail | undefined;
    let bestDelta = Infinity;

    for (let i = this.orderedIds.length - 1; i >= 0; i--) {
      const e = this.entriesById.get(this.orderedIds[i]);
      if (!e || e.method.toUpperCase() !== upperMethod) continue;
      const normExisting = normalizeUrlForMatch(e.url);
      const urlMatch =
        normExisting.full === normTarget.full ||
        normExisting.path === normTarget.path ||
        (normTarget.path.length > 3 && normExisting.path.endsWith(normTarget.path));
      if (!urlMatch) continue;
      const delta = Math.abs(e.startTimeMs - nearTsMs);
      if (delta <= windowMs && delta < bestDelta) {
        best = e;
        bestDelta = delta;
      }
    }
    return best;
  }

  private applyPlaintextFusion(
    entry: NetworkEntryDetail,
    source: Exclude<DecryptionSource, 'none'>,
    reqPlain?: string,
    resPlain?: string,
  ): void {
    let applied = false;
    const cleanReq = normalizeNonEmpty(reqPlain);
    const cleanRes = normalizeNonEmpty(resPlain);

    if (cleanReq && cleanReq !== entry.wireRequestBody) {
      entry.decryptedRequestBody = cleanReq;
      applied = true;
    }
    if (cleanRes && (!entry.hasEncryptedHeader || !isStillEncryptedResponsePayload(cleanRes))) {
      entry.decryptedResponseBody = cleanRes;
      applied = true;
    }
    if (applied) {
      // Priority: umekit / console > local-rsa
      if (
        !entry.decryptionSource ||
        entry.decryptionSource === 'none' ||
        entry.decryptionSource === 'local-rsa' ||
        source === 'umekit'
      ) {
        entry.decryptionSource = source;
      }
    }
    this.refreshEffectiveFields(entry);
  }

  private applyConsoleEvent(ev: ConsoleHttpEvent): void {
    const now = Date.now();
    let entry = this.findMatchingEntry(ev.method, ev.url, now, 20_000);

    if (!entry) {
      if (ev.type === 'requestStarted') return; // Wait for VM Service or actual body/response
      const { host, path } = parseUrlParts(ev.url);
      const id = `console::${++this.seqCounter}`;
      entry = {
        seq: this.seqCounter,
        id,
        method: ev.method.toUpperCase(),
        url: ev.url,
        path,
        host,
        startTimeMs: now,
        state: ev.type === 'responseFailed' ? 'error' : ev.type === 'responseCompleted' ? 'completed' : 'pending',
        source: 'console',
        decryptionSource: 'none',
        curl: buildCurlCommand({ method: ev.method, url: ev.url }),
      };
      this.upsertEntry(entry);
    }

    if (ev.type === 'requestBody') {
      if (ev.headers && !entry.requestHeaders) entry.requestHeaders = ev.headers;
      if (ev.body) this.applyPlaintextFusion(entry, 'console', ev.body, undefined);
    } else if (ev.type === 'responseCompleted') {
      if (ev.headers && !entry.responseHeaders) entry.responseHeaders = ev.headers;
      if (ev.statusCode !== undefined && entry.statusCode === undefined) entry.statusCode = ev.statusCode;
      if (ev.durationMs !== undefined && entry.durationMs === undefined) entry.durationMs = ev.durationMs;
      entry.state = 'completed';
      if (ev.body) {
        this.applyPlaintextFusion(entry, 'console', undefined, ev.body);
      }
    } else if (ev.type === 'responseFailed') {
      if (ev.headers && !entry.responseHeaders) entry.responseHeaders = ev.headers;
      if (ev.statusCode !== undefined && entry.statusCode === undefined) entry.statusCode = ev.statusCode;
      if (ev.durationMs !== undefined && entry.durationMs === undefined) entry.durationMs = ev.durationMs;
      entry.error = entry.error || ev.reason;
      entry.state = 'error';
      if (ev.body) {
        this.applyPlaintextFusion(entry, 'console', undefined, ev.body);
      }
    }

    this.tryApplyLocalRsa(entry);
    this.refreshEffectiveFields(entry);
    entry.seq = ++this.seqCounter;
  }

  private applyUmeLog(item: UmeLogItem): void {
    let entry = this.findMatchingEntry(item.method, item.url, item.startTimeMs, 15_000);
    if (!entry) {
      const umeId = `umekit::${item.id}`;
      entry = this.entriesById.get(umeId);
      if (!entry) {
        const { host, path } = parseUrlParts(item.url);
        entry = {
          seq: ++this.seqCounter,
          id: umeId,
          method: item.method.toUpperCase(),
          url: item.url,
          path,
          host,
          startTimeMs: item.startTimeMs,
          state: item.error ? 'error' : item.statusCode !== undefined ? 'completed' : 'pending',
          source: 'umekit',
          requestHeaders: item.requestHeaders,
          responseHeaders: item.responseHeaders,
          decryptionSource: 'none',
          curl: buildCurlCommand({
            method: item.method,
            url: item.url,
            requestHeaders: item.requestHeaders,
          }),
        };
        this.upsertEntry(entry);
      }
    }

    if (!entry.requestHeaders && item.requestHeaders) entry.requestHeaders = item.requestHeaders;
    if (!entry.responseHeaders && item.responseHeaders) entry.responseHeaders = item.responseHeaders;
    if (item.statusCode !== undefined && entry.statusCode === undefined) entry.statusCode = item.statusCode;
    if (item.durationMs !== undefined && entry.durationMs === undefined) entry.durationMs = item.durationMs;
    if (item.error && !entry.error) entry.error = item.error;
    if (item.error) entry.state = 'error';
    else if (item.statusCode !== undefined || item.responseData) entry.state = 'completed';

    this.refreshEffectiveFields(entry);
    this.applyPlaintextFusion(entry, 'umekit', item.requestData, item.responseData);
    this.tryApplyLocalRsa(entry);
    this.refreshEffectiveFields(entry);
    entry.seq = ++this.seqCounter;
  }

  // -------------------- Dart VM Service RPC --------------------

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>;
        const err = new Error(String(errObj.message || JSON.stringify(errObj))) as Error & { code?: number };
        if (typeof errObj.code === 'number') err.code = errObj.code;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'streamNotify') {
      const params = msg.params as Record<string, unknown> | undefined;
      const event = params?.event as Record<string, unknown> | undefined;
      if (params?.streamId === 'Isolate' && event) {
        const iso = event.isolate as Record<string, unknown> | undefined;
        const isoId = typeof iso?.id === 'string' ? iso.id : undefined;
        if (!isoId) return;
        if (event.kind === 'IsolateStart' || event.kind === 'IsolateRunnable') {
          this.isolateIds.add(isoId);
          void this.enableHttpLoggingForIsolate(isoId);
        } else if (event.kind === 'IsolateExit') {
          this.isolateIds.delete(isoId);
          this.enabledIsolates.delete(isoId);
          this.umeServiceLibId.delete(isoId);
          this.umeExtensionSupported.delete(isoId);
          this.umeEvalUnsupported.delete(isoId);
        }
      }
    }
  }

  private callRpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('VM Service socket not open'));
    }
    const id = this.rpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`VM Service RPC ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private async bootstrapVm(): Promise<void> {
    try {
      await this.callRpc('streamListen', { streamId: 'Isolate' });
    } catch {
      // ignore if already subscribed
    }
    await this.refreshIsolates();
    this.startPolling();
  }

  private async refreshIsolates(): Promise<void> {
    try {
      const vm = (await this.callRpc('getVM')) as { isolates?: Array<{ id?: string }> };
      const isolates = vm?.isolates || [];
      for (const iso of isolates) {
        if (iso.id) {
          this.isolateIds.add(iso.id);
          await this.enableHttpLoggingForIsolate(iso.id);
        }
      }
    } catch {
      // ignore
    }
  }

  private async enableHttpLoggingForIsolate(isolateId: string): Promise<void> {
    if (this.enabledIsolates.has(isolateId)) return;
    try {
      await this.callRpc('ext.dart.io.httpEnableTimelineLogging', {
        isolateId,
        enabled: true,
      });
      this.enabledIsolates.add(isolateId);
    } catch {
      // Some isolates do not expose dart:io extension
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollCycle = 0;
    this.pollTimer = setInterval(() => {
      if (!this.connected) return;
      this.pollCycle++;
      if (this.pollCycle % 6 === 0) {
        void this.refreshIsolates();
      }
      void this.pollHttpProfiles();
    }, 1000);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollHttpProfiles(): Promise<void> {
    const cycle = this.pollCycle;
    for (const isolateId of Array.from(this.isolateIds)) {
      if (!this.enabledIsolates.has(isolateId)) {
        await this.enableHttpLoggingForIsolate(isolateId);
      }
      if (this.enabledIsolates.has(isolateId)) {
        await this.pollDartIoProfile(isolateId);
      }
      await this.pollUmeKitLogs(isolateId, cycle);
    }
  }

  private async pollDartIoProfile(isolateId: string): Promise<void> {
    try {
      const updatedSince = this.lastUpdatedSinceMicros.get(isolateId);
      const params: Record<string, unknown> = { isolateId };
      if (updatedSince) params.updatedSince = updatedSince;

      const profile = (await this.callRpc('ext.dart.io.getHttpProfile', params, 4000)) as {
        timestamp?: number;
        requests?: Array<Record<string, unknown>>;
      };

      if (typeof profile?.timestamp === 'number') {
        this.lastUpdatedSinceMicros.set(isolateId, profile.timestamp);
      }
      const requests = Array.isArray(profile?.requests) ? profile.requests : [];
      for (const req of requests) {
        const rawId = String(req.id || '');
        if (!rawId) continue;
        const compositeId = `${isolateId}::${rawId}`;
        const method = String(req.method || 'GET').toUpperCase();
        const url = String(req.uri || '');

        let prev = this.entriesById.get(compositeId);
        // If console/umekit created a preliminary entry moments earlier, inherit its plaintext!
        if (!prev && url) {
          const matched = this.findMatchingEntry(method, url, Date.now(), 8000);
          if (matched && (matched.source === 'console' || matched.source === 'umekit')) {
            prev = matched;
            this.entriesById.delete(matched.id);
            const idx = this.orderedIds.indexOf(matched.id);
            if (idx >= 0) this.orderedIds.splice(idx, 1);
          }
        }

        const { host, path } = parseUrlParts(url || prev?.url || '');
        const startTimeMicros = typeof req.startTime === 'number' ? req.startTime : undefined;
        const endTimeMicros = typeof req.endTime === 'number' ? req.endTime : undefined;
        const durationMs =
          startTimeMicros && endTimeMicros && endTimeMicros >= startTimeMicros
            ? Math.round((endTimeMicros - startTimeMicros) / 1000)
            : prev?.durationMs;

        const reqObj = (req.request || {}) as Record<string, unknown>;
        const resObj = (req.response || {}) as Record<string, unknown>;

        const statusCode =
          typeof resObj.statusCode === 'number' ? resObj.statusCode : prev?.statusCode;
        const error =
          (typeof reqObj.error === 'string' && reqObj.error) ||
          (typeof resObj.error === 'string' && resObj.error) ||
          prev?.error;

        const state: NetworkEntrySummary['state'] = error
          ? 'error'
          : endTimeMicros || statusCode !== undefined || prev?.decryptedResponseBody
            ? 'completed'
            : 'pending';

        const reqHeaders = (reqObj.headers as Record<string, unknown> | undefined) || prev?.requestHeaders;
        const resHeaders = (resObj.headers as Record<string, unknown> | undefined) || prev?.responseHeaders;
        const contentType = getHeaderValue(resHeaders, 'content-type') || prev?.contentType;
        const contentLengthRaw = getHeaderValue(resHeaders, 'content-length');
        const responseSize =
          typeof resObj.contentLength === 'number' && resObj.contentLength >= 0
            ? resObj.contentLength
            : contentLengthRaw
              ? Number(contentLengthRaw) || prev?.responseSize
              : prev?.responseSize;

        const detail: NetworkEntryDetail = {
          seq: ++this.seqCounter,
          id: compositeId,
          method,
          url: url || prev?.url || '',
          path,
          host,
          statusCode,
          durationMs,
          responseSize,
          contentType,
          startTimeMs: prev?.startTimeMs || Date.now(),
          state,
          error,
          source: 'vm-service',
          requestHeaders: reqHeaders,
          responseHeaders: resHeaders,
          wireRequestBody: prev?.wireRequestBody,
          wireResponseBody: prev?.wireResponseBody,
          decryptedRequestBody: prev?.decryptedRequestBody,
          decryptedResponseBody: prev?.decryptedResponseBody,
          decryptionSource: prev?.decryptionSource || 'none',
          responseImageDataUrl: prev?.responseImageDataUrl,
          curl: '',
        };

        this.tryApplyLocalRsa(detail);
        this.refreshEffectiveFields(detail);
        this.upsertEntry(detail);

        if (state !== 'pending' && !this.fetchedDetails.has(compositeId)) {
          void this.fetchFullRequestDetail(isolateId, rawId, compositeId);
        }
      }
    } catch {
      // ignore transient errors during hot restart
    }
  }

  private async pollUmeKitLogs(isolateId: string, cycle: number): Promise<void> {
    // 1. Prefer registered VM Service extension `ext.ume.dioLogs`
    if (this.umeExtensionSupported.get(isolateId) !== false) {
      const sinceMicros = this.umeLastMicros.get(isolateId) || 0;
      try {
        const res = (await this.callRpc(
          'ext.ume.dioLogs',
          { isolateId, sinceMicros: String(sinceMicros) },
          3500,
        )) as Record<string, unknown>;
        this.umeExtensionSupported.set(isolateId, true);
        const latest = Number(res?.latestMicros);
        if (Number.isFinite(latest) && latest > sinceMicros) {
          this.umeLastMicros.set(isolateId, latest);
        }
        const items = this.parseUmeLogEntries(res?.logs);
        for (const item of items) {
          this.applyUmeLog(item);
        }
        return;
      } catch (err) {
        const e = err as Error & { code?: number };
        const lower = (e.message || '').toLowerCase();
        if (
          e.code === -32601 ||
          lower.includes('not found') ||
          lower.includes('not registered') ||
          lower.includes('unknown')
        ) {
          this.umeExtensionSupported.set(isolateId, false);
        } else {
          return;
        }
      }
    }

    // 2. Debug-mode fallback: evaluate directly inside `ume_kit/src/ume_service.dart`
    if (this.umeEvalUnsupported.has(isolateId) || cycle % 2 !== 0) return;

    try {
      let libId = this.umeServiceLibId.get(isolateId);
      if (!libId) {
        const isolate = (await this.callRpc('getIsolate', { isolateId }, 4000)) as {
          libraries?: Array<{ id?: string; uri?: string }>;
        };
        const umeLib = isolate?.libraries?.find((l) =>
          (l.uri || '').includes('ume_kit/src/ume_service.dart'),
        );
        if (!umeLib?.id) {
          const fails = (this.umeLibLookupFailures.get(isolateId) || 0) + 1;
          this.umeLibLookupFailures.set(isolateId, fails);
          if (fails >= 5) this.umeEvalUnsupported.add(isolateId);
          return;
        }
        this.umeLibLookupFailures.delete(isolateId);
        this.umeServiceLibId.set(isolateId, umeLib.id);
        libId = umeLib.id;
      }

      let evalRes = (await this.callRpc(
        'evaluate',
        { isolateId, targetId: libId, expression: UME_EVAL_EXPRESSION },
        4500,
      )) as Record<string, unknown>;

      if (evalRes?.valueAsStringIsTruncated === true && typeof evalRes?.id === 'string') {
        evalRes = (await this.callRpc(
          'getObject',
          { isolateId, objectId: evalRes.id },
          4500,
        )) as Record<string, unknown>;
      }

      if (evalRes?.type === '@Error' || evalRes?.type === 'Error' || evalRes?.type === 'Sentinel') {
        const fails = (this.umeEvalFailures.get(isolateId) || 0) + 1;
        this.umeEvalFailures.set(isolateId, fails);
        if (fails >= 3) this.umeEvalUnsupported.add(isolateId);
        return;
      }

      if (typeof evalRes?.valueAsString !== 'string') return;
      const rawArray = JSON.parse(evalRes.valueAsString);
      this.umeEvalFailures.delete(isolateId);
      const items = this.parseUmeLogEntries(rawArray);
      for (const item of items) {
        const sig = `${item.statusCode ?? ''}|${item.durationMs ?? ''}|${item.error ?? ''}|${item.requestData?.length ?? 0}|${item.responseData?.length ?? 0}`;
        if (this.umeSeenSignatures.get(item.id) !== sig) {
          this.umeSeenSignatures.set(item.id, sig);
          this.applyUmeLog(item);
        }
      }
    } catch (err) {
      const e = err as Error & { code?: number };
      const lower = (e.message || '').toLowerCase();
      if (e.code === -32601 || e.code === 100 || lower.includes('not supported') || lower.includes('expression compiler')) {
        this.umeEvalUnsupported.add(isolateId);
      }
    }
  }

  private parseUmeLogEntries(raw: unknown): UmeLogItem[] {
    if (!Array.isArray(raw)) return [];
    const out: UmeLogItem[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const url = typeof r.url === 'string' ? r.url : '';
      const method = typeof r.method === 'string' ? r.method.toUpperCase() : 'GET';
      const id = String(r.id || `${method}|${url}|${r.startTimeMicros || ''}`);
      if (!url) continue;
      const micros = Number(r.startTimeMicros);
      out.push({
        id,
        url,
        method,
        startTimeMs: Number.isFinite(micros) && micros > 0 ? Math.round(micros / 1000) : Date.now(),
        statusCode: typeof r.statusCode === 'number' ? r.statusCode : undefined,
        durationMs: typeof r.durationMs === 'number' ? r.durationMs : undefined,
        error: typeof r.error === 'string' && r.error ? r.error : undefined,
        requestHeaders:
          r.requestHeaders && typeof r.requestHeaders === 'object'
            ? (r.requestHeaders as Record<string, unknown>)
            : undefined,
        responseHeaders:
          r.responseHeaders && typeof r.responseHeaders === 'object'
            ? (r.responseHeaders as Record<string, unknown>)
            : undefined,
        requestData: typeof r.requestData === 'string' ? r.requestData : undefined,
        responseData: typeof r.responseData === 'string' ? r.responseData : undefined,
      });
    }
    return out;
  }

  private async fetchFullRequestDetail(
    isolateId: string,
    rawId: string,
    compositeId: string,
  ): Promise<void> {
    if (this.fetchedDetails.has(compositeId)) return;
    this.fetchedDetails.add(compositeId);
    try {
      const full = (await this.callRpc(
        'ext.dart.io.getHttpProfileRequest',
        { isolateId, id: rawId },
        5000,
      )) as Record<string, unknown>;

      const entry = this.entriesById.get(compositeId);
      if (!entry || !full) return;

      const reqObj = (full.request || {}) as Record<string, unknown>;
      const resObj = (full.response || {}) as Record<string, unknown>;
      const reqHeaders = (reqObj.headers as Record<string, unknown> | undefined) || entry.requestHeaders;
      const resHeaders = (resObj.headers as Record<string, unknown> | undefined) || entry.responseHeaders;
      const reqCt = getHeaderValue(reqHeaders, 'content-type');
      const resCt = getHeaderValue(resHeaders, 'content-type') || entry.contentType;

      const decodedReq = decodeByteArray(full.requestBody, reqCt);
      const decodedRes = decodeByteArray(full.responseBody, resCt);

      entry.requestHeaders = reqHeaders;
      entry.responseHeaders = resHeaders;
      entry.contentType = resCt;
      if (decodedReq.text !== undefined) entry.wireRequestBody = decodedReq.text;
      if (decodedRes.text !== undefined) entry.wireResponseBody = decodedRes.text;
      if (decodedRes.imageDataUrl) entry.responseImageDataUrl = decodedRes.imageDataUrl;
      if (decodedRes.size > 0) entry.responseSize = decodedRes.size;

      this.tryApplyLocalRsa(entry);
      this.refreshEffectiveFields(entry);
      entry.seq = ++this.seqCounter;
    } catch {
      this.fetchedDetails.delete(compositeId);
    }
  }

  private upsertEntry(entry: NetworkEntryDetail): void {
    if (!this.entriesById.has(entry.id)) {
      this.orderedIds.push(entry.id);
      if (this.orderedIds.length > MAX_NETWORK_ENTRIES) {
        const evicted = this.orderedIds.shift();
        if (evicted) {
          this.entriesById.delete(evicted);
          this.fetchedDetails.delete(evicted);
        }
      }
    }
    this.entriesById.set(entry.id, entry);
  }
}
