import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  GitRepoOverview,
  MaintenanceTaskSummary,
  PackageJobSummary,
  SessionSummary,
  WorktreeInfo,
} from '../shared/types';
import {
  IconCheck,
  IconChevronRight,
  IconFolder,
  IconHistory,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconWorktree,
} from './icons';

export interface WorktreePopoverProps {
  hostPlatform?: string;
  worktrees: WorktreeInfo[];
  activeWorktree?: WorktreeInfo;
  gitOverview?: GitRepoOverview | null;
  sessions: SessionSummary[];
  packageJobs?: PackageJobSummary[];
  maintenanceTasks?: MaintenanceTaskSummary[];
  busy: boolean;
  onOpen?: () => void;
  onSelect: (wt: WorktreeInfo) => void;
  onCreateWorktree: (opts: { baseRef?: string; branchName: string }) => Promise<boolean>;
  onRemoveWorktree: (wt: WorktreeInfo, force?: boolean) => Promise<{ ok: boolean; needsForce?: boolean }>;
  onOpenInFinder: (wt: WorktreeInfo) => void;
  onRefresh: () => void;
  onPrune: () => void;
  onOpenGitTab: () => void;
}

function shortenPath(full: string): string {
  const withTilde = full
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^\/home\/[^/]+/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
  if (withTilde.length <= 44) return withTilde;
  return `...${withTilde.slice(-41)}`;
}

