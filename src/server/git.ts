import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type {
  GitBranchInfo,
  GitCommitDetail,
  GitCommitFileChange,
  GitCommitRef,
  GitCommitSummary,
  GitRepoOverview,
  GitWorkingChange,
  RunnableTarget,
  WorktreeInfo,
} from '../shared/types.js';
import { execCommandAsync, getEnhancedEnv, IS_WINDOWS } from './env.js';
import { discoverWorktrees, getGitRepoRoot, resolveEffectiveTargetPath } from './projects.js';

const FIELD_SEP = '\x1f';
const RECORD_SEP = '\x1e';
const MAX_DIFF_BYTES = 180 * 1024;
const MAX_DIFF_LINES = 2400;

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function pathsEqual(a: string, b: string): boolean {
  const ca = canonicalPath(a).replace(/[\\/]+$/, '');
  const cb = canonicalPath(b).replace(/[\\/]+$/, '');
  return IS_WINDOWS ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

async function runGit(
  cwd: string,
  args: string[],
  timeout = 8000,
  maxBuffer = 8 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  return execCommandAsync('git', ['-C', cwd, ...args], {
    timeout,
    maxBuffer,
    env: getEnhancedEnv({
      GIT_TERMINAL_PROMPT: '0',
    }),
  });
}

function extractGitError(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  const raw = (e?.stderr || e?.stdout || e?.message || 'Git 命令执行失败').trim();
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(0, 4).join(' · ') || 'Git 命令执行失败';
}

function parseTrackCounts(track: string): { ahead: number; behind: number } {
  let ahead = 0;
  let behind = 0;
  const aMatch = track.match(/ahead\s+(\d+)/i);
  const bMatch = track.match(/behind\s+(\d+)/i);
  if (aMatch) ahead = Number(aMatch[1]) || 0;
  if (bMatch) behind = Number(bMatch[1]) || 0;
  return { ahead, behind };
}

function parseStatusLabel(
  indexStatus: string,
  workTreeStatus: string,
): { statusLabel: GitWorkingChange['statusLabel']; staged: boolean } {
  const pair = `${indexStatus}${workTreeStatus}`;
  if (pair === '??') return { statusLabel: 'untracked', staged: false };
  if (
    pair === 'UU' ||
    pair === 'AA' ||
    pair === 'DD' ||
    indexStatus === 'U' ||
    workTreeStatus === 'U'
  ) {
    return { statusLabel: 'conflict', staged: false };
  }
  const staged = indexStatus !== ' ' && indexStatus !== '?';
  const primary = workTreeStatus !== ' ' && workTreeStatus !== '?' ? workTreeStatus : indexStatus;
  if (primary === 'A') return { statusLabel: 'added', staged };
  if (primary === 'D') return { statusLabel: 'deleted', staged };
  if (primary === 'R') return { statusLabel: 'renamed', staged };
  if (primary === 'C') return { statusLabel: 'copied', staged };
  return { statusLabel: 'modified', staged };
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7' && i + 3 < inner.length) {
          const oct = inner.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(parseInt(oct, 8));
            i += 3;
            continue;
          }
        }
        const map: Record<string, number> = {
          n: 10,
          r: 13,
          t: 9,
          '"': 34,
          '\\': 92,
        };
        if (next in map) {
          bytes.push(map[next]);
          i += 1;
          continue;
        }
      }
      const chunk = Buffer.from(inner[i], 'utf-8');
      for (const b of chunk) bytes.push(b);
    }
    return Buffer.from(bytes).toString('utf-8');
  }
  return trimmed;
}

export function parsePorcelainStatus(stdout: string): {
  changes: GitWorkingChange[];
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
} {
  const lines = stdout.split(/\r?\n/).filter((l) => l.length >= 3);
  const changes: GitWorkingChange[] = [];
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;

  for (const line of lines) {
    const x = line[0];
    const y = line[1];
    const rawPath = line.slice(3);
    if (x === '?' && y === '?') {
      untrackedCount++;
    } else {
      if (x !== ' ' && x !== '?') stagedCount++;
      if (y !== ' ' && y !== '?') unstagedCount++;
    }

    if (changes.length < 250) {
      let path = rawPath;
      let origPath: string | undefined;
      if ((x === 'R' || y === 'R' || x === 'C' || y === 'C') && rawPath.includes(' -> ')) {
        const parts = rawPath.split(' -> ');
        origPath = unquoteGitPath(parts[0]);
        path = unquoteGitPath(parts.slice(1).join(' -> '));
      } else {
        path = unquoteGitPath(rawPath);
      }
      const { statusLabel, staged } = parseStatusLabel(x, y);
      changes.push({
        path,
        origPath,
        indexStatus: x,
        workTreeStatus: y,
        statusLabel,
        staged,
      });
    }
  }

  return {
    changes,
    dirtyCount: lines.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
  };
}

