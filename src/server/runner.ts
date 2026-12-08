import { type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  DeviceInfo,
  LogEntry,
  LogLevel,
  MaintenanceTaskSummary,
  NetworkCaptureState,
  NetworkEntryDetail,
  NetworkEntrySummary,
  NetworkSource,
  PollStateResult,
  ProjectKind,
  RunnableTarget,
  SessionStatus,
  SessionSummary,
} from '../shared/types.js';
import {
  bootIosSimulator,
  discoverDevices,
  launchAndroidEmulator,
} from './devices.js';
import {
  execCommandAsync,
  findExecutable,
  getEnhancedEnv,
  getFileManagerLabel,
  getSystemProxyLabel,
  IS_MAC,
  IS_WINDOWS,
  killProcessTree,
  openDirectory,
  openExternalUrl,
  resolveFlutterCommand,
  resolveGradleCommand,
  revealInFileManager,
  spawnCommand,
  stripAnsi,
} from './env.js';
import {
  loadIosSchemes,
  normalizeForCompare,
  pathsEqual,
  resolveEffectiveTargetPath,
} from './projects.js';
import type { RsaKeyStore } from './networkCrypto.js';
import { LocalNetworkProxy, ProxyCaManager } from './networkProxy.js';
import { VmServiceInspector } from './vmService.js';
import { CdpNetworkInspector, NodeNetworkHookServer } from './webNetwork.js';

export function resolveIosDerivedDataDir(
  targetId: string,
  targetPath: string,
  opts?: { isMac?: boolean; homeDir?: string; tempDir?: string },
): string {
  const derivedKey = createHash('sha1')
    .update(`${targetId}::${targetPath}`)
    .digest('hex')
    .slice(0, 16);
  const isMac = opts?.isMac ?? IS_MAC;
  const baseDir = isMac
    ? join(opts?.homeDir ?? homedir(), 'Library', 'Caches', 'flunner-xcode-derived')
    : join(opts?.tempDir ?? tmpdir(), 'flunner-xcode-derived');
  return join(baseDir, `ios-${derivedKey}`);
}

