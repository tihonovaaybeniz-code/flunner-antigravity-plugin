import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  LogEntry,
  LogLevel,
  PackageJobSummary,
  PackageProfile,
  RunnableTarget,
} from '../shared/types';
import {
  IconAlertTriangle,
  IconApkBadge,
  IconCheck,
  IconCopy,
  IconExternalLink,
  IconFolder,
  IconMessagePlus,
  IconPackage,
  IconPlay,
  IconRefresh,
  IconShield,
  IconSmartphone,
  IconSparkles,
  IconStop,
} from './icons';
import {
  buildSinglePackageErrorItem,
  extractSingleErrorContext,
  summarizePackageErrors,
  type PendingContextItem,
} from './errorContext';

const LEVEL_TAGS: Record<LogLevel, string> = {
  info: '[Info]',
  warn: '[Warn]',
  error: '[Error]',
  command: '[Cmd]',
  system: '[Sys]',
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function formatSize(bytes: number): string {
  if (!bytes) return '-';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatElapsed(startMs: number, endMs?: number): string {
  const sec = Math.max(0, Math.round(((endMs || Date.now()) - startMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

interface PackagePanelProps {
  hostPlatform?: string;
  selectedTarget?: RunnableTarget;
  selectedWorktreePath: string;
  selectedDeviceId: string;
  selectedConfig: string;
  activeJob?: PackageJobSummary;
  packageLogs: LogEntry[];
  canMessage: boolean;
  canUpdateContext: boolean;
  addedContextIds: Set<string>;
  callTool: <T>(name: string, args?: Record<string, unknown>) => Promise<T | null>;
  onJobStarted: (job: PackageJobSummary) => void;
  onCopyText: (text: string, label: string) => void;
  onAddToConversation: (item: PendingContextItem) => void;
  onSendToAi: (promptText: string, label: string) => void;
  showToast: (msg: string) => void;
}

export function PackagePanel({
  hostPlatform = 'darwin',
  selectedTarget,
  selectedWorktreePath,
  selectedDeviceId,
  selectedConfig,
  activeJob,
  packageLogs,
  canMessage,
  canUpdateContext,
  addedContextIds,
  callTool,
  onJobStarted,
  onCopyText,
  onAddToConversation,
  onSendToAi,
  showToast,
}: PackagePanelProps) {
  const fileManagerLabel =
    hostPlatform === 'darwin' ? 'Finder' : hostPlatform === 'win32' ? '资源管理器' : '文件管理器';
  const pasteShortcut = hostPlatform === 'darwin' ? '⌘V' : 'Ctrl+V';
  const [profile, setProfile] = useState<PackageProfile | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);

  // Editable packaging form state
  const [format, setFormat] = useState('');
  const [buildName, setBuildName] = useState('');
  const [buildNumber, setBuildNumber] = useState('');
  const [writeVersionToSource, setWriteVersionToSource] = useState(false);
  const [envName, setEnvName] = useState('prod');
  const [flavor, setFlavor] = useState('');
  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  const [channelVersions, setChannelVersions] = useState<Record<string, string>>({});
  const [enableHarden, setEnableHarden] = useState(false);
  const [hardenChannels, setHardenChannels] = useState<string[]>([]);
  const [skipClean, setSkipClean] = useState(false);
  const [busy, setBusy] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [nowTick, setNowTick] = useState(Date.now());
  const logRef = useRef<HTMLDivElement | null>(null);

  const loadProfile = async (target: RunnableTarget, wt: string) => {
    setLoadingProfile(true);
    try {
      const res = await callTool<{ profile: PackageProfile | null }>('app_inspect_package_profile', {
        targetId: target.id,
        worktreePath: wt || undefined,
      });
      if (res?.profile) {
        const p = res.profile;
        setProfile(p);
        setFormat(p.formats[0]?.id || 'build');
        setBuildName(p.currentVersion.buildName);
        setBuildNumber(p.currentVersion.buildNumber);
        setWriteVersionToSource(false);
        setEnvName(p.envs[0] || 'prod');
        setFlavor(p.defaultFlavor || p.brands[0]?.flavor || '');
        setSelectedChannels(p.channels.map((c) => c.name));
        setChannelVersions({});
        setEnableHarden(false);
        setHardenChannels(p.channels.filter((c) => c.name !== 'default').map((c) => c.name));
        setSkipClean(p.envs[0] === 'dev' || p.envs[0] === 'test');
      } else {
        setProfile(null);
      }
    } finally {
      setLoadingProfile(false);
    }
  };

  useEffect(() => {
    if (!selectedTarget) {
      setProfile(null);
      return;
    }
    void loadProfile(selectedTarget, selectedWorktreePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTarget?.id, selectedWorktreePath]);

  // Live timer while job is running
  useEffect(() => {
    if (activeJob?.status !== 'running') return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [activeJob?.status]);

  useEffect(() => {
    if (autoFollow && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [packageLogs, autoFollow]);

  const effectiveVersion = useMemo(() => {
    const n = buildName.trim();
    const b = buildNumber.trim();
    if (!n) return profile?.currentVersion.full || '';
    return selectedTarget?.kind === 'web' || !b ? n : `${n}+${b}`;
  }, [buildName, buildNumber, profile?.currentVersion.full, selectedTarget?.kind]);

  const isChannelMode = format === 'channel-apk' && Boolean(profile?.hasChannelScripts);
  const isRunning = activeJob?.status === 'running';
  const errorSummary = useMemo(
    () => summarizePackageErrors(packageLogs, activeJob),
    [packageLogs, activeJob],
  );
  const hasBuildErrors = Boolean(
    activeJob && (activeJob.status === 'failed' || errorSummary.errorCount > 0),
  );
  const summaryAdded = Boolean(
    errorSummary.contextItem && addedContextIds.has(errorSummary.contextItem.id),
  );

  const toggleChannel = (name: string) => {
    setSelectedChannels((prev) =>
      prev.includes(name) ? prev.filter((c) => c !== name) : [...prev, name],
    );
  };

  const toggleHardenChannel = (name: string) => {
    setHardenChannels((prev) =>
      prev.includes(name) ? prev.filter((c) => c !== name) : [...prev, name],
    );
  };

  const handleBumpBuildNumber = () => {
    const num = parseInt(buildNumber, 10);
    setBuildNumber(String(Number.isFinite(num) ? num + 1 : 1));
  };

  const handleStartBuild = async () => {
    if (!selectedTarget || !profile) return;
    if (isChannelMode && selectedChannels.length === 0) {
      showToast('请至少选择一个打包渠道');
      return;
    }
    setBusy(true);
    try {
      const cleanedOverrides: Record<string, string> = {};
      for (const ch of selectedChannels) {
        const v = channelVersions[ch]?.trim();
        if (v) cleanedOverrides[ch] = v;
      }
      const res = await callTool<{ job?: PackageJobSummary }>('start_package_build', {
        targetId: selectedTarget.id,
        worktreePath: selectedWorktreePath || undefined,
        format,
        buildName: buildName.trim() || undefined,
        buildNumber: selectedTarget.kind === 'web' ? undefined : buildNumber.trim() || undefined,
        writeVersionToSource,
        env: profile.envs.length ? envName : undefined,
        flavor: flavor || undefined,
        channels: isChannelMode ? selectedChannels : undefined,
        channelVersions:
          isChannelMode && Object.keys(cleanedOverrides).length > 0 ? cleanedOverrides : undefined,
        hardenChannels:
          isChannelMode && enableHarden
            ? hardenChannels.filter((c) => selectedChannels.includes(c))
            : undefined,
        skipClean,
        iosScheme: selectedTarget.kind === 'ios' ? selectedConfig || undefined : undefined,
        androidModule: selectedTarget.kind === 'android' ? selectedConfig || undefined : undefined,
      });
      if (res?.job) {
        onJobStarted(res.job);
        showToast(`已启动打包 ${res.job.label} @ ${res.job.version}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCancelBuild = async () => {
    if (!activeJob) return;
    setBusy(true);
    try {
      await callTool('stop_package_build', { jobId: activeJob.id });
      showToast('已发送取消打包指令');
    } finally {
      setBusy(false);
    }
  };

  const handleArtifactAction = async (action: 'reveal' | 'open_dir' | 'install_apk', path: string) => {
    const res = await callTool<{ ok?: boolean; message?: string }>('app_artifact_action', {
      action,
      path,
      deviceId: selectedDeviceId || undefined,
    });
    if (res?.message) showToast(res.message);
  };

  if (!selectedTarget) {
    return (
      <div className="empty-state">
        <div className="empty-card">
          <IconPackage size={32} />
          <div className="empty-title">打包发布</div>
          <span className="empty-meta">请先在左侧选择一个项目目标</span>
        </div>
      </div>
    );
  }

  return (
    <div className="pkg-split">
      {/* LEFT CONFIGURATION PANE */}
      <div className="pkg-config">
        <div className="pkg-config-scroll">
        {/* Card 1: Custom Version */}
        <div className="pkg-card">
          <div className="pkg-card-head">
            <span>自定义版本号</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              {profile?.currentVersion && (
                <span className="wt-tag" title={profile.currentVersion.sourceFile}>
                  源码 {profile.currentVersion.full}
                </span>
              )}
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                onClick={() => void loadProfile(selectedTarget, selectedWorktreePath)}
                disabled={loadingProfile}
                title="重新读取源码版本与渠道配置"
              >
                <IconRefresh size={11} className={loadingProfile ? 'spin' : ''} />
              </button>
            </div>
          </div>

          <div className="ver-row">
            <div className="ver-field" style={{ flex: 1.3 }}>
              <label className="pkg-label">版本名</label>
              <input
                className="search-input no-icon"
                style={{ height: 28 }}
                value={buildName}
                onChange={(e) => setBuildName(e.target.value)}
                placeholder="1.2.0"
                disabled={isRunning}
              />
            </div>

            {selectedTarget.kind !== 'web' && (
              <>
                <span className="ver-plus">+</span>
                <div className="ver-field" style={{ flex: 0.9 }}>
                  <label className="pkg-label">构建号</label>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <input
                      className="search-input no-icon"
                      style={{ height: 28, width: 70 }}
                      value={buildNumber}
                      onChange={(e) => setBuildNumber(e.target.value.replace(/[^\d]/g, ''))}
                      placeholder="12"
                      disabled={isRunning}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ height: 28, padding: '0 7px' }}
                      onClick={handleBumpBuildNumber}
                      disabled={isRunning}
                      title="构建号 +1"
                    >
                      +1
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="pkg-check-row">
            <label className="pkg-check">
              <input
                type="checkbox"
                checked={writeVersionToSource}
                onChange={(e) => setWriteVersionToSource(e.target.checked)}
                disabled={isRunning}
              />
              <span>同时写回 {profile?.currentVersion.sourceFile || '源码版本文件'}（默认仅覆盖本次打包）</span>
            </label>
          </div>
        </div>

        {/* Card 2: Format, Environment & Options */}
        <div className="pkg-card">
          <div className="pkg-card-head">
            <span>构建方式与环境</span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            <select
              className="select-box rect"
              style={{ maxWidth: 'none', width: '100%' }}
              value={format}
              onChange={(e) => setFormat(e.target.value)}
              disabled={isRunning || !profile}
            >
              {(profile?.formats || []).map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>

            {profile && profile.envs.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="pkg-label">打包环境</span>
                <div className="segmented-inline">
                  {profile.envs.map((e) => (
                    <button
                      type="button"
                      key={e}
                      className={`seg-inline-btn ${envName === e ? 'active' : ''}`}
                      onClick={() => {
                        setEnvName(e);
                        setSkipClean(e === 'dev' || e === 'test');
                      }}
                      disabled={isRunning}
                    >
                      {e === 'prod' ? '正式 prod' : e === 'dev' ? '开发 dev' : '测试 test'}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {profile && profile.brands.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="pkg-label">品牌 Flavor</span>
                <select
                  className="select-box rect"
                  style={{ maxWidth: 180 }}
                  value={flavor}
                  onChange={(e) => setFlavor(e.target.value)}
                  disabled={isRunning}
                >
                  {profile.brands.map((b) => (
                    <option key={b.flavor} value={b.flavor}>
                      {b.displayName} ({b.flavor})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="pkg-check-row" style={{ gap: 14 }}>
              {selectedTarget.kind !== 'web' && (
                <label className="pkg-check">
                  <input
                    type="checkbox"
                    checked={skipClean}
                    onChange={(e) => setSkipClean(e.target.checked)}
                    disabled={isRunning}
                  />
                  <span>跳过 Clean（增量提速）</span>
                </label>
              )}

              {isChannelMode && profile?.hasHardenScript && (
                <label className="pkg-check">
                  <input
                    type="checkbox"
                    checked={enableHarden}
                    onChange={(e) => setEnableHarden(e.target.checked)}
                    disabled={isRunning}
                  />
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <IconShield size={11} />
                    <span>构建后市场加固</span>
                  </span>
                </label>
              )}
            </div>
          </div>
        </div>

        {/* Card 3: Store Channels & Per-channel Custom Version */}
        {isChannelMode && profile && profile.channels.length > 0 && (
          <div className="pkg-card">
            <div className="pkg-card-head">
              <span style={{ whiteSpace: 'nowrap' }}>渠道 ({selectedChannels.length}/{profile.channels.length})</span>
              <div style={{ display: 'flex', gap: 3, flexShrink: 0 }}>
                <button
                  type="button"
                  className="seg-inline-btn"
                  style={{ height: 20, fontSize: 10.5 }}
                  onClick={() => setSelectedChannels(profile.channels.map((c) => c.name))}
                  disabled={isRunning}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="seg-inline-btn"
                  style={{ height: 20, fontSize: 10.5 }}
                  onClick={() =>
                    setSelectedChannels(
                      profile.channels.some((c) => c.name === 'default') ? ['default'] : [profile.channels[0].name],
                    )
                  }
                  disabled={isRunning}
                >
                  仅默认
                </button>
                <button
                  type="button"
                  className="seg-inline-btn"
                  style={{ height: 20, fontSize: 10.5 }}
                  onClick={() =>
                    setSelectedChannels(profile.channels.filter((c) => c.name !== 'default').map((c) => c.name))
                  }
                  disabled={isRunning}
                >
                  仅商店
                </button>
                <button
                  type="button"
                  className="seg-inline-btn"
                  style={{ height: 20, fontSize: 10.5 }}
                  onClick={() => setSelectedChannels([])}
                  disabled={isRunning}
                >
                  清空
                </button>
              </div>
            </div>

            <div className="channel-list">
              {profile.channels.map((ch) => {
                const checked = selectedChannels.includes(ch.name);
                const hardenChecked = hardenChannels.includes(ch.name);
                return (
                  <div key={ch.name} className={`channel-row ${checked ? 'checked' : ''}`}>
                    <label className="pkg-check" style={{ flex: 1, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleChannel(ch.name)}
                        disabled={isRunning}
                      />
                      <span className="channel-name">{ch.label}</span>
                      <span className="channel-code">{ch.name}</span>
                    </label>

                    {enableHarden && checked && (
                      <button
                        type="button"
                        className={`harden-pill ${hardenChecked ? 'on' : ''}`}
                        onClick={() => toggleHardenChannel(ch.name)}
                        disabled={isRunning}
                        title="点击切换该渠道是否执行市场加固"
                      >
                        <IconShield size={10} />
                        <span>加固</span>
                      </button>
                    )}

                    {profile.supportsVersionFlag && checked && (
                      <input
                        className="channel-ver-input"
                        placeholder={effectiveVersion || '跟随全局'}
                        value={channelVersions[ch.name] || ''}
                        onChange={(e) =>
                          setChannelVersions((prev) => ({ ...prev, [ch.name]: e.target.value }))
                        }
                        disabled={isRunning}
                        title={`单独覆盖「${ch.label}」版本号（留空跟随全局 ${effectiveVersion}；同版本自动共用一次底包编译）`}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            {profile.supportsVersionFlag && (
              <span style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                同一版本号仅完整编译 1 次底包再按渠道盖章；右侧留空则沿用全局版本。
              </span>
            )}
          </div>
        )}

        </div>

        {/* Sticky Action CTA */}
        <div className="pkg-config-foot">
          {!isRunning ? (
            <button
              type="button"
              className="btn btn-run btn-full rect"
              style={{ height: 35 }}
              disabled={busy || loadingProfile || !profile}
              onClick={() => void handleStartBuild()}
            >
              <IconPlay size={11} />
              <span>开始打包 {effectiveVersion ? `· ${effectiveVersion}` : ''}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-stop btn-full"
              style={{ height: 34 }}
              disabled={busy}
              onClick={() => void handleCancelBuild()}
            >
              <IconStop size={10} />
              <span>取消打包 · {formatElapsed(activeJob.startedAt, nowTick)}</span>
            </button>
          )}
        </div>
      </div>

      {/* RIGHT BUILD LOGS & ARTIFACTS PANE */}
      <div className="pkg-output">
        <div className="subtoolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
            <span
              className={`status-dot ${
                activeJob?.status === 'running'
                  ? 'starting'
                  : activeJob?.status === 'succeeded'
                    ? 'running'
                    : activeJob?.status === 'failed'
                      ? 'error'
                      : ''
              }`}
            />
            <span
              style={{
                fontWeight: 550,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
              title={activeJob?.currentStep}
            >
              {activeJob
                ? `${activeJob.currentStep} (${formatElapsed(activeJob.startedAt, activeJob.finishedAt || nowTick)})`
                : `${selectedTarget.label} · 打包输出`}
            </span>
          </div>

          <div style={{ display: 'flex', gap: 5, flexShrink: 0, flexWrap: 'wrap' }}>
            {activeJob?.outputDir && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleArtifactAction('open_dir', activeJob.outputDir!)}
                title={`在 ${fileManagerLabel} 中打开产物目录`}
              >
                <IconFolder size={12} />
                <span>产物目录</span>
              </button>
            )}
            {activeJob && !hasBuildErrors && errorSummary.contextItem && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onAddToConversation(errorSummary.contextItem!)}
                title={
                  canUpdateContext
                    ? '将当前打包日志上下文添加到对话输入框（支持多条累积，不自动发送）'
                    : '当前为全局视图，点击将复制整理好的打包日志诊断内容以便粘贴到对话'
                }
              >
                {summaryAdded ? <IconCheck size={12} /> : <IconMessagePlus size={12} />}
                <span>{summaryAdded ? '已添加到对话' : '添加到对话'}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={packageLogs.length === 0}
              onClick={() =>
                onCopyText(
                  packageLogs.map((l) => `[${formatTime(l.ts)}] ${l.text}`).join('\n'),
                  '打包日志',
                )
              }
              title="复制完整打包日志"
            >
              <IconCopy size={12} />
              <span>复制</span>
            </button>
          </div>
        </div>

        {/* Common Packaging Error Quick-Add Banner */}
        {hasBuildErrors && errorSummary.contextItem && (
          <div className="pkg-error-banner">
            <div className="pkg-error-banner-info">
              <div className="pkg-error-banner-head">
                <span className="pkg-error-title">
                  <IconAlertTriangle size={13} />
                  <span>
                    {errorSummary.errorCount > 0
                      ? `检测到 ${errorSummary.errorCount} 条打包报错`
                      : '打包任务失败'}
                  </span>
                </span>
                {errorSummary.categories.map((cat) => (
                  <span key={cat} className="pkg-error-tag">
                    {cat}
                  </span>
                ))}
              </div>
              {errorSummary.primaryError && (
                <div className="pkg-error-preview" title={errorSummary.primaryError}>
                  {errorSummary.primaryError}
                </div>
              )}
            </div>
            <div className="pkg-error-banner-actions">
              <button
                type="button"
                className={`btn btn-sm ${summaryAdded ? 'btn-added' : 'btn-ai'}`}
                onClick={() => onAddToConversation(errorSummary.contextItem!)}
                title={
                  canUpdateContext
                    ? '将本次打包报错及代码上下文添加到对话输入框（支持多条累积，可补充说明后再发）'
                    : `当前为全局视图，点击将复制整理好的报错诊断提示词，去对话 ${pasteShortcut} 粘贴即可`
                }
              >
                {summaryAdded ? <IconCheck size={12} /> : <IconMessagePlus size={12} />}
                <span>{summaryAdded ? '已添加到对话' : '添加到对话'}</span>
              </button>
              {canMessage && (
                <button
                  type="button"
                  className="btn btn-ai btn-sm"
                  onClick={() => onSendToAi(errorSummary.contextItem!.promptText, '打包报错')}
                  title="立即将本次打包报错发送给当前对话中的 AI 排查修复"
                >
                  <IconSparkles size={12} />
                  <span>发给 AI 排查</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onCopyText(errorSummary.snippet || errorSummary.primaryError, '打包报错摘要')}
                title="仅复制提取出的错误日志与上下文（不含常规 Info 日志）"
              >
                <IconCopy size={11} />
                <span>复制报错</span>
              </button>
            </div>
          </div>
        )}

        {/* Build Logs */}
        {!activeJob ? (
          <div className="empty-state">
            <div className="empty-card">
              <IconPackage size={32} />
              <div className="empty-title">{selectedTarget.label} · 打包发布</div>
              <span className="empty-meta">
                在左侧设置自定义版本号（支持全局版本或单渠道独立版本）、环境与渠道，点击「开始打包」即可实时查看构建进度与输出产物。
              </span>
            </div>
          </div>
        ) : (
          <div
            ref={logRef}
            className="console-scroll"
            onScroll={(e) => {
              const el = e.currentTarget;
              const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
              if (autoFollow !== nearBottom) setAutoFollow(nearBottom);
            }}
          >
            {packageLogs.length === 0 ? (
              <div style={{ color: 'var(--text-3)', padding: 12 }}>正在启动打包脚本...</div>
            ) : (
              packageLogs.map((entry, idx) => {
                const canQuickAction = entry.level === 'error' || entry.level === 'warn';
                const rowContextId = `pkg:${activeJob.id}:row:${entry.seq}`;
                const rowAdded = canQuickAction && addedContextIds.has(rowContextId);
                return (
                  <div
                    key={entry.seq}
                    className={`log-row level-${entry.level}${rowAdded ? ' has-added' : ''}`}
                  >
                    <span className="log-ts">{formatTime(entry.ts)}</span>
                    <span className={`log-lvl-tag ${entry.level}`}>{LEVEL_TAGS[entry.level]}</span>
                    <span className="log-text">{entry.text}</span>
                    {canQuickAction && (
                      <span className="log-row-actions">
                        <button
                          type="button"
                          className={`log-act-btn${rowAdded ? ' added' : ''}`}
                          onClick={() =>
                            onAddToConversation(buildSinglePackageErrorItem(packageLogs, idx, activeJob))
                          }
                          title={
                            canUpdateContext
                              ? '将此条报错及前后代码上下文添加到对话（支持多条累积）'
                              : '当前为全局视图，点击复制此条报错及上下文诊断提示词'
                          }
                        >
                          {rowAdded ? <IconCheck size={10} /> : <IconMessagePlus size={10} />}
                          <span>{rowAdded ? '已添加' : '添加到对话'}</span>
                        </button>
                        <button
                          type="button"
                          className="log-act-btn icon-only"
                          onClick={() => {
                            const { snippet } = extractSingleErrorContext(packageLogs, idx);
                            onCopyText(snippet || entry.text, '单条报错');
                          }}
                          title="复制此条报错及相邻代码上下文"
                          aria-label="复制此条报错及上下文"
                        >
                          <IconCopy size={10} />
                        </button>
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Output Artifacts Drawer */}
        {activeJob && activeJob.artifacts.length > 0 && (
          <div className="artifacts-panel">
            <div className="artifacts-head">
              <span>打包产物 ({activeJob.artifacts.length})</span>
              <span style={{ color: 'var(--text-3)', fontWeight: 400 }}>{activeJob.version}</span>
            </div>
            <div className="artifacts-list">
              {activeJob.artifacts.map((art) => (
                <div key={art.path} className="artifact-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                    {art.ext === '.apk' ? <IconApkBadge size={30} /> : <IconPackage size={18} />}
                    <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span className="artifact-name" title={art.path}>
                          {art.name}
                        </span>
                        {art.hardened && <span className="hardened-tag">已加固</span>}
                      </div>
                      <div className="artifact-meta">
                        版本: {activeJob.version}
                        {art.channel ? ` · 渠道: ${art.channel}` : ''} · 大小: {formatSize(art.sizeBytes)}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                    {art.ext === '.apk' && (
                      <button
                        type="button"
                        className="btn btn-accent btn-sm rect"
                        onClick={() => void handleArtifactAction('install_apk', art.path)}
                        title="通过 adb install -r 一键安装到当前设备"
                      >
                        <IconSmartphone size={11} />
                        <span>安装</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm rect"
                      onClick={() => void handleArtifactAction('reveal', art.path)}
                      title={`在 ${fileManagerLabel} 中定位该产物`}
                    >
                      <IconExternalLink size={11} />
                      <span>定位</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
