import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import type { DeviceInfo, ProjectKind, WorkbenchBootstrap } from '../shared/types.js';
import {
  bootIosSimulator,
  discoverDevices,
  discoverDevicesDetailed,
  launchAndroidEmulator,
  shutdownIosSimulator,
} from './devices.js';
import { copyTextToSystemClipboard, getSdkSummary, PluginStateStore } from './env.js';
import {
  discoverProjects,
  findTargetByPathOrName,
  loadIosSchemes,
  pruneWorktrees,
  resolveEffectiveTargetPath,
} from './projects.js';
import {
  createGitWorktree,
  deleteGitBranch,
  getGitCommitDetail,
  getGitCommitHistory,
  getGitRepoOverview,
  getGitWorkingDiff,
  removeGitWorktree,
  switchGitBranch,
  syncGitBranch,
} from './git.js';
import { RsaKeyStore } from './networkCrypto.js';
import { inspectPackageProfile, PackageManagerRunner } from './packager.js';
import { RunnerManager } from './runner.js';

const APP_URI = 'ui://flunner/app.html';
const APP_ONLY_META = { ui: { visibility: ['app'] as Array<'app' | 'model'> } };

function parseCliArgs(argv: string[]): { dataDir: string; uiHtmlPath: string } {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  let dataDir = process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'flunner');
  let uiHtmlPath = process.env.FLUNNER_APP_HTML || resolve(__dirname, '../ui/app.html');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--ui-html' && argv[i + 1]) {
      uiHtmlPath = argv[++i];
    } else if (arg.startsWith('--ui-html=')) {
      uiHtmlPath = arg.slice('--ui-html='.length);
    }
  }
  return { dataDir, uiHtmlPath };
}

