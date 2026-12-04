import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import {
  execCommandAsync,
  findExecutable,
  getEnhancedEnv,
  IS_MAC,
  IS_WINDOWS,
} from './env.js';
import type { ExternalNetworkEvent } from './vmService.js';

const MAX_CAPTURE_BYTES = 128 * 1024;

export interface CaCertMaterial {
  keyPath: string;
  certPath: string;
  keyPem: string;
  certPem: string;
}

interface LeafCertPair {
  key: string;
  cert: string;
}

function getLanIp(): string {
  const ifaces = networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address;
      }
    }
  }
  return '127.0.0.1';
}

function isIpLiteral(host: string): boolean {
  return net.isIP(host) !== 0;
}

function normalizeHeaders(raw: http.IncomingHttpHeaders | http.OutgoingHttpHeaders): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function decodeBody(
  buf: Buffer,
  headers: http.IncomingHttpHeaders,
): { text?: string; imageDataUrl?: string; size: number } {
  if (!buf || buf.length === 0) return { size: 0 };
  const enc = String(headers['content-encoding'] || '').toLowerCase();
  let raw = buf;
  try {
    if (enc.includes('gzip')) raw = zlib.gunzipSync(buf);
    else if (enc.includes('br')) raw = zlib.brotliDecompressSync(buf);
    else if (enc.includes('deflate')) raw = zlib.inflateSync(buf);
  } catch {
    raw = buf;
  }
  const ct = String(headers['content-type'] || '').toLowerCase();
  if (ct.startsWith('image/')) {
    const mime = ct.split(';')[0].trim();
    if (raw.length <= 2 * 1024 * 1024) {
      return {
        size: raw.length,
        imageDataUrl: `data:${mime};base64,${raw.toString('base64')}`,
        text: `[Binary image: ${mime}, ${raw.length} bytes]`,
      };
    }
    return { size: raw.length, text: `[Large image: ${mime}, ${raw.length} bytes]` };
  }
  return { size: raw.length, text: raw.toString('utf-8') };
}

export class ProxyCaManager {
  private ca: CaCertMaterial | null = null;
  private leafCache = new Map<string, LeafCertPair>();
  private leafPending = new Map<string, Promise<LeafCertPair>>();
  private readonly caDir: string;

  constructor(dataDir: string) {
    this.caDir = join(dataDir, 'ca');
  }

  getCertPath(): string {
    return join(this.caDir, 'flunner-ca.crt');
  }

  async ensureCa(): Promise<CaCertMaterial | null> {
    if (this.ca) return this.ca;
    const openssl = findExecutable('openssl');
    if (!openssl) return null;

    mkdirSync(this.caDir, { recursive: true });
    const keyPath = join(this.caDir, 'flunner-ca.key');
    const certPath = join(this.caDir, 'flunner-ca.crt');
    const extPath = join(this.caDir, 'ca.ext');

    if (!existsSync(keyPath) || !existsSync(certPath)) {
      writeFileSync(
        extPath,
        [
          '[req]',
          'distinguished_name = dn',
          'x509_extensions = v3_ca',
          'prompt = no',
          '[dn]',
          'CN = Flunner Local Proxy CA',
          'O = Flunner DevTools',
          '[v3_ca]',
          'basicConstraints = critical, CA:TRUE',
          'keyUsage = critical, digitalSignature, cRLSign, keyCertSign',
          'subjectKeyIdentifier = hash',
        ].join('\n'),
        'utf-8',
      );
      await execCommandAsync(
        openssl,
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '3650',
          '-config',
          extPath,
        ],
        { timeout: 10_000, env: getEnhancedEnv({ MSYS_NO_PATHCONV: '1' }) },
      );
      try {
        rmSync(extPath, { force: true });
      } catch {
        // ignore
      }
    }

