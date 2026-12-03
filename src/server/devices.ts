import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceInfo, ProjectKind } from '../shared/types.js';
import {
  execCommandAsync,
  findExecutable,
  getEnhancedEnv,
  IS_MAC,
  spawnCommand,
} from './env.js';

let cachedDevices: { ts: number; devices: DeviceInfo[] } | null = null;

async function listFlutterDevices(): Promise<DeviceInfo[]> {
  const flutter = findExecutable('flutter');
  if (!flutter) return [];
  try {
    const { stdout } = await execCommandAsync(flutter, ['devices', '--machine'], {
      timeout: 15000,
      env: getEnhancedEnv(),
    });
    const startIdx = stdout.indexOf('[');
    if (startIdx < 0) return [];
    const parsed = JSON.parse(stdout.slice(startIdx));
    if (!Array.isArray(parsed)) return [];
    return parsed.map((d: Record<string, unknown>): DeviceInfo => {
      const targetPlatform = String(d.targetPlatform || '');
      const id = String(d.id || '');
      let platform: DeviceInfo['platform'] = 'other';
      const supportedKinds: ProjectKind[] = ['flutter'];
      if (targetPlatform.startsWith('ios')) {
        platform = 'ios';
        supportedKinds.push('ios');
      } else if (targetPlatform.startsWith('android')) {
        platform = 'android';
        supportedKinds.push('android');
      } else if (targetPlatform.startsWith('darwin') || id === 'macos') {
        platform = 'macos';
      } else if (targetPlatform.startsWith('web') || id === 'chrome' || id === 'edge' || id === 'web-server') {
        platform = 'web';
      } else {
        platform = 'desktop';
      }

      return {
        id,
        name: String(d.name || id),
        platform,
        supportedKinds,
        isEmulator: Boolean(d.emulator),
        state: 'connected',
        sdk: typeof d.sdk === 'string' ? d.sdk : undefined,
        targetPlatform,
        udid: platform === 'ios' ? id : undefined,
        serial: platform === 'android' ? id : undefined,
      };
    });
  } catch {
    return [];
  }
}

async function listAndroidAdbDevices(): Promise<DeviceInfo[]> {
  const adb = findExecutable('adb');
  const results: DeviceInfo[] = [];
  if (adb) {
    try {
      const { stdout } = await execCommandAsync(adb, ['devices', '-l'], {
        timeout: 4000,
        env: getEnhancedEnv(),
      });
      for (const line of stdout.split(/\r?\n/).slice(1)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('*')) continue;
        const parts = trimmed.split(/\s+/);
        const serial = parts[0];
        const status = parts[1];
        if (!serial || status !== 'device') continue;
        const modelMatch = trimmed.match(/model:([^\s]+)/);
        const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : serial;
        const isEmulator = serial.startsWith('emulator-');
        results.push({
          id: serial,
          name: model,
          platform: 'android',
          supportedKinds: ['android', 'flutter'],
          isEmulator,
          state: 'connected',
          serial,
          sdk: 'Android',
        });
      }
    } catch {
      // ignore
    }
  }

  // Also list available AVDs so user can launch them
  const emulatorBin = findExecutable('emulator');
  if (emulatorBin) {
    try {
      const { stdout } = await execCommandAsync(emulatorBin, ['-list-avds'], {
        timeout: 4000,
        env: getEnhancedEnv(),
      });
      for (const line of stdout.split(/\r?\n/)) {
        const avd = line.trim();
        if (!avd) continue;
        results.push({
          id: `avd:${avd}`,
          name: `${avd} (AVD)`,
          platform: 'android',
          supportedKinds: ['android', 'flutter'],
          isEmulator: true,
          state: 'avd',
          avdName: avd,
          sdk: 'Android Emulator',
        });
      }
    } catch {
      // ignore
    }
  }
  return results;
}

