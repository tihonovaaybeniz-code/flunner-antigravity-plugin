import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
  type ExecFileOptions,
  type SpawnOptions,
} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PackageManager, SavedPrefs } from '../shared/types.js';

export const IS_WINDOWS = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
export const IS_LINUX = process.platform === 'linux';

export const execFileAsync = promisify(execFile);

const MAX_CLIPBOARD_BYTES = 10 * 1024 * 1024;
const WIN_BATCH_EXT_RE = /\.(cmd|bat)$/i;
const WIN_EXE_EXTS = ['.exe', '.cmd', '.bat', '.com'];

export function getFileManagerLabel(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return 'Finder';
  if (platform === 'win32') return '资源管理器';
  return '文件管理器';
}

export function getSystemProxyLabel(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return 'macOS 系统代理';
  if (platform === 'win32') return 'Windows 系统代理';
  return '系统代理';
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function normalizePathKey(dir: string): string {
  const cleaned = dir.replace(/[\\/]+$/, '');
  return IS_WINDOWS ? cleaned.toLowerCase() : cleaned;
}

function getRawProcessPath(envObj: NodeJS.ProcessEnv = process.env): string {
  if (!IS_WINDOWS) return envObj.PATH || '';
  for (const [k, v] of Object.entries(envObj)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string') {
      return v;
    }
  }
  return '';
}

