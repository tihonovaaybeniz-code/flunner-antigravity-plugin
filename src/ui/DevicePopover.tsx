import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { DeviceInfo, SessionSummary } from '../shared/types';
import {
  IconCheck,
  IconChevronRight,
  IconRefresh,
  IconSmartphone,
} from './icons';

export interface DevicePopoverProps {
  devices: DeviceInfo[];
  selectedDeviceId: string;
  sessionByDeviceId?: Map<string, SessionSummary>;
  fallbackDeviceName?: string;
  refreshing: boolean;
  onOpen: () => void;
  onRefresh: () => void;
  onSelect: (deviceId: string) => void;
  onOpenDevicesTab: () => void;
}

function isDeviceOnline(device: DeviceInfo): boolean {
  return device.state === 'connected' || device.state === 'booted';
}

function isSessionLive(status?: SessionSummary['status']): boolean {
  return status === 'running' || status === 'starting' || status === 'reloading' || status === 'stopping';
}

function getSessionStatusLabel(status: SessionSummary['status']): string {
  switch (status) {
    case 'starting':
      return '启动中';
    case 'reloading':
      return '重载中';
    case 'stopping':
      return '停止中';
    default:
      return '运行中';
  }
}

function getDeviceStateLabel(state: DeviceInfo['state']): string {
  switch (state) {
    case 'connected':
      return '已连接';
    case 'booted':
      return '已启动';
    case 'shutdown':
      return '未启动';
    case 'avd':
      return 'AVD';
  }
}

