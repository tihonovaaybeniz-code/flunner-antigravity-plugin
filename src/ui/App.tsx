import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyDocumentTheme,
  applyHostStyleVariables,
  type App,
} from '@modelcontextprotocol/ext-apps';
import { useApp } from '@modelcontextprotocol/ext-apps/react';
import type {
  CryptoKeyStatus,
  DecryptionSource,
  DeviceInfo,
  GitRepoOverview,
  LogEntry,
  LogLevel,
  MaintenanceTaskSummary,
  NetworkEntryDetail,
  NetworkEntrySummary,
  NetworkSource,
  PackageJobSummary,
  PollStateResult,
  ProjectEntry,
  ProjectKind,
  RunnableTarget,
  SavedPrefs,
  SessionSummary,
  WorkbenchBootstrap,
  WorktreeInfo,
} from '../shared/types';
import {
  IconChevronRight,
  IconClock,
  IconCode,
  IconCollapseAll,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconFlunnerLogo,
  IconFolder,
  IconGitBranch,
  IconHelp,
  IconKey,
  IconLayers,
  IconLock,
  IconPaperclip,
  IconPlatform,
  IconPlay,
  IconPlus,
  IconRadio,
  IconRefresh,
  IconRerun,
  IconRotateCw,
  IconSearch,
  IconSmartphone,
  IconSparkles,
  IconStop,
  IconTerminal,
  IconTrash,
  IconUnlock,
  IconWrench,
  IconX,
  IconZap,
} from './icons';
import { CodeViewer } from './jsonHighlight';
import {
  formatCombinedModelContext,
  type PendingContextItem,
} from './errorContext';
import { NetworkGuide } from './NetworkGuide';
import { PackagePanel } from './PackagePanel';
import { WorktreePopover } from './WorktreePopover';
import { BranchPopover } from './BranchPopover';
import { DevicePopover } from './DevicePopover';
import { GitPanel } from './GitPanel';
import { ActiveTasksModal, type ActiveTaskItem } from './ActiveTasksModal';

type TabKey = 'console' | 'network' | 'package' | 'git' | 'tasks';
type NetDetailTab = 'overview' | 'headers' | 'request' | 'response';

const SIDEBAR_DEFAULT_WIDTH = 238;
const NETWORK_SOURCE_LABELS: Record<NetworkSource, string> = {
  'vm-service': 'Dart VM Service',
  umekit: 'UmeKit',
  cdp: 'Browser CDP',
  'node-hook': 'Node Hook',
  proxy: 'Local Proxy',
  console: 'Console Log',
};
const SIDEBAR_MIN_WIDTH = 180;
const SIDEBAR_MAX_WIDTH = 480;
const SIDEBAR_COMPACT_THRESHOLD = 218;
const MAIN_MIN_WIDTH = 380;
const SIDEBAR_WIDTH_STORAGE_KEY = 'flunner.sidebarWidth';

function getEffectiveMaxSidebarWidth(shellWidth: number): number {
  if (!Number.isFinite(shellWidth) || shellWidth <= 0) return SIDEBAR_MAX_WIDTH;
  const byMainMin = shellWidth - MAIN_MIN_WIDTH;
  const byRatio = Math.floor(shellWidth * 0.5);
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, byMainMin, byRatio));
}

function clampSidebarWidth(width: number, shellWidth: number): number {
  const maxW = getEffectiveMaxSidebarWidth(shellWidth);
  return Math.round(Math.min(maxW, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function readCachedSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, parsed)));
    }
  } catch {
    // Sandboxed iframe may restrict localStorage
  }
  return SIDEBAR_DEFAULT_WIDTH;
}

function writeCachedSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // ignore storage restrictions
  }
}

const KIND_LABELS: Record<ProjectKind, string> = {
  flutter: 'Flutter',
  web: 'Web',
  android: 'Android',
  ios: 'iOS',
};

const DEVICE_PLATFORM_LABELS: Record<DeviceInfo['platform'], string> = {
  android: 'Android',
  ios: 'iOS',
  web: 'Web',
  macos: 'macOS',
  desktop: 'Desktop',
  other: 'Device',
};

function isDeviceCompatibleWithTarget(
  d: DeviceInfo,
  target: RunnableTarget,
  activeDeviceIds?: Set<string>,
): boolean {
  if (!d.supportedKinds.includes(target.kind)) return false;
  if (activeDeviceIds?.has(d.id)) return true;
  if (target.kind === 'flutter' && target.flutterPlatforms?.length) {
    if (d.platform === 'android') return target.flutterPlatforms.includes('android');
    if (d.platform === 'ios') return target.flutterPlatforms.includes('ios');
    if (d.platform === 'web') return target.flutterPlatforms.includes('web');
    if (d.platform === 'macos') return target.flutterPlatforms.includes('macos');
    if (d.platform === 'desktop') {
      return (
        target.flutterPlatforms.includes('windows') ||
        target.flutterPlatforms.includes('linux')
      );
    }
  }
  return true;
}

const LEVEL_TAGS: Record<LogLevel, string> = {
  info: '[Info]',
  warn: '[Warn]',
  error: '[Error]',
  command: '[Cmd]',
  system: '[Sys]',
};

const DECRYPT_LABELS: Record<DecryptionSource, string> = {
  none: '未解密',
  umekit: 'UmeKit 内存明文',
  console: '控制台日志融合',
  'local-rsa': '本地 RSA 私钥解密',
};

function isSessionLive(status?: SessionSummary['status']): boolean {
  return status === 'running' || status === 'starting' || status === 'reloading' || status === 'stopping';
}

function normalizeUiPath(p: string, isWindows: boolean): string {
  const trimmed = p.replace(/[\\/]+$/, '');
  return isWindows ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed;
}

function pathsEqualUi(a?: string, b?: string, isWindows = false): boolean {
  if (!a || !b) return false;
  return normalizeUiPath(a, isWindows) === normalizeUiPath(b, isWindows);
}

