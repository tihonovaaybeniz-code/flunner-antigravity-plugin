import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DeviceInfo,
  LogEntry,
  LogLevel,
  MaintenanceTaskSummary,
  NetworkEntryDetail,
  NetworkEntrySummary,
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
  execFileAsync,
  findExecutable,
  getEnhancedEnv,
  resolveFlutterCommand,
  stripAnsi,
} from './env.js';
import { loadIosSchemes, resolveEffectiveTargetPath } from './projects.js';
import type { RsaKeyStore } from './networkCrypto.js';
import { VmServiceInspector } from './vmService.js';

const MAX_LOG_ENTRIES = 5000;

export interface RunOptions {
  target: RunnableTarget;
  device?: DeviceInfo;
  configName?: string; // launch.json config name / web script / android module / ios scheme
  extraArgs?: string[];
  worktreePath?: string;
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
  errorCount: number;
  vmInspector: VmServiceInspector;
  stoppingForceCount: number;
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

function killProcessGroup(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (child.pid) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // fallback to direct kill
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

export class RunnerManager {
  private sessions = new Map<string, ManagedSession>();
  private sessionSeq = 1;
  private maintenanceTasks = new Map<string, ManagedMaintenanceTask>();
  private maintenanceSeq = 1;

  constructor(private readonly rsaKeyStore?: RsaKeyStore) {
    const cleanup = () => {
      for (const s of this.sessions.values()) {
        s.vmInspector.disconnect();
        killProcessGroup(s.child, 'SIGTERM');
        killProcessGroup(s.auxChild, 'SIGTERM');
      }
      for (const m of this.maintenanceTasks.values()) {
        killProcessGroup(m.child, 'SIGTERM');
      }
    };
    process.once('SIGTERM', cleanup);
    process.once('SIGINT', cleanup);
    process.once('exit', cleanup);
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
        const aActive = a.status === 'running' || a.status === 'starting' || a.status === 'reloading' ? 1 : 0;
        const bActive = b.status === 'running' || b.status === 'starting' || b.status === 'reloading' ? 1 : 0;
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

    const logsReset = sinceLogSeq > s.logSeq;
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

  async run(options: RunOptions): Promise<SessionSummary> {
    const targetPath = resolveEffectiveTargetPath(options.target, options.worktreePath);

    // Stop an existing active session on the exact same worktree targetPath + device (allow parallel worktrees!)
    const existing = Array.from(this.sessions.values()).find(
      (s) =>
        s.targetPath === targetPath &&
        (s.device?.id || '') === (options.device?.id || '') &&
        (s.status === 'running' || s.status === 'starting' || s.status === 'reloading'),
    );
    if (existing) {
      await this.stop(existing.id);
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
        this.startFlutterSession(sessionRef);
        break;
      case 'web':
        this.startWebSession(sessionRef);
        break;
      case 'android':
        void this.startAndroidSession(sessionRef);
        break;
      case 'ios':
        void this.startIosSession(sessionRef);
        break;
    }

    return this.toSummary(sessionRef);
  }

  async rerun(sessionId: string): Promise<SessionSummary> {
    const old = this.sessions.get(sessionId);
    if (!old) throw new Error(`Session not found: ${sessionId}`);
    await this.stop(sessionId);
    return this.run({
      target: old.target,
      device: old.device,
      configName: old.configName,
      extraArgs: old.extraArgs,
      worktreePath: old.targetPath !== old.target.targetPath ? old.targetPath : undefined,
    });
  }

  async stop(sessionId: string): Promise<SessionSummary> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);

    s.vmInspector.disconnect();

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
        await execFileAsync(adb, args, { timeout: 3000, env: getEnhancedEnv() }).catch(() => {});
      }
    }
    if (s.target.kind === 'ios' && s.iosSimUdid && s.iosBundleId) {
      const xcrun = findExecutable('xcrun');
      if (xcrun) {
        await execFileAsync(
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

  async hotRestart(sessionId: string): Promise<{ ok: boolean; message: string }> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, message: `Session not found: ${sessionId}` };

    if (s.target.kind !== 'flutter') {
      await this.rerun(sessionId);
      return { ok: true, message: `Restarted ${s.target.kind} session.` };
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
      await execFileAsync('open', [httpUri], { timeout: 5000, env: getEnhancedEnv() }).catch(() => {});
      return { ok: true, message: `Opened VM Service / DevTools URL: ${httpUri}` };
    }

    if (!target) {
      return { ok: false, message: `Task "${task}" requires a target project.` };
    }

    const cwd = resolveEffectiveTargetPath(target, worktreePath);

    if (task === 'open_in_finder') {
      await execFileAsync('open', [cwd], { timeout: 5000, env: getEnhancedEnv() });
      return { ok: true, message: `Opened ${cwd} in Finder.` };
    }
    if (task === 'open_xcode') {
      const wsName = target.iosWorkspace ? target.iosWorkspace.split('/').pop() : undefined;
      const projName = target.iosProject ? target.iosProject.split('/').pop() : undefined;
      const file =
        (wsName && existsSync(join(cwd, wsName)) ? join(cwd, wsName) : undefined) ||
        (projName && existsSync(join(cwd, projName)) ? join(cwd, projName) : undefined) ||
        target.iosWorkspace ||
        target.iosProject ||
        cwd;
      await execFileAsync('open', [file], { timeout: 5000, env: getEnhancedEnv() });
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
      cmd = existsSync(join(cwd, 'gradlew')) ? './gradlew' : findExecutable('gradle') || 'gradle';
      args = ['clean'];
    } else if (task === 'android_clear_data') {
      if (!target.androidAppId) return { ok: false, message: 'Cannot determine Android applicationId.' };
      cmd = findExecutable('adb') || 'adb';
      args = deviceId
        ? ['-s', deviceId, 'shell', 'pm', 'clear', target.androidAppId]
        : ['shell', 'pm', 'clear', target.androidAppId];
    } else if (task === 'pod_install') {
      cmd = findExecutable('pod') || 'pod';
      args = ['install'];
    } else if (task === 'xcode_clean') {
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
      const child = spawn(cmd, args, {
        cwd,
        env: getEnhancedEnv(),
        detached: true,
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

  private startFlutterSession(s: ManagedSession): void {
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

    const child = spawn(command, args, {
      cwd: s.targetPath,
      env: getEnhancedEnv(),
      detached: true,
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
      s.status = 'error';
      s.lastError = err.message;
      s.stoppedAt = Date.now();
      this.appendLog(s, `Failed to spawn Flutter: ${err.message}`, 'error');
    });

    child.on('exit', (code, signal) => {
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
        this.appendLog(s, `Dart VM Service ready: ${wsUri}`, 'system');
        void s.vmInspector.connect(wsUri).catch((err) => {
          this.appendLog(s, `VM Service auto-attach failed: ${(err as Error).message}`, 'warn');
        });
      }
    } else if (event === 'app.started') {
      if (typeof params.appId === 'string' && !s.appId) s.appId = params.appId;
      s.status = 'running';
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

  private startWebSession(s: ManagedSession): void {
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

    const args = ['run', scriptName, ...(s.extraArgs || [])];
    this.appendLog(s, `$ ${pm} ${args.join(' ')}`, 'command');

    const child = spawn(cmd, args, {
      cwd: s.targetPath,
      env: getEnhancedEnv({ FORCE_COLOR: '0' }),
      detached: true,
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
      }
    };

    child.stdout?.on('data', (b: Buffer) => handleText(b.toString('utf-8'), false));
    child.stderr?.on('data', (b: Buffer) => handleText(b.toString('utf-8'), true));
    child.on('error', (err) => {
      s.status = 'error';
      s.lastError = err.message;
      s.stoppedAt = Date.now();
      this.appendLog(s, `Failed to start Web script: ${err.message}`, 'error');
    });
    child.on('exit', (code, signal) => {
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

    const gradlew = join(s.targetPath, 'gradlew');
    const cmd = existsSync(gradlew) ? './gradlew' : findExecutable('gradle') || 'gradle';
    const task = `:${mod}:installDebug`;

    this.appendLog(s, `$ ${cmd} ${task}${serial ? ` (ANDROID_SERIAL=${serial})` : ''}`, 'command');

    const env = getEnhancedEnv(serial ? { ANDROID_SERIAL: serial } : undefined);
    const buildExitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(cmd, [task, ...(s.extraArgs || [])], {
        cwd: s.targetPath,
        env,
        detached: true,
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
      await execFileAsync(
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
        const { stdout } = await execFileAsync(adb, [...adbPrefix, 'shell', 'pidof', '-s', s.androidAppId], {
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

    const logcat = spawn(adb, logcatArgs, {
      env: getEnhancedEnv(),
      detached: true,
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
        this.appendLog(s, line, level);
      }
    });
    logcat.on('exit', () => {
      if (s.status !== 'stopping' && s.status !== 'stopped') {
        s.status = 'stopped';
        s.stoppedAt = Date.now();
        this.appendLog(s, 'logcat stream ended.', 'system');
      }
    });
  }

  // -------------------- iOS Native Runner --------------------

  private async startIosSession(s: ManagedSession): Promise<void> {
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
    const derivedDir = join(tmpdir(), 'flunner-xcode-derived', encodeURIComponent(s.target.id));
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

    this.appendLog(s, `$ xcodebuild ${args.join(' ')}`, 'command');

    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(xcodebuild, args, {
        cwd: s.targetPath,
        env: getEnhancedEnv(),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      s.child = child;
      const pipe = (b: Buffer, isErr: boolean) => {
        for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const { level } = classifyLogLine(line, isErr);
          this.appendLog(s, line, level);
        }
      };
      child.stdout?.on('data', (b) => pipe(b, false));
      child.stderr?.on('data', (b) => pipe(b, true));
      child.on('error', (err) => {
        this.appendLog(s, `xcodebuild spawn error: ${err.message}`, 'error');
        resolve(1);
      });
      child.on('close', (code) => resolve(code));
    });

    if (s.status === 'stopping' || s.status === 'stopped') return;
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
      const { stdout } = await execFileAsync(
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
        await execFileAsync(xcrun, ['simctl', 'install', udid, appBundlePath], {
          timeout: 30000,
          env: getEnhancedEnv(),
        });
        await execFileAsync('open', ['-a', 'Simulator'], { timeout: 4000, env: getEnhancedEnv() }).catch(() => {});
      } catch (err) {
        s.status = 'error';
        s.lastError = `simctl install failed: ${(err as Error).message}`;
        s.stoppedAt = Date.now();
        this.appendLog(s, s.lastError, 'error');
        return;
      }

      s.status = 'running';
      this.appendLog(s, `Launching ${bundleId} with console stream...`, 'system');
      const runner = spawn(xcrun, ['simctl', 'launch', '--console-pty', udid, bundleId], {
        env: getEnhancedEnv(),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      s.child = runner;
      const pipe = (b: Buffer, isErr: boolean) => {
        for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const { level } = classifyLogLine(line, isErr);
          this.appendLog(s, line, level);
        }
      };
      runner.stdout?.on('data', (b) => pipe(b, false));
      runner.stderr?.on('data', (b) => pipe(b, true));
      runner.on('exit', (code) => {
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
        await execFileAsync(xcrun, ['devicectl', 'device', 'install', 'app', '--device', udid, appBundlePath], {
          timeout: 45000,
          env: getEnhancedEnv(),
        });
        s.status = 'running';
        this.appendLog(s, `Launching ${bundleId} on physical device...`, 'system');
        const runner = spawn(
          xcrun,
          ['devicectl', 'device', 'process', 'launch', '--console', '--device', udid, bundleId],
          { env: getEnhancedEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        s.child = runner;
        runner.stdout?.on('data', (b: Buffer) => {
          for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
            if (line.trim()) this.appendLog(s, line, classifyLogLine(line, false).level);
          }
        });
        runner.stderr?.on('data', (b: Buffer) => {
          for (const line of stripAnsi(b.toString('utf-8')).split(/\r?\n/)) {
            if (line.trim()) this.appendLog(s, line, classifyLogLine(line, true).level);
          }
        });
        runner.on('exit', (code) => {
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
      configName: s.configName,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      pid: s.child?.pid,
      appId: s.appId,
      vmServiceUri: s.vmServiceUri,
      vmConnected: s.vmInspector.connected,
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