export function DevicePopover({
  devices,
  selectedDeviceId,
  sessionByDeviceId,
  fallbackDeviceName,
  refreshing,
  onOpen,
  onRefresh,
  onSelect,
  onOpenDevicesTab,
}: DevicePopoverProps) {
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId),
    [devices, selectedDeviceId],
  );
  const effectiveSelected = selectedDevice || (!selectedDeviceId ? devices[0] : undefined);
  const hasMissingSelected = Boolean(selectedDeviceId && !selectedDevice);

  const { onlineDevices, offlineDevices } = useMemo(() => {
    const online: DeviceInfo[] = [];
    const offline: DeviceInfo[] = [];
    for (const d of devices) {
      const devSess = sessionByDeviceId?.get(d.id);
      if (isDeviceOnline(d) || (devSess && isSessionLive(devSess.status))) {
        online.push(d);
      } else {
        offline.push(d);
      }
    }
    return { onlineDevices: online, offlineDevices: offline };
  }, [devices, sessionByDeviceId]);

  useEffect(() => {
    if (!open) return;
    onOpen();
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleToggle = () => {
    if (!open && wrapRef.current && typeof window !== 'undefined') {
      const rect = wrapRef.current.getBoundingClientRect();
      const estimatedWidth = 324;
      setAlignRight(rect.left + estimatedWidth > window.innerWidth - 12 && rect.right >= estimatedWidth);
    }
    setOpen((v) => !v);
  };

  const renderDeviceRow = (d: DeviceInfo) => {
    const isSelected = d.id === selectedDeviceId;
    const online = isDeviceOnline(d);
    const devSess = sessionByDeviceId?.get(d.id);
    const devLive = Boolean(devSess && isSessionLive(devSess.status));
    const metaParts = [d.platform.toUpperCase()];
    if (d.sdk) metaParts.push(d.sdk);
    if (d.id && d.id !== d.name) metaParts.push(d.id);

    return (
      <div
        key={d.id}
        role="button"
        tabIndex={0}
        className={`wt-pop-item ${isSelected ? 'selected' : ''}`}
        onClick={() => {
          onSelect(d.id);
          setOpen(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect(d.id);
            setOpen(false);
          }
        }}
        title={`${d.name}${d.sdk ? ` (${d.sdk})` : ''}\n状态: ${getDeviceStateLabel(d.state)}\nID: ${d.id}`}
      >
        <span className={`git-row-lead ${isSelected ? 'active' : ''}`}>
          {isSelected ? (
            <IconCheck size={12} />
          ) : (
            <span className={`status-dot ${online || devLive ? 'running' : ''}`} />
          )}
        </span>

        <div className="wt-item-main">
          <div className="wt-item-top">
            <span className="wt-item-branch">{d.name}</span>
            <div className="wt-item-tags">
              {devLive && devSess && (
                <span className="wt-mini-tag running">
                  {getSessionStatusLabel(devSess.status)}
                </span>
              )}
              {(!devLive || !online) && (
                <span className={`wt-mini-tag ${online ? 'running' : ''}`}>
                  {getDeviceStateLabel(d.state)}
                </span>
              )}
            </div>
          </div>
          <span className="wt-item-path">{metaParts.join(' · ')}</span>
        </div>
      </div>
    );
  };

  const selectedSession = selectedDeviceId ? sessionByDeviceId?.get(selectedDeviceId) : undefined;
  const selectedIsLive = Boolean(selectedSession && isSessionLive(selectedSession.status));
  const triggerOnline = Boolean(
    selectedIsLive || (effectiveSelected && isDeviceOnline(effectiveSelected)),
  );
  const triggerLabel = effectiveSelected
    ? effectiveSelected.name
    : hasMissingSelected
      ? fallbackDeviceName || selectedDeviceId
      : '未检测到可用设备';

  const triggerTitle = effectiveSelected
    ? `聚焦设备: ${effectiveSelected.name}${effectiveSelected.sdk ? ` (${effectiveSelected.sdk})` : ''} · 点击同步刷新设备列表并切换`
    : '选择聚焦设备（点击同步刷新设备列表，切换未运行设备可直接并行或替换运行）';

  const hasBothGroups = onlineDevices.length > 0 && offlineDevices.length > 0;

  return (
    <div className="wt-pop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`wt-trigger device-trigger ${open ? 'open' : ''}`}
        onClick={handleToggle}
        title={triggerTitle}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <IconSmartphone size={12} />
        {(effectiveSelected || hasMissingSelected) && (
          <span className={`status-dot device-trigger-dot ${triggerOnline ? 'running' : ''}`} />
        )}
        <span className="wt-trigger-label">{triggerLabel}</span>
        <span className={`wt-caret ${open ? 'open' : ''}`}>
          <IconChevronRight size={10} />
        </span>
      </button>

      {open && (
        <div
          className={`wt-popover device-popover ${alignRight ? 'align-right' : ''}`}
          role="dialog"
          aria-label="选择运行设备"
        >
          <div className="wt-pop-head device-pop-head">
            <span className="device-pop-title">
              <span>运行设备</span>
              {refreshing ? (
                <span className="device-pop-syncing">刷新中...</span>
              ) : (
                <span className="wt-trigger-count">{devices.length}</span>
              )}
            </span>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 24, height: 24, flexShrink: 0 }}
              onClick={onRefresh}
              disabled={refreshing}
              title="完整重新扫描本机设备与模拟器"
            >
              <IconRefresh size={12} className={refreshing ? 'spin' : ''} />
            </button>
          </div>

          <div className="wt-pop-list">
            {hasMissingSelected && (
              <div
                role="button"
                tabIndex={0}
                className="wt-pop-item selected"
                onClick={() => {
                  onSelect(selectedDeviceId);
                  setOpen(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(selectedDeviceId);
                    setOpen(false);
                  }
                }}
              >
                <span className="git-row-lead active">
                  <IconCheck size={12} />
                </span>
                <div className="wt-item-main">
                  <div className="wt-item-top">
                    <span className="wt-item-branch">{fallbackDeviceName || selectedDeviceId}</span>
                    <div className="wt-item-tags">
                      {selectedIsLive && selectedSession ? (
                        <span className="wt-mini-tag running">
                          {getSessionStatusLabel(selectedSession.status)}
                        </span>
                      ) : (
                        <span className="wt-mini-tag stale">已离线</span>
                      )}
                    </div>
                  </div>
                  <span className="wt-item-path">{selectedDeviceId}</span>
                </div>
              </div>
            )}

            {devices.length === 0 && !hasMissingSelected ? (
              <div className="git-pop-empty">
                {refreshing
                  ? '正在扫描可用设备...'
                  : '未检测到可用设备，请连接设备或启动模拟器后重试'}
              </div>
            ) : (
              <>
                {hasBothGroups && (
                  <div className="git-pop-section-label">
                    在线设备与运行中模拟器 ({onlineDevices.length})
                  </div>
                )}
                {onlineDevices.map(renderDeviceRow)}

                {hasBothGroups && <div className="git-pop-divider" />}
                {hasBothGroups && (
                  <div className="git-pop-section-label">
                    未启动模拟器 / AVD ({offlineDevices.length})
                  </div>
                )}
                {offlineDevices.map(renderDeviceRow)}
              </>
            )}
          </div>

          <div className="git-pop-foot">
            <span className="device-pop-hint">
              {refreshing ? '正在同步最新设备列表...' : '展开下拉时自动刷新'}
            </span>
            <button
              type="button"
              className="git-foot-link"
              onClick={() => {
                setOpen(false);
                onOpenDevicesTab();
              }}
            >
              <IconSmartphone size={11} />
              <span>设备管理</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
