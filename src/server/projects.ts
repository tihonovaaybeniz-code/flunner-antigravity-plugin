import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  LaunchConfig,
  ProjectEntry,
  ProjectKind,
  RunnableTarget,
  WebScript,
  WorktreeInfo,
} from '../shared/types.js';
import {
  detectPackageManager,
  execCommandAsync,
  findExecutable,
  getEnhancedEnv,
  IS_MAC,
  IS_WINDOWS,
  resolveFlutterCommand,
} from './env.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'build',
  'dist',
  'out',
  '.dart_tool',
  '.fvm',
  '.gradle',
  '.idea',
  '.vscode',
  '.next',
  '.nuxt',
  'Pods',
  'DerivedData',
  'vendor',
  'coverage',
  '__pycache__',
  'target',
  'Carthage',
]);

const FLUTTER_PLATFORM_DIRS = new Set(['android', 'ios', 'macos', 'linux', 'windows', 'web']);

const RECOMMENDED_WEB_SCRIPTS = ['dev', 'serve', 'start', 'preview', 'storybook', 'build', 'lint', 'check', 'test'];

const iosSchemesCache = new Map<string, { ts: number; schemes: string[] }>();

function safeReadDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStatMtime(p: string): number {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function uriToPath(uri: string): string | null {
  if (!uri) return null;
  try {
    if (uri.startsWith('file://')) {
      return fileURLToPath(uri);
    }
    return resolve(uri);
  } catch {
    return null;
  }
}

function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function parseLaunchConfigs(dirPath: string): LaunchConfig[] {
  const launchFile = join(dirPath, '.vscode', 'launch.json');
  if (!existsSync(launchFile)) return [];
  try {
    const parsed = JSON.parse(stripJsonComments(readFileSync(launchFile, 'utf-8')));
    if (!Array.isArray(parsed?.configurations)) return [];
    const results: LaunchConfig[] = [];
    for (const c of parsed.configurations) {
      if (typeof c?.name !== 'string') continue;
      results.push({
        name: c.name,
        type: typeof c.type === 'string' ? c.type : undefined,
        program: typeof c.program === 'string' ? c.program : undefined,
        args: Array.isArray(c.args) ? c.args.map(String) : undefined,
        flutterMode: typeof c.flutterMode === 'string' ? c.flutterMode : undefined,
        cwd: typeof c.cwd === 'string' ? c.cwd : undefined,
      });
    }
    return results;
  } catch {
    return [];
  }
}

function isFlutterPubspec(pubspecPath: string): boolean {
  try {
    const content = readFileSync(pubspecPath, 'utf-8');
    return /^\s*flutter\s*:/m.test(content) || /sdk\s*:\s*flutter/m.test(content);
  } catch {
    return false;
  }
}

function isRunnableFlutterApp(dirPath: string, entrySet: Set<string>): boolean {
  if (!isFlutterPubspec(join(dirPath, 'pubspec.yaml'))) return false;
  // A runnable Flutter app normally has lib/main.dart or a platform runner directory (android/ios/macos/web)
  // Pure Flutter packages/plugins inside packages/ without lib/main.dart are libraries, not runnable apps
  if (existsSync(join(dirPath, 'lib', 'main.dart'))) return true;
  if (
    entrySet.has('android') ||
    entrySet.has('ios') ||
    entrySet.has('macos') ||
    entrySet.has('windows') ||
    entrySet.has('linux') ||
    entrySet.has('web')
  ) {
    // Exclude Flutter plugin packages that declare `plugin:` in pubspec.yaml without an app entry
    try {
      const content = readFileSync(join(dirPath, 'pubspec.yaml'), 'utf-8');
      if (/^\s*plugin\s*:/m.test(content)) return false;
    } catch {
      // ignore
    }
    return true;
  }
  return false;
}

function parseWebScripts(pkgPath: string): WebScript[] {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    if (!pkg?.scripts || typeof pkg.scripts !== 'object') return [];
    const entries = Object.entries(pkg.scripts)
      .filter(([, v]) => typeof v === 'string')
      .map(([name, command]) => ({
        name,
        command: String(command),
        recommended: RECOMMENDED_WEB_SCRIPTS.includes(name),
      }));
    entries.sort((a, b) => {
      const ia = RECOMMENDED_WEB_SCRIPTS.indexOf(a.name);
      const ib = RECOMMENDED_WEB_SCRIPTS.indexOf(b.name);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  } catch {
    return [];
  }
}

function parseAndroidMetadata(dirPath: string): { modules: string[]; appId?: string } {
  const modules: string[] = [];
  for (const file of ['settings.gradle.kts', 'settings.gradle']) {
    const p = join(dirPath, file);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, 'utf-8');
      const matches = content.matchAll(/include\s*\(?\s*['"]([^'"]+)['"]/g);
      for (const m of matches) {
        const mod = m[1].replace(/^:/, '');
        if (mod && !modules.includes(mod)) modules.push(mod);
      }
    } catch {
      // ignore
    }
    break;
  }
  if (modules.length === 0 && existsSync(join(dirPath, 'app'))) {
    modules.push('app');
  }

  let appId: string | undefined;
  const primaryMod = modules[0] || 'app';
  for (const candidate of [
    join(dirPath, primaryMod, 'build.gradle.kts'),
    join(dirPath, primaryMod, 'build.gradle'),
    join(dirPath, 'build.gradle.kts'),
    join(dirPath, 'build.gradle'),
  ]) {
    if (!existsSync(candidate)) continue;
    try {
      const text = readFileSync(candidate, 'utf-8');
      const m =
        text.match(/applicationId\s*=?\s*["']([^"']+)["']/) ||
        text.match(/namespace\s*=?\s*["']([^"']+)["']/);
      if (m?.[1]) {
        appId = m[1];
        break;
      }
    } catch {
      // ignore
    }
  }
  return { modules, appId };
}

function detectTargetsInDir(
  dirPath: string,
  rootPath: string,
  projectId: string,
  projectName: string,
  depth: number,
  out: RunnableTarget[],
): void {
  const entries = safeReadDir(dirPath);
  if (entries.length === 0) return;

  const entrySet = new Set(entries);
  const rel = relative(rootPath, dirPath) || '.';
  const suffix = rel === '.' ? '' : ` / ${rel}`;
  const launchConfigs =
    depth === 0 ? parseLaunchConfigs(dirPath) : parseLaunchConfigs(dirPath).length > 0 ? parseLaunchConfigs(dirPath) : parseLaunchConfigs(rootPath);

  let isFlutterHere = false;
  let isWebHere = false;

  // 1. Flutter detection (runnable apps only, skip pure plugin/library packages)
  if (entrySet.has('pubspec.yaml') && isRunnableFlutterApp(dirPath, entrySet)) {
    isFlutterHere = true;
    const { fvmVersion } = resolveFlutterCommand(dirPath);
    const flutterPlatforms = (
      ['android', 'ios', 'web', 'macos', 'windows', 'linux'] as const
    ).filter((p) => entrySet.has(p));
    out.push({
      id: `${projectId}::${dirPath}::flutter`,
      projectId,
      projectName,
      label: `${projectName}${suffix}`,
      rootPath,
      targetPath: dirPath,
      relativePath: rel,
      kind: 'flutter',
      fvmVersion,
      flutterPlatforms: flutterPlatforms.length > 0 ? flutterPlatforms : undefined,
      launchConfigs,
    });
  }

  // 2. Web detection
  if (entrySet.has('package.json')) {
    const scripts = parseWebScripts(join(dirPath, 'package.json'));
    if (scripts.length > 0) {
      isWebHere = true;
      out.push({
        id: `${projectId}::${dirPath}::web`,
        projectId,
        projectName,
        label: `${projectName}${suffix}`,
        rootPath,
        targetPath: dirPath,
        relativePath: rel,
        kind: 'web',
        packageManager: detectPackageManager(dirPath, rootPath),
        webScripts: scripts,
        launchConfigs,
      });
    }
  }

  // 3. Android native detection (skip if this directory is a Flutter project root)
  const hasGradleWrapper = entrySet.has('gradlew') || entrySet.has('gradlew.bat');
  if (
    !isFlutterHere &&
    (hasGradleWrapper ||
      entrySet.has('settings.gradle') ||
      entrySet.has('settings.gradle.kts') ||
      (depth === 0 && (entrySet.has('build.gradle') || entrySet.has('build.gradle.kts'))))
  ) {
    const { modules, appId } = parseAndroidMetadata(dirPath);
    // Require gradlew or an Android module/appId to avoid plain gradle libraries without app target
    if (hasGradleWrapper || modules.length > 0 || appId) {
      out.push({
        id: `${projectId}::${dirPath}::android`,
        projectId,
        projectName,
        label: `${projectName}${suffix}`,
        rootPath,
        targetPath: dirPath,
        relativePath: rel,
        kind: 'android',
        androidModules: modules,
        androidAppId: appId,
        launchConfigs,
      });
    }
  }

  // 4. iOS native detection (skip if this directory is a Flutter project root)
  if (!isFlutterHere) {
    const xcworkspaces = entries.filter((e) => e.endsWith('.xcworkspace') && !e.startsWith('.'));
    const xcodeprojs = entries.filter((e) => e.endsWith('.xcodeproj') && !e.startsWith('.'));
    if (xcworkspaces.length > 0 || xcodeprojs.length > 0) {
      const ws = xcworkspaces[0] ? join(dirPath, xcworkspaces[0]) : undefined;
      const proj = xcodeprojs[0] ? join(dirPath, xcodeprojs[0]) : undefined;
      const cacheKey = ws || proj || dirPath;
      const cached = iosSchemesCache.get(cacheKey);
      out.push({
        id: `${projectId}::${dirPath}::ios`,
        projectId,
        projectName,
        label: `${projectName}${suffix}`,
        rootPath,
        targetPath: dirPath,
        relativePath: rel,
        kind: 'ios',
        iosWorkspace: ws,
        iosProject: proj,
        iosHasPodfile: entrySet.has('Podfile'),
        iosSchemes: cached?.schemes,
        launchConfigs,
      });
    }
  }

  // Stop recursion if depth >= 2, or once inside a nested Web/Flutter app (avoid docs/playground noise)
  if (depth >= 2) return;
  if (depth >= 1 && (isWebHere || isFlutterHere)) return;

  for (const name of entries) {
    if (name.startsWith('.') || name.startsWith('_') || SKIP_DIRS.has(name)) continue;
    if (
      name.endsWith('.xcodeproj') ||
      name.endsWith('.xcworkspace') ||
      name.endsWith('.app') ||
      name.endsWith('.framework') ||
      name.endsWith('.xcframework')
    ) {
      continue;
    }
    if (isFlutterHere && (FLUTTER_PLATFORM_DIRS.has(name) || name === 'packages')) continue;
    // Skip gradle app sub-module inside an already detected Android root
    if (!isFlutterHere && hasGradleWrapper && (name === 'app' || name === 'gradle')) continue;

    const childPath = join(dirPath, name);
    try {
      if (!statSync(childPath).isDirectory()) continue;
    } catch {
      continue;
    }
    detectTargetsInDir(childPath, rootPath, projectId, projectName, depth + 1, out);
  }
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function normalizeForCompare(p: string): string {
  const cleaned = resolve(p).replace(/[\\/]+$/, '');
  return IS_WINDOWS ? cleaned.toLowerCase() : cleaned;
}

export function pathsEqual(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

export function isPathInsideOrEqual(candidate: string, base: string): boolean {
  const normCandidate = normalizeForCompare(candidate);
  const normBase = normalizeForCompare(base);
  return normCandidate === normBase || normCandidate.startsWith(`${normBase}${sep}`);
}

function targetMarkerExists(dirPath: string, kind: ProjectKind): boolean {
  if (!existsSync(dirPath)) return false;
  if (kind === 'flutter') return existsSync(join(dirPath, 'pubspec.yaml'));
  if (kind === 'web') return existsSync(join(dirPath, 'package.json'));
  if (kind === 'android') {
    return (
      existsSync(join(dirPath, 'gradlew')) ||
      existsSync(join(dirPath, 'gradlew.bat')) ||
      existsSync(join(dirPath, 'build.gradle')) ||
      existsSync(join(dirPath, 'build.gradle.kts')) ||
      existsSync(join(dirPath, 'settings.gradle')) ||
      existsSync(join(dirPath, 'settings.gradle.kts'))
    );
  }
  const entries = safeReadDir(dirPath);
  return entries.some((e) => e.endsWith('.xcworkspace') || e.endsWith('.xcodeproj') || e === 'Package.swift');
}

export async function getGitRepoRoot(dirPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execCommandAsync('git', ['-C', dirPath, 'rev-parse', '--show-toplevel'], {
      timeout: 2000,
      env: getEnhancedEnv(),
    });
    const root = stdout.trim();
    return root ? canonicalPath(root) : undefined;
  } catch {
    return undefined;
  }
}

export async function getGitBranch(dirPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execCommandAsync('git', ['-C', dirPath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeout: 2000,
      env: getEnhancedEnv(),
    });
    const b = stdout.trim();
    return b || undefined;
  } catch {
    return undefined;
  }
}

interface RawGitWorktree {
  path: string;
  head?: string;
  branch?: string;
  isMain: boolean;
  isDetached: boolean;
  isBare: boolean;
  prunable: boolean;
}

async function listRawWorktrees(dirPath: string): Promise<RawGitWorktree[]> {
  try {
    const { stdout } = await execCommandAsync('git', ['-C', dirPath, 'worktree', 'list', '--porcelain'], {
      timeout: 2500,
      env: getEnhancedEnv(),
    });
    const blocks = stdout.trim().split(/\r?\n\s*\r?\n/).filter(Boolean);
    const results: RawGitWorktree[] = [];
    for (let idx = 0; idx < blocks.length; idx++) {
      const lines = blocks[idx].split(/\r?\n/);
      let wtPath = '';
      let head = '';
      let branch = '';
      let isDetached = false;
      let isBare = false;
      let prunable = false;
      for (const line of lines) {
        if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim();
        else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim().slice(0, 7);
        else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
        else if (line.trim() === 'detached') isDetached = true;
        else if (line.trim() === 'bare') isBare = true;
        else if (line.startsWith('prunable')) prunable = true;
      }
      if (!wtPath) continue;
      results.push({
        path: canonicalPath(wtPath),
        head: head || undefined,
        branch: branch || undefined,
        isMain: idx === 0,
        isDetached,
        isBare,
        prunable,
      });
    }
    return results;
  } catch {
    return [];
  }
}

function mapRawWorktreesForTarget(
  rawList: RawGitWorktree[],
  repoRoot: string,
  targetPath: string,
  kind?: ProjectKind,
): WorktreeInfo[] {
  const canonRoot = canonicalPath(repoRoot);
  const canonTarget = canonicalPath(targetPath);
  const rawSub = relative(canonRoot, canonTarget);
  const gitSubpath = !rawSub || rawSub === '.' || rawSub.startsWith('..') ? '' : rawSub;

  const out: WorktreeInfo[] = [];
  for (const r of rawList) {
    if (r.isBare) continue;
    const folderName = basename(r.path) || r.path;
    const exists = existsSync(r.path);
    let projectPath = gitSubpath ? join(r.path, gitSubpath) : r.path;
    let targetExists =
      exists && !r.prunable && (kind ? targetMarkerExists(projectPath, kind) : existsSync(projectPath));
    // Fallback: handle branches where the app sits directly at the worktree root (e.g. `flutter-only`)
    if (!targetExists && exists && !r.prunable && gitSubpath && kind && targetMarkerExists(r.path, kind)) {
      projectPath = r.path;
      targetExists = true;
    }
    const branch = r.branch || (r.isDetached ? `detached@${r.head || 'HEAD'}` : folderName);
    const label = r.branch || (r.isDetached && r.head ? `${folderName} (${r.head})` : folderName);

    out.push({
      path: r.path,
      projectPath,
      folderName,
      branch,
      label,
      head: r.head,
      isMain: r.isMain,
      isDetached: r.isDetached,
      isDefaultForTarget: pathsEqual(r.path, canonRoot),
      prunable: r.prunable,
      exists,
      targetExists,
    });
  }
  return out;
}

export async function discoverWorktrees(dirPath: string, kind?: ProjectKind): Promise<{
  repoRoot?: string;
  gitSubpath: string;
  worktrees: WorktreeInfo[];
}> {
  const repoRoot = await getGitRepoRoot(dirPath);
  if (!repoRoot) return { gitSubpath: '', worktrees: [] };
  const rawList = await listRawWorktrees(repoRoot);
  const canonTarget = canonicalPath(dirPath);
  const rawSub = relative(repoRoot, canonTarget);
  const gitSubpath = !rawSub || rawSub === '.' || rawSub.startsWith('..') ? '' : rawSub;
  return {
    repoRoot,
    gitSubpath,
    worktrees: mapRawWorktreesForTarget(rawList, repoRoot, canonTarget, kind),
  };
}

export async function pruneWorktrees(dirPath: string): Promise<{ ok: boolean; message: string; output: string }> {
  const repoRoot = (await getGitRepoRoot(dirPath)) || dirPath;
  try {
    const { stdout, stderr } = await execCommandAsync('git', ['-C', repoRoot, 'worktree', 'prune', '-v'], {
      timeout: 5000,
      env: getEnhancedEnv(),
    });
    const out = `${stdout}\n${stderr}`.trim();
    return {
      ok: true,
      message: out ? `已清理失效 Worktree` : '没有需要清理的失效 Worktree',
      output: out,
    };
  } catch (err) {
    return {
      ok: false,
      message: `清理 Worktree 失败：${(err as Error).message}`,
      output: '',
    };
  }
}

export function resolveEffectiveTargetPath(target: RunnableTarget, worktreePath?: string): string {
  const wt = worktreePath?.trim();
  if (!wt) {
    const defaultWt = target.worktrees?.find(
      (w) => w.isDefaultForTarget && w.exists && !w.prunable && w.targetExists,
    );
    return defaultWt ? defaultWt.projectPath : target.targetPath;
  }
  const canonWt = canonicalPath(wt);

  // 1. Exact match against pre-resolved worktrees (matches either worktree root or resolved projectPath)
  const matched = target.worktrees?.find(
    (w) => pathsEqual(canonicalPath(w.path), canonWt) || pathsEqual(canonicalPath(w.projectPath), canonWt),
  );
  if (matched) return matched.projectPath;

  // 1b. Direct match against targetPath itself (e.g., rerun of a non-Git nested target)
  if (pathsEqual(canonWt, canonicalPath(target.targetPath))) {
    return target.targetPath;
  }

  // 2. Fallback using gitSubpath (accurate even when project lives under `<repo>/flutter`!)
  if (target.gitSubpath) {
    const candidate = join(canonWt, target.gitSubpath);
    if (existsSync(candidate)) return candidate;
  }
  if (target.relativePath && target.relativePath !== '.') {
    const candidate = join(canonWt, target.relativePath);
    if (existsSync(candidate)) return candidate;
  }
  return canonWt;
}

function collectWorkspaceXcodeProjects(workspacePath: string): string[] {
  const dataFile = join(workspacePath, 'contents.xcworkspacedata');
  if (!existsSync(dataFile)) return [];
  try {
    const content = readFileSync(dataFile, 'utf8');
    const baseDir = dirname(workspacePath);
    const out: string[] = [];
    const seen = new Set<string>();
    const re = /location\s*=\s*"(?:group|container|self):([^"]+\.xcodeproj)"/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const rel = m[1].trim();
      if (!rel || /(?:^|\/)Pods\.xcodeproj$/i.test(rel) || /(?:^|\/)Pods\//i.test(rel)) continue;
      const abs = resolve(baseDir, rel);
      if (!seen.has(abs) && existsSync(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function collectAppSchemesFromContainer(
  containerPath: string,
  sharedAppSchemes: Set<string>,
  userAppSchemes: Set<string>,
): void {
  const isAppSchemeXml = (xml: string): boolean => {
    const launchMatch = xml.match(/<LaunchAction[\s\S]*?<\/LaunchAction>/i);
    if (launchMatch) {
      const runnable = launchMatch[0].match(
        /<BuildableProductRunnable[\s\S]*?BuildableName\s*=\s*"([^"]+)"/i,
      );
      if (runnable?.[1]) {
        return runnable[1].toLowerCase().endsWith('.app');
      }
    }
    const buildEntryRe =
      /<BuildActionEntry[^>]*buildForRunning\s*=\s*"YES"[\s\S]*?<\/BuildActionEntry>/gi;
    let m: RegExpExecArray | null;
    while ((m = buildEntryRe.exec(xml)) !== null) {
      const nameMatch = m[0].match(/BuildableName\s*=\s*"([^"]+)"/i);
      if (nameMatch?.[1]?.toLowerCase().endsWith('.app')) return true;
    }
    return false;
  };

  const scanDir = (dir: string, out: Set<string>) => {
    for (const file of safeReadDir(dir)) {
      if (!file.endsWith('.xcscheme')) continue;
      try {
        const xml = readFileSync(join(dir, file), 'utf8');
        if (isAppSchemeXml(xml)) {
          out.add(file.slice(0, -'.xcscheme'.length).toLowerCase());
        }
      } catch {
        // ignore unreadable scheme files
      }
    }
  };

  scanDir(join(containerPath, 'xcshareddata', 'xcschemes'), sharedAppSchemes);
  const userDataDir = join(containerPath, 'xcuserdata');
  for (const userEntry of safeReadDir(userDataDir)) {
    if (!userEntry.endsWith('.xcuserdatad')) continue;
    scanDir(join(userDataDir, userEntry, 'xcschemes'), userAppSchemes);
  }
}

function collectPbxprojTargetTypes(
  xcodeprojPath: string,
  appTargets: Set<string>,
  nonAppTargets: Set<string>,
): void {
  const pbxPath = join(xcodeprojPath, 'project.pbxproj');
  if (!existsSync(pbxPath)) return;
  try {
    const raw = readFileSync(pbxPath, 'utf8');
    const secStart = raw.indexOf('/* Begin PBXNativeTarget section */');
    const secEnd = raw.indexOf('/* End PBXNativeTarget section */');
    const section =
      secStart !== -1 && secEnd > secStart ? raw.slice(secStart, secEnd) : raw;

    const blockRe = /isa\s*=\s*PBXNativeTarget;[\s\S]*?\n\t\t\};/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(section)) !== null) {
      const block = m[0];
      const typeMatch = block.match(/productType\s*=\s*"([^"]+)"\s*;/);
      if (!typeMatch) continue;
      const productType = typeMatch[1];
      const nameMatch = block.match(/\bname\s*=\s*(?:"([^"]+)"|([^;\s]+))\s*;/);
      const productNameMatch = block.match(/\bproductName\s*=\s*(?:"([^"]+)"|([^;\s]+))\s*;/);
      const name = (nameMatch?.[1] || nameMatch?.[2] || '').trim();
      const productName = (productNameMatch?.[1] || productNameMatch?.[2] || '').trim();

      const dest =
        productType === 'com.apple.product-type.application' ? appTargets : nonAppTargets;
      if (name && !name.includes('$(')) dest.add(name.toLowerCase());
      if (productName && !productName.includes('$(')) dest.add(productName.toLowerCase());
    }
  } catch {
    // ignore malformed pbxproj
  }
}