async function listIosSimulatorsAndDevices(): Promise<DeviceInfo[]> {
  if (!IS_MAC) return [];
  const xcrun = findExecutable('xcrun');
  if (!xcrun) return [];
  const results: DeviceInfo[] = [];

  // 1. Simulators via simctl
  try {
    const { stdout } = await execCommandAsync(
      xcrun,
      ['simctl', 'list', 'devices', 'available', '-j'],
      { timeout: 5000, env: getEnhancedEnv() },
    );
    const parsed = JSON.parse(stdout);
    const devicesMap: Record<string, Array<Record<string, unknown>>> = parsed?.devices || {};
    for (const [runtime, list] of Object.entries(devicesMap)) {
      if (!runtime.includes('iOS')) continue;
      const versionMatch = runtime.match(/iOS-(\d+)-(\d+)/);
      const sdkLabel = versionMatch ? `iOS ${versionMatch[1]}.${versionMatch[2]}` : 'iOS Simulator';
      for (const dev of list) {
        if (dev.isAvailable === false) continue;
        const udid = String(dev.udid || '');
        const stateStr = String(dev.state || '');
        const isBooted = stateStr === 'Booted';
        results.push({
          id: udid,
          name: String(dev.name || udid),
          platform: 'ios',
          supportedKinds: ['ios', 'flutter'],
          isEmulator: true,
          state: isBooted ? 'booted' : 'shutdown',
          sdk: sdkLabel,
          udid,
        });
      }
    }
  } catch {
    // ignore
  }

  // 2. Physical iOS devices via devicectl (macOS Xcode 15+)
  const tmpFile = join(tmpdir(), `flunner-devicectl-${process.pid}-${Date.now()}.json`);
  try {
    await execCommandAsync(
      xcrun,
      ['devicectl', 'list', 'devices', '--json-output', tmpFile],
      { timeout: 4500, env: getEnhancedEnv() },
    );
    if (existsSync(tmpFile)) {
      const data = JSON.parse(readFileSync(tmpFile, 'utf-8'));
      const devs: Array<Record<string, unknown>> = data?.result?.devices || [];
      for (const dev of devs) {
        const hw = (dev.hardwareProperties || {}) as Record<string, unknown>;
        const dp = (dev.deviceProperties || {}) as Record<string, unknown>;
        const cp = (dev.connectionProperties || {}) as Record<string, unknown>;
        const platform = String(hw.platform || '');
        if (platform !== 'iOS') continue;
        const pairing = String(cp.pairingState || '');
        if (pairing && pairing !== 'paired') continue;
        const udid = String(hw.udid || dev.identifier || '');
        if (!udid) continue;
        results.push({
          id: udid,
          name: String(dp.name || hw.marketingName || udid),
          platform: 'ios',
          supportedKinds: ['ios', 'flutter'],
          isEmulator: false,
          state: 'connected',
          sdk: dp.osVersionNumber ? `iOS ${dp.osVersionNumber}` : 'iOS Device',
          udid,
        });
      }
    }
  } catch {
    // ignore devicectl failures
  } finally {
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }

  return results;
}

