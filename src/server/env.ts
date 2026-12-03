import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { PackageManager, SavedPrefs } from '../shared/types.js';

export const execFileAsync = promisify(execFile);

const MAX_CLIPBOARD_BYTES = 10 * 1024 * 1024;

function writeViaClipboardCommand(
  cmd: string,
  args: string[],
  text: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const child = spawn(cmd, args, {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(false);
    }, 5000);

    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    child.stdin.on('error', () => finish(false));
    child.stdin.end(text, 'utf-8');
  });
}

export async function copyTextToSystemClipboard(
  text: string,
): Promise<{ ok: boolean; message: string; bytes: number }> {
  if (!text) {
    return { ok: false, message: '无可复制内容', bytes: 0 };
  }
  const bytes = Buffer.byteLength(text, 'utf-8');
  if (bytes > MAX_CLIPBOARD_BYTES) {
    return { ok: false, message: '复制内容超过 10 MB 上限', bytes };
  }

  const uidHex = typeof process.getuid === 'function' ? `0x${process.getuid().toString(16)}` : '0x1F5';
  const env = getEnhancedEnv({
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    LC_CTYPE: 'UTF-8',
    ...(process.platform === 'darwin'
      ? { __CF_USER_TEXT_ENCODING: `${uidHex}:0x08000100:0x0` }
      : {}),
  });

  const candidates: Array<{ cmd: string; args: string[] }> = [];
  if (process.platform === 'darwin') {
    candidates.push({ cmd: '/usr/bin/pbcopy', args: [] });
    const pbcopy = findExecutable('pbcopy');
    if (pbcopy && pbcopy !== '/usr/bin/pbcopy') {
      candidates.push({ cmd: pbcopy, args: [] });
    }
  } else if (process.platform === 'win32') {
    candidates.push({ cmd: 'clip', args: [] });
  } else {
    const wlCopy = findExecutable('wl-copy');
    if (wlCopy) candidates.push({ cmd: wlCopy, args: [] });
    const xclip = findExecutable('xclip');
    if (xclip) candidates.push({ cmd: xclip, args: ['-selection', 'clipboard'] });
    const xsel = findExecutable('xsel');
    if (xsel) candidates.push({ cmd: xsel, args: ['--clipboard', '--input'] });
  }

  for (const c of candidates) {
    const ok = await writeViaClipboardCommand(c.cmd, c.args, text, env);
    if (ok) {
      return { ok: true, message: '已写入系统剪贴板', bytes };
    }
  }

  return { ok: false, message: '系统剪贴板命令不可用', bytes };
}

let cachedEnhancedPath: string | null = null;