function parseDecorations(raw: string): GitCommitRef[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const refs: GitCommitRef[] = [];
  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith('HEAD -> ')) {
      refs.push({ label: token.slice('HEAD -> '.length).trim(), kind: 'head' });
    } else if (token === 'HEAD') {
      refs.push({ label: 'HEAD', kind: 'head' });
    } else if (token.startsWith('tag: ')) {
      refs.push({ label: token.slice('tag: '.length).trim(), kind: 'tag' });
    } else if (token.includes('/')) {
      // Skip origin/HEAD symbolic pointer noise
      if (token.endsWith('/HEAD')) continue;
      refs.push({ label: token, kind: 'remote' });
    } else {
      refs.push({ label: token, kind: 'local' });
    }
  }
  return refs;
}

export function parseCommitSummaryRecords(stdout: string): GitCommitSummary[] {
  const records = stdout.split(RECORD_SEP);
  const out: GitCommitSummary[] = [];
  for (const rec of records) {
    const cleaned = rec.replace(/^\r?\n/, '').trimEnd();
    if (!cleaned) continue;
    const cols = cleaned.split(FIELD_SEP);
    if (cols.length < 9) continue;
    const [sha, shortSha, parentsRaw, authorName, authorEmail, dateIso, relativeDate, decRaw, subject] = cols;
    if (!sha) continue;
    out.push({
      sha: sha.trim(),
      shortSha: (shortSha || sha.slice(0, 7)).trim(),
      parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
      authorName: authorName || 'Unknown',
      authorEmail: authorEmail || '',
      dateIso: dateIso || '',
      relativeDate: relativeDate || '',
      subject: subject || '(no message)',
      refs: parseDecorations(decRaw || ''),
    });
  }
  return out;
}

async function getDirtyCountFast(wtPath: string): Promise<number | undefined> {
  try {
    const { stdout } = await runGit(wtPath, ['status', '--porcelain', '--untracked-files=normal'], 1500);
    return stdout.split(/\r?\n/).filter((l) => l.length >= 3).length;
  } catch {
    return undefined;
  }
}

async function detectDefaultRemoteBranch(
  cwd: string,
  remoteBranches: GitBranchInfo[],
  localBranches: GitBranchInfo[],
): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], 1500);
    const ref = stdout.trim();
    if (ref) return ref;
  } catch {
    // fallback below
  }
  for (const candidate of ['origin/main', 'origin/master', 'origin/develop']) {
    if (remoteBranches.some((b) => b.name === candidate)) return candidate;
  }
  if (remoteBranches[0]) return remoteBranches[0].name;
  for (const candidate of ['main', 'master']) {
    if (localBranches.some((b) => b.name === candidate)) return candidate;
  }
  return undefined;
}

export async function resolveGitWorktreeRoot(
  target: RunnableTarget,
  worktreePath?: string,
): Promise<string | undefined> {
  const effectivePath = resolveEffectiveTargetPath(target, worktreePath);
  return getGitRepoRoot(effectivePath);
}

