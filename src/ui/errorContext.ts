import type { LogEntry, LogLevel, PackageJobSummary } from '../shared/types';

export interface PendingContextItem {
  id: string;
  label: string;
  contextText: string;
  promptText: string;
}

export interface PackageErrorSummary {
  errorCount: number;
  warnCount: number;
  categories: string[];
  primaryError: string;
  snippet: string;
  contextItem: PendingContextItem | null;
}

const LEVEL_TAGS: Record<LogLevel, string> = {
  info: '[Info]',
  warn: '[Warn]',
  error: '[Error]',
  command: '[Cmd]',
  system: '[Sys]',
};

const ERROR_CATEGORY_RULES: Array<{ label: string; pattern: RegExp }> = [
  { label: 'import 符号冲突', pattern: /is imported from both/i },
  {
    label: 'Dart / Flutter 编译错误',
    pattern:
      /\.dart:\d+:\d+:\s*Error:|Target kernel_snapshot_program failed|\b(undefined name|isn't defined|can't be assigned)\b/i,
  },
  {
    label: 'Gradle / Android 构建失败',
    pattern:
      /Execution failed for task|BUILD FAILED|Gradle task .* failed|\b(Duplicate class|Could not resolve|Could not find|Manifest merger failed|cannot find symbol|unresolved reference)\b|^\s*e:\s+/im,
  },
  {
    label: 'iOS / Xcode 构建或签名失败',
    pattern:
      /\*\*\s*(ARCHIVE|BUILD)\s+FAILED\s*\*|\b(No signing certificate|Provisioning profile|CocoaPods|xcodebuild)\b|ld:\s*symbol\(s\) not found|^\[!\]\s+/im,
  },
  {
    label: '前端 / TypeScript 构建失败',
    pattern: /\berror\s+TS\d+:|\b(RollupError|Module not found|ERR_PNPM_|npm ERR!|ELIFECYCLE)\b/i,
  },
  {
    label: '脚本或环境异常',
    pattern: /\b(command not found|permission denied|no such file or directory|exited with code)\b|错误[:：]|失败[:：]/i,
  },
];

const GRADLE_BOILERPLATE_RE =
  /^\s*(\*\s*Try:|>\s*Run with --|>\s*Get more help at https:\/\/help\.gradle\.org)/i;
const SPECIFIC_ERROR_RE =
  /(\.dart:\d+:\d+:\s*Error:|is imported from both|error\s+TS\d+:|^\s*e:\s+|Execution failed for task|Could not resolve|Duplicate class|No signing certificate|Provisioning profile|ld:\s*symbol\(s\) not found|SyntaxError:|TypeError:|ReferenceError:|Module not found)/i;
const CARET_LINE_RE = /^\s*[\^~]+\s*$/;
const BACKWARD_HEADER_RE = /(\*\s*What went wrong:|In file included|While compiling|At\s+\S+:)/i;
const CONTINUATION_LINE_RE = /^(\s+|>\s*|#\d+\s+|at\s+|\*\s*Where:|Caused by:)/i;
const NON_CONTINUATION_RE = /^(Running|Built|Installing|Launching|Resolving|Downloading|✓)\b/i;

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function formatLogLine(entry: LogEntry): string {
  return `[${formatShortTime(entry.ts)}] ${LEVEL_TAGS[entry.level]} ${entry.text}`;
}

export function detectPackageErrorCategories(text: string): string[] {
  const matched: string[] = [];
  for (const rule of ERROR_CATEGORY_RULES) {
    if (rule.pattern.test(text) && !matched.includes(rule.label)) {
      matched.push(rule.label);
    }
  }
  return matched.length > 0 ? matched.slice(0, 3) : ['打包构建错误'];
}

function truncateKeepHeadAndTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.68);
  const tailChars = Math.max(400, maxChars - headChars - 40);
  return `${text.slice(0, headChars).trimEnd()}\n...（中间省略部分日志）...\n${text.slice(-tailChars).trimStart()}`;
}

