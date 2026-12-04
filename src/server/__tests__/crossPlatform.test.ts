import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  execCommandAsync,
  findExecutable,
  getEnhancedEnv,
  getFileManagerLabel,
  getSystemProxyLabel,
  IS_WINDOWS,
  resolveFlutterCommand,
  resolveGradleCommand,
} from '../env.js';
import { parseCommitSummaryRecords, parsePorcelainStatus } from '../git.js';
import { scanArtifactsInDirs } from '../packager.js';
import {
  discoverProjects,
  findTargetByPathOrName,
  isPathInsideOrEqual,
  pathsEqual,
} from '../projects.js';

async function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'flunner-xplat-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

describe('Windows cmd.exe argument escaping & command builder', () => {
  it('keeps simple safe tokens unquoted', () => {
    assert.equal(escapeWindowsCmdArg('run'), 'run');
    assert.equal(escapeWindowsCmdArg('--machine'), '--machine');
    assert.equal(escapeWindowsCmdArg(':app:installDebug'), ':app:installDebug');
    assert.equal(escapeWindowsCmdArg('C:\\src\\flutter\\bin\\flutter.bat'), 'C:\\src\\flutter\\bin\\flutter.bat');
  });

  it('quotes empty args, spaces, embedded quotes, trailing backslashes, and cmd metacharacters', () => {
    assert.equal(escapeWindowsCmdArg(''), '""');
    assert.equal(escapeWindowsCmdArg('C:\\Program Files\\My App'), '"C:\\Program Files\\My App"');
    assert.equal(escapeWindowsCmdArg('C:\\Program Files\\My App\\'), '"C:\\Program Files\\My App\\\\"');
    assert.equal(escapeWindowsCmdArg('say "hi"'), '"say \\"hi\\""');
    assert.equal(escapeWindowsCmdArg('a&b|c>d'), '"a&b|c>d"');
    assert.equal(escapeWindowsCmdArg('--dart-define=APP_ENV=prod'), '"--dart-define=APP_ENV=prod"');
    assert.equal(escapeWindowsCmdArg('hello!world'), '"hello!world"');
  });

  it('neutralizes % variable expansion outside quotes', () => {
    assert.equal(escapeWindowsCmdArg('%TEMP%\\foo'), '""^%"TEMP"^%"\\foo"');
  });

  it('builds outer-quoted cmd.exe /s /c command lines', () => {
    const line = buildWindowsCmdCommandLine('C:\\Program Files\\nodejs\\npm.cmd', [
      'run',
      'dev',
      '--',
      '--host=127.0.0.1',
    ]);
    assert.equal(
      line,
      '""C:\\Program Files\\nodejs\\npm.cmd" run dev -- "--host=127.0.0.1""',
    );
  });

  it('executes a real .bat wrapper with special args on Windows', async (t) => {
    if (!IS_WINDOWS) {
      t.skip('Real .bat execution runs on Windows CI');
      return;
    }
    await withTempDir(async (dir) => {
      const batPath = join(dir, 'echo args.bat');
      writeFileSync(
        batPath,
        '@echo off\r\nnode -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" -- %*\r\n',
        'utf-8',
      );
      const expected = ['hello world', 'a&b|c', 'plain!bang', 'key=val'];
      const { stdout } = await execCommandAsync(batPath, expected, { timeout: 10_000 });
      assert.deepEqual(JSON.parse(stdout), expected);
    });
  });
});

