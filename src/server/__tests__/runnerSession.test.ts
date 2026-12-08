import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DeviceInfo, RunnableTarget, WorktreeInfo } from '../../shared/types.js';
import { pathsEqual, resolveEffectiveTargetPath } from '../projects.js';
import {
  isSourcePackagesCorruptionError,
  resolveIosDerivedDataDir,
  RunnerManager,
} from '../runner.js';

async function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flunner-runner-test-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function makeWebProjectDir(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      scripts: {
        hold: 'node -e "setInterval(() => {}, 1000)"',
        crash: 'node -e "process.exit(2)"',
      },
    }),
    'utf-8',
  );
}

function makeWebTarget(mainDir: string, worktrees?: WorktreeInfo[]): RunnableTarget {
  return {
    id: `test::${mainDir}::web`,
    projectId: 'test',
    projectName: 'DemoApp',
    label: 'DemoApp',
    rootPath: mainDir,
    targetPath: mainDir,
    relativePath: '.',
    kind: 'web',
    packageManager: 'npm',
    webScripts: [
      { name: 'hold', command: 'node -e "setInterval(() => {}, 1000)"' },
      { name: 'crash', command: 'node -e "process.exit(2)"' },
    ],
    worktrees,
  };
}

describe('resolveEffectiveTargetPath consistency', () => {
  it('prefers valid default worktree projectPath when worktreePath is omitted and handles rerun targetPath', async () => {
    await withTempDir((dir) => {
      const mainWtRoot = join(dir, 'main-wt');
      const mainApp = join(mainWtRoot, 'apps', 'mobile');
      const linkedWtRoot = join(dir, 'feat-wt');
      const linkedApp = join(linkedWtRoot, 'apps', 'mobile');
      mkdirSync(mainApp, { recursive: true });
      mkdirSync(linkedApp, { recursive: true });

      const worktrees: WorktreeInfo[] = [
        {
          path: mainWtRoot,
          projectPath: mainApp,
          folderName: 'main-wt',
          branch: 'main',
          label: 'main',
          isMain: true,
          isDetached: false,
          isDefaultForTarget: true,
          prunable: false,
          exists: true,
          targetExists: true,
        },
        {
          path: linkedWtRoot,
          projectPath: linkedApp,
          folderName: 'feat-wt',
          branch: 'feat/ios',
          label: 'feat/ios',
          isMain: false,
          isDetached: false,
          isDefaultForTarget: false,
          prunable: false,
          exists: true,
          targetExists: true,
        },
      ];

      const target: RunnableTarget = {
        id: 'p::mobile::flutter',
        projectId: 'p',
        projectName: 'Mono',
        label: 'Mono / apps/mobile',
        rootPath: mainWtRoot,
        targetPath: join(mainWtRoot, 'apps', '.', 'mobile'),
        relativePath: join('apps', 'mobile'),
        gitRepoRoot: mainWtRoot,
        gitSubpath: join('apps', 'mobile'),
        kind: 'flutter',
        worktrees,
      };

      assert.equal(resolveEffectiveTargetPath(target), mainApp);
      assert.equal(resolveEffectiveTargetPath(target, linkedWtRoot), linkedApp);
      assert.equal(resolveEffectiveTargetPath(target, linkedApp), linkedApp);

      // Non-Git nested target passed back as worktreePath on rerun must not double-append relativePath
      const nonGitTarget: RunnableTarget = {
        id: 'p::nested::web',
        projectId: 'p',
        projectName: 'Nested',
        label: 'Nested / apps/mobile',
        rootPath: mainWtRoot,
        targetPath: mainApp,
        relativePath: join('apps', 'mobile'),
        kind: 'web',
      };
      assert.equal(resolveEffectiveTargetPath(nonGitTarget, mainApp), mainApp);
    });
  });
});

