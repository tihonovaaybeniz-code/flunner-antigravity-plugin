import { type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { findExecutable, IS_MAC, IS_WINDOWS, killProcessTree, spawnCommand } from './env.js';
import type { ExternalNetworkEvent } from './vmService.js';

const HOOK_SCRIPT_FILENAME = 'flunner-node-net-hook-v1.cjs';

const NODE_HOOK_PRELOAD_SOURCE = `'use strict';
(function () {
  if (globalThis.__FLUNNER_NET_HOOK_INSTALLED__) return;
  const ingestUrl = process.env.FLUNNER_NET_INGEST_URL;
  const token = process.env.FLUNNER_NET_TOKEN || '';
  if (!ingestUrl) return;
  globalThis.__FLUNNER_NET_HOOK_INSTALLED__ = true;

  const http = require('node:http');
  const https = require('node:https');
  const zlib = require('node:zlib');

  const MAX_CAPTURE_BYTES = 128 * 1024;
  let seq = 1;
  let parsedIngest;
  try {
    parsedIngest = new URL(ingestUrl);
  } catch {
    return;
  }

  const origHttpRequest = http.request.bind(http);

  function isIngestTarget(urlStr) {
    return typeof urlStr === 'string' && urlStr.startsWith(ingestUrl);
  }

  function sendEvent(payload) {
    try {
      const body = JSON.stringify(payload);
      const req = origHttpRequest({
        hostname: parsedIngest.hostname,
        port: parsedIngest.port,
        path: parsedIngest.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-flunner-token': token,
        },
        timeout: 1500,
      });
      req.on('error', () => {});
      req.end(body);
    } catch {
      // Never impact user app
    }
  }

  function decodeResponseBuffer(buf, headers) {
    if (!buf || buf.length === 0) return { size: 0 };
    const enc = String(headers?.['content-encoding'] || '').toLowerCase();
    let raw = buf;
    try {
      if (enc.includes('gzip')) raw = zlib.gunzipSync(buf);
      else if (enc.includes('br')) raw = zlib.brotliDecompressSync(buf);
      else if (enc.includes('deflate')) raw = zlib.inflateSync(buf);
    } catch {
      raw = buf;
    }
    const ct = String(headers?.['content-type'] || '').toLowerCase();
    if (ct.startsWith('image/')) {
      const mime = ct.split(';')[0].trim();
      if (raw.length <= 2 * 1024 * 1024) {
        return {
          size: raw.length,
          imageDataUrl: 'data:' + mime + ';base64,' + raw.toString('base64'),
          text: '[Binary image: ' + mime + ', ' + raw.length + ' bytes]',
        };
      }
      return { size: raw.length, text: '[Large image: ' + mime + ', ' + raw.length + ' bytes]' };
    }
    return { size: raw.length, text: raw.toString('utf-8') };
  }

  function normalizeHeaders(h) {
    if (!h || typeof h !== 'object') return undefined;
    const out = {};
    if (typeof h.forEach === 'function') {
      h.forEach((v, k) => { out[String(k)] = String(v); });
      return out;
    }
    for (const [k, v] of Object.entries(h)) {
      if (v === undefined) continue;
      out[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    return out;
  }

  function buildUrlFromArgs(isHttps, arg0, arg1) {
    const proto = isHttps ? 'https:' : 'http:';
    if (typeof arg0 === 'string') return arg0;
    if (arg0 instanceof URL) return arg0.toString();
    const opts = (typeof arg0 === 'object' && arg0) ? arg0 : (typeof arg1 === 'object' && arg1 ? arg1 : {});
    if (opts.href) return String(opts.href);
    const host = opts.hostname || opts.host || 'localhost';
    const port = opts.port && !String(host).includes(':') ? ':' + opts.port : '';
    const path = opts.path || '/';
    return (opts.protocol || proto) + '//' + host + port + path;
  }

  function wrapNodeHttp(mod, isHttps) {
    const origRequest = mod.request;
    const origGet = mod.get;

    function wrappedRequest(arg0, arg1, arg2) {
      const url = buildUrlFromArgs(isHttps, arg0, arg1);
      if (isIngestTarget(url)) {
        return origRequest.apply(mod, arguments);
      }

      const opts =
        (typeof arg0 === 'string' || arg0 instanceof URL)
          ? (typeof arg1 === 'object' && arg1 ? arg1 : {})
          : (typeof arg0 === 'object' && arg0 ? arg0 : {});
      const method = String(opts.method || 'GET').toUpperCase();
      const id = 'nh-' + process.pid + '-' + (seq++);
      const startTimeMs = Date.now();
      const reqChunks = [];
      let reqBytes = 0;

      const req = origRequest.apply(mod, arguments);

      const origWrite = req.write.bind(req);
      req.write = function (chunk, encoding, cb) {
        try {
          if (chunk && reqBytes < MAX_CAPTURE_BYTES) {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf-8');
            reqChunks.push(b.subarray(0, MAX_CAPTURE_BYTES - reqBytes));
            reqBytes += b.length;
          }
        } catch {}
        return origWrite(chunk, encoding, cb);
      };

      const origEnd = req.end.bind(req);
      req.end = function (chunk, encoding, cb) {
        try {
          if (chunk && typeof chunk !== 'function' && reqBytes < MAX_CAPTURE_BYTES) {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf-8');
            reqChunks.push(b.subarray(0, MAX_CAPTURE_BYTES - reqBytes));
            reqBytes += b.length;
          }
        } catch {}
        const reqHeaders = normalizeHeaders(typeof req.getHeaders === 'function' ? req.getHeaders() : opts.headers);
        const reqBody = reqChunks.length > 0 ? Buffer.concat(reqChunks).toString('utf-8') : undefined;
        sendEvent({
          id,
          source: 'node-hook',
          method,
          url,
          startTimeMs,
          state: 'pending',
          requestHeaders: reqHeaders,
          requestBody: reqBody,
        });
        return origEnd(chunk, encoding, cb);
      };

      req.on('response', (res) => {
        const resChunks = [];
        let resBytes = 0;
        const resHeaders = normalizeHeaders(res.headers);
        res.on('data', (chunk) => {
          if (resBytes < MAX_CAPTURE_BYTES) {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            resChunks.push(b.subarray(0, MAX_CAPTURE_BYTES - resBytes));
            resBytes += b.length;
          }
        });
        res.on('end', () => {
          const decoded = decodeResponseBuffer(Buffer.concat(resChunks), res.headers);
          sendEvent({
            id,
            source: 'node-hook',
            method,
            url,
            startTimeMs,
            statusCode: res.statusCode,
            durationMs: Math.max(0, Date.now() - startTimeMs),
            responseSize: decoded.size || resBytes,
            contentType: resHeaders?.['content-type'],
            state: 'completed',
            responseHeaders: resHeaders,
            responseBody: decoded.text,
            responseImageDataUrl: decoded.imageDataUrl,
          });
        });
      });

      req.on('error', (err) => {
        sendEvent({
          id,
          source: 'node-hook',
          method,
          url,
          startTimeMs,
          durationMs: Math.max(0, Date.now() - startTimeMs),
          state: 'error',
          error: err?.message || String(err),
        });
      });

      return req;
    }

    mod.request = wrappedRequest;
    mod.get = function () {
      const req = wrappedRequest.apply(mod, arguments);
      req.end();
      return req;
    };
    void origGet;
  }

  wrapNodeHttp(http, false);
  wrapNodeHttp(https, true);

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async function flunnerWrappedFetch(input, init) {
      let url = '';
      let method = 'GET';
      let reqHeaders;
      let reqBody;
      try {
        if (typeof input === 'string') url = input;
        else if (input instanceof URL) url = input.toString();
        else if (input && typeof input.url === 'string') {
          url = input.url;
          if (input.method) method = String(input.method).toUpperCase();
          if (input.headers) reqHeaders = normalizeHeaders(input.headers);
        }
        if (init?.method) method = String(init.method).toUpperCase();
        if (init?.headers) reqHeaders = normalizeHeaders(init.headers);
        if (typeof init?.body === 'string') reqBody = init.body.slice(0, MAX_CAPTURE_BYTES);
        else if (init?.body instanceof URLSearchParams) reqBody = init.body.toString().slice(0, MAX_CAPTURE_BYTES);
      } catch {}

      if (!url || isIngestTarget(url)) {
        return origFetch(input, init);
      }

      const id = 'nf-' + process.pid + '-' + (seq++);
      const startTimeMs = Date.now();
      sendEvent({
        id,
        source: 'node-hook',
        method,
        url,
        startTimeMs,
        state: 'pending',
        requestHeaders: reqHeaders,
        requestBody: reqBody,
      });

      try {
        const res = await origFetch(input, init);
        const resHeaders = normalizeHeaders(res.headers);
        const ct = resHeaders?.['content-type'] || '';
        let responseBody;
        let responseImageDataUrl;
        let responseSize = Number(resHeaders?.['content-length'] || 0) || undefined;
        try {
          const cloned = res.clone();
          const arrBuf = await cloned.arrayBuffer();
          const buf = Buffer.from(arrBuf);
          responseSize = buf.length;
          if (ct.toLowerCase().startsWith('image/')) {
            const mime = ct.split(';')[0].trim();
            if (buf.length <= 2 * 1024 * 1024) {
              responseImageDataUrl = 'data:' + mime + ';base64,' + buf.toString('base64');
              responseBody = '[Binary image: ' + mime + ', ' + buf.length + ' bytes]';
            }
          } else {
            responseBody = buf.subarray(0, MAX_CAPTURE_BYTES).toString('utf-8');
          }
        } catch {}

        sendEvent({
          id,
          source: 'node-hook',
          method,
          url,
          startTimeMs,
          statusCode: res.status,
          durationMs: Math.max(0, Date.now() - startTimeMs),
          responseSize,
          contentType: ct || undefined,
          state: 'completed',
          responseHeaders: resHeaders,
          responseBody,
          responseImageDataUrl,
        });
        return res;
      } catch (err) {
        sendEvent({
          id,
          source: 'node-hook',
          method,
          url,
          startTimeMs,
          durationMs: Math.max(0, Date.now() - startTimeMs),
          state: 'error',
          error: err?.message || String(err),
        });
        throw err;
      }
    };
  }
})();
`;

export function ensureNodeHookPreloadScript(): string {
  const dir = join(tmpdir(), 'flunner-hooks');
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, HOOK_SCRIPT_FILENAME);
  writeFileSync(scriptPath, NODE_HOOK_PRELOAD_SOURCE, 'utf-8');
  return scriptPath;
}

