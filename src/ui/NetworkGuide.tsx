import React, { useEffect, useState } from 'react';
import type { DeviceInfo, ProjectKind, SessionSummary } from '../shared/types';
import { IconCheck, IconCopy, IconHelp, IconKey, IconRadio, IconX } from './icons';

export type NetGuideKind = 'flutter' | 'web' | 'android' | 'ios-sim' | 'ios-device';

export type NetCaptureAction =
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
  | 'reveal_ca';

interface NetworkGuideProps {
  mode: 'drawer' | 'inline';
  hostPlatform?: string;
  activeSession?: SessionSummary;
  selectedKind?: ProjectKind;
  activeDevice?: DeviceInfo;
  busyAction: string;
  onAction: (action: NetCaptureAction, extra?: Record<string, unknown>) => void;
  onCopy: (text: string, label: string) => void;
  onOpenRsa: () => void;
  onClose?: () => void;
}

const GUIDE_TABS: Array<{ id: NetGuideKind; label: string }> = [
  { id: 'ios-device', label: 'iOS 真机' },
  { id: 'ios-sim', label: 'iOS 模拟器' },
  { id: 'android', label: 'Android' },
  { id: 'web', label: 'Web' },
  { id: 'flutter', label: 'Flutter' },
];

export function resolveDefaultGuideKind(
  kind?: ProjectKind,
  device?: DeviceInfo,
): NetGuideKind {
  if (kind === 'flutter') return 'flutter';
  if (kind === 'web') return 'web';
  if (kind === 'android') return 'android';
  if (kind === 'ios') {
    if (device && device.platform === 'ios' && !device.isEmulator) {
      return 'ios-device';
    }
    return 'ios-sim';
  }
  return 'ios-device';
}

interface GuideStep {
  title: string;
  desc: string;
  done?: boolean;
  actionNode?: React.ReactNode;
}

