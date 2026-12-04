import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DeviceInfo } from '../../shared/types.js';
import { mergeAndSortDevices, parseDevicectlDevices } from '../devices.js';

describe('parseDevicectlDevices', () => {
  it('skips simulated and unavailable devices while keeping reachable paired physical iOS devices', () => {
    const sample = {
      result: {
        devices: [
          {
            identifier: '3FD00E4D-083A-5579-BC1C-2B9D20945749',
            visibilityClass: 'default',
            hardwareProperties: {
              platform: 'iOS',
              reality: 'physical',
              marketingName: 'iPhone 15',
              udid: '00008120-001A351C3A01A01E',
            },
            deviceProperties: {
              name: 'Kunpeng的iPhone',
              osVersionNumber: '27.2',
            },
            connectionProperties: {
              pairingState: 'paired',
              transportType: 'localNetwork',
              tunnelState: 'disconnected',
            },
          },
          {
            identifier: 'B15DD89C-B17C-4730-9486-9F6AE46BF73B',
            visibilityClass: 'simulators',
            hardwareProperties: {
              platform: 'iOS',
              reality: 'simulated',
              marketingName: 'iPhone 17',
              udid: 'B15DD89C-B17C-4730-9486-9F6AE46BF73B',
            },
            deviceProperties: {
              name: 'iPhone 17',
              bootState: 'shutdown',
              osVersionNumber: '27.0',
            },
            connectionProperties: {
              pairingState: 'paired',
              transportType: 'sameMachine',
              tunnelState: 'disconnected',
            },
          },
          {
            identifier: 'OFFLINE-DEVICE-1',
            visibilityClass: 'default',
            hardwareProperties: {
              platform: 'iOS',
              reality: 'physical',
              udid: 'OFFLINE-UDID-1',
            },
            deviceProperties: {
              name: 'Unplugged iPhone',
              osVersionNumber: '18.2',
            },
            connectionProperties: {
              pairingState: 'paired',
              tunnelState: 'unavailable',
            },
          },
          {
            identifier: 'OFFLINE-DEVICE-2',
            visibilityClass: 'default',
            hardwareProperties: {
              platform: 'iOS',
              reality: 'physical',
              udid: 'OFFLINE-UDID-2',
            },
            deviceProperties: {
              name: 'No Transport iPhone',
            },
            connectionProperties: {
              pairingState: 'paired',
              tunnelState: 'disconnected',
            },
          },
          {
            identifier: 'UNPAIRED-DEVICE',
            visibilityClass: 'default',
            hardwareProperties: {
              platform: 'iOS',
              reality: 'physical',
              udid: 'UNPAIRED-UDID',
            },
            deviceProperties: {
              name: 'Untrusted iPhone',
            },
            connectionProperties: {
              pairingState: 'unpaired',
              transportType: 'wired',
              tunnelState: 'connected',
            },
          },
          {
            identifier: 'NEW-PROPS-SHAPE',
            visibilityClass: 'default',
            properties: {
              hardware: {
                platform: 'iOS',
                reality: 'physical',
                marketingName: 'iPhone 16 Pro',
                udid: 'MODERN-UDID-16',
              },
              state: {
                name: 'QA iPhone 16 Pro',
              },
              software: {
                osVersionNumber: { stringValue: '18.5' },
              },
              connection: {
                pairingState: 'paired',
                transportType: 'wired',
                state: 'connected',
              },
            },
          },
        ],
      },
    };

    const parsed = parseDevicectlDevices(sample);
    assert.equal(parsed.length, 2);
    assert.deepEqual(
      parsed.map((d) => ({ id: d.id, name: d.name, sdk: d.sdk, isEmulator: d.isEmulator, state: d.state })),
      [
        {
          id: '00008120-001A351C3A01A01E',
          name: 'Kunpeng的iPhone',
          sdk: 'iOS 27.2',
          isEmulator: false,
          state: 'connected',
        },
        {
          id: 'MODERN-UDID-16',
          name: 'QA iPhone 16 Pro',
          sdk: 'iOS 18.5',
          isEmulator: false,
          state: 'connected',
        },
      ],
    );
  });
});

describe('mergeAndSortDevices', () => {
  it('deduplicates, preserves rich SDK metadata and emulator flags, and orders by state', () => {
    const flutterList: DeviceInfo[] = [
      {
        id: '9a97fa6e',
        name: '25053RT47C',
        platform: 'android',
        supportedKinds: ['flutter', 'android'],
        isEmulator: false,
        state: 'connected',
        sdk: 'Android 16 (API 36)',
        targetPlatform: 'android-arm64',
        serial: '9a97fa6e',
      },
      {
        id: 'chrome',
        name: 'Chrome',
        platform: 'web',
        supportedKinds: ['flutter'],
        isEmulator: false,
        state: 'connected',
        sdk: 'Google Chrome',
      },
    ];

    const adbList: DeviceInfo[] = [
      {
        id: '9a97fa6e',
        name: '25053RT47C',
        platform: 'android',
        supportedKinds: ['android', 'flutter'],
        isEmulator: false,
        state: 'connected',
        sdk: 'Android',
        serial: '9a97fa6e',
      },
      {
        id: 'avd:Pixel_9',
        name: 'Pixel_9 (AVD)',
        platform: 'android',
        supportedKinds: ['android', 'flutter'],
        isEmulator: true,
        state: 'avd',
        avdName: 'Pixel_9',
        sdk: 'Android Emulator',
      },
    ];

    const iosList: DeviceInfo[] = [
      {
        id: 'SIM-SHUTDOWN',
        name: 'iPhone 17',
        platform: 'ios',
        supportedKinds: ['ios', 'flutter'],
        isEmulator: true,
        state: 'shutdown',
        sdk: 'iOS 27.0',
        udid: 'SIM-SHUTDOWN',
      },
      {
        id: 'SIM-BOOTED',
        name: 'iPhone 18 Pro',
        platform: 'ios',
        supportedKinds: ['ios', 'flutter'],
        isEmulator: true,
        state: 'booted',
        sdk: 'iOS 27.0',
        udid: 'SIM-BOOTED',
      },
    ];

    const merged = mergeAndSortDevices([flutterList, adbList, iosList]);
    const androidDev = merged.find((d) => d.id === '9a97fa6e');
    assert.ok(androidDev);
    assert.equal(androidDev.sdk, 'Android 16 (API 36)');
    assert.equal(androidDev.targetPlatform, 'android-arm64');
    assert.ok(merged.some((d) => d.id === 'web:local'));

    const ids = merged.map((d) => d.id);
    assert.ok(ids.indexOf('9a97fa6e') < ids.indexOf('SIM-BOOTED'));
    assert.ok(ids.indexOf('SIM-BOOTED') < ids.indexOf('SIM-SHUTDOWN'));
    assert.ok(ids.indexOf('SIM-SHUTDOWN') < ids.indexOf('avd:Pixel_9'));
  });
});