function slugPreview(name: string): string {
  return name
    .trim()
    .replace(/^origin\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function WorktreePopover({
  hostPlatform = 'darwin',
  worktrees,
  activeWorktree,
  gitOverview,
  sessions,
  packageJobs = [],
  maintenanceTasks = [],
  busy,
  onOpen,
  onSelect,
  onCreateWorktree,
  onRemoveWorktree,
  onOpenInFinder,
  onRefresh,
  onPrune,
  onOpenGitTab,
}: WorktreePopoverProps) {
  const fileManagerLabel =
    hostPlatform === 'darwin' ? 'Finder' : hostPlatform === 'win32' ? '资源管理器' : '文件管理器';
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [creatingBaseRef, setCreatingBaseRef] = useState<string | null>(null);
  const [newBranchInput, setNewBranchInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [confirmRemovePath, setConfirmRemovePath] = useState<string | null>(null);
  const [forceRemovePath, setForceRemovePath] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const mergedWorktrees = useMemo(() => {
    if (gitOverview?.isGitRepo && gitOverview.worktrees.length > 0) {
      return gitOverview.worktrees;
    }
    return worktrees;
  }, [gitOverview, worktrees]);

  useEffect(() => {
    if (!open) return;
    onOpen?.();
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (creatingBaseRef) {
          setCreatingBaseRef(null);
        } else {
          setOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, creatingBaseRef]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return mergedWorktrees;
    return mergedWorktrees.filter(
      (w) =>
        w.folderName.toLowerCase().includes(q) ||
        w.branch.toLowerCase().includes(q) ||
        w.label.toLowerCase().includes(q) ||
        w.path.toLowerCase().includes(q) ||
        (w.head && w.head.toLowerCase().includes(q)),
    );
  }, [mergedWorktrees, query]);

  const staleCount = useMemo(
    () => mergedWorktrees.filter((w) => w.prunable || !w.exists).length,
    [mergedWorktrees],
  );

  const currentBranch = gitOverview?.currentBranch || activeWorktree?.branch || '';
  const defaultRemoteBranch = gitOverview?.defaultRemoteBranch;
  const repoName = gitOverview?.repoName || mergedWorktrees.find((w) => w.isMain)?.folderName || 'repo';

  const quickBaseRefs = useMemo(() => {
    const list: string[] = [];
    if (defaultRemoteBranch) list.push(defaultRemoteBranch);
    if (currentBranch && !gitOverview?.isDetached && currentBranch !== defaultRemoteBranch) {
      const shortRemote = defaultRemoteBranch?.replace(/^[^/]+\//, '');
      if (currentBranch !== shortRemote || defaultRemoteBranch) {
        list.push(currentBranch);
      }
    }
    if (list.length === 0 && currentBranch) list.push(currentBranch);
    return list.slice(0, 2);
  }, [defaultRemoteBranch, currentBranch, gitOverview?.isDetached]);

  // Group items like reference screenshot: active + main worktree first when switched to a linked worktree
  const { primaryGroup, otherGroup } = useMemo(() => {
    if (query.trim()) {
      return { primaryGroup: [], otherGroup: filtered };
    }
    const activePath = activeWorktree?.path;
    const primary: WorktreeInfo[] = [];
    const others: WorktreeInfo[] = [];

    const activeItem = filtered.find((w) => w.path === activePath);
    const mainItem = filtered.find((w) => w.isMain);
    if (activeItem) primary.push(activeItem);
    if (mainItem && mainItem.path !== activeItem?.path) primary.push(mainItem);

    const primarySet = new Set(primary.map((w) => w.path));
    for (const w of filtered) {
      if (!primarySet.has(w.path)) others.push(w);
    }
    return { primaryGroup: primary, otherGroup: others };
  }, [filtered, activeWorktree?.path, query]);

  const isSwitchedAway = Boolean(activeWorktree && !activeWorktree.isDefaultForTarget);
  const triggerText = activeWorktree?.folderName || mergedWorktrees[0]?.folderName || '主工作树';

  const handleQuickCreate = async (baseRef: string) => {
    const candidate = query.trim();
    if (candidate) {
      setSubmitting(true);
      try {
        const ok = await onCreateWorktree({ baseRef, branchName: candidate });
        if (ok) {
          setQuery('');
          setCreatingBaseRef(null);
          setOpen(false);
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }
    setCreatingBaseRef(baseRef);
    setNewBranchInput('');
  };

  const handleConfirmInlineCreate = async () => {
    const branchName = newBranchInput.trim();
    if (!branchName || !creatingBaseRef) return;
    setSubmitting(true);
    try {
      const ok = await onCreateWorktree({ baseRef: creatingBaseRef, branchName });
      if (ok) {
        setNewBranchInput('');
        setCreatingBaseRef(null);
        setOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveClick = async (e: React.MouseEvent, wt: WorktreeInfo) => {
    e.stopPropagation();
    if (forceRemovePath === wt.path) {
      setSubmitting(true);
      try {
        const res = await onRemoveWorktree(wt, true);
        if (res.ok) {
          setForceRemovePath(null);
          setConfirmRemovePath(null);
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (confirmRemovePath !== wt.path) {
      setConfirmRemovePath(wt.path);
      setForceRemovePath(null);
      return;
    }
    setSubmitting(true);
    try {
      const res = await onRemoveWorktree(wt, false);
      if (res.ok) {
        setConfirmRemovePath(null);
      } else if (res.needsForce) {
        setForceRemovePath(wt.path);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const renderWorktreeRow = (wt: WorktreeInfo) => {
    const isSelected = activeWorktree?.path === wt.path;
    const runningSessions = sessions.filter(
      (s) =>
        s.targetPath === wt.projectPath &&
        (s.status === 'running' || s.status === 'starting' || s.status === 'reloading'),
    );
    const runningPkg = packageJobs.find(
      (j) => j.targetPath === wt.projectPath && j.status === 'running',
    );
    const runningMaint = maintenanceTasks.find((m) => m.targetPath === wt.projectPath);
    const disabled = !wt.exists || wt.prunable || !wt.targetExists;
    const isConfirming = confirmRemovePath === wt.path;
    const isForcing = forceRemovePath === wt.path;

    return (
      <div
        key={wt.path}
        role="button"
        tabIndex={disabled ? -1 : 0}
        className={`wt-pop-item ${isSelected ? 'selected' : ''} ${disabled ? 'disabled' : ''}`}
        onClick={() => {
          if (disabled) return;
          onSelect(wt);
          setOpen(false);
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect(wt);
            setOpen(false);
          }
        }}
        title={`${wt.isMain ? '主工作树' : wt.folderName}\n分支: ${wt.branch}\n路径: ${wt.path}`}
      >
        <span className={`git-row-lead ${isSelected ? 'active' : ''}`}>
          {isSelected ? <IconCheck size={12} /> : <IconWorktree size={12} />}
        </span>

        <div className="wt-item-main">
          <div className="wt-item-top">
            <span className="wt-item-branch">
              {wt.isMain ? '主工作树' : wt.folderName}
            </span>
            <div className="wt-item-tags">
              {runningSessions.length > 0 && (
                <span className="wt-mini-tag running">
                  {runningSessions.length > 1 ? `${runningSessions.length} 设备运行` : '运行中'}
                </span>
              )}
              {runningPkg && <span className="wt-mini-tag dirty">打包中</span>}
              {runningMaint && <span className="wt-mini-tag dirty">任务中</span>}
              {typeof wt.dirtyCount === 'number' && wt.dirtyCount > 0 && (
                <span className="wt-mini-tag dirty" title={`${wt.dirtyCount} 处未提交改动`}>
                  {wt.dirtyCount} 改
                </span>
              )}
              {(wt.prunable || !wt.exists) && <span className="wt-mini-tag stale">已失效</span>}
              {wt.exists && !wt.prunable && !wt.targetExists && (
                <span className="wt-mini-tag stale">无子项目</span>
              )}
            </div>
          </div>

          <span className="wt-item-path">
            {wt.branch}
            {wt.head ? ` · ${wt.head}` : ''}
            {` · ${shortenPath(wt.path)}`}
          </span>
        </div>

        <div className="wt-row-actions" onClick={(e) => e.stopPropagation()}>
          {wt.exists && !wt.prunable && (
            <button
              type="button"
              className="wt-inline-ico"
              title={`在 ${fileManagerLabel} 中打开目录`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenInFinder(wt);
              }}
            >
              <IconFolder size={11} />
            </button>
          )}
          {!wt.isMain && (
            <button
              type="button"
              className={`wt-inline-ico ${isConfirming || isForcing ? 'danger-confirm' : ''}`}
              disabled={submitting || busy}
              title={
                isForcing
                  ? '存在未提交改动，再次点击强制删除该 Worktree'
                  : isConfirming
                    ? '再次点击确认移除该 Worktree'
                    : '移除该 Worktree'
              }
              onClick={(e) => void handleRemoveClick(e, wt)}
            >
              {isForcing ? (
                <span>强制删</span>
              ) : isConfirming ? (
                <span>确认?</span>
              ) : (
                <IconTrash size={11} />
              )}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="wt-pop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`wt-trigger ${open ? 'open' : ''} ${isSwitchedAway ? 'switched' : ''}`}
        onClick={() => {
          setOpen((v) => !v);
          setQuery('');
          setCreatingBaseRef(null);
          setConfirmRemovePath(null);
          setForceRemovePath(null);
        }}
        title={
          activeWorktree
            ? `工作树: ${activeWorktree.isMain ? '主工作树' : activeWorktree.folderName} (${shortenPath(activeWorktree.path)}) · 点击切换或新建 Worktree`
            : '切换或新建 Git Worktree'
        }
      >
        <IconWorktree size={12} />
        <span className="wt-trigger-label">{triggerText}</span>
        {mergedWorktrees.length > 1 && (
          <span className="wt-trigger-count">{mergedWorktrees.length}</span>
        )}
        <span className={`wt-caret ${open ? 'open' : ''}`}>
          <IconChevronRight size={10} />
        </span>
      </button>

      {open && (
        <div className="wt-popover git-popover-wide" role="dialog" aria-label="Git Worktree 管理">
          <div className="git-pop-search-bar">
            <div className="search-field" style={{ flex: 1 }}>
              <span className="search-field-icon">
                <IconSearch size={12} />
              </span>
              <input
                className="search-input"
                style={{ height: 29 }}
                placeholder="选择或输入以创建工作树..."
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCreatingBaseRef(null);
                }}
                autoFocus
              />
            </div>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 26, height: 26, flexShrink: 0 }}
              onClick={onRefresh}
              disabled={busy || submitting}
              title="刷新工作树状态"
            >
              <IconRefresh size={12} className={busy ? 'spin' : ''} />
            </button>
          </div>

          {/* Quick Create Actions (mirrors reference screenshot) */}
          {quickBaseRefs.length > 0 && (
            <div className="git-pop-quick-create">
              {quickBaseRefs.map((ref) => (
                <button
                  key={ref}
                  type="button"
                  className={`git-quick-action ${creatingBaseRef === ref ? 'active' : ''}`}
                  disabled={submitting || busy}
                  onClick={() => void handleQuickCreate(ref)}
                >
                  <IconPlus size={12} />
                  <span className="git-quick-action-text">
                    {query.trim()
                      ? `基于 ${ref} 创建 "${query.trim()}"`
                      : `基于 ${ref} 创建新工作树`}
                  </span>
                </button>
              ))}

              {creatingBaseRef && (
                <div className="git-inline-form">
                  <div className="git-inline-form-label">
                    基于 <code>{creatingBaseRef}</code> 创建新分支与工作树
                  </div>
                  <div className="git-inline-form-row">
                    <input
                      className="search-input no-icon"
                      style={{ height: 27, flex: 1 }}
                      placeholder="新分支名，如 feat/login"
                      value={newBranchInput}
                      onChange={(e) => setNewBranchInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleConfirmInlineCreate();
                        if (e.key === 'Escape') setCreatingBaseRef(null);
                      }}
                      autoFocus
                    />
                    <button
                      type="button"
                      className="btn btn-accent btn-sm"
                      style={{ height: 27 }}
                      disabled={!newBranchInput.trim() || submitting}
                      onClick={() => void handleConfirmInlineCreate()}
                    >
                      {submitting ? '创建中...' : '创建'}
                    </button>
                  </div>
                  {newBranchInput.trim() && (
                    <div className="git-inline-preview">
                      目录：../{repoName}-{slugPreview(newBranchInput) || 'worktree'}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="wt-pop-list">
            {filtered.length === 0 ? (
              <div className="git-pop-empty">未找到匹配的工作树，可直接点击上方快速创建</div>
            ) : (
              <>
                {primaryGroup.length > 0 && (
                  <>
                    <div className="git-pop-section-label">当前窗口</div>
                    {primaryGroup.map(renderWorktreeRow)}
                  </>
                )}
                {otherGroup.length > 0 && (
                  <>
                    {primaryGroup.length > 0 && <div className="git-pop-divider" />}
                    {primaryGroup.length === 0 && (
                      <div className="git-pop-section-label">匹配结果 ({otherGroup.length})</div>
                    )}
                    {otherGroup.map(renderWorktreeRow)}
                  </>
                )}
              </>
            )}
          </div>

          <div className="git-pop-foot">
            <button
              type="button"
              className="btn btn-sm"
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              onClick={onPrune}
              disabled={busy || submitting}
              title="执行 git worktree prune 清理失效的工作树记录"
            >
              <IconTrash size={11} />
              <span>{staleCount > 0 ? `清理失效 (${staleCount})` : '清理失效'}</span>
            </button>
            <button
              type="button"
              className="git-foot-link"
              onClick={() => {
                setOpen(false);
                onOpenGitTab();
              }}
            >
              <IconHistory size={11} />
              <span>Git 管理与历史</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