export async function getGitRepoOverview(
  target: RunnableTarget,
  worktreePath?: string,
): Promise<GitRepoOverview> {
  const effectivePath = resolveEffectiveTargetPath(target, worktreePath);
  const activeRepoRoot = await getGitRepoRoot(effectivePath);
  if (!activeRepoRoot) {
    return {
      isGitRepo: false,
      repoRoot: '',
      mainRepoRoot: '',
      repoName: target.projectName,
      worktreePath: effectivePath,
      currentBranch: '',
      isDetached: false,
      headSha: '',
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      changes: [],
      worktrees: [],
      localBranches: [],
      remoteBranches: [],
    };
  }

  // Always map worktrees relative to the canonical target so `isDefaultForTarget` stays consistent
  const wtDiscovery = await discoverWorktrees(target.targetPath, target.kind);
  const rawWorktrees: WorktreeInfo[] =
    wtDiscovery.worktrees.length > 0
      ? wtDiscovery.worktrees
      : (await discoverWorktrees(activeRepoRoot, target.kind)).worktrees;

  const mainWt = rawWorktrees.find((w) => w.isMain) || rawWorktrees[0];
  const mainRepoRoot = mainWt?.path || activeRepoRoot;
  const repoName = basename(mainRepoRoot) || target.projectName;

  // Fetch status, refs, HEAD info, and per-worktree dirty counts in parallel
  const [statusRes, refsRes, headShaRes, headBranchRes, worktreesWithDirty] = await Promise.all([
    runGit(activeRepoRoot, ['status', '--porcelain=v1', '-uall'], 4000).catch(() => ({
      stdout: '',
      stderr: '',
    })),
    runGit(
      activeRepoRoot,
      [
        'for-each-ref',
        '--sort=-committerdate',
        `--format=%(refname)${FIELD_SEP}%(refname:short)${FIELD_SEP}%(objectname:short=7)${FIELD_SEP}%(HEAD)${FIELD_SEP}%(upstream:short)${FIELD_SEP}%(upstream:track)${FIELD_SEP}%(committerdate:iso-strict)${FIELD_SEP}%(committerdate:relative)${FIELD_SEP}%(authorname)${FIELD_SEP}%(contents:subject)${RECORD_SEP}`,
        'refs/heads',
        'refs/remotes',
      ],
      4000,
    ).catch(() => ({ stdout: '', stderr: '' })),
    runGit(activeRepoRoot, ['rev-parse', '--short=7', 'HEAD'], 2000).catch(() => ({
      stdout: '',
      stderr: '',
    })),
    runGit(activeRepoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 2000)
      .then((r) => ({ branch: r.stdout.trim(), detached: false }))
      .catch(() => ({ branch: '', detached: true })),
    Promise.all(
      rawWorktrees.map(async (wt, idx) => {
        if (!wt.exists || wt.prunable || idx >= 24) return wt;
        const dirtyCount = await getDirtyCountFast(wt.path);
        return { ...wt, dirtyCount };
      }),
    ),
  ]);

  const statusParsed = parsePorcelainStatus(statusRes.stdout);
  const headSha = headShaRes.stdout.trim();
  const isDetached = headBranchRes.detached && Boolean(headSha);
  const currentBranch = headBranchRes.branch || (headSha ? `detached@${headSha}` : 'HEAD');

  // Map branch name -> worktree (to detect branches checked out in other worktrees)
  const branchToWorktree = new Map<string, WorktreeInfo>();
  for (const wt of worktreesWithDirty) {
    if (!wt.isDetached && wt.branch && wt.exists && !wt.prunable) {
      branchToWorktree.set(wt.branch, wt);
    }
  }

  const localBranches: GitBranchInfo[] = [];
  const remoteBranches: GitBranchInfo[] = [];

  for (const rec of refsRes.stdout.split(RECORD_SEP)) {
    const cleaned = rec.replace(/^\r?\n/, '').trimEnd();
    if (!cleaned) continue;
    const cols = cleaned.split(FIELD_SEP);
    if (cols.length < 10) continue;
    const [refname, shortRef, objSha, headMarker, upstream, track, dateIso, relDate, authorName, subject] = cols;
    if (!refname || !shortRef) continue;

    if (refname.startsWith('refs/heads/')) {
      const { ahead, behind } = parseTrackCounts(track || '');
      const ownerWt = branchToWorktree.get(shortRef);
      const isCurrent = headMarker.trim() === '*' || (!isDetached && shortRef === currentBranch);
      localBranches.push({
        name: shortRef,
        shortName: shortRef,
        isRemote: false,
        isCurrent,
        headSha: objSha.trim(),
        authorName: authorName || undefined,
        subject: subject || undefined,
        committerDateIso: dateIso || undefined,
        committerRelative: relDate || undefined,
        upstream: upstream || undefined,
        ahead,
        behind,
        checkedOutWorktreePath: ownerWt?.path,
        checkedOutWorktreeName: ownerWt ? (ownerWt.isMain ? '主工作树' : ownerWt.folderName) : undefined,
      });
    } else if (refname.startsWith('refs/remotes/')) {
      if (shortRef.endsWith('/HEAD') || refname.endsWith('/HEAD')) continue;
      const slashIdx = shortRef.indexOf('/');
      const remote = slashIdx > 0 ? shortRef.slice(0, slashIdx) : 'origin';
      const shortName = slashIdx > 0 ? shortRef.slice(slashIdx + 1) : shortRef;
      remoteBranches.push({
        name: shortRef,
        shortName,
        remote,
        isRemote: true,
        isCurrent: false,
        headSha: objSha.trim(),
        authorName: authorName || undefined,
        subject: subject || undefined,
        committerDateIso: dateIso || undefined,
        committerRelative: relDate || undefined,
      });
    }
  }

  // Sort current branch to the top of localBranches
  localBranches.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return (b.committerDateIso || '').localeCompare(a.committerDateIso || '');
  });

  const currentLocal = localBranches.find((b) => b.isCurrent);
  const defaultRemoteBranch = await detectDefaultRemoteBranch(
    activeRepoRoot,
    remoteBranches,
    localBranches,
  );

  // Sync active worktree dirty count accurately with parsed status
  const syncedWorktrees = worktreesWithDirty.map((wt) =>
    pathsEqual(wt.path, activeRepoRoot)
      ? { ...wt, dirtyCount: statusParsed.dirtyCount, branch: currentBranch, head: headSha || wt.head }
      : wt,
  );

  return {
    isGitRepo: true,
    repoRoot: activeRepoRoot,
    mainRepoRoot,
    repoName,
    worktreePath: activeRepoRoot,
    currentBranch,
    isDetached,
    headSha,
    defaultRemoteBranch,
    ahead: currentLocal?.ahead || 0,
    behind: currentLocal?.behind || 0,
    upstream: currentLocal?.upstream,
    dirtyCount: statusParsed.dirtyCount,
    stagedCount: statusParsed.stagedCount,
    unstagedCount: statusParsed.unstagedCount,
    untrackedCount: statusParsed.untrackedCount,
    changes: statusParsed.changes,
    worktrees: syncedWorktrees,
    localBranches,
    remoteBranches,
  };
}

