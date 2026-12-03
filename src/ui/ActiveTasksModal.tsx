import React, { useEffect, useState } from 'react';
import type { ProjectKind } from '../shared/types';
import {
  IconCheck,
  IconClock,
  IconPackage,
  IconPlay,
  IconStop,
  IconWrench,
  IconX,
} from './icons';

export type ActiveTaskCategory = 'session' | 'package' | 'maintenance';

export interface ActiveTaskItem {
  key: string;
  id: string;
  category: ActiveTaskCategory;
  projectId?: string;
  projectName: string;
  targetId?: string;
  targetPath?: string;
  kind?: ProjectKind;
  title: string;
  subtitle: string;
  statusText: string;
  dotTone: 'running' | 'busy';
  startedAt: number;
  isStopping?: boolean;
  focusTab: 'console' | 'package' | 'tasks';
}

interface ActiveTasksModalProps {
  open: boolean;
  tasks: ActiveTaskItem[];
  stoppingAll: boolean;
  stoppingKeys: Set<string>;
  onClose: () => void;
  onStopTask: (task: ActiveTaskItem) => void;
  onStopAll: () => void;
  onJumpToTask: (task: ActiveTaskItem) => void;
}

const KIND_LABELS: Record<ProjectKind, string> = {
  flutter: 'Flutter',
  web: 'Web',
  android: 'Android',
  ios: 'iOS',
};

const CATEGORY_LABELS: Record<ActiveTaskCategory, string> = {
  session: '运行',
  package: '打包',
  maintenance: '维护',
};

function formatElapsed(startMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function ActiveTasksModal({
  open,
  tasks,
  stoppingAll,
  stoppingKeys,
  onClose,
  onStopTask,
  onStopAll,
  onJumpToTask,
}: ActiveTasksModalProps) {
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setNowTick(Date.now());
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const hasBusy = tasks.some((t) => t.dotTone === 'busy');

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="task-modal"
        role="dialog"
        aria-modal="true"
        aria-label="运行中任务管理"
      >
        <div className="task-modal-head">
          <div className="task-modal-title-wrap">
            {tasks.length > 0 && (
              <span
                className={`status-dot ${hasBusy ? 'busy' : 'running'} active-blink`}
              />
            )}
            <span className="task-modal-title">进行中的任务</span>
            <span className="count-badge">{tasks.length}</span>
          </div>
          <div className="task-modal-head-actions">
            {tasks.length > 0 && (
              <button
                type="button"
                className="btn btn-stop btn-sm"
                disabled={stoppingAll}
                onClick={onStopAll}
                title="一键停止全部进行中的运行、打包与维护任务"
              >
                <IconStop size={10} />
                <span>{stoppingAll ? '正在关闭...' : '全部关闭'}</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              title="关闭窗口"
              aria-label="关闭窗口"
            >
              <IconX size={13} />
            </button>
          </div>
        </div>

        <div className="task-modal-body">
          {tasks.length === 0 ? (
            <div className="task-modal-empty">
              <span className="task-modal-empty-icon">
                <IconCheck size={18} />
              </span>
              <span className="task-modal-empty-title">当前没有进行中的任务</span>
              <span className="task-modal-empty-sub">
                所有运行会话、打包构建与维护任务均已结束
              </span>
            </div>
          ) : (
            tasks.map((task) => {
              const isItemStopping = stoppingAll || stoppingKeys.has(task.key);
              const canForceKill = task.category === 'session' && task.isStopping && !isItemStopping;
              const canJump = Boolean(task.targetId);

              return (
                <div
                  key={task.key}
                  className={`task-modal-item ${canJump ? 'clickable' : ''}`}
                  onClick={() => {
                    if (canJump) onJumpToTask(task);
                  }}
                >
                  <span
                    className={`status-dot ${task.dotTone === 'running' ? 'running' : 'busy'} active-blink`}
                    style={{ marginTop: 6 }}
                  />
                  <div className="task-modal-item-main">
                    <div className="task-modal-item-top">
                      <span className="task-modal-item-name" title={task.title}>
                        {task.title}
                      </span>
                      <span className={`task-type-pill cat-${task.category}`}>
                        {task.category === 'session' ? (
                          <IconPlay size={9} />
                        ) : task.category === 'package' ? (
                          <IconPackage size={10} />
                        ) : (
                          <IconWrench size={10} />
                        )}
                        <span>{CATEGORY_LABELS[task.category]}</span>
                      </span>
                      {task.kind && (
                        <span className="platform-quiet-tag">{KIND_LABELS[task.kind]}</span>
                      )}
                    </div>
                    <div className="task-modal-item-sub" title={task.subtitle}>
                      <span className="task-modal-item-status">{task.statusText}</span>
                      {task.subtitle && (
                        <>
                          <span className="task-modal-sep">·</span>
                          <span className="task-modal-item-desc">{task.subtitle}</span>
                        </>
                      )}
                    </div>
                    <div className="task-modal-item-meta">
                      <span className="task-modal-elapsed">
                        <IconClock size={10.5} />
                        <span>已运行 {formatElapsed(task.startedAt, nowTick)}</span>
                      </span>
                      {task.targetPath && (
                        <span className="task-modal-path" title={task.targetPath}>
                          {task.targetPath.replace(/^\/Users\/[^/]+/, '~')}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="task-modal-item-actions">
                    <button
                      type="button"
                      className="btn btn-stop btn-sm"
                      disabled={isItemStopping}
                      onClick={(e) => {
                        e.stopPropagation();
                        onStopTask(task);
                      }}
                      title={
                        canForceKill
                          ? '强制结束该进程'
                          : `停止此${CATEGORY_LABELS[task.category]}任务`
                      }
                    >
                      <IconStop size={9.5} />
                      <span>
                        {isItemStopping
                          ? '停止中...'
                          : canForceKill
                            ? '强制结束'
                            : '关闭'}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {tasks.length > 0 && (
          <div className="task-modal-foot">
            <span>点击任务项可切换至对应项目与面板，或点击右侧「关闭」单独结束。</span>
          </div>
        )}
      </div>
    </div>
  );
}