function collectCandidateBins(): string[] {
  const home = homedir();
  const bins: string[] = [
    join(home, 'fvm', 'default', 'bin'),
    join(home, 'flutter', 'bin'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, 'Library', 'Android', 'sdk', 'platform-tools'),
    join(home, 'Library', 'Android', 'sdk', 'emulator'),
    join(home, 'Library', 'Android', 'sdk', 'cmdline-tools', 'latest', 'bin'),
    join(home, '.pub-cache', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];

  // Include newest nvm node bin if present
  const nvmVersions = join(home, '.nvm', 'versions', 'node');
  if (existsSync(nvmVersions)) {
    try {
      const dirs = readdirSync(nvmVersions)
        .filter((d) => d.startsWith('v'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (dirs[0]) {
        bins.unshift(join(nvmVersions, dirs[0], 'bin'));
      }
    } catch {
      // ignore
    }
  }
  return bins;
}

export function getEnhancedPath(): string {
  if (cachedEnhancedPath) return cachedEnhancedPath;
  const current = (process.env.PATH || '').split(':').filter(Boolean);
  const merged = [...current];
  for (const dir of collectCandidateBins()) {
    if (!merged.includes(dir) && existsSync(dir)) {
      merged.push(dir);
    }
  }
  cachedEnhancedPath = merged.join(':');
  return cachedEnhancedPath;
}

export function getEnhancedEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const home = homedir();
  const androidSdk =
    process.env.ANDROID_HOME ||
    process.env.ANDROID_SDK_ROOT ||
    (existsSync(join(home, 'Library', 'Android', 'sdk'))
      ? join(home, 'Library', 'Android', 'sdk')
      : undefined);

  return {
    ...process.env,
    PATH: getEnhancedPath(),
    ...(androidSdk ? { ANDROID_HOME: androidSdk, ANDROID_SDK_ROOT: androidSdk } : {}),
    LANG: process.env.LANG || 'en_US.UTF-8',
    LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
    ...extra,
  };
}

export function findExecutable(name: string, extraDirs: string[] = []): string | undefined {
  const dirs = [...extraDirs, ...getEnhancedPath().split(':')].filter(Boolean);
  for (const dir of dirs) {
    const full = join(dir, name);
    if (existsSync(full)) return full;
  }
  return undefined;
}

export function resolveFlutterCommand(targetPath: string): {
  command: string;
  prefixArgs: string[];
  fvmVersion?: string;
} {
  // 1. Project-local .fvm/flutter_sdk/bin/flutter
  const localFvmBin = join(targetPath, '.fvm', 'flutter_sdk', 'bin', 'flutter');
  let fvmVersion: string | undefined;

  const fvmrcPath = join(targetPath, '.fvmrc');
  if (existsSync(fvmrcPath)) {
    try {
      const parsed = JSON.parse(readFileSync(fvmrcPath, 'utf-8'));
      if (typeof parsed?.flutter === 'string') fvmVersion = parsed.flutter;
    } catch {
      // ignore
    }
  } else {
    const fvmConfig = join(targetPath, '.fvm', 'fvm_config.json');
    if (existsSync(fvmConfig)) {
      try {
        const parsed = JSON.parse(readFileSync(fvmConfig, 'utf-8'));
        if (typeof parsed?.flutterSdkVersion === 'string') {
          fvmVersion = parsed.flutterSdkVersion;
        }
      } catch {
        // ignore
      }
    }
  }

  if (existsSync(localFvmBin)) {
    return { command: localFvmBin, prefixArgs: [], fvmVersion };
  }

  // 2. If .fvmrc exists and fvm is installed, use `fvm flutter`
  if (fvmVersion) {
    const fvmExe = findExecutable('fvm');
    if (fvmExe) {
      return { command: fvmExe, prefixArgs: ['flutter'], fvmVersion };
    }
  }

  // 3. Fallback global flutter
  const globalFlutter = findExecutable('flutter') || 'flutter';
  return { command: globalFlutter, prefixArgs: [], fvmVersion };
}

export function detectPackageManager(targetPath: string, rootPath?: string): PackageManager {
  const checkDirs = rootPath && rootPath !== targetPath ? [targetPath, rootPath] : [targetPath];
  for (const dir of checkDirs) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
    if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun';
    if (existsSync(join(dir, 'package-lock.json'))) return 'npm';
  }
  // Check packageManager field in package.json
  try {
    const pkg = JSON.parse(readFileSync(join(targetPath, 'package.json'), 'utf-8'));
    if (typeof pkg?.packageManager === 'string') {
      if (pkg.packageManager.startsWith('pnpm')) return 'pnpm';
      if (pkg.packageManager.startsWith('yarn')) return 'yarn';
      if (pkg.packageManager.startsWith('bun')) return 'bun';
    }
  } catch {
    // ignore
  }
  return findExecutable('pnpm') ? 'pnpm' : 'npm';
}

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

export function getSdkSummary(): {
  flutter?: string;
  fvm?: string;
  adb?: string;
  xcodebuild?: string;
  pnpm?: string;
  npm?: string;
} {
  return {
    flutter: findExecutable('flutter'),
    fvm: findExecutable('fvm'),
    adb: findExecutable('adb'),
    xcodebuild: findExecutable('xcodebuild'),
    pnpm: findExecutable('pnpm'),
    npm: findExecutable('npm'),
  };
}

const DEFAULT_PREFS: SavedPrefs = {
  customFolders: [],
  selectedDevicesByKind: {},
  selectedConfigsByTarget: {},
  selectedWorktreesByTarget: {},
  recentTargetIds: [],
};

export class PluginStateStore {
  private readonly filePath: string;
  private state: SavedPrefs;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'state.json');
    this.state = this.load();
  }

  private load(): SavedPrefs {
    try {
      if (existsSync(this.filePath)) {
        const raw = JSON.parse(readFileSync(this.filePath, 'utf-8'));
        return {
          ...DEFAULT_PREFS,
          ...raw,
          customFolders: Array.isArray(raw?.customFolders) ? raw.customFolders : [],
          selectedDevicesByKind:
            raw?.selectedDevicesByKind && typeof raw.selectedDevicesByKind === 'object'
              ? raw.selectedDevicesByKind
              : {},
          selectedConfigsByTarget:
            raw?.selectedConfigsByTarget && typeof raw.selectedConfigsByTarget === 'object'
              ? raw.selectedConfigsByTarget
              : {},
          selectedWorktreesByTarget:
            raw?.selectedWorktreesByTarget && typeof raw.selectedWorktreesByTarget === 'object'
              ? raw.selectedWorktreesByTarget
              : {},
          recentTargetIds: Array.isArray(raw?.recentTargetIds) ? raw.recentTargetIds : [],
          sidebarWidth:
            typeof raw?.sidebarWidth === 'number' && Number.isFinite(raw.sidebarWidth)
              ? Math.round(raw.sidebarWidth)
              : undefined,
        };
      }
    } catch {
      // ignore corrupted file
    }
    return { ...DEFAULT_PREFS };
  }

  get(): SavedPrefs {
    return {
      ...this.state,
      customFolders: [...this.state.customFolders],
      selectedDevicesByKind: { ...this.state.selectedDevicesByKind },
      selectedConfigsByTarget: { ...this.state.selectedConfigsByTarget },
      selectedWorktreesByTarget: { ...this.state.selectedWorktreesByTarget },
      recentTargetIds: [...this.state.recentTargetIds],
    };
  }

  update(patch: Partial<SavedPrefs>): SavedPrefs {
    this.state = {
      ...this.state,
      ...patch,
      selectedDevicesByKind: patch.selectedDevicesByKind
        ? { ...this.state.selectedDevicesByKind, ...patch.selectedDevicesByKind }
        : this.state.selectedDevicesByKind,
      selectedConfigsByTarget: patch.selectedConfigsByTarget
        ? { ...this.state.selectedConfigsByTarget, ...patch.selectedConfigsByTarget }
        : this.state.selectedConfigsByTarget,
      selectedWorktreesByTarget: patch.selectedWorktreesByTarget
        ? { ...this.state.selectedWorktreesByTarget, ...patch.selectedWorktreesByTarget }
        : this.state.selectedWorktreesByTarget,
    };
    this.save();
    return this.get();
  }

  touchRecent(targetId: string): void {
    const filtered = this.state.recentTargetIds.filter((id) => id !== targetId);
    this.state.recentTargetIds = [targetId, ...filtered].slice(0, 20);
    this.state.selectedTargetId = targetId;
    this.save();
  }

  addCustomFolder(folderPath: string): SavedPrefs {
    if (!this.state.customFolders.includes(folderPath)) {
      this.state.customFolders = [folderPath, ...this.state.customFolders];
      this.save();
    }
    return this.get();
  }

  removeCustomFolder(folderPath: string): SavedPrefs {
    this.state.customFolders = this.state.customFolders.filter((p) => p !== folderPath);
    this.save();
    return this.get();
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf-8');
      renameSync(tmp, this.filePath);
    } catch {
      // best effort persistence
    }
  }
}