export async function validateBranchName(cwd: string, branchName: string): Promise<boolean> {
  const trimmed = branchName.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  try {
    await runGit(cwd, ['check-ref-format', '--branch', trimmed], 2000);
    return true;
  } catch {
    return false;
  }
}

function slugifyFolderSuffix(name: string): string {
  return name
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export async function createGitWorktree(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  baseRef?: string;
  branchName: string;
  folderName?: string;
}): Promise<{
  ok: boolean;
  message: string;
  createdWorktreePath?: string;
  branchName?: string;
}> {
  const overview = await getGitRepoOverview(opts.target, opts.worktreePath);
  if (!overview.isGitRepo) {
    return { ok: false, message: '当前目录不是 Git 仓库' };
  }

  const branchName = opts.branchName.trim();
  if (!branchName) {
    return { ok: false, message: '请输入新工作树的分支名称' };
  }
  const valid = await validateBranchName(overview.mainRepoRoot, branchName);
  if (!valid) {
    return { ok: false, message: `分支名不合法：${branchName}` };
  }

  // Check if branch already exists locally
  const existingLocal = overview.localBranches.find((b) => b.name === branchName);
  if (existingLocal?.checkedOutWorktreePath) {
    return {
      ok: false,
      message: `分支 "${branchName}" 已在工作树「${existingLocal.checkedOutWorktreeName}」中检出，无法重复创建`,
    };
  }

  const baseSuffix = slugifyFolderSuffix(opts.folderName?.trim() || branchName) || 'worktree';
  const defaultFolder = opts.folderName?.trim()
    ? slugifyFolderSuffix(opts.folderName.trim())
    : `${overview.repoName}-${baseSuffix}`;
  const parentDir = dirname(overview.mainRepoRoot);

  let targetDir = join(parentDir, defaultFolder);
  if (existsSync(targetDir)) {
    let seq = 2;
    while (existsSync(join(parentDir, `${defaultFolder}-${seq}`)) && seq < 50) {
      seq++;
    }
    targetDir = join(parentDir, `${defaultFolder}-${seq}`);
  }

  try {
    if (existingLocal && !opts.baseRef) {
      await runGit(overview.mainRepoRoot, ['worktree', 'add', targetDir, branchName], 15000);
    } else if (existingLocal) {
      return {
        ok: false,
        message: `本地分支 "${branchName}" 已存在，请更换分支名或直接检出该分支`,
      };
    } else {
      const baseRef = opts.baseRef?.trim() || overview.defaultRemoteBranch || overview.currentBranch || 'HEAD';
      await runGit(
        overview.mainRepoRoot,
        ['worktree', 'add', '-b', branchName, targetDir, baseRef],
        15000,
      );
    }
    const resolvedDir = canonicalPath(targetDir);
    return {
      ok: true,
      message: `已创建工作树 ${basename(resolvedDir)}（分支 ${branchName}）`,
      createdWorktreePath: resolvedDir,
      branchName,
    };
  } catch (err) {
    return {
      ok: false,
      message: `创建工作树失败：${extractGitError(err)}`,
    };
  }
}