describe('Platform labels, env normalization, and executable discovery', () => {
  it('returns OS-specific file manager and system proxy labels', () => {
    assert.equal(getFileManagerLabel('darwin'), 'Finder');
    assert.equal(getFileManagerLabel('win32'), '资源管理器');
    assert.equal(getFileManagerLabel('linux'), '文件管理器');

    assert.equal(getSystemProxyLabel('darwin'), 'macOS 系统代理');
    assert.equal(getSystemProxyLabel('win32'), 'Windows 系统代理');
    assert.equal(getSystemProxyLabel('linux'), '系统代理');
  });

  it('does not produce duplicate PATH/Path keys in enhanced env', () => {
    const env = getEnhancedEnv();
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
    assert.deepEqual(pathKeys, ['PATH']);
    assert.ok(typeof env.PATH === 'string' && env.PATH.length > 0);
  });

  it('resolves platform-appropriate executables in extraDirs', async () => {
    await withTempDir((dir) => {
      writeFileSync(join(dir, 'flunner_dummy'), '#!/bin/sh\n', 'utf-8');
      writeFileSync(join(dir, 'flunner_dummy.bat'), '@echo off\r\n', 'utf-8');
      writeFileSync(join(dir, 'flunner_dummy.exe'), 'MZ', 'utf-8');

      const found = findExecutable('flunner_dummy', [dir]);
      if (IS_WINDOWS) {
        assert.equal(found, join(dir, 'flunner_dummy.exe'));
      } else {
        assert.equal(found, join(dir, 'flunner_dummy'));
      }
    });
  });

  it('resolves project-local Gradle and FVM Flutter wrappers for current platform', async () => {
    await withTempDir((dir) => {
      writeFileSync(join(dir, 'gradlew'), '#!/bin/sh\n', 'utf-8');
      writeFileSync(join(dir, 'gradlew.bat'), '@echo off\r\n', 'utf-8');
      const gradle = resolveGradleCommand(dir);
      assert.equal(gradle, IS_WINDOWS ? join(dir, 'gradlew.bat') : './gradlew');

      const fvmBinDir = join(dir, '.fvm', 'flutter_sdk', 'bin');
      mkdirSync(fvmBinDir, { recursive: true });
      writeFileSync(join(dir, '.fvmrc'), JSON.stringify({ flutter: '3.24.0' }), 'utf-8');
      writeFileSync(join(fvmBinDir, 'flutter'), '#!/bin/sh\n', 'utf-8');
      writeFileSync(join(fvmBinDir, 'flutter.bat'), '@echo off\r\n', 'utf-8');

      const fl = resolveFlutterCommand(dir);
      assert.equal(fl.fvmVersion, '3.24.0');
      assert.equal(
        fl.command,
        IS_WINDOWS ? join(fvmBinDir, 'flutter.bat') : join(fvmBinDir, 'flutter'),
      );
    });
  });
});

describe('Git CRLF & porcelain output parsing', () => {
  it('parses git status --porcelain with CRLF without leaving trailing \\r', () => {
    const raw = [
      'M  src/server/env.ts',
      ' M src/ui/App.tsx',
      'R  old/name.ts -> new/name.ts',
      'UU conflict/file.ts',
      '?? "docs/\\344\\270\\255\\346\\226\\207.md"',
      '',
    ].join('\r\n');

    const parsed = parsePorcelainStatus(raw);
    assert.equal(parsed.dirtyCount, 5);
    assert.equal(parsed.stagedCount, 3);
    assert.equal(parsed.unstagedCount, 2);
    assert.equal(parsed.untrackedCount, 1);

    assert.equal(parsed.changes[0].path, 'src/server/env.ts');
    assert.equal(parsed.changes[0].staged, true);
    assert.equal(parsed.changes[1].path, 'src/ui/App.tsx');
    assert.equal(parsed.changes[1].staged, false);
    assert.equal(parsed.changes[2].origPath, 'old/name.ts');
    assert.equal(parsed.changes[2].path, 'new/name.ts');
    assert.equal(parsed.changes[2].statusLabel, 'renamed');
    assert.equal(parsed.changes[3].statusLabel, 'conflict');
    assert.equal(parsed.changes[4].path, 'docs/中文.md');
    for (const c of parsed.changes) {
      assert.ok(!c.path.includes('\r'), `unexpected \\r in ${c.path}`);
    }
  });

  it('parses commit summary records separated by RS/US with CRLF line endings', () => {
    const US = '\x1f';
    const RS = '\x1e';
    const stdout = [
      [
        '04cc238000000000000000000000000000000000',
        '04cc238',
        '7554cf4',
        'Dev User',
        'dev@example.com',
        '2026-12-03T13:00:00+08:00',
        '5 minutes ago',
        'HEAD -> main, tag: v0.2.0, origin/main',
        'feat: release v0.2.0',
      ].join(US),
      [
        '7554cf4000000000000000000000000000000000',
        '7554cf4',
        '',
        'Dev User',
        'dev@example.com',
        '2026-12-02T10:00:00+08:00',
        '1 day ago',
        'tag: v0.1.0',
        'feat: initial commit',
      ].join(US),
    ].join(`${RS}\r\n`) + `${RS}\r\n`;

    const commits = parseCommitSummaryRecords(stdout);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].shortSha, '04cc238');
    assert.equal(commits[0].subject, 'feat: release v0.2.0');
    assert.deepEqual(commits[0].refs, [
      { label: 'main', kind: 'head' },
      { label: 'v0.2.0', kind: 'tag' },
      { label: 'origin/main', kind: 'remote' },
    ]);
    assert.equal(commits[1].shortSha, '7554cf4');
  });
});