    this.ca = {
      keyPath,
      certPath,
      keyPem: readFileSync(keyPath, 'utf-8'),
      certPem: readFileSync(certPath, 'utf-8'),
    };
    return this.ca;
  }

  async getLeafCert(hostname: string): Promise<LeafCertPair> {
    const cleanHost = hostname.trim().toLowerCase();
    const cached = this.leafCache.get(cleanHost);
    if (cached) return cached;

    const inflight = this.leafPending.get(cleanHost);
    if (inflight) return inflight;

    const promise = this.signLeafCert(cleanHost)
      .then((pair) => {
        if (this.leafCache.size > 200) {
          const firstKey = this.leafCache.keys().next().value;
          if (firstKey) this.leafCache.delete(firstKey);
        }
        this.leafCache.set(cleanHost, pair);
        return pair;
      })
      .finally(() => {
        this.leafPending.delete(cleanHost);
      });

    this.leafPending.set(cleanHost, promise);
    return promise;
  }

  private async signLeafCert(hostname: string): Promise<LeafCertPair> {
    const ca = await this.ensureCa();
    const openssl = findExecutable('openssl');
    if (!ca || !openssl) {
      throw new Error('OpenSSL or Flunner CA is unavailable');
    }

    const workDir = join(tmpdir(), `flunner-leaf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(workDir, { recursive: true });
    const keyPath = join(workDir, 'leaf.key');
    const csrPath = join(workDir, 'leaf.csr');
    const certPath = join(workDir, 'leaf.crt');
    const extPath = join(workDir, 'leaf.ext');

    try {
      const san = isIpLiteral(hostname) ? `IP:${hostname}` : `DNS:${hostname}`;
      writeFileSync(
        extPath,
        [
          'basicConstraints = CA:FALSE',
          'keyUsage = digitalSignature, keyEncipherment',
          'extendedKeyUsage = serverAuth',
          `subjectAltName = ${san}`,
        ].join('\n'),
        'utf-8',
      );

      await execCommandAsync(
        openssl,
        [
          'req',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          csrPath,
          '-subj',
          `/CN=${hostname}`,
        ],
        { timeout: 10_000, env: getEnhancedEnv({ MSYS_NO_PATHCONV: '1' }) },
      );

      await execCommandAsync(
        openssl,
        [
          'x509',
          '-req',
          '-in',
          csrPath,
          '-CA',
          ca.certPath,
          '-CAkey',
          ca.keyPath,
          '-CAcreateserial',
          '-out',
          certPath,
          '-days',
          '365',
          '-extfile',
          extPath,
        ],
        { timeout: 10_000, env: getEnhancedEnv({ MSYS_NO_PATHCONV: '1' }) },
      );

      return {
        key: readFileSync(keyPath, 'utf-8'),
        cert: readFileSync(certPath, 'utf-8'),
      };
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

const WIN_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

interface WindowsProxySnapshot {
  proxyEnable?: string;
  proxyServer?: string;
}

async function queryWindowsRegValue(valueName: string): Promise<string | undefined> {
  try {
    const { stdout } = await execCommandAsync(
      'reg.exe',
      ['query', WIN_INTERNET_SETTINGS_KEY, '/v', valueName],
      { timeout: 4000, env: getEnhancedEnv() },
    );
    const re = new RegExp(`\\b${valueName}\\s+REG_\\w+\\s+(.+)$`, 'im');
    const m = stdout.match(re);
    return m?.[1]?.trim();
  } catch {
    return undefined;
  }
}

async function notifyWindowsProxyChanged(): Promise<void> {
  const pwsh = findExecutable('powershell') || findExecutable('pwsh') || 'powershell.exe';
  const script =
    "$sig='[DllImport(\"wininet.dll\",SetLastError=true)]public static extern bool InternetSetOption(IntPtr h,int opt,IntPtr buf,int len);';" +
    "$t=Add-Type -MemberDefinition $sig -Name FlunnerWinInet -Namespace Win32 -PassThru;" +
    "$null=$t::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0);" +
    "$null=$t::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0);";
  await execCommandAsync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 4000,
    env: getEnhancedEnv(),
  }).catch(() => {});
}

export class LocalNetworkProxy {
  private server: http.Server | null = null;
  private reqSeq = 1;
  private configuredAndroidSerial: string | null | undefined = undefined; // undefined = not configured, null = default device
  private configuredMacServices: string[] = [];
  private previousWindowsProxy: WindowsProxySnapshot | null = null;

  public active = false;
  public port = 0;
  public host = '127.0.0.1';
  public lanHost = '127.0.0.1';
  public httpsMitm = true;
  public caCertPath?: string;
  public deviceProxyConfigured = false;
  public deviceCertInstalled = false;
  public systemProxyEnabled = false;

  constructor(
    private readonly caManager: ProxyCaManager,
    private readonly onEvent: (ev: ExternalNetworkEvent) => void,
    private readonly onStatusLog?: (msg: string, level?: 'system' | 'warn' | 'error') => void,
  ) {}

  async start(opts: { port?: number; httpsMitm?: boolean } = {}): Promise<{
    port: number;
    host: string;
    lanHost: string;
    httpsMitm: boolean;
    caCertPath?: string;
  }> {
    if (this.server && this.active) {
      return {
        port: this.port,
        host: this.host,
        lanHost: this.lanHost,
        httpsMitm: this.httpsMitm,
        caCertPath: this.caCertPath,
      };
    }

    this.httpsMitm = opts.httpsMitm !== false;
    if (this.httpsMitm) {
      try {
        const ca = await this.caManager.ensureCa();
        if (ca) {
          this.caCertPath = ca.certPath;
        } else {
          this.httpsMitm = false;
          this.onStatusLog?.('OpenSSL not found; HTTPS MITM disabled (HTTP capture & CONNECT tunnel still active).', 'warn');
        }
      } catch (err) {
        this.httpsMitm = false;
        this.onStatusLog?.(`CA init warning: ${(err as Error).message}`, 'warn');
      }
    }

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleHttpRequest(req, res, false);
      });

      srv.on('connect', (req, clientSocket, head) => {
        void this.handleConnect(req, clientSocket as net.Socket, head);
      });

      srv.on('error', reject);
      srv.listen(opts.port ?? 0, '0.0.0.0', () => {
        const addr = srv.address();
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        this.host = '127.0.0.1';
        this.lanHost = getLanIp();
        this.server = srv;
        this.active = true;
        resolve();
      });
    });

    this.onStatusLog?.(
      `Local network proxy started on 127.0.0.1:${this.port} (LAN: ${this.lanHost}:${this.port}, HTTPS MITM: ${this.httpsMitm ? 'ON' : 'OFF'})`,
      'system',
    );

    return {
      port: this.port,
      host: this.host,
      lanHost: this.lanHost,
      httpsMitm: this.httpsMitm,
      caCertPath: this.caCertPath,
    };
  }

  async stop(): Promise<void> {
    await this.clearAndroidAdbProxy().catch(() => {});
    await this.disableSystemProxy().catch(() => {});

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

  async configureAndroidAdbProxy(serial?: string): Promise<{ ok: boolean; message: string }> {
    if (!this.active || !this.port) {
      return { ok: false, message: '请先启动本地抓包代理' };
    }
    const adb = findExecutable('adb');
    if (!adb) {
      return { ok: false, message: '未找到 adb 工具' };
    }
    const prefix = serial ? ['-s', serial] : [];
    try {
      await execCommandAsync(adb, [...prefix, 'reverse', `tcp:${this.port}`, `tcp:${this.port}`], {
        timeout: 5000,
        env: getEnhancedEnv(),
      });
      await execCommandAsync(
        adb,
        [...prefix, 'shell', 'settings', 'put', 'global', 'http_proxy', `127.0.0.1:${this.port}`],
        { timeout: 5000, env: getEnhancedEnv() },
      );
      this.configuredAndroidSerial = serial ?? null;
      this.deviceProxyConfigured = true;
      this.onStatusLog?.(`Android ADB proxy configured -> 127.0.0.1:${this.port} (auto-clears on stop)`, 'system');
      return { ok: true, message: `已自动配置 Android 代理（127.0.0.1:${this.port}），停止代理或会话时将自动还原` };
    } catch (err) {
      return { ok: false, message: `配置 Android 代理失败：${(err as Error).message}` };
    }
  }

  async clearAndroidAdbProxy(): Promise<void> {
    if (this.configuredAndroidSerial === undefined) return;
    const serial = this.configuredAndroidSerial;
    const port = this.port;
    this.configuredAndroidSerial = undefined;
    this.deviceProxyConfigured = false;

    const adb = findExecutable('adb');
    if (!adb) return;
    const prefix = serial ? ['-s', serial] : [];
    await execCommandAsync(adb, [...prefix, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0'], {
      timeout: 4000,
      env: getEnhancedEnv(),
    }).catch(() => {});
    if (port > 0) {
      await execCommandAsync(adb, [...prefix, 'reverse', '--remove', `tcp:${port}`], {
        timeout: 4000,
        env: getEnhancedEnv(),
      }).catch(() => {});
    }
    this.onStatusLog?.('Cleared Android ADB global http_proxy.', 'system');
  }

  async installIosSimulatorCa(udid: string): Promise<{ ok: boolean; message: string }> {
    if (!IS_MAC) {
      return { ok: false, message: 'iOS 模拟器证书安装仅支持 macOS' };
    }
    const xcrun = findExecutable('xcrun');
    if (!xcrun) {
      return { ok: false, message: '未找到 xcrun 工具' };
    }
    const ca = await this.caManager.ensureCa();
    if (!ca) {
      return { ok: false, message: '无法生成 Flunner CA 证书（缺少 openssl）' };
    }
    this.caCertPath = ca.certPath;
    try {
      await execCommandAsync(xcrun, ['simctl', 'keychain', udid, 'add-root-cert', ca.certPath], {
        timeout: 10_000,
        env: getEnhancedEnv(),
      });
      this.deviceCertInstalled = true;
      this.onStatusLog?.(`Installed & trusted Flunner CA certificate on iOS Simulator (${udid}).`, 'system');
      return { ok: true, message: '已向 iOS 模拟器安装并信任 Flunner 根证书' };
    } catch (err) {
      return { ok: false, message: `安装 iOS 模拟器证书失败：${(err as Error).message}` };
    }
  }

  async enableSystemProxy(): Promise<{ ok: boolean; message: string }> {
    if (IS_MAC) return this.enableMacSystemProxy();
    if (IS_WINDOWS) return this.enableWindowsSystemProxy();
    return {
      ok: false,
      message: `当前系统暂不支持自动配置系统代理，请手动设置代理为 127.0.0.1:${this.port}`,
    };
  }

  async disableSystemProxy(): Promise<void> {
    if (IS_MAC) {
      await this.disableMacSystemProxy();
      return;
    }
    if (IS_WINDOWS) {
      await this.disableWindowsSystemProxy();
    }
  }

  async enableWindowsSystemProxy(): Promise<{ ok: boolean; message: string }> {
    if (!this.active || !this.port) {
      return { ok: false, message: '请先启动本地抓包代理' };
    }
    try {
      if (!this.previousWindowsProxy) {
        const [proxyEnable, proxyServer] = await Promise.all([
          queryWindowsRegValue('ProxyEnable'),
          queryWindowsRegValue('ProxyServer'),
        ]);
        this.previousWindowsProxy = { proxyEnable, proxyServer };
      }

      const proxyAddr = `127.0.0.1:${this.port}`;
      await execCommandAsync(
        'reg.exe',
        ['add', WIN_INTERNET_SETTINGS_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', proxyAddr, '/f'],
        { timeout: 4000, env: getEnhancedEnv() },
      );
      await execCommandAsync(
        'reg.exe',
        ['add', WIN_INTERNET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f'],
        { timeout: 4000, env: getEnhancedEnv() },
      );
      await notifyWindowsProxyChanged();

      this.systemProxyEnabled = true;
      this.onStatusLog?.(
        `Enabled Windows system proxy -> ${proxyAddr} (auto-restores on stop)`,
        'system',
      );
      return {
        ok: true,
        message: `已开启 Windows 系统代理（${proxyAddr}），停止代理或会话时自动还原`,
      };
    } catch (err) {
      return { ok: false, message: `开启 Windows 系统代理失败：${(err as Error).message}` };
    }
  }

  async disableWindowsSystemProxy(): Promise<void> {
    if (!this.previousWindowsProxy && !this.systemProxyEnabled) return;
    const snapshot = this.previousWindowsProxy;
    this.previousWindowsProxy = null;
    this.systemProxyEnabled = false;

    const prevEnabled =
      snapshot?.proxyEnable && snapshot.proxyEnable !== '0x0' && snapshot.proxyEnable !== '0'
        ? '1'
        : '0';
    await execCommandAsync(
      'reg.exe',
      ['add', WIN_INTERNET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', prevEnabled, '/f'],
      { timeout: 4000, env: getEnhancedEnv() },
    ).catch(() => {});

    if (snapshot?.proxyServer !== undefined) {
      await execCommandAsync(
        'reg.exe',
        ['add', WIN_INTERNET_SETTINGS_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', snapshot.proxyServer, '/f'],
        { timeout: 4000, env: getEnhancedEnv() },
      ).catch(() => {});
    } else {
      await execCommandAsync(
        'reg.exe',
        ['delete', WIN_INTERNET_SETTINGS_KEY, '/v', 'ProxyServer', '/f'],
        { timeout: 4000, env: getEnhancedEnv() },
      ).catch(() => {});
    }

    await notifyWindowsProxyChanged();
    this.onStatusLog?.('Restored Windows system proxy settings.', 'system');
  }

  async enableMacSystemProxy(): Promise<{ ok: boolean; message: string }> {
    if (!this.active || !this.port) {
      return { ok: false, message: '请先启动本地抓包代理' };
    }
    const networksetup = findExecutable('networksetup') || '/usr/sbin/networksetup';
    if (!existsSync(networksetup)) {
      return { ok: false, message: '仅支持在 macOS 上通过 networksetup 配置系统代理' };
    }
    try {
      const { stdout } = await execCommandAsync(networksetup, ['-listallnetworkservices'], {
        timeout: 4000,
        env: getEnhancedEnv(),
      });
      const services = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('An asterisk') && !s.startsWith('*'));
      const preferred = services.filter((s) => /^(wi-fi|ethernet|usb|thunderbolt)/i.test(s));
      const targets = preferred.length > 0 ? preferred : services.slice(0, 1);
      if (targets.length === 0) {
        return { ok: false, message: '未检测到可用的 macOS 网络服务' };
      }

      for (const svc of targets) {
        await execCommandAsync(networksetup, ['-setwebproxy', svc, '127.0.0.1', String(this.port)], {
          timeout: 4000,
          env: getEnhancedEnv(),
        });
        await execCommandAsync(networksetup, ['-setsecurewebproxy', svc, '127.0.0.1', String(this.port)], {
          timeout: 4000,
          env: getEnhancedEnv(),
        });
        await execCommandAsync(networksetup, ['-setwebproxystate', svc, 'on'], {
          timeout: 4000,
          env: getEnhancedEnv(),
        });
        await execCommandAsync(networksetup, ['-setsecurewebproxystate', svc, 'on'], {
          timeout: 4000,
          env: getEnhancedEnv(),
        });
      }
      this.configuredMacServices = targets;
      this.systemProxyEnabled = true;
      this.onStatusLog?.(
        `Enabled macOS system proxy (${targets.join(', ')}) -> 127.0.0.1:${this.port} (auto-restores on stop)`,
        'system',
      );
      return {
        ok: true,
        message: `已开启 macOS 系统代理（${targets.join(', ')} -> 127.0.0.1:${this.port}），停止代理或会话时自动还原`,
      };
    } catch (err) {
      return { ok: false, message: `开启 macOS 系统代理失败：${(err as Error).message}` };
    }
  }

  async disableMacSystemProxy(): Promise<void> {
    if (this.configuredMacServices.length === 0) return;
    const services = [...this.configuredMacServices];
    this.configuredMacServices = [];
    this.systemProxyEnabled = false;
    const networksetup = findExecutable('networksetup') || '/usr/sbin/networksetup';
    if (!existsSync(networksetup)) return;

    for (const svc of services) {
      await execCommandAsync(networksetup, ['-setwebproxystate', svc, 'off'], {
        timeout: 4000,
        env: getEnhancedEnv(),
      }).catch(() => {});
      await execCommandAsync(networksetup, ['-setsecurewebproxystate', svc, 'off'], {
        timeout: 4000,
        env: getEnhancedEnv(),
      }).catch(() => {});
    }
    this.onStatusLog?.(`Restored macOS system proxy (${services.join(', ')}) to OFF.`, 'system');
  }

  // -------------------- HTTP & HTTPS MITM Core --------------------

  private handleHttpRequest(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    isHttps: boolean,
    defaultHost?: string,
  ): void {
    const rawUrl = clientReq.url || '/';
    const hostHeader = clientReq.headers.host || defaultHost || '';
    const fullUrl =
      rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
        ? rawUrl
        : `${isHttps ? 'https' : 'http'}://${hostHeader}${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`;

    let parsed: URL;
    try {
      parsed = new URL(fullUrl);
    } catch {
      clientRes.writeHead(400);
      clientRes.end('Bad proxy request URL');
      return;
    }

    const id = `px-${this.reqSeq++}`;
    const method = (clientReq.method || 'GET').toUpperCase();
    const startTimeMs = Date.now();
    const reqHeaders = normalizeHeaders(clientReq.headers);
    const reqChunks: Buffer[] = [];
    let reqBytes = 0;

    const forwardHeaders: http.OutgoingHttpHeaders = { ...clientReq.headers };
    delete forwardHeaders['proxy-connection'];
    delete forwardHeaders['proxy-authorization'];
    forwardHeaders.host = parsed.host;

    const transport = parsed.protocol === 'https:' ? https : http;
    const upstreamReq = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: forwardHeaders,
        rejectUnauthorized: false,
      },
      (upstreamRes) => {
        const resChunks: Buffer[] = [];
        let resBytes = 0;
        const resHeaders = normalizeHeaders(upstreamRes.headers);

        clientRes.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
        upstreamRes.on('data', (chunk: Buffer) => {
          if (resBytes < MAX_CAPTURE_BYTES) {
            resChunks.push(chunk.subarray(0, MAX_CAPTURE_BYTES - resBytes));
            resBytes += chunk.length;
          }
          clientRes.write(chunk);
        });
        upstreamRes.on('end', () => {
          clientRes.end();
          const decoded = decodeBody(Buffer.concat(resChunks), upstreamRes.headers);
          this.onEvent({
            id,
            source: 'proxy',
            method,
            url: fullUrl,
            startTimeMs,
            statusCode: upstreamRes.statusCode,
            durationMs: Math.max(0, Date.now() - startTimeMs),
            responseSize: decoded.size || resBytes,
            contentType: typeof resHeaders['content-type'] === 'string' ? resHeaders['content-type'] : undefined,
            state: 'completed',
            requestHeaders: reqHeaders,
            responseHeaders: resHeaders,
            requestBody: reqChunks.length > 0 ? Buffer.concat(reqChunks).toString('utf-8') : undefined,
            responseBody: decoded.text,
            responseImageDataUrl: decoded.imageDataUrl,
          });
        });
      },
    );

    upstreamReq.on('error', (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502);
        clientRes.end(`Proxy upstream error: ${err.message}`);
      } else {
        clientRes.destroy();
      }
      this.onEvent({
        id,
        source: 'proxy',
        method,
        url: fullUrl,
        startTimeMs,
        durationMs: Math.max(0, Date.now() - startTimeMs),
        state: 'error',
        error: err.message,
        requestHeaders: reqHeaders,
        requestBody: reqChunks.length > 0 ? Buffer.concat(reqChunks).toString('utf-8') : undefined,
      });
    });

    clientReq.on('data', (chunk: Buffer) => {
      if (reqBytes < MAX_CAPTURE_BYTES) {
        reqChunks.push(chunk.subarray(0, MAX_CAPTURE_BYTES - reqBytes));
        reqBytes += chunk.length;
      }
      upstreamReq.write(chunk);
    });

    clientReq.on('end', () => {
      this.onEvent({
        id,
        source: 'proxy',
        method,
        url: fullUrl,
        startTimeMs,
        state: 'pending',
        requestHeaders: reqHeaders,
        requestBody: reqChunks.length > 0 ? Buffer.concat(reqChunks).toString('utf-8') : undefined,
      });
      upstreamReq.end();
    });

    clientReq.on('error', () => {
      upstreamReq.destroy();
    });
  }

  private async handleConnect(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    const authority = req.url || '';
    const lastColon = authority.lastIndexOf(':');
    const hostname = lastColon > 0 ? authority.slice(0, lastColon).replace(/^\[|\]$/g, '') : authority;
    const port = lastColon > 0 ? Number(authority.slice(lastColon + 1)) || 443 : 443;

    if (!this.httpsMitm) {
      this.tunnelConnect(hostname, port, clientSocket, head);
      return;
    }

    let pair: LeafCertPair;
    try {
      pair = await this.caManager.getLeafCert(hostname);
    } catch {
      this.tunnelConnect(hostname, port, clientSocket, head);
      return;
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: Flunner\r\n\r\n');

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: pair.key,
      cert: pair.cert,
    });

    tlsSocket.on('error', () => {
      try {
        tlsSocket.destroy();
      } catch {
        // ignore TLS handshake failures (e.g., SSL pinning or untrusted CA)
      }
    });

    const mitmServer = http.createServer((mitmReq, mitmRes) => {
      const hostWithPort = port === 443 ? hostname : `${hostname}:${port}`;
      this.handleHttpRequest(mitmReq, mitmRes, true, hostWithPort);
    });
    mitmServer.on('clientError', (_err, sock) => {
      sock.destroy();
    });

    mitmServer.emit('connection', tlsSocket);
    if (head && head.length > 0) {
      tlsSocket.unshift(head);
    }
  }

  private tunnelConnect(
    hostname: string,
    port: number,
    clientSocket: net.Socket,
    head: Buffer,
  ): void {
    const id = `px-tun-${this.reqSeq++}`;
    const startTimeMs = Date.now();
    const url = `https://${hostname}${port === 443 ? '' : `:${port}`}`;
    const upstream = net.connect(port, hostname, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      this.onEvent({
        id,
        source: 'proxy',
        method: 'CONNECT',
        url,
        startTimeMs,
        statusCode: 200,
        durationMs: Math.max(0, Date.now() - startTimeMs),
        state: 'completed',
      });
    });
    upstream.on('error', (err) => {
      clientSocket.destroy();
      this.onEvent({
        id,
        source: 'proxy',
        method: 'CONNECT',
        url,
        startTimeMs,
        durationMs: Math.max(0, Date.now() - startTimeMs),
        state: 'error',
        error: err.message,
      });
    });
    clientSocket.on('error', () => upstream.destroy());
  }
}