export class NodeNetworkHookServer {
  private server: http.Server | null = null;
  private token = randomBytes(16).toString('hex');
  private port = 0;
  public active = false;

  constructor(private readonly onEvent: (ev: ExternalNetworkEvent) => void) {}

  async start(): Promise<{ ingestUrl: string; token: string; hookPath: string }> {
    const hookPath = ensureNodeHookPreloadScript();
    if (this.server && this.port > 0) {
      return {
        ingestUrl: `http://127.0.0.1:${this.port}/ingest`,
        token: this.token,
        hookPath,
      };
    }

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/ingest') {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.headers['x-flunner-token'] !== this.token) {
          res.writeHead(403);
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        req.on('data', (c: Buffer) => {
          total += c.length;
          if (total <= 512 * 1024) chunks.push(c);
        });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as ExternalNetworkEvent;
            if (parsed && parsed.id && parsed.url) {
              this.onEvent({ ...parsed, source: 'node-hook' });
            }
          } catch {
            // ignore malformed payload
          }
          res.writeHead(204);
          res.end();
        });
      });
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        this.server = srv;
        this.active = true;
        resolve();
      });
    });

    return {
      ingestUrl: `http://127.0.0.1:${this.port}/ingest`,
      token: this.token,
      hookPath,
    };
  }

  stop(): void {
    this.active = false;
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
    this.port = 0;
  }
}

