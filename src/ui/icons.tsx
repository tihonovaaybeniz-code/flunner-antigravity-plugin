import React from 'react';
import type { ProjectKind } from '../shared/types';

interface IconProps {
  size?: number;
  className?: string;
}

export function IconFlunnerLogo({ size = 18 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="flunnerGradA" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#2563EB" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="20" height="20" rx="5.5" fill="url(#flunnerGradA)" fillOpacity="0.16" stroke="url(#flunnerGradA)" strokeWidth="1.5" />
      <path d="M13.5 6L7.5 12L9.8 14.3L18 6H13.5Z" fill="#38BDF8" />
      <path d="M13.5 12.2L10.3 15.4L13.5 18.6H18L14.8 15.4L18 12.2H13.5Z" fill="#60A5FA" />
    </svg>
  );
}

export function IconPlatform({ kind, size = 12 }: { kind: ProjectKind; size?: number }) {
  if (kind === 'flutter') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M9.6 1.5L3.1 8L5.1 10L13.6 1.5H9.6Z" fill="currentColor" />
        <path d="M9.6 7.7L6.1 11.2L9.6 14.7H13.6L10.1 11.2L13.6 7.7H9.6Z" fill="currentColor" fillOpacity="0.78" />
      </svg>
    );
  }
  if (kind === 'web') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6" />
        <path d="M2.2 8h11.6M8 2a9.2 9.2 0 0 1 2.4 6A9.2 9.2 0 0 1 8 14a9.2 9.2 0 0 1-2.4-6A9.2 9.2 0 0 1 8 2z" />
      </svg>
    );
  }
  if (kind === 'android') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.5 9.5A4.5 4.5 0 0 1 12.5 9.5V12.5H3.5V9.5Z" />
        <path d="M5.5 5.6L4.2 3.4M10.5 5.6L11.8 3.4" />
        <circle cx="6.2" cy="8.3" r="0.65" fill="currentColor" stroke="none" />
        <circle cx="9.8" cy="8.3" r="0.65" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4.2" y="1.8" width="7.6" height="12.4" rx="1.8" />
      <path d="M7 12h2" />
    </svg>
  );
}

export function IconSearch({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="7.2" cy="7.2" r="4.8" />
      <path d="M11 11l3 3" />
    </svg>
  );
}

export function IconRefresh({ size = 13, className }: IconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.73" />
      <path d="M13.5 2.7v2.8h-2.8" />
    </svg>
  );
}

export function IconCollapseAll({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5h10M3 8h10M3 11.5h6.5" />
    </svg>
  );
}

export function IconChevronRight({ size = 12, className }: IconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5L10.5 8L6 12.5" />
    </svg>
  );
}

export function IconFolder({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3.1l1.4 1.5h5.1A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" />
    </svg>
  );
}