export async function removeGitWorktree(opts: {
  target: RunnableTarget;
  worktreePath: string;
  force?: boolean;
}): Promise<{
  ok: boolean;
  message: string;
  needsForce?: boolean;
}> {
  const overview = await getGitRepoOverview(opts.target);
  if (!overview.isGitRepo) {
    return { ok: false, message: '当前目录不是 Git 仓库' };
  }
  const found = overview.worktrees.find((w) => pathsEqual(w.path, opts.worktreePath));
  if (!found) {
    return { ok: false, message: '未找到目标工作树记录' };
  }
  if (found.isMain) {
    return { ok: false, message: '主工作树不能移除' };
  }

  try {
    const args = ['worktree', 'remove'];
    if (opts.force) args.push('--force');
    args.push(found.path);
    await runGit(overview.mainRepoRoot, args, 15000);
    return {
      ok: true,
      message: `已移除工作树 ${found.folderName}`,
    };
  } catch (err) {
    const reason = extractGitError(err);
    const needsForce =
      !opts.force &&
      /contains modified or untracked files|--force|dirty/i.test(reason);
    return {
      ok: false,
      needsForce,
      message: needsForce
        ? `工作树「${found.folderName}」存在未提交修改，如需删除请确认强制移除`
        : `移除工作树失败：${reason}`,
    };
  }
}

export async function switchGitBranch(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  branch: string;
  isRemote?: boolean;
  createNew?: boolean;
  baseRef?: string;
}): Promise<{
  ok: boolean;
  message: string;
  branch?: string;
  occupiedByWorktreePath?: string;
  occupiedByWorktreeName?: string;
}> {
  const overview = await getGitRepoOverview(opts.target, opts.worktreePath);
  if (!overview.isGitRepo) {
    return { ok: false, message: '当前目录不是 Git 仓库' };
  }

  const branch = opts.branch.trim();
  if (!branch) {
    return { ok: false, message: '请指定要切换的分支名' };
  }

  const cwd = overview.worktreePath;
  const canonCwd = canonicalPath(cwd);

  if (opts.createNew) {
    const valid = await validateBranchName(cwd, branch);
    if (!valid) {
      return { ok: false, message: `分支名不合法：${branch}` };
    }
    if (overview.localBranches.some((b) => b.name === branch)) {
      return { ok: false, message: `本地分支 "${branch}" 已存在` };
    }
    try {
      const args = ['switch', '-c', branch];
      if (opts.baseRef?.trim()) args.push(opts.baseRef.trim());
      await runGit(cwd, args, 10000);
      return {
        ok: true,
        message: `已创建并切换到分支 ${branch}`,
        branch,
      };
    } catch (err) {
      return { ok: false, message: `创建分支失败：${extractGitError(err)}` };
    }
  }

  if (opts.isRemote) {
    const slashIdx = branch.indexOf('/');
    const localName = slashIdx > 0 ? branch.slice(slashIdx + 1) : branch;
    const existingLocal = overview.localBranches.find((b) => b.name === localName);
    if (existingLocal) {
      if (
        existingLocal.checkedOutWorktreePath &&
        !pathsEqual(existingLocal.checkedOutWorktreePath, canonCwd)
      ) {
        return {
          ok: false,
          occupiedByWorktreePath: existingLocal.checkedOutWorktreePath,
          occupiedByWorktreeName: existingLocal.checkedOutWorktreeName,
          message: `本地分支 "${localName}" 已在工作树「${existingLocal.checkedOutWorktreeName}」检出`,
        };
      }
      try {
        await runGit(cwd, ['switch', localName], 10000);
        return { ok: true, message: `已切换到本地分支 ${localName}`, branch: localName };
      } catch (err) {
        return { ok: false, message: `切换分支失败：${extractGitError(err)}` };
      }
    }

    try {
      await runGit(cwd, ['switch', '--track', '-c', localName, branch], 10000);
      return {
        ok: true,
        message: `已检出远程分支 ${branch} -> ${localName}`,
        branch: localName,
      };
    } catch (err) {
      return { ok: false, message: `检出远程分支失败：${extractGitError(err)}` };
    }
  }

  // Local branch switch
  const existing = overview.localBranches.find((b) => b.name === branch);
  if (
    existing?.checkedOutWorktreePath &&
    !pathsEqual(existing.checkedOutWorktreePath, canonCwd)
  ) {
    return {
      ok: false,
      occupiedByWorktreePath: existing.checkedOutWorktreePath,
      occupiedByWorktreeName: existing.checkedOutWorktreeName,
      message: `分支 "${branch}" 已在工作树「${existing.checkedOutWorktreeName}」中检出`,
    };
  }

  try {
    await runGit(cwd, ['switch', branch], 10000);
    return { ok: true, message: `已切换到分支 ${branch}`, branch };
  } catch (err) {
    return { ok: false, message: `切换分支失败：${extractGitError(err)}` };
  }
}