function asTextResult(text: string, structuredContent?: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

async function main(): Promise<void> {
  const { dataDir, uiHtmlPath } = parseCliArgs(process.argv.slice(2));
  const stateStore = new PluginStateStore(dataDir);
  const rsaKeyStore = new RsaKeyStore(dataDir);
  const runner = new RunnerManager(rsaKeyStore, dataDir);
  const packager = new PackageManagerRunner();

  const server = new McpServer({
    name: 'flunner-workbench',
    version: '0.3.1',
  });

  // 1. Register single-file HTML MCP App resource
  registerAppResource(
    server,
    'Flunner Workbench UI',
    APP_URI,
    {
      description: 'Interactive multi-platform runtime workbench UI (Flutter, Web, Android, iOS).',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          permissions: {
            clipboardWrite: {},
          },
        },
      },
    },
    async () => {
      let html = '';
      if (existsSync(uiHtmlPath)) {
        html = readFileSync(uiHtmlPath, 'utf-8');
      } else {
        html = `<!doctype html><html><body style="font-family:system-ui;padding:24px;"><h3>Flunner UI bundle not found</h3><p>Expected at: ${uiHtmlPath}</p></body></html>`;
      }
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
          },
        ],
      };
    },
  );

  async function buildBootstrap(opts?: {
    projectPath?: string;
    projectName?: string;
    tab?: 'console' | 'network' | 'package' | 'git' | 'tasks';
    refreshDevices?: boolean;
  }): Promise<WorkbenchBootstrap> {
    const prefs = stateStore.get();
    const [projects, devices] = await Promise.all([
      discoverProjects(prefs.customFolders),
      discoverDevices(Boolean(opts?.refreshDevices)),
    ]);
    const sessions = runner.listSessions();

    let focusTargetId: string | undefined;
    if (opts?.projectPath || opts?.projectName) {
      const matched = findTargetByPathOrName(projects, {
        projectPath: opts.projectPath,
        projectName: opts.projectName,
      });
      if (matched) {
        focusTargetId = matched.id;
        stateStore.touchRecent(matched.id);
      }
    }

    return {
      hostPlatform: process.platform,
      projects,
      devices,
      sessions,
      prefs: stateStore.get(),
      focusTargetId,
      focusTab: opts?.tab,
      cryptoKeyStatus: rsaKeyStore.getStatus(),
      packageJobs: packager.listJobs(),
      maintenanceTasks: runner.listActiveMaintenanceTasks(),
      sdkSummary: getSdkSummary(),
    };
  }

  // 2. Primary UI Entrypoint Tool (aux_pane + global sidebar full page)
  registerAppTool(
    server,
    'open_workbench',
    {
      title: 'Flunner Workbench',
      description:
        'Open the interactive Flunner multi-platform workbench UI (lists Antigravity Flutter, Web, Android, and iOS projects, devices, live console logs, Dart VM Service network inspector, and custom-version packaging). Pass projectPath to focus the active workspace.',
      inputSchema: {
        projectPath: z.string().optional().describe('Optional workspace folder path to focus on.'),
        projectName: z.string().optional().describe('Optional project name to focus on.'),
        tab: z
          .enum(['console', 'network', 'package', 'git', 'tasks'])
          .optional()
          .describe('Optional tab to focus when opening the workbench.'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Flunner' },
            { type: 'global', title: 'Flunner' },
          ],
        },
      },
    },
    async (args) => {
      const bootstrap = await buildBootstrap({
        projectPath: args?.projectPath,
        projectName: args?.projectName,
        tab: args?.tab,
      });
      const totalTargets = bootstrap.projects.reduce((acc, p) => acc + p.targets.length, 0);
      const runningCount = bootstrap.sessions.filter(
        (s) => s.status === 'running' || s.status === 'starting' || s.status === 'reloading',
      ).length;
      const lines = [
        `Flunner Workbench ready: ${bootstrap.projects.length} projects (${totalTargets} runnable targets), ${bootstrap.devices.length} devices, ${runningCount} active sessions.`,
        ...bootstrap.projects
          .filter((p) => p.targets.length > 0)
          .slice(0, 12)
          .map(
            (p) =>
              `- ${p.name}: ${p.targets.map((t) => `[${t.kind}] ${t.relativePath === '.' ? t.targetPath : t.relativePath}`).join(', ')}`,
          ),
      ];
      return asTextResult(lines.join('\n'), bootstrap as unknown as Record<string, unknown>);
    },
  );

  // 3. Public MCP Tools (usable by both Model and App)

  server.registerTool(
    'list_projects',
    {
      title: 'List Projects',
      description:
        'Discover Antigravity projects and custom folders with auto-detected Flutter, Web, Android, and iOS runnable targets and Git worktrees.',
      inputSchema: {
        kind: z
          .enum(['flutter', 'web', 'android', 'ios'])
          .optional()
          .describe('Filter targets by platform kind.'),
      },
    },
    async (args) => {
      const prefs = stateStore.get();
      let projects = await discoverProjects(prefs.customFolders);
      if (args?.kind) {
        projects = projects
          .map((p) => ({ ...p, targets: p.targets.filter((t) => t.kind === args.kind) }))
          .filter((p) => p.targets.length > 0);
      }
      const summary = projects
        .map(
          (p) =>
            `${p.name} (${p.folders[0] || ''}): ${
              p.targets.length > 0
                ? p.targets.map((t) => `[${t.kind}] ${t.label}`).join('; ')
                : 'no runnable targets detected'
            }`,
        )
        .join('\n');
      return asTextResult(summary || 'No projects found.', { projects });
    },
  );

  server.registerTool(
    'list_devices',
    {
      title: 'List Devices & Simulators',
      description:
        'List connected Flutter devices, Android ADB devices/AVDs, iOS Simulators/physical devices, and Local Web target.',
      inputSchema: {
        refresh: z.boolean().optional().describe('Bypass short device cache and force re-probe.'),
        fast: z
          .boolean()
          .optional()
          .describe('Use fast native device probes (adb/simctl/devicectl) without blocking on slow flutter devices scan when desktop/web cache exists.'),
      },
    },
    async (args) => {
      const { devices, fullProbe } = await discoverDevicesDetailed({
        forceRefresh: Boolean(args?.refresh),
        fast: Boolean(args?.fast),
      });
      const lines = devices.map(
        (d) => `- [${d.platform}/${d.state}] ${d.name} (${d.id})${d.sdk ? ` · ${d.sdk}` : ''}`,
      );
      return asTextResult(lines.join('\n') || 'No devices found.', { devices, fullProbe });
    },
  );

  server.registerTool(
    'list_sessions',
    {
      title: 'List Runtime Sessions',
      description: 'List active and recent Flunner runtime sessions across all projects.',
      inputSchema: {},
    },
    async () => {
      const sessions = runner.listSessions();
      const lines = sessions.map(
        (s) =>
          `- ${s.id} [${s.kind}/${s.status}] ${s.label} on ${s.deviceName || s.deviceId || 'default'} (logs=${s.logCount}, errors=${s.errorCount}, net=${s.networkCount})${s.devServerUrl ? ` -> ${s.devServerUrl}` : ''}`,
      );
      return asTextResult(lines.join('\n') || 'No runtime sessions yet.', { sessions });
    },
  );

  server.registerTool(
    'run_project',
    {
      title: 'Run Project',
      description:
        'Start a Flutter, Web, Android native, or iOS native target. Provide targetId or projectPath/projectName. Supports running the same project simultaneously on multiple devices (e.g., iOS + Android + Web).',
      inputSchema: {
        targetId: z.string().optional().describe('Exact target ID from list_projects.'),
        projectPath: z.string().optional().describe('Project or target folder path.'),
        projectName: z.string().optional().describe('Project display name.'),
        kind: z.enum(['flutter', 'web', 'android', 'ios']).optional().describe('Explicit target kind.'),
        deviceId: z.string().optional().describe('Target device/simulator ID from list_devices.'),
        configName: z
          .string()
          .optional()
          .describe('Launch config name (Flutter), npm script (Web), Gradle module (Android), or Xcode scheme (iOS).'),
        worktreePath: z.string().optional().describe('Optional Git worktree root path override.'),
        extraArgs: z.array(z.string()).optional().describe('Additional CLI arguments.'),
        replaceOtherDevices: z
          .boolean()
          .optional()
          .describe('If true, stop other active device sessions on the same project worktree before starting.'),
      },
    },
    async (args) => {
      const prefs = stateStore.get();
      const projects = await discoverProjects(prefs.customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
        projectName: args.projectName,
        kind: args.kind as ProjectKind | undefined,
      });
      if (!target) {
        return asTextResult('Target project not found. Call list_projects to inspect available targets.', undefined, true);
      }

      let devices = await discoverDevices(false);
      let device = args.deviceId ? devices.find((d) => d.id === args.deviceId) : undefined;
      if (args.deviceId && !device) {
        devices = await discoverDevices({ forceRefresh: true, fast: true });
        device = devices.find((d) => d.id === args.deviceId);
      }
      if (!device && target.kind === 'web') {
        device = devices.find((d) => d.id === 'web:local');
      } else if (!device && target.kind !== 'web') {
        const preferredId = prefs.selectedDevicesByKind[target.kind];
        device =
          (preferredId ? devices.find((d) => d.id === preferredId) : undefined) ||
          devices.find(
            (d) =>
              d.supportedKinds.includes(target.kind) &&
              (d.state === 'connected' || d.state === 'booted'),
          ) ||
          devices.find((d) => d.supportedKinds.includes(target.kind));
      }

      stateStore.touchRecent(target.id);
      if (device) {
        stateStore.update({ selectedDevicesByKind: { [target.kind]: device.id } });
      }
      if (args.configName !== undefined) {
        stateStore.update({ selectedConfigsByTarget: { [target.id]: args.configName } });
      }

      const session = await runner.run({
        target,
        device,
        configName: args.configName || undefined,
        worktreePath: args.worktreePath,
        extraArgs: args.extraArgs,
        replaceOtherDevices: args.replaceOtherDevices,
      });

      return asTextResult(
        `Started session ${session.id} for ${session.label} [${session.kind}] on ${session.deviceName || 'default'}.`,
        { session, sessions: runner.listSessions() },
      );
    },
  );

  server.registerTool(
    'rerun_session',
    {
      title: 'Full Rerun Session',
      description:
        'Stop and cold-start a session with the same target (optionally overriding deviceId or configName).',
      inputSchema: {
        sessionId: z.string().describe('Session ID to rerun.'),
        deviceId: z.string().optional().describe('Optional device/simulator ID override.'),
        configName: z.string().optional().describe('Optional launch config / script / scheme override.'),
      },
    },
    async (args) => {
      try {
        let deviceOverride: DeviceInfo | undefined;
        if (args.deviceId) {
          const devices = await discoverDevices(false);
          deviceOverride = devices.find((d) => d.id === args.deviceId);
        }
        const session = await runner.rerun(args.sessionId, {
          device: deviceOverride,
          configName: args.configName,
        });
        if (deviceOverride) {
          stateStore.update({ selectedDevicesByKind: { [session.kind]: deviceOverride.id } });
        }
        if (args.configName !== undefined) {
          stateStore.update({ selectedConfigsByTarget: { [session.targetId]: args.configName } });
        }
        return asTextResult(`Reran as session ${session.id} (${session.label}).`, {
          session,
          sessions: runner.listSessions(),
        });
      } catch (err) {
        return asTextResult((err as Error).message, undefined, true);
      }
    },
  );

  server.registerTool(
    'stop_session',
    {
      title: 'Stop Session',
      description: 'Stop a running session gracefully (call again while stopping to force kill).',
      inputSchema: {
        sessionId: z.string().describe('Session ID to stop.'),
      },
    },
    async (args) => {
      try {
        const session = await runner.stop(args.sessionId);
        return asTextResult(`Stopped session ${session.id}.`, {
          session,
          sessions: runner.listSessions(),
        });
      } catch (err) {
        return asTextResult((err as Error).message, undefined, true);
      }
    },
  );

  server.registerTool(
    'hot_reload',
    {
      title: 'Hot Reload (Flutter)',
      description:
        'Trigger Flutter Hot Reload on a running Flutter session (or all active Flutter device sessions on the same worktree).',
      inputSchema: {
        sessionId: z.string().describe('Flutter session ID.'),
        allDevicesForTarget: z
          .boolean()
          .optional()
          .describe('If true, hot reload all active Flutter devices sharing the same project worktree.'),
      },
    },
    async (args) => {
      if (args.allDevicesForTarget) {
        const summary = runner.getSessionSummary(args.sessionId);
        if (!summary) {
          return asTextResult(`Session not found: ${args.sessionId}`, { ok: false }, true);
        }
        const res = await runner.hotReloadTarget(summary.targetPath, summary.kind);
        return asTextResult(res.message, res, !res.ok);
      }
      const res = await runner.hotReload(args.sessionId);
      return asTextResult(res.message, res, !res.ok);
    },
  );

  server.registerTool(
    'hot_restart',
    {
      title: 'Hot Restart',
      description:
        'Trigger Flutter Hot Restart (or full restart for Web/Android/iOS sessions), optionally across all active devices on the same worktree.',
      inputSchema: {
        sessionId: z.string().describe('Session ID.'),
        allDevicesForTarget: z
          .boolean()
          .optional()
          .describe('If true, hot restart all active device sessions sharing the same project worktree.'),
      },
    },
    async (args) => {
      if (args.allDevicesForTarget) {
        const summary = runner.getSessionSummary(args.sessionId);
        if (!summary) {
          return asTextResult(`Session not found: ${args.sessionId}`, { ok: false }, true);
        }
        const res = await runner.hotRestartTarget(summary.targetPath, summary.kind);
        return asTextResult(res.message, { ...res, sessions: runner.listSessions() }, !res.ok);
      }
      const res = await runner.hotRestart(args.sessionId);
      return asTextResult(
        res.message,
        res.session ? { ...res, sessions: runner.listSessions() } : res,
        !res.ok,
      );
    },
  );

  server.registerTool(
    'get_logs',
    {
      title: 'Get Session Logs',
      description: 'Read console logs from a runtime session with optional level and keyword filtering.',
      inputSchema: {
        sessionId: z.string().describe('Session ID.'),
        level: z.enum(['info', 'warn', 'error', 'command', 'system']).optional(),
        search: z.string().optional().describe('Case-insensitive substring filter.'),
        tail: z.number().int().min(1).max(2000).optional().describe('Number of latest matching lines (default 200).'),
        hideHttp: z.boolean().optional(),
      },
    },
    async (args) => {
      const logs = runner.getLogs(args.sessionId, {
        level: args.level,
        search: args.search,
        tail: args.tail ?? 200,
        hideHttp: args.hideHttp,
      });
      const text = logs
        .map((l) => `[${new Date(l.ts).toISOString().slice(11, 23)}] [${l.level.toUpperCase()}] ${l.text}`)
        .join('\n');
      return asTextResult(text || '(No matching logs)', { logs, count: logs.length });
    },
  );

  server.registerTool(
    'list_network_requests',
    {
      title: 'List Network Requests',
      description:
        'List captured HTTP/HTTPS requests from any session (Flutter VM Service/UmeKit, Web CDP/Node Hook, Android/iOS console logs, or Local MITM Proxy).',
      inputSchema: {
        sessionId: z.string().describe('Session ID.'),
        search: z.string().optional(),
        tail: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) => {
      const requests = runner.listNetworkRequests(args.sessionId, {
        search: args.search,
        tail: args.tail ?? 100,
      });
      const text = requests
        .map(
          (r) =>
            `${r.id} | ${r.method} ${r.statusCode ?? r.state} | ${r.durationMs ?? '-'}ms | ${r.url}`,
        )
        .join('\n');
      return asTextResult(text || '(No captured HTTP requests)', { requests });
    },
  );

  server.registerTool(
    'get_network_request',
    {
      title: 'Get Network Request Detail',
      description: 'Inspect full headers, request/response body, and cURL command for a captured HTTP request.',
      inputSchema: {
        sessionId: z.string(),
        requestId: z.string(),
      },
    },
    async (args) => {
      const detail = await runner.getNetworkRequestDetail(args.sessionId, args.requestId);
      if (!detail) {
        return asTextResult(`Request ${args.requestId} not found in ${args.sessionId}.`, undefined, true);
      }
      const summary = [
        `${detail.method} ${detail.url}`,
        `Status: ${detail.statusCode ?? detail.state} | Duration: ${detail.durationMs ?? '-'}ms | Size: ${detail.responseSize ?? '-'}B`,
        detail.error ? `Error: ${detail.error}` : '',
        detail.requestBody ? `\n--- Request Body ---\n${detail.requestBody.slice(0, 4000)}` : '',
        detail.responseBody ? `\n--- Response Body ---\n${detail.responseBody.slice(0, 6000)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return asTextResult(summary, { detail });
    },
  );

  server.registerTool(
    'attach_vm_service',
    {
      title: 'Attach Dart VM Service',
      description: 'Attach or re-attach a Dart VM Service URI (ws:// or http://) to a session for live HTTP inspection.',
      inputSchema: {
        sessionId: z.string(),
        vmServiceUri: z.string().describe('Dart VM Service HTTP or WebSocket URI.'),
      },
    },
    async (args) => {
      const res = await runner.attachVmService(args.sessionId, args.vmServiceUri);
      return asTextResult(res.message, res, !res.ok);
    },
  );

  server.registerTool(
    'detach_vm_service',
    {
      title: 'Detach Dart VM Service',
      description: 'Detach the active Dart VM Service inspector from a session.',
      inputSchema: {
        sessionId: z.string(),
      },
    },
    async (args) => {
      const res = runner.detachVmService(args.sessionId);
      return asTextResult(res.message, res, !res.ok);
    },
  );

  server.registerTool(
    'configure_network_capture',
    {
      title: 'Configure Multi-Platform Network Capture',
      description:
        'Start/stop multi-platform network capture channels for any session: Web Browser CDP (launch or attach), Local HTTP/HTTPS MITM Proxy, Android ADB proxy, iOS Simulator CA cert, or macOS/Windows system proxy.',
      inputSchema: {
        sessionId: z.string().describe('Target runtime session ID.'),
        action: z.enum([
          'launch_cdp',
          'attach_cdp',
          'detach_cdp',
          'start_proxy',
          'stop_proxy',
          'android_adb_on',
          'android_adb_off',
          'ios_sim_ca',
          'mac_proxy_on',
          'mac_proxy_off',
          'system_proxy_on',
          'system_proxy_off',
          'reveal_ca',
        ]),
        url: z.string().optional().describe('Optional URL for launch_cdp or endpoint/port for attach_cdp.'),
        port: z.number().int().min(1).max(65535).optional().describe('Optional local proxy port.'),
        httpsMitm: z.boolean().optional().describe('Enable HTTPS MITM decryption for start_proxy (default true).'),
        configureAndroidAdb: z.boolean().optional(),
        installIosSimCa: z.boolean().optional(),
        enableMacSystemProxy: z.boolean().optional(),
        enableSystemProxy: z.boolean().optional(),
      },
    },
    async (args) => {
      let res: { ok: boolean; message: string; [k: string]: unknown };
      switch (args.action) {
        case 'launch_cdp':
          res = await runner.launchWebCdp(args.sessionId, args.url);
          break;
        case 'attach_cdp':
          res = await runner.attachWebCdp(args.sessionId, args.url || '9222');
          break;
        case 'detach_cdp':
          res = runner.detachWebCdp(args.sessionId);
          break;
        case 'start_proxy':
          res = await runner.startNetworkProxy(args.sessionId, {
            port: args.port,
            httpsMitm: args.httpsMitm,
            configureAndroidAdb: args.configureAndroidAdb,
            installIosSimCa: args.installIosSimCa,
            enableMacSystemProxy: args.enableMacSystemProxy,
            enableSystemProxy: args.enableSystemProxy,
          });
          break;
        case 'stop_proxy':
          res = await runner.stopNetworkProxy(args.sessionId);
          break;
        default:
          res = await runner.configureProxyDevice(args.sessionId, args.action);
          break;
      }
      return asTextResult(res.message, { ...res, session: runner.getSessionSummary(args.sessionId) }, !res.ok);
    },
  );

  server.registerTool(
    'run_maintenance_task',
    {
      title: 'Run Maintenance Task',
      description:
        'Execute quick project or device maintenance tasks (pub_get, clean_pub_get, flutter_doctor, open_devtools, npm_install, npm_build, npm_lint, gradle_clean, android_clear_data, pod_install, xcode_clean, open_xcode, open_ios_simulator, launch_emulator, open_in_finder).',
      inputSchema: {
        task: z.enum([
          'pub_get',
          'clean_pub_get',
          'flutter_doctor',
          'open_devtools',
          'npm_install',
          'npm_build',
          'npm_lint',
          'gradle_clean',
          'android_clear_data',
          'pod_install',
          'xcode_clean',
          'open_xcode',
          'open_ios_simulator',
          'launch_emulator',
          'open_in_finder',
        ]),
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
        worktreePath: z.string().optional(),
        deviceId: z.string().optional(),
        sessionId: z.string().optional(),
      },
    },
    async (args) => {
      let target;
      if (args.targetId || args.projectPath) {
        const projects = await discoverProjects(stateStore.get().customFolders);
        target = findTargetByPathOrName(projects, {
          targetId: args.targetId,
          projectPath: args.projectPath,
        });
      }
      const res = await runner.runMaintenanceTask({
        task: args.task,
        target,
        worktreePath: args.worktreePath,
        deviceId: args.deviceId,
        sessionId: args.sessionId,
      });
      return asTextResult(
        res.output ? `${res.message}\n\n${res.output.slice(-4000)}` : res.message,
        res,
        !res.ok,
      );
    },
  );

  // Packaging & Release Tools (Model + App)

  server.registerTool(
    'inspect_package_profile',
    {
      title: 'Inspect Package Profile',
      description:
        'Inspect current version (pubspec.yaml / package.json / Gradle / Xcode), store channels, brand flavors, and packaging scripts for a project.',
      inputSchema: {
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
        projectName: z.string().optional(),
        worktreePath: z.string().optional(),
      },
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
        projectName: args.projectName,
      });
      if (!target) {
        return asTextResult('Project target not found.', undefined, true);
      }
      const profile = inspectPackageProfile(target, args.worktreePath);
      const lines = [
        `${target.label} [${profile.kind}]`,
        `Current version: ${profile.currentVersion.full} (${profile.currentVersion.sourceFile || 'detected'})`,
        `Strategy: ${profile.strategy} | Formats: ${profile.formats.map((f) => f.id).join(', ')}`,
        profile.channels.length ? `Channels: ${profile.channels.map((c) => `${c.name}(${c.label})`).join(', ')}` : '',
        profile.brands.length ? `Brands: ${profile.brands.map((b) => `${b.flavor}(${b.displayName})`).join(', ')}` : '',
      ].filter(Boolean);
      return asTextResult(lines.join('\n'), { profile });
    },
  );

  server.registerTool(
    'start_package_build',
    {
      title: 'Start Package Build',
      description:
        'Package a Flutter, Web, Android, or iOS project with custom version name/build number, optional per-channel version overrides, environment (prod/dev/test), brand flavor, and optional market hardening.',
      inputSchema: {
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
        projectName: z.string().optional(),
        worktreePath: z.string().optional(),
        format: z.string().optional().describe('channel-apk, apk, aab, ipa, web, assembleRelease, bundleRelease, archive, or web script.'),
        buildName: z.string().optional().describe('Custom version name, e.g. 1.2.0'),
        buildNumber: z.string().optional().describe('Custom build number / versionCode, e.g. 12'),
        writeVersionToSource: z.boolean().optional().describe('Also write custom version back into pubspec.yaml/package.json (default false).'),
        env: z.string().optional().describe('Environment: prod | dev | test'),
        flavor: z.string().optional().describe('Brand flavor from config/brands.json'),
        channels: z.array(z.string()).optional().describe('Selected channel names (e.g. ["default","xiaomi","huawei"]).'),
        channelVersions: z.record(z.string()).optional().describe('Optional per-channel version overrides, e.g. {"xiaomi":"1.2.1+13"}.'),
        hardenChannels: z.array(z.string()).optional().describe('Optional channels to run market hardening after build.'),
        skipClean: z.boolean().optional().describe('Skip flutter/gradle clean for faster incremental builds.'),
        iosScheme: z.string().optional(),
        androidModule: z.string().optional(),
        extraArgs: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
        projectName: args.projectName,
      });
      if (!target) {
        return asTextResult('Project target not found.', undefined, true);
      }
      const job = await packager.startBuild({
        target,
        worktreePath: args.worktreePath,
        format: args.format,
        buildName: args.buildName,
        buildNumber: args.buildNumber,
        writeVersionToSource: args.writeVersionToSource,
        env: args.env,
        flavor: args.flavor,
        channels: args.channels,
        channelVersions: args.channelVersions,
        hardenChannels: args.hardenChannels,
        skipClean: args.skipClean,
        iosScheme: args.iosScheme,
        androidModule: args.androidModule,
        extraArgs: args.extraArgs,
      });
      return asTextResult(
        `Started package build ${job.id} for ${job.label} @ ${job.version} (${job.format}).`,
        { job },
      );
    },
  );

  server.registerTool(
    'stop_package_build',
    {
      title: 'Stop Package Build',
      description: 'Cancel a running package build job.',
      inputSchema: {
        jobId: z.string(),
      },
    },
    async (args) => {
      const job = await packager.cancelBuild(args.jobId);
      if (!job) return asTextResult(`Package job not found: ${args.jobId}`, undefined, true);
      return asTextResult(`Cancelled package job ${job.id}.`, { job });
    },
  );

  server.registerTool(
    'list_package_jobs',
    {
      title: 'List Package Jobs',
      description: 'List active and recent packaging jobs with generated artifacts.',
      inputSchema: {},
    },
    async () => {
      const jobs = packager.listJobs();
      const lines = jobs.map(
        (j) =>
          `- ${j.id} [${j.status}] ${j.label} @ ${j.version} (${j.format}) · ${j.currentStep} · artifacts=${j.artifacts.length}`,
      );
      return asTextResult(lines.join('\n') || 'No package jobs yet.', { jobs });
    },
  );

  server.registerTool(
    'list_worktrees',
    {
      title: 'List Git Worktrees',
      description: 'List all Git worktrees mapped to the target project path (supports nested monorepo/flutter subpaths and detects stale/prunable worktrees).',
      inputSchema: {
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
        projectName: z.string().optional(),
      },
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
        projectName: args.projectName,
      });
      if (!target) return asTextResult('Project target not found.', undefined, true);
      const list = target.worktrees || [];
      const lines = list.map(
        (w) =>
          `- [${w.isDefaultForTarget ? 'default' : w.isMain ? 'main' : 'linked'}${w.prunable || !w.exists ? '/stale' : ''}] ${w.label} -> ${w.projectPath} (targetExists=${w.targetExists})`,
      );
      return asTextResult(lines.join('\n') || 'No Git worktrees found.', {
        targetId: target.id,
        worktrees: list,
      });
    },
  );

  server.registerTool(
    'prune_worktrees',
    {
      title: 'Prune Stale Git Worktrees',
      description: 'Run git worktree prune on a project repository and return refreshed project worktrees.',
      inputSchema: {
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
      },
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
      });
      const dir = target?.gitRepoRoot || target?.targetPath || args.projectPath;
      if (!dir) return asTextResult('Missing targetId or projectPath.', undefined, true);
      const res = await pruneWorktrees(dir);
      const refreshedProjects = await discoverProjects(stateStore.get().customFolders);
      return asTextResult(
        res.output ? `${res.message}\n${res.output}` : res.message,
        { ...res, projects: refreshedProjects },
        !res.ok,
      );
    },
  );

  server.registerTool(
    'get_git_overview',
    {
      title: 'Get Git Branch & Worktree Overview',
      description:
        'Inspect current Git branch, worktrees, local/remote branches, ahead/behind counts, and uncommitted changes for a project target.',
      inputSchema: {
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
        projectName: z.string().optional(),
        worktreePath: z.string().optional(),
      },
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
        projectName: args.projectName,
      });
      if (!target) return asTextResult('Project target not found.', undefined, true);
      const overview = await getGitRepoOverview(target, args.worktreePath);
      if (!overview.isGitRepo) {
        return asTextResult(`${target.label} is not a Git repository.`, { overview });
      }
      const lines = [
        `${overview.repoName} @ ${overview.currentBranch} (${overview.headSha})`,
        `Worktree: ${overview.worktreePath} | Worktrees: ${overview.worktrees.length} | Local branches: ${overview.localBranches.length} | Remote branches: ${overview.remoteBranches.length}`,
        `Changes: ${overview.dirtyCount} (staged=${overview.stagedCount}, unstaged=${overview.unstagedCount}, untracked=${overview.untrackedCount}) | ahead=${overview.ahead}, behind=${overview.behind}`,
      ];
      return asTextResult(lines.join('\n'), { overview });
    },
  );

  server.registerTool(
    'get_git_history',
    {
      title: 'Get Git Commit History',
      description: 'Read Git commit history for a project target/worktree with optional branch scope and search filter.',
      inputSchema: {
        targetId: z.string().optional(),
        projectPath: z.string().optional(),
        projectName: z.string().optional(),
        worktreePath: z.string().optional(),
        scope: z.string().optional().describe("'current', 'all', or a specific branch/ref name."),
        search: z.string().optional().describe('Filter by message, author, SHA, or ref.'),
        limit: z.number().int().min(10).max(200).optional(),
        skip: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, {
        targetId: args.targetId,
        projectPath: args.projectPath,
        projectName: args.projectName,
      });
      if (!target) return asTextResult('Project target not found.', undefined, true);
      const res = await getGitCommitHistory({
        target,
        worktreePath: args.worktreePath,
        scope: args.scope,
        search: args.search,
        limit: args.limit,
        skip: args.skip,
      });
      const text = res.commits
        .map((c) => `${c.shortSha} | ${c.relativeDate} | ${c.authorName} | ${c.subject}`)
        .join('\n');
      return asTextResult(text || res.message || 'No commits found.', res, !res.ok);
    },
  );

  // 4. App-only Tools (hidden from model, fast incremental UI updates)

  server.registerTool(
    'app_poll_state',
    {
      title: 'App Poll State',
      description: 'Fetch session list and incremental console/network/package updates for the active project and worktree.',
      inputSchema: {
        activeSessionId: z.string().optional(),
        sinceLogSeq: z.number().int().min(0).optional(),
        sinceNetSeq: z.number().int().min(0).optional(),
        activeTargetId: z.string().optional(),
        activeTargetPath: z.string().optional(),
        sincePkgLogSeq: z.number().int().min(0).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const runState = runner.getPollState(
        args.activeSessionId,
        args.sinceLogSeq ?? 0,
        args.sinceNetSeq ?? 0,
      );
      const pkgState = packager.getPollSlice(
        args.activeTargetId,
        args.sincePkgLogSeq ?? 0,
        args.activeTargetPath,
      );
      return asTextResult('ok', {
        ...runState,
        ...pkgState,
      } as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'app_inspect_package_profile',
    {
      title: 'App Inspect Package Profile',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) {
        return asTextResult('Target not found', { profile: null }, true);
      }
      const effectivePath = resolveEffectiveTargetPath(target, args.worktreePath);
      const profile = inspectPackageProfile(target, args.worktreePath);
      const latestJob = packager.getLatestJobForTarget(target.id, effectivePath);
      return asTextResult('ok', { profile, latestJob: latestJob ?? null });
    },
  );

  server.registerTool(
    'app_artifact_action',
    {
      title: 'App Artifact Action',
      inputSchema: {
        action: z.enum(['reveal', 'open_dir', 'install_apk']),
        path: z.string(),
        deviceId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await packager.artifactAction(args);
      return asTextResult(res.message, res, !res.ok);
    },
  );

  server.registerTool(
    'app_refresh_bootstrap',
    {
      title: 'App Refresh Bootstrap',
      description: 'Refresh projects, devices, and sessions.',
      inputSchema: {
        refreshDevices: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const bootstrap = await buildBootstrap({ refreshDevices: args.refreshDevices ?? true });
      return asTextResult('ok', bootstrap as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'app_load_ios_schemes',
    {
      title: 'App Load iOS Schemes',
      description: 'Lazily inspect Xcode schemes for an iOS target.',
      inputSchema: {
        targetId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target || target.kind !== 'ios') {
        return asTextResult('iOS target not found', { schemes: [] }, true);
      }
      const schemes = await loadIosSchemes(target);
      return asTextResult('ok', { targetId: target.id, schemes });
    },
  );

  server.registerTool(
    'app_get_network_detail',
    {
      title: 'App Get Network Detail',
      description: 'Fetch full request/response payload for one captured HTTP item.',
      inputSchema: {
        sessionId: z.string(),
        requestId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const detail = await runner.getNetworkRequestDetail(args.sessionId, args.requestId);
      return asTextResult(detail ? 'ok' : 'not found', { detail: detail ?? null });
    },
  );

  server.registerTool(
    'app_clear_logs',
    {
      title: 'App Clear Logs',
      inputSchema: { sessionId: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ok = runner.clearLogs(args.sessionId);
      return asTextResult(ok ? 'cleared' : 'not found', { ok });
    },
  );

  server.registerTool(
    'app_clear_network',
    {
      title: 'App Clear Network',
      inputSchema: { sessionId: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ok = runner.clearNetworkRequests(args.sessionId);
      return asTextResult(ok ? 'cleared' : 'not found', { ok });
    },
  );

  server.registerTool(
    'app_save_prefs',
    {
      title: 'App Save Preferences',
      inputSchema: {
        selectedTargetId: z.string().optional(),
        deviceKind: z.enum(['flutter', 'web', 'android', 'ios']).optional(),
        deviceId: z.string().optional(),
        configTargetId: z.string().optional(),
        configName: z.string().optional(),
        worktreeTargetId: z.string().optional(),
        worktreePath: z.string().optional(),
        sidebarWidth: z.number().min(180).max(520).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.selectedTargetId) stateStore.touchRecent(args.selectedTargetId);
      const patch: Record<string, unknown> = {};
      if (args.deviceKind && args.deviceId) {
        patch.selectedDevicesByKind = { [args.deviceKind]: args.deviceId };
      }
      if (args.configTargetId && args.configName !== undefined) {
        patch.selectedConfigsByTarget = { [args.configTargetId]: args.configName };
      }
      if (args.worktreeTargetId && args.worktreePath !== undefined) {
        patch.selectedWorktreesByTarget = { [args.worktreeTargetId]: args.worktreePath };
      }
      if (typeof args.sidebarWidth === 'number' && Number.isFinite(args.sidebarWidth)) {
        patch.sidebarWidth = Math.round(args.sidebarWidth);
      }
      const prefs = stateStore.update(patch);
      return asTextResult('ok', { prefs });
    },
  );

  server.registerTool(
    'app_add_custom_folder',
    {
      title: 'App Add Custom Project Folder',
      inputSchema: { folderPath: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const resolved = resolve(args.folderPath.replace(/^~(?=$|[\\/])/, homedir()));
      if (!existsSync(resolved)) {
        return asTextResult(`Directory does not exist: ${resolved}`, { ok: false }, true);
      }
      stateStore.addCustomFolder(resolved);
      const bootstrap = await buildBootstrap({ projectPath: resolved });
      return asTextResult(`Added ${resolved}`, { ok: true, bootstrap });
    },
  );

  server.registerTool(
    'app_remove_custom_folder',
    {
      title: 'App Remove Custom Project Folder',
      inputSchema: { folderPath: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      stateStore.removeCustomFolder(args.folderPath);
      const bootstrap = await buildBootstrap({});
      return asTextResult('Removed', { ok: true, bootstrap });
    },
  );

  server.registerTool(
    'app_device_action',
    {
      title: 'App Device Action',
      inputSchema: {
        action: z.enum(['boot_ios', 'shutdown_ios', 'launch_avd']),
        deviceId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let res: { ok: boolean; message: string };
      if (args.action === 'boot_ios') res = await bootIosSimulator(args.deviceId);
      else if (args.action === 'shutdown_ios') res = await shutdownIosSimulator(args.deviceId);
      else res = await launchAndroidEmulator(args.deviceId);
      const devices = await discoverDevices({ forceRefresh: true, fast: true });
      return asTextResult(res.message, { ...res, devices }, !res.ok);
    },
  );

  server.registerTool(
    'app_set_rsa_key',
    {
      title: 'App Save Local RSA Decryption Key',
      description: 'Store a PKCS#1 or PKCS#8 RSA private key (0600 local-only) to decrypt ek + AES-ECB-PKCS7 HTTP payloads.',
      inputSchema: {
        pem: z.string().describe('PKCS#1 or PKCS#8 PEM or Base64 DER RSA private key.'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const cryptoKeyStatus = rsaKeyStore.saveKey(args.pem);
        runner.redecryptAllSessions();
        return asTextResult(
          `已保存 RSA-${cryptoKeyStatus.bitSize} 私钥（仅本机 0600 权限），并完成抓包重解密。`,
          { ok: true, cryptoKeyStatus },
        );
      } catch (err) {
        return asTextResult(
          (err as Error).message,
          { ok: false, cryptoKeyStatus: rsaKeyStore.getStatus() },
          true,
        );
      }
    },
  );

  server.registerTool(
    'app_clear_rsa_key',
    {
      title: 'App Clear Local RSA Decryption Key',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const cryptoKeyStatus = rsaKeyStore.clearPluginKey();
      runner.redecryptAllSessions();
      return asTextResult('已移除本地插件 RSA 私钥配置。', { ok: true, cryptoKeyStatus });
    },
  );

  server.registerTool(
    'app_copy_to_clipboard',
    {
      title: 'App Copy Text To System Clipboard',
      description: 'Write UTF-8 text to the local OS clipboard when the sandboxed MCP App iframe restricts navigator.clipboard.',
      inputSchema: {
        text: z.string().describe('UTF-8 text to copy to the system clipboard.'),
        label: z.string().optional().describe('Optional label for user-facing toast message.'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await copyTextToSystemClipboard(args.text);
      const label = args.label?.trim();
      const message = res.ok
        ? label
          ? `已复制${label}`
          : res.message
        : res.message;
      return asTextResult(message, { ...res, message }, !res.ok);
    },
  );

  server.registerTool(
    'app_stop_maintenance_task',
    {
      title: 'App Stop Maintenance Task',
      description: 'Stop a single active maintenance task process.',
      inputSchema: {
        taskId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await runner.stopMaintenanceTask(args.taskId);
      return asTextResult(
        res.message,
        {
          ...res,
          maintenanceTasks: runner.listActiveMaintenanceTasks(),
        },
        !res.ok,
      );
    },
  );

  server.registerTool(
    'app_stop_all_tasks',
    {
      title: 'App Stop All Active Tasks',
      description: 'Stop all running runtime sessions, packaging jobs, and maintenance tasks in one click.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const [runStopped, pkgStopped] = await Promise.all([
        runner.stopAllActive(),
        packager.cancelAllRunning(),
      ]);
      const totalStopped =
        runStopped.stoppedSessions + runStopped.stoppedMaintenance + pkgStopped;
      const msg =
        totalStopped > 0
          ? `已关闭全部 ${totalStopped} 个进行中任务`
          : '当前没有进行中的任务';
      return asTextResult(msg, {
        ok: true,
        message: msg,
        totalStopped,
        stoppedSessions: runStopped.stoppedSessions,
        stoppedPackages: pkgStopped,
        stoppedMaintenance: runStopped.stoppedMaintenance,
        sessions: runner.listSessions(),
        packageJobs: packager.listJobs(),
        maintenanceTasks: runner.listActiveMaintenanceTasks(),
      });
    },
  );

  server.registerTool(
    'app_batch_session_action',
    {
      title: 'App Batch Session Action For Target',
      description: 'Hot reload, hot restart, or stop all active device sessions on a project worktree.',
      inputSchema: {
        action: z.enum(['hot_reload_all', 'hot_restart_all', 'stop_all_for_target']),
        targetPath: z.string(),
        kind: z.enum(['flutter', 'web', 'android', 'ios']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const kind = (args.kind as ProjectKind | undefined) || 'flutter';
      if (args.action === 'hot_reload_all') {
        const res = await runner.hotReloadTarget(args.targetPath, kind);
        return asTextResult(res.message, { ...res, sessions: runner.listSessions() }, !res.ok);
      }
      if (args.action === 'hot_restart_all') {
        const res = await runner.hotRestartTarget(args.targetPath, kind);
        return asTextResult(res.message, { ...res, sessions: runner.listSessions() }, !res.ok);
      }
      const res = await runner.stopSessionsForTarget(args.targetPath, args.kind as ProjectKind | undefined);
      return asTextResult(res.message, { ...res, sessions: runner.listSessions() }, !res.ok);
    },
  );

  server.registerTool(
    'app_dismiss_session',
    {
      title: 'App Dismiss Stopped Session',
      description: 'Remove a stopped or errored session entry from the session list.',
      inputSchema: {
        sessionId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = runner.dismissSession(args.sessionId);
      return asTextResult(res.message, { ...res, sessions: runner.listSessions() }, !res.ok);
    },
  );

  server.registerTool(
    'app_git_overview',
    {
      title: 'App Git Overview',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { overview: null }, true);
      const overview = await getGitRepoOverview(target, args.worktreePath);
      return asTextResult('ok', { overview });
    },
  );

  server.registerTool(
    'app_git_history',
    {
      title: 'App Git Commit History',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        scope: z.string().optional(),
        search: z.string().optional(),
        limit: z.number().int().min(10).max(200).optional(),
        skip: z.number().int().min(0).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) {
        return asTextResult('Target not found', { ok: false, commits: [], hasMore: false }, true);
      }
      const res = await getGitCommitHistory({
        target,
        worktreePath: args.worktreePath,
        scope: args.scope,
        search: args.search,
        limit: args.limit,
        skip: args.skip,
      });
      return asTextResult(res.message || 'ok', res, !res.ok);
    },
  );

  server.registerTool(
    'app_git_commit_detail',
    {
      title: 'App Git Commit Detail',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        sha: z.string(),
        filePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false }, true);
      const res = await getGitCommitDetail({
        target,
        worktreePath: args.worktreePath,
        sha: args.sha,
        filePath: args.filePath,
      });
      return asTextResult(res.message || 'ok', res, !res.ok);
    },
  );

  server.registerTool(
    'app_git_working_diff',
    {
      title: 'App Git Working Tree Diff',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        filePath: z.string().optional(),
        staged: z.boolean().optional(),
        untracked: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false, diff: '' }, true);
      const res = await getGitWorkingDiff({
        target,
        worktreePath: args.worktreePath,
        filePath: args.filePath,
        staged: args.staged,
        untracked: args.untracked,
      });
      return asTextResult(res.message || 'ok', res, !res.ok);
    },
  );

  server.registerTool(
    'app_git_switch_branch',
    {
      title: 'App Git Switch or Create Branch',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        branch: z.string(),
        isRemote: z.boolean().optional(),
        createNew: z.boolean().optional(),
        baseRef: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false }, true);
      const res = await switchGitBranch({
        target,
        worktreePath: args.worktreePath,
        branch: args.branch,
        isRemote: args.isRemote,
        createNew: args.createNew,
        baseRef: args.baseRef,
      });
      if (!res.ok) {
        return asTextResult(res.message, res, true);
      }
      const refreshedProjects = await discoverProjects(stateStore.get().customFolders);
      const refreshedTarget =
        findTargetByPathOrName(refreshedProjects, { targetId: target.id }) || target;
      const overview = await getGitRepoOverview(refreshedTarget, args.worktreePath);
      return asTextResult(res.message, { ...res, projects: refreshedProjects, overview });
    },
  );

  server.registerTool(
    'app_git_delete_branch',
    {
      title: 'App Git Delete Branch',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        branch: z.string(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false }, true);
      const res = await deleteGitBranch({
        target,
        worktreePath: args.worktreePath,
        branch: args.branch,
        force: args.force,
      });
      if (!res.ok) {
        return asTextResult(res.message, res, true);
      }
      const overview = await getGitRepoOverview(target, args.worktreePath);
      return asTextResult(res.message, { ...res, overview });
    },
  );

  server.registerTool(
    'app_git_create_worktree',
    {
      title: 'App Git Create Worktree',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        baseRef: z.string().optional(),
        branchName: z.string(),
        folderName: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false }, true);
      const res = await createGitWorktree({
        target,
        worktreePath: args.worktreePath,
        baseRef: args.baseRef,
        branchName: args.branchName,
        folderName: args.folderName,
      });
      if (!res.ok) {
        return asTextResult(res.message, res, true);
      }
      const refreshedProjects = await discoverProjects(stateStore.get().customFolders);
      const refreshedTarget =
        findTargetByPathOrName(refreshedProjects, { targetId: target.id }) || target;
      const overview = await getGitRepoOverview(refreshedTarget, res.createdWorktreePath);
      return asTextResult(res.message, { ...res, projects: refreshedProjects, overview });
    },
  );

  server.registerTool(
    'app_git_remove_worktree',
    {
      title: 'App Git Remove Worktree',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string(),
        activeWorktreePath: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false }, true);
      const res = await removeGitWorktree({
        target,
        worktreePath: args.worktreePath,
        force: args.force,
      });
      if (!res.ok) {
        return asTextResult(res.message, res, true);
      }
      const refreshedProjects = await discoverProjects(stateStore.get().customFolders);
      const refreshedTarget =
        findTargetByPathOrName(refreshedProjects, { targetId: target.id }) || target;
      const nextActiveWt =
        args.activeWorktreePath && args.activeWorktreePath !== args.worktreePath
          ? args.activeWorktreePath
          : undefined;
      const overview = await getGitRepoOverview(refreshedTarget, nextActiveWt);
      return asTextResult(res.message, { ...res, projects: refreshedProjects, overview });
    },
  );

  server.registerTool(
    'app_git_sync',
    {
      title: 'App Git Fetch / Pull / Push',
      inputSchema: {
        targetId: z.string(),
        worktreePath: z.string().optional(),
        action: z.enum(['fetch', 'pull', 'push']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const projects = await discoverProjects(stateStore.get().customFolders);
      const target = findTargetByPathOrName(projects, { targetId: args.targetId });
      if (!target) return asTextResult('Target not found', { ok: false }, true);
      const res = await syncGitBranch({
        target,
        worktreePath: args.worktreePath,
        action: args.action,
      });
      if (!res.ok) {
        return asTextResult(res.message, res, true);
      }
      const overview = await getGitRepoOverview(target, args.worktreePath);
      return asTextResult(res.message, { ...res, overview });
    },
  );

  server.registerTool(
    'app_configure_network_capture',
    {
      title: 'App Configure Network Capture',
      inputSchema: {
        sessionId: z.string(),
        action: z.enum([
          'launch_cdp',
          'attach_cdp',
          'detach_cdp',
          'start_proxy',
          'stop_proxy',
          'android_adb_on',
          'android_adb_off',
          'ios_sim_ca',
          'mac_proxy_on',
          'mac_proxy_off',
          'system_proxy_on',
          'system_proxy_off',
          'reveal_ca',
        ]),
        url: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        httpsMitm: z.boolean().optional(),
        configureAndroidAdb: z.boolean().optional(),
        installIosSimCa: z.boolean().optional(),
        enableMacSystemProxy: z.boolean().optional(),
        enableSystemProxy: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let res: { ok: boolean; message: string; [k: string]: unknown };
      switch (args.action) {
        case 'launch_cdp':
          res = await runner.launchWebCdp(args.sessionId, args.url);
          break;
        case 'attach_cdp':
          res = await runner.attachWebCdp(args.sessionId, args.url || '9222');
          break;
        case 'detach_cdp':
          res = runner.detachWebCdp(args.sessionId);
          break;
        case 'start_proxy':
          res = await runner.startNetworkProxy(args.sessionId, {
            port: args.port,
            httpsMitm: args.httpsMitm,
            configureAndroidAdb: args.configureAndroidAdb,
            installIosSimCa: args.installIosSimCa,
            enableMacSystemProxy: args.enableMacSystemProxy,
            enableSystemProxy: args.enableSystemProxy,
          });
          break;
        case 'stop_proxy':
          res = await runner.stopNetworkProxy(args.sessionId);
          break;
        default:
          res = await runner.configureProxyDevice(args.sessionId, args.action);
          break;
      }
      return asTextResult(res.message, { ...res, session: runner.getSessionSummary(args.sessionId) }, !res.ok);
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[flunner-workbench] Fatal error:', err);
  process.exit(1);
});