// ============================================================================
// Chrome DevTools Protocol (CDP) Browser Network Inspector
// Captures Fetch / XHR / Document / Image / HTTPS requests with zero CA setup!
// ============================================================================

interface CdpPendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface CdpRequestMeta {
  url: string;
  method: string;
  startTimeMs: number;
  requestHeaders?: Record<string, unknown>;
  requestBody?: string;
  statusCode?: number;
  responseHeaders?: Record<string, unknown>;
  contentType?: string;
}

interface CdpTargetSocket {
  targetId: string;
  wsUrl: string;
  ws: WebSocket;
  rpcId: number;
  pending: Map<number, CdpPendingRpc>;
  requests: Map<string, CdpRequestMeta>;
}

function collectChromiumCandidates(): string[] {
  if (IS_MAC) {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Arc.app/Contents/MacOS/Arc',
    ];
  }
  if (IS_WINDOWS) {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Google', 'Chrome SxS', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ];
}

export function findChromiumExecutable(): string | undefined {
  for (const p of collectChromiumCandidates()) {
    if (existsSync(p)) return p;
  }
  const pathNames = IS_WINDOWS
    ? ['chrome', 'msedge', 'brave', 'chromium']
    : ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
  for (const name of pathNames) {
    const found = findExecutable(name);
    if (found) return found;
  }
  return undefined;
}