function collectErrorWindowRange(
  logs: LogEntry[],
  index: number,
  maxForward: number,
): { start: number; end: number } {
  const target = logs[index];
  let start = index;
  let end = index;

  // Optionally include 1 closely coupled header line right above (e.g. `* What went wrong:`)
  if (index > 0) {
    const prev = logs[index - 1];
    const prevPrev = index > 1 ? logs[index - 2] : undefined;
    const isPrevFromEarlierError =
      CARET_LINE_RE.test(prev.text) ||
      prev.level === 'error' ||
      prevPrev?.level === 'error';
    if (
      !isPrevFromEarlierError &&
      prev.level !== 'command' &&
      prev.level !== 'system' &&
      Math.abs(target.ts - prev.ts) <= 2500 &&
      BACKWARD_HEADER_RE.test(prev.text)
    ) {
      start = index - 1;
    }
  }

  // Include closely following code snippet / caret / stacktrace / process exit detail
  const upper = Math.min(logs.length - 1, index + maxForward);
  for (let i = index + 1; i <= upper; i++) {
    const cur = logs[i];
    if (cur.level === 'error' || cur.level === 'command' || cur.level === 'system') break;
    if (GRADLE_BOILERPLATE_RE.test(cur.text)) break;
    if (NON_CONTINUATION_RE.test(cur.text)) break;

    const dt = Math.abs(cur.ts - logs[end].ts);
    const looksLikeContinuation =
      CARET_LINE_RE.test(cur.text) ||
      CONTINUATION_LINE_RE.test(cur.text) ||
      dt <= 2500;
    if (!looksLikeContinuation) break;
    end = i;
  }

  return { start, end };
}

export function extractSingleErrorContext(
  logs: LogEntry[],
  index: number,
): { snippet: string; lineCount: number } {
  if (index < 0 || index >= logs.length) return { snippet: '', lineCount: 0 };
  const { start, end } = collectErrorWindowRange(logs, index, 8);
  const slice = logs.slice(start, end + 1);
  return {
    snippet: slice.map(formatLogLine).join('\n'),
    lineCount: slice.length,
  };
}

function buildPackageMetaLines(job: PackageJobSummary, categories: string[]): string[] {
  const lines = [
    `- 项目：${job.label} (${job.kind})`,
    `- 路径：${job.targetPath}`,
    `- 构建：${job.format} · 版本 ${job.version}${job.env ? ` · 环境 ${job.env}` : ''}${job.flavor ? ` · Flavor ${job.flavor}` : ''}`,
  ];
  if (job.channels?.length) {
    lines.push(`- 渠道：${job.channels.join(', ')}`);
  }
  lines.push(`- 状态：${job.currentStep}`);
  if (categories.length > 0) {
    lines.push(`- 常见错误类型：${categories.join(' / ')}`);
  }
  return lines;
}

export function buildSinglePackageErrorItem(
  logs: LogEntry[],
  index: number,
  job: PackageJobSummary,
): PendingContextItem {
  const entry = logs[index];
  const { snippet } = extractSingleErrorContext(logs, index);
  const categories = detectPackageErrorCategories(snippet || entry?.text || '');
  const meta = buildPackageMetaLines(job, categories).join('\n');
  const trimmedHead = (entry?.text || '打包报错').replace(/\s+/g, ' ').trim();
  const shortPreview = trimmedHead.length > 44 ? `${trimmedHead.slice(0, 44)}…` : trimmedHead;
  const clamped = truncateKeepHeadAndTail(snippet, 3000);

  return {
    id: `pkg:${job.id}:row:${entry?.seq ?? index}`,
    label: shortPreview,
    contextText: [
      `### Flunner 打包单条报错（${job.label} @ ${job.version}）`,
      meta,
      '',
      '```text',
      clamped,
      '```',
    ].join('\n'),
    promptText: [
      `我在 Flunner 打包「${job.label}」时遇到以下报错，请帮我定位根因并给出修复方案：`,
      meta,
      '',
      '```text',
      clamped,
      '```',
    ].join('\n'),
  };
}