function findPreferredSession(
  list: SessionSummary[],
  targetPath: string,
  kind: ProjectKind | undefined,
  isWindows: boolean,
): SessionSummary | undefined {
  const matches = list.filter(
    (s) => pathsEqualUi(s.targetPath, targetPath, isWindows) && (!kind || s.kind === kind),
  );
  return matches.find((s) => isSessionLive(s.status)) || matches[0];
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatBytes(n?: number): string {
  if (n === undefined || n === null) return '-';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(2)}MB`;
}

function renderHighlighted(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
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

function ToggleSwitch({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="toggle-wrap"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
    >
      <span className={`toggle-track ${checked ? 'on' : ''}`}>
        <span className="toggle-thumb" />
      </span>
      <span>{label}</span>
    </button>
  );
}

export function AppView() {
  const [hostPlatform, setHostPlatform] = useState<string>(() => {
    if (typeof navigator !== 'undefined') {
      const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
      if (ua.includes('win')) return 'win32';
      if (ua.includes('linux')) return 'linux';
    }
    return 'darwin';
  });
  const isMacHost = hostPlatform === 'darwin';
  const isWindowsHost = hostPlatform === 'win32';
  const fileManagerLabel = isMacHost ? 'Finder' : isWindowsHost ? '资源管理器' : '文件管理器';
  const pasteShortcut = isMacHost ? '⌘V' : 'Ctrl+V';
  const systemProxyShortLabel = isMacHost ? 'macOS 代理' : isWindowsHost ? 'Windows 代理' : '系统代理';

  const [projects, setProjects] = useState<ProjectEntry[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [prefs, setPrefs] = useState<SavedPrefs>({
    customFolders: [],
    selectedDevicesByKind: {},
    selectedConfigsByTarget: {},
    selectedWorktreesByTarget: {},
    recentTargetIds: [],
  });

  const [projectSearch, setProjectSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | ProjectKind>('all');
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [selectedTargetId, setSelectedTargetId] = useState<string>('');
  const [selectedWorktreePath, setSelectedWorktreePath] = useState<string>('');
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [activeTab, setActiveTab] = useState<TabKey>('console');

  const [iosSchemesByTarget, setIosSchemesByTarget] = useState<Record<string, string[]>>({});
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [selectedConfig, setSelectedConfig] = useState<string>('');

  // Console state
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logSearch, setLogSearch] = useState('');
  const [logSearchMode, setLogSearchMode] = useState<'filter' | 'highlight'>('filter');
  const [logLevel, setLogLevel] = useState<'all' | LogLevel>('all');
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [hideHttpLogs, setHideHttpLogs] = useState(false);
  const [autoFollowLogs, setAutoFollowLogs] = useState(true);
  const consoleRef = useRef<HTMLDivElement | null>(null);

  // Network state
  const [network, setNetwork] = useState<NetworkEntrySummary[]>([]);
  const [netSearch, setNetSearch] = useState('');
  const [autoFollowNet, setAutoFollowNet] = useState(true);
  const [selectedNetId, setSelectedNetId] = useState<string>('');
  const [selectedNetDetail, setSelectedNetDetail] = useState<NetworkEntryDetail | null>(null);
  const [netDetailTab, setNetDetailTab] = useState<NetDetailTab>('response');
  const [payloadViewMode, setPayloadViewMode] = useState<'plain' | 'wire'>('plain');
  const [manualVmUri, setManualVmUri] = useState('');
  const [manualCdpEndpoint, setManualCdpEndpoint] = useState('');
  const [cryptoKeyStatus, setCryptoKeyStatus] = useState<CryptoKeyStatus>({ configured: false });
  const [showRsaPanel, setShowRsaPanel] = useState(false);
  const [showNetGuide, setShowNetGuide] = useState(false);
  const [rsaKeyInput, setRsaKeyInput] = useState('');
  const netListRef = useRef<HTMLDivElement | null>(null);

  // Packaging state (strictly scoped to active target)
  const [packageJobs, setPackageJobs] = useState<PackageJobSummary[]>([]);
  const [packageLogs, setPackageLogs] = useState<LogEntry[]>([]);
  const [activeMaintenanceTasks, setActiveMaintenanceTasks] = useState<MaintenanceTaskSummary[]>([]);
  const lastPkgLogSeqRef = useRef(0);
  const selectedTargetIdRef = useRef('');
  const effectiveTargetPathRef = useRef('');
  const pendingJumpRef = useRef<{
    targetId: string;
    worktreePath?: string;
    deviceId?: string;
    configName?: string;
  } | null>(null);

  // Git overview state (scoped to active target + worktree)
  const [gitOverview, setGitOverview] = useState<GitRepoOverview | null>(null);
  const [gitOverviewError, setGitOverviewError] = useState<string>('');
  const [loadingGitOverview, setLoadingGitOverview] = useState(false);
  const gitOverviewReqIdRef = useRef(0);

  // Active tasks modal & stop controls
  const [showTasksModal, setShowTasksModal] = useState(false);
  const [stoppingAllTasks, setStoppingAllTasks] = useState(false);
  const [stoppingTaskKeys, setStoppingTaskKeys] = useState<Set<string>>(() => new Set());
  const [pendingMaintenanceKeys, setPendingMaintenanceKeys] = useState<Set<string>>(() => new Set());

  // Custom folder & UI feedback
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderInput, setNewFolderInput] = useState('');
  const [busyAction, setBusyAction] = useState<string>('');
  const [toast, setToast] = useState<string>('');
  const [bootstrapped, setBootstrapped] = useState(false);

  // Resizable left sidebar state
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readCachedSidebarWidth());
  const [shellWidth, setShellWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const sidebarDragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
  } | null>(null);

  // Host capabilities & accumulated conversation context
  const [canMessage, setCanMessage] = useState(false);
  const [canUpdateContext, setCanUpdateContext] = useState(false);
  const [canOpenLinks, setCanOpenLinks] = useState(false);
  const [pendingContextItems, setPendingContextItems] = useState<PendingContextItem[]>([]);
  const pendingContextRef = useRef<PendingContextItem[]>([]);
  pendingContextRef.current = pendingContextItems;
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Polling refs
  const lastLogSeqRef = useRef(0);
  const lastNetSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const sessionMutationEpochRef = useRef(0);
  const pollTickRef = useRef<(() => Promise<void>) | null>(null);
  const activeSessionIdRef = useRef('');
  activeSessionIdRef.current = activeSessionId;

  // Device real-time refresh state & refs
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const deviceRefreshSeqRef = useRef(0);
  const visibleDeviceRefreshSeqRef = useRef(0);
  const deviceRefreshInFlightRef = useRef(false);
  const lastDeviceRefreshAtRef = useRef(0);
  const lastFullDeviceRefreshAtRef = useRef(0);
  const selectedTargetKindRef = useRef<ProjectKind | undefined>(undefined);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast((cur) => (cur === msg ? '' : cur));
    }, msg.length > 22 ? 3800 : 2600);
  }, []);

  const applyBootstrap = useCallback((data: WorkbenchBootstrap) => {
    if (data.hostPlatform) setHostPlatform(data.hostPlatform);
    setProjects(data.projects || []);
    setDevices(data.devices || []);
    const now = Date.now();
    lastDeviceRefreshAtRef.current = now;
    lastFullDeviceRefreshAtRef.current = now;
    setSessions(data.sessions || []);
    if (data.prefs) {
      setPrefs(data.prefs);
      if (
        typeof data.prefs.sidebarWidth === 'number' &&
        Number.isFinite(data.prefs.sidebarWidth) &&
        !sidebarDragRef.current
      ) {
        const restored = Math.round(
          Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, data.prefs.sidebarWidth)),
        );
        setSidebarWidth(restored);
        writeCachedSidebarWidth(restored);
      }
    }
    if (data.focusTab) setActiveTab(data.focusTab);
    if (data.cryptoKeyStatus) setCryptoKeyStatus(data.cryptoKeyStatus);
    if (data.packageJobs) setPackageJobs(data.packageJobs);
    if (data.maintenanceTasks) setActiveMaintenanceTasks(data.maintenanceTasks);

    const allTargets = (data.projects || []).flatMap((p) => p.targets);
    const chosenId =
      data.focusTargetId ||
      data.prefs?.selectedTargetId ||
      data.sessions?.[0]?.targetId ||
      allTargets[0]?.id ||
      '';
    setSelectedTargetId((prev) => {
      const nextTargetId = data.focusTargetId || prev || chosenId;
      const matchSess = (data.sessions || []).find((s) => s.targetId === nextTargetId);
      setActiveSessionId(matchSess ? matchSess.id : '');
      return nextTargetId;
    });
    setBootstrapped(true);
  }, []);

  const syncHostTheme = useCallback((ctx: ReturnType<App['getHostContext']>) => {
    if (!ctx) return;
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  }, []);

  const { app, isConnected, error } = useApp({
    appInfo: { name: 'flunner-workbench', version: '0.1.0' },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        const sc = result?.structuredContent as unknown as WorkbenchBootstrap | undefined;
        if (sc && Array.isArray(sc.projects)) {
          applyBootstrap(sc);
        }
      };
      createdApp.onhostcontextchanged = (ctx) => {
        syncHostTheme(ctx);
      };
    },
  });

  const callTool = useCallback(
    async <T,>(name: string, args: Record<string, unknown> = {}): Promise<T | null> => {
      if (!app) return null;
      try {
        const res = await app.callServerTool({ name, arguments: args });
        if (res.isError) {
          const errText =
            (res.content?.[0] && 'text' in res.content[0] ? res.content[0].text : null) ||
            `${name} failed`;
          showToast(errText);
          return (res.structuredContent as unknown as T) ?? null;
        }
        return (res.structuredContent as unknown as T) ?? null;
      } catch (err) {
        showToast((err as Error).message);
        return null;
      }
    },
    [app, showToast],
  );

  const refreshDevices = useCallback(
    async (opts?: { full?: boolean; silent?: boolean; showFeedback?: boolean }) => {
      if (!app || !isConnected) return;
      const silent = Boolean(opts?.silent);
      const wantFull = Boolean(opts?.full);
      // Avoid overlapping silent background probes with an already running device scan
      if (silent && deviceRefreshInFlightRef.current) return;

      const seq = ++deviceRefreshSeqRef.current;
      deviceRefreshInFlightRef.current = true;
      if (!silent) {
        visibleDeviceRefreshSeqRef.current = seq;
        setRefreshingDevices(true);
      }

      const fetchDeviceList = async (fast: boolean) => {
        if (!silent) {
          return callTool<{ devices?: DeviceInfo[]; fullProbe?: boolean }>('list_devices', {
            refresh: true,
            fast,
          });
        }
        try {
          const res = await app.callServerTool({
            name: 'list_devices',
            arguments: { refresh: true, fast },
          });
          if (res.isError) return null;
          return (res.structuredContent as unknown as { devices?: DeviceInfo[]; fullProbe?: boolean }) ?? null;
        } catch {
          return null;
        }
      };

      try {
        const firstRes = await fetchDeviceList(!wantFull);
        if (seq !== deviceRefreshSeqRef.current) return;
        if (firstRes?.devices) {
          setDevices(firstRes.devices);
          const now = Date.now();
          lastDeviceRefreshAtRef.current = now;
          if (firstRes.fullProbe) {
            lastFullDeviceRefreshAtRef.current = now;
          }
        }
        if (opts?.showFeedback) {
          showToast(`已刷新设备列表 (${firstRes?.devices?.length ?? 0})`);
        }

        // For Flutter targets on interactive refresh, follow up with a full Flutter probe
        // when fast native probing finished first and full Flutter metadata is stale.
        const shouldFollowUpFull =
          !wantFull &&
          !silent &&
          !firstRes?.fullProbe &&
          selectedTargetKindRef.current === 'flutter' &&
          Date.now() - lastFullDeviceRefreshAtRef.current > 20000;

        if (shouldFollowUpFull) {
          const fullRes = await fetchDeviceList(false);
          if (seq !== deviceRefreshSeqRef.current) return;
          if (fullRes?.devices) {
            setDevices(fullRes.devices);
            const now = Date.now();
            lastDeviceRefreshAtRef.current = now;
            lastFullDeviceRefreshAtRef.current = now;
          }
        }
      } finally {
        if (seq === deviceRefreshSeqRef.current) {
          deviceRefreshInFlightRef.current = false;
        }
        if (!silent && visibleDeviceRefreshSeqRef.current === seq) {
          setRefreshingDevices(false);
        }
      }
    },
    [app, isConnected, callTool, showToast],
  );

  const persistSidebarWidth = useCallback(
    (width: number) => {
      const clamped = Math.round(
        Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)),
      );
      writeCachedSidebarWidth(clamped);
      setPrefs((prev) => ({ ...prev, sidebarWidth: clamped }));
      if (app) {
        void app
          .callServerTool({ name: 'app_save_prefs', arguments: { sidebarWidth: clamped } })
          .catch(() => {
            // Silent fallback if older server instance has not been reloaded yet
          });
      }
    },
    [app],
  );

  useEffect(() => {
    const el = shellRef.current;
    const syncWidth = () => {
      const next = el?.clientWidth || window.innerWidth;
      if (next > 0) setShellWidth(next);
    };
    syncWidth();
    if (typeof ResizeObserver !== 'undefined' && el) {
      const ro = new ResizeObserver(syncWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', syncWidth);
    return () => window.removeEventListener('resize', syncWidth);
  }, []);

  const effectiveMaxSidebarWidth = useMemo(
    () => getEffectiveMaxSidebarWidth(shellWidth),
    [shellWidth],
  );
  const effectiveSidebarWidth = useMemo(
    () => clampSidebarWidth(sidebarWidth, shellWidth),
    [sidebarWidth, shellWidth],
  );

  useEffect(() => {
    if (!isResizingSidebar) return;

    const handleMove = (e: PointerEvent) => {
      const drag = sidebarDragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      const curShellWidth = shellRef.current?.clientWidth || window.innerWidth;
      const next = clampSidebarWidth(drag.startWidth + (e.clientX - drag.startX), curShellWidth);
      drag.latestWidth = next;
      setSidebarWidth(next);
    };

    const finishDrag = (pointerId?: number) => {
      const drag = sidebarDragRef.current;
      if (!drag) return;
      if (pointerId !== undefined && pointerId !== drag.pointerId) return;
      sidebarDragRef.current = null;
      setIsResizingSidebar(false);
      if (drag.latestWidth !== drag.startWidth) {
        persistSidebarWidth(drag.latestWidth);
      }
    };

    const handleUp = (e: PointerEvent) => finishDrag(e.pointerId);
    const handleBlur = () => finishDrag();

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [isResizingSidebar, persistSidebarWidth]);

  const handleSidebarResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }
      sidebarDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidth: effectiveSidebarWidth,
        latestWidth: effectiveSidebarWidth,
      };
      setIsResizingSidebar(true);
    },
    [effectiveSidebarWidth],
  );

  const handleSidebarResizeReset = useCallback(() => {
    const curShellWidth = shellRef.current?.clientWidth || window.innerWidth;
    const next = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, curShellWidth);
    setSidebarWidth(next);
    persistSidebarWidth(next);
  }, [persistSidebarWidth]);

  const handleSidebarResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const curShellWidth = shellRef.current?.clientWidth || window.innerWidth;
      const step = e.shiftKey ? 30 : 12;
      let next: number | null = null;
      if (e.key === 'ArrowLeft') {
        next = clampSidebarWidth(effectiveSidebarWidth - step, curShellWidth);
      } else if (e.key === 'ArrowRight') {
        next = clampSidebarWidth(effectiveSidebarWidth + step, curShellWidth);
      } else if (e.key === 'Home') {
        next = SIDEBAR_MIN_WIDTH;
      } else if (e.key === 'End') {
        next = getEffectiveMaxSidebarWidth(curShellWidth);
      }
      if (next !== null) {
        e.preventDefault();
        setSidebarWidth(next);
        persistSidebarWidth(next);
      }
    },
    [effectiveSidebarWidth, persistSidebarWidth],
  );

  useEffect(() => {
    if (!app || !isConnected) return;
    syncHostTheme(app.getHostContext());
    const caps = app.getHostCapabilities();
    setCanMessage(Boolean(caps?.message));
    setCanUpdateContext(Boolean(caps?.updateModelContext));
    setCanOpenLinks(Boolean(caps?.openLinks));

    const timer = setTimeout(() => {
      if (!bootstrapped) {
        void callTool<WorkbenchBootstrap>('app_refresh_bootstrap', { refreshDevices: false }).then(
          (b) => {
            if (b) applyBootstrap(b);
          },
        );
      }
    }, 320);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, isConnected]);

  const allTargets = useMemo(() => projects.flatMap((p) => p.targets), [projects]);
  const selectedTarget: RunnableTarget | undefined = useMemo(
    () => allTargets.find((t) => t.id === selectedTargetId) || allTargets[0],
    [allTargets, selectedTargetId],
  );
  const selectedProject: ProjectEntry | undefined = useMemo(
    () => projects.find((p) => p.id === selectedTarget?.projectId),
    [projects, selectedTarget],
  );
  const targetWorktrees: WorktreeInfo[] = useMemo(
    () =>
      selectedTarget?.worktrees?.length
        ? selectedTarget.worktrees
        : selectedProject?.worktrees || [],
    [selectedTarget, selectedProject],
  );
  const activeWorktree: WorktreeInfo | undefined = useMemo(() => {
    if (!targetWorktrees.length) return undefined;
    if (selectedWorktreePath) {
      const hit = targetWorktrees.find(
        (w) => w.path === selectedWorktreePath || w.projectPath === selectedWorktreePath,
      );
      if (hit && hit.exists && !hit.prunable && hit.targetExists) return hit;
    }
    return targetWorktrees.find((w) => w.isDefaultForTarget) || targetWorktrees[0];
  }, [targetWorktrees, selectedWorktreePath]);

  const effectiveTargetPath = activeWorktree?.projectPath || selectedTarget?.targetPath || '';
  selectedTargetIdRef.current = selectedTarget?.id || '';
  selectedTargetKindRef.current = selectedTarget?.kind;
  effectiveTargetPathRef.current = effectiveTargetPath;

  const activePackageJob: PackageJobSummary | undefined = useMemo(() => {
    if (!selectedTarget) return undefined;
    return (
      packageJobs.find((j) => j.targetPath === effectiveTargetPath) ||
      (!selectedWorktreePath ? packageJobs.find((j) => j.targetId === selectedTarget.id) : undefined)
    );
  }, [packageJobs, selectedTarget, effectiveTargetPath, selectedWorktreePath]);

  // Bind sessions to the currently selected project target + active worktree (supporting multiple devices in parallel)
  const targetSessions = useMemo(() => {
    if (!selectedTarget) return [];
    const list = sessions.filter(
      (s) =>
        pathsEqualUi(s.targetPath, effectiveTargetPath, isWindowsHost) &&
        s.kind === selectedTarget.kind,
    );
    return list.sort((a, b) => {
      const aLive = isSessionLive(a.status) ? 1 : 0;
      const bLive = isSessionLive(b.status) ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
      // Keep live device pills in stable launch order; non-live newest first
      return aLive ? a.startedAt - b.startedAt : b.startedAt - a.startedAt;
    });
  }, [sessions, selectedTarget, effectiveTargetPath, isWindowsHost]);

  const liveTargetSessions = useMemo(
    () => targetSessions.filter((s) => isSessionLive(s.status)),
    [targetSessions],
  );

  const targetSessionByDeviceId = useMemo(() => {
    const map = new Map<string, SessionSummary>();
    for (const s of targetSessions) {
      const key = s.deviceId || '';
      if (!key) continue;
      const existing = map.get(key);
      if (!existing || (!isSessionLive(existing.status) && isSessionLive(s.status))) {
        map.set(key, s);
      }
    }
    return map;
  }, [targetSessions]);

  const activeSession: SessionSummary | undefined = useMemo(() => {
    if (!selectedTarget) return undefined;
    if (selectedTarget.kind === 'web') {
      const matched = targetSessions.find((s) => s.id === activeSessionId);
      if (matched && (isSessionLive(matched.status) || liveTargetSessions.length === 0)) {
        return matched;
      }
      return liveTargetSessions[0] || targetSessions[0];
    }
    if (selectedDeviceId) {
      return targetSessionByDeviceId.get(selectedDeviceId);
    }
    const matched = targetSessions.find((s) => s.id === activeSessionId);
    if (matched) return matched;
    return liveTargetSessions[0] || targetSessions[0];
  }, [selectedTarget, targetSessions, liveTargetSessions, targetSessionByDeviceId, selectedDeviceId, activeSessionId]);

  const barSessions = useMemo(
    () =>
      targetSessions.filter(
        (s) => isSessionLive(s.status) || s.status === 'error' || s.id === activeSession?.id,
      ),
    [targetSessions, activeSession?.id],
  );

  const activeTargetDeviceIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of targetSessions) {
      if (s.deviceId && (isSessionLive(s.status) || s.status === 'error' || s.id === activeSession?.id)) {
        set.add(s.deviceId);
      }
    }
    return set;
  }, [targetSessions, activeSession?.id]);

  // Keep activeSessionId strictly synced with active project + worktree + focused device
  useEffect(() => {
    const expectedId = activeSession?.id || '';
    if (expectedId !== activeSessionId) {
      setActiveSessionId(expectedId);
    }
  }, [activeSession?.id, activeSessionId]);

  useEffect(() => {
    lastLogSeqRef.current = 0;
    lastNetSeqRef.current = 0;
    setLogs([]);
    setNetwork([]);
    setSelectedNetId('');
    setSelectedNetDetail(null);
    if (activeSessionId) {
      void pollTickRef.current?.();
    }
  }, [activeSessionId, selectedTarget?.id, effectiveTargetPath]);

  useEffect(() => {
    lastPkgLogSeqRef.current = 0;
    setPackageLogs([]);
  }, [selectedTarget?.id, effectiveTargetPath, activePackageJob?.id]);

  const compatibleDevices = useMemo(() => {
    if (!selectedTarget) return devices;
    const matched = devices.filter((d) =>
      isDeviceCompatibleWithTarget(d, selectedTarget, activeTargetDeviceIds),
    );
    return matched.length > 0 ? matched : devices.filter((d) => d.supportedKinds.includes(selectedTarget.kind));
  }, [devices, selectedTarget, activeTargetDeviceIds]);

  const selectedDeviceObj = useMemo(
    () => compatibleDevices.find((d) => d.id === selectedDeviceId) || devices.find((d) => d.id === selectedDeviceId),
    [compatibleDevices, devices, selectedDeviceId],
  );

  useEffect(() => {
    if (!selectedTarget) return;
    const pending =
      pendingJumpRef.current && pendingJumpRef.current.targetId === selectedTarget.id
        ? pendingJumpRef.current
        : null;
    if (pending) pendingJumpRef.current = null;

    const savedWt =
      pending?.worktreePath !== undefined
        ? pending.worktreePath
        : prefs.selectedWorktreesByTarget?.[selectedTarget.id] || '';
    const matchedWtObj = savedWt
      ? (selectedTarget.worktrees || []).find(
          (w) => (w.path === savedWt || w.projectPath === savedWt) && w.exists && !w.prunable && w.targetExists,
        )
      : undefined;
    const nextWtVal = matchedWtObj && !matchedWtObj.isDefaultForTarget ? matchedWtObj.path : '';
    setSelectedWorktreePath(nextWtVal);

    const defaultWt =
      selectedTarget.worktrees?.find((w) => w.isDefaultForTarget) || selectedTarget.worktrees?.[0];
    const nextEffPath = matchedWtObj?.projectPath || defaultWt?.projectPath || selectedTarget.targetPath;
    const liveOnTarget = sessions.filter(
      (s) =>
        pathsEqualUi(s.targetPath, nextEffPath, isWindowsHost) &&
        s.kind === selectedTarget.kind &&
        isSessionLive(s.status),
    );

    const savedDev = prefs.selectedDevicesByKind?.[selectedTarget.kind];
    const preferredLiveDevId =
      pending?.deviceId ||
      (savedDev && liveOnTarget.find((s) => s.deviceId === savedDev)?.deviceId) ||
      liveOnTarget[0]?.deviceId;
    const matchedDev =
      (preferredLiveDevId && devices.find((d) => d.id === preferredLiveDevId)) ||
      (savedDev && compatibleDevices.find((d) => d.id === savedDev)) ||
      compatibleDevices.find((d) => d.state === 'connected' || d.state === 'booted') ||
      compatibleDevices[0];
    const nextDeviceId = preferredLiveDevId || matchedDev?.id || '';
    setSelectedDeviceId(nextDeviceId);

    const focusedLive = liveOnTarget.find((s) => s.deviceId === nextDeviceId) || liveOnTarget[0];
    const savedCfg = prefs.selectedConfigsByTarget?.[selectedTarget.id];
    if (selectedTarget.kind === 'web') {
      const def =
        pending?.configName ??
        focusedLive?.configName ??
        (savedCfg !== undefined
          ? savedCfg
          : selectedTarget.webScripts?.find((s) => s.name === 'dev')?.name ||
            selectedTarget.webScripts?.find((s) => s.name === 'serve')?.name ||
            selectedTarget.webScripts?.[0]?.name ||
            '');
      setSelectedConfig(def);
    } else if (selectedTarget.kind === 'flutter') {
      const def =
        pending?.configName ??
        (focusedLive ? focusedLive.configName || '' : undefined) ??
        (savedCfg !== undefined ? savedCfg : selectedTarget.launchConfigs?.[0]?.name || '');
      setSelectedConfig(def);
    } else if (selectedTarget.kind === 'android') {
      setSelectedConfig(
        pending?.configName ?? focusedLive?.configName ?? savedCfg ?? selectedTarget.androidModules?.[0] ?? 'app',
      );
    } else if (selectedTarget.kind === 'ios') {
      const known = iosSchemesByTarget[selectedTarget.id] || selectedTarget.iosSchemes;
      setSelectedConfig(pending?.configName ?? focusedLive?.configName ?? savedCfg ?? known?.[0] ?? '');
      if (!known && app && isConnected) {
        void callTool<{ targetId: string; schemes: string[] }>('app_load_ios_schemes', {
          targetId: selectedTarget.id,
        }).then((res) => {
          if (res?.schemes?.length) {
            setIosSchemesByTarget((m) => ({ ...m, [selectedTarget.id]: res.schemes }));
            setSelectedConfig((cur) => cur || res.schemes[0]);
          }
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTarget?.id]);

  // Keep selectedDeviceId reconciled when devices connect or disconnect in real time
  useEffect(() => {
    if (!selectedTarget || selectedTarget.kind === 'web') return;
    const stillValid =
      Boolean(selectedDeviceId) &&
      (compatibleDevices.some((d) => d.id === selectedDeviceId) ||
        activeTargetDeviceIds.has(selectedDeviceId));
    if (stillValid) return;

    const savedDev = prefs.selectedDevicesByKind?.[selectedTarget.kind];
    const matchedDev =
      (savedDev && compatibleDevices.find((d) => d.id === savedDev)) ||
      compatibleDevices.find((d) => d.state === 'connected' || d.state === 'booted') ||
      compatibleDevices[0];
    setSelectedDeviceId(matchedDev?.id || '');
  }, [
    selectedTarget?.id,
    selectedTarget?.kind,
    compatibleDevices,
    activeTargetDeviceIds,
    selectedDeviceId,
    prefs.selectedDevicesByKind,
  ]);

  // Real-time lightweight device polling & window focus refresh
  useEffect(() => {
    if (!app || !isConnected || !bootstrapped) return;
    const runQuietRefresh = (minIntervalMs: number) => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (Date.now() - lastDeviceRefreshAtRef.current < minIntervalMs) return;
      void refreshDevices({ full: false, silent: true });
    };

    const onFocus = () => runQuietRefresh(2500);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') runQuietRefresh(2500);
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const intervalMs = activeTab === 'tasks' ? 5000 : 10000;
    const timer = setInterval(() => {
      runQuietRefresh(intervalMs - 500);
    }, intervalMs);

    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(timer);
    };
  }, [app, isConnected, bootstrapped, activeTab, refreshDevices]);

  // Single-flight incremental polling
  useEffect(() => {
    if (!app || !isConnected) {
      pollTickRef.current = null;
      return;
    }
    const tick = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      const epochAtStart = sessionMutationEpochRef.current;
      try {
        const sid = activeSessionIdRef.current;
        const tid = selectedTargetIdRef.current;
        const tpath = effectiveTargetPathRef.current;
        const data = await callTool<PollStateResult>('app_poll_state', {
          activeSessionId: sid || undefined,
          sinceLogSeq: lastLogSeqRef.current,
          sinceNetSeq: lastNetSeqRef.current,
          activeTargetId: tid || undefined,
          activeTargetPath: tpath || undefined,
          sincePkgLogSeq: lastPkgLogSeqRef.current,
        });
        if (!data) return;
        // Drop stale poll responses if a start/rerun/stop mutation happened while this poll was in flight
        if (epochAtStart !== sessionMutationEpochRef.current) return;

        setSessions(data.sessions || []);
        if (data.packageJobs) setPackageJobs(data.packageJobs);
        if (data.maintenanceTasks) setActiveMaintenanceTasks(data.maintenanceTasks);

        if (sid && activeSessionIdRef.current === sid && data.activeSession?.id === sid) {
          if (data.logsReset) {
            setLogs(data.logs);
          } else if (data.logs.length > 0) {
            setLogs((prev) => {
              const merged = [...prev, ...data.logs];
              return merged.length > 3500 ? merged.slice(-3500) : merged;
            });
          }
          lastLogSeqRef.current = data.lastLogSeq;

          if (data.networkReset) {
            setNetwork(data.network);
          } else if (data.network.length > 0) {
            setNetwork((prev) => {
              const map = new Map(prev.map((n) => [n.id, n]));
              for (const item of data.network) {
                map.set(item.id, item);
              }
              return Array.from(map.values()).slice(-1000);
            });
          }
          lastNetSeqRef.current = data.lastNetSeq;
        }

        if (tid && data.activePackageJob && (data.activePackageJob.targetPath === tpath || data.activePackageJob.targetId === tid)) {
          if (data.packageLogsReset) {
            setPackageLogs(data.packageLogs || []);
          } else if (data.packageLogs?.length) {
            setPackageLogs((prev) => {
              const merged = [...prev, ...data.packageLogs];
              return merged.length > 3500 ? merged.slice(-3500) : merged;
            });
          }
          lastPkgLogSeqRef.current = data.lastPkgLogSeq || 0;
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };

    pollTickRef.current = tick;
    const interval = setInterval(() => {
      void tick();
    }, 550);
    return () => {
      pollTickRef.current = null;
      clearInterval(interval);
    };
  }, [app, isConnected, callTool]);

  useEffect(() => {
    if (autoFollowLogs && consoleRef.current) {
      consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
    }
  }, [logs, autoFollowLogs, logLevel, logSearch, hideHttpLogs]);

  useEffect(() => {
    if (autoFollowNet && netListRef.current) {
      netListRef.current.scrollTop = netListRef.current.scrollHeight;
    }
  }, [network, autoFollowNet]);

  // Actions
  const handleSelectTarget = (target: RunnableTarget) => {
    setSelectedTargetId(target.id);
    const savedWt = prefs.selectedWorktreesByTarget?.[target.id] || '';
    const wtObj = target.worktrees?.find(
      (w) => (w.path === savedWt || w.projectPath === savedWt) && w.exists && !w.prunable && w.targetExists,
    );
    const defaultWt = target.worktrees?.find((w) => w.isDefaultForTarget) || target.worktrees?.[0];
    const nextPath = wtObj?.projectPath || defaultWt?.projectPath || target.targetPath;
    setSelectedWorktreePath(wtObj && !wtObj.isDefaultForTarget ? wtObj.path : '');
    const matchedSession = findPreferredSession(sessions, nextPath, target.kind, isWindowsHost);
    setActiveSessionId(matchedSession ? matchedSession.id : '');
    void callTool('app_save_prefs', { selectedTargetId: target.id });
  };

  const handleSelectWorktree = (wt: WorktreeInfo) => {
    if (!selectedTarget) return;
    const nextVal = wt.isDefaultForTarget ? '' : wt.path;
    setSelectedWorktreePath(nextVal);
    setPrefs((prev) => ({
      ...prev,
      selectedWorktreesByTarget: {
        ...prev.selectedWorktreesByTarget,
        [selectedTarget.id]: nextVal,
      },
    }));
    const wtSessions = sessions.filter(
      (s) =>
        pathsEqualUi(s.targetPath, wt.projectPath, isWindowsHost) &&
        s.kind === selectedTarget.kind,
    );
    const sameDevLive =
      selectedDeviceId &&
      wtSessions.find((s) => s.deviceId === selectedDeviceId && isSessionLive(s.status));
    const matchedSession =
      sameDevLive || wtSessions.find((s) => isSessionLive(s.status)) || wtSessions[0];
    if (matchedSession && selectedTarget.kind !== 'web' && matchedSession.deviceId) {
      setSelectedDeviceId(matchedSession.deviceId);
    }
    setActiveSessionId(matchedSession ? matchedSession.id : '');
    void callTool('app_save_prefs', {
      worktreeTargetId: selectedTarget.id,
      worktreePath: nextVal,
    });
    showToast(`已切换工作树：${wt.isMain ? '主工作树' : wt.folderName} (${wt.branch})`);
  };

  const loadGitOverview = useCallback(
    async (targetId?: string, wtPath?: string) => {
      const tid = targetId ?? selectedTarget?.id;
      const wp = wtPath !== undefined ? wtPath : selectedWorktreePath;
      if (!app || !isConnected || !tid) {
        setGitOverview(null);
        setGitOverviewError('');
        return;
      }
      const reqId = ++gitOverviewReqIdRef.current;
      setLoadingGitOverview(true);
      try {
        const res = await app.callServerTool({
          name: 'app_git_overview',
          arguments: {
            targetId: tid,
            worktreePath: wp || undefined,
          },
        });
        if (reqId !== gitOverviewReqIdRef.current) return;
        if (res.isError) {
          const errText =
            (res.content?.[0] && 'text' in res.content[0] ? res.content[0].text : '') ||
            '加载 Git 信息失败';
          const isStaleServer = /not found|unknown tool|app_git_overview/i.test(errText);
          setGitOverviewError(
            isStaleServer
              ? '当前连接的 Flunner 后端进程为旧版本，尚未加载新版 Git 接口。请在 Plugins 面板重新启用 Flunner（或重开会话）后再刷新。'
              : errText,
          );
          setGitOverview(null);
          return;
        }
        const sc = res.structuredContent as { overview?: GitRepoOverview | null } | undefined;
        setGitOverview(sc?.overview ?? null);
        setGitOverviewError('');
      } catch (err) {
        if (reqId !== gitOverviewReqIdRef.current) return;
        const msg = (err as Error).message || '加载 Git 信息失败';
        const isStaleServer = /not found|unknown tool|app_git_overview/i.test(msg);
        setGitOverviewError(
          isStaleServer
            ? '当前连接的 Flunner 后端进程为旧版本，尚未加载新版 Git 接口。请在 Plugins 面板重新启用 Flunner（或重开会话）后再刷新。'
            : msg,
        );
        setGitOverview(null);
      } finally {
        if (reqId === gitOverviewReqIdRef.current) setLoadingGitOverview(false);
      }
    },
    [app, isConnected, selectedTarget?.id, selectedWorktreePath],
  );

  const handlePruneWorktrees = async () => {
    if (!selectedTarget) return;
    setBusyAction('prune_wt');
    try {
      const res = await callTool<{ ok?: boolean; message?: string; projects?: ProjectEntry[] }>(
        'prune_worktrees',
        { targetId: selectedTarget.id },
      );
      if (res?.projects) setProjects(res.projects);
      if (res?.message) showToast(res.message);
      await loadGitOverview(selectedTarget.id, selectedWorktreePath);
    } finally {
      setBusyAction('');
    }
  };

  useEffect(() => {
    if (!app || !isConnected || !selectedTarget?.id) {
      setGitOverview(null);
      return;
    }
    void loadGitOverview(selectedTarget.id, selectedWorktreePath);
  }, [app, isConnected, selectedTarget?.id, selectedWorktreePath, loadGitOverview]);

  const handleCreateWorktree = async (opts: { baseRef?: string; branchName: string }): Promise<boolean> => {
    if (!selectedTarget) return false;
    setBusyAction('git_wt');
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        createdWorktreePath?: string;
        projects?: ProjectEntry[];
        overview?: GitRepoOverview;
      }>('app_git_create_worktree', {
        targetId: selectedTarget.id,
        worktreePath: selectedWorktreePath || undefined,
        baseRef: opts.baseRef,
        branchName: opts.branchName,
      });
      if (res?.projects) setProjects(res.projects);
      if (res?.overview) setGitOverview(res.overview);
      if (res?.ok && res.createdWorktreePath) {
        setSelectedWorktreePath(res.createdWorktreePath);
        setPrefs((prev) => ({
          ...prev,
          selectedWorktreesByTarget: {
            ...prev.selectedWorktreesByTarget,
            [selectedTarget.id]: res.createdWorktreePath!,
          },
        }));
        void callTool('app_save_prefs', {
          worktreeTargetId: selectedTarget.id,
          worktreePath: res.createdWorktreePath,
        });
        if (res.message) showToast(res.message);
        return true;
      }
      if (res?.message) showToast(res.message);
      return false;
    } finally {
      setBusyAction('');
    }
  };

  const handleRemoveWorktree = async (
    wt: WorktreeInfo,
    force = false,
  ): Promise<{ ok: boolean; needsForce?: boolean }> => {
    if (!selectedTarget) return { ok: false };
    setBusyAction('git_wt');
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        needsForce?: boolean;
        projects?: ProjectEntry[];
        overview?: GitRepoOverview;
      }>('app_git_remove_worktree', {
        targetId: selectedTarget.id,
        worktreePath: wt.path,
        activeWorktreePath: selectedWorktreePath || undefined,
        force,
      });
      if (res?.projects) setProjects(res.projects);
      if (res?.overview) setGitOverview(res.overview);
      if (res?.ok) {
        if (activeWorktree?.path === wt.path || selectedWorktreePath === wt.path) {
          setSelectedWorktreePath('');
          setPrefs((prev) => ({
            ...prev,
            selectedWorktreesByTarget: {
              ...prev.selectedWorktreesByTarget,
              [selectedTarget.id]: '',
            },
          }));
          void callTool('app_save_prefs', {
            worktreeTargetId: selectedTarget.id,
            worktreePath: '',
          });
        }
        if (res.message) showToast(res.message);
        return { ok: true };
      }
      if (res?.message) showToast(res.message);
      return { ok: false, needsForce: res?.needsForce };
    } finally {
      setBusyAction('');
    }
  };

  const handleSwitchBranch = async (opts: {
    branch: string;
    isRemote?: boolean;
    createNew?: boolean;
    baseRef?: string;
  }): Promise<boolean> => {
    if (!selectedTarget) return false;
    setBusyAction('git_branch');
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        occupiedByWorktreePath?: string;
        occupiedByWorktreeName?: string;
        projects?: ProjectEntry[];
        overview?: GitRepoOverview;
      }>('app_git_switch_branch', {
        targetId: selectedTarget.id,
        worktreePath: selectedWorktreePath || undefined,
        branch: opts.branch,
        isRemote: opts.isRemote,
        createNew: opts.createNew,
        baseRef: opts.baseRef,
      });
      if (res?.occupiedByWorktreePath) {
        const matchedWt = (gitOverview?.worktrees || targetWorktrees).find(
          (w) => w.path === res.occupiedByWorktreePath,
        );
        if (matchedWt) {
          handleSelectWorktree(matchedWt);
          showToast(`分支 ${opts.branch} 已在「${res.occupiedByWorktreeName || matchedWt.folderName}」检出，已自动切换工作树`);
          return true;
        }
      }
      if (res?.projects) setProjects(res.projects);
      if (res?.overview) setGitOverview(res.overview);
      if (res?.message) showToast(res.message);
      return Boolean(res?.ok);
    } finally {
      setBusyAction('');
    }
  };

  const handleDeleteBranch = async (
    branch: string,
    force = false,
  ): Promise<{ ok: boolean; needsForce?: boolean }> => {
    if (!selectedTarget) return { ok: false };
    setBusyAction('git_branch');
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        needsForce?: boolean;
        overview?: GitRepoOverview;
      }>('app_git_delete_branch', {
        targetId: selectedTarget.id,
        worktreePath: selectedWorktreePath || undefined,
        branch,
        force,
      });
      if (res?.overview) setGitOverview(res.overview);
      if (res?.message) showToast(res.message);
      return { ok: Boolean(res?.ok), needsForce: res?.needsForce };
    } finally {
      setBusyAction('');
    }
  };

  const handleGitSync = async (action: 'fetch' | 'pull' | 'push') => {
    if (!selectedTarget) return;
    setBusyAction(`git_${action}`);
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        overview?: GitRepoOverview;
      }>('app_git_sync', {
        targetId: selectedTarget.id,
        worktreePath: selectedWorktreePath || undefined,
        action,
      });
      if (res?.overview) setGitOverview(res.overview);
      if (res?.message) showToast(res.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleOpenWorktreeInFinder = (wt: WorktreeInfo) => {
    if (!selectedTarget) return;
    void callTool<{ ok?: boolean; message?: string }>('run_maintenance_task', {
      task: 'open_in_finder',
      targetId: selectedTarget.id,
      worktreePath: wt.path,
    }).then((res) => {
      if (res?.message) showToast(res.message);
    });
  };

  const handleSaveRsaKey = async () => {
    if (!rsaKeyInput.trim()) return;
    setBusyAction('rsa');
    try {
      const res = await callTool<{ ok?: boolean; cryptoKeyStatus?: CryptoKeyStatus }>(
        'app_set_rsa_key',
        { pem: rsaKeyInput.trim() },
      );
      if (res?.cryptoKeyStatus) setCryptoKeyStatus(res.cryptoKeyStatus);
      if (res?.ok) {
        setRsaKeyInput('');
        setShowRsaPanel(false);
        // Reset network cursor so updated decrypted items reload cleanly
        lastNetSeqRef.current = 0;
        if (activeSession && selectedNetId) {
          const d = await callTool<{ detail: NetworkEntryDetail | null }>('app_get_network_detail', {
            sessionId: activeSession.id,
            requestId: selectedNetId,
          });
          if (d?.detail) setSelectedNetDetail(d.detail);
        }
        showToast(`已启用本地 RSA-${res.cryptoKeyStatus?.bitSize || ''} 私钥解密`);
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleClearRsaKey = async () => {
    setBusyAction('rsa');
    try {
      const res = await callTool<{ ok?: boolean; cryptoKeyStatus?: CryptoKeyStatus }>(
        'app_clear_rsa_key',
        {},
      );
      if (res?.cryptoKeyStatus) setCryptoKeyStatus(res.cryptoKeyStatus);
      lastNetSeqRef.current = 0;
      if (activeSession && selectedNetId) {
        const d = await callTool<{ detail: NetworkEntryDetail | null }>('app_get_network_detail', {
          sessionId: activeSession.id,
          requestId: selectedNetId,
        });
        if (d?.detail) setSelectedNetDetail(d.detail);
      }
      showToast('已清除插件 RSA 私钥');
    } finally {
      setBusyAction('');
    }
  };

  const applyStartedSession = useCallback(
    (session: SessionSummary, serverSessions?: SessionSummary[]) => {
      sessionMutationEpochRef.current += 1;
      activeSessionIdRef.current = session.id;
      lastLogSeqRef.current = 0;
      lastNetSeqRef.current = 0;
      setSessions((prev) => {
        if (serverSessions && serverSessions.length > 0) {
          return serverSessions;
        }
        const filtered = prev.filter(
          (s) =>
            s.id !== session.id &&
            !(
              pathsEqualUi(s.targetPath, session.targetPath, isWindowsHost) &&
              s.kind === session.kind &&
              (session.kind === 'web' || (s.deviceId || '') === (session.deviceId || ''))
            ),
        );
        return [session, ...filtered];
      });
      if (session.kind !== 'web' && session.deviceId) {
        setSelectedDeviceId(session.deviceId);
      }
      setActiveSessionId(session.id);
      setLogs([]);
      setNetwork([]);
      setSelectedNetId('');
      setSelectedNetDetail(null);
    },
    [isWindowsHost],
  );

  const handleFocusSession = useCallback(
    (s: SessionSummary) => {
      if (s.kind !== 'web' && s.deviceId) {
        setSelectedDeviceId(s.deviceId);
        void callTool('app_save_prefs', {
          deviceKind: s.kind,
          deviceId: s.deviceId,
        });
      }
      setSelectedConfig(s.configName || '');
      setActiveSessionId(s.id);
    },
    [callTool],
  );

  const handleRun = async (opts?: { replaceOtherDevices?: boolean; deviceId?: string }) => {
    if (!selectedTarget) return;
    const chosenDeviceId = opts?.deviceId ?? selectedDeviceId;
    if (opts?.deviceId && opts.deviceId !== selectedDeviceId) {
      setSelectedDeviceId(opts.deviceId);
      void callTool('app_save_prefs', {
        deviceKind: selectedTarget.kind,
        deviceId: opts.deviceId,
      });
    }
    setBusyAction(opts?.replaceOtherDevices ? 'replace_run' : 'run');
    sessionMutationEpochRef.current += 1;
    try {
      const res = await callTool<{ session?: SessionSummary; sessions?: SessionSummary[] }>('run_project', {
        targetId: selectedTarget.id,
        deviceId: chosenDeviceId || undefined,
        configName: selectedConfig || undefined,
        worktreePath: activeWorktree?.path || selectedWorktreePath || undefined,
        replaceOtherDevices: opts?.replaceOtherDevices || undefined,
      });
      if (res?.session) {
        applyStartedSession(res.session, res.sessions);
        setActiveTab('console');
        const devLabel = res.session.deviceName ? ` (${res.session.deviceName})` : '';
        showToast(
          opts?.replaceOtherDevices
            ? `已切换并启动 ${res.session.label}${devLabel}`
            : `已启动 ${res.session.label}${devLabel}`,
        );
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleRerun = async () => {
    if (!activeSession) return;
    setBusyAction('rerun');
    sessionMutationEpochRef.current += 1;
    try {
      const res = await callTool<{ session?: SessionSummary; sessions?: SessionSummary[] }>('rerun_session', {
        sessionId: activeSession.id,
        configName: selectedConfig,
      });
      if (res?.session) {
        applyStartedSession(res.session, res.sessions);
        showToast('正在完整重新运行...');
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleBatchSessionAction = async (
    action: 'hot_reload_all' | 'hot_restart_all' | 'stop_all_for_target',
  ) => {
    if (!selectedTarget || !effectiveTargetPath) return;
    setBusyAction(`batch:${action}`);
    if (action !== 'hot_reload_all') {
      sessionMutationEpochRef.current += 1;
    }
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        sessions?: SessionSummary[];
      }>('app_batch_session_action', {
        action,
        targetPath: effectiveTargetPath,
        kind: selectedTarget.kind,
      });
      if (res?.sessions) {
        if (action !== 'hot_reload_all') sessionMutationEpochRef.current += 1;
        setSessions(res.sessions);
      }
      if (res?.message) showToast(res.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleDismissSession = async (sessionId: string) => {
    sessionMutationEpochRef.current += 1;
    const res = await callTool<{ ok?: boolean; sessions?: SessionSummary[] }>('app_dismiss_session', {
      sessionId,
    });
    if (res?.sessions) {
      sessionMutationEpochRef.current += 1;
      setSessions(res.sessions);
    } else {
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
    }
  };

  const handleStop = async (targetSessionId?: string) => {
    const sid = targetSessionId || activeSession?.id;
    if (!sid) return;
    setBusyAction('stop');
    sessionMutationEpochRef.current += 1;
    try {
      const res = await callTool<{ session?: SessionSummary; sessions?: SessionSummary[] }>('stop_session', {
        sessionId: sid,
      });
      if (res?.sessions) {
        sessionMutationEpochRef.current += 1;
        setSessions(res.sessions);
      } else if (res?.session) {
        sessionMutationEpochRef.current += 1;
        setSessions((prev) => prev.map((s) => (s.id === res.session!.id ? res.session! : s)));
      }
      showToast('已发送停止信号');
    } finally {
      setBusyAction('');
    }
  };

  const handleHotReload = async () => {
    if (!activeSession) return;
    setBusyAction('reload');
    try {
      const res = await callTool<{ ok?: boolean; message?: string }>('hot_reload', {
        sessionId: activeSession.id,
      });
      if (res?.message) showToast(res.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleHotRestart = async () => {
    if (!activeSession) return;
    setBusyAction('restart');
    sessionMutationEpochRef.current += 1;
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        session?: SessionSummary;
        sessions?: SessionSummary[];
      }>('hot_restart', {
        sessionId: activeSession.id,
      });
      if (res?.session) {
        applyStartedSession(res.session, res.sessions);
      }
      if (res?.message) showToast(res.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleSelectDevice = useCallback(
    (deviceId: string) => {
      setSelectedDeviceId(deviceId);
      const existingSess = targetSessionByDeviceId.get(deviceId);
      if (existingSess) {
        setSelectedConfig(existingSess.configName || '');
      }
      if (!selectedTarget) return;
      setPrefs((prev) => ({
        ...prev,
        selectedDevicesByKind: {
          ...prev.selectedDevicesByKind,
          [selectedTarget.kind]: deviceId,
        },
      }));
      void callTool('app_save_prefs', {
        deviceKind: selectedTarget.kind,
        deviceId,
      });
    },
    [selectedTarget, targetSessionByDeviceId, callTool],
  );

  const handleRefreshAll = async () => {
    setBusyAction('refresh');
    try {
      const data = await callTool<WorkbenchBootstrap>('app_refresh_bootstrap', {
        refreshDevices: true,
      });
      if (data) {
        setProjects(data.projects);
        setDevices(data.devices);
        const now = Date.now();
        lastDeviceRefreshAtRef.current = now;
        lastFullDeviceRefreshAtRef.current = now;
        setSessions(data.sessions);
        if (data.packageJobs) setPackageJobs(data.packageJobs);
        if (data.maintenanceTasks) setActiveMaintenanceTasks(data.maintenanceTasks);
        if (data.cryptoKeyStatus) setCryptoKeyStatus(data.cryptoKeyStatus);
        showToast('已刷新项目与设备列表');
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleMaintenanceTask = async (task: string, extra?: { deviceId?: string }) => {
    const reqKey = `${effectiveTargetPath || selectedTarget?.id || 'global'}:${task}`;
    setPendingMaintenanceKeys((prev) => {
      const next = new Set(prev);
      next.add(reqKey);
      return next;
    });
    try {
      const res = await callTool<{ ok?: boolean; message?: string }>('run_maintenance_task', {
        task,
        targetId: selectedTarget?.id,
        worktreePath: selectedWorktreePath || undefined,
        deviceId: extra?.deviceId || selectedDeviceId || undefined,
        sessionId: activeSession?.id,
      });
      if (res?.message) showToast(res.message);
    } finally {
      setPendingMaintenanceKeys((prev) => {
        const next = new Set(prev);
        next.delete(reqKey);
        return next;
      });
    }
  };

  const handleStopSingleTask = useCallback(
    async (task: ActiveTaskItem) => {
      setStoppingTaskKeys((prev) => {
        const next = new Set(prev);
        next.add(task.key);
        return next;
      });
      try {
        if (task.category === 'session') {
          sessionMutationEpochRef.current += 1;
          const res = await callTool<{ session?: SessionSummary; sessions?: SessionSummary[] }>('stop_session', {
            sessionId: task.id,
          });
          if (res?.sessions) {
            sessionMutationEpochRef.current += 1;
            setSessions(res.sessions);
          } else if (res?.session) {
            sessionMutationEpochRef.current += 1;
            setSessions((prev) => prev.map((s) => (s.id === res.session!.id ? res.session! : s)));
          }
          showToast(`已停止运行：${task.title}`);
        } else if (task.category === 'package') {
          const res = await callTool<{ job?: PackageJobSummary }>('stop_package_build', {
            jobId: task.id,
          });
          if (res?.job) {
            setPackageJobs((prev) => prev.map((j) => (j.id === res.job!.id ? res.job! : j)));
          }
          showToast(`已取消打包：${task.title}`);
        } else {
          const res = await callTool<{
            ok?: boolean;
            message?: string;
            maintenanceTasks?: MaintenanceTaskSummary[];
          }>('app_stop_maintenance_task', {
            taskId: task.id,
          });
          if (res?.maintenanceTasks) {
            setActiveMaintenanceTasks(res.maintenanceTasks);
          }
          showToast(res?.message || `已停止维护任务：${task.title}`);
        }
      } finally {
        setStoppingTaskKeys((prev) => {
          const next = new Set(prev);
          next.delete(task.key);
          return next;
        });
      }
    },
    [callTool, showToast],
  );

  const handleStopAllTasks = useCallback(async () => {
    setStoppingAllTasks(true);
    sessionMutationEpochRef.current += 1;
    try {
      const res = await callTool<{
        ok?: boolean;
        message?: string;
        sessions?: SessionSummary[];
        packageJobs?: PackageJobSummary[];
        maintenanceTasks?: MaintenanceTaskSummary[];
      }>('app_stop_all_tasks', {});
      if (res?.sessions) {
        sessionMutationEpochRef.current += 1;
        setSessions(res.sessions);
      }
      if (res?.packageJobs) setPackageJobs(res.packageJobs);
      if (res?.maintenanceTasks) setActiveMaintenanceTasks(res.maintenanceTasks);
      if (res?.message) showToast(res.message);
    } finally {
      setStoppingAllTasks(false);
    }
  }, [callTool, showToast]);

  const handleJumpToTask = useCallback(
    (task: ActiveTaskItem) => {
      if (task.targetId) {
        const tgt = allTargets.find((t) => t.id === task.targetId);
        const sessObj = task.category === 'session' ? sessions.find((s) => s.id === task.id) : undefined;
        const matchedWt =
          tgt && task.targetPath
            ? tgt.worktrees?.find((w) => pathsEqualUi(w.projectPath, task.targetPath, isWindowsHost))
            : undefined;
        const nextWtVal = matchedWt && !matchedWt.isDefaultForTarget ? matchedWt.path : '';
        if (task.targetId !== selectedTarget?.id) {
          pendingJumpRef.current = {
            targetId: task.targetId,
            worktreePath: nextWtVal,
            deviceId: sessObj?.deviceId,
            configName: sessObj ? sessObj.configName || '' : undefined,
          };
        }
        setSelectedTargetId(task.targetId);
        if (tgt) {
          const parentProj = projects.find((p) => p.id === tgt.projectId);
          if (parentProj && parentProj.targets.length > 1) {
            setExpandedProjects((prev) => {
              if (prev.has(parentProj.id)) return prev;
              const next = new Set(prev);
              next.add(parentProj.id);
              return next;
            });
          }
          setSelectedWorktreePath(nextWtVal);
        }
        if (task.category === 'session') {
          if (sessObj?.deviceId && sessObj.kind !== 'web') {
            setSelectedDeviceId(sessObj.deviceId);
          }
          if (sessObj) {
            setSelectedConfig(sessObj.configName || '');
          }
          setActiveSessionId(task.id);
        } else {
          const matchedSess = task.targetPath
            ? findPreferredSession(sessions, task.targetPath, task.kind, isWindowsHost)
            : sessions.find((s) => s.targetId === task.targetId);
          if (matchedSess?.deviceId && matchedSess.kind !== 'web') {
            setSelectedDeviceId(matchedSess.deviceId);
          }
          setActiveSessionId(matchedSess ? matchedSess.id : '');
        }
        void callTool('app_save_prefs', { selectedTargetId: task.targetId });
      }
      setActiveTab(task.focusTab);
      setShowTasksModal(false);
    },
    [allTargets, projects, sessions, selectedTarget?.id, isWindowsHost, callTool],
  );

  const handleSelectNetItem = async (item: NetworkEntrySummary) => {
    setSelectedNetId(item.id);
    setPayloadViewMode('plain');
    if (!activeSession) return;
    const res = await callTool<{ detail: NetworkEntryDetail | null }>('app_get_network_detail', {
      sessionId: activeSession.id,
      requestId: item.id,
    });
    if (res?.detail) setSelectedNetDetail(res.detail);
  };

  const handleAttachVm = async () => {
    if (!activeSession || !manualVmUri.trim()) return;
    const res = await callTool<{ ok?: boolean; message?: string }>('attach_vm_service', {
      sessionId: activeSession.id,
      vmServiceUri: manualVmUri.trim(),
    });
    if (res?.message) showToast(res.message);
    if (res?.ok) setManualVmUri('');
  };

  const handleNetworkCaptureAction = async (
    action:
      | 'launch_cdp'
      | 'attach_cdp'
      | 'detach_cdp'
      | 'start_proxy'
      | 'stop_proxy'
      | 'android_adb_on'
      | 'android_adb_off'
      | 'ios_sim_ca'
      | 'mac_proxy_on'
      | 'mac_proxy_off'
      | 'system_proxy_on'
      | 'system_proxy_off'
      | 'reveal_ca',
    extra: Record<string, unknown> = {},
  ) => {
    if (!activeSession) return;
    setBusyAction(`net:${action}`);
    try {
      const res = await callTool<{ ok?: boolean; message?: string; session?: SessionSummary }>(
        'app_configure_network_capture',
        {
          sessionId: activeSession.id,
          action,
          ...extra,
        },
      );
      if (res?.session) {
        setSessions((prev) => prev.map((s) => (s.id === res.session!.id ? res.session! : s)));
      }
      if (res?.message) showToast(res.message);
      if (res?.ok && action === 'attach_cdp') {
        setManualCdpEndpoint('');
      }
    } finally {
      setBusyAction('');
    }
  };

  const copyViaExecCommand = (text: string): boolean => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  };

  const handleCopyText = useCallback(
    async (text: string, label: string, customSuccessToast?: string): Promise<boolean> => {
      if (!text) {
        showToast(`暂无可复制的${label}`);
        return false;
      }

      // 1. Standard Clipboard API (when host grants clipboard-write permission)
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          showToast(customSuccessToast || `已复制${label}`);
          return true;
        } catch {
          // Sandboxed MCP App iframe typically blocks navigator.clipboard; fall through to native helper.
        }
      }

      // 2. Native OS clipboard via local MCP server (pbcopy / clip / wl-copy / xclip / xsel)
      if (app) {
        try {
          const res = await app.callServerTool({
            name: 'app_copy_to_clipboard',
            arguments: { text, label },
          });
          const sc = res.structuredContent as { ok?: boolean } | undefined;
          if (!res.isError && sc?.ok) {
            showToast(customSuccessToast || `已复制${label}`);
            return true;
          }
        } catch {
          // fall through to execCommand
        }
      }

      // 3. Legacy execCommand fallback
      if (copyViaExecCommand(text)) {
        showToast(customSuccessToast || `已复制${label}`);
        return true;
      }

      showToast('复制失败（剪贴板受限）');
      return false;
    },
    [app, showToast],
  );

  const handleSendPromptToAi = useCallback(
    async (promptText: string, label: string) => {
      if (canMessage && app) {
        try {
          await app.sendMessage({ role: 'user', content: [{ type: 'text', text: promptText }] });
          showToast(`已发送${label}到当前对话`);
          return;
        } catch (err) {
          showToast(`发送失败: ${(err as Error).message}`);
          return;
        }
      }
      await handleCopyText(
        promptText,
        label,
        `当前为全局视图，已复制错误诊断内容到剪贴板，去对话 ${pasteShortcut} 粘贴即可`,
      );
    },
    [app, canMessage, handleCopyText, pasteShortcut, showToast],
  );

  const handleAddToConversation = useCallback(
    async (item: PendingContextItem) => {
      if (canUpdateContext && app) {
        const cur = pendingContextRef.current;
        const existsIdx = cur.findIndex((x) => x.id === item.id);
        let next: PendingContextItem[];
        if (existsIdx >= 0) {
          next = cur.map((x, i) => (i === existsIdx ? item : x));
        } else {
          next = [...cur, item].slice(-10);
        }
        try {
          await app.updateModelContext({
            content: [{ type: 'text', text: formatCombinedModelContext(next) }],
          });
          pendingContextRef.current = next;
          setPendingContextItems(next);
          showToast(
            existsIdx >= 0
              ? `已更新对话上下文（共 ${next.length} 条）`
              : `已添加到对话上下文（共 ${next.length} 条），可补充说明后发送`,
          );
          return;
        } catch (err) {
          showToast(`添加到对话失败: ${(err as Error).message}`);
          return;
        }
      }

      if (canMessage && app) {
        await handleSendPromptToAi(item.promptText, item.label);
        return;
      }

      // Global view fallback: copy formatted diagnosis prompt to local system clipboard
      await handleCopyText(
        item.promptText,
        '错误诊断内容',
        `当前为全局视图，已复制错误诊断内容到剪贴板，去对话 ${pasteShortcut} 粘贴即可`,
      );
    },
    [app, canMessage, canUpdateContext, handleCopyText, handleSendPromptToAi, pasteShortcut, showToast],
  );

  const handleClearConversationContext = useCallback(async () => {
    if (canUpdateContext && app) {
      try {
        await app.updateModelContext({ content: [] });
      } catch {
        // ignore clear errors
      }
    }
    pendingContextRef.current = [];
    setPendingContextItems([]);
    showToast('已清空已添加的对话上下文');
  }, [app, canUpdateContext, showToast]);

  const handleSendErrorsToAi = async () => {
    if (!app || !activeSession) return;
    const errLogs = logs.filter((l) => l.level === 'error' || l.level === 'warn').slice(-40);
    const snippet = (errLogs.length ? errLogs : logs.slice(-40))
      .map((l) => `[${l.level.toUpperCase()}] ${l.text}`)
      .join('\n');
    const prompt = `我在 Flunner 运行「${activeSession.label}」(${activeSession.kind}, 路径 ${activeSession.targetPath}) 时遇到以下日志问题，请帮我定位根因并给出修复方案：\n\n\`\`\`\n${snippet.slice(0, 6000)}\n\`\`\``;
    await handleSendPromptToAi(prompt, '运行日志');
  };

  const handleAttachLogsContext = async () => {
    if (!activeSession) return;
    const snippet = visibleLogs
      .slice(-80)
      .map((l) => `[${formatTime(l.ts)}] [${l.level.toUpperCase()}] ${l.text}`)
      .join('\n')
      .slice(0, 6000);
    await handleAddToConversation({
      id: `console:${activeSession.id}:snapshot`,
      label: `控制台日志 · ${activeSession.label}`,
      contextText: `Flunner Console Snapshot (${activeSession.label}, ${activeSession.kind}, ${activeSession.targetPath}):\n\`\`\`text\n${snippet}\n\`\`\``,
      promptText: `我在 Flunner 运行「${activeSession.label}」(${activeSession.kind}, 路径 ${activeSession.targetPath}) 时截取了以下日志，请帮我分析：\n\n\`\`\`text\n${snippet}\n\`\`\``,
    });
  };

  const handleSendNetToAi = async () => {
    if (!app || !selectedNetDetail || !activeSession) return;
    const text = [
      `我在 Flunner 调试「${activeSession.label}」时抓到这条接口，请帮我分析：`,
      `- ${selectedNetDetail.method} ${selectedNetDetail.url}`,
      `- Status: ${selectedNetDetail.statusCode ?? selectedNetDetail.state} (${selectedNetDetail.durationMs ?? '-'}ms)`,
      selectedNetDetail.error ? `- Error: ${selectedNetDetail.error}` : '',
      selectedNetDetail.requestBody
        ? `\nRequest:\n\`\`\`json\n${selectedNetDetail.requestBody.slice(0, 2000)}\n\`\`\``
        : '',
      selectedNetDetail.responseBody
        ? `\nResponse:\n\`\`\`json\n${selectedNetDetail.responseBody.slice(0, 3500)}\n\`\`\``
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    await handleSendPromptToAi(text, '抓包详情');
  };

  const addedContextIds = useMemo(
    () => new Set(pendingContextItems.map((i) => i.id)),
    [pendingContextItems],
  );

  const handleAddCustomFolder = async () => {
    if (!newFolderInput.trim()) return;
    const res = await callTool<{ ok?: boolean; bootstrap?: WorkbenchBootstrap }>(
      'app_add_custom_folder',
      { folderPath: newFolderInput.trim() },
    );
    if (res?.ok && res.bootstrap) {
      applyBootstrap(res.bootstrap);
      setNewFolderInput('');
      setAddingFolder(false);
      showToast('已添加本地项目目录');
    }
  };

  // Filtered project groups
  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    return projects
      .map((p) => {
        const targets = p.targets.filter((t) => {
          if (kindFilter !== 'all' && t.kind !== kindFilter) return false;
          if (!q) return true;
          return (
            t.label.toLowerCase().includes(q) ||
            t.targetPath.toLowerCase().includes(q) ||
            t.kind.includes(q)
          );
        });
        return { ...p, targets };
      })
      .filter((p) => p.targets.length > 0);
  }, [projects, projectSearch, kindFilter]);

  const multiTargetIds = useMemo(
    () => filteredProjects.filter((p) => p.targets.length > 1).map((p) => p.id),
    [filteredProjects],
  );

  const allExpanded =
    multiTargetIds.length > 0 && multiTargetIds.every((id) => expandedProjects.has(id));

  const toggleProjectGroup = useCallback((projectId: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }, []);

  const toggleAllGroups = useCallback(() => {
    setExpandedProjects((prev) => {
      const currentlyAll =
        multiTargetIds.length > 0 && multiTargetIds.every((id) => prev.has(id));
      return currentlyAll ? new Set() : new Set(multiTargetIds);
    });
  }, [multiTargetIds]);

  const activeTasks: ActiveTaskItem[] = useMemo(() => {
    const items: ActiveTaskItem[] = [];

    for (const s of sessions) {
      if (
        s.status !== 'running' &&
        s.status !== 'starting' &&
        s.status !== 'reloading' &&
        s.status !== 'stopping'
      ) {
        continue;
      }
      const statusText =
        s.status === 'running'
          ? '运行中'
          : s.status === 'starting'
            ? '启动中'
            : s.status === 'reloading'
              ? '重载中'
              : '停止中';
      const subtitle = [
        s.deviceName || (s.kind === 'web' ? 'Web 服务' : undefined),
        s.configName,
      ]
        .filter(Boolean)
        .join(' · ');
      items.push({
        key: `session:${s.id}`,
        id: s.id,
        category: 'session',
        projectId: s.projectId,
        projectName: s.projectName,
        targetId: s.targetId,
        targetPath: s.targetPath,
        kind: s.kind,
        title: s.label || s.projectName,
        subtitle,
        statusText,
        dotTone: s.status === 'running' ? 'running' : 'busy',
        startedAt: s.startedAt,
        isStopping: s.status === 'stopping',
        focusTab: 'console',
      });
    }

    for (const j of packageJobs) {
      if (j.status !== 'running') continue;
      const subtitle = [j.version ? `v${j.version}` : '', j.format, j.currentStep]
        .filter(Boolean)
        .join(' · ');
      items.push({
        key: `package:${j.id}`,
        id: j.id,
        category: 'package',
        projectId: j.projectId,
        projectName: j.projectName,
        targetId: j.targetId,
        targetPath: j.targetPath,
        kind: j.kind,
        title: j.label || j.projectName,
        subtitle,
        statusText: '打包中',
        dotTone: 'busy',
        startedAt: j.startedAt,
        focusTab: 'package',
      });
    }

    for (const m of activeMaintenanceTasks) {
      items.push({
        key: `maintenance:${m.id}`,
        id: m.id,
        category: 'maintenance',
        projectId: m.projectId,
        projectName: m.projectName || m.label,
        targetId: m.targetId,
        targetPath: m.targetPath,
        kind: m.kind,
        title: m.targetLabel || m.projectName || m.label,
        subtitle: m.label,
        statusText: m.status === 'stopping' ? '停止中' : '维护中',
        dotTone: 'busy',
        startedAt: m.startedAt,
        isStopping: m.status === 'stopping',
        focusTab: 'tasks',
      });
    }

    items.sort((a, b) => b.startedAt - a.startedAt);
    return items;
  }, [sessions, packageJobs, activeMaintenanceTasks]);

  const { activityByTarget, activityByProject, hasAnyBusyTask } = useMemo(() => {
    type ActivityAcc = { dotTone: 'running' | 'busy'; count: number; labels: Set<string> };
    const targetAcc = new Map<string, ActivityAcc>();
    const projectAcc = new Map<string, ActivityAcc>();
    let anyBusy = false;

    const add = (map: Map<string, ActivityAcc>, id: string | undefined, task: ActiveTaskItem) => {
      if (!id) return;
      const cur = map.get(id) || { dotTone: 'running', count: 0, labels: new Set<string>() };
      cur.count += 1;
      if (task.dotTone === 'busy') cur.dotTone = 'busy';
      cur.labels.add(task.statusText);
      map.set(id, cur);
    };

    for (const t of activeTasks) {
      if (t.dotTone === 'busy') anyBusy = true;
      add(targetAcc, t.targetId, t);
      add(projectAcc, t.projectId, t);
    }

    const toFinal = (map: Map<string, ActivityAcc>) => {
      const out = new Map<string, { dotTone: 'running' | 'busy'; count: number; summary: string }>();
      for (const [k, v] of map.entries()) {
        out.set(k, {
          dotTone: v.dotTone,
          count: v.count,
          summary: Array.from(v.labels).join(' · '),
        });
      }
      return out;
    };

    return {
      activityByTarget: toFinal(targetAcc),
      activityByProject: toFinal(projectAcc),
      hasAnyBusyTask: anyBusy,
    };
  }, [activeTasks]);

  const visibleLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter((l) => {
      if (logLevel !== 'all' && l.level !== logLevel) return false;
      if (hideHttpLogs && l.isHttp) return false;
      if (logSearchMode === 'filter' && q && !l.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [logs, logLevel, hideHttpLogs, logSearch, logSearchMode]);

  const visibleNetwork = useMemo(() => {
    const q = netSearch.trim().toLowerCase();
    if (!q) return network;
    return network.filter(
      (n) =>
        n.url.toLowerCase().includes(q) ||
        n.method.toLowerCase().includes(q) ||
        String(n.statusCode ?? '').includes(q),
    );
  }, [network, netSearch]);

  const isSessionActive =
    activeSession &&
    (activeSession.status === 'running' ||
      activeSession.status === 'starting' ||
      activeSession.status === 'reloading' ||
      activeSession.status === 'stopping');

  const hasConfigChanged = Boolean(
    activeSession &&
      isSessionActive &&
      (activeSession.configName || '') !== (selectedConfig || ''),
  );

  const showDeviceSessionBar = Boolean(
    selectedTarget &&
      selectedTarget.kind !== 'web' &&
      (activeTab === 'console' || activeTab === 'network') &&
      (barSessions.length >= 2 || (liveTargetSessions.length >= 1 && !activeSession)),
  );

  const readyFlutterCount = useMemo(
    () =>
      liveTargetSessions.filter(
        (s) => s.kind === 'flutter' && Boolean(s.appId) && (s.status === 'running' || s.status === 'reloading'),
      ).length,
    [liveTargetSessions],
  );

  const configOptions = useMemo(() => {
    if (!selectedTarget) return [];
    if (selectedTarget.kind === 'web') {
      return (selectedTarget.webScripts || []).map((s) => ({
        value: s.name,
        label: `${s.name} (${selectedTarget.packageManager || 'npm'})`,
      }));
    }
    if (selectedTarget.kind === 'flutter') {
      return [
        { value: '', label: 'Debug' },
        ...(selectedTarget.launchConfigs || []).map((c) => ({ value: c.name, label: c.name })),
      ];
    }
    if (selectedTarget.kind === 'android') {
      return (selectedTarget.androidModules?.length ? selectedTarget.androidModules : ['app']).map(
        (m) => ({ value: m, label: `:${m}:installDebug` }),
      );
    }
    if (selectedTarget.kind === 'ios') {
      const schemes = iosSchemesByTarget[selectedTarget.id] || selectedTarget.iosSchemes || [];
      return schemes.length
        ? schemes.map((sc) => ({ value: sc, label: sc }))
        : [{ value: '', label: '自动探测 Scheme...' }];
    }
    return [];
  }, [selectedTarget, iosSchemesByTarget]);

  const maintenanceTasks = useMemo(() => {
    if (!selectedTarget) return [];
    const base = [{ id: 'open_in_finder', label: `在 ${fileManagerLabel} 中打开` }];
    if (selectedTarget.kind === 'flutter') {
      return [
        { id: 'pub_get', label: 'flutter pub get' },
        { id: 'clean_pub_get', label: 'Clean + Pub Get' },
        { id: 'flutter_doctor', label: 'flutter doctor' },
        { id: 'open_devtools', label: '打开 DevTools' },
        ...(isMacHost ? [{ id: 'open_ios_simulator', label: '打开 iOS Simulator' }] : []),
        ...base,
      ];
    }
    if (selectedTarget.kind === 'web') {
      return [
        { id: 'npm_install', label: `${selectedTarget.packageManager || 'npm'} install` },
        { id: 'npm_build', label: '执行 Build' },
        { id: 'npm_lint', label: '执行 Lint' },
        ...base,
      ];
    }
    if (selectedTarget.kind === 'android') {
      return [
        { id: 'gradle_clean', label: 'Gradle Clean' },
        { id: 'android_clear_data', label: '清除 App 数据 (pm clear)' },
        ...base,
      ];
    }
    if (selectedTarget.kind === 'ios') {
      return [
        ...(isMacHost && selectedTarget.iosHasPodfile ? [{ id: 'pod_install', label: 'pod install' }] : []),
        ...(isMacHost
          ? [
              { id: 'xcode_clean', label: 'xcodebuild clean' },
              { id: 'open_xcode', label: '在 Xcode 中打开' },
              { id: 'open_ios_simulator', label: '打开 iOS Simulator' },
            ]
          : []),
        ...base,
      ];
    }
    return base;
  }, [fileManagerLabel, isMacHost, selectedTarget]);

  if (error) {
    return (
      <div className="empty-state">
        <div className="empty-card">
          <strong className="empty-title">MCP App 连接失败</strong>
          <span className="empty-meta">{error.message}</span>
        </div>
      </div>
    );
  }

  return (
    <div ref={shellRef} className={`shell ${isResizingSidebar ? 'is-resizing' : ''}`}>
      {/* LEFT SIDEBAR */}
      <aside
        className={`sidebar ${effectiveSidebarWidth < SIDEBAR_COMPACT_THRESHOLD ? 'compact' : ''}`}
        style={{ width: effectiveSidebarWidth }}
      >
        <div className="sidebar-head">
          <div className="brand-row">
            <div className="brand-title">
              <IconFlunnerLogo size={19} />
              <span>Flunner</span>
            </div>
            <div className="brand-actions">
              {multiTargetIds.length > 0 && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={toggleAllGroups}
                  title={allExpanded ? '折叠全部多目标项目' : '展开全部多目标项目'}
                  aria-label={allExpanded ? '折叠全部多目标项目' : '展开全部多目标项目'}
                >
                  <IconCollapseAll size={14} />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                onClick={handleRefreshAll}
                disabled={busyAction === 'refresh'}
                title="刷新项目与设备"
                aria-label="刷新项目与设备"
              >
                <IconRefresh size={13} className={busyAction === 'refresh' ? 'spin' : ''} />
              </button>
            </div>
          </div>

          <div className="search-field">
            <span className="search-field-icon">
              <IconSearch size={13} />
            </span>
            <input
              className="search-input"
              placeholder="搜索项目..."
              value={projectSearch}
              onChange={(e) => setProjectSearch(e.target.value)}
            />
          </div>

          <div className="segmented-5" role="tablist" aria-label="平台筛选">
            {(['all', 'flutter', 'web', 'android', 'ios'] as const).map((k) => (
              <button
                type="button"
                key={k}
                className={`seg-btn ${kindFilter === k ? 'active' : ''}`}
                onClick={() => setKindFilter(k)}
              >
                {k === 'all' ? '全部' : KIND_LABELS[k]}
              </button>
            ))}
          </div>
        </div>

        <div className="project-list">
          {filteredProjects.length === 0 ? (
            <div className="empty-state" style={{ padding: 18 }}>
              <span>未发现匹配项目</span>
              <span style={{ fontSize: 11, color: 'var(--text-3)' }}>可在下方添加本地目录</span>
            </div>
          ) : (
            filteredProjects.map((proj) => {
              const isMulti = proj.targets.length > 1;
              const autoExpand = Boolean(projectSearch.trim()) || kindFilter !== 'all';
              const isOpen = autoExpand || expandedProjects.has(proj.id);

              // Single-target project: clean standalone row (no duplicate heading)
              if (!isMulti) {
                const t = proj.targets[0];
                const isCur = selectedTarget?.id === t.id;
                const savedWtPath = prefs.selectedWorktreesByTarget?.[t.id];
                const shownBranch =
                  (isCur && gitOverview?.isGitRepo && gitOverview.currentBranch) ||
                  (isCur && activeWorktree?.label) ||
                  (savedWtPath && t.worktrees?.find((w) => w.path === savedWtPath)?.label) ||
                  t.branch;
                const activity = activityByTarget.get(t.id);
                const dotClass = activity
                  ? `${activity.dotTone === 'running' ? 'running' : 'busy'} active-blink`
                  : '';
                const basePathTitle = isCur ? effectiveTargetPath : t.targetPath;
                return (
                  <button
                    type="button"
                    key={t.id}
                    className={`target-item ${isCur ? 'selected' : ''} ${activity ? 'has-active' : ''}`}
                    onClick={() => handleSelectTarget(t)}
                    title={activity ? `${activity.summary} · ${basePathTitle}` : basePathTitle}
                  >
                    <span
                      className={`status-dot ${dotClass}`}
                      aria-label={activity ? activity.summary : undefined}
                    />
                    <div className="target-main">
                      <span className="target-name">{proj.name}</span>
                      <div className="target-sub-row">
                        <span className="target-sub">
                          {shownBranch ? (
                            <>
                              <IconGitBranch size={11} />
                              <span>{shownBranch}</span>
                            </>
                          ) : (
                            <span>{t.relativePath !== '.' ? t.relativePath : t.targetPath}</span>
                          )}
                        </span>
                        {proj.worktrees.length > 1 && (
                          <span className="wt-tag">{proj.worktrees.length} WT</span>
                        )}
                      </div>
                    </div>
                    <span className="platform-quiet-tag">{KIND_LABELS[t.kind]}</span>
                  </button>
                );
              }

              // Multi-target project: collapsed by default, expandable folder row
              const groupActivity = activityByProject.get(proj.id);
              const groupDotClass = groupActivity
                ? `${groupActivity.dotTone === 'running' ? 'running' : 'busy'} active-blink`
                : '';
              const groupHasSelected = proj.targets.some((t) => t.id === selectedTarget?.id);
              const branch =
                (groupHasSelected && gitOverview?.isGitRepo && gitOverview.currentBranch) ||
                proj.targets[0]?.branch;

              return (
                <div key={proj.id} className="project-group">
                  <button
                    type="button"
                    className={`group-toggle ${groupHasSelected && !isOpen ? 'has-selected' : ''} ${groupActivity ? 'has-active' : ''}`}
                    onClick={() => toggleProjectGroup(proj.id)}
                    aria-expanded={isOpen}
                    title={
                      groupActivity
                        ? `${proj.name} · ${groupActivity.summary} (${groupActivity.count} 个进行中任务，点击${isOpen ? '折叠' : '展开'})`
                        : `${proj.name} (${proj.targets.length} 个目标，点击${isOpen ? '折叠' : '展开'})`
                    }
                  >
                    <span className={`chevron ${isOpen ? 'open' : ''}`}>
                      <IconChevronRight size={11} />
                    </span>
                    <span className="folder-icon">
                      <IconFolder size={13} />
                    </span>
                    <div className="target-main">
                      <span className="target-name">{proj.name}</span>
                      <div className="target-sub-row">
                        <span className="target-sub">
                          {branch ? (
                            <>
                              <IconGitBranch size={11} />
                              <span>{branch}</span>
                            </>
                          ) : (
                            <span>{proj.folders[0]}</span>
                          )}
                        </span>
                        {proj.worktrees.length > 1 && (
                          <span className="wt-tag">{proj.worktrees.length} WT</span>
                        )}
                      </div>
                    </div>
                    <div className="group-meta-right">
                      {groupActivity && (
                        <span
                          className={`status-dot ${groupDotClass}`}
                          title={groupActivity.summary}
                          aria-label={groupActivity.summary}
                        />
                      )}
                      <span className="count-circle">{proj.targets.length}</span>
                    </div>
                  </button>

                  {isOpen && (
                    <div className="group-children">
                      {proj.targets.map((t) => {
                        const childActivity = activityByTarget.get(t.id);
                        const childDotClass = childActivity
                          ? `${childActivity.dotTone === 'running' ? 'running' : 'busy'} active-blink`
                          : '';
                        return (
                          <button
                            type="button"
                            key={t.id}
                            className={`target-item child ${selectedTarget?.id === t.id ? 'selected' : ''} ${childActivity ? 'has-active' : ''}`}
                            onClick={() => handleSelectTarget(t)}
                            title={childActivity ? `${childActivity.summary} · ${t.targetPath}` : t.targetPath}
                          >
                            <span
                              className={`status-dot ${childDotClass}`}
                              aria-label={childActivity ? childActivity.summary : undefined}
                            />
                            <div className="target-main">
                              <span className="target-name">
                                {t.relativePath === '.' ? proj.name : t.relativePath}
                              </span>
                            </div>
                            <span className="platform-quiet-tag">{KIND_LABELS[t.kind]}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="sidebar-foot">
          {activeTasks.length > 0 && (
            <button
              type="button"
              className={`active-tasks-trigger ${hasAnyBusyTask ? 'tone-busy' : 'tone-running'}`}
              onClick={() => setShowTasksModal(true)}
              title={`当前有 ${activeTasks.length} 个进行中任务，点击查看、单独关闭或全部停止`}
            >
              <span className="active-tasks-trigger-left">
                <span
                  className={`status-dot ${hasAnyBusyTask ? 'busy' : 'running'} active-blink`}
                />
                <span className="active-tasks-trigger-label">
                  {stoppingAllTasks ? '正在停止任务...' : '运行中任务'}
                </span>
              </span>
              <span className="active-tasks-trigger-right">
                <span className="active-tasks-count">{activeTasks.length}</span>
                <span className="active-tasks-manage">管理</span>
              </span>
            </button>
          )}

          {addingFolder ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input
                className="search-input no-icon"
                placeholder={isWindowsHost ? '绝对路径，如 C:\\code\\my-app' : '绝对路径，如 ~/code/my-app'}
                value={newFolderInput}
                onChange={(e) => setNewFolderInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void handleAddCustomFolder()}
                autoFocus
              />
              <div style={{ display: 'flex', gap: 5 }}>
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  style={{ flex: 1 }}
                  onClick={handleAddCustomFolder}
                >
                  添加
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setAddingFolder(false)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-full"
              onClick={() => setAddingFolder(true)}
            >
              <IconPlus size={12} />
              <span>添加本地目录</span>
            </button>
          )}
        </div>
      </aside>

      {/* SIDEBAR RESIZE HANDLE */}
      <div
        className={`sidebar-resizer ${isResizingSidebar ? 'dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="调整左侧菜单面板宽度"
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuemax={effectiveMaxSidebarWidth}
        aria-valuenow={effectiveSidebarWidth}
        tabIndex={0}
        title="拖拽调整宽度，双击恢复默认"
        onPointerDown={handleSidebarResizeStart}
        onDoubleClick={handleSidebarResizeReset}
        onKeyDown={handleSidebarResizeKeyDown}
      />

      {/* RIGHT FLOATING WORKSPACE SHEET */}
      <div className="main-wrap">
        <main className="workspace-sheet">
        {/* Narrow Aux-Pane Project Switcher */}
        <div className="narrow-bar">
          <IconFlunnerLogo size={17} />
          <select
            className="select-box"
            style={{ flex: 1, maxWidth: 'none' }}
            value={selectedTarget?.id || ''}
            onChange={(e) => {
              const found = allTargets.find((t) => t.id === e.target.value);
              if (found) handleSelectTarget(found);
            }}
          >
            {allTargets.map((t) => (
              <option key={t.id} value={t.id}>
                [{KIND_LABELS[t.kind]}] {t.label}
              </option>
            ))}
          </select>
          {activeTasks.length > 0 && (
            <button
              type="button"
              className={`active-tasks-trigger-compact ${hasAnyBusyTask ? 'tone-busy' : 'tone-running'}`}
              onClick={() => setShowTasksModal(true)}
              title={`当前有 ${activeTasks.length} 个进行中任务，点击查看或关闭`}
            >
              <span
                className={`status-dot ${hasAnyBusyTask ? 'busy' : 'running'} active-blink`}
              />
              <span>{activeTasks.length}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={handleRefreshAll}
            disabled={busyAction === 'refresh'}
            title="刷新项目与设备"
          >
            <IconRefresh size={13} className={busyAction === 'refresh' ? 'spin' : ''} />
          </button>
        </div>

        {/* TIER 1: SERENE COCKPIT TOOLBAR */}
        <div className="toolbar">
          {selectedTarget && (
            <div className="toolbar-group">
              <span
                className="toolbar-title"
                title={
                  selectedTarget.fvmVersion
                    ? `${selectedTarget.label} (${KIND_LABELS[selectedTarget.kind]} · FVM ${selectedTarget.fvmVersion})`
                    : `${selectedTarget.label} (${KIND_LABELS[selectedTarget.kind]})`
                }
              >
                {selectedTarget.label}
              </span>
            </div>
          )}

          {(targetWorktrees.length > 0 || gitOverview?.isGitRepo) && (
            <div className="git-pill-group">
              <WorktreePopover
                hostPlatform={hostPlatform}
                worktrees={targetWorktrees}
                activeWorktree={activeWorktree}
                gitOverview={gitOverview}
                sessions={sessions}
                packageJobs={packageJobs}
                maintenanceTasks={activeMaintenanceTasks}
                busy={busyAction === 'refresh' || busyAction === 'prune_wt' || busyAction === 'git_wt' || loadingGitOverview}
                onOpen={() => void loadGitOverview()}
                onSelect={handleSelectWorktree}
                onCreateWorktree={handleCreateWorktree}
                onRemoveWorktree={handleRemoveWorktree}
                onOpenInFinder={handleOpenWorktreeInFinder}
                onRefresh={() => {
                  void handleRefreshAll();
                  void loadGitOverview();
                }}
                onPrune={() => void handlePruneWorktrees()}
                onOpenGitTab={() => setActiveTab('git')}
              />
              <BranchPopover
                gitOverview={gitOverview}
                gitError={gitOverviewError}
                fallbackBranch={activeWorktree?.branch || selectedTarget?.branch}
                busy={
                  busyAction === 'git_branch' ||
                  busyAction === 'git_fetch' ||
                  busyAction === 'git_pull' ||
                  busyAction === 'git_push' ||
                  loadingGitOverview
                }
                onOpen={() => void loadGitOverview()}
                onSwitchBranch={handleSwitchBranch}
                onJumpToWorktree={(wt) => {
                  handleSelectWorktree(wt);
                  showToast(`已跳转到工作树「${wt.isMain ? '主工作树' : wt.folderName}」(${wt.branch})`);
                }}
                onDeleteBranch={handleDeleteBranch}
                onSync={handleGitSync}
                onOpenGitTab={() => setActiveTab('git')}
              />
            </div>
          )}

          {selectedTarget && selectedTarget.kind !== 'web' && (
            <DevicePopover
              devices={compatibleDevices}
              selectedDeviceId={selectedDeviceId}
              sessionByDeviceId={targetSessionByDeviceId}
              fallbackDeviceName={activeSession?.deviceName}
              refreshing={refreshingDevices || busyAction === 'refresh'}
              onOpen={() => void refreshDevices({ full: false, silent: false })}
              onRefresh={() => void refreshDevices({ full: true, silent: false, showFeedback: true })}
              onSelect={handleSelectDevice}
              onOpenDevicesTab={() => {
                setActiveTab('tasks');
                void refreshDevices({ full: false, silent: false });
              }}
            />
          )}

          {configOptions.length > 0 && (
            <select
              className={`select-box ${hasConfigChanged ? 'config-dirty' : ''}`}
              value={selectedConfig}
              onChange={(e) => {
                setSelectedConfig(e.target.value);
                if (selectedTarget) {
                  void callTool('app_save_prefs', {
                    configTargetId: selectedTarget.id,
                    configName: e.target.value,
                  });
                }
              }}
              title={
                hasConfigChanged
                  ? '运行配置已变更，点击右侧「重跑」按新配置冷重启'
                  : '选择运行脚本 / Scheme / 配置'
              }
            >
              {configOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          {/* Primary Runtime Action Controls */}
          <div className="toolbar-group" style={{ marginLeft: 'auto' }}>
            {!isSessionActive ? (
              selectedTarget && selectedTarget.kind !== 'web' && liveTargetSessions.length > 0 ? (
                <>
                  <button
                    type="button"
                    className="btn btn-run"
                    onClick={() => void handleRun()}
                    disabled={Boolean(busyAction)}
                    title={`在 ${selectedDeviceObj?.name || '所选设备'} 上并行启动，保留已运行的其他 ${liveTargetSessions.length} 台设备`}
                  >
                    <IconPlay size={11} />
                    <span>{busyAction === 'run' ? '启动中...' : '并行运行'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleRun({ replaceOtherDevices: true })}
                    disabled={Boolean(busyAction)}
                    title="停止当前工作树的其他运行中设备，并切换至此设备运行"
                  >
                    <IconRerun size={11} />
                    <span>{busyAction === 'replace_run' ? '切换中...' : '替换运行'}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-run"
                  onClick={() => void handleRun()}
                  disabled={!selectedTarget || Boolean(busyAction)}
                >
                  <IconPlay size={11} />
                  <span>{busyAction === 'run' ? '启动中...' : '运行'}</span>
                </button>
              )
            ) : (
              <>
                {activeSession?.kind === 'flutter' && (
                  <button
                    type="button"
                    className="btn btn-reload"
                    onClick={handleHotReload}
                    disabled={!activeSession.appId || busyAction === 'reload'}
                    title={`对 ${activeSession.deviceName || '当前设备'} 执行 Flutter Hot Reload`}
                  >
                    <IconZap size={12} />
                    <span>热重载</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={handleHotRestart}
                  disabled={busyAction === 'restart'}
                  title={activeSession?.kind === 'flutter' ? 'Flutter Hot Restart' : '重新启动'}
                >
                  <IconRotateCw size={12} />
                  <span>{activeSession?.kind === 'flutter' ? '热重启' : '重启'}</span>
                </button>
                <button
                  type="button"
                  className={`btn ${hasConfigChanged ? 'btn-config-dirty' : ''}`}
                  onClick={handleRerun}
                  disabled={busyAction === 'rerun'}
                  title={
                    hasConfigChanged
                      ? `配置已更改为「${selectedConfig || 'Debug'}」，点击按新配置完整重跑`
                      : '完整冷重启 (Full Rerun)'
                  }
                >
                  <IconRerun size={12} />
                  <span>重跑</span>
                  {hasConfigChanged && <span className="dirty-dot" aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className="btn btn-stop"
                  onClick={() => void handleStop()}
                  title="停止当前设备运行（停止中再点强制结束）"
                >
                  <IconStop size={10} />
                  <span>停止</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* TIER 2: INTEGRATED PILL NAVIGATION + LIVE STATUS + AI ACTIONS */}
        <div className="nav-bar">
          <div className="tabs-left">
            <button
              type="button"
              className={`tab-btn ${activeTab === 'console' ? 'active' : ''}`}
              onClick={() => setActiveTab('console')}
            >
              <span>控制台</span>
              <span className="count-badge">{logs.length}</span>
              {(activeSession?.errorCount || 0) > 0 && (
                <span className="count-badge err">{activeSession?.errorCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'network' ? 'active' : ''}`}
              onClick={() => setActiveTab('network')}
            >
              <span>网络抓包</span>
              <span className="count-badge">{network.length}</span>
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'package' ? 'active' : ''}`}
              onClick={() => setActiveTab('package')}
            >
              {activePackageJob?.status === 'running' && <span className="status-dot busy active-blink" />}
              {activePackageJob?.status === 'failed' && <span className="status-dot error" />}
              <span>打包发布</span>
              {activePackageJob && activePackageJob.artifacts.length > 0 && (
                <span className="count-badge">{activePackageJob.artifacts.length}</span>
              )}
              {activePackageJob && activePackageJob.status === 'failed' && activePackageJob.errorCount > 0 && (
                <span className="count-badge err">{activePackageJob.errorCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'git' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('git');
                void loadGitOverview();
              }}
            >
              <span>Git</span>
              {gitOverview?.isGitRepo && gitOverview.dirtyCount > 0 && (
                <span className="count-badge">{gitOverview.dirtyCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'tasks' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('tasks');
                void refreshDevices({ full: false, silent: false });
              }}
            >
              {activeMaintenanceTasks.some(
                (m) =>
                  (effectiveTargetPath && m.targetPath === effectiveTargetPath) ||
                  (selectedTarget && m.targetId === selectedTarget.id),
              ) && <span className="status-dot busy active-blink" />}
              <span>设备与维护</span>
              <span className="count-badge">{devices.length}</span>
            </button>
          </div>

          <div className="nav-right">
            {sessions
              .filter(
                (s) =>
                  !(
                    selectedTarget &&
                    pathsEqualUi(s.targetPath, effectiveTargetPath, isWindowsHost) &&
                    s.kind === selectedTarget.kind
                  ) &&
                  (s.status === 'running' || s.status === 'starting' || s.status === 'reloading'),
              )
              .slice(0, 2)
              .map((s) => (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={0}
                  className="session-pill"
                  onClick={() => {
                    const tgt = allTargets.find((t) => t.id === s.targetId);
                    const matchedWt = tgt?.worktrees?.find((w) =>
                      pathsEqualUi(w.projectPath, s.targetPath, isWindowsHost),
                    );
                    const nextWtVal = matchedWt && !matchedWt.isDefaultForTarget ? matchedWt.path : '';
                    if (s.targetId !== selectedTarget?.id) {
                      pendingJumpRef.current = {
                        targetId: s.targetId,
                        worktreePath: nextWtVal,
                        deviceId: s.deviceId,
                        configName: s.configName || '',
                      };
                    }
                    setSelectedTargetId(s.targetId);
                    setSelectedWorktreePath(nextWtVal);
                    if (s.kind !== 'web' && s.deviceId) {
                      setSelectedDeviceId(s.deviceId);
                    }
                    setSelectedConfig(s.configName || '');
                    setActiveSessionId(s.id);
                    void callTool('app_save_prefs', { selectedTargetId: s.targetId });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      const tgt = allTargets.find((t) => t.id === s.targetId);
                      const matchedWt = tgt?.worktrees?.find((w) =>
                        pathsEqualUi(w.projectPath, s.targetPath, isWindowsHost),
                      );
                      const nextWtVal = matchedWt && !matchedWt.isDefaultForTarget ? matchedWt.path : '';
                      if (s.targetId !== selectedTarget?.id) {
                        pendingJumpRef.current = {
                          targetId: s.targetId,
                          worktreePath: nextWtVal,
                          deviceId: s.deviceId,
                          configName: s.configName || '',
                        };
                      }
                      setSelectedTargetId(s.targetId);
                      setSelectedWorktreePath(nextWtVal);
                      if (s.kind !== 'web' && s.deviceId) {
                        setSelectedDeviceId(s.deviceId);
                      }
                      setSelectedConfig(s.configName || '');
                      setActiveSessionId(s.id);
                      void callTool('app_save_prefs', { selectedTargetId: s.targetId });
                    }
                  }}
                  title={`后台运行中 (${s.deviceName ? `${s.deviceName} · ` : ''}${s.targetPath}) · 点击切换`}
                >
                  <span className={`status-dot ${s.status}`} />
                  <span>{s.deviceName ? `${s.label} · ${s.deviceName}` : s.label}</span>
                  <span
                    className="chip-close"
                    title="停止该后台会话"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleStop(s.id);
                    }}
                  >
                    <IconX size={10} />
                  </span>
                </div>
              ))}

            {activeSession?.devServerUrl && (
              <button
                type="button"
                className="status-pill-link"
                onClick={() => {
                  if (canOpenLinks && app) {
                    void app.openLink({ url: activeSession.devServerUrl! });
                  } else {
                    void handleCopyText(activeSession.devServerUrl!, '预览链接');
                  }
                }}
                title="打开 Web 预览"
              >
                <IconExternalLink size={11} />
                <span>{activeSession.devServerUrl}</span>
              </button>
            )}

            {activeSession &&
              (activeSession.vmConnected ||
                activeSession.networkCapture?.cdpConnected ||
                activeSession.networkCapture?.proxyActive ||
                activeSession.networkCapture?.nodeHookActive) && (
                <button
                  type="button"
                  className="status-pill-link"
                  onClick={() => setActiveTab('network')}
                  title="点击查看实时网络抓包"
                >
                  <span className="status-dot running" />
                  <span>
                    {[
                      activeSession.vmConnected ? 'VM Service' : '',
                      activeSession.networkCapture?.cdpConnected ? 'CDP' : '',
                      activeSession.networkCapture?.nodeHookActive ? 'Node Hook' : '',
                      activeSession.networkCapture?.proxyActive
                        ? `代理 :${activeSession.networkCapture.proxyPort}`
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </button>
              )}

            {canUpdateContext && pendingContextItems.length > 0 && (
              <div
                className="context-pill"
                title={`已附着到对话上下文（将在你下次发送消息时一并带给 AI）：\n${pendingContextItems.map((it, i) => `${i + 1}. ${it.label}`).join('\n')}`}
              >
                <IconPaperclip size={11} />
                <span>对话上下文 {pendingContextItems.length}</span>
                <button
                  type="button"
                  className="chip-close"
                  title="清空已添加的对话上下文"
                  aria-label="清空已添加的对话上下文"
                  onClick={() => void handleClearConversationContext()}
                >
                  <IconX size={10} />
                </button>
              </div>
            )}

            {canMessage && activeSession && activeTab !== 'package' && (
              <button
                type="button"
                className="btn btn-ai btn-sm"
                onClick={handleSendErrorsToAi}
                title="将错误日志发给当前对话中的 AI 排查"
              >
                <IconSparkles size={12} />
                <span>发给 AI 排查</span>
              </button>
            )}
            {canUpdateContext && activeSession && activeTab === 'console' && (
              <button
                type="button"
                className="icon-btn"
                onClick={handleAttachLogsContext}
                title="把当前日志附着到下一条对话上下文"
                aria-label="附加到对话"
              >
                <IconPaperclip size={13} />
              </button>
            )}
          </div>
        </div>

        {/* MULTI-DEVICE SESSION BAR (appears only when >=2 device sessions or switching to an unstarted device while another runs) */}
        {showDeviceSessionBar && (
          <div className="device-session-bar" role="tablist" aria-label="当前工作树多设备会话">
            <div className="device-session-pills">
              {barSessions.map((s) => {
                const isFocused = activeSession?.id === s.id;
                const live = isSessionLive(s.status);
                const platformLabel = s.devicePlatform ? DEVICE_PLATFORM_LABELS[s.devicePlatform] : '';
                return (
                  <div
                    key={s.id}
                    role="tab"
                    tabIndex={0}
                    aria-selected={isFocused}
                    className={`device-sess-pill ${isFocused ? 'active' : ''} ${!live ? 'inactive' : ''}`}
                    onClick={() => handleFocusSession(s)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleFocusSession(s);
                      }
                    }}
                    title={`${s.deviceName || s.deviceId || 'Default'}${s.configName ? ` · ${s.configName}` : ''} (${s.status.toUpperCase()}) · 点击切换查看日志与抓包`}
                  >
                    <span className={`status-dot ${s.status} ${live ? 'active-blink' : ''}`} />
                    {platformLabel && <span className="device-sess-plat">{platformLabel}</span>}
                    <span className="device-sess-name">{s.deviceName || s.deviceId || 'Default'}</span>
                    {s.errorCount > 0 && <span className="count-badge err">{s.errorCount}</span>}
                    <button
                      type="button"
                      className="chip-close"
                      title={live ? '停止该设备会话' : '移除此已结束会话'}
                      aria-label={live ? '停止该设备会话' : '移除此已结束会话'}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (live) {
                          void handleStop(s.id);
                        } else {
                          void handleDismissSession(s.id);
                        }
                      }}
                    >
                      <IconX size={10} />
                    </button>
                  </div>
                );
              })}

              {!activeSession && selectedDeviceObj && (
                <div
                  className="device-sess-pill active staged"
                  role="tab"
                  aria-selected="true"
                  title={`已选中 ${selectedDeviceObj.name}，尚未运行`}
                >
                  <span className="status-dot" />
                  <span className="device-sess-plat">
                    {DEVICE_PLATFORM_LABELS[selectedDeviceObj.platform]}
                  </span>
                  <span className="device-sess-name">{selectedDeviceObj.name}</span>
                  <span className="device-sess-tag">未运行</span>
                </div>
              )}
            </div>

            {liveTargetSessions.length >= 2 && (
              <div className="device-session-actions">
                {selectedTarget?.kind === 'flutter' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-reload btn-xs"
                      disabled={readyFlutterCount === 0 || Boolean(busyAction)}
                      onClick={() => void handleBatchSessionAction('hot_reload_all')}
                      title={`同步对全部 ${readyFlutterCount} 台就绪 Flutter 设备执行 Hot Reload`}
                    >
                      <IconZap size={11} />
                      <span>
                        {busyAction === 'batch:hot_reload_all' ? '重载中...' : '全部热重载'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={readyFlutterCount === 0 || Boolean(busyAction)}
                      onClick={() => void handleBatchSessionAction('hot_restart_all')}
                      title={`同步对全部 ${readyFlutterCount} 台就绪 Flutter 设备执行 Hot Restart`}
                    >
                      <IconRotateCw size={11} />
                      <span>
                        {busyAction === 'batch:hot_restart_all' ? '重启中...' : '全部热重启'}
                      </span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="btn btn-stop btn-xs"
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleBatchSessionAction('stop_all_for_target')}
                  title={`一键停止当前工作树的全部 ${liveTargetSessions.length} 台设备`}
                >
                  <IconStop size={9} />
                  <span>{busyAction === 'batch:stop_all_for_target' ? '停止中...' : '全停'}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* TAB 1: CONSOLE */}
        {activeTab === 'console' && (
          <div className="panel">
            <div className="subtoolbar">
              <div className="search-field" style={{ flex: '1 1 130px', minWidth: 110, maxWidth: 220 }}>
                <span className="search-field-icon">
                  <IconSearch size={12} />
                </span>
                <input
                  className="search-input"
                  style={{ height: 26 }}
                  placeholder="搜索日志..."
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                />
              </div>

              <div className="segmented-inline" role="group" aria-label="搜索模式">
                <button
                  type="button"
                  className={`seg-inline-btn ${logSearchMode === 'filter' ? 'active-soft' : ''}`}
                  onClick={() => setLogSearchMode('filter')}
                >
                  过滤
                </button>
                <button
                  type="button"
                  className={`seg-inline-btn ${logSearchMode === 'highlight' ? 'active-soft' : ''}`}
                  onClick={() => setLogSearchMode('highlight')}
                >
                  高亮
                </button>
              </div>

              <div className="segmented-inline" role="group" aria-label="日志级别">
                {(['all', 'info', 'warn', 'error', 'command'] as const).map((lvl) => (
                  <button
                    type="button"
                    key={lvl}
                    className={`seg-inline-btn lvl-${lvl} ${logLevel === lvl ? 'active' : ''}`}
                    onClick={() => setLogLevel(lvl)}
                  >
                    {lvl === 'all' ? '全部' : lvl === 'command' ? 'Cmd' : lvl.charAt(0).toUpperCase() + lvl.slice(1)}
                  </button>
                ))}
              </div>

              <button
                type="button"
                className={`icon-btn ${showTimestamps ? '' : ''}`}
                style={showTimestamps ? { color: 'var(--accent)', background: 'var(--accent-soft)' } : undefined}
                onClick={() => setShowTimestamps((v) => !v)}
                title={showTimestamps ? '隐藏时间戳' : '显示时间戳'}
              >
                <IconClock size={13} />
              </button>

              <button
                type="button"
                className={`btn btn-sm ${hideHttpLogs ? 'btn-accent' : ''}`}
                onClick={() => setHideHttpLogs((v) => !v)}
                title="在控制台隐藏 [HTTP] 流水线日志"
              >
                去HTTP
              </button>

              <div style={{ marginLeft: 'auto', display: 'flex', gap: 5 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    handleCopyText(
                      visibleLogs.map((l) => `[${formatTime(l.ts)}] ${l.text}`).join('\n'),
                      '可见日志',
                    )
                  }
                >
                  <IconCopy size={12} />
                  <span>复制</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!activeSession}
                  onClick={() => {
                    if (!activeSession) return;
                    setLogs([]);
                    void callTool('app_clear_logs', { sessionId: activeSession.id });
                  }}
                >
                  <IconTrash size={12} />
                  <span>清空</span>
                </button>
              </div>
            </div>

            {!activeSession ? (
              <div className="empty-state">
                {selectedTarget ? (
                  <div className="empty-card">
                    <IconLayers size={38} />
                    <span className="platform-quiet-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <IconPlatform kind={selectedTarget.kind} size={11} />
                      <span>{KIND_LABELS[selectedTarget.kind]}</span>
                    </span>
                    <div className="empty-title">
                      {selectedTarget.label}
                      {activeWorktree && !activeWorktree.isDefaultForTarget ? ` · ${activeWorktree.label}` : ''}
                    </div>
                    {selectedDeviceObj && selectedTarget.kind !== 'web' && (
                      <div className="empty-meta" style={{ color: 'var(--text-2)' }}>
                        目标设备：{selectedDeviceObj.name}
                        {selectedDeviceObj.sdk ? ` (${selectedDeviceObj.sdk})` : ''}
                      </div>
                    )}
                    <div className="empty-meta">
                      {liveTargetSessions.length > 0 && selectedTarget.kind !== 'web'
                        ? `当前工作树已有 ${liveTargetSessions.length} 台设备运行中（${liveTargetSessions.map((s) => s.deviceName || s.deviceId || 'Default').join('、')}）`
                        : effectiveTargetPath}
                    </div>
                    {liveTargetSessions.length > 0 && selectedTarget.kind !== 'web' ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-run"
                          onClick={() => void handleRun()}
                          disabled={Boolean(busyAction)}
                          style={{ height: 34, padding: '0 18px' }}
                        >
                          <IconPlay size={12} />
                          <span>并行运行</span>
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleRun({ replaceOtherDevices: true })}
                          disabled={Boolean(busyAction)}
                          style={{ height: 34, padding: '0 14px' }}
                        >
                          <IconRerun size={12} />
                          <span>停止旧设备并运行</span>
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => handleFocusSession(liveTargetSessions[0])}
                          style={{ height: 34, padding: '0 14px' }}
                        >
                          <span>返回查看 {liveTargetSessions[0].deviceName || '运行中设备'}</span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-run"
                        onClick={() => void handleRun()}
                        disabled={Boolean(busyAction)}
                        style={{ height: 34, padding: '0 22px', marginTop: 4 }}
                      >
                        <IconPlay size={12} />
                        <span>立即运行</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="empty-card">
                    <IconLayers size={38} />
                    <div className="empty-title">尚未选择项目</div>
                    <span className="empty-meta">在左侧选择项目或添加本地目录即可开始运行</span>
                  </div>
                )}
              </div>
            ) : (
              <div
                ref={consoleRef}
                className="console-scroll"
                onScroll={(e) => {
                  const el = e.currentTarget;
                  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
                  if (autoFollowLogs !== nearBottom) setAutoFollowLogs(nearBottom);
                }}
              >
                {visibleLogs.length === 0 ? (
                  <div style={{ color: 'var(--text-3)', padding: 14 }}>等待日志输出...</div>
                ) : (
                  visibleLogs.map((entry) => (
                    <div key={entry.seq} className={`log-row level-${entry.level}`}>
                      {showTimestamps && <span className="log-ts">{formatTime(entry.ts)}</span>}
                      <span className={`log-lvl-tag ${entry.level}`}>{LEVEL_TAGS[entry.level]}</span>
                      <span>
                        {logSearch && logSearchMode === 'highlight'
                          ? renderHighlighted(entry.text, logSearch)
                          : entry.text}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}

            <div className="statusbar">
              <div className="status-summary">
                <span className={`status-dot ${activeSession ? activeSession.status : ''}`} />
                {activeSession ? (
                  <span>
                    {activeSession.status.toUpperCase()} · {activeSession.deviceName || 'Default'} ·{' '}
                    {visibleLogs.length} 行
                    {activeSession.errorCount > 0 && (
                      <>
                        {' · '}
                        <span className="err-inline">{activeSession.errorCount} 错误</span>
                      </>
                    )}
                  </span>
                ) : (
                  <span>
                    已发现 {projects.length} 个项目 · {allTargets.length} 个可运行目标
                  </span>
                )}
              </div>

              <ToggleSwitch
                checked={autoFollowLogs}
                label="自动跟随最新"
                onToggle={() => {
                  setAutoFollowLogs((prev) => {
                    const next = !prev;
                    if (next && consoleRef.current) {
                      consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
                    }
                    return next;
                  });
                }}
              />
            </div>
          </div>
        )}

        {/* TAB 2: NETWORK INSPECTOR */}
        {activeTab === 'network' && (
          <div className="panel">
            <div className="subtoolbar">
              <div className="search-field" style={{ flex: '1 1 150px', minWidth: 130, maxWidth: 240 }}>
                <span className="search-field-icon">
                  <IconSearch size={12} />
                </span>
                <input
                  className="search-input"
                  style={{ height: 26 }}
                  placeholder="过滤 URL、Method 或状态码..."
                  value={netSearch}
                  onChange={(e) => setNetSearch(e.target.value)}
                />
              </div>

              {activeSession && activeSession.kind === 'flutter' && (
                <div className="toolbar-group">
                  <span style={{ color: 'var(--text-3)', fontSize: 11.5 }}>VM Service:</span>
                  <input
                    className="search-input no-icon"
                    style={{ width: 175, height: 26 }}
                    placeholder="ws://127.0.0.1:57123/ws"
                    value={manualVmUri}
                    onChange={(e) => setManualVmUri(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void handleAttachVm()}
                  />
                  <button
                    type="button"
                    className="btn btn-accent btn-sm"
                    onClick={handleAttachVm}
                    disabled={!manualVmUri.trim()}
                  >
                    挂载
                  </button>
                </div>
              )}

              {activeSession && activeSession.kind === 'web' && (
                <div className="toolbar-group">
                  {activeSession.networkCapture?.cdpConnected ? (
                    <button
                      type="button"
                      className="btn btn-stop btn-sm"
                      disabled={busyAction === 'net:detach_cdp'}
                      onClick={() => void handleNetworkCaptureAction('detach_cdp')}
                      title="断开浏览器 CDP 抓包连接"
                    >
                      <span className="status-dot running" />
                      <span>断开 CDP ({activeSession.networkCapture.cdpPort || 'WS'})</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-accent btn-sm"
                        disabled={busyAction === 'net:launch_cdp'}
                        onClick={() =>
                          void handleNetworkCaptureAction('launch_cdp', {
                            url: activeSession.devServerUrl,
                          })
                        }
                        title="启动独立调试浏览器并免证书抓取全部 Fetch/XHR/HTTPS 请求"
                      >
                        <IconRadio size={12} />
                        <span>{busyAction === 'net:launch_cdp' ? '启动中...' : '调试浏览器抓包'}</span>
                      </button>
                      <input
                        className="search-input no-icon"
                        style={{ width: 120, height: 26 }}
                        placeholder="CDP 端口 (9222)"
                        value={manualCdpEndpoint}
                        onChange={(e) => setManualCdpEndpoint(e.target.value)}
                        onKeyDown={(e) =>
                          e.key === 'Enter' &&
                          manualCdpEndpoint.trim() &&
                          void handleNetworkCaptureAction('attach_cdp', { url: manualCdpEndpoint.trim() })
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!manualCdpEndpoint.trim() || busyAction === 'net:attach_cdp'}
                        onClick={() =>
                          void handleNetworkCaptureAction('attach_cdp', { url: manualCdpEndpoint.trim() })
                        }
                      >
                        附着
                      </button>
                    </>
                  )}
                </div>
              )}

              {activeSession && (
                <div className="toolbar-group">
                  {activeSession.networkCapture?.proxyActive ? (
                    <button
                      type="button"
                      className="btn btn-stop btn-sm"
                      disabled={busyAction === 'net:stop_proxy'}
                      onClick={() => void handleNetworkCaptureAction('stop_proxy')}
                      title="停止本地 HTTP/HTTPS 抓包代理并自动还原设备/系统代理"
                    >
                      <span className="status-dot running" />
                      <span>停止代理 :{activeSession.networkCapture.proxyPort}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={activeSession.kind === 'android' || activeSession.kind === 'ios' ? 'btn btn-accent btn-sm' : 'btn btn-sm'}
                      disabled={busyAction === 'net:start_proxy'}
                      onClick={() =>
                        void handleNetworkCaptureAction('start_proxy', {
                          httpsMitm: true,
                          configureAndroidAdb: activeSession.kind === 'android',
                          installIosSimCa: activeSession.kind === 'ios',
                        })
                      }
                      title="启动本地 HTTP/HTTPS MITM 抓包代理（Android 将自动配置 ADB 代理，iOS 模拟器将自动安装 CA 证书，停止时自动还原）"
                    >
                      <IconRadio size={12} />
                      <span>{busyAction === 'net:start_proxy' ? '启动中...' : '开启代理抓包'}</span>
                    </button>
                  )}
                </div>
              )}

              <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className={`btn btn-sm ${showNetGuide ? 'btn-accent' : ''}`}
                  onClick={() => {
                    setShowNetGuide((v) => {
                      if (!v) setShowRsaPanel(false);
                      return !v;
                    });
                  }}
                  title="查看当前平台（iOS 真机/模拟器、Android、Web、Flutter）抓包操作指引"
                >
                  <IconHelp size={12} />
                  <span>使用指引</span>
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${showRsaPanel ? 'btn-accent' : ''}`}
                  onClick={() => {
                    setShowRsaPanel((v) => {
                      if (!v) setShowNetGuide(false);
                      return !v;
                    });
                  }}
                  title={
                    cryptoKeyStatus.configured
                      ? `已启用本地 RSA-${cryptoKeyStatus.bitSize} 解密（来源：${cryptoKeyStatus.source === 'flunner-native' ? '原生 Flunner' : '插件'}）`
                      : '配置本地 RSA 私钥以解开 ek + AES-ECB-PKCS7 加密抓包'
                  }
                >
                  {cryptoKeyStatus.configured && <span className="status-dot running" />}
                  <IconKey size={12} />
                  <span>
                    {cryptoKeyStatus.configured
                      ? `RSA ${cryptoKeyStatus.bitSize || ''}`.trim()
                      : '解密私钥'}
                  </span>
                </button>
                <ToggleSwitch
                  checked={autoFollowNet}
                  label="自动跟随"
                  onToggle={() => setAutoFollowNet((v) => !v)}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!activeSession}
                  onClick={() => {
                    if (activeSession) {
                      void callTool('app_clear_network', { sessionId: activeSession.id });
                      setNetwork([]);
                      setSelectedNetDetail(null);
                    }
                  }}
                >
                  <IconTrash size={12} />
                  <span>清空</span>
                </button>
              </div>
            </div>

            {showRsaPanel && (
              <div className="rsa-drawer">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 550 }}>
                    <IconKey size={13} />
                    <span>三路明文解密设置（自动 UmeKit + 控制台日志融合 + 本地 RSA 私钥）</span>
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                    {cryptoKeyStatus.configured
                      ? `当前有效：RSA-${cryptoKeyStatus.bitSize}（${cryptoKeyStatus.source === 'flunner-native' ? '自动复用原生 Flunner 私钥' : '插件本机 0600 存储'}）`
                      : '未配置本地私钥（仍会自动尝试 UmeKit 与控制台日志明文融合）'}
                  </span>
                </div>
                <textarea
                  className="rsa-textarea"
                  placeholder="粘贴 PKCS#1 / PKCS#8 PEM 或 Base64 RSA 私钥（仅存本机 0600 权限文件，永不上传或暴露给模型）..."
                  value={rsaKeyInput}
                  onChange={(e) => setRsaKeyInput(e.target.value)}
                />
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                    支持自动解开请求头 ek + AES-ECB-PKCS7 加密的请求体与 result 响应载荷。
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {cryptoKeyStatus.configured && cryptoKeyStatus.source === 'plugin' && (
                      <button
                        type="button"
                        className="btn btn-stop btn-sm"
                        disabled={busyAction === 'rsa'}
                        onClick={() => void handleClearRsaKey()}
                      >
                        清除私钥
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setShowRsaPanel(false)}
                    >
                      收起
                    </button>
                    <button
                      type="button"
                      className="btn btn-accent btn-sm"
                      disabled={!rsaKeyInput.trim() || busyAction === 'rsa'}
                      onClick={() => void handleSaveRsaKey()}
                    >
                      保存并立即解密
                    </button>
                  </div>
                </div>
              </div>
            )}

            {showNetGuide && (
              <NetworkGuide
                mode="drawer"
                hostPlatform={hostPlatform}
                activeSession={activeSession}
                selectedKind={selectedTarget?.kind}
                activeDevice={devices.find((d) => d.id === (activeSession?.deviceId || selectedDeviceId))}
                busyAction={busyAction}
                onAction={(action, extra) => void handleNetworkCaptureAction(action, extra)}
                onCopy={handleCopyText}
                onOpenRsa={() => {
                  setShowNetGuide(false);
                  setShowRsaPanel(true);
                }}
                onClose={() => setShowNetGuide(false)}
              />
            )}

            {activeSession?.networkCapture?.proxyActive && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8,
                  padding: '6px 12px',
                  fontSize: 11.5,
                  borderBottom: '1px solid var(--border-subtle)',
                  background: 'var(--surface-sidebar)',
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 550 }}>
                  <span className="status-dot running" />
                  <span>本地代理</span>
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    handleCopyText(
                      `http://127.0.0.1:${activeSession.networkCapture?.proxyPort}`,
                      '本机代理地址',
                    )
                  }
                  title="点击复制本机代理地址"
                >
                  <IconCopy size={11} />
                  <span>127.0.0.1:{activeSession.networkCapture.proxyPort}</span>
                </button>
                {activeSession.networkCapture.proxyHost &&
                  activeSession.networkCapture.proxyHost !== '127.0.0.1' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        handleCopyText(
                          `http://${activeSession.networkCapture?.proxyHost}:${activeSession.networkCapture?.proxyPort}`,
                          '局域网代理地址',
                        )
                      }
                      title="点击复制局域网代理地址（适用于真机 Wi-Fi 代理）"
                    >
                      <IconCopy size={11} />
                      <span>
                        局域网 {activeSession.networkCapture.proxyHost}:{activeSession.networkCapture.proxyPort}
                      </span>
                    </button>
                  )}
                {(activeSession.kind === 'android' || activeSession.kind === 'flutter') && (
                  <button
                    type="button"
                    className={`btn btn-sm ${activeSession.networkCapture.deviceProxyConfigured ? 'btn-accent' : ''}`}
                    disabled={busyAction.startsWith('net:android_adb')}
                    onClick={() =>
                      void handleNetworkCaptureAction(
                        activeSession.networkCapture?.deviceProxyConfigured ? 'android_adb_off' : 'android_adb_on',
                      )
                    }
                    title="通过 adb reverse + settings put global http_proxy 自动转发 Android 流量，停止时自动还原"
                  >
                    <span>
                      {activeSession.networkCapture.deviceProxyConfigured ? 'ADB 代理已开启' : '配置 ADB 代理'}
                    </span>
                  </button>
                )}
                {isMacHost && (activeSession.kind === 'ios' || activeSession.kind === 'flutter') && (
                  <button
                    type="button"
                    className={`btn btn-sm ${activeSession.networkCapture.deviceCertInstalled ? 'btn-accent' : ''}`}
                    disabled={busyAction === 'net:ios_sim_ca'}
                    onClick={() => void handleNetworkCaptureAction('ios_sim_ca')}
                    title="向当前 iOS 模拟器自动安装并信任 Flunner CA 根证书以解密 HTTPS"
                  >
                    <span>
                      {activeSession.networkCapture.deviceCertInstalled ? '模拟器 CA 已信任' : '安装模拟器 CA'}
                    </span>
                  </button>
                )}
                {(isMacHost || isWindowsHost) && (
                  <button
                    type="button"
                    className={`btn btn-sm ${activeSession.networkCapture.systemProxyEnabled ? 'btn-accent' : ''}`}
                    disabled={busyAction.startsWith('net:mac_proxy') || busyAction.startsWith('net:system_proxy')}
                    onClick={() =>
                      void handleNetworkCaptureAction(
                        activeSession.networkCapture?.systemProxyEnabled ? 'system_proxy_off' : 'system_proxy_on',
                      )
                    }
                    title={
                      isMacHost
                        ? '临时开启 macOS 系统代理（iOS 模拟器共用宿主机网络，关闭代理或停止会话时自动还原）'
                        : '临时开启 Windows 系统代理（通过注册表配置并在关闭代理或停止会话时自动还原）'
                    }
                  >
                    <span>
                      {activeSession.networkCapture.systemProxyEnabled
                        ? `${systemProxyShortLabel}已开启`
                        : `开启 ${systemProxyShortLabel}`}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleNetworkCaptureAction('reveal_ca')}
                  title={`在 ${fileManagerLabel} 中显示 Flunner CA 根证书（供真机或浏览器手动安装信任）`}
                >
                  <span>CA 证书</span>
                </button>
              </div>
            )}

            {!activeSession ? (
              <div className="empty-state">
                <div className="empty-card">
                  <IconRadio size={32} />
                  <div className="empty-title">
                    {selectedTarget ? `${selectedTarget.label} · 暂无运行会话` : '全平台实时网络抓包'}
                  </div>
                  <span className="empty-meta">
                    {selectedTarget?.kind === 'flutter'
                      ? '运行 Flutter 后自动接入 Dart VM Service，并启用 UmeKit / 日志融合 / 本地 RSA 解密，也可叠加本地代理。'
                      : selectedTarget?.kind === 'web'
                        ? '运行 Web 后自动开启 Node HTTP/Fetch 抓包；还支持一键打开调试浏览器 (CDP) 或本地代理免配置抓包。'
                        : selectedTarget?.kind === 'android'
                          ? '运行 Android 后自动解析 logcat 网络日志（OkHttp / [HTTP]），并支持一键开启 ADB 本地 HTTP/HTTPS 代理。'
                          : selectedTarget?.kind === 'ios'
                            ? '运行 iOS 后自动解析控制台网络日志，并支持一键开启本地代理与 iOS 模拟器 CA 证书自动信任。'
                            : '支持 Flutter / Web / Android / iOS 全平台实时网络抓包与本地 RSA 自动解密；运行项目后即可查看。'}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
                    {selectedTarget && (
                      <button
                        type="button"
                        className="btn btn-run"
                        onClick={() => void handleRun()}
                        disabled={Boolean(busyAction)}
                        style={{ height: 32, padding: '0 18px' }}
                      >
                        <IconPlay size={11} />
                        <span>
                          {selectedTarget.kind !== 'web' && liveTargetSessions.length > 0
                            ? `在 ${selectedDeviceObj?.name || '所选设备'} 并行运行`
                            : `立即运行 ${selectedTarget.label}`}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setShowNetGuide(true)}
                      style={{ height: 32, padding: '0 14px' }}
                    >
                      <IconHelp size={12} />
                      <span>查看抓包指引</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="net-split">
                <div className="net-list-pane">
                  <div className="net-table-head">
                    <span>#</span>
                    <span>方法</span>
                    <span>状态</span>
                    <span>请求路径</span>
                    <span style={{ textAlign: 'right' }}>耗时</span>
                    <span style={{ textAlign: 'right' }}>大小</span>
                  </div>
                  <div className="net-list" ref={netListRef}>
                    {visibleNetwork.length === 0 ? (
                      <div className="empty-state">
                        <span>
                          {activeSession.vmConnected
                            ? '已连接 Dart VM Service，等待应用发起 HTTP 请求...'
                            : activeSession.networkCapture?.cdpConnected
                              ? '已连接浏览器 CDP 与 Node Hook，等待页面或服务端发起请求...'
                              : activeSession.networkCapture?.proxyActive
                                ? `本地抓包代理运行中（:${activeSession.networkCapture.proxyPort}），等待应用发起请求...`
                                : activeSession.kind === 'flutter'
                                  ? '等待 Dart VM Service 就绪，也可手动挂载 VM URI 或开启本地代理'
                                  : activeSession.kind === 'web'
                                    ? '已自动开启 Node 服务端抓包；点击上方「调试浏览器抓包」可免证书抓取浏览器全部请求'
                                    : activeSession.kind === 'android'
                                      ? '已自动监听 logcat（OkHttp / [HTTP]）；点击上方「开启代理抓包」可一键配置 ADB 代理捕获全部流量'
                                      : '已自动监听控制台网络日志；点击上方「开启代理抓包」并信任模拟器 CA / 开启系统代理即可捕获全部流量'}
                        </span>
                      </div>
                    ) : (
                      visibleNetwork.map((item, idx) => {
                        const code = item.statusCode;
                        const scClass =
                          item.state === 'error' || (code && code >= 500)
                            ? 's-5xx'
                            : code && code >= 400
                              ? 's-4xx'
                              : code && code >= 300
                                ? 's-3xx'
                                : code && code >= 200
                                  ? 's-2xx'
                                  : 's-pending';
                        return (
                          <div
                            key={item.id}
                            className={`net-row ${selectedNetId === item.id ? 'selected' : ''}`}
                            onClick={() => void handleSelectNetItem(item)}
                          >
                            <span className="net-seq">{String(idx + 1).padStart(3, '0')}</span>
                            <span className={`method-tag m-${item.method}`}>{item.method}</span>
                            <span className={`status-pill ${scClass}`}>
                              {code ?? (item.state === 'error' ? 'ERR' : '...')}
                            </span>
                            <span className="net-path" title={item.url}>
                              {item.decryptionSource && item.decryptionSource !== 'none' ? (
                                <span
                                  className="crypto-ico plain"
                                  title={`已自动解密：${DECRYPT_LABELS[item.decryptionSource]}`}
                                >
                                  <IconUnlock size={11} />
                                </span>
                              ) : item.isEncryptedWireOnly || item.hasEncryptedHeader ? (
                                <span
                                  className="crypto-ico cipher"
                                  title="加密请求 (ek)，点击右上角「解密私钥」配置 RSA 私钥或通过 UmeKit/日志融合解密"
                                >
                                  <IconLock size={11} />
                                </span>
                              ) : null}
                              <span className="net-path-text">{item.path}</span>
                            </span>
                            <span className="net-meta">
                              {item.durationMs !== undefined ? `${item.durationMs}ms` : '-'}
                            </span>
                            <span className="net-meta">{formatBytes(item.responseSize)}</span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                <div className="net-detail">
                  {!selectedNetDetail ? (
                    visibleNetwork.length === 0 ? (
                      <NetworkGuide
                        mode="inline"
                        hostPlatform={hostPlatform}
                        activeSession={activeSession}
                        selectedKind={selectedTarget?.kind}
                        activeDevice={devices.find((d) => d.id === (activeSession.deviceId || selectedDeviceId))}
                        busyAction={busyAction}
                        onAction={(action, extra) => void handleNetworkCaptureAction(action, extra)}
                        onCopy={handleCopyText}
                        onOpenRsa={() => {
                          setShowNetGuide(false);
                          setShowRsaPanel(true);
                        }}
                      />
                    ) : (
                      <div className="empty-state">
                        <span>点击左侧请求查看详情、格式化 JSON 与 cURL</span>
                      </div>
                    )
                  ) : (
                    <>
                      <div className="detail-tabs-bar">
                        <div className="detail-tabs-left">
                          {(['overview', 'headers', 'request', 'response'] as const).map((t) => (
                            <button
                              type="button"
                              key={t}
                              className={`detail-tab ${netDetailTab === t ? 'active' : ''}`}
                              onClick={() => setNetDetailTab(t)}
                            >
                              {t === 'overview'
                                ? '概览'
                                : t === 'headers'
                                  ? '请求头'
                                  : t === 'request'
                                    ? '请求数据'
                                    : '返回数据'}
                            </button>
                          ))}
                        </div>
                        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => handleCopyText(selectedNetDetail.curl, 'cURL')}
                            title="复制 cURL 命令"
                          >
                            <IconTerminal size={11} />
                            <span>cURL</span>
                          </button>
                          {selectedNetDetail.responseBody && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() =>
                                handleCopyText(selectedNetDetail.responseBody!, '响应数据')
                              }
                              title="复制完整响应正文"
                            >
                              <IconCopy size={11} />
                              <span>复制</span>
                            </button>
                          )}
                          {canMessage && (
                            <button
                              type="button"
                              className="btn btn-ai btn-sm"
                              onClick={handleSendNetToAi}
                              title="发送该接口详情给 AI 分析"
                            >
                              <IconSparkles size={11} />
                              <span>AI</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="detail-body">
                        {netDetailTab === 'overview' && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                            <div className="kv-grid">
                              <span className="kv-k">URL</span>
                              <span className="kv-v">{selectedNetDetail.url}</span>
                              <span className="kv-k">Method</span>
                              <span className="kv-v">{selectedNetDetail.method}</span>
                              <span className="kv-k">Status</span>
                              <span className="kv-v">
                                {selectedNetDetail.statusCode ?? selectedNetDetail.state}
                              </span>
                              <span className="kv-k">Duration</span>
                              <span className="kv-v">{selectedNetDetail.durationMs ?? '-'} ms</span>
                              <span className="kv-k">Size</span>
                              <span className="kv-v">{formatBytes(selectedNetDetail.responseSize)}</span>
                              <span className="kv-k">Content-Type</span>
                              <span className="kv-v">{selectedNetDetail.contentType || '-'}</span>
                              <span className="kv-k">Source</span>
                              <span className="kv-v">
                                {NETWORK_SOURCE_LABELS[selectedNetDetail.source] || selectedNetDetail.source}
                              </span>
                              {selectedNetDetail.error && (
                                <>
                                  <span className="kv-k">Error</span>
                                  <span className="kv-v" style={{ color: 'var(--danger)' }}>
                                    {selectedNetDetail.error}
                                  </span>
                                </>
                              )}
                            </div>
                            <div
                              style={{
                                padding: 10,
                                borderRadius: 8,
                                background: 'var(--surface-sidebar)',
                                border: '1px solid var(--border-subtle)',
                              }}
                            >
                              <CodeViewer text={selectedNetDetail.curl} />
                            </div>
                          </div>
                        )}

                        {netDetailTab === 'headers' && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                            <div>
                              <div style={{ color: 'var(--accent)', fontSize: 11.5, fontWeight: 600, marginBottom: 6 }}>
                                Request Headers
                              </div>
                              <CodeViewer
                                text={JSON.stringify(selectedNetDetail.requestHeaders || {}, null, 2)}
                                forceJson
                              />
                            </div>
                            <div>
                              <div style={{ color: 'var(--accent)', fontSize: 11.5, fontWeight: 600, marginBottom: 6 }}>
                                Response Headers
                              </div>
                              <CodeViewer
                                text={JSON.stringify(selectedNetDetail.responseHeaders || {}, null, 2)}
                                forceJson
                              />
                            </div>
                          </div>
                        )}

                        {netDetailTab === 'request' && (() => {
                          const hasAlt = Boolean(
                            selectedNetDetail.decryptedRequestBody &&
                              selectedNetDetail.wireRequestBody &&
                              selectedNetDetail.decryptedRequestBody !== selectedNetDetail.wireRequestBody,
                          );
                          const shownBody =
                            payloadViewMode === 'wire' && selectedNetDetail.wireRequestBody
                              ? selectedNetDetail.wireRequestBody
                              : selectedNetDetail.requestBody;
                          return (
                            <>
                              {(selectedNetDetail.hasEncryptedHeader ||
                                (selectedNetDetail.decryptionSource && selectedNetDetail.decryptionSource !== 'none')) && (
                                <div className="payload-banner">
                                  {selectedNetDetail.decryptionSource && selectedNetDetail.decryptionSource !== 'none' ? (
                                    <span className="dec-badge plain">
                                      <IconUnlock size={12} />
                                      <span>已自动解密 · {DECRYPT_LABELS[selectedNetDetail.decryptionSource]}</span>
                                    </span>
                                  ) : (
                                    <span className="dec-badge cipher">
                                      <IconLock size={12} />
                                      <span>加密载荷 (ek) · 未解密</span>
                                    </span>
                                  )}
                                  {hasAlt && (
                                    <div className="segmented-inline">
                                      <button
                                        type="button"
                                        className={`seg-inline-btn ${payloadViewMode === 'plain' ? 'active-soft' : ''}`}
                                        onClick={() => setPayloadViewMode('plain')}
                                      >
                                        明文
                                      </button>
                                      <button
                                        type="button"
                                        className={`seg-inline-btn ${payloadViewMode === 'wire' ? 'active-soft' : ''}`}
                                        onClick={() => setPayloadViewMode('wire')}
                                      >
                                        原始密文
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                              {shownBody ? (
                                <CodeViewer text={shownBody} />
                              ) : (
                                <span style={{ color: 'var(--text-3)' }}>(无请求体)</span>
                              )}
                            </>
                          );
                        })()}

                        {netDetailTab === 'response' && (() => {
                          const hasAlt = Boolean(
                            selectedNetDetail.decryptedResponseBody &&
                              selectedNetDetail.wireResponseBody &&
                              selectedNetDetail.decryptedResponseBody !== selectedNetDetail.wireResponseBody,
                          );
                          const shownBody =
                            payloadViewMode === 'wire' && selectedNetDetail.wireResponseBody
                              ? selectedNetDetail.wireResponseBody
                              : selectedNetDetail.responseBody;
                          return (
                            <>
                              {(selectedNetDetail.hasEncryptedHeader ||
                                (selectedNetDetail.decryptionSource && selectedNetDetail.decryptionSource !== 'none')) && (
                                <div className="payload-banner">
                                  {selectedNetDetail.decryptionSource && selectedNetDetail.decryptionSource !== 'none' ? (
                                    <span className="dec-badge plain">
                                      <IconUnlock size={12} />
                                      <span>已自动解密 · {DECRYPT_LABELS[selectedNetDetail.decryptionSource]}</span>
                                    </span>
                                  ) : (
                                    <span className="dec-badge cipher">
                                      <IconLock size={12} />
                                      <span>加密响应 (ek) · 可点击上方「解密私钥」配置 RSA 私钥</span>
                                    </span>
                                  )}
                                  {hasAlt && (
                                    <div className="segmented-inline">
                                      <button
                                        type="button"
                                        className={`seg-inline-btn ${payloadViewMode === 'plain' ? 'active-soft' : ''}`}
                                        onClick={() => setPayloadViewMode('plain')}
                                      >
                                        明文
                                      </button>
                                      <button
                                        type="button"
                                        className={`seg-inline-btn ${payloadViewMode === 'wire' ? 'active-soft' : ''}`}
                                        onClick={() => setPayloadViewMode('wire')}
                                      >
                                        原始密文
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                              {selectedNetDetail.responseImageDataUrl ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                  <img
                                    src={selectedNetDetail.responseImageDataUrl}
                                    alt="response preview"
                                    style={{
                                      maxWidth: '100%',
                                      maxHeight: 320,
                                      borderRadius: 8,
                                      objectFit: 'contain',
                                      background: 'var(--surface-sidebar)',
                                      border: '1px solid var(--border-hairline)',
                                    }}
                                  />
                                  <span className="empty-meta">{shownBody}</span>
                                </div>
                              ) : shownBody ? (
                                <CodeViewer text={shownBody} />
                              ) : (
                                <span style={{ color: 'var(--text-3)' }}>(无响应体或尚在加载)</span>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: PACKAGING & RELEASE */}
        {activeTab === 'package' && (
          <PackagePanel
            hostPlatform={hostPlatform}
            selectedTarget={selectedTarget}
            selectedWorktreePath={selectedWorktreePath}
            selectedDeviceId={selectedDeviceId}
            selectedConfig={selectedConfig}
            activeJob={activePackageJob}
            packageLogs={packageLogs}
            canMessage={canMessage}
            canUpdateContext={canUpdateContext}
            addedContextIds={addedContextIds}
            callTool={callTool}
            onJobStarted={(job) => {
              lastPkgLogSeqRef.current = 0;
              setPackageLogs([]);
              setPackageJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
            }}
            onCopyText={(t, label) => void handleCopyText(t, label)}
            onAddToConversation={(item) => void handleAddToConversation(item)}
            onSendToAi={(prompt, label) => void handleSendPromptToAi(prompt, label)}
            showToast={showToast}
          />
        )}

        {/* TAB 4: GIT BRANCHES, WORKTREES & HISTORY */}
        {activeTab === 'git' && (
          <GitPanel
            hostPlatform={hostPlatform}
            selectedTarget={selectedTarget}
            selectedWorktreePath={selectedWorktreePath}
            activeWorktree={activeWorktree}
            gitOverview={gitOverview}
            gitError={gitOverviewError}
            loadingOverview={loadingGitOverview}
            sessions={sessions}
            busy={
              busyAction === 'refresh' ||
              busyAction === 'prune_wt' ||
              busyAction.startsWith('git_')
            }
            canMessage={canMessage}
            canUpdateContext={canUpdateContext}
            addedContextIds={addedContextIds}
            callTool={callTool}
            onRefreshOverview={() => loadGitOverview()}
            onSelectWorktree={handleSelectWorktree}
            onCreateWorktree={handleCreateWorktree}
            onRemoveWorktree={handleRemoveWorktree}
            onPruneWorktrees={handlePruneWorktrees}
            onOpenWorktreeInFinder={handleOpenWorktreeInFinder}
            onSwitchBranch={handleSwitchBranch}
            onDeleteBranch={handleDeleteBranch}
            onSync={handleGitSync}
            onCopyText={(t, label) => void handleCopyText(t, label)}
            onAddToConversation={(item) => void handleAddToConversation(item)}
            onSendToAi={(prompt, label) => void handleSendPromptToAi(prompt, label)}
          />
        )}

        {/* TAB 5: DEVICES & MAINTENANCE TASKS */}
        {activeTab === 'tasks' && (
          <div className="panel">
            <div className="tasks-scroll">
              {selectedTarget && (
                <div className="section-card">
                  <div className="section-title">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                      <IconLayers size={16} />
                      <span>
                        快捷任务 · {selectedTarget.label}
                        {activeWorktree && !activeWorktree.isDefaultForTarget ? ` (${activeWorktree.label})` : ''}
                      </span>
                    </span>
                    <span className="empty-meta">{effectiveTargetPath}</span>
                  </div>
                  <div className="task-grid">
                    {maintenanceTasks.map((t) => {
                      const reqKey = `${effectiveTargetPath || selectedTarget?.id || 'global'}:${t.id}`;
                      const isRunningThis =
                        pendingMaintenanceKeys.has(reqKey) ||
                        activeMaintenanceTasks.some(
                          (m) =>
                            m.task === t.id &&
                            ((effectiveTargetPath && m.targetPath === effectiveTargetPath) ||
                              (selectedTarget && m.targetId === selectedTarget.id)),
                        );
                      return (
                        <button
                          type="button"
                          key={t.id}
                          className="btn"
                          disabled={isRunningThis || Boolean(busyAction)}
                          onClick={() => void handleMaintenanceTask(t.id)}
                        >
                          {isRunningThis ? (
                            <span className="status-dot busy active-blink" />
                          ) : t.id.includes('get') || t.id.includes('install') ? (
                            <IconDownload size={12} />
                          ) : t.id.includes('clean') ? (
                            <IconLayers size={13} />
                          ) : t.id.includes('doctor') || t.id.includes('lint') ? (
                            <IconWrench size={12} />
                          ) : t.id.includes('devtools') || t.id.includes('build') || t.id.includes('xcode') ? (
                            <IconCode size={12} />
                          ) : t.id.includes('simulator') ? (
                            <IconSmartphone size={12} />
                          ) : (
                            <IconFolder size={12} />
                          )}
                          <span>{isRunningThis ? '执行中...' : t.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="section-card">
                <div className="section-title">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <IconSmartphone size={14} />
                    <span>本机设备与模拟器 ({devices.length})</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void refreshDevices({ full: true, silent: false, showFeedback: true })}
                    disabled={refreshingDevices || busyAction === 'refresh'}
                  >
                    <IconRefresh
                      size={12}
                      className={refreshingDevices || busyAction === 'refresh' ? 'spin' : ''}
                    />
                    <span>重新扫描</span>
                  </button>
                </div>
                {devices.map((d) => {
                  const devSess = targetSessionByDeviceId.get(d.id);
                  const devLive = Boolean(devSess && isSessionLive(devSess.status));
                  const canRunOnDevice = Boolean(
                    selectedTarget &&
                      selectedTarget.kind !== 'web' &&
                      (d.state === 'connected' || d.state === 'booted') &&
                      isDeviceCompatibleWithTarget(d, selectedTarget, activeTargetDeviceIds),
                  );
                  return (
                  <div key={d.id} className="device-row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span
                        className={`status-dot ${devLive ? 'running active-blink' : d.state === 'connected' || d.state === 'booted' ? 'running' : ''}`}
                      />
                      <span className="device-icon-wrap">
                        {d.platform === 'android' ? (
                          <IconPlatform kind="android" size={15} />
                        ) : d.platform === 'web' ? (
                          <IconPlatform kind="web" size={15} />
                        ) : (
                          <IconSmartphone size={15} />
                        )}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 580 }}>{d.name}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-3)' }}>
                          {d.platform.toUpperCase()} · {d.state} {d.sdk ? `· ${d.sdk}` : ''} · {d.id}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {devLive && devSess && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              handleFocusSession(devSess);
                              setActiveTab('console');
                            }}
                          >
                            查看日志
                          </button>
                          <button
                            type="button"
                            className="btn btn-stop btn-sm"
                            onClick={() => void handleStop(devSess.id)}
                          >
                            停止
                          </button>
                        </>
                      )}
                      {!devLive && canRunOnDevice && (
                        <button
                          type="button"
                          className="btn btn-run btn-sm"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleRun({ deviceId: d.id })}
                          title={
                            liveTargetSessions.length > 0
                              ? `在 ${d.name} 上并行运行 ${selectedTarget?.label}`
                              : `在 ${d.name} 上运行 ${selectedTarget?.label}`
                          }
                        >
                          <IconPlay size={10} />
                          <span>{liveTargetSessions.length > 0 ? '并行运行' : '运行'}</span>
                        </button>
                      )}
                      {d.platform === 'ios' && d.isEmulator && d.state === 'shutdown' ? (
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          onClick={async () => {
                            const res = await callTool<{ message?: string; devices?: DeviceInfo[] }>(
                              'app_device_action',
                              { action: 'boot_ios', deviceId: d.udid || d.id },
                            );
                            if (res?.devices) setDevices(res.devices);
                            if (res?.message) showToast(res.message);
                          }}
                        >
                          启动模拟器
                        </button>
                      ) : d.platform === 'ios' && d.isEmulator && d.state === 'booted' ? (
                        <button
                          type="button"
                          className="btn btn-stop btn-sm"
                          onClick={async () => {
                            const res = await callTool<{ message?: string; devices?: DeviceInfo[] }>(
                              'app_device_action',
                              { action: 'shutdown_ios', deviceId: d.udid || d.id },
                            );
                            if (res?.devices) setDevices(res.devices);
                            if (res?.message) showToast(res.message);
                          }}
                        >
                          关闭
                        </button>
                      ) : d.state === 'avd' ? (
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          onClick={async () => {
                            const res = await callTool<{ message?: string; devices?: DeviceInfo[] }>(
                              'app_device_action',
                              { action: 'launch_avd', deviceId: d.avdName || d.id },
                            );
                            if (res?.devices) setDevices(res.devices);
                            if (res?.message) showToast(res.message);
                          }}
                        >
                          启动 AVD
                        </button>
                      ) : !devLive && !canRunOnDevice ? (
                        <span className="connected-badge">已连接</span>
                      ) : null}
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        </main>
      </div>

      <ActiveTasksModal
        open={showTasksModal}
        tasks={activeTasks}
        stoppingAll={stoppingAllTasks}
        stoppingKeys={stoppingTaskKeys}
        onClose={() => setShowTasksModal(false)}
        onStopTask={(task) => void handleStopSingleTask(task)}
        onStopAll={() => void handleStopAllTasks()}
        onJumpToTask={handleJumpToTask}
      />

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