export async function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function httpGetJson(url: string, timeoutMs = 2500): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('CDP HTTP discovery timed out'));
    });
  });
}

export class CdpNetworkInspector {
  private sockets = new Map<string, CdpTargetSocket>();
  private discoveryTimer: NodeJS.Timeout | null = null;
  private browserChild: ChildProcess | null = null;
  private tempProfileDir: string | null = null;

  public connected = false;
  public port?: number;
  public cdpUrl?: string;

  constructor(
    private readonly onEvent: (ev: ExternalNetworkEvent) => void,
    private readonly onStatusLog?: (msg: string, level?: 'system' | 'warn' | 'error') => void,
  ) {}

  async launchBrowserAndAttach(targetUrl: string): Promise<{ ok: boolean; message: string; port?: number }> {
    const chromeBin = findChromiumExecutable();
    if (!chromeBin) {
      return {
        ok: false,
        message: '未找到 Chrome / Edge / Brave / Chromium，请安装浏览器或手动传入 CDP 调试端口。',
      };
    }

    this.disconnect();
    const port = await findFreeLocalPort();
    const profileDir = join(tmpdir(), `flunner-cdp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(profileDir, { recursive: true });
    this.tempProfileDir = profileDir;

    const launchArgs = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      targetUrl,
    ];

    const child = spawnCommand(chromeBin, launchArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    this.browserChild = child;
    child.on('exit', () => {
      if (this.browserChild === child) {
        this.browserChild = null;
        this.disconnect();
      }
    });

    this.onStatusLog?.(`Launching Chromium with CDP on port ${port} -> ${targetUrl}`, 'system');

    // Wait up to 8s for CDP /json/list to come online
    let lastErr = '';
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        const res = await this.attachToEndpoint(`http://127.0.0.1:${port}`);
        if (res.ok) {
          return { ok: true, message: `已启动调试浏览器并接入 CDP 抓包（端口 ${port}）`, port };
        }
        lastErr = res.message;
      } catch (err) {
        lastErr = (err as Error).message;
      }
    }