export async function discoverDevices(forceRefresh = false): Promise<DeviceInfo[]> {
  if (!forceRefresh && cachedDevices && Date.now() - cachedDevices.ts < 8000) {
    return cachedDevices.devices;
  }

  const [flutterDevs, androidDevs, iosDevs] = await Promise.all([
    listFlutterDevices(),
    listAndroidAdbDevices(),
    listIosSimulatorsAndDevices(),
  ]);

  const byId = new Map<string, DeviceInfo>();

  // Always include Local Dev Server for Web projects
  byId.set('web:local', {
    id: 'web:local',
    name: 'Local Dev Server (Browser)',
    platform: 'web',
    supportedKinds: ['web'],
    isEmulator: false,
    state: 'connected',
    sdk: 'Node / Vite / Webpack',
  });

  // Merge in priority: Flutter devices -> Android ADB -> iOS simctl/devicectl
  const merge = (list: DeviceInfo[]) => {
    for (const d of list) {
      const existing = byId.get(d.id);
      if (!existing) {
        byId.set(d.id, d);
      } else {
        const kinds = Array.from(new Set([...existing.supportedKinds, ...d.supportedKinds]));
        byId.set(d.id, {
          ...existing,
          ...d,
          supportedKinds: kinds,
          state:
            existing.state === 'connected' || d.state === 'connected'
              ? 'connected'
              : existing.state === 'booted' || d.state === 'booted'
                ? 'booted'
                : d.state,
          sdk: existing.sdk || d.sdk,
        });
      }
    }
  };

  merge(flutterDevs);
  merge(androidDevs);
  merge(iosDevs);

  const devices = Array.from(byId.values());

  // Sort: connected/booted physical devices first, then booted simulators, then shutdown simulators/AVDs
  const stateRank: Record<DeviceInfo['state'], number> = {
    connected: 0,
    booted: 1,
    shutdown: 2,
    avd: 3,
  };
  devices.sort((a, b) => {
    if (stateRank[a.state] !== stateRank[b.state]) {
      return stateRank[a.state] - stateRank[b.state];
    }
    if (a.isEmulator !== b.isEmulator) return a.isEmulator ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  cachedDevices = { ts: Date.now(), devices };
  return devices;
}

export async function bootIosSimulator(udid?: string): Promise<{ ok: boolean; message: string; udid?: string }> {
  if (!IS_MAC) {
    return { ok: false, message: 'iOS 模拟器仅支持在 macOS 上运行。' };
  }
  const xcrun = findExecutable('xcrun');
  if (!xcrun) return { ok: false, message: 'xcrun not found on this machine.' };

  let targetUdid = udid;
  if (!targetUdid) {
    const devices = await discoverDevices(true);
    const booted = devices.find((d) => d.platform === 'ios' && d.isEmulator && d.state === 'booted');
    const firstSim = booted || devices.find((d) => d.platform === 'ios' && d.isEmulator);
    targetUdid = firstSim?.udid || firstSim?.id;
  }

  if (targetUdid) {
    try {
      await execCommandAsync(xcrun, ['simctl', 'boot', targetUdid], {
        timeout: 15000,
        env: getEnhancedEnv(),
      });
    } catch (err: unknown) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || '');
      if (!msg.includes('Unable to boot device in current state: Booted')) {
        return { ok: false, message: `Failed to boot simulator ${targetUdid}: ${msg}` };
      }
    }
  }

  try {
    await execCommandAsync('open', ['-a', 'Simulator'], { timeout: 5000, env: getEnhancedEnv() });
  } catch {
    // ignore if headless
  }
  cachedDevices = null;
  return { ok: true, message: targetUdid ? `Booted iOS Simulator ${targetUdid}` : 'Opened Simulator.app', udid: targetUdid };
}

export async function shutdownIosSimulator(udid: string): Promise<{ ok: boolean; message: string }> {
  if (!IS_MAC) {
    return { ok: false, message: 'iOS 模拟器仅支持在 macOS 上运行。' };
  }
  const xcrun = findExecutable('xcrun');
  if (!xcrun) return { ok: false, message: 'xcrun not found.' };
  try {
    await execCommandAsync(xcrun, ['simctl', 'shutdown', udid], { timeout: 10000, env: getEnhancedEnv() });
    cachedDevices = null;
    return { ok: true, message: `Shutdown simulator ${udid}` };
  } catch (err) {
    return { ok: false, message: `Failed to shutdown simulator: ${(err as Error).message}` };
  }
}

export async function launchAndroidEmulator(avdName: string): Promise<{ ok: boolean; message: string }> {
  const emulatorBin = findExecutable('emulator');
  if (!emulatorBin) {
    return { ok: false, message: 'Android emulator binary not found in PATH / ANDROID_HOME.' };
  }
  const cleanName = avdName.replace(/^avd:/, '');
  const child = spawnCommand(emulatorBin, ['-avd', cleanName], {
    detached: true,
    stdio: 'ignore',
    env: getEnhancedEnv(),
  });
  child.unref();
  cachedDevices = null;
  return { ok: true, message: `Launching Android Emulator AVD "${cleanName}" in background.` };
}
