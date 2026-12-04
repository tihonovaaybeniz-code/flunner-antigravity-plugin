export type ProjectKind = 'flutter' | 'web' | 'android' | 'ios';

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

export interface LaunchConfig {
  name: string;
  type?: string;
  program?: string;
  args?: string[];
  flutterMode?: string;
  cwd?: string;
}

export interface WebScript {
  name: string;
  command: string;
  recommended?: boolean;
}

export interface WorktreeInfo {
  path: string;          // git worktree root path
  projectPath: string;   // resolved target project path inside this worktree
  folderName: string;
  branch: string;
  label: string;
  head?: string;
  isMain: boolean;
  isDetached: boolean;
  isDefaultForTarget: boolean;
  prunable: boolean;
  exists: boolean;
  targetExists: boolean;
  dirtyCount?: number;
}

export interface GitBranchInfo {
  name: string;
  shortName: string;
  remote?: string;
  isRemote: boolean;
  isCurrent: boolean;
  headSha: string;
  authorName?: string;
  subject?: string;
  committerDateIso?: string;
  committerRelative?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  checkedOutWorktreePath?: string;
  checkedOutWorktreeName?: string;
}

export interface GitWorkingChange {
  path: string;
  origPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  statusLabel: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict' | 'copied';
  staged: boolean;
}

export interface GitRepoOverview {
  isGitRepo: boolean;
  repoRoot: string;
  mainRepoRoot: string;
  repoName: string;
  worktreePath: string;
  currentBranch: string;
  isDetached: boolean;
  headSha: string;
  defaultRemoteBranch?: string;
  ahead: number;
  behind: number;
  upstream?: string;
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changes: GitWorkingChange[];
  worktrees: WorktreeInfo[];
  localBranches: GitBranchInfo[];
  remoteBranches: GitBranchInfo[];
}

export interface GitCommitRef {
  label: string;
  kind: 'head' | 'local' | 'remote' | 'tag';
}

export interface GitCommitSummary {
  sha: string;
  shortSha: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  dateIso: string;
  relativeDate: string;
  subject: string;
  refs: GitCommitRef[];
}

export interface GitCommitFileChange {
  path: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
}

export interface GitCommitDetail extends GitCommitSummary {
  body: string;
  files: GitCommitFileChange[];
  totalAdditions: number;
  totalDeletions: number;
  diff: string;
  diffTruncated: boolean;
}

export interface RunnableTarget {
  id: string;
  projectId: string;
  projectName: string;
  label: string;
  rootPath: string;
  targetPath: string;
  relativePath: string;
  gitRepoRoot?: string;
  gitSubpath?: string;
  worktrees?: WorktreeInfo[];
  kind: ProjectKind;
  branch?: string;
  fvmVersion?: string;
  flutterPlatforms?: Array<'android' | 'ios' | 'web' | 'macos' | 'windows' | 'linux'>;
  packageManager?: PackageManager;
  webScripts?: WebScript[];
  androidModules?: string[];
  androidAppId?: string;
  iosWorkspace?: string;
  iosProject?: string;
  iosHasPodfile?: boolean;
  iosSchemes?: string[];
  launchConfigs?: LaunchConfig[];
}

export interface ProjectEntry {
  id: string;
  name: string;
  source: 'antigravity' | 'custom';
  folders: string[];
  targets: RunnableTarget[];
  worktrees: WorktreeInfo[];
  lastModifiedMs: number;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: 'ios' | 'android' | 'macos' | 'web' | 'desktop' | 'other';
  supportedKinds: ProjectKind[];
  isEmulator: boolean;
  state: 'connected' | 'booted' | 'shutdown' | 'avd';
  sdk?: string;
  targetPlatform?: string;
  avdName?: string;
  udid?: string;
  serial?: string;
}

export type SessionStatus =
  | 'starting'
  | 'running'
  | 'reloading'
  | 'stopping'
  | 'stopped'
  | 'error';

export type LogLevel = 'info' | 'warn' | 'error' | 'command' | 'system';

export interface LogEntry {
  seq: number;
  ts: number;
  level: LogLevel;
  text: string;
  isHttp?: boolean;
}

export type DecryptionSource = 'none' | 'umekit' | 'console' | 'local-rsa';

export type NetworkSource =
  | 'vm-service'
  | 'console'
  | 'umekit'
  | 'cdp'
  | 'node-hook'
  | 'proxy';

export interface NetworkCaptureState {
  channels: NetworkSource[];
  vmConnected: boolean;
  cdpConnected: boolean;
  cdpPort?: number;
  cdpUrl?: string;
  nodeHookActive: boolean;
  proxyActive: boolean;
  proxyHost?: string;
  proxyPort?: number;
  proxyHttpsMitm?: boolean;
  caCertPath?: string;
  deviceProxyConfigured?: boolean;
  deviceCertInstalled?: boolean;
  systemProxyEnabled?: boolean;
}

export interface CryptoKeyStatus {
  configured: boolean;
  bitSize?: number;
  source?: 'plugin' | 'flunner-native';
  error?: string;
}