const NON_APP_SCHEME_RE =
  /(?:^pods-|tests?$|uitests?$|widget(?:extension)?$|extension$|notificationservice$|shareextension$|intents?(?:ui)?$|watchkit|appclip$)/i;

export function prioritizeIosAppSchemes(
  schemes: string[],
  target: Pick<RunnableTarget, 'iosWorkspace' | 'iosProject' | 'targetPath'>,
): string[] {
  if (schemes.length <= 1) return schemes;

  const sharedAppSchemes = new Set<string>();
  const userAppSchemes = new Set<string>();
  const appTargets = new Set<string>();
  const nonAppTargets = new Set<string>();
  const projectBaseNames = new Set<string>();

  const xcodeprojs = new Set<string>();
  if (target.iosProject && existsSync(target.iosProject)) {
    xcodeprojs.add(resolve(target.iosProject));
    projectBaseNames.add(basename(target.iosProject, '.xcodeproj').toLowerCase());
  }
  if (target.iosWorkspace && existsSync(target.iosWorkspace)) {
    projectBaseNames.add(basename(target.iosWorkspace, '.xcworkspace').toLowerCase());
    collectAppSchemesFromContainer(target.iosWorkspace, sharedAppSchemes, userAppSchemes);
    for (const p of collectWorkspaceXcodeProjects(target.iosWorkspace)) {
      xcodeprojs.add(p);
    }
  }
  for (const proj of xcodeprojs) {
    collectAppSchemesFromContainer(proj, sharedAppSchemes, userAppSchemes);
    collectPbxprojTargetTypes(proj, appTargets, nonAppTargets);
  }

  const score = (scheme: string): number => {
    const lower = scheme.toLowerCase();
    const isSharedApp = sharedAppSchemes.has(lower);
    const isUserApp = userAppSchemes.has(lower);
    const isAppTarget = appTargets.has(lower);
    if (isSharedApp && isAppTarget) return 110;
    if (isSharedApp) return 100;
    if (isUserApp && isAppTarget) return 95;
    if (isUserApp) return 90;
    if (isAppTarget) return 80;
    if (nonAppTargets.has(lower)) return -50;
    if (NON_APP_SCHEME_RE.test(scheme)) return -30;
    if (projectBaseNames.has(lower)) return 40;
    return 0;
  };

  return [...schemes].sort((a, b) => score(b) - score(a));
}

