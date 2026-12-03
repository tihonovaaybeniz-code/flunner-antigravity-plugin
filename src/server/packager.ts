import { type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import type {
  LogEntry,
  LogLevel,
  PackageArtifact,
  PackageBrandInfo,
  PackageChannelInfo,
  PackageJobSummary,
  PackageProfile,
  RunnableTarget,
  VersionInfo,
} from '../shared/types.js';
import {
  execCommandAsync,
  findExecutable,
  getEnhancedEnv,
  getFileManagerLabel,
  IS_MAC,
  IS_WINDOWS,
  killProcessTree,
  openDirectory,
  resolveFlutterCommand,
  resolveGradleCommand,
  revealInFileManager,
  spawnCommand,
  stripAnsi,
} from './env.js';
import { loadIosSchemes, resolveEffectiveTargetPath } from './projects.js';

const MAX_PKG_LOGS = 4000;

const CHANNEL_LABEL_MAP: Record<string, string> = {
  default: '默认包',
  xiaomi: '小米',
  huawei: '华为',
  honor: '荣耀',
  oppo: 'OPPO',
  vivo: 'vivo',
  tengxun: '应用宝',
  baidu: '百度',
  meizu: '魅族',
  samsung: '三星',
  google: 'Google Play',
  official: '官网',
};

export interface StartPackageOptions {
  target: RunnableTarget;
  worktreePath?: string;
  format?: string; // 'channel-apk' | 'apk' | 'aab' | 'ipa' | 'web' | 'assembleRelease' | 'bundleRelease' | 'assembleDebug' | 'archive' | 'build'
  buildName?: string;
  buildNumber?: string;
  writeVersionToSource?: boolean;
  env?: string; // 'prod' | 'dev' | 'test'
  flavor?: string;
  channels?: string[];
  channelVersions?: Record<string, string>; // e.g. { xiaomi: "1.2.1+13" }
  hardenChannels?: string[];
  skipClean?: boolean;
  extraArgs?: string[];
  iosScheme?: string;
  androidModule?: string;
}

interface ManagedPackageJob {
  id: string;
  target: RunnableTarget;
  targetPath: string;
  status: PackageJobSummary['status'];
  startedAt: number;
  finishedAt?: number;
  version: string;
  env?: string;
  flavor?: string;
  format: string;
  channels?: string[];
  hardenChannels?: string[];
  currentStep: string;
  outputDir?: string;
  artifacts: PackageArtifact[];
  lastError?: string;
  logs: LogEntry[];
  logSeq: number;
  errorCount: number;
  activeChild?: ChildProcess;
  cancelled: boolean;
}

export function formatVersionFull(buildName: string, buildNumber: string): string {
  const name = buildName.trim();
  const num = buildNumber.trim();
  if (!name) return '';
  return num ? `${name}+${num}` : name;
}

export function parseVersionString(raw: string, fallbackBuildNumber = '1'): { buildName: string; buildNumber: string; full: string } {
  const cleaned = raw.trim();
  const plusIdx = cleaned.indexOf('+');
  if (plusIdx > 0) {
    const buildName = cleaned.slice(0, plusIdx).trim();
    const buildNumber = cleaned.slice(plusIdx + 1).trim() || fallbackBuildNumber;
    return { buildName, buildNumber, full: `${buildName}+${buildNumber}` };
  }
  return {
    buildName: cleaned,
    buildNumber: fallbackBuildNumber,
    full: `${cleaned}+${fallbackBuildNumber}`,
  };
}

export function readTargetVersion(target: Pick<RunnableTarget, 'kind' | 'targetPath' | 'androidModules'>): VersionInfo {
  const dir = target.targetPath;

  if (target.kind === 'flutter') {
    const pubspec = join(dir, 'pubspec.yaml');
    if (existsSync(pubspec)) {
      try {
        const text = readFileSync(pubspec, 'utf-8');
        const m = text.match(/^version:\s*([^\s#]+)/m);
        if (m?.[1]) {
          const parsed = parseVersionString(m[1], '1');
          return { ...parsed, sourceFile: 'pubspec.yaml' };
        }
      } catch {
        // ignore
      }
    }
    return { buildName: '1.0.0', buildNumber: '1', full: '1.0.0+1', sourceFile: 'pubspec.yaml' };
  }

  if (target.kind === 'web') {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf-8'));
        const v = typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '1.0.0';
        return { buildName: v, buildNumber: '', full: v, sourceFile: 'package.json' };
      } catch {
        // ignore
      }
    }
    return { buildName: '1.0.0', buildNumber: '', full: '1.0.0', sourceFile: 'package.json' };
  }

  if (target.kind === 'android') {
    const mod = target.androidModules?.[0] || 'app';
    for (const rel of [
      join(mod, 'build.gradle.kts'),
      join(mod, 'build.gradle'),
      'build.gradle.kts',
      'build.gradle',
    ]) {
      const fullPath = join(dir, rel);
      if (!existsSync(fullPath)) continue;
      try {
        const text = readFileSync(fullPath, 'utf-8');
        const vn = text.match(/versionName\s*=?\s*["']([^"']+)["']/)?.[1] || '1.0.0';
        const vc = text.match(/versionCode\s*=?\s*(\d+)/)?.[1] || '1';
        return { buildName: vn, buildNumber: vc, full: `${vn}+${vc}`, sourceFile: rel };
      } catch {
        // ignore
      }
    }
    return { buildName: '1.0.0', buildNumber: '1', full: '1.0.0+1' };
  }

  // iOS native: check project.pbxproj MARKETING_VERSION / CURRENT_PROJECT_VERSION
  try {
    const entries = readdirSync(dir);
    const proj = entries.find((e) => e.endsWith('.xcodeproj'));
    if (proj) {
      const pbx = join(dir, proj, 'project.pbxproj');
      if (existsSync(pbx)) {
        const text = readFileSync(pbx, 'utf-8');
        const vn = text.match(/MARKETING_VERSION\s*=\s*([^;\s]+);/)?.[1]?.replace(/^"|"$/g, '') || '1.0.0';
        const vc = text.match(/CURRENT_PROJECT_VERSION\s*=\s*([^;\s]+);/)?.[1]?.replace(/^"|"$/g, '') || '1';
        return { buildName: vn, buildNumber: vc, full: `${vn}+${vc}`, sourceFile: `${proj}/project.pbxproj` };
      }
    }
  } catch {
    // ignore
  }
  return { buildName: '1.0.0', buildNumber: '1', full: '1.0.0+1' };
}

export function writeTargetVersionToSource(
  target: Pick<RunnableTarget, 'kind' | 'targetPath'>,
  buildName: string,
  buildNumber: string,
): boolean {
  if (!buildName.trim()) return false;
  if (target.kind === 'flutter') {
    const pubspec = join(target.targetPath, 'pubspec.yaml');
    if (!existsSync(pubspec)) return false;
    const raw = readFileSync(pubspec, 'utf-8');
    const nextVal = formatVersionFull(buildName, buildNumber || '1');
    const updated = raw.replace(/^version:\s*[^\r\n#]+/m, `version: ${nextVal}`);
    if (updated !== raw) {
      writeFileSync(pubspec, updated, 'utf-8');
      return true;
    }
  } else if (target.kind === 'web') {
    const pkgPath = join(target.targetPath, 'package.json');
    if (!existsSync(pkgPath)) return false;
    const raw = readFileSync(pkgPath, 'utf-8');
    const updated = raw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${buildName.trim()}$2`);
    if (updated !== raw) {
      writeFileSync(pkgPath, updated, 'utf-8');
      return true;
    }
  }
  return false;
}

export function inspectPackageProfile(target: RunnableTarget, worktreePath?: string): PackageProfile {
  const dir = resolveEffectiveTargetPath(target, worktreePath);

  const currentVersion = readTargetVersion({ ...target, targetPath: dir });

  if (target.kind === 'flutter') {
    const channelsFile = join(dir, 'config', 'channels.json');
    const brandsFile = join(dir, 'config', 'brands.json');
    const buildChannelsScript = join(dir, 'scripts', 'build_channels.sh');
    const buildDefaultScript = join(dir, 'scripts', 'build_default_apk.sh');
    const hardenScript = join(dir, 'scripts', 'build_market_hardened_channels.sh');

    const channels: PackageChannelInfo[] = [];
    if (existsSync(channelsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(channelsFile, 'utf-8'));
        const list = Array.isArray(parsed?.channels) ? parsed.channels : [];
        for (const ch of list) {
          const name = typeof ch?.name === 'string' ? ch.name : typeof ch === 'string' ? ch : '';
          if (!name) continue;
          const label =
            (typeof ch?.label === 'string' && ch.label) ||
            (typeof ch?.displayName === 'string' && ch.displayName) ||
            CHANNEL_LABEL_MAP[name] ||
            name;
          channels.push({ name, label });
        }
      } catch {
        // ignore
      }
    }

    const brands: PackageBrandInfo[] = [];
    let defaultFlavor: string | undefined;
    if (existsSync(brandsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(brandsFile, 'utf-8'));
        if (typeof parsed?.defaultFlavor === 'string') defaultFlavor = parsed.defaultFlavor;
        if (Array.isArray(parsed?.brands)) {
          for (const b of parsed.brands) {
            if (typeof b?.flavor !== 'string') continue;
            brands.push({
              flavor: b.flavor,
              displayName: String(b.displayName || b.flavor),
              applicationId: typeof b.applicationId === 'string' ? b.applicationId : undefined,
            });
          }
        }
      } catch {
        // ignore
      }
    }

    const hasChannelScripts = existsSync(buildChannelsScript) || existsSync(buildDefaultScript);
    let supportsVersionFlag = false;
    if (existsSync(buildChannelsScript)) {
      try {
        const scriptContent = readFileSync(buildChannelsScript, 'utf-8');
        supportsVersionFlag = scriptContent.includes('--version');
      } catch {
        // ignore
      }
    }
    const hasHardenScript = existsSync(hardenScript);

    const envs: string[] = [];
    if (existsSync(join(dir, 'config', 'prod.json')) || hasChannelScripts) envs.push('prod');
    if (existsSync(join(dir, 'config', 'dev.json')) || hasChannelScripts) envs.push('dev');
    if (hasChannelScripts) envs.push('test');

    const formats: Array<{ id: string; label: string }> = [];
    if (hasChannelScripts && channels.length > 0) {
      formats.push({ id: 'channel-apk', label: '项目渠道脚本 APK' });
    }
    formats.push(
      { id: 'apk', label: 'Flutter Release APK' },
      { id: 'aab', label: 'Flutter AppBundle (AAB)' },
      ...(IS_WINDOWS ? [{ id: 'windows', label: 'Flutter Windows Desktop' }] : []),
      { id: 'ipa', label: IS_MAC ? 'Flutter iOS IPA' : 'Flutter iOS IPA（仅 macOS）' },
      { id: 'web', label: 'Flutter Web Build' },
    );

    return {
      targetId: target.id,
      targetPath: dir,
      kind: 'flutter',
      strategy: hasChannelScripts && channels.length > 0 ? 'channel-scripts' : 'flutter-standard',
      currentVersion,
      hasChannelScripts,
      supportsVersionFlag,
      hasHardenScript,
      channels,
      brands,
      defaultFlavor: defaultFlavor || brands[0]?.flavor,
      envs: envs.length ? envs : ['prod', 'dev'],
      formats,
      outputHint: hasChannelScripts ? 'build/channels/' : 'build/app/outputs/flutter-apk/',
    };
  }

  if (target.kind === 'web') {
    const buildScripts = (target.webScripts || []).filter((s) =>
      /build|pack|release|dist/i.test(s.name),
    );
    const formats = buildScripts.length
      ? buildScripts.map((s) => ({ id: s.name, label: `${target.packageManager || 'npm'} run ${s.name}` }))
      : [{ id: 'build', label: `${target.packageManager || 'npm'} run build` }];

    return {
      targetId: target.id,
      targetPath: dir,
      kind: 'web',
      strategy: 'web-build',
      currentVersion,
      hasChannelScripts: false,
      supportsVersionFlag: false,
      hasHardenScript: false,
      channels: [],
      brands: [],
      envs: [],
      formats,
      outputHint: 'dist/',
    };
  }

  if (target.kind === 'android') {
    return {
      targetId: target.id,
      targetPath: dir,
      kind: 'android',
      strategy: 'android-gradle',
      currentVersion,
      hasChannelScripts: false,
      supportsVersionFlag: true,
      hasHardenScript: false,
      channels: [],
      brands: [],
      envs: [],
      formats: [
        { id: 'assembleRelease', label: 'Gradle Release APK' },
        { id: 'bundleRelease', label: 'Gradle Release AAB' },
        { id: 'assembleDebug', label: 'Gradle Debug APK' },
      ],
      outputHint: `${target.androidModules?.[0] || 'app'}/build/outputs/`,
    };
  }

  // iOS Native
  return {
    targetId: target.id,
    targetPath: dir,
    kind: 'ios',
    strategy: 'ios-xcode',
    currentVersion,
    hasChannelScripts: false,
    supportsVersionFlag: true,
    hasHardenScript: false,
    channels: [],
    brands: [],
    envs: [],
    formats: [
      { id: 'archive', label: 'Xcode Release Archive (.xcarchive)' },
      { id: 'build-release', label: 'Xcode Release Build' },
    ],
    outputHint: 'build/archives/',
  };
}

function killProcessGroup(child: ChildProcess | undefined, signal: NodeJS.Signals, sync = false): void {
  killProcessTree(child, signal, sync);
}

export function scanArtifactsInDirs(rootPath: string, dirs: string[], startedAtMs: number): PackageArtifact[] {
  const exts = new Set(['.apk', '.aab', '.ipa', '.dmg', '.zip', '.xcarchive', '.exe', '.msix']);
  const results: PackageArtifact[] = [];
  const seen = new Set<string>();

  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return;
    let items: string[];
    try {
      items = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of items) {
      if (name.startsWith('.')) continue;
      const full = join(dir, name);
      if (seen.has(full)) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      const ext = extname(name).toLowerCase();
      if (ext === '.xcarchive' && st.isDirectory()) {
        seen.add(full);
        results.push({
          name,
          path: full,
          relativePath: relative(rootPath, full),
          sizeBytes: 0,
          mtimeMs: st.mtimeMs,
          ext,
        });
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (exts.has(ext)) {
        seen.add(full);
        const hardened = /已加固|hardened/i.test(name);
        const relPath = relative(rootPath, full);
        const chMatch = relPath.match(/channels[\\/]([^\\/]+)[\\/]/);
        results.push({
          name,
          path: full,
          relativePath: relPath,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          ext,
          channel: chMatch?.[1],
          hardened,
        });
      }
    }
  };

  for (const d of dirs) {
    walk(d, 0);
  }

  // Prefer freshly built artifacts from this job; fall back to newest existing ones
  const fresh = results.filter((a) => a.mtimeMs >= startedAtMs - 4000);
  const picked = fresh.length > 0 ? fresh : results;
  picked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return picked.slice(0, 40);
}

/**
 * Group selected channels by their effective version string so identical versions
 * compile the base APK only once and stamp channels (matching scripts/pack.sh).
 */
export function groupChannelsByVersion(
  channels: string[],
  defaultVersionFull: string,
  channelVersions?: Record<string, string>,
): Array<{ version: string; channels: string[] }> {
  const order: string[] = [];
  const map = new Map<string, string[]>();
  const baseParsed = parseVersionString(defaultVersionFull, '1');

  for (const ch of channels) {
    const rawOverride = channelVersions?.[ch]?.trim();
    const resolved = rawOverride
      ? parseVersionString(rawOverride, baseParsed.buildNumber).full
      : baseParsed.full;
    if (!map.has(resolved)) {
      order.push(resolved);
      map.set(resolved, []);
    }
    const arr = map.get(resolved)!;
    if (!arr.includes(ch)) arr.push(ch);
  }

  return order.map((version) => ({ version, channels: map.get(version)! }));
}

const PKG_ERROR_FALSE_POSITIVE_RE = /\b(0|no)\s+errors?\b/i;
const PKG_ERROR_LINE_RE =
  /\b(error|failed|exception|fatal|failure:|undefined name|isn't defined|can't be assigned|is imported from both|could not resolve|could not find|duplicate class|manifest merger failed|execution failed for task|incompatible types|cannot find symbol|unresolved reference|no signing certificate|provisioning profile|module not found|command not found|permission denied|no such file or directory)\b|:\d+:\d+:\s*Error:|^\s*e:\s+|\*\*\s*(ARCHIVE|BUILD)\s+FAILED\s*\*\*|^\[!\]\s+|ld:\s*symbol\(s\) not found|\berror\s+TS\d+:|\b(npm ERR!|ERR_PNPM_|ELIFECYCLE|SyntaxError:|TypeError:|ReferenceError:|RollupError)\b|错误[:：]|失败[:：]|✗\s/i;
const PKG_WARN_FALSE_POSITIVE_RE = /\b(0|no)\s+warnings?\b/i;
const PKG_WARN_LINE_RE = /\b(warn|warnings?)\b|警告[:：]|^\s*w:\s+/i;

export function classifyPackageLogLine(line: string, isErr: boolean): LogLevel {
  if (!PKG_ERROR_FALSE_POSITIVE_RE.test(line) && PKG_ERROR_LINE_RE.test(line)) {
    return 'error';
  }
  if (!PKG_WARN_FALSE_POSITIVE_RE.test(line) && PKG_WARN_LINE_RE.test(line)) {
    return 'warn';
  }
  if (isErr && /^[^>\s]/.test(line)) {
    return 'warn';
  }
  return 'info';
}

export class PackageManagerRunner {
  private jobs = new Map<string, ManagedPackageJob>();
  private seq = 1;

  constructor() {
    const cleanup = (sync = false) => {
      for (const j of this.jobs.values()) {
        killProcessGroup(j.activeChild, 'SIGTERM', sync);
      }
    };
    process.once('SIGTERM', () => cleanup(false));
    process.once('SIGINT', () => cleanup(false));
    process.once('exit', () => cleanup(true));
  }

  listJobs(): PackageJobSummary[] {
    return Array.from(this.jobs.values())
      .map((j) => this.toSummary(j))
      .sort((a, b) => {
        const aRun = a.status === 'running' ? 1 : 0;
        const bRun = b.status === 'running' ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return b.startedAt - a.startedAt;
      });
  }

  getLatestJobForTarget(targetId?: string, targetPath?: string): PackageJobSummary | undefined {
    if (!targetId && !targetPath) return undefined;
    const matches = Array.from(this.jobs.values())
      .filter((j) => (targetPath ? j.targetPath === targetPath : j.target.id === targetId))
      .sort((a, b) => b.startedAt - a.startedAt);
    return matches[0] ? this.toSummary(matches[0]) : undefined;
  }

  getPollSlice(
    targetId?: string,
    sincePkgLogSeq = 0,
    targetPath?: string,
  ): {
    packageJobs: PackageJobSummary[];
    activePackageJob?: PackageJobSummary;
    packageLogs: LogEntry[];
    packageLogsReset: boolean;
    lastPkgLogSeq: number;
  } {
    const packageJobs = this.listJobs();
    if (!targetId && !targetPath) {
      return {
        packageJobs,
        packageLogs: [],
        packageLogsReset: false,
        lastPkgLogSeq: 0,
      };
    }
    const matches = Array.from(this.jobs.values())
      .filter((j) => (targetPath ? j.targetPath === targetPath : j.target.id === targetId))
      .sort((a, b) => b.startedAt - a.startedAt);
    const job = matches[0];
    if (!job) {
      return {
        packageJobs,
        packageLogs: [],
        packageLogsReset: false,
        lastPkgLogSeq: 0,
      };
    }
    const reset = sincePkgLogSeq > job.logSeq;
    const packageLogs = reset
      ? job.logs
      : sincePkgLogSeq === 0
        ? job.logs.slice(-500)
        : job.logs.filter((l) => l.seq > sincePkgLogSeq);

    return {
      packageJobs,
      activePackageJob: this.toSummary(job),
      packageLogs,
      packageLogsReset: reset,
      lastPkgLogSeq: job.logSeq,
    };
  }

  async startBuild(opts: StartPackageOptions): Promise<PackageJobSummary> {
    const profile = inspectPackageProfile(opts.target, opts.worktreePath);
    const targetPath = profile.targetPath;

    // Cancel any running build on the exact same worktree targetPath (allow parallel worktrees)
    const existing = Array.from(this.jobs.values()).find(
      (j) => j.targetPath === targetPath && j.status === 'running',
    );
    if (existing) {
      await this.cancelBuild(existing.id);
    }

    const buildName = (opts.buildName ?? profile.currentVersion.buildName).trim() || profile.currentVersion.buildName;
    const buildNumber =
      opts.target.kind === 'web'
        ? ''
        : (opts.buildNumber ?? profile.currentVersion.buildNumber).trim() || profile.currentVersion.buildNumber || '1';
    const versionFull = formatVersionFull(buildName, buildNumber);
    const format = opts.format || profile.formats[0]?.id || 'build';

    const id = `pkg-${this.seq++}`;
    const job: ManagedPackageJob = {
      id,
      target: opts.target,
      targetPath,
      status: 'running',
      startedAt: Date.now(),
      version: versionFull,
      env: opts.env || profile.envs[0],
      flavor: opts.flavor || profile.defaultFlavor,
      format,
      channels: opts.channels,
      hardenChannels: opts.hardenChannels,
      currentStep: '正在准备打包环境...',
      outputDir: profile.outputHint ? join(targetPath, profile.outputHint) : targetPath,
      artifacts: [],
      logs: [],
      logSeq: 0,
      errorCount: 0,
      cancelled: false,
    };

    this.jobs.set(id, job);

    // Keep at most 15 historical jobs
    if (this.jobs.size > 15) {
      const old = Array.from(this.jobs.values())
        .filter((j) => j.status !== 'running')
        .sort((a, b) => a.startedAt - b.startedAt);
      if (old[0]) this.jobs.delete(old[0].id);
    }

    if (opts.writeVersionToSource) {
      const wrote = writeTargetVersionToSource({ kind: opts.target.kind, targetPath }, buildName, buildNumber);
      if (wrote) {
        this.appendLog(job, `已同步更新源码版本号为 ${versionFull}`, 'system');
      }
    }

    void this.executeJob(job, profile, opts, buildName, buildNumber);
    return this.toSummary(job);
  }

  async cancelBuild(jobId: string): Promise<PackageJobSummary | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (job.status !== 'running') return this.toSummary(job);
    job.cancelled = true;
    job.currentStep = '正在中止打包...';
    this.appendLog(job, '收到取消指令，正在终止打包进程组...', 'warn');
    const child = job.activeChild;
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
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    job.currentStep = '已取消';
    this.appendLog(job, '打包任务已取消。', 'system');
    return this.toSummary(job);
  }

  async cancelAllRunning(): Promise<number> {
    const running = Array.from(this.jobs.values()).filter((j) => j.status === 'running');
    if (running.length === 0) return 0;
    await Promise.allSettled(running.map((j) => this.cancelBuild(j.id)));
    return running.length;
  }

  async artifactAction(params: {
    action: 'reveal' | 'open_dir' | 'install_apk';
    path: string;
    deviceId?: string;
  }): Promise<{ ok: boolean; message: string }> {
    const { action, path: targetPath, deviceId } = params;
    if (!existsSync(targetPath)) {
      return { ok: false, message: `路径不存在: ${targetPath}` };
    }
    if (action === 'reveal') {
      await revealInFileManager(targetPath);
      return { ok: true, message: `已在 ${getFileManagerLabel()} 中显示 ${basename(targetPath)}` };
    }
    if (action === 'open_dir') {
      await openDirectory(targetPath);
      return { ok: true, message: `已打开目录 ${targetPath}` };
    }
    // install_apk via adb
    const adb = findExecutable('adb');
    if (!adb) return { ok: false, message: '未找到 adb 命令，无法安装 APK。' };
    const args =
      deviceId && !deviceId.startsWith('avd:') && deviceId !== 'web:local'
        ? ['-s', deviceId, 'install', '-r', targetPath]
        : ['install', '-r', targetPath];
    try {
      const { stdout, stderr } = await execCommandAsync(adb, args, {
        timeout: 90_000,
        env: getEnhancedEnv(),
      });
      const out = `${stdout}\n${stderr}`.trim();
      return { ok: true, message: `已安装 ${basename(targetPath)}：${out.split(/\r?\n/).pop() || 'Success'}` };
    } catch (err) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error).message);
      return { ok: false, message: `APK 安装失败：${msg.slice(0, 300)}` };
    }
  }

  private async executeJob(
    job: ManagedPackageJob,
    profile: PackageProfile,
    opts: StartPackageOptions,
    buildName: string,
    buildNumber: string,
  ): Promise<void> {
    try {
      if (job.target.kind === 'flutter' && job.format === 'channel-apk' && profile.hasChannelScripts) {
        await this.runFlutterChannelScripts(job, profile, opts, buildName, buildNumber);
      } else if (job.target.kind === 'flutter') {
        await this.runFlutterStandardBuild(job, opts, buildName, buildNumber);
      } else if (job.target.kind === 'web') {
        await this.runWebBuild(job);
      } else if (job.target.kind === 'android') {
        await this.runAndroidGradleBuild(job, opts, buildName, buildNumber);
      } else if (job.target.kind === 'ios') {
        await this.runIosXcodeBuild(job, opts, buildName, buildNumber);
      }

      if (job.cancelled) return;

      // Scan output artifacts
      const scanDirs = this.getScanDirs(job, profile);
      job.artifacts = scanArtifactsInDirs(job.targetPath, scanDirs, job.startedAt);
      if (job.artifacts[0]) {
        const firstDir = join(job.artifacts[0].path, '..');
        if (existsSync(firstDir)) job.outputDir = firstDir;
      }

      job.status = 'succeeded';
      job.finishedAt = Date.now();
      job.currentStep = `打包完成（共 ${job.artifacts.length} 个产物）`;
      this.appendLog(
        job,
        `✓ 打包全部完成，耗时 ${((job.finishedAt - job.startedAt) / 1000).toFixed(1)}s，产出 ${job.artifacts.length} 个产物。`,
        'system',
      );
    } catch (err) {
      if (job.cancelled) return;
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.lastError = (err as Error).message;
      job.currentStep = '打包失败';
      this.appendLog(job, `✗ 打包失败：${job.lastError}`, 'error');
    }
  }

  private async runFlutterChannelScripts(
    job: ManagedPackageJob,
    profile: PackageProfile,
    opts: StartPackageOptions,
    buildName: string,
    buildNumber: string,
  ): Promise<void> {
    const selectedChannels =
      opts.channels && opts.channels.length > 0
        ? opts.channels
        : profile.channels.map((c) => c.name);
    job.channels = selectedChannels;

    const envName = job.env || 'prod';
    const baseVersion = formatVersionFull(buildName, buildNumber);
    const batches = groupChannelsByVersion(selectedChannels, baseVersion, opts.channelVersions);

    this.appendLog(
      job,
      `打包计划：环境=${envName}${job.flavor ? ` · 品牌=${job.flavor}` : ''} · 渠道=${selectedChannels.join(',')} · 分批数=${batches.length}`,
      'system',
    );

    const { command: flutterBin, prefixArgs } = resolveFlutterCommand(job.targetPath);

    // Optional clean once before multi-batch builds
    if (!opts.skipClean && envName === 'prod') {
      job.currentStep = '执行 flutter clean & pub get...';
      await this.runStep(job, flutterBin, [...prefixArgs, 'clean'], {});
      if (job.cancelled) return;
      await this.runStep(job, flutterBin, [...prefixArgs, 'pub', 'get'], {});
      if (job.cancelled) return;
    } else {
      job.currentStep = '执行 flutter pub get（跳过 clean）...';
      await this.runStep(job, flutterBin, [...prefixArgs, 'pub', 'get'], {});
      if (job.cancelled) return;
    }

    const baseEnv: Record<string, string> = {
      CHANNEL_SELECT_INTERACTIVE: '0',
      SKIP_FLUTTER_CLEAN: '1',
      ENV: envName,
      APP_ENV: envName,
      ...(job.flavor ? { APP_FLAVOR: job.flavor } : {}),
    };

    const buildChannelsPath = join(job.targetPath, 'scripts', 'build_channels.sh');
    const buildDefaultPath = join(job.targetPath, 'scripts', 'build_default_apk.sh');
    const bashBin = findExecutable('bash') || (IS_WINDOWS ? undefined : 'bash');
    if (!bashBin) {
      throw new Error('Windows 执行项目渠道 Shell 脚本需要安装 Git Bash（请安装 Git for Windows 并确保 bash.exe 可用）');
    }

    for (let i = 0; i < batches.length; i++) {
      if (job.cancelled) return;
      const batch = batches[i];
      const parsed = parseVersionString(batch.version, buildNumber);
      const chArg = batch.channels.join(',');
      job.currentStep = `[${i + 1}/${batches.length}] 编译底包并盖章 ${chArg} @ ${batch.version}`;

      if (profile.supportsVersionFlag && existsSync(buildChannelsPath)) {
        await this.runStep(
          job,
          bashBin,
          ['scripts/build_channels.sh', `--env=${envName}`, `--version=${batch.version}`, '-Only', chArg],
          {
            ...baseEnv,
            BUILD_NAME: parsed.buildName,
            BUILD_NUMBER: parsed.buildNumber,
          },
        );
      } else if (batch.channels.length === 1 && batch.channels[0] === 'default' && existsSync(buildDefaultPath)) {
        await this.runStep(job, bashBin, ['scripts/build_default_apk.sh'], {
          ...baseEnv,
          BUILD_NAME: parsed.buildName,
          BUILD_NUMBER: parsed.buildNumber,
        });
      } else if (existsSync(buildChannelsPath)) {
        await this.runStep(job, bashBin, ['scripts/build_channels.sh', '-Only', chArg], {
          ...baseEnv,
          BUILD_NAME: parsed.buildName,
          BUILD_NUMBER: parsed.buildNumber,
        });
      } else {
        throw new Error('找不到项目渠道打包脚本 scripts/build_channels.sh');
      }
    }

    // Optional market hardening
    const hardenList = (opts.hardenChannels || []).filter((c) => selectedChannels.includes(c));
    if (hardenList.length > 0 && profile.hasHardenScript && !job.cancelled) {
      const hardenArg = hardenList.join(',');
      job.currentStep = `执行市场加固：${hardenArg}`;
      await this.runStep(
        job,
        bashBin,
        [
          'scripts/build_market_hardened_channels.sh',
          '--skip-build',
          '--skip-verify',
          `--env=${envName}`,
          '-Only',
          hardenArg,
        ],
        baseEnv,
      );
    }
  }

  private async runFlutterStandardBuild(
    job: ManagedPackageJob,
    opts: StartPackageOptions,
    buildName: string,
    buildNumber: string,
  ): Promise<void> {
    const sub =
      job.format === 'aab'
        ? 'appbundle'
        : job.format === 'ipa'
          ? 'ipa'
          : job.format === 'web'
            ? 'web'
            : job.format === 'windows'
              ? 'windows'
              : 'apk';

    if (sub === 'ipa' && !IS_MAC) {
      throw new Error('Flutter iOS IPA 打包仅支持在 macOS 上运行（需要 Xcode）');
    }
    if (sub === 'windows' && !IS_WINDOWS) {
      throw new Error('Flutter Windows 桌面打包仅支持在 Windows 上运行');
    }

    const { command: flutterBin, prefixArgs } = resolveFlutterCommand(job.targetPath);
    if (!opts.skipClean) {
      job.currentStep = '执行 flutter clean...';
      await this.runStep(job, flutterBin, [...prefixArgs, 'clean'], {});
      if (job.cancelled) return;
    }

    const args = [...prefixArgs, 'build', sub, '--release'];
    if (buildName) args.push(`--build-name=${buildName}`);
    if (buildNumber && sub !== 'web') args.push(`--build-number=${buildNumber}`);
    if (job.env) args.push(`--dart-define=APP_ENV=${job.env}`);
    if (opts.extraArgs?.length) args.push(...opts.extraArgs);

    job.currentStep = `flutter build ${sub} --release (${job.version})`;
    await this.runStep(job, flutterBin, args, {});
  }

  private async runWebBuild(job: ManagedPackageJob): Promise<void> {
    const pm = job.target.packageManager || 'npm';
    const cmd = findExecutable(pm) || pm;
    const script = job.format || 'build';
    job.currentStep = `执行 ${pm} run ${script}...`;
    await this.runStep(job, cmd, ['run', script], {
      VITE_APP_VERSION: job.version,
      APP_VERSION: job.version,
    });
  }

  private async runAndroidGradleBuild(
    job: ManagedPackageJob,
    opts: StartPackageOptions,
    buildName: string,
    buildNumber: string,
  ): Promise<void> {
    const mod = opts.androidModule || job.target.androidModules?.[0] || 'app';
    const cmd = resolveGradleCommand(job.targetPath);
    const task = `:${mod}:${job.format || 'assembleRelease'}`;
    const args: string[] = [];
    if (!opts.skipClean) args.push('clean');
    args.push(task);
    if (buildName) args.push(`-PversionName=${buildName}`);
    if (buildNumber) args.push(`-PversionCode=${buildNumber}`);
    if (opts.extraArgs?.length) args.push(...opts.extraArgs);

    job.currentStep = `执行 Gradle ${task} (${job.version})`;
    await this.runStep(job, cmd, args, {});
  }

  private async runIosXcodeBuild(
    job: ManagedPackageJob,
    opts: StartPackageOptions,
    buildName: string,
    buildNumber: string,
  ): Promise<void> {
    if (!IS_MAC) {
      throw new Error('iOS Xcode 打包仅支持在 macOS 上运行');
    }
    const xcodebuild = findExecutable('xcodebuild');
    if (!xcodebuild) throw new Error('未找到 xcodebuild（需要安装 Xcode 命令行工具）');
    let scheme = opts.iosScheme;
    if (!scheme) {
      const schemes = await loadIosSchemes(job.target);
      scheme = schemes[0];
    }
    if (!scheme) throw new Error('未检测到 Xcode Scheme');

    const args: string[] = [];
    if (job.target.iosWorkspace) args.push('-workspace', job.target.iosWorkspace);
    else if (job.target.iosProject) args.push('-project', job.target.iosProject);
    args.push('-scheme', scheme, '-configuration', 'Release');
    if (buildName) args.push(`MARKETING_VERSION=${buildName}`);
    if (buildNumber) args.push(`CURRENT_PROJECT_VERSION=${buildNumber}`);

    if (job.format === 'archive') {
      const archivePath = join(
        job.targetPath,
        'build',
        'archives',
        `${scheme}_v${buildName || '1.0.0'}_${buildNumber || '1'}.xcarchive`,
      );
      args.push('-archivePath', archivePath, 'archive');
      job.outputDir = join(job.targetPath, 'build', 'archives');
    } else {
      args.push('build');
    }
    if (opts.extraArgs?.length) args.push(...opts.extraArgs);

    job.currentStep = `执行 xcodebuild ${job.format} (${scheme} @ ${job.version})`;
    await this.runStep(job, xcodebuild, args, {});
  }

  private getScanDirs(job: ManagedPackageJob, profile: PackageProfile): string[] {
    const root = job.targetPath;
    if (job.target.kind === 'flutter') {
      return [
        join(root, 'build', 'channels'),
        ...(job.flavor ? [join(root, 'build', 'channels', job.flavor)] : []),
        join(root, 'build', 'app', 'outputs', 'flutter-apk'),
        join(root, 'build', 'app', 'outputs', 'bundle'),
        join(root, 'build', 'ios', 'ipa'),
        join(root, 'build', 'windows', 'x64', 'runner', 'Release'),
        join(root, 'build', 'windows', 'runner', 'Release'),
      ];
    }
    if (job.target.kind === 'android') {
      const mod = job.target.androidModules?.[0] || 'app';
      return [join(root, mod, 'build', 'outputs')];
    }
    if (job.target.kind === 'ios') {
      return [join(root, 'build', 'archives')];
    }
    return profile.outputHint ? [join(root, profile.outputHint)] : [join(root, 'dist')];
  }

  private runStep(
    job: ManagedPackageJob,
    cmd: string,
    args: string[],
    extraEnv: Record<string, string>,
  ): Promise<void> {
    this.appendLog(job, `$ ${cmd} ${args.join(' ')}`, 'command');
    return new Promise((resolve, reject) => {
      const child = spawnCommand(cmd, args, {
        cwd: job.targetPath,
        env: getEnhancedEnv(extraEnv),
        managedGroup: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      job.activeChild = child;

      const handle = (buf: Buffer, isErr: boolean) => {
        for (const raw of stripAnsi(buf.toString('utf-8')).split(/\r?\n/)) {
          const line = raw.trimEnd();
          if (!line.trim()) continue;
          const level = classifyPackageLogLine(line, isErr);
          this.appendLog(job, line, level);
        }
      };

      child.stdout?.on('data', (b) => handle(b, false));
      child.stderr?.on('data', (b) => handle(b, true));
      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        job.activeChild = undefined;
        if (job.cancelled) {
          resolve();
          return;
        }
        if (code === 0) resolve();
        else reject(new Error(`${cmd} ${args[0] || ''} exited with code ${code}`));
      });
    });
  }

  private appendLog(job: ManagedPackageJob, text: string, level: LogLevel): void {
    const entry: LogEntry = {
      seq: ++job.logSeq,
      ts: Date.now(),
      level,
      text,
    };
    if (level === 'error') job.errorCount++;
    job.logs.push(entry);
    if (job.logs.length > MAX_PKG_LOGS) {
      job.logs.splice(0, job.logs.length - MAX_PKG_LOGS);
    }
  }

  private toSummary(j: ManagedPackageJob): PackageJobSummary {
    return {
      id: j.id,
      targetId: j.target.id,
      projectId: j.target.projectId,
      projectName: j.target.projectName,
      label: j.target.label,
      kind: j.target.kind,
      targetPath: j.targetPath,
      status: j.status,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      version: j.version,
      env: j.env,
      flavor: j.flavor,
      format: j.format,
      channels: j.channels,
      hardenChannels: j.hardenChannels,
      currentStep: j.currentStep,
      logCount: j.logs.length,
      errorCount: j.errorCount,
      outputDir: j.outputDir,
      artifacts: j.artifacts,
      lastError: j.lastError,
    };
  }
}