export function NetworkGuide({
  mode,
  hostPlatform = 'darwin',
  activeSession,
  selectedKind,
  activeDevice,
  busyAction,
  onAction,
  onCopy,
  onOpenRsa,
  onClose,
}: NetworkGuideProps) {
  const isMacHost = hostPlatform === 'darwin';
  const isWindowsHost = hostPlatform === 'win32';
  const fileManagerLabel = isMacHost ? 'Finder' : isWindowsHost ? '资源管理器' : '文件管理器';
  const hostName = isMacHost ? 'Mac' : isWindowsHost ? 'Windows 电脑' : '电脑';
  const systemProxyName = isMacHost ? 'macOS 系统代理' : isWindowsHost ? 'Windows 系统代理' : '系统代理';
  const systemProxyShort = isMacHost ? 'macOS 代理' : isWindowsHost ? 'Windows 代理' : '系统代理';

  const effectiveKind = activeSession?.kind || selectedKind;
  const inferredTab = resolveDefaultGuideKind(effectiveKind, activeDevice);
  const [guideTab, setGuideTab] = useState<NetGuideKind>(inferredTab);

  useEffect(() => {
    setGuideTab(inferredTab);
  }, [inferredTab]);

  const cap = activeSession?.networkCapture;
  const hasSession = Boolean(activeSession);
  const proxyActive = Boolean(cap?.proxyActive);
  const proxyPort = cap?.proxyPort;
  const lanAddr =
    cap?.proxyHost && cap.proxyHost !== '127.0.0.1' && proxyPort
      ? `${cap.proxyHost}:${proxyPort}`
      : proxyPort
        ? `127.0.0.1:${proxyPort}`
        : '';

  const buildSteps = (tab: NetGuideKind): { summary: string; steps: GuideStep[]; tip?: string } => {
    if (tab === 'ios-device') {
      return {
        summary: `iOS 真机流量不经过 ${hostName} 系统代理，需通过局域网代理 + 根证书信任抓包（首次配置 CA 证书后长期有效）：`,
        steps: [
          {
            title: '开启本地抓包代理',
            desc: proxyActive
              ? `代理运行中，局域网地址为 ${lanAddr}（退出会话将自动关闭）`
              : '启动 Flunner 内置 HTTP/HTTPS MITM 代理服务器',
            done: proxyActive,
            actionNode: hasSession ? (
              proxyActive ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onCopy(lanAddr, '局域网代理地址')}
                >
                  <IconCopy size={11} />
                  <span>复制 {lanAddr}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction === 'net:start_proxy'}
                  onClick={() => onAction('start_proxy', { httpsMitm: true })}
                >
                  <IconRadio size={11} />
                  <span>{busyAction === 'net:start_proxy' ? '启动中...' : '开启代理抓包'}</span>
                </button>
              )
            ) : undefined,
          },
          {
            title: '在 iPhone 配置 Wi-Fi 手动代理',
            desc: proxyActive
              ? `确保 iPhone 与 ${hostName} 在同一 Wi-Fi，进入「设置 → Wi-Fi → 当前网络 (i) → 配置代理 → 手动」，服务器填 ${cap?.proxyHost || '电脑局域网IP'}，端口填 ${proxyPort}`
              : `确保 iPhone 与 ${hostName} 在同一 Wi-Fi，进入「设置 → Wi-Fi → 当前网络 (i) → 配置代理 → 手动」填入开启代理后显示的局域网 IP 和端口`,
          },
          {
            title: '安装并信任 HTTPS 根证书（仅首次需要）',
            desc: isMacHost
              ? '将 flunner-ca.crt 隔空投送（AirDrop）到 iPhone 安装描述文件，再到「设置 → 通用 → 关于本机 → 证书信任设置」打开信任开关'
              : '将 flunner-ca.crt 传输到 iPhone 并安装描述文件，再到「设置 → 通用 → 关于本机 → 证书信任设置」打开信任开关',
            actionNode: hasSession ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onAction('reveal_ca')}
              >
                <span>在 {fileManagerLabel} 中打开 CA 证书</span>
              </button>
            ) : undefined,
          },
        ],
        tip: '调试完毕请将 iPhone Wi-Fi 代理改回「关闭」，避免关闭 Flunner 后手机断网。若请求体带 ek 加密头，可点右上角「解密私钥」自动解开。',
      };
    }

    if (tab === 'ios-sim') {
      if (!isMacHost) {
        return {
          summary: 'iOS 模拟器（Xcode Simulator）仅支持在 macOS 上运行；当前系统支持通过本机系统代理抓取桌面/本地 HTTP 流量：',
          steps: [
            {
              title: '开启本地抓包代理',
              desc: proxyActive
                ? `代理已运行（127.0.0.1:${proxyPort}）`
                : '启动 Flunner 内置 HTTP/HTTPS MITM 代理服务器',
              done: proxyActive,
              actionNode: hasSession && !proxyActive ? (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction === 'net:start_proxy'}
                  onClick={() => onAction('start_proxy', { httpsMitm: true })}
                >
                  <IconRadio size={11} />
                  <span>{busyAction === 'net:start_proxy' ? '启动中...' : '开启本地代理'}</span>
                </button>
              ) : undefined,
            },
            {
              title: `临时开启 ${systemProxyName}`,
              desc: cap?.systemProxyEnabled
                ? `${systemProxyName}已接管至本地端口，停止代理或退出会话时会自动还原`
                : `开启 ${systemProxyName} 后可捕获走系统代理的 HTTP/HTTPS 流量`,
              done: Boolean(cap?.systemProxyEnabled),
              actionNode: hasSession && proxyActive && isWindowsHost ? (
                <button
                  type="button"
                  className={`btn btn-sm ${cap?.systemProxyEnabled ? '' : 'btn-accent'}`}
                  disabled={busyAction.startsWith('net:mac_proxy') || busyAction.startsWith('net:system_proxy')}
                  onClick={() => onAction(cap?.systemProxyEnabled ? 'system_proxy_off' : 'system_proxy_on')}
                >
                  <span>{cap?.systemProxyEnabled ? `关闭 ${systemProxyShort}` : `开启 ${systemProxyShort}`}</span>
                </button>
              ) : undefined,
            },
          ],
          tip: '如需抓取 iOS 真机流量，请切换到「iOS 真机」标签页，配置局域网 Wi-Fi 代理即可（跨平台可用）。',
        };
      }

      return {
        summary: 'iOS 模拟器共用 Mac 宿主机网络，Flunner 可自动安装 CA 证书并一键临时切换系统代理（停止自动还原）：',
        steps: [
          {
            title: '开启代理并自动信任模拟器 CA',
            desc: proxyActive
              ? cap?.deviceCertInstalled
                ? `代理已运行（:${proxyPort}），且已向模拟器安装信任 Flunner CA`
                : `代理已运行（:${proxyPort}），点击右侧按钮为模拟器安装 CA 证书`
              : '一键启动本地代理并自动执行 simctl keychain add-root-cert 信任 HTTPS 证书',
            done: proxyActive && Boolean(cap?.deviceCertInstalled),
            actionNode: hasSession ? (
              !proxyActive ? (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction === 'net:start_proxy'}
                  onClick={() => onAction('start_proxy', { httpsMitm: true, installIosSimCa: true })}
                >
                  <IconRadio size={11} />
                  <span>{busyAction === 'net:start_proxy' ? '启动中...' : '开启代理并装 CA'}</span>
                </button>
              ) : !cap?.deviceCertInstalled ? (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction === 'net:ios_sim_ca'}
                  onClick={() => onAction('ios_sim_ca')}
                >
                  <span>安装模拟器 CA</span>
                </button>
              ) : undefined
            ) : undefined,
          },
          {
            title: '临时开启 macOS 系统代理',
            desc: cap?.systemProxyEnabled
              ? 'macOS 系统代理已接管至本地端口，停止代理或退出会话时会自动恢复关闭'
              : 'iOS 模拟器走 Mac 系统网络设置，点击开启后即可捕获全部 HTTP/HTTPS 流量',
            done: Boolean(cap?.systemProxyEnabled),
            actionNode: hasSession && proxyActive ? (
              <button
                type="button"
                className={`btn btn-sm ${cap?.systemProxyEnabled ? '' : 'btn-accent'}`}
                disabled={busyAction.startsWith('net:mac_proxy') || busyAction.startsWith('net:system_proxy')}
                onClick={() => onAction(cap?.systemProxyEnabled ? 'system_proxy_off' : 'system_proxy_on')}
              >
                <span>{cap?.systemProxyEnabled ? '关闭 macOS 代理' : '开启 macOS 代理'}</span>
              </button>
            ) : undefined,
          },
          {
            title: '操作模拟器 App 查看请求',
            desc: '在模拟器内触发接口调用，请求与解密后的 JSON/图片将实时显示在列表；若不需重启，装完 CA 后重发请求即可生效',
          },
        ],
        tip: '停止代理或关闭 Flunner 会话时，会自动执行 networksetup 恢复宿主机代理，无需手动清理。',
      };
    }

    if (tab === 'android') {
      return {
        summary: 'Android 支持「零配置 logcat 自动解析」和「一键 ADB 代理全量抓包」两种方式：',
        steps: [
          {
            title: '方式一：logcat 自动解析（已默认开启）',
            desc: '若 App 使用了 OkHttp HttpLoggingInterceptor 或 [HTTP] 日志格式，启动后无需任何配置即可直接解析显示',
            done: hasSession,
          },
          {
            title: '方式二：一键开启 ADB 本地代理（推荐全量抓包）',
            desc: proxyActive && cap?.deviceProxyConfigured
              ? `已通过 adb reverse + global http_proxy 转发至 127.0.0.1:${proxyPort}（停止时自动还原 :0）`
              : '点击自动执行 adb reverse 与设置设备全局代理，支持模拟器与 USB 真机，退出自动还原',
            done: proxyActive && Boolean(cap?.deviceProxyConfigured),
            actionNode: hasSession ? (
              !proxyActive ? (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction === 'net:start_proxy'}
                  onClick={() => onAction('start_proxy', { httpsMitm: true, configureAndroidAdb: true })}
                >
                  <IconRadio size={11} />
                  <span>{busyAction === 'net:start_proxy' ? '启动中...' : '开启代理并配 ADB'}</span>
                </button>
              ) : !cap?.deviceProxyConfigured ? (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction.startsWith('net:android_adb')}
                  onClick={() => onAction('android_adb_on')}
                >
                  <span>配置 ADB 代理</span>
                </button>
              ) : undefined
            ) : undefined,
          },
          {
            title: '抓 HTTPS 明文（可选）',
            desc: 'Android 7+ 需在 Debug 包的 network_security_config 允许信任 user CA，并将 Flunner CA 证书安装到设备「设置 → 安全 → 加密与凭据 → 安装 CA 证书」',
            actionNode: hasSession ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onAction('reveal_ca')}
              >
                <span>打开 CA 证书</span>
              </button>
            ) : undefined,
          },
        ],
        tip: '关闭代理或停止会话时，Flunner 会自动清除 adb global http_proxy 与 reverse 端口映射。',
      };
    }

    if (tab === 'web') {
      return {
        summary: 'Web 应用同时支持「服务端 Node 自动抓包」与「浏览器 CDP 免证书全量抓包」：',
        steps: [
          {
            title: '服务端 / SSR / 代理请求（已自动开启）',
            desc: '启动 Web 项目时自动通过 NODE_OPTIONS 注入轻量 Hook，捕获 Node 侧 http/https/fetch 请求，零配置生效',
            done: Boolean(cap?.nodeHookActive),
          },
          {
            title: '浏览器页面请求：一键启动调试浏览器 (CDP)',
            desc: cap?.cdpConnected
              ? `已连接浏览器 CDP（端口 ${cap.cdpPort || 'WS'}），正在实时捕获所有 Fetch / XHR / HTTPS 请求`
              : '点击自动打开独立 Chrome/Edge 窗口并接入 DevTools 协议，无需任何代理或证书即可查看完整 HTTPS 响应体',
            done: Boolean(cap?.cdpConnected),
            actionNode: hasSession ? (
              cap?.cdpConnected ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onAction('detach_cdp')}
                >
                  <span>断开 CDP</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyAction === 'net:launch_cdp'}
                  onClick={() => onAction('launch_cdp', { url: activeSession?.devServerUrl })}
                >
                  <IconRadio size={11} />
                  <span>{busyAction === 'net:launch_cdp' ? '启动中...' : '调试浏览器抓包'}</span>
                </button>
              )
            ) : undefined,
          },
          {
            title: '或附着已有调试端口',
            desc: '若你已用 --remote-debugging-port=9222 启动浏览器，可在工具栏输入 9222 点击「附着」直接抓包',
          },
        ],
      };
    }

    // flutter
    return {
      summary: 'Flutter 默认零配置全自动抓包，无需代理和证书即可直接查看 HTTPS 明文：',
      steps: [
        {
          title: '自动接入 Dart VM Service',
          desc: activeSession?.vmConnected
            ? 'Dart VM Service 已连接，正在实时捕获 dart:io / Dio / HttpClient 的全部 HTTP/HTTPS 请求'
            : '点击运行 Flutter 项目后会自动检测 VM Service URI 并接入；外部运行的 App 也可在工具栏粘贴 ws://... 手动挂载',
          done: Boolean(activeSession?.vmConnected),
        },
        {
          title: '加密载荷自动明文解密（可选）',
          desc: '自动融合 UmeKit 与控制台 [HTTP]/Talker 日志；对于带 ek 请求头的加密接口，可配置本地 RSA 私钥自动解开',
          actionNode: (
            <button type="button" className="btn btn-sm" onClick={onOpenRsa}>
              <IconKey size={11} />
              <span>配置解密私钥</span>
            </button>
          ),
        },
        {
          title: '捕获原生 SDK / WebView 流量（可选）',
          desc: 'Dart VM Service 仅捕获 Dart 层请求；如需抓取原生插件或内嵌 WebView 请求，可额外点击「开启代理抓包」叠加捕获',
          done: proxyActive,
        },
      ],
    };
  };

  const content = buildSteps(guideTab);

  return (
    <div className={mode === 'drawer' ? 'net-guide-drawer' : 'net-guide-inline'}>
      <div className="net-guide-head">
        <div className="net-guide-title">
          <IconHelp size={13} />
          <span>网络抓包使用指引</span>
        </div>
        <div className="net-guide-tabs">
          {GUIDE_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`net-guide-tab ${guideTab === t.id ? 'active' : ''}`}
              onClick={() => setGuideTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        {mode === 'drawer' && onClose && (
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title="收起指引"
            aria-label="收起指引"
          >
            <IconX size={12} />
          </button>
        )}
      </div>

      <div className="net-guide-summary">{content.summary}</div>

      <div className="net-guide-steps">
        {content.steps.map((step, i) => (
          <div key={step.title} className={`net-guide-step ${step.done ? 'done' : ''}`}>
            <span className={`net-guide-num ${step.done ? 'done' : ''}`}>
              {step.done ? <IconCheck size={10} /> : i + 1}
            </span>
            <div className="net-guide-step-body">
              <div className="net-guide-step-row">
                <span className="net-guide-step-title">{step.title}</span>
                {step.actionNode && <div className="net-guide-step-action">{step.actionNode}</div>}
              </div>
              <div className="net-guide-step-desc">{step.desc}</div>
            </div>
          </div>
        ))}
      </div>

      {content.tip && <div className="net-guide-tip">提示：{content.tip}</div>}
    </div>
  );
}