describe('Cross-platform path comparison, target discovery & artifact scanning', () => {
  it('compares paths and directory prefixes safely across separators', async () => {
    await withTempDir((dir) => {
      const appDir = join(dir, 'my-app');
      const siblingDir = join(dir, 'my-app-2');
      const nestedDir = join(appDir, 'packages', 'mobile');

      assert.equal(pathsEqual(appDir, `${appDir}/`), true);
      assert.equal(isPathInsideOrEqual(nestedDir, appDir), true);
      assert.equal(isPathInsideOrEqual(siblingDir, appDir), false);

      if (IS_WINDOWS) {
        assert.equal(pathsEqual(appDir.toUpperCase(), appDir.toLowerCase()), true);
        assert.equal(isPathInsideOrEqual(nestedDir.toUpperCase(), appDir.toLowerCase()), true);
      }
    });
  });

  it('detects Windows-only gradlew.bat Android projects and matches target by nested path', async () => {
    await withTempDir(async (dir) => {
      const appMod = join(dir, 'app');
      mkdirSync(appMod, { recursive: true });
      writeFileSync(join(dir, 'gradlew.bat'), '@echo off\r\n', 'utf-8');
      writeFileSync(
        join(appMod, 'build.gradle.kts'),
        'android { defaultConfig { applicationId = "com.example.winapp" } }\n',
        'utf-8',
      );

      const projects = await discoverProjects([dir]);
      const custom = projects.find((p) => p.source === 'custom' && pathsEqual(p.folders[0], dir));
      assert.ok(custom, 'expected custom Android project to be discovered');
      const androidTarget = custom.targets.find((t) => t.kind === 'android');
      assert.ok(androidTarget, 'expected Android target from gradlew.bat');
      assert.equal(androidTarget.androidAppId, 'com.example.winapp');

      const matched = findTargetByPathOrName([custom], { projectPath: resolve(appMod) });
      assert.equal(matched?.id, androidTarget.id);
    });
  });

  it('scans channel APKs and Windows desktop .exe artifacts using platform-agnostic regex', async () => {
    await withTempDir((dir) => {
      const xiaomiDir = join(dir, 'build', 'channels', 'xiaomi');
      const winOutDir = join(dir, 'build', 'windows', 'x64', 'runner', 'Release');
      mkdirSync(xiaomiDir, { recursive: true });
      mkdirSync(winOutDir, { recursive: true });

      const apkPath = join(xiaomiDir, 'app-xiaomi-hardened.apk');
      const exePath = join(winOutDir, 'flunner_demo.exe');
      writeFileSync(apkPath, 'apk-bytes', 'utf-8');
      writeFileSync(exePath, 'exe-bytes', 'utf-8');

      const artifacts = scanArtifactsInDirs(
        dir,
        [join(dir, 'build', 'channels'), winOutDir],
        Date.now() - 10_000,
      );
      const apk = artifacts.find((a) => a.name === 'app-xiaomi-hardened.apk');
      const exe = artifacts.find((a) => a.name === 'flunner_demo.exe');

      assert.ok(apk, 'expected APK artifact');
      assert.equal(apk.channel, 'xiaomi');
      assert.equal(apk.hardened, true);

      assert.ok(exe, 'expected Windows .exe artifact');
      assert.equal(exe.ext, '.exe');
    });
  });
});