export async function deleteGitBranch(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  branch: string;
  force?: boolean;
}): Promise<{ ok: boolean; message: string; needsForce?: boolean }> {
  const overview = await getGitRepoOverview(opts.target, opts.worktreePath);
  if (!overview.isGitRepo) {
    return { ok: false, message: '当前目录不是 Git 仓库' };
  }
  const branch = opts.branch.trim();
  const targetBranch = overview.localBranches.find((b) => b.name === branch);
  if (!targetBranch) {
    return { ok: false, message: `未找到本地分支 "${branch}"` };
  }
  if (targetBranch.isCurrent) {
    return { ok: false, message: '不能删除当前正在使用的分支' };
  }
  if (targetBranch.checkedOutWorktreePath) {
    return {
      ok: false,
      message: `分支 "${branch}" 正在工作树「${targetBranch.checkedOutWorktreeName}」中使用，请先切换或移除对应工作树`,
    };
  }
  try {
    await runGit(overview.worktreePath, ['branch', opts.force ? '-D' : '-d', branch], 8000);
    return { ok: true, message: `已删除本地分支 ${branch}` };
  } catch (err) {
    const reason = extractGitError(err);
    const needsForce = !opts.force && /not fully merged/i.test(reason);
    return {
      ok: false,
      needsForce,
      message: needsForce
        ? `分支 "${branch}" 存在尚未合并的提交，如需删除请确认强制删除`
        : `删除分支失败：${reason}`,
    };
  }
}

export async function syncGitBranch(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  action: 'fetch' | 'pull' | 'push';
}): Promise<{ ok: boolean; message: string; output?: string }> {
  const overview = await getGitRepoOverview(opts.target, opts.worktreePath);
  if (!overview.isGitRepo) {
    return { ok: false, message: '当前目录不是 Git 仓库' };
  }
  const cwd = overview.worktreePath;
  try {
    if (opts.action === 'fetch') {
      const { stdout, stderr } = await runGit(cwd, ['fetch', '--all', '--prune'], 25000);
      return {
        ok: true,
        message: '已完成 Fetch（远程分支已刷新）',
        output: `${stdout}\n${stderr}`.trim(),
      };
    }
    if (opts.action === 'pull') {
      if (overview.isDetached) {
        return { ok: false, message: '当前处于 Detached HEAD 状态，请先切换到具体分支再 Pull' };
      }
      const { stdout, stderr } = await runGit(cwd, ['pull', '--ff-only'], 30000);
      const out = `${stdout}\n${stderr}`.trim();
      return {
        ok: true,
        message: /Already up to date/i.test(out) ? '当前分支已是最新' : `已拉取更新 (${overview.currentBranch})`,
        output: out,
      };
    }
    // push
    if (overview.isDetached) {
      return { ok: false, message: '当前处于 Detached HEAD 状态，无法 Push' };
    }
    const args = overview.upstream
      ? ['push']
      : ['push', '-u', 'origin', overview.currentBranch];
    const { stdout, stderr } = await runGit(cwd, args, 30000);
    const out = `${stdout}\n${stderr}`.trim();
    return {
      ok: true,
      message: /Everything up-to-date/i.test(out)
        ? '远程已是最新，无需推送'
        : `已推送分支 ${overview.currentBranch}`,
      output: out,
    };
  } catch (err) {
    return {
      ok: false,
      message: `${opts.action.toUpperCase()} 失败：${extractGitError(err)}`,
    };
  }
}