export async function loadIosSchemes(target: Pick<RunnableTarget, 'iosWorkspace' | 'iosProject' | 'targetPath'>): Promise<string[]> {
  if (!IS_MAC) return [];
  const cacheKey = target.iosWorkspace || target.iosProject || target.targetPath;
  const cached = iosSchemesCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 5 * 60 * 1000) {
    return cached.schemes;
  }
  const xcodebuild = findExecutable('xcodebuild');
  if (!xcodebuild) return [];

  const args: string[] = ['-list', '-json'];
  if (target.iosWorkspace) {
    args.push('-workspace', target.iosWorkspace);
  } else if (target.iosProject) {
    args.push('-project', target.iosProject);
  } else {
    return [];
  }

  try {
    const { stdout } = await execCommandAsync(xcodebuild, args, {
      cwd: target.targetPath,
      timeout: 12000,
      env: getEnhancedEnv(),
    });
    const parsed = JSON.parse(stdout);
    const rawSchemes: string[] =
      parsed?.workspace?.schemes || parsed?.project?.schemes || [];
    const schemes = prioritizeIosAppSchemes(rawSchemes, target);
    iosSchemesCache.set(cacheKey, { ts: Date.now(), schemes });
    return schemes;
  } catch {
    return [];
  }
}

export async function discoverProjects(customFolders: string[] = []): Promise<ProjectEntry[]> {
  const projectsDir = join(homedir(), '.gemini', 'config', 'projects');
  const entries: ProjectEntry[] = [];
  const seenFolders = new Set<string>();

  const files = safeReadDir(projectsDir).filter((f) => f.endsWith('.json'));

  for (const file of files) {
    const fullPath = join(projectsDir, file);
    try {
      const raw = JSON.parse(readFileSync(fullPath, 'utf-8'));
      const id = typeof raw?.id === 'string' ? raw.id : file.replace(/\.json$/, '');
      const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
      const resources = Array.isArray(raw?.projectResources?.resources)
        ? raw.projectResources.resources
        : [];
      const folders: string[] = [];

      for (const r of resources) {
        if (!r || typeof r !== 'object') continue;
        for (const val of Object.values(r as Record<string, unknown>)) {
          if (!val || typeof val !== 'object') continue;
          const v = val as Record<string, unknown>;
          const rawUri =
            (typeof v.folderUri === 'string' && v.folderUri) ||
            (typeof v.uri === 'string' && v.uri) ||
            (typeof v.path === 'string' && v.path) ||
            '';
          const localPath = uriToPath(rawUri);
          if (localPath && existsSync(localPath) && !folders.some((f) => pathsEqual(f, localPath))) {
            folders.push(localPath);
            seenFolders.add(normalizeForCompare(localPath));
          }
        }
      }

      if (folders.length === 0) continue;

      const targets: RunnableTarget[] = [];
      let latestMtime = safeStatMtime(fullPath);

      for (const folder of folders) {
        latestMtime = Math.max(latestMtime, safeStatMtime(folder));
        detectTargetsInDir(folder, folder, id, name, 0, targets);
      }

      const wtInfo = await discoverWorktrees(folders[0]);
      const rawCache = wtInfo.repoRoot ? await listRawWorktrees(wtInfo.repoRoot) : [];
      const currentDefaultWt = wtInfo.worktrees.find((w) => w.isDefaultForTarget);
      const mainBranch = currentDefaultWt?.branch || (await getGitBranch(folders[0]));

      for (const t of targets) {
        t.branch = mainBranch;
        if (wtInfo.repoRoot && rawCache.length > 0) {
          const canonTarget = canonicalPath(t.targetPath);
          const rawSub = relative(wtInfo.repoRoot, canonTarget);
          const gitSubpath = !rawSub || rawSub === '.' || rawSub.startsWith('..') ? '' : rawSub;
          t.gitRepoRoot = wtInfo.repoRoot;
          t.gitSubpath = gitSubpath;
          t.worktrees = mapRawWorktreesForTarget(rawCache, wtInfo.repoRoot, canonTarget, t.kind);
        }
      }

      entries.push({
        id,
        name,
        source: 'antigravity',
        folders,
        targets,
        worktrees: wtInfo.worktrees,
        lastModifiedMs: latestMtime,
      });
    } catch {
      // skip malformed project json
    }
  }

  // Add user-configured custom folders
  for (const folder of customFolders) {
    const resolved = resolve(folder);
    const key = normalizeForCompare(resolved);
    if (!existsSync(resolved) || seenFolders.has(key)) continue;
    seenFolders.add(key);
    const id = `custom:${resolved}`;
    const name = basename(resolved) || resolved;
    const targets: RunnableTarget[] = [];
    detectTargetsInDir(resolved, resolved, id, name, 0, targets);
    const wtInfo = await discoverWorktrees(resolved);
    const rawCache = wtInfo.repoRoot ? await listRawWorktrees(wtInfo.repoRoot) : [];
    const currentDefaultWt = wtInfo.worktrees.find((w) => w.isDefaultForTarget);
    const mainBranch = currentDefaultWt?.branch || (await getGitBranch(resolved));
    for (const t of targets) {
      t.branch = mainBranch;
      if (wtInfo.repoRoot && rawCache.length > 0) {
        const canonTarget = canonicalPath(t.targetPath);
        const rawSub = relative(wtInfo.repoRoot, canonTarget);
        const gitSubpath = !rawSub || rawSub === '.' || rawSub.startsWith('..') ? '' : rawSub;
        t.gitRepoRoot = wtInfo.repoRoot;
        t.gitSubpath = gitSubpath;
        t.worktrees = mapRawWorktreesForTarget(rawCache, wtInfo.repoRoot, canonTarget, t.kind);
      }
    }
    entries.push({
      id,
      name,
      source: 'custom',
      folders: [resolved],
      targets,
      worktrees: wtInfo.worktrees,
      lastModifiedMs: safeStatMtime(resolved),
    });
  }

  // Sort: runnable projects first, then most recently modified
  entries.sort((a, b) => {
    const aHas = a.targets.length > 0 ? 1 : 0;
    const bHas = b.targets.length > 0 ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    return b.lastModifiedMs - a.lastModifiedMs;
  });

  return entries;
}