    return {
      ok: false,
      message: `调试浏览器已启动，但连接 CDP 端口 ${port} 超时：${lastErr || 'no page target'}`,
      port,
    };
  }

  async attachToEndpoint(rawInput: string): Promise<{ ok: boolean; message: string; port?: number }> {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return { ok: false, message: 'CDP 地址或端口为空' };
    }

    // Direct ws:// target URL
    if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
      this.disconnect();
      await this.connectTarget('direct', trimmed);
      this.cdpUrl = trimmed;
      this.connected = true;
      return { ok: true, message: `已接入 CDP WebSocket：${trimmed}` };
    }

    let baseUrl = trimmed;
    if (/^\d+$/.test(trimmed)) {
      baseUrl = `http://127.0.0.1:${trimmed}`;
    } else if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
      baseUrl = `http://${baseUrl}`;
    }
    baseUrl = baseUrl.replace(/\/+$/, '');
    const parsed = new URL(baseUrl);
    const port = Number(parsed.port || 9222);

    const targets = (await httpGetJson(`${baseUrl}/json/list`)) as Array<{
      id?: string;
      type?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }>;

    const pageTargets = (Array.isArray(targets) ? targets : []).filter(
      (t) =>
        t.type === 'page' &&
        typeof t.webSocketDebuggerUrl === 'string' &&
        !String(t.url || '').startsWith('devtools://') &&
        !String(t.url || '').startsWith('chrome-extension://'),
    );

    if (pageTargets.length === 0) {
      return { ok: false, message: `在 ${baseUrl} 未发现可抓包的浏览器页面标签` };
    }

    this.port = port;
    this.cdpUrl = baseUrl;

    for (const t of pageTargets) {
      const id = t.id || t.webSocketDebuggerUrl!;
      if (!this.sockets.has(id)) {
        await this.connectTarget(id, t.webSocketDebuggerUrl!);
      }
    }

    this.connected = this.sockets.size > 0;
    this.startDiscoveryLoop(baseUrl);
    return {
      ok: true,
      message: `已连接 CDP 抓包（${baseUrl}，监听 ${this.sockets.size} 个页面）`,
      port,
    };
  }

  disconnect(): void {
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    for (const sock of this.sockets.values()) {
      for (const p of sock.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP disconnected'));
      }
      sock.pending.clear();
      try {
        sock.ws.removeAllListeners();
        sock.ws.close();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    this.connected = false;
    this.port = undefined;
    this.cdpUrl = undefined;

    if (this.browserChild) {
      killProcessTree(this.browserChild, 'SIGTERM');
      this.browserChild = null;
    }

    if (this.tempProfileDir) {
      const dir = this.tempProfileDir;
      this.tempProfileDir = null;
      setTimeout(() => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }, 1500);
    }
  }

  private startDiscoveryLoop(baseUrl: string): void {
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = setInterval(async () => {
      try {
        const targets = (await httpGetJson(`${baseUrl}/json/list`, 1500)) as Array<{
          id?: string;
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        if (!Array.isArray(targets)) return;
        for (const t of targets) {
          if (
            t.type === 'page' &&
            typeof t.webSocketDebuggerUrl === 'string' &&
            !String(t.url || '').startsWith('devtools://') &&
            !String(t.url || '').startsWith('chrome-extension://')
          ) {
            const id = t.id || t.webSocketDebuggerUrl;
            if (!this.sockets.has(id)) {
              void this.connectTarget(id, t.webSocketDebuggerUrl).catch(() => {});
            }
          }
        }
      } catch {
        // browser may have closed
        if (this.sockets.size === 0) {
          this.connected = false;
        }
      }
    }, 3000);
  }

  private connectTarget(targetId: string, wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const sock: CdpTargetSocket = {
        targetId,
        wsUrl,
        ws,
        rpcId: 1,
        pending: new Map(),
        requests: new Map(),
      };
      let settled = false;

      ws.on('open', async () => {
        this.sockets.set(targetId, sock);
        this.connected = true;
        try {
          await this.sendCdp(sock, 'Network.enable', {
            maxTotalBufferSize: 16 * 1024 * 1024,
            maxResourceBufferSize: 4 * 1024 * 1024,
          });
        } catch {
          // ignore
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('message', (data) => {
        this.handleCdpMessage(sock, data.toString('utf-8'));
      });

      ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.on('close', () => {
        this.sockets.delete(targetId);
        for (const p of sock.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP socket closed'));
        }
        sock.pending.clear();
        if (this.sockets.size === 0) {
          this.connected = false;
        }
      });
    });
  }

  private sendCdp(sock: CdpTargetSocket, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (sock.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket not open'));
    }
    const id = sock.rpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sock.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 5000);
      sock.pending.set(id, { resolve, reject, timer });
      sock.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private handleCdpMessage(sock: CdpTargetSocket, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const p = sock.pending.get(msg.id);
      if (!p) return;
      sock.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    const method = String(msg.method || '');
    const params = (msg.params || {}) as Record<string, unknown>;

    if (method === 'Network.requestWillBeSent') {
      const requestId = String(params.requestId || '');
      const reqObj = (params.request || {}) as Record<string, unknown>;
      const url = String(reqObj.url || '');
      if (!requestId || !url || !/^https?:\/\//i.test(url)) return;

      const reqMethod = String(reqObj.method || 'GET').toUpperCase();
      const requestHeaders =
        reqObj.headers && typeof reqObj.headers === 'object'
          ? (reqObj.headers as Record<string, unknown>)
          : undefined;
      const requestBody = typeof reqObj.postData === 'string' ? reqObj.postData : undefined;
      const startTimeMs = Date.now();

      sock.requests.set(requestId, {
        url,
        method: reqMethod,
        startTimeMs,
        requestHeaders,
        requestBody,
      });

      this.onEvent({
        id: `${sock.targetId}:${requestId}`,
        source: 'cdp',
        method: reqMethod,
        url,
        startTimeMs,
        state: 'pending',
        requestHeaders,
        requestBody,
      });
    } else if (method === 'Network.responseReceived') {
      const requestId = String(params.requestId || '');
      const meta = sock.requests.get(requestId);
      if (!meta) return;
      const resObj = (params.response || {}) as Record<string, unknown>;
      meta.statusCode = typeof resObj.status === 'number' ? resObj.status : undefined;
      meta.responseHeaders =
        resObj.headers && typeof resObj.headers === 'object'
          ? (resObj.headers as Record<string, unknown>)
          : undefined;
      meta.contentType = typeof resObj.mimeType === 'string' ? resObj.mimeType : undefined;

      this.onEvent({
        id: `${sock.targetId}:${requestId}`,
        source: 'cdp',
        method: meta.method,
        url: meta.url,
        startTimeMs: meta.startTimeMs,
        statusCode: meta.statusCode,
        contentType: meta.contentType,
        responseHeaders: meta.responseHeaders,
        durationMs: Math.max(0, Date.now() - meta.startTimeMs),
        state: 'pending',
      });
    } else if (method === 'Network.loadingFinished') {
      const requestId = String(params.requestId || '');
      const meta = sock.requests.get(requestId);
      if (!meta) return;
      sock.requests.delete(requestId);
      const durationMs = Math.max(0, Date.now() - meta.startTimeMs);
      const encodedDataLength =
        typeof params.encodedDataLength === 'number' ? params.encodedDataLength : undefined;

      void this.fetchCdpResponseBody(sock, requestId, meta, durationMs, encodedDataLength);
    } else if (method === 'Network.loadingFailed') {
      const requestId = String(params.requestId || '');
      const meta = sock.requests.get(requestId);
      if (!meta) return;
      sock.requests.delete(requestId);

      this.onEvent({
        id: `${sock.targetId}:${requestId}`,
        source: 'cdp',
        method: meta.method,
        url: meta.url,
        startTimeMs: meta.startTimeMs,
        statusCode: meta.statusCode,
        durationMs: Math.max(0, Date.now() - meta.startTimeMs),
        state: 'error',
        error: String(params.errorText || 'Request failed'),
      });
    }
  }

  private async fetchCdpResponseBody(
    sock: CdpTargetSocket,
    requestId: string,
    meta: CdpRequestMeta,
    durationMs: number,
    encodedDataLength?: number,
  ): Promise<void> {
    let responseBody: string | undefined;
    let responseImageDataUrl: string | undefined;
    let responseSize = encodedDataLength;

    try {
      const res = (await this.sendCdp(sock, 'Network.getResponseBody', { requestId })) as {
        body?: string;
        base64Encoded?: boolean;
      };
      if (typeof res?.body === 'string') {
        const ct = (meta.contentType || '').toLowerCase();
        if (res.base64Encoded) {
          const buf = Buffer.from(res.body, 'base64');
          responseSize = buf.length;
          if (ct.startsWith('image/')) {
            const mime = ct.split(';')[0].trim();
            if (buf.length <= 2 * 1024 * 1024) {
              responseImageDataUrl = `data:${mime};base64,${res.body}`;
              responseBody = `[Binary image: ${mime}, ${buf.length} bytes]`;
            } else {
              responseBody = `[Large image: ${mime}, ${buf.length} bytes]`;
            }
          } else {
            responseBody = buf.toString('utf-8');
          }
        } else {
          responseBody = res.body;
          if (!responseSize) responseSize = Buffer.byteLength(res.body, 'utf-8');
        }
      }
    } catch {
      // Some responses (redirects, preflights, empty 204) have no body
    }

    this.onEvent({
      id: `${sock.targetId}:${requestId}`,
      source: 'cdp',
      method: meta.method,
      url: meta.url,
      startTimeMs: meta.startTimeMs,
      statusCode: meta.statusCode,
      durationMs,
      responseSize,
      contentType: meta.contentType,
      responseHeaders: meta.responseHeaders,
      responseBody,
      responseImageDataUrl,
      state: 'completed',
    });
  }
}