export async function getGitCommitHistory(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  scope?: string; // 'current' | 'all' | specific branch name
  search?: string;
  limit?: number;
  skip?: number;
}): Promise<{
  ok: boolean;
  commits: GitCommitSummary[];
  hasMore: boolean;
  scope: string;
  message?: string;
}> {
  const cwd = await resolveGitWorktreeRoot(opts.target, opts.worktreePath);
  if (!cwd) {
    return { ok: false, commits: [], hasMore: false, scope: opts.scope || 'current', message: '不是 Git 仓库' };
  }

  const limit = Math.min(200, Math.max(10, opts.limit ?? 50));
  const skip = Math.max(0, opts.skip ?? 0);
  const scope = (opts.scope || 'current').trim();
  const search = (opts.search || '').trim();

  const scopeArgs: string[] = [];
  if (scope === 'all') {
    scopeArgs.push('--all');
  } else if (scope && scope !== 'current') {
    scopeArgs.push(scope);
  }

  const format = `%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%ar${FIELD_SEP}%D${FIELD_SEP}%s${RECORD_SEP}`;

  try {
    if (!search) {
      const { stdout } = await runGit(
        cwd,
        [
          'log',
          ...scopeArgs,
          `--max-count=${limit + 1}`,
          `--skip=${skip}`,
          '--date=iso-strict',
          `--format=${format}`,
        ],
        8000,
      );
      const parsed = parseCommitSummaryRecords(stdout);
      const hasMore = parsed.length > limit;
      return {
        ok: true,
        commits: hasMore ? parsed.slice(0, limit) : parsed,
        hasMore,
        scope,
      };
    }

    // Multi-field search (message / author / SHA / ref) across recent 600 commits
    const needle = search.toLowerCase();
    const { stdout } = await runGit(
      cwd,
      ['log', ...scopeArgs, '--max-count=600', '--date=iso-strict', `--format=${format}`],
      8000,
    );
    let matched = parseCommitSummaryRecords(stdout).filter(
      (c) =>
        c.subject.toLowerCase().includes(needle) ||
        c.authorName.toLowerCase().includes(needle) ||
        c.authorEmail.toLowerCase().includes(needle) ||
        c.sha.toLowerCase().startsWith(needle) ||
        c.shortSha.toLowerCase().includes(needle) ||
        c.refs.some((r) => r.label.toLowerCase().includes(needle)),
    );

    // Fallback: if search looks like a commit hash not in recent 600, look it up directly
    if (matched.length === 0 && /^[0-9a-f]{4,40}$/i.test(search)) {
      try {
        const direct = await runGit(
          cwd,
          ['log', '-n', '1', '--date=iso-strict', `--format=${format}`, search],
          3000,
        );
        matched = parseCommitSummaryRecords(direct.stdout);
      } catch {
        // ignore invalid hash
      }
    }

    const sliced = matched.slice(skip, skip + limit + 1);
    const hasMore = sliced.length > limit;
    return {
      ok: true,
      commits: hasMore ? sliced.slice(0, limit) : sliced,
      hasMore,
      scope,
    };
  } catch (err) {
    const msg = extractGitError(err);
    // Unborn repository with no commits yet
    if (/does not have any commits yet|unknown revision/i.test(msg)) {
      return { ok: true, commits: [], hasMore: false, scope, message: '仓库尚无提交记录' };
    }
    return { ok: false, commits: [], hasMore: false, scope, message: msg };
  }
}

function truncateDiff(raw: string): { diff: string; truncated: boolean } {
  if (!raw) return { diff: '', truncated: false };
  let text = raw;
  let truncated = false;
  if (Buffer.byteLength(text, 'utf-8') > MAX_DIFF_BYTES) {
    text = text.slice(0, MAX_DIFF_BYTES);
    truncated = true;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_DIFF_LINES) {
    text = lines.slice(0, MAX_DIFF_LINES).join('\n');
    truncated = true;
  }
  return { diff: text, truncated };
}

