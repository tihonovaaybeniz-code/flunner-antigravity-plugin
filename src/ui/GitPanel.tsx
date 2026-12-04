import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  GitBranchInfo,
  GitCommitDetail,
  GitCommitSummary,
  GitRepoOverview,
  GitWorkingChange,
  RunnableTarget,
  SessionSummary,
  WorktreeInfo,
} from '../shared/types';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconCopy,
  IconFileDiff,
  IconFolder,
  IconGitBranch,
  IconGitCommit,
  IconHistory,
  IconPaperclip,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconWorktree,
} from './icons';
import type { PendingContextItem } from './errorContext';

type GitSubView = 'history' | 'branches' | 'changes';

export interface GitPanelProps {
  hostPlatform?: string;
  selectedTarget?: RunnableTarget;
  selectedWorktreePath: string;
  activeWorktree?: WorktreeInfo;
  gitOverview: GitRepoOverview | null;
  gitError?: string;
  loadingOverview: boolean;
  sessions: SessionSummary[];
  busy: boolean;
  canMessage: boolean;
  canUpdateContext: boolean;
  addedContextIds: Set<string>;
  callTool: <T>(name: string, args?: Record<string, unknown>) => Promise<T | null>;
  onRefreshOverview: () => Promise<void>;
  onSelectWorktree: (wt: WorktreeInfo) => void;
  onCreateWorktree: (opts: { baseRef?: string; branchName: string }) => Promise<boolean>;
  onRemoveWorktree: (wt: WorktreeInfo, force?: boolean) => Promise<{ ok: boolean; needsForce?: boolean }>;
  onPruneWorktrees: () => Promise<void>;
  onOpenWorktreeInFinder: (wt: WorktreeInfo) => void;
  onSwitchBranch: (opts: {
    branch: string;
    isRemote?: boolean;
    createNew?: boolean;
    baseRef?: string;
  }) => Promise<boolean>;
  onDeleteBranch: (branch: string, force?: boolean) => Promise<{ ok: boolean; needsForce?: boolean }>;
  onSync: (action: 'fetch' | 'pull' | 'push') => Promise<void>;
  onCopyText: (text: string, label: string) => void;
  onAddToConversation: (item: PendingContextItem) => void;
  onSendToAi: (promptText: string, label: string) => void;
}

function shortenPath(full: string): string {
  return full
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^\/home\/[^/]+/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
}

function formatFullDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderHighlighted(text: string, query: string): React.ReactNode {
  if (!query.trim()) return text;
  const q = query.trim().toLowerCase();
  const lower = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let idx = 0;
  let pos = lower.indexOf(q, idx);
  let key = 0;
  while (pos !== -1) {
    if (pos > idx) parts.push(text.slice(idx, pos));
    parts.push(
      <mark key={key++} className="hl">
        {text.slice(pos, pos + q.length)}
      </mark>,
    );
    idx = pos + q.length;
    pos = lower.indexOf(q, idx);
  }
  if (idx < text.length) parts.push(text.slice(idx));
  return parts;
}

