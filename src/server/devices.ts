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

export interface DiscoverDevicesOptions {
  forceRefresh?: boolean;
  /**
   * Fast probe mode: queries live native device managers (adb, emulator, simctl, devicectl)
   * and merges cached static Flutter desktop/web targets without waiting for `flutter devices`.
   */
  fast?: boolean;
}

export interface DiscoverDevicesResult {
  devices: DeviceInfo[];
  fullProbe: boolean;
}

let cachedDevices: { ts: number; devices: DeviceInfo[] } | null = null;
let cachedFlutterStaticDevices: DeviceInfo[] | null = null;
const cachedSdkById = new Map<string, { sdk?: string; targetPlatform?: string }>();
let probeSeq = 0;
let latestAppliedProbeSeq = 0;
let inFlightFast: Promise<DiscoverDevicesResult> | null = null;
let inFlightFull: Promise<DiscoverDevicesResult> | null = null;

function invalidateDeviceCache(): void {
  cachedDevices = null;
  latestAppliedProbeSeq = ++probeSeq;
  inFlightFast = null;
  inFlightFull = null;
}

async function listFlutterDevices(): Promise<{ ok: boolean; devices: DeviceInfo[] }> {
  const flutter = findExecutable('flutter');
  if (!flutter) return { ok: true, devices: [] };
  try {
    const { stdout } = await execCommandAsync(
      flutter,
      ['devices', '--machine', '--suppress-analytics', '--device-timeout=2'],
      {
        timeout: 12000,
        env: getEnhancedEnv(),
      },
    );
    const startIdx = stdout.indexOf('[');
    if (startIdx < 0) return { ok: false, devices: [] };
    const parsed = JSON.parse(stdout.slice(startIdx));
    if (!Array.isArray(parsed)) return { ok: false, devices: [] };
    const devices = parsed.map((d: Record<string, unknown>): DeviceInfo => {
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
    return { ok: true, devices };
  } catch {
    return { ok: false, devices: [] };
  }
}

async function listAndroidAdbDevices(): Promise<DeviceInfo[]> {
  const adb = findExecutable('adb');
  const emulatorBin = findExecutable('emulator');

  const queryAdb = async (): Promise<DeviceInfo[]> => {
    if (!adb) return [];
    const list: DeviceInfo[] = [];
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
        list.push({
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
    return list;
  };

  const queryAvds = async (): Promise<DeviceInfo[]> => {
    if (!emulatorBin) return [];
    const list: DeviceInfo[] = [];
    try {
      const { stdout } = await execCommandAsync(emulatorBin, ['-list-avds'], {
        timeout: 4000,
        env: getEnhancedEnv(),
      });
      for (const line of stdout.split(/\r?\n/)) {
        const avd = line.trim();
        if (!avd) continue;
        list.push({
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
    return list;
  };

  const [adbList, avdList] = await Promise.all([queryAdb(), queryAvds()]);
  return [...adbList, ...avdList];
}

async function listIosSimulatorsAndDevices(): Promise<DeviceInfo[]> {
  if (!IS_MAC) return [];
  const xcrun = findExecutable('xcrun');
  if (!xcrun) return [];

  const listSimulators = async (): Promise<DeviceInfo[]> => {
    const sims: DeviceInfo[] = [];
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
          sims.push({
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
    return sims;
  };

  const [sims, physicals] = await Promise.all([listSimulators(), listDevicectlDevices(xcrun)]);
  return [...sims, ...physicals];
}

export function parseDevicectlDevices(data: unknown): DeviceInfo[] {
  const devs = (data as { result?: { devices?: unknown[] } } | null)?.result?.devices;
  if (!Array.isArray(devs)) return [];
  const results: DeviceInfo[] = [];

  for (const raw of devs) {
    if (!raw || typeof raw !== 'object') continue;
    const dev = raw as Record<string, unknown>;
    const props = (dev.properties || {}) as Record<string, unknown>;
    const hw = (dev.hardwareProperties || props.hardware || {}) as Record<string, unknown>;
    const dp = (dev.deviceProperties || {}) as Record<string, unknown>;
    const cp = (dev.connectionProperties || props.connection || {}) as Record<string, unknown>;
    const st = (props.state || {}) as Record<string, unknown>;
    const sw = (props.software || {}) as Record<string, unknown>;

    const platform = String(hw.platform || '');
    if (platform !== 'iOS') continue;

    // Skip simulated devices returned by Xcode 16+ devicectl (handled accurately by simctl)
    const reality = String(hw.reality || '');
    const visibility = String(dev.visibilityClass || st.visibilityClass || '');
    const transport = String(cp.transportType || '');
    if (reality === 'simulated' || visibility === 'simulators' || transport === 'sameMachine') {
      continue;
    }

    // Skip unpaired or offline/unavailable physical devices
    const pairing = String(cp.pairingState || '');
    if (pairing && pairing !== 'paired') continue;
    const tunnelState = String(cp.tunnelState || cp.state || '');
    if (tunnelState === 'unavailable') continue;
    if (!transport && tunnelState !== 'connected') continue;

    const udid = String(hw.udid || dev.identifier || '');
    if (!udid) continue;

    const swOsVersion =
      typeof dp.osVersionNumber === 'string' && dp.osVersionNumber
        ? dp.osVersionNumber
        : typeof (sw.osVersionNumber as { stringValue?: unknown } | undefined)?.stringValue === 'string'
          ? String((sw.osVersionNumber as { stringValue?: string }).stringValue)
          : undefined;

    results.push({
      id: udid,
      name: String(dp.name || st.name || hw.marketingName || udid),
      platform: 'ios',
      supportedKinds: ['ios', 'flutter'],
      isEmulator: false,
      state: 'connected',
      sdk: swOsVersion ? `iOS ${swOsVersion}` : 'iOS Device',
      udid,
    });
  }

  return results;
}

export function mergeAndSortDevices(lists: DeviceInfo[][]): DeviceInfo[] {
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

  // Merge in priority order
  for (const list of lists) {
    for (const d of list) {
      const existing = byId.get(d.id);
      if (!existing) {
        byId.set(d.id, d);
      } else {
        const kinds = Array.from(new Set([...existing.supportedKinds, ...d.supportedKinds]));
        const preferExistingSdk = Boolean(
          existing.sdk && existing.sdk !== 'Android' && existing.sdk !== 'iOS Device',
        );
        byId.set(d.id, {
          ...existing,
          ...d,
          isEmulator: existing.isEmulator || d.isEmulator,
          supportedKinds: kinds,
          state:
            existing.state === 'connected' || d.state === 'connected'
              ? 'connected'
              : existing.state === 'booted' || d.state === 'booted'
                ? 'booted'
                : d.state,
          sdk: preferExistingSdk ? existing.sdk : d.sdk || existing.sdk,
          targetPlatform: existing.targetPlatform || d.targetPlatform,
        });
      }
    }
  }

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

  return devices;
}

async function listDevicectlDevices(xcrun: string): Promise<DeviceInfo[]> {
  const tmpFile = join(
    tmpdir(),
    `flunner-devicectl-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`,
  );
  try {
    await execCommandAsync(
      xcrun,
      ['devicectl', 'list', 'devices', '--json-output', tmpFile],
      { timeout: 4500, env: getEnhancedEnv() },
    );
    if (existsSync(tmpFile)) {
      const data = JSON.parse(readFileSync(tmpFile, 'utf-8'));
      return parseDevicectlDevices(data);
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
  return [];
}

export async function discoverDevicesDetailed(
  options: DiscoverDevicesOptions = {},
): Promise<DiscoverDevicesResult> {
  const { forceRefresh = false, fast = false } = options;
  const hasFlutterBin = Boolean(findExecutable('flutter'));

  if (!forceRefresh && cachedDevices && Date.now() - cachedDevices.ts < 8000) {
    return {
      devices: cachedDevices.devices,
      fullProbe: !hasFlutterBin || cachedFlutterStaticDevices !== null,
    };
  }

  const hasNativeProbe = Boolean(
    findExecutable('adb') || findExecutable('emulator') || (IS_MAC && findExecutable('xcrun')),
  );
  const useFastMode = Boolean(
    fast && hasNativeProbe && (!hasFlutterBin || cachedFlutterStaticDevices !== null),
  );

  if (useFastMode) {
    if (inFlightFast) return inFlightFast;
    const mySeq = ++probeSeq;
    const promise = (async (): Promise<DiscoverDevicesResult> => {
      const [androidDevs, iosDevs] = await Promise.all([
        listAndroidAdbDevices(),
        listIosSimulatorsAndDevices(),
      ]);
      const enrichedAndroid = androidDevs.map((d) => {
        const meta = cachedSdkById.get(d.id);
        if (!meta) return d;
        return {
          ...d,
          sdk: d.sdk === 'Android' && meta.sdk ? meta.sdk : d.sdk || meta.sdk,
          targetPlatform: d.targetPlatform || meta.targetPlatform,
        };
      });
      const staticFlutter = cachedFlutterStaticDevices || [];
      const devices = mergeAndSortDevices([staticFlutter, enrichedAndroid, iosDevs]);
      if (mySeq >= latestAppliedProbeSeq) {
        latestAppliedProbeSeq = mySeq;
        cachedDevices = { ts: Date.now(), devices };
      }
      return { devices, fullProbe: !hasFlutterBin };
    })().finally(() => {
      if (inFlightFast === promise) inFlightFast = null;
    });
    inFlightFast = promise;
    return promise;
  }

  if (inFlightFull) return inFlightFull;
  const mySeq = ++probeSeq;
  const promise = (async (): Promise<DiscoverDevicesResult> => {
    const [flutterRes, androidDevs, iosDevs] = await Promise.all([
      listFlutterDevices(),
      listAndroidAdbDevices(),
      listIosSimulatorsAndDevices(),
    ]);
    if (flutterRes.ok) {
      cachedFlutterStaticDevices = flutterRes.devices.filter(
        (d) => d.platform !== 'android' && d.platform !== 'ios',
      );
      for (const d of flutterRes.devices) {
        if (d.sdk || d.targetPlatform) {
          cachedSdkById.set(d.id, { sdk: d.sdk, targetPlatform: d.targetPlatform });
        }
      }
    }
    const flutterList = flutterRes.ok ? flutterRes.devices : cachedFlutterStaticDevices || [];
    const devices = mergeAndSortDevices([flutterList, androidDevs, iosDevs]);
    if (mySeq >= latestAppliedProbeSeq) {
      latestAppliedProbeSeq = mySeq;
      cachedDevices = { ts: Date.now(), devices };
    }
    return { devices, fullProbe: flutterRes.ok || !hasFlutterBin };
  })().finally(() => {
    if (inFlightFull === promise) inFlightFull = null;
  });
  inFlightFull = promise;
  return promise;
}

export async function discoverDevices(
  forceRefreshOrOptions: boolean | DiscoverDevicesOptions = false,
): Promise<DeviceInfo[]> {
  const options: DiscoverDevicesOptions =
    typeof forceRefreshOrOptions === 'boolean'
      ? { forceRefresh: forceRefreshOrOptions }
      : forceRefreshOrOptions;
  const res = await discoverDevicesDetailed(options);
  return res.devices;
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
  invalidateDeviceCache();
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
    invalidateDeviceCache();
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
  invalidateDeviceCache();
  return { ok: true, message: `Launching Android Emulator AVD "${cleanName}" in background.` };
}