function buildNormalizedEnv(
  base: NodeJS.ProcessEnv,
  pathValue: string,
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (IS_WINDOWS && k.toLowerCase() === 'path') continue;
    out[k] = v;
  }
  out.PATH = pathValue;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (IS_WINDOWS && k.toLowerCase() === 'path') {
        if (v !== undefined) out.PATH = v;
        continue;
      }
      if (v === undefined) {
        delete out[k];
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

/**
 * Quote a single argument for Windows `cmd.exe /d /s /c "..."` so spaces, quotes,
 * and shell metacharacters (& | < > ^ % ( )) are passed safely without shell injection
 * or Node >= 20.12 EINVAL when invoking `.cmd`/`.bat` wrappers.
 */
export function escapeWindowsCmdArg(arg: string): string {
  if (arg === '') return '""';
  // Plain safe tokens (flags, paths without spaces/metachars, gradle tasks) pass cleanly unquoted
  if (/^[a-zA-Z0-9_./:\\@+-]+$/.test(arg)) {
    return arg;
  }
  // Escape double quotes and trailing backslashes per CommandLineToArgvW rules,
  // wrap in double quotes, and break out of quotes only for `%` (since `^` is literal inside quotes).
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
    .replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

function escapeWindowsCmdExecutable(command: string): string {
  const cleaned = command.replace(/"/g, '');
  if (/[\s&|<>^()%!]/.test(cleaned)) {
    return `"${cleaned}"`;
  }
  return cleaned;
}

export function buildWindowsCmdCommandLine(command: string, args: string[]): string {
  const exe = escapeWindowsCmdExecutable(command);
  const rest = args.map((a) => escapeWindowsCmdArg(a));
  return `"${[exe, ...rest].join(' ')}"`;
}

export function isWindowsBatchCommand(command: string): boolean {
  return IS_WINDOWS && WIN_BATCH_EXT_RE.test(command.trim());
}

function resolveWindowsSpawnTarget(
  command: string,
  args: string[],
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (!IS_WINDOWS) {
    return { file: command, args };
  }

  let resolvedCmd = command;
  if (!extname(command) && !command.includes('\\') && !command.includes('/')) {
    const found = findExecutable(command);
    if (found) resolvedCmd = found;
  }

  if (WIN_BATCH_EXT_RE.test(resolvedCmd)) {
    const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    return {
      file: comspec,
      args: ['/d', '/s', '/c', buildWindowsCmdCommandLine(resolvedCmd, args)],
      windowsVerbatimArguments: true,
    };
  }

  return { file: resolvedCmd, args };
}

export interface CrossSpawnOptions extends SpawnOptions {
  /**
   * When true on POSIX, runs in its own process group (`detached: true`) for group kill.
   * On Windows, ignored (`detached: false`) to prevent console window popups while
   * `killProcessTree` handles subtree cleanup via `taskkill /T /F`.
   */
  managedGroup?: boolean;
}

export function spawnCommand(
  command: string,
  args: string[] = [],
  options: CrossSpawnOptions = {},
): ChildProcess {
  const { managedGroup, ...rest } = options;
  const target = resolveWindowsSpawnTarget(command, args);
  const detached =
    rest.detached !== undefined
      ? rest.detached
      : managedGroup
        ? !IS_WINDOWS
        : false;

  return spawn(target.file, target.args, {
    ...rest,
    detached,
    ...(IS_WINDOWS ? { windowsHide: rest.windowsHide ?? true } : {}),
    ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

export async function execCommandAsync(
  command: string,
  args: string[] = [],
  options: ExecFileOptions & { encoding?: BufferEncoding } = {},
): Promise<{ stdout: string; stderr: string }> {
  const target = resolveWindowsSpawnTarget(command, args);
  const result = await execFileAsync(target.file, target.args, {
    ...options,
    encoding: 'utf-8',
    ...(IS_WINDOWS ? { windowsHide: options.windowsHide ?? true } : {}),
    ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
    stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
  };
}

export function killProcessTree(
  child: ChildProcess | undefined | null,
  signal: NodeJS.Signals = 'SIGTERM',
  sync = false,
): void {
  if (!child || child.exitCode !== null || child.killed) return;
  const pid = child.pid;

  if (IS_WINDOWS) {
    if (pid) {
      const taskkillArgs = ['/PID', String(pid), '/T', '/F'];
      try {
        if (sync) {
          spawnSync('taskkill', taskkillArgs, {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 2500,
          });
        } else {
          const killer = spawn('taskkill', taskkillArgs, {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {
            try {
              child.kill();
            } catch {
              // ignore
            }
          });
        }
        return;
      } catch {
        // fallback below
      }
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
    return;
  }

  try {
    if (pid) {
      process.kill(-pid, signal);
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

export async function openDirectory(dirPath: string): Promise<void> {
  const resolved = resolve(dirPath);
  if (IS_MAC) {
    await execCommandAsync('open', [resolved], { timeout: 5000, env: getEnhancedEnv() });
    return;
  }
  if (IS_WINDOWS) {
    // explorer.exe often exits with code 1 even when opening succeeds
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn('explorer.exe', [resolved], {
        stdio: 'ignore',
        detached: true,
        windowsHide: false,
      });
      child.once('error', rejectPromise);
      child.unref();
      setTimeout(() => resolvePromise(), 150);
    });
    return;
  }
  const opener = findExecutable('xdg-open') || 'xdg-open';
  await execCommandAsync(opener, [resolved], { timeout: 5000, env: getEnhancedEnv() });
}

export async function revealInFileManager(targetPath: string): Promise<void> {
  const resolved = resolve(targetPath);
  if (IS_MAC) {
    await execCommandAsync('open', ['-R', resolved], { timeout: 5000, env: getEnhancedEnv() });
    return;
  }
  if (IS_WINDOWS) {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const safePath = resolved.replace(/"/g, '');
      const child = spawn('explorer.exe', [`/select,"${safePath}"`], {
        stdio: 'ignore',
        detached: true,
        windowsVerbatimArguments: true,
        windowsHide: false,
      });
      child.once('error', rejectPromise);
      child.unref();
      setTimeout(() => resolvePromise(), 150);
    });
    return;
  }
  const opener = findExecutable('xdg-open') || 'xdg-open';
  const dirToOpen = isExistingFile(resolved) ? dirname(resolved) : resolved;
  await execCommandAsync(opener, [dirToOpen], { timeout: 5000, env: getEnhancedEnv() });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (IS_MAC) {
    await execCommandAsync('open', [url], { timeout: 5000, env: getEnhancedEnv() });
    return;
  }
  if (IS_WINDOWS) {
    // rundll32 url.dll,FileProtocolHandler avoids cmd.exe `&` escaping hazards in query strings
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
      child.once('error', rejectPromise);
      child.unref();
      setTimeout(() => resolvePromise(), 150);
    });
    return;
  }
  const opener = findExecutable('xdg-open') || 'xdg-open';
  await execCommandAsync(opener, [url], { timeout: 5000, env: getEnhancedEnv() });
}

function writeViaClipboardCommand(
  cmd: string,
  args: string[],
  text: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };

    const child = spawnCommand(cmd, args, {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    const timer = setTimeout(() => {
      killProcessTree(child, 'SIGTERM');
      finish(false);
    }, 5000);

    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    child.stdin?.on('error', () => finish(false));
    child.stdin?.end(text, 'utf-8');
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
  const env = getEnhancedEnv(
    IS_WINDOWS
      ? undefined
      : {
          LANG: 'en_US.UTF-8',
          LC_ALL: 'en_US.UTF-8',
          LC_CTYPE: 'UTF-8',
          ...(IS_MAC ? { __CF_USER_TEXT_ENCODING: `${uidHex}:0x08000100:0x0` } : {}),
        },
  );

  const candidates: Array<{ cmd: string; args: string[] }> = [];
  if (IS_MAC) {
    candidates.push({ cmd: '/usr/bin/pbcopy', args: [] });
    const pbcopy = findExecutable('pbcopy');
    if (pbcopy && pbcopy !== '/usr/bin/pbcopy') {
      candidates.push({ cmd: pbcopy, args: [] });
    }
  } else if (IS_WINDOWS) {
    // PowerShell Set-Clipboard preserves UTF-8 / CJK / Emoji cleanly (unlike clip.exe CP936)
    const pwsh = findExecutable('pwsh') || findExecutable('powershell') || 'powershell.exe';
    candidates.push({
      cmd: pwsh,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $v = [Console]::In.ReadToEnd(); Set-Clipboard -Value $v',
      ],
    });
    candidates.push({ cmd: 'clip.exe', args: [] });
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

function resolveDefaultAndroidSdk(): string | undefined {
  if (process.env.ANDROID_HOME) return process.env.ANDROID_HOME;
  if (process.env.ANDROID_SDK_ROOT) return process.env.ANDROID_SDK_ROOT;
  const home = homedir();
  const candidates = IS_WINDOWS
    ? [
        join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Android', 'Sdk'),
        'C:\\Android\\Sdk',
      ]
    : IS_MAC
      ? [join(home, 'Library', 'Android', 'sdk')]
      : [join(home, 'Android', 'Sdk'), join(home, 'Android', 'sdk')];
  return candidates.find((p) => existsSync(p));
}

function collectCandidateBins(): string[] {
  const home = homedir();

  if (IS_WINDOWS) {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const programData = process.env.ProgramData || 'C:\\ProgramData';
    const androidSdk = resolveDefaultAndroidSdk() || join(localAppData, 'Android', 'Sdk');

    return [
      join(home, 'fvm', 'default', 'bin'),
      join(localAppData, 'fvm', 'default', 'bin'),
      join(home, 'flutter', 'bin'),
      'C:\\src\\flutter\\bin',
      'C:\\flutter\\bin',
      join(androidSdk, 'platform-tools'),
      join(androidSdk, 'emulator'),
      join(androidSdk, 'cmdline-tools', 'latest', 'bin'),
      join(localAppData, 'Pub', 'Cache', 'bin'),
      join(appData, 'Pub', 'Cache', 'bin'),
      join(home, '.pub-cache', 'bin'),
      join(appData, 'npm'),
      join(localAppData, 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, 'scoop', 'shims'),
      join(programData, 'chocolatey', 'bin'),
      join(programFiles, 'nodejs'),
      join(programFiles, 'Git', 'cmd'),
      join(programFiles, 'Git', 'bin'),
      join(programFiles, 'Git', 'usr', 'bin'),
      join(programFilesX86, 'Git', 'cmd'),
      join(programFilesX86, 'Git', 'usr', 'bin'),
      join(localAppData, 'Programs', 'Git', 'cmd'),
      join(localAppData, 'Programs', 'Git', 'usr', 'bin'),
      join(programFiles, 'OpenSSL-Win64', 'bin'),
    ];
  }

  const androidSdk = resolveDefaultAndroidSdk() || join(home, 'Library', 'Android', 'sdk');
  const bins: string[] = [
    join(home, 'fvm', 'default', 'bin'),
    join(home, 'flutter', 'bin'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(androidSdk, 'platform-tools'),
    join(androidSdk, 'emulator'),
    join(androidSdk, 'cmdline-tools', 'latest', 'bin'),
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
  const current = getRawProcessPath(process.env).split(delimiter).filter(Boolean);
  const seen = new Set(current.map(normalizePathKey));
  const merged = [...current];
  for (const dir of collectCandidateBins()) {
    const key = normalizePathKey(dir);
    if (!seen.has(key) && existsSync(dir)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  cachedEnhancedPath = merged.join(delimiter);
  return cachedEnhancedPath;
}

export function getEnhancedEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const androidSdk = resolveDefaultAndroidSdk();
  const defaults: Record<string, string | undefined> = {
    ...(androidSdk ? { ANDROID_HOME: androidSdk, ANDROID_SDK_ROOT: androidSdk } : {}),
    ...(IS_WINDOWS
      ? {}
      : {
          LANG: process.env.LANG || 'en_US.UTF-8',
          LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
        }),
    ...extra,
  };
  return buildNormalizedEnv(process.env, getEnhancedPath(), defaults);
}

function getWindowsExecutableExtensions(): string[] {
  const raw = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));
  const preferred = [...WIN_EXE_EXTS];
  for (const ext of raw) {
    if (ext === '.ps1' || ext === '.vbs' || ext === '.vbe' || ext === '.js' || ext === '.jse' || ext === '.wsf' || ext === '.wsh') {
      continue;
    }
    if (!preferred.includes(ext)) preferred.push(ext);
  }
  return preferred;
}

export function findExecutable(name: string, extraDirs: string[] = []): string | undefined {
  if (!name) return undefined;

  // Direct path check if caller passed a path containing directory separators
  if (name.includes('/') || name.includes('\\')) {
    if (IS_WINDOWS && !extname(name)) {
      for (const ext of getWindowsExecutableExtensions()) {
        const candidate = `${name}${ext}`;
        if (isExistingFile(candidate)) return candidate;
      }
    }
    return isExistingFile(name) ? name : undefined;
  }

  const dirs = [...extraDirs, ...getEnhancedPath().split(delimiter)].filter(Boolean);

  if (IS_WINDOWS) {
    const hasExt = Boolean(extname(name));
    const exts = hasExt ? [''] : getWindowsExecutableExtensions();
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = join(dir, `${name}${ext}`);
        if (isExistingFile(full)) return full;
      }
    }
    return undefined;
  }

  for (const dir of dirs) {
    const full = join(dir, name);
    if (isExistingFile(full)) return full;
  }
  return undefined;
}

export function resolveFlutterCommand(targetPath: string): {
  command: string;
  prefixArgs: string[];
  fvmVersion?: string;
} {
  // 1. Project-local .fvm/flutter_sdk/bin/flutter(.bat)
  const localFvmBin = IS_WINDOWS
    ? join(targetPath, '.fvm', 'flutter_sdk', 'bin', 'flutter.bat')
    : join(targetPath, '.fvm', 'flutter_sdk', 'bin', 'flutter');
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

  if (isExistingFile(localFvmBin)) {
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
  const globalFlutter = findExecutable('flutter') || (IS_WINDOWS ? 'flutter.bat' : 'flutter');
  return { command: globalFlutter, prefixArgs: [], fvmVersion };
}

export function resolveGradleCommand(targetPath: string): string {
  if (IS_WINDOWS) {
    const bat = join(targetPath, 'gradlew.bat');
    if (isExistingFile(bat)) return bat;
    return findExecutable('gradle') || 'gradle';
  }
  const sh = join(targetPath, 'gradlew');
  if (isExistingFile(sh)) return './gradlew';
  return findExecutable('gradle') || 'gradle';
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
    xcodebuild: IS_MAC ? findExecutable('xcodebuild') : undefined,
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
      const payload = JSON.stringify(this.state, null, 2);
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, payload, 'utf-8');
      try {
        renameSync(tmp, this.filePath);
      } catch {
        // Fallback on Windows when antivirus/indexers briefly lock target file
        writeFileSync(this.filePath, payload, 'utf-8');
      }
    } catch {
      // best effort persistence
    }
  }
}
