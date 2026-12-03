import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { GitBranchInfo, GitRepoOverview, WorktreeInfo } from '../shared/types';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronRight,
  IconGitBranch,
  IconHistory,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconWorktree,
} from './icons';

export interface BranchPopoverProps {
  gitOverview?: GitRepoOverview | null;
  gitError?: string;
  fallbackBranch?: string;
  busy: boolean;
  onOpen?: () => void;
  onSwitchBranch: (opts: {
    branch: string;
    isRemote?: boolean;
    createNew?: boolean;
    baseRef?: string;
  }) => Promise<boolean>;
  onJumpToWorktree: (wt: WorktreeInfo) => void;
  onDeleteBranch: (branch: string, force?: boolean) => Promise<{ ok: boolean; needsForce?: boolean }>;
  onSync: (action: 'fetch' | 'pull' | 'push') => Promise<void>;
  onOpenGitTab: () => void;
}

export function BranchPopover({
  gitOverview,
  gitError,
  fallbackBranch,
  busy,
  onOpen,
  onSwitchBranch,
  onJumpToWorktree,
  onDeleteBranch,
  onSync,
  onOpenGitTab,
}: BranchPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [showRemote, setShowRemote] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [forceDelete, setForceDelete] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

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
        if (showCreateForm) setShowCreateForm(false);
        else setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, showCreateForm]);

  const currentBranch = gitOverview?.currentBranch || fallbackBranch || 'HEAD';
  const localBranches = gitOverview?.localBranches || [];
  const remoteBranches = gitOverview?.remoteBranches || [];
  const worktrees = gitOverview?.worktrees || [];
  const activeWorktreePath = gitOverview?.worktreePath || '';

  const trimmedQuery = query.trim();

  const filteredLocal = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return localBranches;
    return localBranches.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.headSha.toLowerCase().includes(q) ||
        (b.authorName && b.authorName.toLowerCase().includes(q)) ||
        (b.subject && b.subject.toLowerCase().includes(q)),
    );
  }, [localBranches, trimmedQuery]);

  const filteredRemote = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return remoteBranches;
    return remoteBranches.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.shortName.toLowerCase().includes(q) ||
        (b.authorName && b.authorName.toLowerCase().includes(q)) ||
        b.headSha.toLowerCase().includes(q),
    );
  }, [remoteBranches, trimmedQuery]);

  const exactLocalMatch = useMemo(
    () => localBranches.some((b) => b.name === trimmedQuery),
    [localBranches, trimmedQuery],
  );

  const handleSelectLocal = async (b: GitBranchInfo) => {
    if (b.isCurrent) {
      setOpen(false);
      return;
    }
    if (b.checkedOutWorktreePath && b.checkedOutWorktreePath !== activeWorktreePath) {
      const targetWt = worktrees.find((w) => w.path === b.checkedOutWorktreePath);
      if (targetWt) {
        onJumpToWorktree(targetWt);
        setOpen(false);
        return;
      }
    }
    setSubmitting(true);
    try {
      const ok = await onSwitchBranch({ branch: b.name, isRemote: false });
      if (ok) setOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSelectRemote = async (b: GitBranchInfo) => {
    setSubmitting(true);
    try {
      const ok = await onSwitchBranch({ branch: b.name, isRemote: true });
      if (ok) setOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickCreateFromQuery = async () => {
    if (!trimmedQuery) return;
    setSubmitting(true);
    try {
      const ok = await onSwitchBranch({
        branch: trimmedQuery,
        createNew: true,
        baseRef: gitOverview?.isDetached ? undefined : currentBranch,
      });
      if (ok) {
        setQuery('');
        setOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmInlineCreate = async () => {
    const name = newBranchName.trim();
    if (!name) return;
    setSubmitting(true);
    try {
      const ok = await onSwitchBranch({
        branch: name,
        createNew: true,
        baseRef: gitOverview?.isDetached ? undefined : currentBranch,
      });
      if (ok) {
        setNewBranchName('');
        setShowCreateForm(false);
        setOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteClick = async (e: React.MouseEvent, b: GitBranchInfo) => {
    e.stopPropagation();
    if (forceDelete === b.name) {
      setSubmitting(true);
      try {
        const res = await onDeleteBranch(b.name, true);
        if (res.ok) {
          setForceDelete(null);
          setConfirmDelete(null);
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (confirmDelete !== b.name) {
      setConfirmDelete(b.name);
      setForceDelete(null);
      return;
    }
    setSubmitting(true);
    try {
      const res = await onDeleteBranch(b.name, false);
      if (res.ok) {
        setConfirmDelete(null);
      } else if (res.needsForce) {
        setForceDelete(b.name);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const ahead = gitOverview?.ahead || 0;
  const behind = gitOverview?.behind || 0;
  const dirtyCount = gitOverview?.dirtyCount || 0;
  const expandRemote = showRemote || Boolean(trimmedQuery);

  return (
    <div className="wt-pop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`wt-trigger branch-trigger ${open ? 'open' : ''}`}
        onClick={() => {
          setOpen((v) => !v);
          setQuery('');
          setShowCreateForm(false);
          setConfirmDelete(null);
          setForceDelete(null);
        }}
        title={
          `当前分支: ${currentBranch}` +
          (dirtyCount > 0 ? ` · ${dirtyCount} 处未提交改动` : '') +
          (ahead || behind ? ` · 领先 ${ahead} / 落后 ${behind}` : '') +
          ' · 点击切换或新建分支'
        }
      >
        <IconGitBranch size={12} />
        <span className="wt-trigger-label">{currentBranch}</span>
        {dirtyCount > 0 && <span className="branch-dirty-dot" aria-label={`${dirtyCount} 处未提交改动`} />}
        {(ahead > 0 || behind > 0) && (
          <span className="branch-sync-mini">
            {ahead > 0 ? `↑${ahead}` : ''}
            {behind > 0 ? `↓${behind}` : ''}
          </span>
        )}
        <span className={`wt-caret ${open ? 'open' : ''}`}>
          <IconChevronRight size={10} />
        </span>
      </button>

      {open && (
        <div className="wt-popover git-popover-wide" role="dialog" aria-label="Git 分支切换与管理">
          <div className="git-pop-search-bar">
            <div className="search-field" style={{ flex: 1 }}>
              <span className="search-field-icon">
                <IconSearch size={12} />
              </span>
              <input
                className="search-input"
                style={{ height: 29 }}
                placeholder="搜索或输入新分支名..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && trimmedQuery && !exactLocalMatch) {
                    void handleQuickCreateFromQuery();
                  }
                }}
                autoFocus
              />
            </div>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 26, height: 26, flexShrink: 0 }}
              onClick={() => void onSync('fetch')}
              disabled={busy || submitting}
              title="git fetch --all --prune 刷新远程分支"
            >
              <IconRefresh size={12} className={busy ? 'spin' : ''} />
            </button>
          </div>

          <div className="git-pop-quick-create">
            {trimmedQuery && !exactLocalMatch ? (
              <button
                type="button"
                className="git-quick-action"
                disabled={submitting || busy}
                onClick={() => void handleQuickCreateFromQuery()}
              >
                <IconPlus size={12} />
                <span className="git-quick-action-text">
                  基于 {currentBranch} 创建并切换到 &quot;{trimmedQuery}&quot;
                </span>
              </button>
            ) : (
              <button
                type="button"
                className={`git-quick-action ${showCreateForm ? 'active' : ''}`}
                disabled={submitting || busy}
                onClick={() => {
                  setShowCreateForm((v) => !v);
                  setNewBranchName('');
                }}
              >
                <IconPlus size={12} />
                <span className="git-quick-action-text">基于 {currentBranch} 创建新分支...</span>
              </button>
            )}

            {showCreateForm && (
              <div className="git-inline-form">
                <div className="git-inline-form-row">
                  <input
                    className="search-input no-icon"
                    style={{ height: 27, flex: 1 }}
                    placeholder="输入新分支名，如 feat/git-panel"
                    value={newBranchName}
                    onChange={(e) => setNewBranchName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleConfirmInlineCreate();
                      if (e.key === 'Escape') setShowCreateForm(false);
                    }}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="btn btn-accent btn-sm"
                    style={{ height: 27 }}
                    disabled={!newBranchName.trim() || submitting}
                    onClick={() => void handleConfirmInlineCreate()}
                  >
                    {submitting ? '创建中...' : '创建'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {gitError && (
            <div className="git-pop-dirty-notice" style={{ color: 'var(--danger)', background: 'var(--danger-soft)', borderBottomColor: 'var(--danger-border)' }}>
              {gitError}
            </div>
          )}

          {dirtyCount > 0 && (
            <div className="git-pop-dirty-notice">
              当前工作树有 <strong>{dirtyCount}</strong> 处未提交改动（冲突文件可能阻止切换分支）
            </div>
          )}

          <div className="wt-pop-list">
            <div className="git-pop-section-label">本地分支 ({filteredLocal.length})</div>
            {filteredLocal.length === 0 ? (
              <div className="git-pop-empty">无匹配本地分支</div>
            ) : (
              filteredLocal.map((b) => {
                const occupiedElsewhere = Boolean(
                  b.checkedOutWorktreePath && b.checkedOutWorktreePath !== activeWorktreePath,
                );
                const isConfirming = confirmDelete === b.name;
                const isForcing = forceDelete === b.name;
                return (
                  <div
                    key={b.name}
                    role="button"
                    tabIndex={0}
                    className={`wt-pop-item ${b.isCurrent ? 'selected' : ''}`}
                    onClick={() => void handleSelectLocal(b)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleSelectLocal(b);
                      }
                    }}
                    title={
                      occupiedElsewhere
                        ? `该分支已在工作树「${b.checkedOutWorktreeName}」检出 · 点击直接切换到该工作树`
                        : `${b.name} (${b.headSha})${b.subject ? `\n${b.subject}` : ''}`
                    }
                  >
                    <span className={`git-row-lead ${b.isCurrent ? 'active' : ''}`}>
                      {b.isCurrent ? <IconCheck size={12} /> : <IconGitBranch size={12} />}
                    </span>
                    <div className="wt-item-main">
                      <div className="wt-item-top">
                        <span className="wt-item-branch">{b.name}</span>
                        <div className="wt-item-tags">
                          {(b.ahead || 0) > 0 && <span className="wt-mini-tag">↑{b.ahead}</span>}
                          {(b.behind || 0) > 0 && <span className="wt-mini-tag">↓{b.behind}</span>}
                          {occupiedElsewhere && (
                            <span
                              className="wt-mini-tag occupied"
                              title={`已在工作树 ${b.checkedOutWorktreeName} 中检出，点击直达`}
                            >
                              <IconWorktree size={9} />
                              <span>{b.checkedOutWorktreeName}</span>
                            </span>
                          )}
                        </div>
                      </div>
                      <span className="wt-item-path">
                        {[b.authorName, b.committerRelative, b.subject].filter(Boolean).join(' · ') || b.headSha}
                      </span>
                    </div>

                    {!b.isCurrent && !occupiedElsewhere && (
                      <div className="wt-row-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`wt-inline-ico ${isConfirming || isForcing ? 'danger-confirm' : ''}`}
                          disabled={submitting || busy}
                          title={
                            isForcing
                              ? '未合并提交，再次点击强制删除分支 (-D)'
                              : isConfirming
                                ? '再次点击确认删除该本地分支'
                                : '删除本地分支'
                          }
                          onClick={(e) => void handleDeleteClick(e, b)}
                        >
                          {isForcing ? (
                            <span>强制删</span>
                          ) : isConfirming ? (
                            <span>确认?</span>
                          ) : (
                            <IconTrash size={11} />
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {remoteBranches.length > 0 && (
              <>
                <div className="git-pop-divider" />
                <button
                  type="button"
                  className="git-pop-section-toggle"
                  onClick={() => setShowRemote((v) => !v)}
                >
                  <span className={`chevron ${expandRemote ? 'open' : ''}`}>
                    <IconChevronRight size={10} />
                  </span>
                  <span>远程分支 ({filteredRemote.length})</span>
                </button>
                {expandRemote &&
                  (filteredRemote.length === 0 ? (
                    <div className="git-pop-empty">无匹配远程分支</div>
                  ) : (
                    filteredRemote.slice(0, 60).map((b) => (
                      <div
                        key={b.name}
                        role="button"
                        tabIndex={0}
                        className="wt-pop-item"
                        onClick={() => void handleSelectRemote(b)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void handleSelectRemote(b);
                          }
                        }}
                        title={`点击检出远程分支 ${b.name} 为本地跟踪分支 ${b.shortName}`}
                      >
                        <span className="git-row-lead">
                          <IconGitBranch size={12} />
                        </span>
                        <div className="wt-item-main">
                          <div className="wt-item-top">
                            <span className="wt-item-branch">{b.name}</span>
                            <span className="wt-mini-tag">远程</span>
                          </div>
                          <span className="wt-item-path">
                            {b.headSha}
                            {b.committerRelative ? ` · ${b.committerRelative}` : ''}
                            {b.subject ? ` · ${b.subject}` : ''}
                          </span>
                        </div>
                      </div>
                    ))
                  ))}
              </>
            )}
          </div>

          <div className="git-pop-foot">
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                disabled={busy || submitting}
                onClick={() => void onSync('pull')}
                title="git pull --ff-only"
              >
                <IconArrowDown size={10} />
                <span>Pull{behind > 0 ? ` (${behind})` : ''}</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                disabled={busy || submitting}
                onClick={() => void onSync('push')}
                title="推送当前分支到远程"
              >
                <IconArrowUp size={10} />
                <span>Push{ahead > 0 ? ` (${ahead})` : ''}</span>
              </button>
            </div>
            <button
              type="button"
              className="git-foot-link"
              onClick={() => {
                setOpen(false);
                onOpenGitTab();
              }}
            >
              <IconHistory size={11} />
              <span>提交历史</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