describe('RunnerManager single-slot replacement per worktree', () => {
  it('replaces crashed/stopped session on the same worktree without accumulating stale sessions', async () => {
    await withTempDir(async (dir) => {
      const wtA = join(dir, 'wt-a');
      makeWebProjectDir(wtA, 'wt-a');
      const target = makeWebTarget(wtA);
      const runner = new RunnerManager(undefined, join(dir, 'data'));

      try {
        // 1. First run crashes unexpectedly (status -> error)
        const s1 = await runner.run({ target, configName: 'crash' });
        await waitFor(() => runner.getSessionSummary(s1.id)?.status === 'error');

        assert.equal(runner.listSessions().length, 1);
        assert.equal(runner.listSessions()[0].status, 'error');

        // 2. User clicks Run again in the same worktree -> must replace s1, not keep s1 + s2
        const s2 = await runner.run({ target, configName: 'hold' });
        await waitFor(() => runner.getSessionSummary(s2.id)?.status === 'running');

        const sessionsAfterRestart = runner.listSessions();
        assert.equal(sessionsAfterRestart.length, 1);
        assert.equal(sessionsAfterRestart[0].id, s2.id);
        assert.equal(sessionsAfterRestart[0].status, 'running');
        assert.equal(runner.getSessionSummary(s1.id), undefined);

        // 3. Explicit stop then Run again -> still single session on this worktree
        await runner.stop(s2.id);
        assert.equal(runner.getSessionSummary(s2.id)?.status, 'stopped');

        const s3 = await runner.run({ target, configName: 'hold' });
        await waitFor(() => runner.getSessionSummary(s3.id)?.status === 'running');

        const sessionsAfterThird = runner.listSessions();
        assert.equal(sessionsAfterThird.length, 1);
        assert.equal(sessionsAfterThird[0].id, s3.id);
        assert.equal(runner.getSessionSummary(s2.id), undefined);
      } finally {
        await runner.stopAllActive();
      }
    });
  });

  it('replaces active session on rerun and non-Flutter hotRestart while allowing parallel worktrees', async () => {
    await withTempDir(async (dir) => {
      const wtMain = join(dir, 'wt-main');
      const wtFeat = join(dir, 'wt-feat');
      makeWebProjectDir(wtMain, 'wt-main');
      makeWebProjectDir(wtFeat, 'wt-feat');

      const worktrees: WorktreeInfo[] = [
        {
          path: wtMain,
          projectPath: wtMain,
          folderName: 'wt-main',
          branch: 'main',
          label: 'main',
          isMain: true,
          isDetached: false,
          isDefaultForTarget: true,
          prunable: false,
          exists: true,
          targetExists: true,
        },
        {
          path: wtFeat,
          projectPath: wtFeat,
          folderName: 'wt-feat',
          branch: 'feat/a',
          label: 'feat/a',
          isMain: false,
          isDetached: false,
          isDefaultForTarget: false,
          prunable: false,
          exists: true,
          targetExists: true,
        },
      ];
      const target = makeWebTarget(wtMain, worktrees);
      const runner = new RunnerManager(undefined, join(dir, 'data'));

      try {
        // Start parallel runs on two different worktrees
        const sMain = await runner.run({ target, configName: 'hold', worktreePath: wtMain });
        const sFeat = await runner.run({ target, configName: 'hold', worktreePath: wtFeat });
        await waitFor(
          () =>
            runner.getSessionSummary(sMain.id)?.status === 'running' &&
            runner.getSessionSummary(sFeat.id)?.status === 'running',
        );
        assert.equal(runner.listSessions().length, 2);

        // Rerun wtFeat -> replaces only wtFeat, keeps wtMain running untouched
        const sFeat2 = await runner.rerun(sFeat.id);
        await waitFor(() => runner.getSessionSummary(sFeat2.id)?.status === 'running');
        assert.equal(runner.listSessions().length, 2);
        assert.equal(runner.getSessionSummary(sFeat.id), undefined);
        assert.equal(runner.getSessionSummary(sMain.id)?.status, 'running');
        assert.equal(pathsEqual(sFeat2.targetPath, wtFeat), true);

        // hotRestart on web -> returns replacement session and keeps count = 2
        const restartRes = await runner.hotRestart(sFeat2.id);
        assert.equal(restartRes.ok, true);
        assert.ok(restartRes.session, 'expected hotRestart to return replacement session');
        assert.notEqual(restartRes.session.id, sFeat2.id);
        assert.equal(pathsEqual(restartRes.session.targetPath, wtFeat), true);
        await waitFor(() => runner.getSessionSummary(restartRes.session!.id)?.status === 'running');
        assert.equal(runner.listSessions().length, 2);
        assert.equal(runner.getSessionSummary(sFeat2.id), undefined);
        assert.equal(runner.getSessionSummary(sMain.id)?.status, 'running');
      } finally {
        await runner.stopAllActive();
      }
    });
  });
});

function makeMockFlutterProjectDir(dir: string, startupDelayMs = 30): void {
  const binDir = join(dir, '.fvm', 'flutter_sdk', 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'pubspec.yaml'), 'name: mock_flutter_app\nflutter:\n', 'utf-8');
  writeFileSync(join(dir, 'lib', 'main.dart'), 'void main() {}\n', 'utf-8');

  const scriptPath = join(binDir, 'fake-flutter.mjs');
  writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const args = process.argv.slice(2);