export function isSourcePackagesCorruptionError(output: string): boolean {
  if (!output) return false;
  const mentionsSourcePackages = /SourcePackages/i.test(output);
  const hasMissingOrCorruptDetail =
    /(no such file|doesn't exist|does not exist|couldn['\u2019]t be opened|not a git repository|corrupt|invalid|damaged|missing|unable to read|failed to load|failed to clone|unexpectedly did not exist|could not resolve package dependencies)/i.test(
      output,
    );
  if (mentionsSourcePackages && hasMissingOrCorruptDetail) return true;
  if (/could not resolve package dependencies/i.test(output) && hasMissingOrCorruptDetail) return true;
  if (
    /workspace-state\.json/i.test(output) &&
    /(couldn['\u2019]t be opened|no such file|corrupt|invalid|failed|error)/i.test(output)
  ) {
    return true;
  }
  return false;
}

const MAX_LOG_ENTRIES = 5000;

export interface RunOptions {
  target: RunnableTarget;
  device?: DeviceInfo;
  configName?: string; // launch.json config name / web script / android module / ios scheme
  extraArgs?: string[];
  worktreePath?: string;
  replaceOtherDevices?: boolean;
}

interface ManagedSession {
  id: string;
  target: RunnableTarget;
  targetPath: string;
  status: SessionStatus;
  device?: DeviceInfo;
  configName?: string;
  extraArgs?: string[];
  startedAt: number;
  stoppedAt?: number;
  child?: ChildProcess;
  auxChild?: ChildProcess; // e.g., adb logcat process
  appId?: string;
  vmServiceUri?: string;
  devServerUrl?: string;
  lastError?: string;
  iosBundleId?: string;
  iosSimUdid?: string;
  androidAppId?: string;
  androidSerial?: string;
  flutterRpcId: number;
  flutterPendingRpcs: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  stdoutRemainder: string;
  stderrRemainder: string;
  logs: LogEntry[];
  logSeq: number;
  logResetSeq: number;
  errorCount: number;
  vmInspector: VmServiceInspector;
  nodeHook?: NodeNetworkHookServer;
  cdpInspector?: CdpNetworkInspector;
  proxy?: LocalNetworkProxy;
  stoppingForceCount: number;
  buildLockRelease?: () => void;
}

interface ManagedMaintenanceTask {
  id: string;
  task: string;
  label: string;
  target?: RunnableTarget;
  targetPath?: string;
  command: string;
  status: 'running' | 'stopping';
  startedAt: number;
  child?: ChildProcess;
  cancelled: boolean;
}

const MAINTENANCE_TASK_LABELS: Record<string, string> = {
  pub_get: 'flutter pub get',
  clean_pub_get: 'Clean + Pub Get',
  flutter_doctor: 'flutter doctor',
  npm_install: '安装依赖',
  npm_build: '执行 Build',
  npm_lint: '执行 Lint',
  gradle_clean: 'Gradle Clean',
  android_clear_data: '清除 App 数据',
  pod_install: 'pod install',
  xcode_clean: 'xcodebuild clean',
};

function classifyLogLine(line: string, isStderr = false): { level: LogLevel; isHttp: boolean } {
  const lower = line.toLowerCase();
  const isHttp =
    /\[http\]|\[http-request\]|\[http-response\]|\[http-error\]|dioerror|statuscode:/i.test(line);
  if (
    isStderr &&
    !/^(running|launching|built|installing|syncing|xcode build done|warning)/i.test(line.trim())
  ) {
    if (/error|exception|fatal|failed|unhandled/i.test(lower)) {
      return { level: 'error', isHttp };
    }
    if (/warn/i.test(lower)) {
      return { level: 'warn', isHttp };
    }
  }
  if (
    /\b(exception|fatal|unhandled exception|assertionerror|error:|compile error|build failed|failure:)\b/i.test(
      line,
    )
  ) {
    return { level: 'error', isHttp };
  }
  if (/\b(warning:|warn\b|deprecated)\b/i.test(line)) {
    return { level: 'warn', isHttp };
  }
  return { level: 'info', isHttp };
}

function killProcessGroup(child: ChildProcess | undefined, signal: NodeJS.Signals, sync = false): void {
  killProcessTree(child, signal, sync);
}

export class RunnerManager {
  private sessions = new Map<string, ManagedSession>();
  private sessionSeq = 1;
  private slotLocks = new Map<string, Promise<unknown>>();
  private platformBuildQueues = new Map<string, Promise<void>>();
  private maintenanceTasks = new Map<string, ManagedMaintenanceTask>();
  private maintenanceSeq = 1;
  private readonly caManager: ProxyCaManager;

  constructor(
    private readonly rsaKeyStore?: RsaKeyStore,
    dataDir?: string,
  ) {
    this.caManager = new ProxyCaManager(dataDir || join(tmpdir(), 'flunner-data'));
    const cleanup = (sync = false) => {
      for (const s of this.sessions.values()) {
        s.vmInspector.disconnect();
        s.nodeHook?.stop();
        s.cdpInspector?.disconnect();
        void s.proxy?.stop();
        killProcessGroup(s.child, 'SIGTERM', sync);
        killProcessGroup(s.auxChild, 'SIGTERM', sync);
      }
      for (const m of this.maintenanceTasks.values()) {
        killProcessGroup(m.child, 'SIGTERM', sync);
      }
    };
    process.once('SIGTERM', () => cleanup(false));
    process.once('SIGINT', () => cleanup(false));
    process.once('exit', () => cleanup(true));
  }

  redecryptAllSessions(): void {
    for (const s of this.sessions.values()) {
      s.vmInspector.redecryptAll();
    }
  }

  listSessions(): SessionSummary[] {
    return Array.from(this.sessions.values())
      .map((s) => this.toSummary(s))
      .sort((a, b) => {
        const aActive =
          a.status === 'running' ||
          a.status === 'starting' ||
          a.status === 'reloading' ||
          a.status === 'stopping'
            ? 1
            : 0;
        const bActive =
          b.status === 'running' ||
          b.status === 'starting' ||
          b.status === 'reloading' ||
          b.status === 'stopping'
            ? 1
            : 0;
        if (aActive !== bActive) return bActive - aActive;
        return b.startedAt - a.startedAt;
      });
  }

  listActiveMaintenanceTasks(): MaintenanceTaskSummary[] {
    return Array.from(this.maintenanceTasks.values())
      .map((m) => this.toMaintenanceSummary(m))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  async stopMaintenanceTask(taskId: string): Promise<{ ok: boolean; message: string }> {
    const m = this.maintenanceTasks.get(taskId);
    if (!m) {
      return { ok: false, message: `Maintenance task not found: ${taskId}` };
    }
    m.cancelled = true;
    m.status = 'stopping';
    const child = m.child;
    killProcessGroup(child, 'SIGTERM');
    await new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        killProcessGroup(child, 'SIGKILL');
        resolve();
      }, 800);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.maintenanceTasks.delete(taskId);
    return { ok: true, message: `已停止维护任务：${m.label}` };
  }

  async stopAllActive(): Promise<{ stoppedSessions: number; stoppedMaintenance: number }> {
    const activeSessions = Array.from(this.sessions.values()).filter(
      (s) =>
        s.status === 'running' ||
        s.status === 'starting' ||
        s.status === 'reloading' ||
        s.status === 'stopping',
    );
    const activeMaint = Array.from(this.maintenanceTasks.values());
    await Promise.allSettled([
      ...activeSessions.map((s) => this.stop(s.id)),
      ...activeMaint.map((m) => this.stopMaintenanceTask(m.id)),
    ]);
    return {
      stoppedSessions: activeSessions.length,
      stoppedMaintenance: activeMaint.length,
    };
  }

  getSessionSummary(sessionId: string): SessionSummary | undefined {
    const s = this.sessions.get(sessionId);
    return s ? this.toSummary(s) : undefined;
  }

  findSessionForTarget(targetId: string): SessionSummary | undefined {
    const matches = Array.from(this.sessions.values())
      .filter((s) => s.target.id === targetId)
      .sort((a, b) => b.startedAt - a.startedAt);
    return matches[0] ? this.toSummary(matches[0]) : undefined;
  }

  getPollState(
    activeSessionId?: string,
    sinceLogSeq = 0,
    sinceNetSeq = 0,
  ): Omit<PollStateResult, 'packageJobs' | 'activePackageJob' | 'packageLogs' | 'packageLogsReset' | 'lastPkgLogSeq'> {
    const summaries = this.listSessions();
    const maintenanceTasks = this.listActiveMaintenanceTasks();
    const s = activeSessionId ? this.sessions.get(activeSessionId) : undefined;

    if (!s) {
      return {
        sessions: summaries,
        logs: [],
        logsReset: false,
        lastLogSeq: 0,
        network: [],
        networkReset: false,
        lastNetSeq: 0,
        maintenanceTasks,
        serverTimeMs: Date.now(),
      };
    }

    const logsReset = sinceLogSeq > s.logSeq || (sinceLogSeq > 0 && sinceLogSeq <= s.logResetSeq);
    const logs = logsReset
      ? s.logs
      : sinceLogSeq === 0
        ? s.logs.slice(-600)
        : s.logs.filter((l) => l.seq > sinceLogSeq);

    const netDelta = s.vmInspector.listSummaries(sinceNetSeq);

    return {
      sessions: summaries,
      activeSession: this.toSummary(s),
      logs,
      logsReset,
      lastLogSeq: s.logSeq,
      network: netDelta.items,
      networkReset: netDelta.reset,
      lastNetSeq: netDelta.lastSeq,
      maintenanceTasks,
      serverTimeMs: Date.now(),
    };
  }

  getLogs(
    sessionId: string,
    opts: { level?: LogLevel; search?: string; tail?: number; hideHttp?: boolean } = {},
  ): LogEntry[] {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    let list = s.logs;
    if (opts.level) list = list.filter((l) => l.level === opts.level);
    if (opts.hideHttp) list = list.filter((l) => !l.isHttp);
    if (opts.search) {
      const needle = opts.search.toLowerCase();
      list = list.filter((l) => l.text.toLowerCase().includes(needle));
    }
    const tail = opts.tail ?? 200;
    return tail > 0 ? list.slice(-tail) : list;
  }

  clearLogs(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.logs = [];
    s.errorCount = 0;
    s.logSeq++;
    s.logResetSeq = s.logSeq;
    this.appendLog(s, 'Logs cleared.', 'system');
    return true;
  }

  listNetworkRequests(
    sessionId: string,
    opts: { search?: string; tail?: number } = {},
  ): NetworkEntrySummary[] {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    let list = s.vmInspector.listSummaries(0).items;
    if (opts.search) {
      const needle = opts.search.toLowerCase();
      list = list.filter(
        (n) =>
          n.url.toLowerCase().includes(needle) ||
          n.method.toLowerCase().includes(needle) ||
          String(n.statusCode ?? '').includes(needle),
      );
    }
    const tail = opts.tail ?? 100;
    return tail > 0 ? list.slice(-tail) : list;
  }

  async getNetworkRequestDetail(
    sessionId: string,
    requestId: string,
  ): Promise<NetworkEntryDetail | undefined> {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    return s.vmInspector.getDetail(requestId);
  }

  clearNetworkRequests(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.vmInspector.clear();
    return true;
  }

  async attachVmService(sessionId: string, vmServiceUri: string): Promise<{ ok: boolean; message: string }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    try {
      await s.vmInspector.connect(vmServiceUri);
      s.vmServiceUri = vmServiceUri;
      return { ok: true, message: `Attached Dart VM Service: ${vmServiceUri}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }

  detachVmService(sessionId: string): { ok: boolean; message: string } {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    s.vmInspector.disconnect();
    this.appendLog(s, 'Detached Dart VM Service inspector.', 'system');
    return { ok: true, message: 'Detached VM Service.' };
  }

  async launchWebCdp(sessionId: string, url?: string): Promise<{ ok: boolean; message: string; port?: number }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    const targetUrl = url?.trim() || s.devServerUrl || 'about:blank';
    if (!s.cdpInspector) {
      s.cdpInspector = new CdpNetworkInspector(
        (ev) => s.vmInspector.ingestExternalRequest(ev),
        (msg, level) => this.appendLog(s, msg, level || 'system'),
      );
    }
    return s.cdpInspector.launchBrowserAndAttach(targetUrl);
  }

  async attachWebCdp(sessionId: string, endpoint: string): Promise<{ ok: boolean; message: string; port?: number }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    if (!s.cdpInspector) {
      s.cdpInspector = new CdpNetworkInspector(
        (ev) => s.vmInspector.ingestExternalRequest(ev),
        (msg, level) => this.appendLog(s, msg, level || 'system'),
      );
    }
    try {
      return await s.cdpInspector.attachToEndpoint(endpoint);
    } catch (err) {
      return { ok: false, message: `连接 CDP 失败：${(err as Error).message}` };
    }
  }

  detachWebCdp(sessionId: string): { ok: boolean; message: string } {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    s.cdpInspector?.disconnect();
    this.appendLog(s, 'Detached Browser CDP network inspector.', 'system');
    return { ok: true, message: '已断开浏览器 CDP 抓包' };
  }

  async startNetworkProxy(
    sessionId: string,
    opts: {
      port?: number;
      httpsMitm?: boolean;
      configureAndroidAdb?: boolean;
      installIosSimCa?: boolean;
      enableMacSystemProxy?: boolean;
      enableSystemProxy?: boolean;
    } = {},
  ): Promise<{ ok: boolean; message: string; capture?: NetworkCaptureState }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };

    if (!s.proxy) {
      s.proxy = new LocalNetworkProxy(
        this.caManager,
        (ev) => s.vmInspector.ingestExternalRequest(ev),
        (msg, level) => this.appendLog(s, msg, level || 'system'),
      );
    }

    try {
      const info = await s.proxy.start({
        port: opts.port,
        httpsMitm: opts.httpsMitm !== false,
      });

      const notes: string[] = [
        `本地抓包代理已启动：127.0.0.1:${info.port}（局域网：${info.lanHost}:${info.port}）`,
      ];

      if (opts.configureAndroidAdb) {
        const serial = s.androidSerial || (s.device?.platform === 'android' ? s.device.serial || s.device.id : undefined);
        const r = await s.proxy.configureAndroidAdbProxy(serial && !serial.startsWith('avd:') ? serial : undefined);
        notes.push(r.message);
      }

      if (opts.installIosSimCa) {
        const udid = s.iosSimUdid || (s.device?.platform === 'ios' && s.device.isEmulator ? s.device.udid || s.device.id : undefined);
        if (udid) {
          const r = await s.proxy.installIosSimulatorCa(udid);
          notes.push(r.message);
        }
      }

      if (opts.enableSystemProxy || opts.enableMacSystemProxy) {
        await this.disableOtherSystemProxies(s.id);
        const r = await s.proxy.enableSystemProxy();
        notes.push(r.message);
      }

      return {
        ok: true,
        message: notes.join('；'),
        capture: this.buildNetworkCaptureState(s),
      };
    } catch (err) {
      return { ok: false, message: `启动抓包代理失败：${(err as Error).message}` };
    }
  }

  async stopNetworkProxy(sessionId: string): Promise<{ ok: boolean; message: string; capture?: NetworkCaptureState }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    if (s.proxy) {
      await s.proxy.stop();
    }
    this.appendLog(s, 'Stopped local network proxy and restored device/system proxy settings.', 'system');
    return {
      ok: true,
      message: '已停止本地抓包代理并自动还原代理设置',
      capture: this.buildNetworkCaptureState(s),
    };
  }

  async configureProxyDevice(
    sessionId: string,
    action:
      | 'android_adb_on'
      | 'android_adb_off'
      | 'ios_sim_ca'
      | 'mac_proxy_on'
      | 'mac_proxy_off'
      | 'system_proxy_on'
      | 'system_proxy_off'
      | 'reveal_ca',
  ): Promise<{ ok: boolean; message: string; capture?: NetworkCaptureState }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };

    if (action === 'reveal_ca') {
      const ca = await this.caManager.ensureCa();
      if (!ca) return { ok: false, message: '无法生成 CA 证书（缺少 openssl，Windows 可安装 Git for Windows 或 OpenSSL）' };
      await revealInFileManager(ca.certPath).catch(() => {});
      return { ok: true, message: `已在 ${getFileManagerLabel()} 中显示 CA 证书：${ca.certPath}`, capture: this.buildNetworkCaptureState(s) };
    }

    if (!s.proxy || !s.proxy.active) {
      return { ok: false, message: '请先开启本地抓包代理' };
    }

    if (action === 'android_adb_on') {
      const serial = s.androidSerial || (s.device?.platform === 'android' ? s.device.serial || s.device.id : undefined);
      const res = await s.proxy.configureAndroidAdbProxy(serial && !serial.startsWith('avd:') ? serial : undefined);
      return { ...res, capture: this.buildNetworkCaptureState(s) };
    }
    if (action === 'android_adb_off') {
      await s.proxy.clearAndroidAdbProxy();
      return { ok: true, message: '已清除 Android ADB 代理', capture: this.buildNetworkCaptureState(s) };
    }
    if (action === 'ios_sim_ca') {
      if (!IS_MAC) {
        return { ok: false, message: 'iOS 模拟器证书安装仅支持 macOS' };
      }
      const udid = s.iosSimUdid || (s.device?.platform === 'ios' && s.device.isEmulator ? s.device.udid || s.device.id : undefined);
      if (!udid) return { ok: false, message: '当前会话未绑定 iOS 模拟器（真机请导出 CA 证书后在设置中信任）' };
      const res = await s.proxy.installIosSimulatorCa(udid);
      return { ...res, capture: this.buildNetworkCaptureState(s) };
    }
    if (action === 'mac_proxy_on' || action === 'system_proxy_on') {
      await this.disableOtherSystemProxies(s.id);
      const res = await s.proxy.enableSystemProxy();
      return { ...res, capture: this.buildNetworkCaptureState(s) };
    }
    if (action === 'mac_proxy_off' || action === 'system_proxy_off') {
      await s.proxy.disableSystemProxy();
      return { ok: true, message: `已关闭${getSystemProxyLabel()}`, capture: this.buildNetworkCaptureState(s) };
    }
    return { ok: false, message: `未知代理操作：${action}` };
  }

  private async disableOtherSystemProxies(exceptSessionId: string): Promise<void> {
    for (const other of this.sessions.values()) {
      if (other.id !== exceptSessionId && other.proxy?.systemProxyEnabled) {
        await other.proxy.disableSystemProxy().catch(() => {});
      }
    }
  }

  private isLiveStatus(status: SessionStatus): boolean {
    return (
      status === 'running' ||
      status === 'starting' ||
      status === 'reloading' ||
      status === 'stopping'
    );
  }

  private isStoppingOrStopped(s: ManagedSession): boolean {
    return s.status === 'stopping' || s.status === 'stopped';
  }

  private getDeviceSlotKey(kind: ProjectKind, device?: DeviceInfo): string {
    if (kind === 'web') return '';
    return device?.id ? normalizeForCompare(device.id) : 'default';
  }

  private buildSlotKey(targetPath: string, kind: ProjectKind, device?: DeviceInfo): string {
    const base = `${normalizeForCompare(targetPath)}::${kind}`;
    const devKey = this.getDeviceSlotKey(kind, device);
    return devKey ? `${base}::${devKey}` : base;
  }

  private isSameSlot(
    s: ManagedSession,
    targetPath: string,
    kind: ProjectKind,
    device?: DeviceInfo,
  ): boolean {
    if (!pathsEqual(s.targetPath, targetPath) || s.target.kind !== kind) return false;
    if (kind === 'web') return true;
    return this.getDeviceSlotKey(kind, s.device) === this.getDeviceSlotKey(kind, device);
  }

  private async acquirePlatformBuildLock(s: ManagedSession, platform: string): Promise<() => void> {
    const queueKey = `${normalizeForCompare(s.targetPath)}::${platform}`;
    const prev = this.platformBuildQueues.get(queueKey);

    let released = false;
    let resolveOwn!: () => void;
    const own = new Promise<void>((resolve) => {
      resolveOwn = resolve;
    });
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;

    const release = () => {
      if (released) return;
      released = true;
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = undefined;
      }
      if (s.buildLockRelease === release) {
        s.buildLockRelease = undefined;
      }
      resolveOwn();
    };

    const tail = (prev ?? Promise.resolve()).catch(() => undefined).then(() => own);
    this.platformBuildQueues.set(queueKey, tail);
    void tail.finally(() => {
      if (this.platformBuildQueues.get(queueKey) === tail) {
        this.platformBuildQueues.delete(queueKey);
      }
    });

    s.buildLockRelease = release;

    if (prev) {
      this.appendLog(s, `同平台 (${platform}) 正在构建中，等待编译队列释放...`, 'system');
      await Promise.race([prev.catch(() => undefined), own]);
    }

    if (released || s.status === 'stopping' || s.status === 'stopped') {
      release();
      return release;
    }

    safetyTimer = setTimeout(release, 180_000);
    return release;
  }

  private async disposeSession(prev: ManagedSession): Promise<void> {
    if (this.isLiveStatus(prev.status)) {
      await this.stop(prev.id);
    } else {
      prev.buildLockRelease?.();
      prev.vmInspector.disconnect();
      prev.nodeHook?.stop();
      prev.cdpInspector?.disconnect();
      if (prev.proxy) {
        await prev.proxy.stop().catch(() => {});
      }
    }
    this.sessions.delete(prev.id);
  }

  private async runWithSlotLock<T>(slotKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.slotLocks.get(slotKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.slotLocks.set(slotKey, next);
    try {
      return await next;
    } finally {
      if (this.slotLocks.get(slotKey) === next) {
        this.slotLocks.delete(slotKey);
      }
    }
  }

  async run(options: RunOptions): Promise<SessionSummary> {
    const targetPath = resolveEffectiveTargetPath(options.target, options.worktreePath);
    const slotKey = this.buildSlotKey(targetPath, options.target.kind, options.device);

    // Optional single-device switch mode: stop & remove other device sessions on the same worktree + kind
    if (options.replaceOtherDevices && options.target.kind !== 'web') {
      const otherDeviceSessions = Array.from(this.sessions.values()).filter(
        (s) =>
          pathsEqual(s.targetPath, targetPath) &&
          s.target.kind === options.target.kind &&
          !this.isSameSlot(s, targetPath, options.target.kind, options.device),
      );
      for (const other of otherDeviceSessions) {
        await this.disposeSession(other);
      }
    }

    return this.runWithSlotLock(slotKey, async () => {
      // Replace any existing session(s) on the exact same worktree targetPath + kind + device slot
      // while keeping other devices and parallel worktrees running untouched.
      const sameSlotSessions = Array.from(this.sessions.values()).filter((s) =>
        this.isSameSlot(s, targetPath, options.target.kind, options.device),
      );
      for (const prev of sameSlotSessions) {
        await this.disposeSession(prev);
      }

      const id = `sess-${this.sessionSeq++}`;
      let sessionRef!: ManagedSession;
      const vmInspector = new VmServiceInspector(this.rsaKeyStore, (msg, level) => {
        if (sessionRef) this.appendLog(sessionRef, msg, level || 'system');
      });

      sessionRef = {
        id,
        target: options.target,
        targetPath,
        status: 'starting',
        device: options.device,
        configName: options.configName,
        extraArgs: options.extraArgs,
        startedAt: Date.now(),
        flutterRpcId: 1,
        flutterPendingRpcs: new Map(),
        stdoutRemainder: '',
        stderrRemainder: '',
        logs: [],
        logSeq: 0,
        logResetSeq: 0,
        errorCount: 0,
        vmInspector,
        stoppingForceCount: 0,
      };

      this.sessions.set(id, sessionRef);

      // Keep at most 20 historical sessions
      if (this.sessions.size > 20) {
        const stopped = Array.from(this.sessions.values())
          .filter((s) => s.status === 'stopped' || s.status === 'error')
          .sort((a, b) => a.startedAt - b.startedAt);
        if (stopped[0]) this.sessions.delete(stopped[0].id);
      }

      switch (options.target.kind) {
        case 'flutter':
          void this.startFlutterSession(sessionRef);
          break;
        case 'web':
          void this.startWebSession(sessionRef);
          break;
        case 'android':
          void this.startAndroidSession(sessionRef);
          break;
        case 'ios':
          void this.startIosSession(sessionRef);
          break;
      }

      return this.toSummary(sessionRef);
    });
  }

  async rerun(
    sessionId: string,
    overrides?: { device?: DeviceInfo; configName?: string },
  ): Promise<SessionSummary> {
    const old = this.sessions.get(sessionId);
    if (!old) throw new Error(`Session not found: ${sessionId}`);
    const nextDevice = overrides?.device ?? old.device;
    const nextConfigName =
      overrides?.configName !== undefined ? overrides.configName || undefined : old.configName;
    const switchedDevice =
      old.target.kind !== 'web' &&
      this.getDeviceSlotKey(old.target.kind, nextDevice) !==
        this.getDeviceSlotKey(old.target.kind, old.device);
    if (switchedDevice) {
      await this.disposeSession(old);
    }
    return this.run({
      target: old.target,
      device: nextDevice,
      configName: nextConfigName,
      extraArgs: old.extraArgs,
      worktreePath: old.targetPath,
    });
  }

  dismissSession(sessionId: string): { ok: boolean; message: string } {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    if (this.isLiveStatus(s.status)) {
      return { ok: false, message: 'Cannot dismiss an active session; stop it first.' };
    }
    s.vmInspector.disconnect();
    s.nodeHook?.stop();
    s.cdpInspector?.disconnect();
    this.sessions.delete(sessionId);
    return { ok: true, message: '已移除会话记录' };
  }

  async stop(sessionId: string): Promise<SessionSummary> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);

    s.buildLockRelease?.();
    s.vmInspector.disconnect();
    s.nodeHook?.stop();
    s.cdpInspector?.disconnect();
    if (s.proxy) {
      await s.proxy.stop().catch(() => {});
    }

    if (s.status === 'stopped') return this.toSummary(s);

    // If user clicks Stop a second time while stopping, force SIGKILL immediately
    if (s.status === 'stopping') {
      s.stoppingForceCount++;
      this.appendLog(s, 'Force killing process group...', 'warn');
      killProcessGroup(s.child, 'SIGKILL');
      killProcessGroup(s.auxChild, 'SIGKILL');
      s.status = 'stopped';
      s.stoppedAt = Date.now();
      return this.toSummary(s);
    }

    s.status = 'stopping';
    this.appendLog(s, 'Stopping session...', 'system');

    // Graceful app stop for Flutter
    if (s.target.kind === 'flutter' && s.appId && s.child?.stdin?.writable) {
      try {
        await this.sendFlutterRpc(s, 'app.stop', { appId: s.appId }, 1500);
      } catch {
        // proceed to signal termination
      }
    }

    // Graceful app terminate for Android / iOS
    if (s.target.kind === 'android' && s.androidAppId) {
      const adb = findExecutable('adb');
      if (adb) {
        const args = s.androidSerial
          ? ['-s', s.androidSerial, 'shell', 'am', 'force-stop', s.androidAppId]
          : ['shell', 'am', 'force-stop', s.androidAppId];
        await execCommandAsync(adb, args, { timeout: 3000, env: getEnhancedEnv() }).catch(() => {});
      }
    }
    if (s.target.kind === 'ios' && s.iosSimUdid && s.iosBundleId && IS_MAC) {
      const xcrun = findExecutable('xcrun');
      if (xcrun) {
        await execCommandAsync(
          xcrun,
          ['simctl', 'terminate', s.iosSimUdid, s.iosBundleId],
          { timeout: 3000, env: getEnhancedEnv() },
        ).catch(() => {});
      }
    }

    killProcessGroup(s.auxChild, 'SIGTERM');
    killProcessGroup(s.child, 'SIGTERM');

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killProcessGroup(s.auxChild, 'SIGKILL');
        killProcessGroup(s.child, 'SIGKILL');
        resolve();
      }, 1500);
      if (!s.child || s.child.exitCode !== null) {
        clearTimeout(timer);
        resolve();
        return;
      }
      s.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    s.status = 'stopped';
    s.stoppedAt = Date.now();
    this.appendLog(s, 'Session stopped.', 'system');
    return this.toSummary(s);
  }

  async hotReload(sessionId: string): Promise<{ ok: boolean; message: string }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };
    if (s.target.kind !== 'flutter') {
      return { ok: false, message: `Hot Reload is only supported for Flutter sessions (this is ${s.target.kind}).` };
    }
    if (!s.appId || !s.child?.stdin?.writable) {
      return { ok: false, message: 'Flutter app is not ready yet (missing appId or stdin closed).' };
    }
    s.status = 'reloading';
    this.appendLog(s, '⚡ Triggering Hot Reload...', 'command');
    try {
      const res = (await this.sendFlutterRpc(
        s,
        'app.restart',
        { appId: s.appId, fullRestart: false, pause: false, reason: 'manual' },
        15000,
      )) as Record<string, unknown>;
      s.status = 'running';
      const ok = res?.code === 0 || res?.code === undefined;
      const msg = String(res?.message || (ok ? 'Hot Reload completed.' : 'Hot Reload failed.'));
      this.appendLog(s, `⚡ ${msg}`, ok ? 'system' : 'error');
      return { ok, message: msg };
    } catch (err) {
      if (s.status === 'reloading') s.status = 'running';
      const msg = `Hot Reload error: ${(err as Error).message}`;
      this.appendLog(s, msg, 'error');
      return { ok: false, message: msg };
    }
  }

  async hotRestart(sessionId: string): Promise<{ ok: boolean; message: string; session?: SessionSummary }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };

    if (s.target.kind !== 'flutter') {
      const session = await this.rerun(sessionId);
      return { ok: true, message: `Restarted ${s.target.kind} session.`, session };
    }

    if (!s.appId || !s.child?.stdin?.writable) {
      return { ok: false, message: 'Flutter app is not ready yet.' };
    }
    s.status = 'reloading';
    this.appendLog(s, '↻ Triggering Hot Restart...', 'command');
    try {
      const res = (await this.sendFlutterRpc(
        s,
        'app.restart',
        { appId: s.appId, fullRestart: true, pause: false, reason: 'manual' },
        25000,
      )) as Record<string, unknown>;
      s.status = 'running';
      const ok = res?.code === 0 || res?.code === undefined;
      const msg = String(res?.message || (ok ? 'Hot Restart completed.' : 'Hot Restart failed.'));
      this.appendLog(s, `↻ ${msg}`, ok ? 'system' : 'error');
      return { ok, message: msg };
    } catch (err) {
      if (s.status === 'reloading') s.status = 'running';
      const msg = `Hot Restart error: ${(err as Error).message}`;
      this.appendLog(s, msg, 'error');
      return { ok: false, message: msg };
    }
  }

  async hotReloadTarget(
    targetPath: string,
    kind: ProjectKind = 'flutter',
  ): Promise<{
    ok: boolean;
    message: string;
    results: Array<{ sessionId: string; deviceName: string; ok: boolean; message: string }>;
  }> {
    const targets = Array.from(this.sessions.values()).filter(
      (s) =>
        pathsEqual(s.targetPath, targetPath) &&
        s.target.kind === kind &&
        (s.status === 'running' || s.status === 'reloading'),
    );
    if (targets.length === 0) {
      return { ok: false, message: '当前工作树没有运行中的 Flutter 设备会话。', results: [] };
    }
    const results = await Promise.all(
      targets.map(async (s) => {
        const res = await this.hotReload(s.id);
        return {
          sessionId: s.id,
          deviceName: s.device?.name || s.device?.id || 'Default',
          ok: res.ok,
          message: res.message,
        };
      }),
    );
    const okCount = results.filter((r) => r.ok).length;
    const detail = results.map((r) => `${r.deviceName} ${r.ok ? '✓' : '✗'}`).join(' · ');
    return {
      ok: okCount === results.length,
      message: `全部热重载完成 (${okCount}/${results.length})：${detail}`,
      results,
    };
  }

  async hotRestartTarget(
    targetPath: string,
    kind: ProjectKind = 'flutter',
  ): Promise<{
    ok: boolean;
    message: string;
    results: Array<{ sessionId: string; deviceName: string; ok: boolean; message: string }>;
  }> {
    const targets = Array.from(this.sessions.values()).filter(
      (s) =>
        pathsEqual(s.targetPath, targetPath) &&
        s.target.kind === kind &&
        (s.status === 'running' || s.status === 'reloading'),
    );
    if (targets.length === 0) {
      return { ok: false, message: '当前工作树没有运行中的设备会话。', results: [] };
    }
    const results = await Promise.all(
      targets.map(async (s) => {
        const res = await this.hotRestart(s.id);
        return {
          sessionId: s.id,
          deviceName: s.device?.name || s.device?.id || 'Default',
          ok: res.ok,
          message: res.message,
        };
      }),
    );
    const okCount = results.filter((r) => r.ok).length;
    const detail = results.map((r) => `${r.deviceName} ${r.ok ? '✓' : '✗'}`).join(' · ');
    return {
      ok: okCount === results.length,
      message: `全部热重启完成 (${okCount}/${results.length})：${detail}`,
      results,
    };
  }

  async stopSessionsForTarget(
    targetPath: string,
    kind?: ProjectKind,
  ): Promise<{ ok: boolean; stoppedCount: number; message: string }> {
    const targets = Array.from(this.sessions.values()).filter(
      (s) =>
        pathsEqual(s.targetPath, targetPath) &&
        (!kind || s.target.kind === kind) &&
        this.isLiveStatus(s.status),
    );
    if (targets.length === 0) {
      return { ok: true, stoppedCount: 0, message: '当前没有运行中的设备会话。' };
    }
    await Promise.allSettled(targets.map((s) => this.stop(s.id)));
    return {
      ok: true,
      stoppedCount: targets.length,
      message: `已停止当前工作树的全部 ${targets.length} 个设备会话`,
    };
  }

  async runMaintenanceTask(params: {
    task: string;
    target?: RunnableTarget;
    worktreePath?: string;
    deviceId?: string;
    sessionId?: string;
  }): Promise<{ ok: boolean; message: string; output?: string }> {
    const { task, target, worktreePath, deviceId, sessionId } = params;

    // Device / system quick tasks
    if (task === 'open_ios_simulator') {
      return bootIosSimulator(deviceId);
    }
    if (task === 'launch_emulator') {
      if (!deviceId) return { ok: false, message: 'Missing deviceId / AVD name.' };
      return launchAndroidEmulator(deviceId);
    }
    if (task === 'open_devtools') {
      const s = sessionId ? this.sessions.get(sessionId) : undefined;
      if (!s?.vmServiceUri) {
        return { ok: false, message: 'No active Dart VM Service URI available for this session.' };
      }
      const httpUri = s.vmServiceUri
        .replace(/^ws:\/\//, 'http://')
        .replace(/^wss:\/\//, 'https://')
        .replace(/\/ws$/, '/');
      await openExternalUrl(httpUri).catch(() => {});
      return { ok: true, message: `Opened VM Service / DevTools URL: ${httpUri}` };
    }

    if (!target) {
      return { ok: false, message: `Task "${task}" requires a target project.` };
    }

    const cwd = resolveEffectiveTargetPath(target, worktreePath);

    if (task === 'open_in_finder') {
      await openDirectory(cwd);
      return { ok: true, message: `已在 ${getFileManagerLabel()} 中打开 ${cwd}` };
    }
    if (task === 'open_xcode') {
      if (!IS_MAC) {
        return { ok: false, message: 'Xcode 仅支持在 macOS 上打开。' };
      }
      const wsName = target.iosWorkspace ? basename(target.iosWorkspace) : undefined;
      const projName = target.iosProject ? basename(target.iosProject) : undefined;
      const file =
        (wsName && existsSync(join(cwd, wsName)) ? join(cwd, wsName) : undefined) ||
        (projName && existsSync(join(cwd, projName)) ? join(cwd, projName) : undefined) ||
        target.iosWorkspace ||
        target.iosProject ||
        cwd;
      await execCommandAsync('open', [file], { timeout: 5000, env: getEnhancedEnv() });
      return { ok: true, message: `Opened ${file} in Xcode.` };
    }

    // Build command for task
    let cmd = '';
    let args: string[] = [];

    if (task === 'pub_get') {
      const fl = resolveFlutterCommand(cwd);
      cmd = fl.command;
      args = [...fl.prefixArgs, 'pub', 'get'];
    } else if (task === 'clean_pub_get') {
      const fl = resolveFlutterCommand(cwd);
      cmd = fl.command;
      args = [...fl.prefixArgs, 'clean'];
    } else if (task === 'flutter_doctor') {
      const fl = resolveFlutterCommand(cwd);
      cmd = fl.command;
      args = [...fl.prefixArgs, 'doctor', '-v'];
    } else if (task === 'npm_install') {
      const pm = target.packageManager || 'npm';
      cmd = findExecutable(pm) || pm;
      args = ['install'];
    } else if (task === 'npm_build') {
      const pm = target.packageManager || 'npm';
      cmd = findExecutable(pm) || pm;
      args = ['run', 'build'];
    } else if (task === 'npm_lint') {
      const pm = target.packageManager || 'npm';
      cmd = findExecutable(pm) || pm;
      args = ['run', 'lint'];
    } else if (task === 'gradle_clean') {
      cmd = resolveGradleCommand(cwd);
      args = ['clean'];
    } else if (task === 'android_clear_data') {
      if (!target.androidAppId) return { ok: false, message: 'Cannot determine Android applicationId.' };
      cmd = findExecutable('adb') || 'adb';
      args = deviceId
        ? ['-s', deviceId, 'shell', 'pm', 'clear', target.androidAppId]
        : ['shell', 'pm', 'clear', target.androidAppId];
    } else if (task === 'pod_install') {
      if (!IS_MAC) {
        return { ok: false, message: 'CocoaPods (pod install) 仅支持在 macOS 上运行。' };
      }
      cmd = findExecutable('pod') || 'pod';
      args = ['install'];
    } else if (task === 'xcode_clean') {
      if (!IS_MAC) {
        return { ok: false, message: 'xcodebuild 仅支持在 macOS 上运行。' };
      }
      cmd = findExecutable('xcodebuild') || 'xcodebuild';
      args = ['clean'];
      if (target.iosWorkspace) args.push('-workspace', target.iosWorkspace);
      else if (target.iosProject) args.push('-project', target.iosProject);
    } else {
      return { ok: false, message: `Unknown maintenance task: ${task}` };
    }

    const taskId = `maint-${this.maintenanceSeq++}`;
    const taskEntry: ManagedMaintenanceTask = {
      id: taskId,
      task,
      label:
        task === 'npm_install'
          ? `${target.packageManager || 'npm'} install`
          : MAINTENANCE_TASK_LABELS[task] || task,
      target,
      targetPath: cwd,
      command: `${cmd} ${args.join(' ')}`,
      status: 'running',
      startedAt: Date.now(),
      cancelled: false,
    };
    this.maintenanceTasks.set(taskId, taskEntry);

    try {
      if (task === 'clean_pub_get') {
        const fl = resolveFlutterCommand(cwd);
        const r1 = await this.execStreamingTask(fl.command, [...fl.prefixArgs, 'clean'], cwd, sessionId, taskEntry);
        if (!r1.ok || taskEntry.cancelled) return r1;
        return await this.execStreamingTask(fl.command, [...fl.prefixArgs, 'pub', 'get'], cwd, sessionId, taskEntry);
      }
      return await this.execStreamingTask(cmd, args, cwd, sessionId, taskEntry);
    } finally {
      this.maintenanceTasks.delete(taskId);
    }
  }

  private async execStreamingTask(
    cmd: string,
    args: string[],
    cwd: string,
    sessionId?: string,
    taskEntry?: ManagedMaintenanceTask,
  ): Promise<{ ok: boolean; message: string; output: string }> {
    const s = sessionId ? this.sessions.get(sessionId) : undefined;
    const label = `$ ${cmd} ${args.join(' ')}`;
    if (s) this.appendLog(s, label, 'command');
    if (taskEntry) {
      taskEntry.command = `${cmd} ${args.join(' ')}`;
    }

    return new Promise((resolve) => {
      const chunks: string[] = [];
      const child = spawnCommand(cmd, args, {
        cwd,
        env: getEnhancedEnv(),
        managedGroup: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (taskEntry) {
        taskEntry.child = child;
      }
      const onData = (buf: Buffer, isErr: boolean) => {
        const text = stripAnsi(buf.toString('utf-8'));
        chunks.push(text);
        if (s) {
          for (const line of text.split(/\r?\n/)) {
            if (line.trim()) {
              this.appendLog(s, line, isErr ? 'warn' : 'info');
            }
          }
        }
      };
      child.stdout?.on('data', (b) => onData(b, false));
      child.stderr?.on('data', (b) => onData(b, true));
      child.on('error', (err) => {
        if (taskEntry && taskEntry.child === child) taskEntry.child = undefined;
        if (s) this.appendLog(s, `Task failed: ${err.message}`, 'error');
        resolve({ ok: false, message: err.message, output: chunks.join('') });
      });
      child.on('close', (code) => {
        if (taskEntry && taskEntry.child === child) taskEntry.child = undefined;
        const out = chunks.join('').slice(-12000);
        if (taskEntry?.cancelled) {
          if (s) this.appendLog(s, `⏹ Task cancelled: ${cmd} ${args.join(' ')}`, 'warn');
          resolve({
            ok: false,
            message: `已停止维护任务：${taskEntry.label}`,
            output: out,
          });
          return;
        }
        const ok = code === 0;
        if (s) {
          this.appendLog(
            s,
            ok ? `✓ Task succeeded: ${cmd} ${args.join(' ')}` : `✗ Task exited with code ${code}`,
            ok ? 'system' : 'error',
          );
        }
        resolve({
          ok,
          message: ok ? `Completed: ${cmd} ${args.join(' ')}` : `Exited with code ${code}`,
          output: out,
        });
      });
    });
  }

  // -------------------- Flutter Runner --------------------

  private async startFlutterSession(s: ManagedSession): Promise<void> {
    // Auto-boot shutdown iOS Simulator when selected for Flutter run (mirrors native iOS runner)
    if (
      IS_MAC &&
      s.device?.platform === 'ios' &&
      s.device.isEmulator &&
      s.device.state === 'shutdown'
    ) {
      const udid = s.device.udid || s.device.id;
      this.appendLog(s, `Booting iOS Simulator "${s.device.name}" (${udid})...`, 'system');
      const bootRes = await bootIosSimulator(udid);
      if (s.status === 'stopping' || s.status === 'stopped') return;
      if (!bootRes.ok) {
        s.status = 'error';
        s.lastError = bootRes.message;
        s.stoppedAt = Date.now();
        this.appendLog(s, bootRes.message, 'error');
        return;
      }
    }

    // Serialize build phase only for same targetPath + same device platform (e.g., 2 Android devices),
    // while allowing cross-platform (Android + iOS + Web) launches to proceed concurrently.
    const buildPlatform = s.device?.platform || 'flutter';
    const releaseBuildLock = await this.acquirePlatformBuildLock(s, buildPlatform);
    if (s.status === 'stopping' || s.status === 'stopped') {
      releaseBuildLock();
      return;
    }

    const { command, prefixArgs } = resolveFlutterCommand(s.targetPath);
    const args: string[] = [...prefixArgs, 'run', '--machine'];

    if (s.device?.id && !s.device.id.startsWith('avd:')) {
      args.push('-d', s.device.id);
    }

    // Apply matching .vscode/launch.json configuration if chosen
    const lc = s.configName
      ? s.target.launchConfigs?.find((c) => c.name === s.configName)
      : undefined;
    if (lc?.program) {
      args.push('-t', lc.program);
    }
    if (lc?.flutterMode === 'profile') args.push('--profile');
    else if (lc?.flutterMode === 'release') args.push('--release');
    if (lc?.args?.length) args.push(...lc.args);
    if (s.extraArgs?.length) args.push(...s.extraArgs);

    this.appendLog(s, `$ ${command} ${args.join(' ')}`, 'command');

    const child = spawnCommand(command, args, {
      cwd: s.targetPath,
      env: getEnhancedEnv(),
      managedGroup: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    s.child = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      s.stdoutRemainder += chunk.toString('utf-8');
      const lines = s.stdoutRemainder.split(/\r?\n/);
      s.stdoutRemainder = lines.pop() ?? '';
      for (const rawLine of lines) {
        this.handleFlutterLine(s, rawLine);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      s.stderrRemainder += chunk.toString('utf-8');
      const lines = s.stderrRemainder.split(/\r?\n/);
      s.stderrRemainder = lines.pop() ?? '';
      for (const rawLine of lines) {
        const clean = stripAnsi(rawLine).trimEnd();
        if (!clean) continue;
        const { level, isHttp } = classifyLogLine(clean, true);
        this.appendLog(s, clean, level, isHttp);
      }
    });

    child.on('error', (err) => {
      releaseBuildLock();
      s.status = 'error';
      s.lastError = err.message;
      s.stoppedAt = Date.now();
      this.appendLog(s, `Failed to spawn Flutter: ${err.message}`, 'error');
    });

    child.on('exit', (code, signal) => {
      releaseBuildLock();
      s.vmInspector.disconnect();
      for (const p of s.flutterPendingRpcs.values()) {
        p.reject(new Error('Flutter process exited'));
      }
      s.flutterPendingRpcs.clear();

      if (s.status !== 'stopping' && s.status !== 'stopped') {
        s.status = code === 0 ? 'stopped' : 'error';
        if (code !== 0) s.lastError = `Flutter exited with code ${code ?? signal}`;
      } else {
        s.status = 'stopped';
      }
      s.stoppedAt = Date.now();
      this.appendLog(
        s,
        `Flutter process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`,
        code === 0 ? 'system' : 'warn',
      );
    });
  }

  private handleFlutterLine(s: ManagedSession, rawLine: string): void {
    const clean = stripAnsi(rawLine).trim();
    if (!clean) return;

    // `flutter run --machine` outputs JSON arrays like `[{"event":"app.start","params":{...}}]`
    if (clean.startsWith('[{') && clean.endsWith('}]')) {
      try {
        const items = JSON.parse(clean);
        if (Array.isArray(items)) {
          for (const item of items) {
            this.handleFlutterMachineEvent(s, item as Record<string, unknown>);
          }
          return;
        }
      } catch {
        // fall through as normal log
      }
    }

    const { level, isHttp } = classifyLogLine(clean, false);
    this.appendLog(s, clean, level, isHttp);
    s.vmInspector.ingestConsoleLine(clean);
  }

  private handleFlutterMachineEvent(s: ManagedSession, item: Record<string, unknown>): void {
    // RPC Response
    if (typeof item.id === 'number') {
      const pending = s.flutterPendingRpcs.get(item.id);
      if (pending) {
        s.flutterPendingRpcs.delete(item.id);
        if (item.error) {
          pending.reject(new Error(String(item.error)));
        } else {
          pending.resolve(item.result);
        }
      }
      return;
    }

    const event = String(item.event || '');
    const params = (item.params || {}) as Record<string, unknown>;

    if (event === 'app.start') {
      if (typeof params.appId === 'string') s.appId = params.appId;
      this.appendLog(
        s,
        `App starting (id=${s.appId || 'unknown'}, mode=${String(params.mode || 'debug')})`,
        'system',
      );
    } else if (event === 'app.debugPort') {
      if (typeof params.appId === 'string' && !s.appId) s.appId = params.appId;
      const wsUri =
        (typeof params.wsUri === 'string' && params.wsUri) ||
        (typeof params.baseUri === 'string' && params.baseUri);
      if (wsUri) {
        s.vmServiceUri = wsUri;
        if (s.status === 'starting') s.status = 'running';
        s.buildLockRelease?.();
        this.appendLog(s, `Dart VM Service ready: ${wsUri}`, 'system');
        void s.vmInspector.connect(wsUri).catch((err) => {
          this.appendLog(s, `VM Service auto-attach failed: ${(err as Error).message}`, 'warn');
        });
      }
    } else if (event === 'app.webLaunchUrl') {
      const url = typeof params.url === 'string' ? params.url : '';
      if (url) {
        s.devServerUrl = url;
        this.appendLog(s, `Flutter Web preview URL: ${url}`, 'system');
      }
    } else if (event === 'app.started') {
      if (typeof params.appId === 'string' && !s.appId) s.appId = params.appId;
      s.status = 'running';
      s.buildLockRelease?.();
      this.appendLog(s, 'Flutter app is running. Hot Reload / Hot Restart enabled.', 'system');
    } else if (event === 'app.log') {
      const logText = stripAnsi(String(params.log || '')).trimEnd();
      if (logText) {
        const isErr = Boolean(params.error);
        const { level, isHttp } = classifyLogLine(logText, isErr);
        this.appendLog(s, logText, isErr ? 'error' : level, isHttp);
        for (const subLine of logText.split(/\r?\n/)) {
          s.vmInspector.ingestConsoleLine(subLine);
        }
      }
    } else if (event === 'app.progress') {
      const msg = typeof params.message === 'string' ? params.message : '';
      if (msg && !params.finished) {
        this.appendLog(s, msg, 'system');
      }
    } else if (event === 'app.stop') {
      if (params.error) {
        this.appendLog(s, `App stopped with error: ${String(params.error)}`, 'error');
      }
    } else if (event === 'daemon.logMessage') {
      const msg = stripAnsi(String(params.message || '')).trim();
      if (msg) {
        const lvl = params.level === 'error' ? 'error' : params.level === 'warning' ? 'warn' : 'info';
        this.appendLog(s, msg, lvl);
      }
    }
  }

  private sendFlutterRpc(
    s: ManagedSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!s.child?.stdin?.writable) {
      return Promise.reject(new Error('Flutter stdin is not writable'));
    }
    const id = s.flutterRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        s.flutterPendingRpcs.delete(id);
        reject(new Error(`Flutter RPC ${method} timed out`));
      }, timeoutMs);
      s.flutterPendingRpcs.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const payload = JSON.stringify([{ id, method, params }]) + '\n';
      s.child!.stdin!.write(payload);
    });
  }

  // -------------------- Web Runner --------------------

  private async startWebSession(s: ManagedSession): Promise<void> {
    const pm = s.target.packageManager || 'npm';
    const cmd = findExecutable(pm) || pm;
    const defaultScript =
      s.target.webScripts?.find((sc) => sc.name === 'dev')?.name ||
      s.target.webScripts?.find((sc) => sc.name === 'serve')?.name ||
      s.target.webScripts?.find((sc) => sc.name === 'start')?.name ||
      s.target.webScripts?.[0]?.name ||
      'dev';
    const scriptName = s.configName || defaultScript;
    s.configName = scriptName;

    const hookEnv: Record<string, string> = { FORCE_COLOR: '0' };
    try {
      const hook = new NodeNetworkHookServer((ev) => s.vmInspector.ingestExternalRequest(ev));
      const { ingestUrl, token, hookPath } = await hook.start();
      s.nodeHook = hook;
      const existingNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
      // Normalize backslashes to forward slashes & quote so NODE_OPTIONS works when Windows temp path contains spaces
      const safeHookPath = IS_WINDOWS ? hookPath.replace(/\\/g, '/') : hookPath;
      const quotedHookArg = /[\s"]/.test(safeHookPath)
        ? `--require="${safeHookPath.replace(/"/g, '\\"')}"`
        : `--require=${safeHookPath}`;
      hookEnv.NODE_OPTIONS = `${existingNodeOpts}${quotedHookArg}`;
      hookEnv.FLUNNER_NET_INGEST_URL = ingestUrl;
      hookEnv.FLUNNER_NET_TOKEN = token;
      this.appendLog(s, 'Node HTTP/Fetch network capture hook enabled.', 'system');
    } catch (err) {
      this.appendLog(s, `Node network hook warning: ${(err as Error).message}`, 'warn');
    }

    const args = ['run', scriptName, ...(s.extraArgs || [])];
    this.appendLog(s, `$ ${pm} ${args.join(' ')}`, 'command');

    const child = spawnCommand(cmd, args, {
      cwd: s.targetPath,
      env: getEnhancedEnv(hookEnv),
      managedGroup: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    s.child = child;
    s.status = 'running';

    const handleText = (raw: string, isErr: boolean) => {
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        const clean = stripAnsi(line).trimEnd();
        if (!clean) continue;
        // Detect dev server preview URL
        const urlMatch = clean.match(
          /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+[^\s,)'"]*)/i,
        );
        if (urlMatch?.[1]) {
          const normalized = urlMatch[1]
            .replace('0.0.0.0', 'localhost')
            .replace('[::1]', 'localhost');
          if (!s.devServerUrl) {
            s.devServerUrl = normalized;
            this.appendLog(s, `Preview URL detected: ${normalized}`, 'system');
          }
        }
        const { level, isHttp } = classifyLogLine(clean, isErr);
        this.appendLog(s, clean, level, isHttp);
        s.vmInspector.ingestConsoleLine(clean);
      }
    };

    child.stdout?.on('data', (b: Buffer) => handleText(b.toString('utf-8'), false));
    child.stderr?.on('data', (b: Buffer) => handleText(b.toString('utf-8'), true));
    child.on('error', (err) => {
      s.nodeHook?.stop();
      s.status = 'error';
      s.lastError = err.message;
      s.stoppedAt = Date.now();
      this.appendLog(s, `Failed to start Web script: ${err.message}`, 'error');
    });
    child.on('exit', (code, signal) => {
      s.nodeHook?.stop();
      s.cdpInspector?.disconnect();
      void s.proxy?.stop();
      if (s.status !== 'stopping' && s.status !== 'stopped') {
        s.status = code === 0 ? 'stopped' : 'error';
        if (code !== 0) s.lastError = `Exited with code ${code ?? signal}`;
      } else {
        s.status = 'stopped';
      }
      s.stoppedAt = Date.now();
      this.appendLog(s, `Web process exited (code=${code ?? 'null'}).`, code === 0 ? 'system' : 'warn');
    });
  }

  // -------------------- Android Native Runner --------------------

  private async startAndroidSession(s: ManagedSession): Promise<void> {
    const adb = findExecutable('adb');
    const mod = s.configName || s.target.androidModules?.[0] || 'app';
    s.configName = mod;
    const serial = s.device?.serial || (s.device?.id && !s.device.id.startsWith('avd:') ? s.device.id : undefined);
    s.androidSerial = serial;
    s.androidAppId = s.target.androidAppId;

    const cmd = resolveGradleCommand(s.targetPath);
    const task = `:${mod}:installDebug`;

    const releaseBuildLock = await this.acquirePlatformBuildLock(s, 'android');
    if (this.isStoppingOrStopped(s)) {
      releaseBuildLock();
      return;
    }

    this.appendLog(s, `$ ${cmd} ${task}${serial ? ` (ANDROID_SERIAL=${serial})` : ''}`, 'command');

    const env = getEnhancedEnv(serial ? { ANDROID_SERIAL: serial } : undefined);
    let buildExitCode: number | null = null;
    try {
      buildExitCode = await new Promise<number | null>((resolve) => {
        const child = spawnCommand(cmd, [task, ...(s.extraArgs || [])], {
          cwd: s.targetPath,
          env,
          managedGroup: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        s.child = child;
        const pipe = (b: Buffer, isErr: boolean) => {
          for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
            if (!line.trim()) continue;
            const { level, isHttp } = classifyLogLine(line, isErr);
            this.appendLog(s, line, level, isHttp);
          }
        };
        child.stdout?.on('data', (b) => pipe(b, false));
        child.stderr?.on('data', (b) => pipe(b, true));
        child.on('error', (err) => {
          this.appendLog(s, `Gradle spawn failed: ${err.message}`, 'error');
          resolve(1);
        });
        child.on('close', (code) => resolve(code));
      });
    } finally {
      releaseBuildLock();
    }

    if (s.status === 'stopping' || s.status === 'stopped') return;
    if (buildExitCode !== 0) {
      s.status = 'error';
      s.lastError = `Gradle ${task} failed (code=${buildExitCode})`;
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    this.appendLog(s, '✓ APK installed successfully.', 'system');

    if (!adb || !s.androidAppId) {
      s.status = 'running';
      this.appendLog(
        s,
        !adb ? 'adb not found; skipping auto-launch & logcat.' : 'Could not detect applicationId; APK installed.',
        'warn',
      );
      return;
    }

    const adbPrefix = serial ? ['-s', serial] : [];
    // Launch app via monkey launcher intent
    try {
      await execCommandAsync(
        adb,
        [...adbPrefix, 'shell', 'monkey', '-p', s.androidAppId, '-c', 'android.intent.category.LAUNCHER', '1'],
        { timeout: 6000, env: getEnhancedEnv() },
      );
      this.appendLog(s, `Launched ${s.androidAppId} on ${serial || 'default device'}.`, 'system');
    } catch (err) {
      this.appendLog(s, `Auto-launch warning: ${(err as Error).message}`, 'warn');
    }

    // Resolve PID and attach adb logcat
    let pid = '';
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const { stdout } = await execCommandAsync(adb, [...adbPrefix, 'shell', 'pidof', '-s', s.androidAppId], {
          timeout: 3000,
          env: getEnhancedEnv(),
        });
        pid = stdout.trim();
        if (pid) break;
      } catch {
        // retry
      }
    }

    s.status = 'running';
    const logcatArgs = pid
      ? [...adbPrefix, 'logcat', '--pid', pid, '-v', 'threadtime']
      : [...adbPrefix, 'logcat', '-v', 'threadtime'];

    this.appendLog(
      s,
      pid ? `Streaming adb logcat for PID ${pid}...` : `Streaming adb logcat (filtered for ${s.androidAppId})...`,
      'system',
    );

    const logcat = spawnCommand(adb, logcatArgs, {
      env: getEnhancedEnv(),
      managedGroup: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    s.auxChild = logcat;
    s.child = logcat;

    logcat.stdout?.on('data', (b: Buffer) => {
      for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (!pid && s.androidAppId && !line.includes(s.androidAppId) && !/\s[EF]\s/.test(line)) {
          continue;
        }
        const level: LogLevel = /\s[EF]\s/.test(line)
          ? 'error'
          : /\sW\s/.test(line)
            ? 'warn'
            : 'info';
        const { isHttp } = classifyLogLine(line, level === 'error');
        this.appendLog(s, line, level, isHttp);
        s.vmInspector.ingestConsoleLine(line);
      }
    });
    logcat.on('exit', () => {
      void s.proxy?.stop();
      if (s.status !== 'stopping' && s.status !== 'stopped') {
        s.status = 'stopped';
        s.stoppedAt = Date.now();
        this.appendLog(s, 'logcat stream ended.', 'system');
      }
    });
  }

  // -------------------- iOS Native Runner --------------------

  private async startIosSession(s: ManagedSession): Promise<void> {
    if (!IS_MAC) {
      s.status = 'error';
      s.lastError = 'iOS 原生编译与运行仅支持 macOS（需要 Xcode 命令行工具）。';
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    const xcodebuild = findExecutable('xcodebuild');
    const xcrun = findExecutable('xcrun');
    if (!xcodebuild || !xcrun) {
      s.status = 'error';
      s.lastError = 'xcodebuild or xcrun not found (Xcode CLI tools required).';
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    // 1. Resolve scheme
    let scheme = s.configName;
    if (!scheme) {
      const schemes = await loadIosSchemes(s.target);
      scheme = schemes[0];
    }
    if (!scheme) {
      s.status = 'error';
      s.lastError = 'No Xcode scheme found in project/workspace.';
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }
    s.configName = scheme;

    // 2. Resolve destination simulator/device
    let dev = s.device;
    if (!dev || dev.platform !== 'ios') {
      const allDevs = await discoverDevices(false);
      dev =
        allDevs.find((d) => d.platform === 'ios' && d.isEmulator && d.state === 'booted') ||
        allDevs.find((d) => d.platform === 'ios' && d.isEmulator);
      s.device = dev;
    }
    if (!dev) {
      s.status = 'error';
      s.lastError = 'No iOS Simulator or iOS Device found.';
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    const udid = dev.udid || dev.id;
    s.iosSimUdid = udid;

    if (dev.isEmulator && dev.state !== 'booted') {
      this.appendLog(s, `Booting iOS Simulator "${dev.name}" (${udid})...`, 'system');
      const bootRes = await bootIosSimulator(udid);
      if (!bootRes.ok) {
        s.status = 'error';
        s.lastError = bootRes.message;
        s.stoppedAt = Date.now();
        this.appendLog(s, bootRes.message, 'error');
        return;
      }
    }

    // 3. Build with xcodebuild
    const derivedDir = resolveIosDerivedDataDir(s.target.id, s.targetPath);
    mkdirSync(derivedDir, { recursive: true });
    const args: string[] = [];
    if (s.target.iosWorkspace) args.push('-workspace', s.target.iosWorkspace);
    else if (s.target.iosProject) args.push('-project', s.target.iosProject);
    args.push(
      '-scheme',
      scheme,
      '-configuration',
      'Debug',
      '-destination',
      `id=${udid}`,
      '-derivedDataPath',
      derivedDir,
      'build',
      ...(s.extraArgs || []),
    );

    const runXcodeBuild = async (): Promise<{ exitCode: number | null; output: string }> => {
      const releaseBuildLock = await this.acquirePlatformBuildLock(s, 'ios');
      if (this.isStoppingOrStopped(s)) {
        releaseBuildLock();
        return { exitCode: null, output: '' };
      }

      this.appendLog(s, `$ xcodebuild ${args.join(' ')}`, 'command');
      const outputLines: string[] = [];

      try {
        const exitCode = await new Promise<number | null>((resolve) => {
          const child = spawnCommand(xcodebuild, args, {
            cwd: s.targetPath,
            env: getEnhancedEnv(),
            managedGroup: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          s.child = child;
          const pipe = (b: Buffer, isErr: boolean) => {
            for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
              if (!line.trim()) continue;
              outputLines.push(line);
              if (outputLines.length > 500) outputLines.shift();
              const { level } = classifyLogLine(line, isErr);
              this.appendLog(s, line, level);
            }
          };
          child.stdout?.on('data', (b) => pipe(b, false));
          child.stderr?.on('data', (b) => pipe(b, true));
          child.on('error', (err) => {
            const msg = `xcodebuild spawn error: ${err.message}`;
            outputLines.push(msg);
            this.appendLog(s, msg, 'error');
            resolve(1);
          });
          child.on('close', (code) => resolve(code));
        });
        return { exitCode, output: outputLines.join('\n') };
      } finally {
        releaseBuildLock();
      }
    };

    let buildResult = await runXcodeBuild();
    if (this.isStoppingOrStopped(s)) return;

    const sourcePackagesDir = join(derivedDir, 'SourcePackages');
    if (
      buildResult.exitCode !== 0 &&
      existsSync(sourcePackagesDir) &&
      isSourcePackagesCorruptionError(buildResult.output)
    ) {
      this.appendLog(
        s,
        `Detected corrupted Xcode SourcePackages cache (${sourcePackagesDir}); cleaning and retrying xcodebuild...`,
        'system',
      );
      rmSync(sourcePackagesDir, { recursive: true, force: true });
      buildResult = await runXcodeBuild();
      if (this.isStoppingOrStopped(s)) return;
    }

    const exitCode = buildResult.exitCode;
    if (exitCode !== 0) {
      s.status = 'error';
      s.lastError = `xcodebuild failed (code=${exitCode})`;
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    // 4. Locate built .app bundle
    const productsDir = join(
      derivedDir,
      'Build',
      'Products',
      dev.isEmulator ? 'Debug-iphonesimulator' : 'Debug-iphoneos',
    );
    let appBundlePath: string | undefined;
    if (existsSync(productsDir)) {
      const apps = readdirSync(productsDir).filter((f) => f.endsWith('.app'));
      const preferred = apps.find((f) => f.toLowerCase().includes(scheme!.toLowerCase())) || apps[0];
      if (preferred) appBundlePath = join(productsDir, preferred);
    }

    if (!appBundlePath) {
      s.status = 'error';
      s.lastError = `Build succeeded but no .app bundle found in ${productsDir}`;
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    let bundleId = '';
    try {
      const { stdout } = await execCommandAsync(
        'plutil',
        ['-extract', 'CFBundleIdentifier', 'raw', join(appBundlePath, 'Info.plist')],
        { timeout: 4000, env: getEnhancedEnv() },
      );
      bundleId = stdout.trim();
      s.iosBundleId = bundleId;
    } catch (err) {
      s.status = 'error';
      s.lastError = `Failed to read CFBundleIdentifier: ${(err as Error).message}`;
      s.stoppedAt = Date.now();
      this.appendLog(s, s.lastError, 'error');
      return;
    }

    // 5. Install & Launch
    if (dev.isEmulator) {
      try {
        this.appendLog(s, `Installing ${appBundlePath} onto simulator ${udid}...`, 'system');
        await execCommandAsync(xcrun, ['simctl', 'install', udid, appBundlePath], {
          timeout: 30000,
          env: getEnhancedEnv(),
        });
        await execCommandAsync('open', ['-a', 'Simulator'], { timeout: 4000, env: getEnhancedEnv() }).catch(() => {});
      } catch (err) {
        s.status = 'error';
        s.lastError = `simctl install failed: ${(err as Error).message}`;
        s.stoppedAt = Date.now();
        this.appendLog(s, s.lastError, 'error');
        return;
      }

      s.status = 'running';
      this.appendLog(s, `Launching ${bundleId} with console stream...`, 'system');
      const runner = spawnCommand(xcrun, ['simctl', 'launch', '--console-pty', udid, bundleId], {
        env: getEnhancedEnv(),
        managedGroup: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      s.child = runner;
      const pipe = (b: Buffer, isErr: boolean) => {
        for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const { level, isHttp } = classifyLogLine(line, isErr);
          this.appendLog(s, line, level, isHttp);
          s.vmInspector.ingestConsoleLine(line);
        }
      };
      runner.stdout?.on('data', (b) => pipe(b, false));
      runner.stderr?.on('data', (b) => pipe(b, true));
      runner.on('exit', (code) => {
        void s.proxy?.stop();
        if (s.status !== 'stopping' && s.status !== 'stopped') {
          s.status = code === 0 ? 'stopped' : 'error';
        } else {
          s.status = 'stopped';
        }
        s.stoppedAt = Date.now();
        this.appendLog(s, `iOS Simulator app exited (code=${code ?? 'null'}).`, 'system');
      });
    } else {
      // Physical iOS device via devicectl
      try {
        this.appendLog(s, `Installing ${appBundlePath} onto device ${udid}...`, 'system');
        await execCommandAsync(xcrun, ['devicectl', 'device', 'install', 'app', '--device', udid, appBundlePath], {
          timeout: 45000,
          env: getEnhancedEnv(),
        });
        s.status = 'running';
        this.appendLog(s, `Launching ${bundleId} on physical device...`, 'system');
        const runner = spawnCommand(
          xcrun,
          ['devicectl', 'device', 'process', 'launch', '--console', '--device', udid, bundleId],
          { env: getEnhancedEnv(), managedGroup: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        s.child = runner;
        runner.stdout?.on('data', (b: Buffer) => {
          for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
            if (!line.trim()) continue;
            const { level, isHttp } = classifyLogLine(line, false);
            this.appendLog(s, line, level, isHttp);
            s.vmInspector.ingestConsoleLine(line);
          }
        });
        runner.stderr?.on('data', (b: Buffer) => {
          for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
            if (!line.trim()) continue;
            const { level, isHttp } = classifyLogLine(line, true);
            this.appendLog(s, line, level, isHttp);
            s.vmInspector.ingestConsoleLine(line);
          }
        });
        runner.on('exit', (code) => {
          void s.proxy?.stop();
          s.status = 'stopped';
          s.stoppedAt = Date.now();
          this.appendLog(s, `iOS device process exited (code=${code ?? 'null'}).`, 'system');
        });
      } catch (err) {
        s.status = 'error';
        s.lastError = `devicectl install/launch failed: ${(err as Error).message}`;
        s.stoppedAt = Date.now();
        this.appendLog(s, s.lastError, 'error');
      }
    }
  }

  private appendLog(s: ManagedSession, text: string, level: LogLevel, isHttp = false): void {
    const entry: LogEntry = {
      seq: ++s.logSeq,
      ts: Date.now(),
      level,
      text,
      isHttp,
    };
    if (level === 'error') s.errorCount++;
    s.logs.push(entry);
    if (s.logs.length > MAX_LOG_ENTRIES) {
      s.logs.splice(0, s.logs.length - MAX_LOG_ENTRIES);
    }
  }

  private buildNetworkCaptureState(s: ManagedSession): NetworkCaptureState {
    const channels: NetworkSource[] = ['console'];
    if (s.vmInspector.connected) channels.unshift('vm-service');
    if (s.nodeHook?.active) channels.push('node-hook');
    if (s.cdpInspector?.connected) channels.push('cdp');
    if (s.proxy?.active) channels.push('proxy');

    return {
      channels,
      vmConnected: s.vmInspector.connected,
      cdpConnected: Boolean(s.cdpInspector?.connected),
      cdpPort: s.cdpInspector?.port,
      cdpUrl: s.cdpInspector?.cdpUrl,
      nodeHookActive: Boolean(s.nodeHook?.active),
      proxyActive: Boolean(s.proxy?.active),
      proxyHost: s.proxy?.active ? s.proxy.lanHost : undefined,
      proxyPort: s.proxy?.active ? s.proxy.port : undefined,
      proxyHttpsMitm: s.proxy?.active ? s.proxy.httpsMitm : undefined,
      caCertPath: s.proxy?.caCertPath || (existsSync(this.caManager.getCertPath()) ? this.caManager.getCertPath() : undefined),
      deviceProxyConfigured: Boolean(s.proxy?.deviceProxyConfigured),
      deviceCertInstalled: Boolean(s.proxy?.deviceCertInstalled),
      systemProxyEnabled: Boolean(s.proxy?.systemProxyEnabled),
    };
  }

  private toSummary(s: ManagedSession): SessionSummary {
    return {
      id: s.id,
      targetId: s.target.id,
      projectId: s.target.projectId,
      projectName: s.target.projectName,
      label: s.target.label,
      kind: s.target.kind as ProjectKind,
      targetPath: s.targetPath,
      status: s.status,
      deviceId: s.device?.id,
      deviceName: s.device?.name,
      devicePlatform: s.device?.platform,
      configName: s.configName,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      pid: s.child?.pid,
      appId: s.appId,
      vmServiceUri: s.vmServiceUri,
      vmConnected: s.vmInspector.connected,
      networkCapture: this.buildNetworkCaptureState(s),
      devServerUrl: s.devServerUrl,
      logCount: s.logs.length,
      errorCount: s.errorCount,
      networkCount: s.vmInspector.getCount(),
      lastError: s.lastError,
    };
  }

  private toMaintenanceSummary(m: ManagedMaintenanceTask): MaintenanceTaskSummary {
    return {
      id: m.id,
      task: m.task,
      label: m.label,
      targetId: m.target?.id,
      projectId: m.target?.projectId,
      projectName: m.target?.projectName,
      targetLabel: m.target?.label,
      kind: m.target?.kind as ProjectKind | undefined,
      targetPath: m.targetPath,
      status: m.status,
      startedAt: m.startedAt,
      command: m.command,
    };
  }
}