export function IconPlus({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

export function IconPlay({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M4.2 3.1a.9.9 0 0 1 1.36-.77l7.5 4.9a.9.9 0 0 1 0 1.54l-7.5 4.9A.9.9 0 0 1 4.2 12.9V3.1Z" />
    </svg>
  );
}

export function IconZap({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M9.1 1.6L3.4 8.9h4.1l-.9 5.5 6-7.5H8.5l.6-5.3Z" />
    </svg>
  );
}

export function IconRotateCw({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.2 8a5.2 5.2 0 1 1-1.2-3.35" />
      <path d="M13.2 2.8v2.5h-2.5" />
    </svg>
  );
}

export function IconRerun({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 6.8A5 5 0 0 1 12.5 5" />
      <path d="M12.8 2.8V5.3H10.3" />
      <path d="M12.8 9.2A5 5 0 0 1 3.5 11" />
      <path d="M3.2 13.2v-2.5h2.5" />
    </svg>
  );
}

export function IconStop({ size = 11 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="2.2" />
    </svg>
  );
}

export function IconSparkles({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 2.2l1.1 3.3L11.4 6.6 8.1 7.7 7 11 5.9 7.7 2.6 6.6l3.3-1.1L7 2.2Z" />
      <path d="M12.2 9.8l.55 1.65 1.65.55-1.65.55-.55 1.65-.55-1.65-1.65-.55 1.65-.55.55-1.65Z" />
    </svg>
  );
}

export function IconPaperclip({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11.6 7.1l-4.9 4.9a2.6 2.6 0 0 1-3.7-3.7l5.3-5.3a1.75 1.75 0 0 1 2.5 2.5L5.5 10.8a.85.85 0 0 1-1.2-1.2l4.5-4.5" />
    </svg>
  );
}

export function IconGitBranch({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5.5" r="1.5" />
      <path d="M4.5 5v6M11.5 7c0 2.5-7 2-7 4" />
    </svg>
  );
}

export function IconWorktree({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12.5L12.5 3" />
      <path d="M9.5 3h3v3" />
      <path d="M3 5.5l2.5 2.5" />
      <path d="M10.5 10.5L12.5 12.5" />
      <path d="M9.8 12.5h2.7V9.8" />
    </svg>
  );
}

export function IconGitCommit({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.6" />
      <path d="M1.8 8h3.6M10.6 8h3.6" />
    </svg>
  );
}

export function IconHistory({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.6 8a5.4 5.4 0 1 0 1.45-3.68" />
      <path d="M2.6 2.9v2.7h2.7" />
      <path d="M8 5.2V8l2.1 1.3" />
    </svg>
  );
}

export function IconArrowUp({ size = 11 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12.6V3.4M4.4 6.8L8 3.2l3.6 3.6" />
    </svg>
  );
}

export function IconArrowDown({ size = 11 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3.4v9.2M4.4 9.2L8 12.8l3.6-3.6" />
    </svg>
  );
}

export function IconFileDiff({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2.2h5.2l3.3 3.3v8.3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M9 2.2v3.5h3.5" />
      <path d="M6.2 8.8h3.6M8 7v3.6M6.2 12h3.6" />
    </svg>
  );
}

export function IconSmartphone({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="1.8" width="8" height="12.4" rx="1.6" />
      <path d="M7.2 11.9h1.6" />
    </svg>
  );
}

export function IconCopy({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
    </svg>
  );
}

export function IconTrash({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.8 4.4h10.4M6.2 2.5h3.6M4.3 4.4l.6 8.3a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.6-8.3" />
    </svg>
  );
}

export function IconClock({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8V8l2.2 1.4" />
    </svg>
  );
}

export function IconExternalLink({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9v3.2a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 3.8 4H7" />
    </svg>
  );
}

export function IconTerminal({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5L6.5 8L3 11.5M8 11.5h5" />
    </svg>
  );
}

export function IconLayers({ size = 34 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <path d="M18 5L5 12L18 19L31 12L18 5Z" fill="#38BDF8" fillOpacity="0.22" stroke="#38BDF8" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M5 18L18 25L31 18" stroke="#60A5FA" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" strokeOpacity="0.85" />
      <path d="M5 24L18 31L31 24" stroke="#94A3B8" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" strokeOpacity="0.55" />
    </svg>
  );
}

export function IconX({ size = 11 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
    </svg>
  );
}

export function IconRadio({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="10.5" r="1.4" fill="currentColor" stroke="none" />
      <path d="M5.2 8.2a3.9 3.9 0 0 1 5.6 0M3 6a7 7 0 0 1 10 0" />
    </svg>
  );
}

export function IconLock({ size = 11 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.2" y="7.2" width="9.6" height="6.8" rx="1.6" />
      <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 5.2 0v2" />
    </svg>
  );
}

export function IconUnlock({ size = 11 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.2" y="7.2" width="9.6" height="6.8" rx="1.6" />
      <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 4.9-1.2" />
    </svg>
  );
}

export function IconKey({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="5.6" cy="8.2" r="3" />
      <path d="M8.3 8.2h5.2M11.6 8.2v2.2M13.5 8.2v1.6" />
    </svg>
  );
}

export function IconPackage({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 1.8L13.6 5v6L8 14.2 2.4 11V5L8 1.8Z" />
      <path d="M2.4 5L8 8.2 13.6 5M8 8.2v6" />
    </svg>
  );
}

export function IconShield({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 1.8l5 2v4.1c0 3-2.1 5.3-5 6.3-2.9-1-5-3.3-5-6.3V3.8l5-2Z" />
      <path d="M5.8 8.1l1.5 1.5 3-3" />
    </svg>
  );
}

export function IconDownload({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.4v7.4M5.2 7.2L8 10l2.8-2.8M2.8 12.6h10.4" />
    </svg>
  );
}

export function IconWrench({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.8 2.6a3.2 3.2 0 0 0-3.9 4.2L3.2 10.5a1.5 1.5 0 1 0 2.1 2.1l3.7-3.7a3.2 3.2 0 0 0 4.2-3.9l-1.8 1.8-1.8-.4-.4-1.8 1.6-2Z" />
    </svg>
  );
}

export function IconCode({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.4 4.5L2 8l3.4 3.5M10.6 4.5L14 8l-3.4 3.5M9.1 3L6.9 13" />
    </svg>
  );
}

export function IconMessagePlus({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 4.2A1.7 1.7 0 0 1 4.2 2.5h7.6a1.7 1.7 0 0 1 1.7 1.7v5.6a1.7 1.7 0 0 1-1.7 1.7H6.8l-3 2.3v-2.3H4.2a1.7 1.7 0 0 1-1.7-1.7V4.2Z" />
      <path d="M8 5v4M6 7h4" />
    </svg>
  );
}

export function IconCheck({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 8.4l3.1 3.1 6.5-6.8" />
    </svg>
  );
}

export function IconAlertTriangle({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.15 2.7a.98.98 0 0 1 1.7 0l5.45 9.45a.98.98 0 0 1-.85 1.47H2.55a.98.98 0 0 1-.85-1.47L7.15 2.7Z" />
      <path d="M8 6.1v3.2" />
      <circle cx="8" cy="11.4" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconHelp({ size = 12 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M6.2 6.2a1.85 1.85 0 0 1 3.55.65c0 1.2-1.75 1.5-1.75 2.5" />
      <circle cx="8" cy="11.6" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconApkBadge({ size = 28 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="28" height="28" rx="8" fill="#10B981" fillOpacity="0.14" stroke="#10B981" strokeOpacity="0.28" strokeWidth="1" />
      <path d="M11.5 15.2A4.5 4.5 0 0 1 20.5 15.2V18.2H11.5V15.2Z" fill="#10B981" />
      <path d="M13.6 11.4L12.3 9.2M18.4 11.4L19.7 9.2" stroke="#10B981" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="14.2" cy="14" r="0.7" fill="#FFFFFF" />
      <circle cx="17.8" cy="14" r="0.7" fill="#FFFFFF" />
      <text x="16" y="25.2" textAnchor="middle" fill="#10B981" fontSize="6.8" fontWeight="700" fontFamily="ui-monospace, monospace">APK</text>
    </svg>
  );
}