const devIdx = args.indexOf('-d');
const deviceId = devIdx >= 0 ? args[devIdx + 1] : 'default';
const appId = 'app-' + deviceId;
const emit = (obj) => process.stdout.write(JSON.stringify([obj]) + '\\n');
emit({ event: 'app.start', params: { appId, deviceId, mode: 'debug' } });
setTimeout(() => {
  if (deviceId === 'chrome') {
    emit({ event: 'app.webLaunchUrl', params: { url: 'http://localhost:54321', launched: true } });
  }
  emit({ event: 'app.started', params: { appId } });
}, ${startupDelayMs});

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const items = JSON.parse(line);
    for (const item of items) {
      if (item.method === 'app.restart') {
        emit({ id: item.id, result: { code: 0, message: item.params?.fullRestart ? 'restarted:' + deviceId : 'reloaded:' + deviceId } });
      } else if (item.method === 'app.stop') {
        emit({ id: item.id, result: true });
        process.exit(0);
      }
    }
  } catch {}
});
setInterval(() => {}, 1000);
`,
    'utf-8',
  );

  if (process.platform === 'win32') {
    writeFileSync(
      join(binDir, 'flutter.bat'),
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf-8',
    );
  } else {
    const shPath = join(binDir, 'flutter');
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf-8');
    chmodSync(shPath, 0o755);
  }
}

function makeFlutterTarget(dir: string): RunnableTarget {
  return {
    id: `test::${dir}::flutter`,
    projectId: 'test',
    projectName: 'MockFlutterApp',
    label: 'MockFlutterApp',
    rootPath: dir,
    targetPath: dir,
    relativePath: '.',
    kind: 'flutter',
    flutterPlatforms: ['android', 'ios', 'web'],
    launchConfigs: [
      { name: 'dev', args: ['--dart-define=ENV=dev'] },
      { name: 'prod', args: ['--dart-define=ENV=prod'] },
    ],
  };
}

function makeDevice(
  id: string,
  name: string,
  platform: DeviceInfo['platform'],
): DeviceInfo {
  return {
    id,
    name,
    platform,
    supportedKinds:
      platform === 'android'
        ? ['flutter', 'android']
        : platform === 'ios'
          ? ['flutter', 'ios']
          : ['flutter'],
    isEmulator: false,
    state: 'connected',
  };
}

describe('RunnerManager multi-device Flutter sessions', () => {
  it('runs Android, iOS, and Web concurrently on the same worktree with batch hot reload, config-aware rerun, and replaceOtherDevices', async () => {
    await withTempDir(async (dir) => {
      const appDir = join(dir, 'flutter-app');
      makeMockFlutterProjectDir(appDir, 25);
      const target = makeFlutterTarget(appDir);
      const runner = new RunnerManager(undefined, join(dir, 'data'));

      const androidDev = makeDevice('android-1', 'Pixel 9', 'android');
      const iosDev = makeDevice('ios-1', 'iPhone 16 Pro', 'ios');
      const webDev = makeDevice('chrome', 'Chrome', 'web');

      try {
        const [sAndroid, sIos, sWeb] = await Promise.all([
          runner.run({ target, device: androidDev, configName: 'dev' }),
          runner.run({ target, device: iosDev, configName: 'dev' }),
          runner.run({ target, device: webDev, configName: 'dev' }),
        ]);

        await waitFor(
          () =>
            runner.getSessionSummary(sAndroid.id)?.status === 'running' &&
            Boolean(runner.getSessionSummary(sAndroid.id)?.appId) &&
            runner.getSessionSummary(sIos.id)?.status === 'running' &&
            Boolean(runner.getSessionSummary(sIos.id)?.appId) &&
            runner.getSessionSummary(sWeb.id)?.status === 'running' &&
            Boolean(runner.getSessionSummary(sWeb.id)?.appId),
        );

        assert.equal(runner.listSessions().length, 3);
        assert.equal(runner.getSessionSummary(sAndroid.id)?.devicePlatform, 'android');
        assert.equal(runner.getSessionSummary(sIos.id)?.devicePlatform, 'ios');
        assert.equal(runner.getSessionSummary(sWeb.id)?.devServerUrl, 'http://localhost:54321');

        // Batch Hot Reload all 3 devices simultaneously
        const reloadAll = await runner.hotReloadTarget(appDir, 'flutter');
        assert.equal(reloadAll.ok, true);
        assert.equal(reloadAll.results.length, 3);
        assert.equal(reloadAll.results.every((r) => r.ok), true);

        // Batch Hot Restart all 3 devices simultaneously
        const restartAll = await runner.hotRestartTarget(appDir, 'flutter');
        assert.equal(restartAll.ok, true);
        assert.equal(restartAll.results.length, 3);

        // Rerun only Android with updated configName -> keeps iOS & Web alive untouched
        const sAndroid2 = await runner.rerun(sAndroid.id, { configName: 'prod' });
        await waitFor(() => runner.getSessionSummary(sAndroid2.id)?.status === 'running');
        assert.equal(runner.listSessions().length, 3);
        assert.equal(runner.getSessionSummary(sAndroid.id), undefined);
        assert.equal(runner.getSessionSummary(sAndroid2.id)?.configName, 'prod');
        assert.equal(runner.getSessionSummary(sIos.id)?.status, 'running');
        assert.equal(runner.getSessionSummary(sWeb.id)?.status, 'running');

        // Stop Web and verify dismissSession behavior
        await runner.stop(sWeb.id);
        assert.equal(runner.getSessionSummary(sWeb.id)?.status, 'stopped');
        assert.equal(runner.dismissSession(sIos.id).ok, false); // refuses live session
        assert.equal(runner.dismissSession(sWeb.id).ok, true);
        assert.equal(runner.listSessions().length, 2);

        // Switch via replaceOtherDevices -> stops & removes Android + iOS, starts only Web
        const sWebOnly = await runner.run({
          target,
          device: webDev,
          configName: 'dev',
          replaceOtherDevices: true,
        });
        await waitFor(() => runner.getSessionSummary(sWebOnly.id)?.status === 'running');
        assert.equal(runner.listSessions().length, 1);
        assert.equal(runner.listSessions()[0].id, sWebOnly.id);
        assert.equal(runner.listSessions()[0].deviceId, 'chrome');
      } finally {
        await runner.stopAllActive();
      }
    });
  });

  it('serializes same-platform build phase while running both devices concurrently afterwards', async () => {
    await withTempDir(async (dir) => {
      const appDir = join(dir, 'flutter-same-plat');
      makeMockFlutterProjectDir(appDir, 180);
      const target = makeFlutterTarget(appDir);
      const runner = new RunnerManager(undefined, join(dir, 'data'));

      const androidA = makeDevice('android-a', 'Pixel A', 'android');
      const androidB = makeDevice('android-b', 'Pixel B', 'android');

      try {
        const sA = await runner.run({ target, device: androidA });
        const sB = await runner.run({ target, device: androidB });

        await waitFor(
          () =>
            runner.getSessionSummary(sA.id)?.status === 'running' &&
            runner.getSessionSummary(sB.id)?.status === 'running',
        );

        assert.equal(runner.listSessions().length, 2);
        const logsB = runner.getLogs(sB.id);
        assert.ok(
          logsB.some((l) => l.text.includes('等待编译队列释放')),
          'expected second same-platform device to queue behind first device build phase',
        );

        // Batch stop all devices on this worktree
        const stopRes = await runner.stopSessionsForTarget(appDir, 'flutter');
        assert.equal(stopRes.ok, true);
        assert.equal(stopRes.stoppedCount, 2);
      } finally {
        await runner.stopAllActive();
      }
    });
  });
});

describe('iOS Xcode derivedData & SourcePackages recovery helpers', () => {
  it('stores macOS derivedDir under ~/Library/Caches/flunner-xcode-derived instead of tmpdir', () => {
    const dir = resolveIosDerivedDataDir('target-1', '/Users/dev/app', {
      isMac: true,
      homeDir: '/Users/dev',
      tempDir: '/var/folders/tmp',
    });
    assert.match(dir, /^\/Users\/dev\/Library\/Caches\/flunner-xcode-derived\/ios-[0-9a-f]{16}$/);
    assert.equal(
      dir,
      resolveIosDerivedDataDir('target-1', '/Users/dev/app', {
        isMac: true,
        homeDir: '/Users/dev',
        tempDir: '/var/folders/tmp',
      }),
    );
  });

  it('detects SourcePackages corruption errors while ignoring normal compile failures', () => {
    assert.equal(
      isSourcePackagesCorruptionError(
        'xcodebuild: error: Could not resolve package dependencies:\n  The file “workspace-state.json” couldn’t be opened because there is no such file.',
      ),
      true,
    );
    assert.equal(
      isSourcePackagesCorruptionError(
        'fatal: not a git repository: /Users/dev/Library/Caches/flunner-xcode-derived/ios-123/SourcePackages/repositories/foo',
      ),
      true,
    );
    assert.equal(
      isSourcePackagesCorruptionError(
        '/Users/dev/app/Sources/ContentView.swift:12:5: error: cannot find \'missingSymbol\' in scope\n** BUILD FAILED **',
      ),
      false,
    );
    assert.equal(isSourcePackagesCorruptionError(''), false);
  });
});