export interface NetworkEntrySummary {
  seq: number;
  id: string;
  method: string;
  url: string;
  path: string;
  host: string;
  statusCode?: number;
  durationMs?: number;
  responseSize?: number;
  contentType?: string;
  startTimeMs: number;
  state: 'pending' | 'completed' | 'error';
  error?: string;
  source: NetworkSource;
  hasEncryptedHeader?: boolean;
  decryptionSource?: DecryptionSource;
  isEncryptedWireOnly?: boolean;
}

export interface NetworkEntryDetail extends NetworkEntrySummary {
  requestHeaders?: Record<string, unknown>;
  responseHeaders?: Record<string, unknown>;
  requestBody?: string;
  responseBody?: string;
  wireRequestBody?: string;
  wireResponseBody?: string;
  decryptedRequestBody?: string;
  decryptedResponseBody?: string;
  responseImageDataUrl?: string;
  curl: string;
}

export interface SessionSummary {
  id: string;
  targetId: string;
  projectId: string;
  projectName: string;
  label: string;
  kind: ProjectKind;
  targetPath: string;
  status: SessionStatus;
  deviceId?: string;
  deviceName?: string;
  devicePlatform?: DeviceInfo['platform'];
  configName?: string;
  startedAt: number;
  stoppedAt?: number;
  pid?: number;
  appId?: string;
  vmServiceUri?: string;
  vmConnected: boolean;
  networkCapture?: NetworkCaptureState;
  devServerUrl?: string;
  logCount: number;
  errorCount: number;
  networkCount: number;
  lastError?: string;
}

export interface MaintenanceTaskSummary {
  id: string;
  task: string;
  label: string;
  targetId?: string;
  projectId?: string;
  projectName?: string;
  targetLabel?: string;
  kind?: ProjectKind;
  targetPath?: string;
  status: 'running' | 'stopping';
  startedAt: number;
  command: string;
}

export interface SavedPrefs {
  customFolders: string[];
  selectedTargetId?: string;
  selectedDevicesByKind: Partial<Record<ProjectKind, string>>;
  selectedConfigsByTarget: Record<string, string>;
  selectedWorktreesByTarget: Record<string, string>;
  recentTargetIds: string[];
  sidebarWidth?: number;
}

export interface WorkbenchBootstrap {
  hostPlatform?: string;
  projects: ProjectEntry[];
  devices: DeviceInfo[];
  sessions: SessionSummary[];
  prefs: SavedPrefs;
  focusTargetId?: string;
  focusTab?: 'console' | 'network' | 'package' | 'git' | 'tasks';
  cryptoKeyStatus?: CryptoKeyStatus;
  packageJobs?: PackageJobSummary[];
  maintenanceTasks?: MaintenanceTaskSummary[];
  sdkSummary: {
    flutter?: string;
    fvm?: string;
    adb?: string;
    xcodebuild?: string;
    pnpm?: string;
    npm?: string;
  };
}

export interface PollStateResult {
  sessions: SessionSummary[];
  activeSession?: SessionSummary;
  logs: LogEntry[];
  logsReset: boolean;
  lastLogSeq: number;
  network: NetworkEntrySummary[];
  networkReset: boolean;
  lastNetSeq: number;
  packageJobs: PackageJobSummary[];
  activePackageJob?: PackageJobSummary;
  packageLogs: LogEntry[];
  packageLogsReset: boolean;
  lastPkgLogSeq: number;
  maintenanceTasks: MaintenanceTaskSummary[];
  serverTimeMs: number;
}

export interface PackageChannelInfo {
  name: string;
  label: string;
}

export interface PackageBrandInfo {
  flavor: string;
  displayName: string;
  applicationId?: string;
}

export interface VersionInfo {
  buildName: string;
  buildNumber: string;
  full: string;
  sourceFile?: string;
}

export interface PackageProfile {
  targetId: string;
  targetPath: string;
  kind: ProjectKind;
  strategy: 'channel-scripts' | 'flutter-standard' | 'web-build' | 'android-gradle' | 'ios-xcode';
  currentVersion: VersionInfo;
  hasChannelScripts: boolean;
  supportsVersionFlag: boolean;
  hasHardenScript: boolean;
  channels: PackageChannelInfo[];
  brands: PackageBrandInfo[];
  defaultFlavor?: string;
  envs: string[];
  formats: Array<{ id: string; label: string }>;
  outputHint?: string;
}

export interface PackageArtifact {
  name: string;
  path: string;
  relativePath: string;
  sizeBytes: number;
  mtimeMs: number;
  ext: string;
  channel?: string;
  hardened?: boolean;
}

export type PackageJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface PackageJobSummary {
  id: string;
  targetId: string;
  projectId: string;
  projectName: string;
  label: string;
  kind: ProjectKind;
  targetPath: string;
  status: PackageJobStatus;
  startedAt: number;
  finishedAt?: number;
  version: string;
  env?: string;
  flavor?: string;
  format: string;
  channels?: string[];
  hardenChannels?: string[];
  currentStep: string;
  logCount: number;
  errorCount: number;
  outputDir?: string;
  artifacts: PackageArtifact[];
  lastError?: string;
}