export function findTargetByPathOrName(
  projects: ProjectEntry[],
  opts: { targetId?: string; projectPath?: string; projectName?: string; kind?: ProjectKind },
): RunnableTarget | undefined {
  const allTargets = projects.flatMap((p) => p.targets);
  if (opts.targetId) {
    const exact = allTargets.find((t) => t.id === opts.targetId);
    if (exact) return exact;
  }
  if (opts.projectPath) {
    const norm = resolve(opts.projectPath);
    const candidates = allTargets.filter(
      (t) =>
        pathsEqual(t.targetPath, norm) ||
        pathsEqual(t.rootPath, norm) ||
        isPathInsideOrEqual(norm, t.targetPath) ||
        isPathInsideOrEqual(t.targetPath, norm),
    );
    if (opts.kind) {
      const k = candidates.find((c) => c.kind === opts.kind);
      if (k) return k;
    }
    if (candidates[0]) return candidates[0];
  }
  if (opts.projectName) {
    const needle = opts.projectName.toLowerCase();
    const candidates = allTargets.filter(
      (t) =>
        t.projectName.toLowerCase().includes(needle) ||
        t.label.toLowerCase().includes(needle),
    );
    if (opts.kind) {
      const k = candidates.find((c) => c.kind === opts.kind);
      if (k) return k;
    }
    if (candidates[0]) return candidates[0];
  }
  return undefined;
}