export async function getGitCommitDetail(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  sha: string;
  filePath?: string;
}): Promise<{ ok: boolean; detail?: GitCommitDetail; message?: string }> {
  const cwd = await resolveGitWorktreeRoot(opts.target, opts.worktreePath);
  if (!cwd) {
    return { ok: false, message: '不是 Git 仓库' };
  }
  const sha = opts.sha.trim();
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) {
    return { ok: false, message: `无效的 Commit SHA: ${sha}` };
  }

  const metaFmt = `%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%ar${FIELD_SEP}%D${FIELD_SEP}%s${FIELD_SEP}%b`;

  try {
    const patchArgs = ['show', '--first-parent', '--format=', '--patch', '--no-color', '-M', '-U3', sha];
    if (opts.filePath) {
      patchArgs.push('--', opts.filePath);
    }

    const [metaRes, nameStatusRes, numstatRes, patchRes] = await Promise.all([
      runGit(cwd, ['show', '--no-patch', '--date=iso-strict', `--format=${metaFmt}`, sha], 6000),
      runGit(cwd, ['show', '--first-parent', '--format=', '--name-status', '-M', sha], 6000),
      runGit(cwd, ['show', '--first-parent', '--format=', '--numstat', '-M', sha], 6000),
      runGit(cwd, patchArgs, 10000, 12 * 1024 * 1024).catch((err) => {
        const e = err as { stdout?: string };
        if (typeof e?.stdout === 'string' && e.stdout.length > 0) {
          return { stdout: e.stdout, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }),
    ]);

    const cols = metaRes.stdout.split(FIELD_SEP);
    if (cols.length < 9) {
      return { ok: false, message: '解析提交详情失败' };
    }
    const [fullSha, shortSha, parentsRaw, authorName, authorEmail, dateIso, relativeDate, decRaw, subject, ...bodyRest] =
      cols;
    const body = bodyRest.join(FIELD_SEP).trim();

    // Parse numstat map
    const statMap = new Map<string, { additions?: number; deletions?: number; isBinary?: boolean }>();
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const [addStr, delStr, ...pathParts] = parts;
      const rawFile = pathParts.join('\t');
      const isBinary = addStr === '-' || delStr === '-';
      const stat = {
        additions: isBinary ? undefined : Number(addStr) || 0,
        deletions: isBinary ? undefined : Number(delStr) || 0,
        isBinary,
      };
      statMap.set(rawFile, stat);
      // Also normalize rename format `a/{old => new}/b` or `old => new`
      if (rawFile.includes(' => ')) {
        const normalized = rawFile.replace(/\{[^}]*=>\s*([^}]*)\}/g, '$1').replace(/^.*=>\s*/, '');
        statMap.set(normalized, stat);
      }
    }

    const files: GitCommitFileChange[] = [];
    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const rawCode = parts[0].trim();
      const statusChar = (rawCode[0] || 'M') as GitCommitFileChange['status'];
      let oldPath: string | undefined;
      let filePath: string;
      if ((statusChar === 'R' || statusChar === 'C') && parts.length >= 3) {
        oldPath = unquoteGitPath(parts[1]);
        filePath = unquoteGitPath(parts[2]);
      } else {
        filePath = unquoteGitPath(parts[1]);
      }
      const st = statMap.get(filePath) || (oldPath ? statMap.get(`${oldPath} => ${filePath}`) : undefined);
      if (st?.additions) totalAdditions += st.additions;
      if (st?.deletions) totalDeletions += st.deletions;
      files.push({
        path: filePath,
        oldPath,
        status: ['A', 'M', 'D', 'R', 'C', 'T', 'U'].includes(statusChar) ? statusChar : 'M',
        additions: st?.additions,
        deletions: st?.deletions,
        isBinary: st?.isBinary,
      });
    }

    const { diff, truncated } = truncateDiff(patchRes.stdout);

    return {
      ok: true,
      detail: {
        sha: fullSha.trim(),
        shortSha: (shortSha || fullSha.slice(0, 7)).trim(),
        parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
        authorName: authorName || 'Unknown',
        authorEmail: authorEmail || '',
        dateIso: dateIso || '',
        relativeDate: relativeDate || '',
        subject: subject || '(no message)',
        refs: parseDecorations(decRaw || ''),
        body,
        files,
        totalAdditions,
        totalDeletions,
        diff,
        diffTruncated: truncated,
      },
    };
  } catch (err) {
    return { ok: false, message: `读取提交详情失败：${extractGitError(err)}` };
  }
}

export async function getGitWorkingDiff(opts: {
  target: RunnableTarget;
  worktreePath?: string;
  filePath?: string;
  staged?: boolean;
  untracked?: boolean;
}): Promise<{ ok: boolean; diff: string; truncated: boolean; message?: string }> {
  const cwd = await resolveGitWorktreeRoot(opts.target, opts.worktreePath);
  if (!cwd) {
    return { ok: false, diff: '', truncated: false, message: '不是 Git 仓库' };
  }

  try {
    if (opts.untracked && opts.filePath) {
      const normCwd = canonicalPath(cwd);
      const full = resolve(normCwd, opts.filePath);
      const relCheck = relative(normCwd, full);
      if (relCheck.startsWith('..') || isAbsolute(relCheck) || !existsSync(full)) {
        return { ok: false, diff: '', truncated: false, message: '文件不存在' };
      }
      const buf = readFileSync(full);
      // Basic binary check
      if (buf.subarray(0, 2048).includes(0)) {
        return {
          ok: true,
          diff: `diff --git a/${opts.filePath} b/${opts.filePath}\nnew file (binary content, ${buf.length} bytes)`,
          truncated: false,
        };
      }
      const lines = buf.toString('utf-8').split(/\r?\n/);
      const truncated = lines.length > 400;
      const shown = lines.slice(0, 400);
      const header = [
        `diff --git a/${opts.filePath} b/${opts.filePath}`,
        'new file',
        `--- /dev/null`,
        `+++ b/${opts.filePath}`,
        `@@ -0,0 +1,${shown.length} @@`,
        ...shown.map((l) => `+${l}`),
      ].join('\n');
      return { ok: true, diff: header, truncated };
    }

    const args = ['diff', '--no-color', '-U3'];
    if (opts.staged) args.push('--cached');
    if (opts.filePath) args.push('--', opts.filePath);
    const { stdout } = await runGit(cwd, args, 8000, 12 * 1024 * 1024);
    const { diff, truncated } = truncateDiff(stdout);
    return { ok: true, diff, truncated };
  } catch (err) {
    return { ok: false, diff: '', truncated: false, message: extractGitError(err) };
  }
}