export function summarizePackageErrors(
  logs: LogEntry[],
  job?: PackageJobSummary,
): PackageErrorSummary {
  const errorIndices: number[] = [];
  let warnCount = 0;

  for (let i = 0; i < logs.length; i++) {
    if (logs[i].level === 'error') errorIndices.push(i);
    else if (logs[i].level === 'warn') warnCount++;
  }

  const errorCount = errorIndices.length;
  if (!job || (logs.length === 0 && !job.lastError)) {
    return {
      errorCount,
      warnCount,
      categories: [],
      primaryError: job?.lastError || '',
      snippet: '',
      contextItem: null,
    };
  }

  const errorTexts = errorIndices.map((idx) => logs[idx].text);
  const combinedForDetect = [...errorTexts, job.lastError || ''].filter(Boolean).join('\n');
  const categories =
    errorCount > 0 || job.status === 'failed'
      ? detectPackageErrorCategories(combinedForDetect)
      : [];

  const primaryError =
    errorTexts.find((t) => SPECIFIC_ERROR_RE.test(t)) ||
    errorTexts[0] ||
    job.lastError ||
    logs[logs.length - 1]?.text ||
    '';

  let snippet = '';
  if (errorIndices.length > 0) {
    // Include the last command before the first error for full reproducibility
    let cmdPrefix: LogEntry | undefined;
    for (let i = errorIndices[0] - 1; i >= 0; i--) {
      if (logs[i].level === 'command') {
        cmdPrefix = logs[i];
        break;
      }
    }

    // Merge nearby error + context windows so overlapping lines are never duplicated
    const ranges: Array<{ start: number; end: number }> = [];
    for (const idx of errorIndices) {
      const nextRange = collectErrorWindowRange(logs, idx, 4);
      const last = ranges[ranges.length - 1];
      if (last && nextRange.start <= last.end + 1) {
        last.end = Math.max(last.end, nextRange.end);
      } else {
        ranges.push(nextRange);
      }
    }

    const blocks: string[] = [];
    if (cmdPrefix) {
      blocks.push(formatLogLine(cmdPrefix));
    }
    for (const r of ranges) {
      const lines = logs
        .slice(r.start, r.end + 1)
        .filter((l) => !GRADLE_BOILERPLATE_RE.test(l.text))
        .map(formatLogLine);
      if (lines.length > 0) blocks.push(lines.join('\n'));
    }
    snippet = truncateKeepHeadAndTail(blocks.join('\n...\n'), 6500);
  } else {
    const tailLogs = logs
      .filter((l) => l.level === 'warn' || l.level === 'command' || l.level === 'system')
      .slice(-30);
    const fallback = (tailLogs.length > 0 ? tailLogs : logs.slice(-40)).map(formatLogLine).join('\n');
    snippet = truncateKeepHeadAndTail(fallback || job.lastError || '', 6500);
  }

  const meta = buildPackageMetaLines(job, categories).join('\n');
  const tagText = categories[0] ? ` · ${categories[0]}` : '';
  const summaryLabel = `打包报错 · ${job.label} (${job.version})${tagText}`;

  const contextItem: PendingContextItem = {
    id: `pkg:${job.id}:summary`,
    label: summaryLabel,
    contextText: [
      `### Flunner 打包错误汇总（${job.label} @ ${job.version}，共 ${Math.max(errorCount, job.status === 'failed' ? 1 : 0)} 条错误）`,
      meta,
      '',
      '```text',
      snippet,
      '```',
    ].join('\n'),
    promptText: [
      `我在 Flunner 打包「${job.label}」(${job.version}) 时遇到构建错误，请帮我定位根因并给出修复方案：`,
      meta,
      '',
      '```text',
      snippet,
      '```',
    ].join('\n'),
  };

  return {
    errorCount,
    warnCount,
    categories,
    primaryError,
    snippet,
    contextItem,
  };
}

export function formatCombinedModelContext(items: PendingContextItem[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0].contextText;
  return [
    `Flunner 已附加 ${items.length} 条错误/日志上下文：`,
    '',
    ...items.map((item, idx) => `#### [${idx + 1}/${items.length}] ${item.label}\n${item.contextText}`),
  ].join('\n\n---\n\n');
}