function DiffViewer({ diff, truncated }: { diff: string; truncated?: boolean }) {
  const lines = useMemo(() => (diff ? diff.split('\n') : []), [diff]);

  if (!diff.trim()) {
    return (
      <div className="empty-state" style={{ padding: 24 }}>
        <span>暂无可预览的代码差异（可能是空提交、权限变更或二进制文件）</span>
      </div>
    );
  }

  return (
    <div className="git-diff-wrap">
      {truncated && (
        <div className="git-diff-trunc-banner">
          Diff 内容较长已自动截断；可点击上方变更文件列表中的单个文件查看完整差异。
        </div>
      )}
      <div className="git-diff-lines">
        {lines.map((line, i) => {
          let cls = 'diff-ctx';
          if (line.startsWith('diff --git ')) cls = 'diff-file';
          else if (line.startsWith('@@')) cls = 'diff-hunk';
          else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file') || line.startsWith('rename ')) {
            cls = 'diff-meta';
          } else if (line.startsWith('+')) cls = 'diff-add';
          else if (line.startsWith('-')) cls = 'diff-del';

          return (
            <div key={i} className={`git-diff-line ${cls}`}>
              <span className="git-diff-ln">{i + 1}</span>
              <span className="git-diff-code">{line || ' '}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const CHANGE_BADGE: Record<GitWorkingChange['statusLabel'], { code: string; cls: string }> = {
  modified: { code: 'M', cls: 'st-M' },
  added: { code: 'A', cls: 'st-A' },
  deleted: { code: 'D', cls: 'st-D' },
  renamed: { code: 'R', cls: 'st-R' },
  copied: { code: 'C', cls: 'st-R' },
  untracked: { code: 'U', cls: 'st-A' },
  conflict: { code: '!', cls: 'st-D' },
};

export function GitPanel({
  hostPlatform = 'darwin',
  selectedTarget,
  selectedWorktreePath,
  activeWorktree,
  gitOverview,
  gitError,
  loadingOverview,
  sessions,
  busy,
  canMessage,
  canUpdateContext,
  addedContextIds,
  callTool,
  onRefreshOverview,
  onSelectWorktree,
  onCreateWorktree,
  onRemoveWorktree,
  onPruneWorktrees,
  onOpenWorktreeInFinder,
  onSwitchBranch,
  onDeleteBranch,
  onSync,
  onCopyText,
  onAddToConversation,
  onSendToAi,
}: GitPanelProps) {
  const fileManagerLabel =
    hostPlatform === 'darwin' ? 'Finder' : hostPlatform === 'win32' ? '资源管理器' : '文件管理器';
  const [subView, setSubView] = useState<GitSubView>('history');

  // History state
  const [historyScope, setHistoryScope] = useState<string>('current');
  const [historySearch, setHistorySearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  // Selected commit detail state
  const [selectedSha, setSelectedSha] = useState('');
  const [selectedCommitFile, setSelectedCommitFile] = useState<string>('');
  const [commitDetail, setCommitDetail] = useState<GitCommitDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Branch & worktree management state
  const [branchFilter, setBranchFilter] = useState('');
  const [branchTab, setBranchTab] = useState<'local' | 'remote'>('local');
  const [showNewWtForm, setShowNewWtForm] = useState(false);
  const [newWtBaseRef, setNewWtBaseRef] = useState('');
  const [newWtBranchName, setNewWtBranchName] = useState('');
  const [showNewBranchForm, setShowNewBranchForm] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [newBranchBaseRef, setNewBranchBaseRef] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [confirmRemoveWt, setConfirmRemoveWt] = useState<string | null>(null);
  const [forceRemoveWt, setForceRemoveWt] = useState<string | null>(null);
  const [confirmDeleteBr, setConfirmDeleteBr] = useState<string | null>(null);
  const [forceDeleteBr, setForceDeleteBr] = useState<string | null>(null);

  // Working changes diff state
  const [selectedChange, setSelectedChange] = useState<GitWorkingChange | null>(null);
  const [workingDiff, setWorkingDiff] = useState('');
  const [workingDiffTruncated, setWorkingDiffTruncated] = useState(false);
  const [loadingWorkingDiff, setLoadingWorkingDiff] = useState(false);

  const historyReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);

  // Debounce history search input
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(historySearch.trim()), 220);
    return () => clearTimeout(t);
  }, [historySearch]);

  // Reset scope when project or worktree changes
  useEffect(() => {
    setHistoryScope('current');
    setHistorySearch('');
    setDebouncedSearch('');
    setSelectedSha('');
    setSelectedCommitFile('');
    setCommitDetail(null);
    setSelectedChange(null);
    setWorkingDiff('');
  }, [selectedTarget?.id, selectedWorktreePath]);

  // Keep default baseRef in sync with overview
  useEffect(() => {
    if (!gitOverview?.isGitRepo) return;
    setNewWtBaseRef((prev) => prev || gitOverview.defaultRemoteBranch || gitOverview.currentBranch);
    setNewBranchBaseRef((prev) => prev || gitOverview.currentBranch);
  }, [gitOverview?.defaultRemoteBranch, gitOverview?.currentBranch, gitOverview?.isGitRepo]);

  const loadCommitDetail = useCallback(
    async (sha: string, filePath?: string) => {
      if (!selectedTarget || !sha) return;
      const reqId = ++detailReqIdRef.current;
      setLoadingDetail(true);
      try {
        const res = await callTool<{ ok?: boolean; detail?: GitCommitDetail }>('app_git_commit_detail', {
          targetId: selectedTarget.id,
          worktreePath: selectedWorktreePath || undefined,
          sha,
          filePath: filePath || undefined,
        });
        if (reqId !== detailReqIdRef.current) return;
        if (res?.ok && res.detail) {
          setCommitDetail(res.detail);
        } else {
          setCommitDetail(null);
        }
      } finally {
        if (reqId === detailReqIdRef.current) setLoadingDetail(false);
      }
    },
    [selectedTarget, selectedWorktreePath, callTool],
  );

  const loadHistory = useCallback(
    async (opts?: { append?: boolean; skip?: number }) => {
      if (!selectedTarget || !gitOverview?.isGitRepo) {
        setCommits([]);
        setHasMore(false);
        return;
      }
      const append = Boolean(opts?.append);
      const reqId = ++historyReqIdRef.current;
      if (append) setLoadingMore(true);
      else setLoadingHistory(true);

      try {
        const res = await callTool<{
          ok?: boolean;
          commits?: GitCommitSummary[];
          hasMore?: boolean;
        }>('app_git_history', {
          targetId: selectedTarget.id,
          worktreePath: selectedWorktreePath || undefined,
          scope: historyScope,
          search: debouncedSearch || undefined,
          limit: 50,
          skip: opts?.skip ?? 0,
        });
        if (reqId !== historyReqIdRef.current) return;
        const list = res?.commits || [];
        setHasMore(Boolean(res?.hasMore));
        if (append) {
          setCommits((prev) => [...prev, ...list]);
        } else {
          setCommits(list);
          if (list.length > 0) {
            const firstSha = list[0].sha;
            setSelectedSha(firstSha);
            setSelectedCommitFile('');
            void loadCommitDetail(firstSha);
          } else {
            setSelectedSha('');
            setSelectedCommitFile('');
            setCommitDetail(null);
          }
        }
      } finally {
        if (reqId === historyReqIdRef.current) {
          setLoadingHistory(false);
          setLoadingMore(false);
        }
      }
    },
    [
      selectedTarget,
      selectedWorktreePath,
      gitOverview?.isGitRepo,
      historyScope,
      debouncedSearch,
      callTool,
      loadCommitDetail,
    ],
  );

  // Trigger history fetch when branch / worktree / headSha / scope / search changes
  useEffect(() => {
    if (!gitOverview?.isGitRepo) return;
    void loadHistory({ append: false, skip: 0 });
  }, [
    gitOverview?.isGitRepo,
    gitOverview?.currentBranch,
    gitOverview?.headSha,
    gitOverview?.worktreePath,
    historyScope,
    debouncedSearch,
    loadHistory,
  ]);

  // Load working diff when selecting a change item
  const loadWorkingDiffFor = useCallback(
    async (ch: GitWorkingChange) => {
      if (!selectedTarget) return;
      setSelectedChange(ch);
      setLoadingWorkingDiff(true);
      try {
        const res = await callTool<{ ok?: boolean; diff?: string; truncated?: boolean }>(
          'app_git_working_diff',
          {
            targetId: selectedTarget.id,
            worktreePath: selectedWorktreePath || undefined,
            filePath: ch.path,
            staged: ch.staged && ch.workTreeStatus === ' ',
            untracked: ch.statusLabel === 'untracked',
          },
        );
        setWorkingDiff(res?.diff || '');
        setWorkingDiffTruncated(Boolean(res?.truncated));
      } finally {
        setLoadingWorkingDiff(false);
      }
    },
    [selectedTarget, selectedWorktreePath, callTool],
  );

  // Auto-select first change when switching to changes view
  useEffect(() => {
    if (subView !== 'changes') return;
    const list = gitOverview?.changes || [];
    if (list.length === 0) {
      setSelectedChange(null);
      setWorkingDiff('');
      return;
    }
    if (!selectedChange || !list.some((c) => c.path === selectedChange.path)) {
      void loadWorkingDiffFor(list[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subView, gitOverview?.changes]);

  const handleSelectCommit = (c: GitCommitSummary) => {
    setSelectedSha(c.sha);
    setSelectedCommitFile('');
    void loadCommitDetail(c.sha);
  };

  const handleSelectCommitFile = (filePath: string) => {
    if (!selectedSha) return;
    const next = selectedCommitFile === filePath ? '' : filePath;
    setSelectedCommitFile(next);
    void loadCommitDetail(selectedSha, next || undefined);
  };

  const buildCommitAiPayload = (detail: GitCommitDetail) => {
    const fileLines = detail.files
      .slice(0, 40)
      .map((f) => `- [${f.status}] ${f.oldPath ? `${f.oldPath} -> ` : ''}${f.path} (+${f.additions ?? 0}/-${f.deletions ?? 0})`)
      .join('\n');
    const diffSnippet = detail.diff.slice(0, 5000);
    return {
      id: `git:commit:${detail.sha}`,
      label: `Commit ${detail.shortSha} · ${detail.subject.slice(0, 28)}`,
      contextText: [
        `Git Commit ${detail.sha} (${gitOverview?.repoName || selectedTarget?.label || ''}):`,
        `Author: ${detail.authorName} <${detail.authorEmail}> | Date: ${detail.dateIso}`,
        `Subject: ${detail.subject}`,
        detail.body ? `Body:\n${detail.body}` : '',
        `Files (${detail.files.length}, +${detail.totalAdditions} -${detail.totalDeletions}):\n${fileLines}`,
        diffSnippet ? `\nDiff:\n\`\`\`diff\n${diffSnippet}\n\`\`\`` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      promptText: [
        `请帮我分析项目「${selectedTarget?.label || gitOverview?.repoName || ''}」的这条 Git 提交（${detail.shortSha}），梳理核心改动点与潜在风险：`,
        `- 标题：${detail.subject}`,
        `- 作者：${detail.authorName} · ${formatFullDate(detail.dateIso)}`,
        `- 变更统计：${detail.files.length} 个文件（+${detail.totalAdditions} / -${detail.totalDeletions}）`,
        fileLines ? `\n变更文件：\n${fileLines}` : '',
        diffSnippet ? `\n关键 Diff：\n\`\`\`diff\n${diffSnippet}\n\`\`\`` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  };

  const filteredLocalBranches = useMemo(() => {
    const q = branchFilter.trim().toLowerCase();
    const list = gitOverview?.localBranches || [];
    if (!q) return list;
    return list.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.headSha.toLowerCase().includes(q) ||
        (b.subject && b.subject.toLowerCase().includes(q)),
    );
  }, [gitOverview?.localBranches, branchFilter]);

  const filteredRemoteBranches = useMemo(() => {
    const q = branchFilter.trim().toLowerCase();
    const list = gitOverview?.remoteBranches || [];
    if (!q) return list;
    return list.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.shortName.toLowerCase().includes(q) ||
        b.headSha.toLowerCase().includes(q),
    );
  }, [gitOverview?.remoteBranches, branchFilter]);

  if (!selectedTarget) {
    return (
      <div className="panel">
        <div className="empty-state">
          <div className="empty-card">
            <IconGitBranch size={30} />
            <div className="empty-title">尚未选择项目</div>
            <span className="empty-meta">在左侧选择一个 Git 项目即可管理分支、工作树与提交历史</span>
          </div>
        </div>
      </div>
    );
  }

  if (loadingOverview && !gitOverview) {
    return (
      <div className="panel">
        <div className="empty-state">
          <IconRefresh size={22} className="spin" />
          <span>正在加载 Git 仓库信息...</span>
        </div>
      </div>
    );
  }

  if (gitError && !gitOverview) {
    return (
      <div className="panel">
        <div className="empty-state">
          <div className="empty-card">
            <IconGitBranch size={30} />
            <div className="empty-title">Git 服务暂未就绪</div>
            <span className="empty-meta" style={{ fontFamily: 'var(--font-ui)', color: 'var(--text-2)' }}>
              {gitError}
            </span>
            <button
              type="button"
              className="btn btn-accent btn-sm"
              style={{ marginTop: 4 }}
              onClick={() => void onRefreshOverview()}
            >
              <IconRefresh size={12} />
              <span>重新加载</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!gitOverview?.isGitRepo) {
    return (
      <div className="panel">
        <div className="empty-state">
          <div className="empty-card">
            <IconGitBranch size={30} />
            <div className="empty-title">{selectedTarget.label} 不是 Git 仓库</div>
            <span className="empty-meta">{selectedTarget.targetPath}</span>
          </div>
        </div>
      </div>
    );
  }

  const commitAdded = Boolean(commitDetail && addedContextIds.has(`git:commit:${commitDetail.sha}`));
  const staleCount = gitOverview.worktrees.filter((w) => w.prunable || !w.exists).length;

  return (
    <div className="panel">
      {/* SUBTOOLBAR */}
      <div className="subtoolbar">
        <div className="segmented-inline" role="tablist" aria-label="Git 视图切换">
          <button
            type="button"
            className={`seg-inline-btn ${subView === 'history' ? 'active' : ''}`}
            onClick={() => setSubView('history')}
          >
            提交历史
          </button>
          <button
            type="button"
            className={`seg-inline-btn ${subView === 'branches' ? 'active' : ''}`}
            onClick={() => setSubView('branches')}
          >
            分支与工作树 ({gitOverview.worktrees.length}/{gitOverview.localBranches.length})
          </button>
          <button
            type="button"
            className={`seg-inline-btn ${subView === 'changes' ? 'active' : ''}`}
            onClick={() => setSubView('changes')}
          >
            变更状态{gitOverview.dirtyCount > 0 ? ` (${gitOverview.dirtyCount})` : ''}
          </button>
        </div>

        {subView === 'history' && (
          <>
            <select
              className="select-box"
              style={{ height: 26, maxWidth: 185, fontSize: 11.5 }}
              value={historyScope}
              onChange={(e) => setHistoryScope(e.target.value)}
              title="选择提交历史分支范围"
            >
              <option value="current">当前分支 · {gitOverview.currentBranch}</option>
              <option value="all">全部分支 (--all)</option>
              {gitOverview.localBranches
                .filter((b) => !b.isCurrent)
                .map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                  </option>
                ))}
            </select>

            <div className="search-field" style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 230 }}>
              <span className="search-field-icon">
                <IconSearch size={12} />
              </span>
              <input
                className="search-input"
                style={{ height: 26 }}
                placeholder="搜索提交信息、作者、SHA..."
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
              />
            </div>
          </>
        )}

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 5 }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || submitting}
            onClick={() => void onSync('fetch')}
            title="git fetch --all --prune"
          >
            <IconRefresh size={11} className={busy ? 'spin' : ''} />
            <span>Fetch</span>
          </button>
          <button
            type="button"
            className={`btn btn-sm ${gitOverview.behind > 0 ? 'btn-accent' : ''}`}
            disabled={busy || submitting}
            onClick={() => void onSync('pull')}
            title="git pull --ff-only"
          >
            <IconArrowDown size={11} />
            <span>Pull{gitOverview.behind > 0 ? ` (${gitOverview.behind})` : ''}</span>
          </button>
          <button
            type="button"
            className={`btn btn-sm ${gitOverview.ahead > 0 ? 'btn-accent' : ''}`}
            disabled={busy || submitting}
            onClick={() => void onSync('push')}
            title="推送当前分支到远程"
          >
            <IconArrowUp size={11} />
            <span>Push{gitOverview.ahead > 0 ? ` (${gitOverview.ahead})` : ''}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={busy || loadingHistory || loadingOverview}
            onClick={() => {
              void onRefreshOverview();
              if (subView === 'history') void loadHistory({ append: false, skip: 0 });
            }}
            title="刷新 Git 状态与历史"
          >
            <IconRefresh size={12} className={loadingOverview || loadingHistory ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* VIEW 1: COMMIT HISTORY + DETAIL & DIFF */}
      {subView === 'history' && (
        <div className="git-split">
          <div className="git-commit-pane">
            <div className="git-pane-head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <IconHistory size={12} />
                <span>
                  {historyScope === 'all'
                    ? '全部分支提交'
                    : historyScope === 'current'
                      ? `${gitOverview.currentBranch} 提交历史`
                      : `${historyScope} 提交历史`}
                </span>
              </span>
              <span className="git-pane-meta">{commits.length} 条</span>
            </div>

            <div className="git-commit-list">
              {loadingHistory && commits.length === 0 ? (
                <div className="empty-state" style={{ padding: 24 }}>
                  <IconRefresh size={18} className="spin" />
                  <span>正在加载提交记录...</span>
                </div>
              ) : commits.length === 0 ? (
                <div className="empty-state" style={{ padding: 24 }}>
                  <span>未找到匹配的提交记录</span>
                </div>
              ) : (
                <>
                  {commits.map((c, idx) => {
                    const isSelected = c.sha === selectedSha;
                    const isMerge = c.parents.length > 1;
                    const isHead = c.refs.some((r) => r.kind === 'head');
                    return (
                      <button
                        type="button"
                        key={c.sha}
                        className={`git-commit-row ${isSelected ? 'selected' : ''}`}
                        onClick={() => handleSelectCommit(c)}
                      >
                        <div className="git-graph-col" aria-hidden="true">
                          <span className={`git-graph-line top ${idx === 0 ? 'hidden' : ''}`} />
                          <span
                            className={`git-graph-dot ${isHead ? 'head' : isMerge ? 'merge' : ''}`}
                          />
                          <span
                            className={`git-graph-line bottom ${idx === commits.length - 1 && !hasMore ? 'hidden' : ''}`}
                          />
                        </div>
                        <div className="git-commit-main">
                          <div className="git-commit-top">
                            <span className="git-commit-subject">
                              {renderHighlighted(c.subject, debouncedSearch)}
                            </span>
                          </div>
                          {c.refs.length > 0 && (
                            <div className="git-ref-row">
                              {c.refs.slice(0, 5).map((r) => (
                                <span key={`${r.kind}:${r.label}`} className={`git-ref-pill ${r.kind}`}>
                                  {r.label}
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="git-commit-meta">
                            <span className="git-sha-mono">{c.shortSha}</span>
                            <span>·</span>
                            <span className="git-commit-author">{c.authorName}</span>
                            <span>·</span>
                            <span>{c.relativeDate}</span>
                          </div>
                        </div>
                      </button>
                    );
                  })}

                  {hasMore && (
                    <div style={{ padding: '10px 12px', textAlign: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={loadingMore}
                        onClick={() => void loadHistory({ append: true, skip: commits.length })}
                      >
                        {loadingMore ? '加载中...' : '加载更多提交'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="git-detail-pane">
            {!selectedSha ? (
              <div className="empty-state">
                <IconGitCommit size={26} />
                <span>点击左侧任意提交查看完整说明、变更文件与代码 Diff</span>
              </div>
            ) : loadingDetail && !commitDetail ? (
              <div className="empty-state">
                <IconRefresh size={18} className="spin" />
                <span>正在读取提交详情与 Diff...</span>
              </div>
            ) : !commitDetail ? (
              <div className="empty-state">
                <span>无法加载该提交详情</span>
              </div>
            ) : (
              <>
                <div className="git-detail-bar">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="git-sha-btn"
                      onClick={() => onCopyText(commitDetail.sha, 'Commit SHA')}
                      title={`点击复制完整 SHA: ${commitDetail.sha}`}
                    >
                      <IconGitCommit size={12} />
                      <span>{commitDetail.shortSha}</span>
                      <IconCopy size={10} />
                    </button>
                    {commitDetail.parents.length > 0 && (
                      <div className="git-parents">
                        <span>父提交:</span>
                        {commitDetail.parents.map((p) => (
                          <button
                            key={p}
                            type="button"
                            className="git-parent-link"
                            onClick={() => {
                              setSelectedSha(p);
                              setSelectedCommitFile('');
                              void loadCommitDetail(p);
                            }}
                            title={`跳转到父提交 ${p}`}
                          >
                            {p.slice(0, 7)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    {canUpdateContext && (
                      <button
                        type="button"
                        className={`btn btn-sm ${commitAdded ? 'btn-added' : ''}`}
                        onClick={() => onAddToConversation(buildCommitAiPayload(commitDetail))}
                        title="将该提交详情与 Diff 加入下一条对话上下文"
                      >
                        <IconPaperclip size={11} />
                        <span>{commitAdded ? '已加入' : '加入对话'}</span>
                      </button>
                    )}
                    {canMessage && (
                      <button
                        type="button"
                        className="btn btn-ai btn-sm"
                        onClick={() => {
                          const p = buildCommitAiPayload(commitDetail);
                          onSendToAi(p.promptText, `提交 ${commitDetail.shortSha}`);
                        }}
                        title="发送该提交与 Diff 给 AI 分析"
                      >
                        <IconSparkles size={11} />
                        <span>AI 分析</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="git-detail-scroll">
                  <div className="git-detail-header-card">
                    <div className="git-detail-subject">{commitDetail.subject}</div>
                    {commitDetail.refs.length > 0 && (
                      <div className="git-ref-row" style={{ marginTop: 4 }}>
                        {commitDetail.refs.map((r) => (
                          <span key={`${r.kind}:${r.label}`} className={`git-ref-pill ${r.kind}`}>
                            {r.label}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="git-detail-author-line">
                      <strong>{commitDetail.authorName}</strong>
                      {commitDetail.authorEmail && <span>&lt;{commitDetail.authorEmail}&gt;</span>}
                      <span>·</span>
                      <span>{formatFullDate(commitDetail.dateIso)}</span>
                      <span>({commitDetail.relativeDate})</span>
                    </div>
                    {commitDetail.body && <pre className="git-detail-body">{commitDetail.body}</pre>}
                  </div>

                  {/* Changed files list */}
                  <div className="git-files-card">
                    <div className="git-files-head">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <IconFileDiff size={12} />
                        <span>变更文件 ({commitDetail.files.length})</span>
                        <span className="git-stat-add">+{commitDetail.totalAdditions}</span>
                        <span className="git-stat-del">-{commitDetail.totalDeletions}</span>
                      </span>
                      {selectedCommitFile && (
                        <button
                          type="button"
                          className="git-foot-link"
                          onClick={() => {
                            setSelectedCommitFile('');
                            void loadCommitDetail(commitDetail.sha);
                          }}
                        >
                          查看全部 Diff
                        </button>
                      )}
                    </div>
                    <div className="git-files-list">
                      {commitDetail.files.map((f) => {
                        const active = selectedCommitFile === f.path;
                        return (
                          <button
                            type="button"
                            key={`${f.status}:${f.path}`}
                            className={`git-file-row ${active ? 'selected' : ''}`}
                            onClick={() => handleSelectCommitFile(f.path)}
                            title={
                              active
                                ? '点击恢复查看全部文件 Diff'
                                : `点击仅查看 ${f.path} 的 Diff`
                            }
                          >
                            <span className={`git-file-status st-${f.status}`}>{f.status}</span>
                            <span className="git-file-path">
                              {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                            </span>
                            <span className="git-file-stat">
                              {f.isBinary ? (
                                <span style={{ color: 'var(--text-3)' }}>Binary</span>
                              ) : (
                                <>
                                  {(f.additions || 0) > 0 && (
                                    <span className="git-stat-add">+{f.additions}</span>
                                  )}
                                  {(f.deletions || 0) > 0 && (
                                    <span className="git-stat-del">-{f.deletions}</span>
                                  )}
                                </>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Diff section */}
                  <div className="git-diff-card">
                    <div className="git-files-head">
                      <span>
                        代码变更预览
                        {selectedCommitFile ? ` · ${selectedCommitFile}` : ''}
                      </span>
                      {loadingDetail && <IconRefresh size={11} className="spin" />}
                    </div>
                    <DiffViewer diff={commitDetail.diff} truncated={commitDetail.diffTruncated} />
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* VIEW 2: BRANCHES & WORKTREES MANAGEMENT */}
      {subView === 'branches' && (
        <div className="tasks-scroll">
          {/* Card A: Worktrees */}
          <div className="section-card">
            <div className="section-title">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <IconWorktree size={14} />
                <span>Git 工作树 ({gitOverview.worktrees.length})</span>
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy || submitting}
                  onClick={() => void onPruneWorktrees()}
                >
                  <IconTrash size={11} />
                  <span>{staleCount > 0 ? `清理失效 (${staleCount})` : '清理失效'}</span>
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${showNewWtForm ? 'btn-accent' : ''}`}
                  onClick={() => {
                    setShowNewWtForm((v) => !v);
                    setNewWtBranchName('');
                  }}
                >
                  <IconPlus size={11} />
                  <span>新建工作树</span>
                </button>
              </div>
            </div>

            {showNewWtForm && (
              <div className="git-card-form">
                <select
                  className="select-box rect"
                  style={{ height: 29, maxWidth: 200 }}
                  value={newWtBaseRef}
                  onChange={(e) => setNewWtBaseRef(e.target.value)}
                  title="选择创建新工作树的基准分支"
                >
                  {gitOverview.defaultRemoteBranch && (
                    <option value={gitOverview.defaultRemoteBranch}>
                      基于 {gitOverview.defaultRemoteBranch}
                    </option>
                  )}
                  {!gitOverview.isDetached && (
                    <option value={gitOverview.currentBranch}>
                      基于当前分支 ({gitOverview.currentBranch})
                    </option>
                  )}
                  {gitOverview.localBranches
                    .filter((b) => b.name !== gitOverview.currentBranch)
                    .slice(0, 25)
                    .map((b) => (
                      <option key={b.name} value={b.name}>
                        基于 {b.name}
                      </option>
                    ))}
                </select>
                <input
                  className="search-input no-icon"
                  style={{ height: 29, flex: 1, minWidth: 160 }}
                  placeholder="新分支名（将在主仓库同级自动创建工作树目录）..."
                  value={newWtBranchName}
                  onChange={(e) => setNewWtBranchName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newWtBranchName.trim()) {
                      void (async () => {
                        setSubmitting(true);
                        try {
                          const ok = await onCreateWorktree({
                            baseRef: newWtBaseRef,
                            branchName: newWtBranchName.trim(),
                          });
                          if (ok) {
                            setNewWtBranchName('');
                            setShowNewWtForm(false);
                          }
                        } finally {
                          setSubmitting(false);
                        }
                      })();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  style={{ height: 29 }}
                  disabled={!newWtBranchName.trim() || submitting}
                  onClick={async () => {
                    setSubmitting(true);
                    try {
                      const ok = await onCreateWorktree({
                        baseRef: newWtBaseRef,
                        branchName: newWtBranchName.trim(),
                      });
                      if (ok) {
                        setNewWtBranchName('');
                        setShowNewWtForm(false);
                      }
                    } finally {
                      setSubmitting(false);
                    }
                  }}
                >
                  {submitting ? '创建中...' : '创建并切换'}
                </button>
              </div>
            )}

            <div className="git-manage-list">
              {gitOverview.worktrees.map((wt) => {
                const isSelected = activeWorktree?.path === wt.path || gitOverview.worktreePath === wt.path;
                const runningSess = sessions.find(
                  (s) =>
                    s.targetPath === wt.projectPath &&
                    (s.status === 'running' || s.status === 'starting' || s.status === 'reloading'),
                );
                const disabled = !wt.exists || wt.prunable || !wt.targetExists;
                const isConfirming = confirmRemoveWt === wt.path;
                const isForcing = forceRemoveWt === wt.path;

                return (
                  <div key={wt.path} className={`device-row ${isSelected ? 'git-row-selected' : ''}`}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                      <span className={`git-row-lead ${isSelected ? 'active' : ''}`}>
                        {isSelected ? <IconCheck size={13} /> : <IconWorktree size={13} />}
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600 }}>
                            {wt.isMain ? '主工作树' : wt.folderName}
                          </span>
                          <span className="git-ref-pill local">{wt.branch}</span>
                          {wt.head && <span className="git-sha-mono">{wt.head}</span>}
                          {runningSess && <span className="wt-mini-tag running">运行中</span>}
                          {typeof wt.dirtyCount === 'number' && wt.dirtyCount > 0 && (
                            <span className="wt-mini-tag dirty">{wt.dirtyCount} 处改动</span>
                          )}
                          {(wt.prunable || !wt.exists) && <span className="wt-mini-tag stale">已失效</span>}
                        </div>
                        <div className="wt-item-path" style={{ marginTop: 2 }}>
                          {shortenPath(wt.path)}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      {!isSelected && !disabled && (
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          onClick={() => onSelectWorktree(wt)}
                        >
                          切换
                        </button>
                      )}
                      {isSelected && <span className="connected-badge">当前</span>}
                      {wt.exists && !wt.prunable && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onOpenWorktreeInFinder(wt)}
                          title={`在 ${fileManagerLabel} 中打开`}
                        >
                          <IconFolder size={11} />
                        </button>
                      )}
                      {!wt.isMain && (
                        <button
                          type="button"
                          className={`btn btn-sm ${isConfirming || isForcing ? 'btn-stop' : ''}`}
                          disabled={submitting || busy}
                          onClick={async () => {
                            if (isForcing) {
                              setSubmitting(true);
                              try {
                                const res = await onRemoveWorktree(wt, true);
                                if (res.ok) {
                                  setForceRemoveWt(null);
                                  setConfirmRemoveWt(null);
                                }
                              } finally {
                                setSubmitting(false);
                              }
                              return;
                            }
                            if (!isConfirming) {
                              setConfirmRemoveWt(wt.path);
                              setForceRemoveWt(null);
                              return;
                            }
                            setSubmitting(true);
                            try {
                              const res = await onRemoveWorktree(wt, false);
                              if (res.ok) setConfirmRemoveWt(null);
                              else if (res.needsForce) setForceRemoveWt(wt.path);
                            } finally {
                              setSubmitting(false);
                            }
                          }}
                        >
                          {isForcing ? '确认强制移除' : isConfirming ? '确认移除?' : '移除'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Card B: Branches */}
          <div className="section-card">
            <div className="section-title">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <IconGitBranch size={14} />
                <span>分支列表</span>
                <div className="segmented-inline">
                  <button
                    type="button"
                    className={`seg-inline-btn ${branchTab === 'local' ? 'active-soft' : ''}`}
                    onClick={() => setBranchTab('local')}
                  >
                    本地 ({gitOverview.localBranches.length})
                  </button>
                  <button
                    type="button"
                    className={`seg-inline-btn ${branchTab === 'remote' ? 'active-soft' : ''}`}
                    onClick={() => setBranchTab('remote')}
                  >
                    远程 ({gitOverview.remoteBranches.length})
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <div className="search-field" style={{ width: 175 }}>
                  <span className="search-field-icon">
                    <IconSearch size={11} />
                  </span>
                  <input
                    className="search-input"
                    style={{ height: 26 }}
                    placeholder="过滤分支..."
                    value={branchFilter}
                    onChange={(e) => setBranchFilter(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${showNewBranchForm ? 'btn-accent' : ''}`}
                  onClick={() => {
                    setShowNewBranchForm((v) => !v);
                    setNewBranchName('');
                  }}
                >
                  <IconPlus size={11} />
                  <span>新建分支</span>
                </button>
              </div>
            </div>

            {showNewBranchForm && (
              <div className="git-card-form">
                <select
                  className="select-box rect"
                  style={{ height: 29, maxWidth: 190 }}
                  value={newBranchBaseRef}
                  onChange={(e) => setNewBranchBaseRef(e.target.value)}
                >
                  {!gitOverview.isDetached && (
                    <option value={gitOverview.currentBranch}>
                      基于 {gitOverview.currentBranch}
                    </option>
                  )}
                  {gitOverview.defaultRemoteBranch && (
                    <option value={gitOverview.defaultRemoteBranch}>
                      基于 {gitOverview.defaultRemoteBranch}
                    </option>
                  )}
                  {gitOverview.localBranches
                    .filter((b) => b.name !== gitOverview.currentBranch)
                    .slice(0, 20)
                    .map((b) => (
                      <option key={b.name} value={b.name}>
                        基于 {b.name}
                      </option>
                    ))}
                </select>
                <input
                  className="search-input no-icon"
                  style={{ height: 29, flex: 1, minWidth: 160 }}
                  placeholder="输入新分支名，如 feat/new-feature"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newBranchName.trim()) {
                      void (async () => {
                        setSubmitting(true);
                        try {
                          const ok = await onSwitchBranch({
                            branch: newBranchName.trim(),
                            createNew: true,
                            baseRef: newBranchBaseRef || undefined,
                          });
                          if (ok) {
                            setNewBranchName('');
                            setShowNewBranchForm(false);
                          }
                        } finally {
                          setSubmitting(false);
                        }
                      })();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  style={{ height: 29 }}
                  disabled={!newBranchName.trim() || submitting}
                  onClick={async () => {
                    setSubmitting(true);
                    try {
                      const ok = await onSwitchBranch({
                        branch: newBranchName.trim(),
                        createNew: true,
                        baseRef: newBranchBaseRef || undefined,
                      });
                      if (ok) {
                        setNewBranchName('');
                        setShowNewBranchForm(false);
                      }
                    } finally {
                      setSubmitting(false);
                    }
                  }}
                >
                  {submitting ? '创建中...' : '创建并切换'}
                </button>
              </div>
            )}

            <div className="git-manage-list">
              {branchTab === 'local' ? (
                filteredLocalBranches.length === 0 ? (
                  <div className="git-pop-empty">未找到匹配的本地分支</div>
                ) : (
                  filteredLocalBranches.map((b: GitBranchInfo) => {
                    const occupiedElsewhere = Boolean(
                      b.checkedOutWorktreePath && b.checkedOutWorktreePath !== gitOverview.worktreePath,
                    );
                    const isConfirming = confirmDeleteBr === b.name;
                    const isForcing = forceDeleteBr === b.name;

                    return (
                      <div key={b.name} className={`device-row ${b.isCurrent ? 'git-row-selected' : ''}`}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                          <span className={`git-row-lead ${b.isCurrent ? 'active' : ''}`}>
                            {b.isCurrent ? <IconCheck size={13} /> : <IconGitBranch size={13} />}
                          </span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 600 }}>{b.name}</span>
                              <span className="git-sha-mono">{b.headSha}</span>
                              {b.upstream && (
                                <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                                  → {b.upstream}
                                </span>
                              )}
                              {(b.ahead || 0) > 0 && <span className="wt-mini-tag">↑{b.ahead}</span>}
                              {(b.behind || 0) > 0 && <span className="wt-mini-tag">↓{b.behind}</span>}
                              {occupiedElsewhere && (
                                <span className="wt-mini-tag occupied">
                                  已在 {b.checkedOutWorktreeName} 检出
                                </span>
                              )}
                            </div>
                            <div className="wt-item-path" style={{ marginTop: 2 }}>
                              {[b.authorName, b.committerRelative, b.subject].filter(Boolean).join(' · ') || b.headSha}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setHistoryScope(b.isCurrent ? 'current' : b.name);
                              setSubView('history');
                            }}
                            title="查看该分支的提交历史"
                          >
                            <IconHistory size={11} />
                            <span>历史</span>
                          </button>
                          {b.isCurrent ? (
                            <span className="connected-badge">当前</span>
                          ) : occupiedElsewhere ? (
                            <button
                              type="button"
                              className="btn btn-accent btn-sm"
                              onClick={() => {
                                const wt = gitOverview.worktrees.find(
                                  (w) => w.path === b.checkedOutWorktreePath,
                                );
                                if (wt) onSelectWorktree(wt);
                              }}
                            >
                              跳至工作树
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-accent btn-sm"
                                disabled={submitting || busy}
                                onClick={async () => {
                                  setSubmitting(true);
                                  try {
                                    await onSwitchBranch({ branch: b.name, isRemote: false });
                                  } finally {
                                    setSubmitting(false);
                                  }
                                }}
                              >
                                切换
                              </button>
                              <button
                                type="button"
                                className={`btn btn-sm ${isConfirming || isForcing ? 'btn-stop' : ''}`}
                                disabled={submitting || busy}
                                onClick={async () => {
                                  if (isForcing) {
                                    setSubmitting(true);
                                    try {
                                      const res = await onDeleteBranch(b.name, true);
                                      if (res.ok) {
                                        setForceDeleteBr(null);
                                        setConfirmDeleteBr(null);
                                      }
                                    } finally {
                                      setSubmitting(false);
                                    }
                                    return;
                                  }
                                  if (!isConfirming) {
                                    setConfirmDeleteBr(b.name);
                                    setForceDeleteBr(null);
                                    return;
                                  }
                                  setSubmitting(true);
                                  try {
                                    const res = await onDeleteBranch(b.name, false);
                                    if (res.ok) setConfirmDeleteBr(null);
                                    else if (res.needsForce) setForceDeleteBr(b.name);
                                  } finally {
                                    setSubmitting(false);
                                  }
                                }}
                              >
                                {isForcing ? '强制删' : isConfirming ? '确认?' : '删除'}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })
                )
              ) : filteredRemoteBranches.length === 0 ? (
                <div className="git-pop-empty">未找到匹配的远程分支</div>
              ) : (
                filteredRemoteBranches.slice(0, 100).map((b) => (
                  <div key={b.name} className="device-row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                      <span className="git-row-lead">
                        <IconGitBranch size={13} />
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontWeight: 600 }}>{b.name}</span>
                          <span className="git-sha-mono">{b.headSha}</span>
                        </div>
                        <div className="wt-item-path" style={{ marginTop: 2 }}>
                          {b.committerRelative || ''}
                          {b.subject ? ` · ${b.subject}` : ''}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={submitting || busy}
                      onClick={async () => {
                        setSubmitting(true);
                        try {
                          await onSwitchBranch({ branch: b.name, isRemote: true });
                        } finally {
                          setSubmitting(false);
                        }
                      }}
                    >
                      检出本地
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* VIEW 3: WORKING TREE CHANGES */}
      {subView === 'changes' && (
        <div className="git-split">
          <div className="git-commit-pane" style={{ flex: 0.85 }}>
            <div className="git-pane-head">
              <span>当前工作树未提交变更</span>
              <span className="git-pane-meta">
                已暂存 {gitOverview.stagedCount} · 未暂存 {gitOverview.unstagedCount} · 未跟踪{' '}
                {gitOverview.untrackedCount}
              </span>
            </div>
            <div className="git-commit-list">
              {gitOverview.changes.length === 0 ? (
                <div className="empty-state" style={{ padding: 26 }}>
                  <IconCheck size={24} />
                  <div className="empty-title" style={{ fontSize: 13.5 }}>
                    工作区干净
                  </div>
                  <span className="empty-meta">当前分支 {gitOverview.currentBranch} 没有未提交改动</span>
                </div>
              ) : (
                gitOverview.changes.map((ch) => {
                  const badge = CHANGE_BADGE[ch.statusLabel] || { code: 'M', cls: 'st-M' };
                  const active = selectedChange?.path === ch.path;
                  return (
                    <button
                      type="button"
                      key={`${ch.indexStatus}${ch.workTreeStatus}:${ch.path}`}
                      className={`git-file-row ${active ? 'selected' : ''}`}
                      style={{ padding: '7px 11px', borderRadius: 0, borderBottom: '1px solid var(--border-subtle)' }}
                      onClick={() => void loadWorkingDiffFor(ch)}
                    >
                      <span className={`git-file-status ${badge.cls}`}>{badge.code}</span>
                      <span className="git-file-path">
                        {ch.origPath ? `${ch.origPath} → ${ch.path}` : ch.path}
                      </span>
                      <span className="wt-mini-tag">
                        {ch.statusLabel === 'untracked'
                          ? '未跟踪'
                          : ch.staged
                            ? '已暂存'
                            : '未暂存'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="git-detail-pane" style={{ flex: 1.15 }}>
            <div className="git-detail-bar">
              <span className="git-file-path" style={{ fontWeight: 600 }}>
                {selectedChange ? selectedChange.path : '变更差异预览'}
              </span>
              {selectedChange && workingDiff && (
                <div style={{ display: 'flex', gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onCopyText(workingDiff, '文件 Diff')}
                  >
                    <IconCopy size={11} />
                    <span>复制 Diff</span>
                  </button>
                  {canMessage && (
                    <button
                      type="button"
                      className="btn btn-ai btn-sm"
                      onClick={() =>
                        onSendToAi(
                          `请帮我审查项目「${selectedTarget.label}」(${gitOverview.currentBranch}) 中文件 \`${selectedChange.path}\` 的未提交改动：\n\n\`\`\`diff\n${workingDiff.slice(0, 5500)}\n\`\`\``,
                          '变更 Diff',
                        )
                      }
                    >
                      <IconSparkles size={11} />
                      <span>AI 审查</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="git-detail-scroll" style={{ padding: 0 }}>
              {loadingWorkingDiff ? (
                <div className="empty-state">
                  <IconRefresh size={18} className="spin" />
                  <span>正在读取工作区 Diff...</span>
                </div>
              ) : !selectedChange ? (
                <div className="empty-state">
                  <span>选择左侧变更文件预览 Diff</span>
                </div>
              ) : (
                <DiffViewer diff={workingDiff} truncated={workingDiffTruncated} />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
