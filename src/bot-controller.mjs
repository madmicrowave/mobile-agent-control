import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { execSync, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expandUserPath } from './config.mjs';

const execFileAsync = promisify(execFile);
import {
  snapshotWorkspaceRepos,
  detectRepoChangesSinceSnapshot,
  validateGitBranchName,
  checkWorkspaceBranchAcrossRepos,
  ensureWorkspaceReposOnConfiguredBranch,
  syncWorkspaceDeployBranches,
  isCustomNonDefaultBranch,
  buildWorkspaceComposerBranchPromptContext,
  syncWorkspaceComposerBranchRequirements,
  buildAutoCommitMessage,
  pushRepoCommit,
  commitAndPushRepoChanges,
  collectAgentCommitsAndPush,
  discardUncommittedTurnChanges,
  revertAndPushTurnCommits,
  runGit
} from './git-manager.mjs';
import { JenkinsClient } from './jenkins-client.mjs';
import {
  DEFAULT_AGENT_MODEL_FAMILIES,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_MODEL_ID,
  DEFAULT_AGY_MODEL_LEVEL,
  GEMINI_MODEL_FAMILIES,
  VALID_MODEL_LEVELS,
  catalogToModelFamilies,
  discoverAgyModelCatalog,
  isMissingTrajectoryError,
  isFatalAgentResponseError,
  isAgyTimeoutError,
  normalizeAgyTimeout,
  DEFAULT_AGY_TIMEOUT,
  modelFamiliesToCatalog,
  resolveEffectiveModelAndLevel,
  resolveDefaultAgyBin,
  runAgyTurn
} from './agy-runner.mjs';
import {
  runUnifiedAgentTurn,
  isExecutableFile,
  resolveDefaultAiderBin,
  resolveDefaultCodexBin,
  resolveDefaultCloudCodeBin
} from './agent-runner.mjs';
import {
  cleanUserPromptText,
  readTranscriptMessages,
  getLatestConversationMessages,
  discoverRecentWorkspaceConversations,
  findLatestDesktopSession,
  isDesktopSessionActive
} from './transcript-reader.mjs';
import { escapeHtml, markdownToTelegramHtml } from './telegram-api.mjs';

export const REPLY_BTN_SWITCH_WORKSPACE = '🔀 Workspace';
export const REPLY_BTN_SWITCH_IDE = REPLY_BTN_SWITCH_WORKSPACE;
const LEGACY_REPLY_BTN_SWITCH_WORKSPACE = '🔀 Switch Workspace';
const LEGACY_REPLY_BTN_SWITCH_IDE = '🔀 Switch IDE';
export const REPLY_BTN_LATEST_MSGS = '📜 Latest Messages';
export const REPLY_BTN_NEW_CHAT = '🆕 New Chat';
export const REPLY_BTN_SETTINGS = '⚙️ Settings';
const LEGACY_REPLY_BTN_SETTINGS = '➕ Register / Settings';

export const FIXED_HISTORY_COUNT = 20;
export const MAX_FILES_PER_TURN = 10;
export const BIG_MESSAGE_SPLIT_THRESHOLD = 3800;

export function formatResetDuration(resetTime, now = Date.now()) {
  if (!resetTime) return '0m';
  const diffMs = new Date(resetTime).getTime() - now;
  if (diffMs <= 0) return '0m';

  if (diffMs >= 24 * 3600 * 1000) {
    const totalDays = Math.max(1, Math.round(diffMs / (24 * 3600 * 1000)));
    return `${totalDays}d`;
  }
  if (diffMs >= 60 * 60 * 1000) {
    const totalHours = Math.max(1, Math.round(diffMs / (3600 * 1000)));
    return `${totalHours}H`;
  }
  const totalMins = Math.max(1, Math.round(diffMs / (60 * 1000)));
  return `${totalMins}m`;
}

function fetchTokenFromHub(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        const m = data.match(/"csrfToken":"([^"]+)"/);
        resolve(m ? m[1] : null);
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(null);
    });
  });
}

function fetchQuotaFromHub(port, token) {
  return new Promise((resolve) => {
    const postData = '{}';
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token,
          'x-codeium-csrf-token': token,
          'Content-Length': Buffer.byteLength(postData)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(null);
    });
    req.write(postData);
    req.end();
  });
}

export const MAIN_REPLY_KEYBOARD = {
  keyboard: [[{ text: REPLY_BTN_SWITCH_WORKSPACE }, { text: REPLY_BTN_SETTINGS }]],
  resize_keyboard: true,
  is_persistent: true
};

function phaseIcon(phase) {
  switch (phase) {
    case 'IDLE':
    case 'SELECT_CHAT':
      return '🟢';
    case 'RUNNING_AGENT':
    case 'RUNNING_JENKINS':
    case 'RUNNING_PROD_JENKINS':
    case 'RUNNING_REVERT_JENKINS':
      return '🟠';
    default:
      return '🟣';
  }
}

function truncateText(str, maxChars = 600) {
  const s = String(str || '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

export function shortJenkinsJobLabel(jobPath) {
  const leaf = String(jobPath || '').split('/').pop() || String(jobPath || '');
  const stripped = leaf.replace(/^[a-z0-9.-]+\.[a-z]{2,}-/i, '');
  return stripped.length > 26 ? stripped.slice(-26) : stripped;
}

export function formatWorkspaceHashtag(wsOrSlug) {
  if (!wsOrSlug) return '';
  const raw =
    typeof wsOrSlug === 'string'
      ? wsOrSlug
      : String(wsOrSlug.slug || wsOrSlug.id || wsOrSlug.label || wsOrSlug.name || '');
  const tag = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return tag ? `#${tag}` : '';
}

function escapeRegexChars(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function appendWorkspaceHashtag(text, wsOrSlug) {
  const body = String(text ?? '').replace(/\s+$/, '');
  const hashtag = formatWorkspaceHashtag(wsOrSlug);
  if (!hashtag) return body || String(text ?? '');
  if (!body) return hashtag;

  const existingTagRegex = new RegExp(
    `(?:^|[\\s>])${escapeRegexChars(hashtag)}(?=$|[\\s.,;:!?()\\[\\]<])`
  );
  if (existingTagRegex.test(body)) {
    return body;
  }

  const labelCandidates = [];
  if (wsOrSlug && typeof wsOrSlug === 'object') {
    for (const candidate of [wsOrSlug.label, wsOrSlug.name]) {
      const trimmed = String(candidate || '').trim();
      if (trimmed) labelCandidates.push(trimmed);
    }
  }

  for (const label of labelCandidates) {
    const escapedLabel = escapeHtml(label);
    const labelTokenRegex = new RegExp(
      `<b>([^<\\n]*?(?<![A-Za-z0-9_])${escapeRegexChars(escapedLabel)}(?![A-Za-z0-9_])[^<\\n]*?)<\\/b>`
    );
    if (labelTokenRegex.test(body)) {
      return body.replace(labelTokenRegex, `<b>$1</b> ${hashtag}`);
    }
  }

  return `${body}\n\n${hashtag}`;
}

export function formatAgentErrorForTelegram(rawMessage) {
  const raw = String(rawMessage ?? '').trim();
  if (!raw) return 'Unknown agent error.';

  let agyMeta = null;
  const inlineAgyMatch = raw.match(/AGY_ERROR:\s*(\{[^\r\n]*\})/i);
  if (inlineAgyMatch) {
    try {
      agyMeta = JSON.parse(inlineAgyMatch[1]);
    } catch {}
  }

  let cleaned = raw
    .replace(/^[ \t]*AGY_ERROR:\s*\{[^\r\n]*\}[ \t]*$/gim, '')
    .replace(/\s*AGY_ERROR:\s*\{[^\r\n]*\}/gi, '')
    .trim();

  let prev = null;
  while (cleaned && cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned
      .replace(/^Agent finished with status\s+[A-Z0-9_-]+:\s*/i, '')
      .replace(/^agy exited with error:\s*/i, '')
      .replace(/^error:\s*/i, '')
      .trim();
  }

  if (!cleaned && agyMeta && typeof agyMeta === 'object') {
    cleaned = String(
      agyMeta.short_error ||
        agyMeta.message ||
        agyMeta.error ||
        [agyMeta.status, agyMeta.error_code ? `(code ${agyMeta.error_code})` : '']
          .filter(Boolean)
          .join(' ') ||
        ''
    ).trim();
  }

  return cleaned || raw;
}

export function parseMacAppControlIntent(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === '/restart' || lower === '/restart_app' || lower === '/restartmac') {
    return 'restart_app';
  }
  if (lower === '/update' || lower === '/update_app' || lower === '/updatemac') {
    return 'update_app';
  }
  const normalized = lower.replace(/[.!?]+$/g, '').replace(/\s+/g, ' ').trim();
  if (/^(?:restart|reboot)\s+(?:mac\.?app|ai\s*mac|app)$/.test(normalized)) {
    return 'restart_app';
  }
  if (/^(?:update\s+(?:mac\.?app|ai\s*mac|app)|check\s+(?:for\s+)?updates?)$/.test(normalized)) {
    return 'update_app';
  }
  return null;
}

function stripAnsiCodes(text) {
  return String(text || '').replace(/\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*\x07)/g, '');
}

const SHORT_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function compressHistoryText(rawText, maxLen = 140) {
  let text = cleanUserPromptText(String(rawText || ''));
  text = text
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function splitPromptAndFollowups(rawPrompt) {
  const cleaned = cleanUserPromptText(String(rawPrompt || ''));
  const parts = cleaned
    .split(/\n\s*(?=\[(?:Follow-up\s+Fix|Fix(?:\s*#\d+)?)\b)/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    return { main: cleaned, fixCount: 0, followups: [] };
  }
  return {
    main: parts[0],
    fixCount: parts.length - 1,
    followups: parts.slice(1)
  };
}

function formatHistoryDateShort(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const mon = SHORT_MONTH_NAMES[d.getMonth()] || '';
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mon} ${day}, ${hh}:${mm}`;
}

function formatHistoryDurationShort(startIso, endIso) {
  if (!startIso || !endIso) return '';
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(ms) || ms < 1000) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatHistoryOutcomeBadge(outcome) {
  const upper = String(outcome || '').toUpperCase();
  if (upper === 'CONFIRMED_PROD_DEPLOYED') return '✅ Prod';
  if (upper === 'CONFIRMED_SKIPPED_PROD') return '✅ Staging';
  if (upper === 'CONFIRMED' || upper === 'DEPLOYED_IN_PARALLEL') return '✅ Success';
  if (upper === 'NO_CHANGES') return '⏭ No Changes';
  if (upper.includes('REVERT')) return '↩️ Reverted';
  if (upper.includes('DISCARD')) return '🗑 Discarded';
  if (upper.includes('FAIL') || upper.includes('ERR')) return '❌ Failed';
  if (upper === 'ACTIVE' || upper === 'WORKING') return '⏳ Active';
  if (upper === 'CHAT') return '💬 Chat';
  return `✅ ${upper ? upper.charAt(0) + upper.slice(1).toLowerCase() : 'Done'}`;
}

function normalizePromptCompareKey(text) {
  return cleanUserPromptText(String(text || ''))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function groupRawMessagesIntoTurns(rawMsgs = []) {
  const turns = [];
  let pendingUser = null;

  for (const m of rawMsgs) {
    if (!m || !m.text) continue;
    if (m.role === 'user') {
      if (pendingUser) {
        turns.push({
          kind: 'chat',
          prompt: pendingUser.text,
          agentResponse: '',
          createdAt: pendingUser.createdAt || pendingUser.at || null,
          finishedAt: pendingUser.createdAt || pendingUser.at || null,
          outcome: 'CHAT'
        });
      }
      pendingUser = m;
    } else if (m.role === 'assistant') {
      if (pendingUser) {
        turns.push({
          kind: 'chat',
          prompt: pendingUser.text,
          agentResponse: m.text,
          createdAt: pendingUser.createdAt || pendingUser.at || m.createdAt || m.at || null,
          finishedAt: m.createdAt || m.at || pendingUser.createdAt || pendingUser.at || null,
          outcome: 'CHAT'
        });
        pendingUser = null;
      } else {
        turns.push({
          kind: 'chat',
          prompt: '',
          agentResponse: m.text,
          createdAt: m.createdAt || m.at || null,
          finishedAt: m.createdAt || m.at || null,
          outcome: 'CHAT'
        });
      }
    }
  }

  if (pendingUser) {
    turns.push({
      kind: 'chat',
      prompt: pendingUser.text,
      agentResponse: '',
      createdAt: pendingUser.createdAt || pendingUser.at || null,
      finishedAt: pendingUser.createdAt || pendingUser.at || null,
      outcome: 'CHAT'
    });
  }

  return turns;
}

function formatCommitSummaryLineHtml(c) {
  if (!c) return '';
  const sha = c.shortSha || (c.commitSha ? String(c.commitSha).slice(0, 7) : '');
  const repo = c.repoName ? String(c.repoName).trim() : '';
  const branch = c.branch ? String(c.branch).trim() : '';
  const fileCount = Array.isArray(c.changedFiles) ? c.changedFiles.length : 0;
  const metaParts = [];
  if (repo) metaParts.push(`<code>${escapeHtml(repo)}</code>`);
  if (branch) metaParts.push(`<code>${escapeHtml(branch)}</code>`);
  if (fileCount > 0) metaParts.push(`${fileCount} ${fileCount === 1 ? 'file' : 'files'}`);
  const metaStr = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : '';
  const msg = compressHistoryText(c.commitMessage || '', 60);
  const shaTag = sha ? `<code>${escapeHtml(sha)}</code>` : '';
  const head = [shaTag, metaStr.trim()].filter(Boolean).join(' ');
  return `${head}${msg ? ` — <i>${escapeHtml(msg)}</i>` : ''}`;
}

export function formatCompressedHistoryEntryHtml(entry, idxNum) {
  const badge = formatHistoryOutcomeBadge(entry.outcome);
  const dateLabel = formatHistoryDateShort(entry.finishedAt || entry.createdAt);
  const durLabel = formatHistoryDurationShort(entry.createdAt, entry.finishedAt);
  const userLabel = entry.user && entry.user !== 'User' ? String(entry.user).trim() : '';

  const headerParts = [`<b>${idxNum}.</b> ${badge}`];
  if (dateLabel) headerParts.push(`<code>${escapeHtml(dateLabel)}</code>`);
  if (userLabel) headerParts.push(`<i>${escapeHtml(userLabel)}</i>`);
  if (durLabel) headerParts.push(`<code>${escapeHtml(durLabel)}</code>`);

  const lines = [headerParts.join(' · ')];

  const { main, fixCount } = splitPromptAndFollowups(entry.prompt || '');
  const promptCompact = compressHistoryText(main, 120);
  if (promptCompact) {
    const fixTag = fixCount > 0 ? ` <i>(+${fixCount} fix)</i>` : '';
    const promptPrefix = entry.kind === 'chat' ? '👤' : '💬';
    lines.push(`${promptPrefix} ${escapeHtml(promptCompact)}${fixTag}`);
  }

  const replyCompact = compressHistoryText(entry.agentResponse || '', 130);
  if (replyCompact) {
    lines.push(`🤖 ${escapeHtml(replyCompact)}`);
  }

  const commits = Array.isArray(entry.commits) ? entry.commits.filter(Boolean) : [];
  const revertCommits = Array.isArray(entry.revertCommits) ? entry.revertCommits.filter(Boolean) : [];
  const files = Array.isArray(entry.files)
    ? entry.files.filter(Boolean)
    : Array.isArray(entry.changedFiles)
      ? entry.changedFiles.filter(Boolean)
      : [];

  if (commits.length > 0) {
    const shown = commits.slice(0, 2).map(formatCommitSummaryLineHtml).filter(Boolean);
    const extra = commits.length > 2 ? ` <i>(+${commits.length - 2} more)</i>` : '';
    lines.push(`📦 ${shown.join('; ')}${extra}`);
  } else if (files.length > 0) {
    const topNames = files.slice(0, 3).map((f) => `<code>${escapeHtml(path.basename(f))}</code>`);
    const extraFiles = files.length > 3 ? ` +${files.length - 3} more` : '';
    lines.push(`📁 ${topNames.join(', ')}${extraFiles}`);
  }

  if (revertCommits.length > 0) {
    const revStr = revertCommits.slice(0, 2).map(formatCommitSummaryLineHtml).filter(Boolean).join('; ');
    if (revStr) lines.push(`↩️ ${revStr}`);
  }

  const attachments = Array.isArray(entry.attachments) ? entry.attachments.filter(Boolean) : [];
  if (attachments.length > 0) {
    lines.push(`📎 ${attachments.length} ${attachments.length === 1 ? 'file' : 'files'} attached`);
  }

  return lines.join('\n');
}

export function buildWorkspaceHistoryChunks(wsLabel, total, entries, { maxLen = 3450 } = {}) {
  const renderedEntries = entries.map((e, i) => formatCompressedHistoryEntryHtml(e, i + 1));
  const sep = '\n\n';
  const baseTitle = `📜 <b>Message History — ${escapeHtml(wsLabel)} (Latest ${entries.length} of ${total})</b>\n\n`;

  const rawGroups = [];
  let currentGroup = [];
  let currentLen = baseTitle.length + 32;

  for (const block of renderedEntries) {
    const addLen = (currentGroup.length > 0 ? sep.length : 0) + block.length;
    if (currentGroup.length > 0 && currentLen + addLen > maxLen) {
      rawGroups.push(currentGroup);
      currentGroup = [block];
      currentLen = baseTitle.length + 32 + block.length;
    } else {
      currentGroup.push(block);
      currentLen += addLen;
    }
  }
  if (currentGroup.length > 0) {
    rawGroups.push(currentGroup);
  }

  if (rawGroups.length <= 1) {
    return [`${baseTitle}${rawGroups[0]?.join(sep) || ''}`];
  }

  return rawGroups.map((group, idx) => {
    const header =
      idx === 0
        ? `📜 <b>Message History — ${escapeHtml(wsLabel)} (Latest ${entries.length} of ${total} · Part 1/${rawGroups.length})</b>\n\n`
        : `📜 <b>Message History — ${escapeHtml(wsLabel)} (Part ${idx + 1}/${rawGroups.length})</b>\n\n`;
    return `${header}${group.join(sep)}`;
  });
}

export function buildWorkspaceHistoryDocumentMarkdown(wsLabel, total, entries) {
  const lines = [
    `# Message History — ${wsLabel}`,
    `Showing latest ${entries.length} of ${total} messages.`,
    ''
  ];

  entries.forEach((entry, i) => {
    const idx = i + 1;
    const badge = formatHistoryOutcomeBadge(entry.outcome);
    const when = entry.finishedAt || entry.createdAt || 'unknown';
    const dur = formatHistoryDurationShort(entry.createdAt, entry.finishedAt);
    lines.push(`## ${idx}. ${badge} — ${when}${entry.user ? ` (${entry.user})` : ''}${dur ? ` [${dur}]` : ''}`);
    lines.push('');

    if (entry.prompt) {
      lines.push('### Prompt');
      lines.push(cleanUserPromptText(entry.prompt));
      lines.push('');
    }

    if (entry.agentResponse) {
      lines.push('### Agent Response');
      lines.push(String(entry.agentResponse).trim());
      lines.push('');
    }

    const commits = Array.isArray(entry.commits) ? entry.commits.filter(Boolean) : [];
    if (commits.length > 0) {
      lines.push('### Commits');
      for (const c of commits) {
        const sha = c.commitSha || c.shortSha || '';
        const head = [c.repoName, c.branch, sha].filter(Boolean).join(' · ');
        lines.push(`- **${head}**${c.commitMessage ? `: ${c.commitMessage}` : ''}`);
        if (Array.isArray(c.changedFiles) && c.changedFiles.length > 0) {
          for (const f of c.changedFiles) {
            lines.push(`  - \`${f}\``);
          }
        }
      }
      lines.push('');
    }

    const revertCommits = Array.isArray(entry.revertCommits) ? entry.revertCommits.filter(Boolean) : [];
    if (revertCommits.length > 0) {
      lines.push('### Revert Commits');
      for (const c of revertCommits) {
        const sha = c.commitSha || c.shortSha || '';
        lines.push(`- **${[c.repoName, c.branch, sha].filter(Boolean).join(' · ')}**`);
      }
      lines.push('');
    }

    const files = Array.isArray(entry.files)
      ? entry.files.filter(Boolean)
      : Array.isArray(entry.changedFiles)
        ? entry.changedFiles.filter(Boolean)
        : [];
    if (files.length > 0 && commits.length === 0) {
      lines.push('### Changed Files');
      for (const f of files) {
        lines.push(`- \`${f}\``);
      }
      lines.push('');
    }

    const attachments = Array.isArray(entry.attachments) ? entry.attachments.filter(Boolean) : [];
    if (attachments.length > 0) {
      lines.push('### Attached Files');
      for (const a of attachments) {
        lines.push(`- ${a.originalName || a.fileName || a.path}`);
      }
      lines.push('');
    }
  });

  return lines.join('\n');
}

function runShellCommandDetachedStdin(command, { cwd, env, timeoutMs = 300_000, maxBuffer = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-c', command], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let timedOut = false;
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!finished) {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }, 2000);
    }, timeoutMs);

    const appendChunk = (arr, chunk) => {
      if (totalBytes >= maxBuffer) return;
      const slice = totalBytes + chunk.length > maxBuffer
        ? chunk.subarray(0, maxBuffer - totalBytes)
        : chunk;
      totalBytes += slice.length;
      arr.push(slice);
    };

    child.stdout?.on('data', (chunk) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk) => appendChunk(stderrChunks, chunk));

    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        code: null,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        errorMessage: err?.message || String(err)
      });
    });

    child.on('close', (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0 && !timedOut) {
        resolve({ ok: true, code: 0, timedOut: false, stdout, stderr, errorMessage: '' });
        return;
      }
      const reason = timedOut
        ? `Command timed out after ${Math.round(timeoutMs / 1000)}s`
        : signal
          ? `Command terminated by signal ${signal}`
          : `Command exited with code ${code ?? 'unknown'}`;
      resolve({ ok: false, code, timedOut, stdout, stderr, errorMessage: reason });
    });
  });
}

function readAppPackageVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const ver = String(parsed?.version || '').trim();
    if (ver) return ver;
  } catch {
    // Fallback if package.json cannot be read
  }
  return '3.3.0';
}

function formatCommitSummaryLine(c) {
  const base =
    c.noOrigin || !c.pushed
      ? `• <code>${escapeHtml(c.repoName)}</code> @ <code>${escapeHtml(c.shortSha)}</code> (local commit, no origin) (${c.changedFiles.length} file${c.changedFiles.length === 1 ? '' : 's'})`
      : `• <code>${escapeHtml(c.repoName)}</code> @ <code>${escapeHtml(c.shortSha)}</code> → <code>origin/${escapeHtml(c.branch)}</code> (${c.changedFiles.length} file${c.changedFiles.length === 1 ? '' : 's'})`;
  if (!c.releaseTag) return base;
  if (c.releaseTagPushed) {
    return `${base}\n  🏷 Release tag <code>${escapeHtml(c.releaseTag)}</code> → <code>origin</code>`;
  }
  if (c.releaseTagError) {
    return `${base}\n  ⚠️ Release tag <code>${escapeHtml(c.releaseTag)}</code> created locally (push failed: <code>${escapeHtml(c.releaseTagError)}</code>)`;
  }
  return `${base}\n  🏷 Release tag <code>${escapeHtml(c.releaseTag)}</code> (local tag)`;
}

export class BotController {
  constructor({
    configStore,
    telegram,
    agentRunner = runUnifiedAgentTurn,
    jenkinsFactory = (cfg) => new JenkinsClient(cfg),
    gitPush = true,
    nowProvider = () => new Date(),
    inputCoalesceMs = 1000,
    logger = null,
    onMacControlAction = null,
    agyModelsDiscoverer = null
  }) {
    this.configStore = configStore;
    this.telegram = telegram;
    this.agentRunner = agentRunner;
    this.jenkinsFactory = jenkinsFactory;
    this.gitPush = gitPush;
    this.nowProvider = nowProvider;
    this.inputCoalesceMs = inputCoalesceMs;
    this.logger = logger;
    this.onMacControlAction = onMacControlAction;
    this.agyModelsDiscoverer = agyModelsDiscoverer;

    /** @type {Map<string, { abortAgent?: () => void, abortJenkins?: AbortController }>} */
    this.runtime = new Map();

    /** @type {Map<string, number[]>} */
    this.passwordFailures = new Map();

    /** @type {Map<string, Array<{ conversationId: string, preview: string, messageCount: number }>>} */
    this.cachedRecentChatsByWs = new Map();

    /** @type {Map<string, object | null>} */
    this.cachedDesktopSessionByWs = new Map();

    /** @type {Map<string, object>} */
    this.pendingInputBatches = new Map();

    /** @type {Map<string, object>} */
    this.pendingQueueCandidates = new Map();

    /** @type {Map<string, { atMs: number, mediaGroupId: string | null }>} */
    this.lastGateNoticeByWs = new Map();

    /** @type {Map<string, Map<string, { chatId: number | string, messageId: number }>>} */
    this.activePromptMessagesByWs = new Map();

    /** @type {Map<string, { messageId: number, userId: string | number }>} */
    this.lastWorkspaceMenuByChat = new Map();

    /** @type {Map<string, { detailMessageId: number, parentMenuMessageId: number }>} */
    this.lastWorkspaceDetailByChat = new Map();

    /** @type {Map<string, { messageId: number, userId: string | number }>} */
    this.lastSettingsMenuByChat = new Map();

    /** @type {Map<string, string>} */
    this.settingsBackTargetByChatWs = new Map();

    /** @type {Map<string, { type: 'BRANCH' | 'HISTORY', wsId: string, userId: string | number, messageId: number | null }>} */
    this.pendingSettingsInputByChat = new Map();

    /** @type {Map<string, { pendingBranch?: string, quickBranches?: string[], suggestions?: string[], checkResult?: object }>} */
    this.cachedBranchCandidatesByChatWs = new Map();

    /** @type {Map<string, Promise<unknown>>} */
    this.menuDispatchLocks = new Map();

    /** @type {Set<Promise<unknown>>} */
    this.activePromises = new Set();

    /** @type {Set<string>} */
    this.localSuspendedUsers = new Set();

    /** @type {Map<string, number>} */
    this.lastAuthPromptMessageIdByChat = new Map();

    /** @type {Map<string, { runSessionId: string, promptedUnixSec: number, ignoredMediaGroupIds: Set<string> }>} */
    this.passwordPromptStateByChat = new Map();

    this.agyUsageSummaryProvider = null;
    this.agyQuotaCache = { timestamp: 0, data: null };
    this.isShuttingDown = false;
    this.queueActionDrainPromise = Promise.resolve();
    this.jenkinsJobSequence = 0;
    /** @type {Map<string, number>} */
    this.latestJenkinsJobTokenByJob = new Map();
  }

  prepareShutdown() {
    this.isShuttingDown = true;
  }

  #trackAsync(promise) {
    const tracked = Promise.resolve(promise).finally(() => {
      this.activePromises.delete(tracked);
    });
    this.activePromises.add(tracked);
    return tracked;
  }

  async waitForBackgroundTasks() {
    while (this.activePromises.size > 0) {
      await Promise.allSettled([...this.activePromises]);
    }
  }

  async runWithMenuLock(chatId, task) {
    const key = String(chatId);
    const prev = this.menuDispatchLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this.menuDispatchLocks.set(key, prev.then(() => current));
    try {
      await prev;
      return await task();
    } finally {
      release();
      if (this.menuDispatchLocks.get(key) === current) {
        this.menuDispatchLocks.delete(key);
      }
    }
  }

  log(category, msg, workspace) {
    if (this.logger?.log) {
      const cleanWs = workspace ? String(workspace).replace(/[\[\]\r\n]+/g, ' ').trim() : '';
      const wsTag = cleanWs ? ` [ws:${cleanWs}]` : '';
      const text = String(msg ?? '');
      if (text.includes('\n')) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim().length > 0) {
            this.logger.log(`[${category}] ${line}${wsTag}`);
          }
        }
      } else {
        this.logger.log(`[${category}] ${text}${wsTag}`);
      }
    }
  }

  getWorkspace(workspaceId) {
    return this.configStore.config.workspaces.find((w) => w.id === workspaceId) || null;
  }

  getWorkspaceLabel(ws) {
    if (!ws) return 'Workspace';
    return String(ws.label || ws.id || 'Workspace').trim();
  }

  #withHashtagFooter(ws, text) {
    const body = String(text ?? '').replace(/\s+$/, '');
    const hashtag = formatWorkspaceHashtag(ws);
    return hashtag ? `${body}\n\n${hashtag}` : body;
  }

  async #sendWorkspaceMessage(ws, opts) {
    return this.telegram.sendMessage({
      ...opts,
      text: appendWorkspaceHashtag(opts?.text, ws)
    });
  }

  async #editWorkspaceMessage(ws, opts) {
    return this.telegram.editMessageText({
      ...opts,
      text: appendWorkspaceHashtag(opts?.text, ws)
    });
  }

  getConfiguredHistoryCount(_ws = null) {
    return FIXED_HISTORY_COUNT;
  }

  getWorkspaceBranchLabel(ws) {
    if (!ws) return 'master';
    const explicit = String(ws.branch || '').trim();
    if (explicit) return explicit;
    const repoBranches = [
      ...new Set((ws.repos || []).map((r) => String(r.branch || '').trim()).filter(Boolean))
    ];
    if (repoBranches.length === 1) return repoBranches[0];
    if (repoBranches.length > 1) return `${repoBranches[0]} (+${repoBranches.length - 1})`;
    return 'master';
  }

  resolveWorkspaceModel(ws) {
    const cfg = this.configStore.config;
    const customFamilies = this.getAvailableModelsForEngine(ws?.engine || cfg.agentEngine || 'agy');
    return resolveEffectiveModelAndLevel({
      model: ws?.model || cfg.defaultModel || DEFAULT_AGY_MODEL,
      modelLevel: ws?.modelLevel || cfg.defaultModelLevel || DEFAULT_AGY_MODEL_LEVEL,
      customFamilies
    });
  }

  /**
   * Returns all configured Jenkins job paths for a workspace (combining `ws.jenkinsJobs` and repo mappings).
   */
  getWorkspaceJenkinsJobs(ws) {
    if (!ws || ws.ciProvider === 'none') return [];
    const seen = new Set();
    const list = [];
    for (const j of ws.jenkinsJobs || []) {
      if (j && !seen.has(j)) {
        seen.add(j);
        list.push(j);
      }
    }
    for (const r of ws.repos || []) {
      if (r.deployEnabled && r.jenkinsJob && !seen.has(r.jenkinsJob)) {
        seen.add(r.jenkinsJob);
        list.push(r.jenkinsJob);
      }
    }
    return list;
  }

  /**
   * Builds `{ jenkinsJob, branch }[]` for every job in `ws`, using the committed branch
   * for modified repos and `'master'` for unmodified sibling services.
   */
  buildAllWorkspaceTargets(ws, sourceCommits = []) {
    const allJobs = this.getWorkspaceJenkinsJobs(ws);
    return allJobs.map((jobName) => {
      const repoForJob = (ws?.repos || []).find(
        (r) =>
          (Array.isArray(r.jenkinsJobs) && r.jenkinsJobs.includes(jobName)) ||
          r.jenkinsJob === jobName
      );
      const matchedCommit = (sourceCommits || []).find(
        (c) => c.jenkinsJob === jobName || (repoForJob && c.repoName === repoForJob.name)
      );
      return {
        jenkinsJob: jobName,
        branch: matchedCommit?.branch || repoForJob?.branch || 'master'
      };
    });
  }

  /**
   * Returns all configured Production Jenkins job paths for a multi-environment workspace.
   */
  getWorkspaceProdJenkinsJobs(ws) {
    if (!ws || ws.ciProvider === 'none' || String(ws.environmentMode || '').trim().toLowerCase() !== 'multi') return [];
    const seen = new Set();
    const list = [];
    for (const j of ws.prodJenkinsJobs || []) {
      if (j && !seen.has(j)) {
        seen.add(j);
        list.push(j);
      }
    }
    for (const r of ws.repos || []) {
      if (!r.deployEnabled) continue;
      if (Array.isArray(r.prodJenkinsJobs)) {
        for (const pj of r.prodJenkinsJobs) {
          if (pj && !seen.has(pj)) {
            seen.add(pj);
            list.push(pj);
          }
        }
      }
      if (r.prodJenkinsJob && !seen.has(r.prodJenkinsJob)) {
        seen.add(r.prodJenkinsJob);
        list.push(r.prodJenkinsJob);
      }
    }
    return list;
  }

  hasWorkspaceProdJenkins(ws) {
    return this.getWorkspaceProdJenkinsJobs(ws).length > 0;
  }

  hasWorkspaceProdDeploy(ws) {
    if (!ws || ws.ciProvider === 'none') return false;
    if (String(ws.environmentMode || '').trim().toLowerCase() !== 'multi') return false;
    if (this.hasWorkspaceProdJenkins(ws)) return true;
    if (Array.isArray(ws.repos)) {
      return ws.repos.some((r) => r.deployEnabled !== false && Boolean(r.prodCommand && String(r.prodCommand).trim()));
    }
    return false;
  }

  /**
   * Returns true when work is targeting a custom branch (anything other than `master`/`main`),
   * in which case Production deployments must be skipped while Staging deployments still proceed.
   */
  isProductionDeploySkippedByBranch(ws, st = null) {
    if (isCustomNonDefaultBranch(ws?.branch)) return true;
    const turn = st?.deployingTurn || st?.activeTurn;
    if (isCustomNonDefaultBranch(turn?.targetBranch)) return true;
    const commits = [...(st?.accumulatedCommits || []), ...(turn?.commits || [])];
    return commits.some((c) => isCustomNonDefaultBranch(c?.branch));
  }

  getCustomNonProdBranchLabel(ws, st = null) {
    if (isCustomNonDefaultBranch(ws?.branch)) return String(ws.branch).trim();
    const turn = st?.deployingTurn || st?.activeTurn;
    if (isCustomNonDefaultBranch(turn?.targetBranch)) return String(turn.targetBranch).trim();
    const commits = [...(st?.accumulatedCommits || []), ...(turn?.commits || [])];
    const found = commits.find((c) => isCustomNonDefaultBranch(c?.branch));
    return found ? String(found.branch).trim() : '';
  }

  resolveDeployedRepos(ws, st, { isAfterRevert = false, mode = 'matched' } = {}) {
    const repos = (Array.isArray(ws?.repos) ? ws.repos : []).filter(
      (r) => r.deployEnabled !== false
    );
    if (repos.length === 0) return [];
    if (mode === 'all') return repos;

    const sourceCommits = isAfterRevert
      ? st?.activeTurn?.revertCommits || []
      : [...(st?.accumulatedCommits || []), ...(st?.activeTurn?.commits || [])];

    if (sourceCommits.length === 0) {
      return repos.length === 1 ? repos : repos;
    }

    const repoNames = new Set(sourceCommits.map((c) => c.repoName).filter(Boolean));
    if (repoNames.size === 0) {
      return repos.length === 1 ? repos : repos;
    }

    const matched = repos.filter((r) => repoNames.has(r.name));
    return matched.length > 0 ? matched : (repos.length === 1 ? repos : []);
  }

  formatLocalRepoCommandPhrase(repoNames = []) {
    const names = (Array.isArray(repoNames) ? repoNames : [])
      .map((n) => String(n || '').trim())
      .filter(Boolean);
    return names.length > 1 ? 'CLI commands' : 'CLI command';
  }

  formatLocalRepoCommandPhraseHtml(repoNames = []) {
    return this.formatLocalRepoCommandPhrase(repoNames);
  }

  isRunningLocalCommandState(st) {
    const rj = st?.runningJenkins;
    if (!rj) return false;
    return Boolean(rj.isLocalCommandOnly || rj.currentStep === 'local_command');
  }

  getRunningLocalCommandRepoNames(st, ws = null) {
    const rj = st?.runningJenkins;
    if (Array.isArray(rj?.commandRepoNames) && rj.commandRepoNames.length > 0) {
      return rj.commandRepoNames;
    }
    if (ws) {
      const deployed = this.resolveDeployedRepos(ws, st, {
        isAfterRevert: Boolean(rj?.isAfterRevert)
      });
      const field = rj?.type === 'prod' ? 'prodCommand' : 'stagingCommand';
      return deployed
        .filter((r) => Boolean(r[field] && String(r[field]).trim()))
        .map((r) => r.name)
        .filter(Boolean);
    }
    return [];
  }

  async resolveRepoRootPath(repo, ws = null) {
    const liveRepo =
      ws && Array.isArray(ws.repos) && repo?.name
        ? ws.repos.find((r) => r.name === repo.name)
        : null;
    const rawPath = String(repo?.path || liveRepo?.path || '').trim();
    const wsRoot = ws?.path ? path.resolve(expandUserPath(String(ws.path).trim())) : '';

    let candidate = '';
    if (rawPath) {
      const expanded = expandUserPath(rawPath);
      candidate = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(wsRoot || process.cwd(), expanded);
    } else if (wsRoot && repo?.name) {
      const subDir = path.join(wsRoot, String(repo.name).trim());
      candidate = fs.existsSync(subDir) ? subDir : wsRoot;
    } else {
      candidate = wsRoot || process.cwd();
    }

    if (fs.existsSync(candidate) && !fs.existsSync(path.join(candidate, '.git'))) {
      try {
        const { stdout } = await runGit(candidate, ['rev-parse', '--show-toplevel'], {
          timeoutMs: 5_000
        });
        const topLevel = String(stdout || '').trim();
        if (
          topLevel &&
          fs.existsSync(topLevel) &&
          (!wsRoot || topLevel.startsWith(wsRoot) || !candidate.startsWith(wsRoot))
        ) {
          return path.resolve(topLevel);
        }
      } catch {
        // Not inside a git repository — keep resolved directory
      }
    }

    return candidate;
  }

  async executeRepoCliCommand(repo, command, { env = 'staging', wsLabel = '', ws = null } = {}) {
    if (!command || !command.trim()) return { success: true, skipped: true, repoName: repo?.name };
    const trimmedCmd = command.trim();
    const repoPath = await this.resolveRepoRootPath(repo, ws);
    const extraPaths = [
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      path.join(os.homedir(), '.local', 'bin')
    ];
    const mergedPath = [
      ...new Set([
        ...extraPaths,
        ...String(process.env.PATH || '/usr/bin:/bin')
          .split(path.delimiter)
          .filter(Boolean)
      ])
    ].join(path.delimiter);

    this.log('stage', `Running CLI command (${repo.name}, ${env}) in ${repoPath}: ${trimmedCmd}`);
    this.log('cli', `[${repo.name}] (${env}) (${repoPath}) $ ${trimmedCmd}`, wsLabel);
    const res = await runShellCommandDetachedStdin(trimmedCmd, {
      cwd: repoPath,
      env: {
        ...process.env,
        PWD: repoPath,
        PATH: mergedPath
      },
      timeoutMs: 300_000,
      maxBuffer: 10 * 1024 * 1024
    });

    const cleanStdout = stripAnsiCodes(res.stdout);
    const cleanStderr = stripAnsiCodes(res.stderr);
    const combinedOutput = (cleanStdout + (cleanStderr ? `\n${cleanStderr}` : '')).trim();

    if (res.ok) {
      if (combinedOutput) {
        this.log('cli', `[${repo.name}] output:\n${combinedOutput}`, wsLabel);
      }
      return { success: true, output: combinedOutput, repoName: repo.name, repoPath, command: trimmedCmd };
    }

    const errOutput = [combinedOutput, res.errorMessage].filter(Boolean).join('\n\n').trim();
    this.log('cli', `[${repo.name}] command failed in ${repoPath}: ${res.errorMessage}`, wsLabel);
    this.log('stage', `CLI command failed (${repo.name}): ${res.errorMessage}`);
    return {
      success: false,
      error: res.errorMessage,
      output: errOutput,
      repoName: repo.name,
      repoPath,
      command: trimmedCmd
    };
  }

  formatExecutedCliCommandsHtml(executedCmds = []) {
    if (!Array.isArray(executedCmds) || executedCmds.length === 0) return '';
    const blocks = executedCmds.map((c) => {
      const header = `• <b>${escapeHtml(c.repoName)}</b>: <code>${escapeHtml(c.command)}</code> ✅`;
      const rawOutput = String(c.output ?? '').trim();
      if (!rawOutput) {
        return header;
      }
      return `${header}\n<pre><code>${escapeHtml(rawOutput)}</code></pre>`;
    });
    return `⚙️ <b>CLI Commands</b>\n${blocks.join('\n\n')}`;
  }

  #formatCliCommandsProgressHtml(wsLabel, entries = []) {
    const blocks = (Array.isArray(entries) ? entries : []).map((entry) => {
      const repoHtml = escapeHtml(entry.repoName || 'repo');
      const cmdHtml = escapeHtml(entry.command || '');
      let statusLine = '⏳ Pending…';
      if (entry.status === 'running') {
        statusLine = '⏳ Executing…';
      } else if (entry.status === 'success') {
        statusLine = '✅ Done';
      } else if (entry.status === 'failed') {
        statusLine = '❌ Failed';
      }

      const header = `• <b>${repoHtml}</b>: <code>${cmdHtml}</code>\n${statusLine}`;
      const rawOutput = String(entry.output ?? '').trim();
      if (!rawOutput) {
        return header;
      }
      const snippet = truncateText(rawOutput, 2400);
      return `${header}\n<pre><code>${escapeHtml(snippet)}</code></pre>`;
    });

    return (
      `⚙️ <b>CLI Commands</b>\n\n` +
      `<b>${escapeHtml(wsLabel)}</b>\n\n` +
      blocks.join('\n\n')
    );
  }

  #formatCliCommandsInitialHtml(wsLabel, cmdRepos = [], cmdField = 'stagingCommand') {
    const entries = (Array.isArray(cmdRepos) ? cmdRepos : []).map((r, idx) => ({
      repoName: r.name,
      command: String(r?.[cmdField] || '').trim(),
      status: idx === 0 ? 'running' : 'pending',
      output: ''
    }));
    return this.#formatCliCommandsProgressHtml(wsLabel, entries);
  }

  async #runCliCommandsStage({
    chatId,
    ws,
    st,
    cmdRepos = [],
    env = 'staging',
    cmdField = 'stagingCommand',
    cliMsgId = null,
    wsLabel = ''
  }) {
    const executedCmds = [];
    let failedCmd = null;
    if (!Array.isArray(cmdRepos) || cmdRepos.length === 0) {
      return { executedCmds, failedCmd, cliMsgId };
    }

    if (st.runningJenkins) {
      st.runningJenkins.currentStep = 'local_command';
      st.runningJenkins.commandRepoNames = cmdRepos.map((r) => r.name);
    }

    const entries = cmdRepos.map((r, idx) => ({
      repo: r,
      repoName: r.name,
      command: String(r?.[cmdField] || '').trim(),
      status: idx === 0 ? 'running' : 'pending',
      output: ''
    }));

    let activeCliMsgId = cliMsgId;
    if (!activeCliMsgId && chatId) {
      const sentCli = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: this.#formatCliCommandsProgressHtml(wsLabel, entries)
      }).catch(() => null);
      activeCliMsgId = sentCli?.message_id || null;
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.command) continue;

      if (i > 0) {
        entry.status = 'running';
        if (activeCliMsgId && chatId) {
          await this.#editWorkspaceMessage(ws, {
            chatId,
            messageId: activeCliMsgId,
            text: this.#formatCliCommandsProgressHtml(wsLabel, entries)
          }).catch(() => {});
        }
      }

      const cmdRes = await this.executeRepoCliCommand(entry.repo, entry.command, {
        env,
        wsLabel,
        ws
      });
      executedCmds.push(cmdRes);
      entry.output = String(cmdRes.output || cmdRes.error || '').trim();
      entry.status = cmdRes.success ? 'success' : 'failed';

      if (!cmdRes.success && !failedCmd) {
        failedCmd = cmdRes;
        if (activeCliMsgId && chatId) {
          await this.#editWorkspaceMessage(ws, {
            chatId,
            messageId: activeCliMsgId,
            text: this.#formatCliCommandsProgressHtml(wsLabel, entries)
          }).catch(() => {});
        }
        break;
      }

      if ((i === entries.length - 1 || !cmdRes.success) && activeCliMsgId && chatId) {
        await this.#editWorkspaceMessage(ws, {
          chatId,
          messageId: activeCliMsgId,
          text: this.#formatCliCommandsProgressHtml(wsLabel, entries)
        }).catch(() => {});
      }
    }

    return { executedCmds, failedCmd, cliMsgId: activeCliMsgId };
  }

  buildAllWorkspaceProdTargets(ws, sourceCommits = []) {
    const prodJobs = this.getWorkspaceProdJenkinsJobs(ws);
    return prodJobs.map((prodJob) => {
      const repoForJob = (ws?.repos || []).find(
        (r) =>
          (Array.isArray(r.prodJenkinsJobs) && r.prodJenkinsJobs.includes(prodJob)) ||
          r.prodJenkinsJob === prodJob
      );
      const matchedCommit = (sourceCommits || []).find(
        (c) => repoForJob && c.repoName === repoForJob.name
      );
      return {
        jenkinsJob: prodJob,
        branch: matchedCommit?.branch || repoForJob?.branch || 'master'
      };
    });
  }

  /**
   * Resolves repositories matched to the active/deploying turn (via commits or deployed targets).
   */
  resolveTurnDeployedRepos(ws, st = null, turnOverride = null) {
    const repos = Array.isArray(ws?.repos) ? ws.repos : [];
    if (!st && !turnOverride) return [];
    const turn = turnOverride || st?.deployingTurn || st?.activeTurn;
    const commits = [...(st?.accumulatedCommits || []), ...(turn?.commits || [])];
    const deployedTargets = Array.isArray(turn?.deployedTargets) ? turn.deployedTargets : [];
    if (commits.length === 0 && deployedTargets.length === 0) return [];

    const commitRepoNames = new Set(commits.map((c) => c?.repoName).filter(Boolean));
    const targetJobs = new Set(deployedTargets.map((t) => t?.jenkinsJob).filter(Boolean));

    return repos.filter((r) => {
      if (!r || r.deployEnabled === false) return false;
      if (r.name && commitRepoNames.has(r.name)) return true;
      if (r.jenkinsJob && targetJobs.has(r.jenkinsJob)) return true;
      if (Array.isArray(r.jenkinsJobs) && r.jenkinsJobs.some((j) => targetJobs.has(j))) return true;
      return false;
    });
  }

  /**
   * Resolves the staging (or single-environment live) URL for a workspace, preferring per-repository
   * `liveUrl` / `stagingUrl` values and falling back to workspace-level `liveUrl`.
   */
  resolveWorkspaceStagingLiveUrl(ws, st = null, turnOverride = null) {
    if (!ws) return '';
    const extractStagingUrl = (r) =>
      String(r?.liveUrl || r?.stagingUrl || r?.stagingLiveUrl || '').trim();
    const joinDistinct = (items) =>
      Array.from(new Set(items.map((u) => String(u || '').trim()).filter(Boolean))).join(', ');

    const turnRepos = this.resolveTurnDeployedRepos(ws, st, turnOverride);
    if (turnRepos.length > 0) {
      const matchedUrl = joinDistinct(turnRepos.map(extractStagingUrl));
      if (matchedUrl) return matchedUrl;
    }

    if (Array.isArray(ws.repos) && ws.repos.length > 0) {
      const enabledRepos = ws.repos.filter((r) => r && r.deployEnabled !== false);
      const enabledUrl = joinDistinct(enabledRepos.map(extractStagingUrl));
      if (enabledUrl) return enabledUrl;
      const anyRepoUrl = joinDistinct(ws.repos.map(extractStagingUrl));
      if (anyRepoUrl) return anyRepoUrl;
    }

    return String(ws.liveUrl || ws.stagingUrl || ws.stagingLiveUrl || '').trim();
  }

  /**
   * Resolves the production live URL for a workspace, supporting aliases across workspace
   * and repository configurations, falling back to liveUrl only in single-environment mode.
   */
  resolveWorkspaceProductionLiveUrl(ws, st = null, turnOverride = null) {
    if (!ws) return '';
    const direct =
      ws.prodLiveUrl ||
      ws.prodUrl ||
      ws.productionUrl ||
      ws.productionLiveUrl ||
      ws.prod_live_url ||
      ws.liveProdUrl;
    if (direct && typeof direct === 'string' && direct.trim()) {
      return direct.trim();
    }

    const extractProdUrl = (r) =>
      String(
        r?.prodLiveUrl ||
          r?.prodUrl ||
          r?.productionUrl ||
          r?.productionLiveUrl ||
          r?.prod_live_url ||
          r?.liveProdUrl ||
          ''
      ).trim();
    const joinDistinct = (items) =>
      Array.from(new Set(items.map((u) => String(u || '').trim()).filter(Boolean))).join(', ');

    const turnRepos = this.resolveTurnDeployedRepos(ws, st, turnOverride);
    if (turnRepos.length > 0) {
      const matchedProdUrl = joinDistinct(turnRepos.map(extractProdUrl));
      if (matchedProdUrl) return matchedProdUrl;
    }

    if (Array.isArray(ws.repos)) {
      const enabledRepos = ws.repos.filter((r) => r && r.deployEnabled !== false);
      const enabledProdUrl = joinDistinct(enabledRepos.map(extractProdUrl));
      if (enabledProdUrl) return enabledProdUrl;
      const anyProdUrl = joinDistinct(ws.repos.map(extractProdUrl));
      if (anyProdUrl) return anyProdUrl;
    }

    if (ws.environmentMode !== 'multi') {
      if (ws.liveUrl && typeof ws.liveUrl === 'string' && ws.liveUrl.trim()) {
        return ws.liveUrl.trim();
      }
      const repoSingleFallback = this.resolveWorkspaceStagingLiveUrl(ws, st, turnOverride);
      if (repoSingleFallback) {
        return repoSingleFallback;
      }
    }
    return '';
  }

  /**
   * Resolves the configured URLs for display in workspace summary cards.
   * - In multi-level deploy (`Staging -> Production`), `prodLiveUrl` is Production URL and `liveUrl` is Staging URL.
   * - In single-level deploy or no-deploy (just links), configured URLs are shown under `Live`.
   */
  resolveWorkspaceDisplayUrls(ws) {
    if (!ws) return { liveUrl: '', stagingUrl: '' };

    const explicitProd = String(
      ws.prodLiveUrl ||
      ws.prodUrl ||
      ws.productionUrl ||
      ws.productionLiveUrl ||
      ws.prod_live_url ||
      ws.liveProdUrl ||
      ''
    ).trim();

    const prodUrls = [];
    const stagingUrls = [];
    if (Array.isArray(ws.repos)) {
      for (const r of ws.repos) {
        const cand = String(
          r?.prodLiveUrl ||
          r?.prodUrl ||
          r?.productionUrl ||
          r?.productionLiveUrl ||
          r?.prod_live_url ||
          r?.liveProdUrl ||
          ''
        ).trim();
        if (cand && !prodUrls.includes(cand)) prodUrls.push(cand);

        const sCand = String(
          r?.liveUrl ||
          r?.stagingUrl ||
          r?.stagingLiveUrl ||
          ''
        ).trim();
        if (sCand && !stagingUrls.includes(sCand)) stagingUrls.push(sCand);
      }
    }
    const repoProd = prodUrls.join(', ');
    const repoStaging = stagingUrls.join(', ');

    const rawLiveField = String(ws.liveUrl || '').trim();
    const rawStagingAlias = String(ws.stagingUrl || ws.stagingLiveUrl || '').trim();
    const prodCandidate = explicitProd || repoProd;

    if (String(ws.environmentMode || '').trim().toLowerCase() === 'multi') {
      const liveUrl = prodCandidate;
      const stagingCandidate = repoStaging || rawLiveField || rawStagingAlias;
      const stagingUrl = stagingCandidate && stagingCandidate !== liveUrl ? stagingCandidate : '';
      return { liveUrl, stagingUrl };
    }

    const liveUrl = repoStaging || rawLiveField || rawStagingAlias || prodCandidate;
    return { liveUrl, stagingUrl: '' };
  }

  /**
   * Formats one or more URLs into a multi-line bulleted Telegram HTML block:
   *   🌐 Production URL:
   *    - https://example.com
   *    - https://app.example.com
   */
  formatTelegramLinkSection(title, rawUrls) {
    const items = Array.isArray(rawUrls)
      ? rawUrls
      : String(rawUrls || '').split(/\s*[,\r\n]+\s*/);
    const distinct = Array.from(
      new Set(items.map((u) => String(u || '').trim()).filter(Boolean))
    );
    if (distinct.length === 0) return '';
    const cleanTitle = String(title || '').replace(/:\s*$/, '');
    return `${cleanTitle}:\n${distinct.map((u) => ` - ${escapeHtml(u)}`).join('\n')}`;
  }

  resolveProdJenkinsTargets(ws, st) {
    if (!this.hasWorkspaceProdJenkins(ws)) return [];
    const commits = st?.activeTurn?.commits || [];
    const stagingDeployed = st?.activeTurn?.deployedTargets || [];
    const allStagingJobs = this.getWorkspaceJenkinsJobs(ws);

    if (stagingDeployed.length > 0) {
      if (allStagingJobs.length >= 1 && stagingDeployed.length >= allStagingJobs.length) {
        return this.dedupeJenkinsTargets(this.buildAllWorkspaceProdTargets(ws, commits));
      }

      const mappedFromStaging = [];
      for (const stgTarget of stagingDeployed) {
        const repoForStaging = (ws?.repos || []).find(
          (r) => (Array.isArray(r.jenkinsJobs) && r.jenkinsJobs.includes(stgTarget.jenkinsJob)) || r.jenkinsJob === stgTarget.jenkinsJob
        );
        const prodJobs = (Array.isArray(repoForStaging?.prodJenkinsJobs) && repoForStaging.prodJenkinsJobs.length > 0)
          ? repoForStaging.prodJenkinsJobs
          : (repoForStaging?.prodJenkinsJob ? [repoForStaging.prodJenkinsJob] : []);
        for (const pj of prodJobs) {
          mappedFromStaging.push({
            jenkinsJob: pj,
            branch: stgTarget.branch || repoForStaging?.branch || 'master'
          });
        }
      }

      if (mappedFromStaging.length > 0) {
        return this.dedupeJenkinsTargets(mappedFromStaging);
      }
    }

    const mappedFromCommits = [];
    for (const c of commits) {
      const liveRepo = (ws?.repos || []).find((r) => r.name === c.repoName);
      if (liveRepo?.deployEnabled) {
        const prodJobs = (Array.isArray(liveRepo.prodJenkinsJobs) && liveRepo.prodJenkinsJobs.length > 0)
          ? liveRepo.prodJenkinsJobs
          : (liveRepo.prodJenkinsJob ? [liveRepo.prodJenkinsJob] : []);
        for (const pj of prodJobs) {
          mappedFromCommits.push({
            jenkinsJob: pj,
            branch: c.branch || liveRepo.branch || 'master'
          });
        }
      }
    }
    if (mappedFromCommits.length > 0) {
      return this.dedupeJenkinsTargets(mappedFromCommits);
    }

    const hasAnyRepoProdMapping =
      Array.isArray(ws?.repos) &&
      ws.repos.some((r) =>
        Boolean(
          (Array.isArray(r.prodJenkinsJobs) && r.prodJenkinsJobs.length > 0) ||
            r.prodJenkinsJob
        )
      );
    if (commits.length > 0 && hasAnyRepoProdMapping) {
      return [];
    }

    return this.dedupeJenkinsTargets(this.buildAllWorkspaceProdTargets(ws, commits));
  }

  dedupeJenkinsTargets(targets = []) {
    const seen = new Set();
    const out = [];
    for (const t of targets) {
      if (!t?.jenkinsJob) continue;
      const key = `${t.jenkinsJob}::${t.branch || 'master'}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ jenkinsJob: t.jenkinsJob, branch: t.branch || 'master' });
      }
    }
    return out;
  }

  getPasswordFailures(userId) {
    return this.passwordFailures.get(String(userId)) || 0;
  }

  recordPasswordFailure(userId) {
    const key = String(userId);
    const count = (this.passwordFailures.get(key) || 0) + 1;
    this.passwordFailures.set(key, count);
    return count;
  }

  clearPasswordFailures(userId) {
    this.passwordFailures.delete(String(userId));
  }

  isUserSuspended(userId) {
    const uidStr = String(userId);
    if (!this.configStore.isUserSuspended(uidStr)) {
      this.localSuspendedUsers.delete(uidStr);
      if ((this.passwordFailures.get(uidStr) || 0) >= 5) {
        this.clearPasswordFailures(uidStr);
      }
      return false;
    }
    return true;
  }

  /**
   * Processes a single Telegram Update (`message` or `callback_query`).
   */
  async handleUpdate(update) {
    if (!update) return;
    const reloaded = await this.configStore.reloadConfigIfChanged();
    if (reloaded) {
      for (const uid of this.localSuspendedUsers) {
        if (!this.configStore.isUserSuspended(uid)) {
          this.localSuspendedUsers.delete(uid);
          this.clearPasswordFailures(uid);
        }
      }
    }
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      await this.handleMessage(update.message);
    }
  }

  isNavigationOrCommandMessage(text) {
    if (!text) return true;
    const trimmed = String(text).trim();
    if (!trimmed || trimmed.startsWith('/')) return true;
    const cleaned = trimmed.replace(/[^\p{Letter}\p{Number}\s]/gu, '').trim().toLowerCase();
    const navKeywords = new Set([
      'workspace',
      'workspaces',
      'switch workspace',
      'switch ide',
      'setting',
      'settings',
      'register settings',
      'ide',
      'ides',
      'menu',
      'help',
      'start',
      'stop',
      'latest messages',
      'new chat'
    ]);
    if (navKeywords.has(cleaned)) {
      return true;
    }
    const lower = trimmed.toLowerCase();
    const knownTexts = [
      REPLY_BTN_SWITCH_WORKSPACE.toLowerCase(),
      REPLY_BTN_SETTINGS.toLowerCase(),
      REPLY_BTN_LATEST_MSGS.toLowerCase(),
      REPLY_BTN_NEW_CHAT.toLowerCase(),
      LEGACY_REPLY_BTN_SWITCH_WORKSPACE.toLowerCase(),
      LEGACY_REPLY_BTN_SWITCH_IDE.toLowerCase(),
      LEGACY_REPLY_BTN_SETTINGS.toLowerCase()
    ];
    return knownTexts.includes(lower);
  }

  async sendOrEditAuthMessage(chatId, text, replyMarkup = undefined) {
    const chatKey = String(chatId);
    const lastId = this.lastAuthPromptMessageIdByChat.get(chatKey);
    if (lastId) {
      try {
        await this.telegram.editMessageText({
          chatId,
          messageId: lastId,
          text,
          replyMarkup
        });
        return;
      } catch {
        // Fall back to sending new message if edit fails (e.g. message was deleted or outdated)
      }
    }
    const sent = await this.telegram.sendMessage({
      chatId,
      text,
      replyMarkup
    });
    if (sent?.message_id) {
      this.lastAuthPromptMessageIdByChat.set(chatKey, sent.message_id);
    }
  }

  hasNonPasswordMessageCharacteristics(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (Array.isArray(msg.photo) && msg.photo.length > 0) return true;
    if (
      msg.document ||
      msg.video ||
      msg.audio ||
      msg.voice ||
      msg.sticker ||
      msg.video_note ||
      msg.media_group_id ||
      msg.forward_date ||
      msg.forward_origin
    ) {
      return true;
    }
    const raw = String(msg.text ?? msg.caption ?? '');
    return /[\r\n]/.test(raw);
  }

  async promptForSessionPassword(chatId, remainingAttempts = 5, { existingMediaGroupId = null } = {}) {
    const chatKey = String(chatId);
    const prev = this.passwordPromptStateByChat.get(chatKey);
    const ignoredGroups =
      prev && prev.runSessionId === this.configStore.runSessionId
        ? prev.ignoredMediaGroupIds
        : new Set();
    if (existingMediaGroupId) {
      ignoredGroups.add(String(existingMediaGroupId));
    }
    const sent = await this.telegram.sendMessage({
      chatId,
      text:
        `🔐 <b>Mobile Agent Control (MAC)</b>\n\n` +
        `Session requires authentication.\n\n` +
        `Reply with the current session password (${remainingAttempts}/5 attempts remaining):`
    });
    if (sent?.message_id) {
      this.lastAuthPromptMessageIdByChat.set(chatKey, sent.message_id);
    }
    this.passwordPromptStateByChat.set(chatKey, {
      runSessionId: this.configStore.runSessionId,
      promptedUnixSec: Math.floor(Date.now() / 1000),
      ignoredMediaGroupIds: ignoredGroups
    });
  }

  async handleMessage(msg) {
    const chatId = msg.chat?.id;
    const userId = msg.from?.id;
    if (!chatId || !userId) return;
    const senderName = msg.from
      ? msg.from.username
        ? `@${msg.from.username}`
        : [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || String(userId)
      : 'User';

    if (this.configStore.getUserSession) {
      const sess = this.configStore.getUserSession(userId);
      if (sess) {
        sess.chatId = chatId;
        if (senderName && senderName !== 'User') {
          sess.username = senderName;
        }
      }
    }

    if (this.isUserSuspended(userId)) {
      // After user is suspended, bot must not answer until unblocked in app
      return;
    }

    if (!this.configStore.isUserAllowed(userId)) {
      await this.telegram.sendMessage({
        chatId,
        text:
          `🚫 <b>Access Restricted</b>\n\n` +
          `Your Telegram User ID (<code>${escapeHtml(String(userId))}</code>) is not on the allowed users list for this bot.\n\n` +
          `Visit the project repository to host your own bot instance or learn more:\n` +
          `https://github.com/madmicrowave/mobile-agent-control`,
        replyMarkup: {
          inline_keyboard: [
            [
              {
                text: '🌐 Visit GitHub Repository',
                url: 'https://github.com/madmicrowave/mobile-agent-control'
              }
            ]
          ]
        }
      });
      return;
    }

    const text = String(msg.text || msg.caption || '').trim();
    const now = this.nowProvider();

    // ── Per-Run Startup Password Gate ────────────────────────────────────────
    if (!this.configStore.isUserUnlocked(userId)) {
      const chatKey = String(chatId);
      const nonPasswordMsg = this.hasNonPasswordMessageCharacteristics(msg);

      if (!nonPasswordMsg && text.length > 0 && this.configStore.verifyPassword(text)) {
        await this.telegram.deleteMessage(chatId, msg.message_id);
        const authPromptMsgId = this.lastAuthPromptMessageIdByChat.get(chatKey);
        if (authPromptMsgId) {
          await this.telegram.deleteMessage(chatId, authPromptMsgId).catch(() => {});
        }
        this.clearPasswordFailures(userId);
        this.configStore.unlockUser(userId, now);
        await this.configStore.saveState();
        this.lastAuthPromptMessageIdByChat.delete(chatKey);
        this.passwordPromptStateByChat.delete(chatKey);

        await this.telegram.sendMessage({
          chatId,
          text:
            `🔓 <b>Session unlocked!</b>\n\n` +
            `Active until the bot is stopped or restarted (or <code>/lock</code>).\n\n` +
            `Use the buttons below anytime to switch Workspaces or change AI models.`,
          replyMarkup: MAIN_REPLY_KEYBOARD
        });
        await this.sendIdeSelectorMenu(chatId, userId);
        await this.resumeQueuedMessagesOnStartup(chatId).catch(() => {});
        return;
      }

      const currentFailures = this.getPasswordFailures(userId);
      const remainingBeforeAttempt = Math.max(0, 5 - currentFailures);

      if (!nonPasswordMsg && this.isNavigationOrCommandMessage(text)) {
        await this.promptForSessionPassword(chatId, remainingBeforeAttempt);
        return;
      }

      const promptState = this.passwordPromptStateByChat.get(chatKey);
      const hasActivePromptForCurrentRun = Boolean(
        promptState && promptState.runSessionId === this.configStore.runSessionId
      );
      const sentBeforePrompt =
        hasActivePromptForCurrentRun &&
        typeof msg.date === 'number' &&
        promptState.promptedUnixSec &&
        msg.date < promptState.promptedUnixSec;
      const mediaGroupKey = msg.media_group_id ? String(msg.media_group_id) : null;

      // Never delete or penalize a user message that was sent before any password prompt for the
      // current run (e.g. while mac.app restarted locally as the user was composing a prompt) or
      // any message containing photos/files/forwards/multiple lines — leave it intact in Telegram
      // with zero workspace actions and prompt for the session password below so it can be re-forwarded.
      if (!hasActivePromptForCurrentRun || sentBeforePrompt || nonPasswordMsg) {
        if (
          mediaGroupKey &&
          hasActivePromptForCurrentRun &&
          promptState.ignoredMediaGroupIds.has(mediaGroupKey)
        ) {
          return;
        }
        if (mediaGroupKey && hasActivePromptForCurrentRun) {
          promptState.ignoredMediaGroupIds.add(mediaGroupKey);
        }
        if (!hasActivePromptForCurrentRun || !sentBeforePrompt) {
          await this.promptForSessionPassword(chatId, remainingBeforeAttempt, {
            existingMediaGroupId: mediaGroupKey
          });
        }
        return;
      }

      // Best-effort delete user's explicit password attempt from chat screen for privacy
      await this.telegram.deleteMessage(chatId, msg.message_id);

      const fails = this.recordPasswordFailure(userId);
      const maxAttempts = 5;
      const remaining = maxAttempts - fails;

      if (remaining <= 0) {
        const username = msg.from?.username || '';
        const firstName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || '';
        this.localSuspendedUsers.add(String(userId));
        this.configStore.suspendUser(userId, {
          username,
          firstName,
          reason: 'Exceeded 5 failed password attempts',
          failedAttempts: maxAttempts
        });
        await this.configStore.saveConfig();

        await this.sendOrEditAuthMessage(
          chatId,
          `🚫 <b>Access Suspended</b>\n\n` +
          `You have exceeded 5 failed password attempts. Your Telegram account (<code>${escapeHtml(String(userId))}</code>) is now blocked.\n\n` +
          `An administrator can unblock your account in <b>AI MAC → General → Telegram → Suspended Users</b>.`
        );
        return;
      }

      await this.sendOrEditAuthMessage(
        chatId,
        `❌ <b>Invalid password.</b>\n\n` +
        `Attempts remaining: <b>${remaining}/5</b> before your account is suspended.\n\n` +
        `Please enter the current session password:`
      );
      return;
    }

    const sess = this.configStore.getUserSession(userId);
    this.lastWorkspaceDetailByChat.delete(chatId);
    const chatKeyStr = String(chatId);

    // ── Global Commands & Reply Keyboard Shortcuts ───────────────────────────
    if (
      text === '/start' ||
      text === '/workspaces' ||
      text === '/ides' ||
      text === REPLY_BTN_SWITCH_WORKSPACE ||
      text === LEGACY_REPLY_BTN_SWITCH_WORKSPACE ||
      text === LEGACY_REPLY_BTN_SWITCH_IDE ||
      text === 'Workspace'
    ) {
      this.pendingSettingsInputByChat.delete(chatKeyStr);
      await this.sendIdeSelectorMenu(chatId, userId);
      return;
    }

    if (text === '/lock') {
      const chatKey = String(chatId);
      this.pendingSettingsInputByChat.delete(chatKeyStr);
      this.configStore.lockUser(userId);
      this.lastWorkspaceMenuByChat.delete(chatId);
      this.lastSettingsMenuByChat.delete(chatId);
      await this.configStore.saveState();
      const sent = await this.telegram.sendMessage({
        chatId,
        text: '🔒 Session locked. Enter the current run password whenever you want to unlock again.'
      });
      if (sent?.message_id) {
        this.lastAuthPromptMessageIdByChat.set(chatKey, sent.message_id);
      }
      this.passwordPromptStateByChat.set(chatKey, {
        runSessionId: this.configStore.runSessionId,
        promptedUnixSec: Math.floor(Date.now() / 1000),
        ignoredMediaGroupIds: new Set()
      });
      return;
    }

    const macControlAction = parseMacAppControlIntent(text);
    if (macControlAction) {
      const canControlApp =
        typeof this.onMacControlAction === 'function' || process.env.MAC_MANAGED_BY_APP === '1';
      if (!canControlApp) {
        await this.telegram.sendMessage({
          chatId,
          text:
            `⚠️ <b>Cannot ${macControlAction === 'restart_app' ? 'restart' : 'update'} <code>mac.app</code>:</b> ` +
            `this bot instance is running standalone (not launched from <code>mac.app</code>).`
        });
        return;
      }

      if (macControlAction === 'restart_app') {
        await this.telegram.sendMessage({
          chatId,
          text: `🔄 <b>Restarting AI MAC (<code>mac.app</code>)...</b>\n\nThe bot will be back online in a few seconds.`
        });
      } else {
        const currentVersion = readAppPackageVersion();
        await this.telegram.sendMessage({
          chatId,
          text: `⬆️ <b>Checking for AI MAC (<code>mac.app</code> v${escapeHtml(currentVersion)}) updates...</b>`
        });
      }

      if (typeof this.onMacControlAction === 'function') {
        await this.onMacControlAction({
          action: macControlAction,
          chatId: String(chatId),
          userId: String(userId)
        });
      }
      if (process.env.MAC_MANAGED_BY_APP === '1') {
        process.stdout.write(
          `__MAC_CONTROL__:${JSON.stringify({ action: macControlAction, chatId: String(chatId) })}\n`
        );
      }
      return;
    }

    if (
      text === '/settings' ||
      text === REPLY_BTN_SETTINGS ||
      text === LEGACY_REPLY_BTN_SETTINGS
    ) {
      this.pendingSettingsInputByChat.delete(chatKeyStr);
      await this.sendSettingsAndRegisterMenu(chatId, userId);
      return;
    }

    if (
      text === '/register' ||
      text.startsWith('/register ') ||
      text === '/setjenkins' ||
      text.startsWith('/setjenkins ') ||
      text === '/testjenkins'
    ) {
      if (text.startsWith('/setjenkins')) {
        await this.telegram.deleteMessage(chatId, msg.message_id);
      }
      await this.telegram.sendMessage({
        chatId,
        text:
          `🔒 Workspace registration and Jenkins configuration are local-only and cannot be viewed or changed in Telegram.\n\n` +
          `Open <b>MAC → Settings</b> in your macOS menu bar to manage Workspaces and Jenkins.`
      });
      return;
    }

    if (text === '/model' || text.startsWith('/setmodel ')) {
      sess.currentView = 'MODEL';
      sess.lastWorkspaceMenuMessageId = null;
      this.lastWorkspaceMenuByChat.delete(chatId);
      sess.lastSettingsMenuMessageId = null;
      this.lastSettingsMenuByChat.delete(chatId);
      if (!sess.selectedWorkspaceId || !this.getWorkspace(sess.selectedWorkspaceId)) {
        await this.sendSettingsAndRegisterMenu(chatId, userId);
        return;
      }
      if (text === '/model') {
        await this.sendWorkspaceRepoInfo(chatId, sess.selectedWorkspaceId);
        return;
      }
      await this.handleSetModelCommand(
        chatId,
        sess.selectedWorkspaceId,
        text.slice('/setmodel '.length).trim()
      );
      return;
    }

    if (text === REPLY_BTN_LATEST_MSGS || text === '/history' || text.startsWith('/history ')) {
      if (!sess.selectedWorkspaceId || !this.getWorkspace(sess.selectedWorkspaceId)) {
        await this.sendIdeSelectorMenu(chatId, userId, '🗂 <b>Select a Workspace first to view messages</b>');
        return;
      }
      sess.currentView = 'HISTORY';
      sess.lastWorkspaceMenuMessageId = null;
      this.lastWorkspaceMenuByChat.delete(chatId);
      sess.lastSettingsMenuMessageId = null;
      this.lastSettingsMenuByChat.delete(chatId);
      await this.sendLatestMessagesForWorkspace(chatId, sess.selectedWorkspaceId);
      return;
    }

    if (text === REPLY_BTN_NEW_CHAT || text === '/newchat') {
      if (!sess.selectedWorkspaceId || !this.getWorkspace(sess.selectedWorkspaceId)) {
        await this.sendIdeSelectorMenu(chatId, userId, '🗂 <b>Select a Workspace first</b>');
        return;
      }
      sess.currentView = 'NEW_CHAT';
      sess.lastWorkspaceMenuMessageId = null;
      this.lastWorkspaceMenuByChat.delete(chatId);
      sess.lastSettingsMenuMessageId = null;
      this.lastSettingsMenuByChat.delete(chatId);
      await this.activateNewChat(chatId, sess.selectedWorkspaceId);
      return;
    }

    if (text === '/stop') {
      this.pendingSettingsInputByChat.delete(chatKeyStr);
      if (!sess.selectedWorkspaceId || !this.getWorkspace(sess.selectedWorkspaceId)) {
        await this.sendIdeSelectorMenu(chatId, userId, '🗂 <b>Select a Workspace first</b>');
        return;
      }
      await this.#stopAgentForWorkspace(chatId, sess.selectedWorkspaceId, msg.message_id);
      return;
    }

    // ── Pending Project Settings Input (Branch) ────────────────────────────
    const pendingSettings = this.pendingSettingsInputByChat.get(chatKeyStr);
    if (pendingSettings && text) {
      const targetWs = this.getWorkspace(pendingSettings.wsId);
      if (!targetWs) {
        this.pendingSettingsInputByChat.delete(chatKeyStr);
      } else if (pendingSettings.type === 'BRANCH') {
        await this.handleProjectBranchSubmitted(
          chatId,
          userId,
          targetWs,
          text,
          pendingSettings.messageId
        );
        return;
      }
    }

    // ── Ensure a Workspace is selected ───────────────────────────────────────
    const ws = sess.selectedWorkspaceId ? this.getWorkspace(sess.selectedWorkspaceId) : null;
    if (!ws) {
      await this.sendIdeSelectorMenu(chatId, userId, '🗂 <b>Select a Workspace first</b>');
      return;
    }
    sess.currentView = 'CHAT';
    sess.lastWorkspaceMenuMessageId = null;
    this.lastWorkspaceMenuByChat.delete(chatId);
    sess.lastSettingsMenuMessageId = null;
    this.lastSettingsMenuByChat.delete(chatId);

    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    // ── Custom Branch Text Input (during AWAITING_CUSTOM_BRANCH) ─────────────
    if (st.phase === 'AWAITING_CUSTOM_BRANCH') {
      if (!text) {
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `🌿 Type a valid git branch name for <b>${escapeHtml(wsLabel)}</b>:`,
          replyMarkup: {
            inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        return;
      }
      await this.handleCustomBranchSubmitted(chatId, ws, text);
      return;
    }

    // ── Add Fix Prompt Input (during AWAITING_FIX_PROMPT) ────────────────────
    if (st.phase === 'AWAITING_FIX_PROMPT') {
      const incomingAttachment = this.extractIncomingAttachment(msg);
      if (incomingAttachment) {
        try {
          const saved = await this.downloadAttachment(incomingAttachment, ws.id);
          if (saved && st.pendingPhotos.length < MAX_FILES_PER_TURN) {
            st.pendingPhotos.push(saved);
            await this.configStore.saveState();
          }
        } catch {}
      }
      if (!text && st.pendingPhotos.length === 0) {
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `➕ Reply with what to fix or modify in <b>${escapeHtml(wsLabel)}</b>:`,
          replyMarkup: {
            inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        return;
      }
      await this.handleFixPromptSubmitted(chatId, ws, text, senderName);
      return;
    }

    // ── Allow queuing message in any non-idle stage ──────────────────────────
    if (st.phase !== 'IDLE' && st.phase !== 'SELECT_CHAT') {
      const incomingAttachment = this.extractIncomingAttachment(msg);
      if (!incomingAttachment && !text) {
        if (st.phase === 'RUNNING_AGENT') {
          const { text: agentText, replyToMessageId } = this.#buildRunningAgentNotice(wsLabel, st);
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: agentText,
            replyMarkup: this.#buildRunningAgentReplyMarkup(ws, st),
            replyToMessageId
          });
        } else if (
          st.phase === 'RUNNING_JENKINS' ||
          st.phase === 'RUNNING_PROD_JENKINS' ||
          st.phase === 'RUNNING_REVERT_JENKINS' ||
          st.runningJenkins
        ) {
          const runningText = this.isRunningLocalCommandState(st)
            ? `⏳ Running ${this.formatLocalRepoCommandPhraseHtml(this.getRunningLocalCommandRepoNames(st, ws))} for <b>${escapeHtml(wsLabel)}</b>.`
            : `⏳ Jenkins deployment is currently running for <b>${escapeHtml(wsLabel)}</b>.`;
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: runningText
          });
        } else {
          await this.sendCurrentWorkspaceGatePrompt(
            chatId,
            ws,
            `⚠️ <b>${escapeHtml(wsLabel)}</b> is currently in step <code>${escapeHtml(st.phase)}</code>.\n\nComplete the action below (or tap <b>${REPLY_BTN_SWITCH_WORKSPACE}</b> to work in another Workspace):`
          );
        }
        return;
      }

      let savedPhoto = null;
      if (incomingAttachment) {
        const destBase = path.join(
          this.configStore.uploadsDir,
          `${ws.id}-queued-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
        );
        try {
          const savedPath = await this.telegram.downloadFile(
            incomingAttachment.fileId,
            destBase,
            incomingAttachment.preferredExt
          );
          savedPhoto = {
            id: `f_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
            kind: incomingAttachment.kind || 'photo',
            path: savedPath,
            fileName: path.basename(savedPath),
            originalName:
              incomingAttachment.displayName &&
              incomingAttachment.displayName !== 'photo.jpg' &&
              incomingAttachment.displayName !== 'file'
                ? incomingAttachment.displayName
                : path.basename(savedPath),
            chatId,
            noticeMessageId: null
          };
        } catch (dlErr) {
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `❌ Failed to download file from Telegram: ${escapeHtml(dlErr.message)}`
          });
          return;
        }
      }

      // If media_group_id is present, attach additional photos/text to an existing candidate for this group
      if (msg.media_group_id) {
        const existingGroupCandidate = this.#findRecentPendingCandidate(
          st,
          ws.id,
          (cVal) => cVal.mediaGroupId === msg.media_group_id
        );
        if (existingGroupCandidate) {
          if (savedPhoto && existingGroupCandidate.photos.length < MAX_FILES_PER_TURN) {
            existingGroupCandidate.photos.push(savedPhoto);
          }
          if (text) {
            existingGroupCandidate.text = existingGroupCandidate.text
              ? `${existingGroupCandidate.text}\n${text}`
              : text;
          }
          this.#savePendingQueueCandidate(st, existingGroupCandidate);
          await this.configStore.saveState();
          return;
        }
      }

      const promptText = text || '';
      const nowMs = this.nowProvider().getTime();
      let mergedPhotos = savedPhoto ? [savedPhoto] : [];

      // Coalesce captionless files/photos followed by more files/photos or the task message
      const recentAttachmentOnlyCandidate = this.#findRecentPendingCandidate(st, ws.id, (cVal) => {
        if (String(cVal.chatId) !== String(chatId)) return false;
        if (msg.media_group_id && !cVal.awaitingTaskText) return false;
        if (cVal.text || !Array.isArray(cVal.photos) || cVal.photos.length === 0) return false;
        const ageMs = nowMs - new Date(cVal.createdAt || 0).getTime();
        const ttlMs = cVal.awaitingTaskText ? 15 * 60_000 : 120_000;
        return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ttlMs;
      });

      // When a document/file is auto-sent without caption (or while a document is waiting for its task message),
      // hold up to MAX_FILES_PER_TURN files/photos with a single "Remove File" button until the task message arrives!
      const isDocumentWaitingForTask =
        !promptText &&
        Boolean(
          incomingAttachment?.kind === 'document' || recentAttachmentOnlyCandidate?.awaitingTaskText
        );

      if (isDocumentWaitingForTask) {
        const targetCandidate =
          recentAttachmentOnlyCandidate || {
            id: `q_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
            wsId: ws.id,
            chatId,
            userMessageId: msg.message_id || null,
            promptMessageId: null,
            noticeMessageIds: [],
            awaitingTaskText: true,
            text: '',
            photos: [],
            mediaGroupId: msg.media_group_id || null,
            user: senderName,
            createdAt: this.nowProvider().toISOString()
          };
        targetCandidate.awaitingTaskText = true;
        if (msg.media_group_id) {
          targetCandidate.mediaGroupId = msg.media_group_id;
        }
        targetCandidate.createdAt = this.nowProvider().toISOString();

        if (savedPhoto) {
          if (targetCandidate.photos.length >= MAX_FILES_PER_TURN) {
            await fsp.rm(savedPhoto.path, { force: true }).catch(() => {});
            await this.#sendWorkspaceMessage(ws, {
              chatId,
              text:
                `⚠️ <b>Maximum ${MAX_FILES_PER_TURN} files or photos allowed at once</b> (${targetCandidate.photos.length}/${MAX_FILES_PER_TURN} already attached for <b>${escapeHtml(wsLabel)}</b>).\n\n` +
                `Send your task message explaining what to do, or remove an attached file first.`
            });
            return;
          }
          targetCandidate.photos.push(savedPhoto);
        }

        this.#savePendingQueueCandidate(st, targetCandidate);
        await this.configStore.saveState();

        const count = targetCandidate.photos.length;
        const remaining = MAX_FILES_PER_TURN - count;
        const isDoc = savedPhoto?.kind === 'document';
        const displayFileName = savedPhoto?.originalName || savedPhoto?.fileName || 'file';
        const headerLine = isDoc
          ? `📎 <b>File attached (${count}/${MAX_FILES_PER_TURN}):</b> <code>${escapeHtml(displayFileName)}</code> for <b>${escapeHtml(wsLabel)}</b>.`
          : `🖼 <b>Photo attached (${count}/${MAX_FILES_PER_TURN})</b> for <b>${escapeHtml(wsLabel)}</b>.`;
        const moreHint =
          remaining > 0
            ? `You can attach up to <b>${remaining}</b> more ${remaining === 1 ? 'file or photo' : 'files or photos'}, and send your task message explaining what to do:`
            : `Maximum ${MAX_FILES_PER_TURN} files/photos attached. Now send your task message explaining what to do:`;

        const sentHoldNotice = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `${headerLine}\n\n${moreHint}`,
          replyMarkup: savedPhoto
            ? {
                inline_keyboard: [
                  [
                    {
                      text: '🗑 Remove File',
                      callback_data: `file:qrm:${ws.id}:${targetCandidate.id}:${savedPhoto.id}`
                    }
                  ]
                ]
              }
            : undefined,
          replyToMessageId: msg.message_id || undefined
        });
        if (sentHoldNotice?.message_id) {
          if (savedPhoto) savedPhoto.noticeMessageId = sentHoldNotice.message_id;
          targetCandidate.noticeMessageIds = [
            ...(Array.isArray(targetCandidate.noticeMessageIds) ? targetCandidate.noticeMessageIds : []),
            sentHoldNotice.message_id
          ];
          this.#savePendingQueueCandidate(st, targetCandidate);
          await this.configStore.saveState();
        }
        return;
      }

      if (recentAttachmentOnlyCandidate) {
        if (savedPhoto && !promptText && recentAttachmentOnlyCandidate.photos.length < MAX_FILES_PER_TURN) {
          recentAttachmentOnlyCandidate.photos.push(savedPhoto);
          recentAttachmentOnlyCandidate.createdAt = this.nowProvider().toISOString();
          this.#savePendingQueueCandidate(st, recentAttachmentOnlyCandidate);
          await this.configStore.saveState();
          return;
        }
        if (promptText) {
          const combinedFromHold = [...recentAttachmentOnlyCandidate.photos];
          if (savedPhoto && combinedFromHold.length < MAX_FILES_PER_TURN) {
            combinedFromHold.push(savedPhoto);
          } else if (savedPhoto) {
            await fsp.rm(savedPhoto.path, { force: true }).catch(() => {});
          }
          mergedPhotos = combinedFromHold;
          const noticeIdsToClear = new Set([
            ...(recentAttachmentOnlyCandidate.promptMessageId
              ? [recentAttachmentOnlyCandidate.promptMessageId]
              : []),
            ...(Array.isArray(recentAttachmentOnlyCandidate.noticeMessageIds)
              ? recentAttachmentOnlyCandidate.noticeMessageIds
              : []),
            ...recentAttachmentOnlyCandidate.photos.map((p) => p?.noticeMessageId).filter(Boolean)
          ]);
          for (const nId of noticeIdsToClear) {
            await this.telegram.clearInlineButtons(chatId, nId).catch(() => {});
          }
          this.#deletePendingQueueCandidate(st, recentAttachmentOnlyCandidate.id);
        }
      }

      const candidateId = `q_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
      const candidateRecord = {
        id: candidateId,
        wsId: ws.id,
        chatId,
        userMessageId: msg.message_id || null,
        promptMessageId: null,
        text: promptText,
        photos: mergedPhotos,
        mediaGroupId: msg.media_group_id || null,
        user: senderName,
        createdAt: this.nowProvider().toISOString()
      };
      this.#savePendingQueueCandidate(st, candidateRecord);
      await this.configStore.saveState();

      const isJenkinsRunning = Boolean(
        st.runningJenkins ||
        st.phase === 'RUNNING_JENKINS' ||
        st.phase === 'RUNNING_PROD_JENKINS' ||
        st.phase === 'RUNNING_REVERT_JENKINS'
      );

      let sentCandidatePrompt = null;
      if (st.phase === 'RUNNING_AGENT') {
        const { text: agentText } = this.#buildRunningAgentNotice(wsLabel, st);
        sentCandidatePrompt = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: agentText,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '📥 Queue Message', callback_data: `agent:queue:${ws.id}:${candidateId}` }
              ]
            ]
          },
          replyToMessageId: msg.message_id || undefined
        });
      } else if (st.phase === 'AWAITING_COMMIT_CHOICE' || st.phase === 'AWAITING_FIX_PROMPT') {
        const isDirectReplyToPrompt = Boolean(
          msg.reply_to_message &&
          this.isWorkspacePromptMessage(ws.id, chatId, msg.reply_to_message.message_id)
        );

        if (isDirectReplyToPrompt) {
          this.#deletePendingQueueCandidate(st, candidateId);
          await this.configStore.saveState();
          st.pendingPhotos = mergedPhotos;
          await this.startAgentTurn(chatId, ws, promptText, {
            isAddFix: true,
            user: senderName,
            replyToMessageId: msg.message_id || null
          });
          return;
        }

        const waitingCount = Array.isArray(st.messageQueue) ? st.messageQueue.length : 0;
        sentCandidatePrompt = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `⚠️ <b>${escapeHtml(wsLabel)}</b> is waiting for your commit choice` +
            (waitingCount > 0 ? ` (${waitingCount} message${waitingCount === 1 ? '' : 's'} waiting in queue)` : '') +
            `.\n\n` +
            `• Tap <b>Apply as Fix</b> to run this immediately before queued messages and update uncommitted changes.\n` +
            `• Tap <b>Queue Message</b> to queue it to run after current turn and existing queued messages:`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '🔧 Apply as Fix (Run Now)', callback_data: `agent:fix:${ws.id}:${candidateId}` }
              ],
              [
                { text: '📥 Queue Message (Run Later)', callback_data: `agent:queue:${ws.id}:${candidateId}` }
              ]
            ]
          },
          replyToMessageId: msg.message_id || undefined
        });
        if (!this.#shouldSuppressDuplicateGateNotice(ws.id, msg.media_group_id)) {
          await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
        }
      } else if (isJenkinsRunning && !this.#isParallelTurnActive(ws.id, st)) {
        const isLocalCmd = this.isRunningLocalCommandState(st);
        const localPhraseHtml = isLocalCmd
          ? this.formatLocalRepoCommandPhraseHtml(this.getRunningLocalCommandRepoNames(st, ws))
          : '';
        sentCandidatePrompt = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: isLocalCmd
            ? `⏳ Running ${localPhraseHtml} in <b>${escapeHtml(wsLabel)}</b>.\n\n` +
              `Start this message with AI in parallel?`
            : `⏳ Jenkins deployment is currently running in <b>${escapeHtml(wsLabel)}</b>.\n\n` +
              `Start this message with AI in parallel with Jenkins?`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '✅ Yes, Start', callback_data: `agent:queue:${ws.id}:${candidateId}` }
              ]
            ]
          },
          replyToMessageId: msg.message_id || undefined
        });
      } else {
        sentCandidatePrompt = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `⚠️ <b>${escapeHtml(wsLabel)}</b> is currently in step <code>${escapeHtml(st.phase)}</code>.\n\n` +
            `Complete the action below, or queue this message to run next:`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '📥 Queue Message', callback_data: `agent:queue:${ws.id}:${candidateId}` }
              ]
            ]
          },
          replyToMessageId: msg.message_id || undefined
        });
        if (!this.#shouldSuppressDuplicateGateNotice(ws.id, msg.media_group_id)) {
          await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
        }
      }

      if (sentCandidatePrompt?.message_id) {
        candidateRecord.promptMessageId = sentCandidatePrompt.message_id;
        this.#savePendingQueueCandidate(st, candidateRecord);
        await this.configStore.saveState();
      }
      return;
    }

    // Same Chat is the default option: if user didn't tap any button in SELECT_CHAT and starts typing/uploading, auto-continue Same Chat!
    if (st.phase === 'SELECT_CHAT') {
      if (!st.conversationId) {
        const recent = await discoverRecentWorkspaceConversations(
          this.configStore.config.antigravityBrainDir,
          ws.path,
          { maxResults: 1 }
        );
        if (recent.length > 0) {
          st.conversationId = recent[0].conversationId;
          st.continueLatest = false;
        } else {
          st.continueLatest = true;
        }
      }
      st.phase = 'IDLE';
      await this.configStore.saveState();
    }

    // ── Handle Single / Multi-File (Album) Uploads + Split Big Text Prompts ──
    const incomingAttachment = this.extractIncomingAttachment(msg);
    if (!incomingAttachment && !text) return;

    const existingBatch = this.pendingInputBatches.get(ws.id);
    const hasMediaGroup = Boolean(msg.media_group_id);
    const isBigSplitChunk = !incomingAttachment && text.length >= BIG_MESSAGE_SPLIT_THRESHOLD;
    const shouldCoalesce = Boolean(existingBatch || hasMediaGroup || isBigSplitChunk);

    if (shouldCoalesce) {
      await this.#enqueueInputBatchPart(chatId, ws, st, incomingAttachment, text, msg.message_id, senderName);
      return;
    }

    if (incomingAttachment) {
      const isDocumentUpload = incomingAttachment.kind === 'document';
      const hasExistingDocument = Array.isArray(st.pendingPhotos)
        ? st.pendingPhotos.some((p) => p?.kind === 'document')
        : false;

      if (st.pendingPhotos.length >= MAX_FILES_PER_TURN) {
        if (text) {
          await this.startAgentTurn(chatId, ws, text, {
            extraNotice: `⚠️ Max ${MAX_FILES_PER_TURN} files allowed at once — kept the ${MAX_FILES_PER_TURN} already-attached files and skipped 1 extra file.`,
            replyToMessageId: msg.message_id || null,
            user: senderName
          });
          return;
        }
        if (isDocumentUpload || hasExistingDocument) {
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `⚠️ <b>Maximum ${MAX_FILES_PER_TURN} files or photos allowed at once</b> (${st.pendingPhotos.length}/${MAX_FILES_PER_TURN} already attached for <b>${escapeHtml(wsLabel)}</b>).\n\n` +
              `Send your task message explaining what to do to process these ${MAX_FILES_PER_TURN} attached items, or remove a file first:`,
            replyMarkup: {
              inline_keyboard: [
                [{ text: '🗑 Remove File', callback_data: `file:rm:${ws.id}:last` }]
              ]
            },
            replyToMessageId: msg.message_id || undefined
          });
          return;
        }
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `⚠️ <b>Maximum ${MAX_FILES_PER_TURN} files allowed at once</b> (${st.pendingPhotos.length}/${MAX_FILES_PER_TURN} already attached for <b>${escapeHtml(wsLabel)}</b>).\n\n` +
            `Type your message to run with these ${MAX_FILES_PER_TURN} files, or tap <b>🗑 Clear Photo(s)</b> first:`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '▶️ Run with Photo Only', callback_data: `photo:run:${ws.id}` },
                { text: '🗑 Clear Photo(s)', callback_data: `photo:clr:${ws.id}` }
              ]
            ]
          }
        });
        return;
      }

      const destBase = path.join(
        this.configStore.uploadsDir,
        `${ws.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
      );
      let savedPath;
      try {
        savedPath = await this.telegram.downloadFile(
          incomingAttachment.fileId,
          destBase,
          incomingAttachment.preferredExt
        );
      } catch (dlErr) {
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `❌ Failed to download file from Telegram: ${escapeHtml(dlErr.message)}`
        });
        return;
      }

      const baseName = path.basename(savedPath);
      const savedItem = {
        id: `f_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        kind: incomingAttachment.kind || 'photo',
        path: savedPath,
        fileName: baseName,
        originalName:
          incomingAttachment.displayName &&
          incomingAttachment.displayName !== 'photo.jpg' &&
          incomingAttachment.displayName !== 'file'
            ? incomingAttachment.displayName
            : baseName,
        chatId,
        noticeMessageId: null
      };
      st.pendingPhotos.push(savedItem);
      await this.configStore.saveState();

      // Attachment WITH task caption/text -> combine all pending files/photos + text and execute!
      if (text) {
        await this.startAgentTurn(chatId, ws, text, {
          replyToMessageId: msg.message_id || null,
          user: senderName
        });
        return;
      }

      // Single file/photo WITHOUT caption -> hold up to MAX_FILES_PER_TURN (10) files/photos for task prompt
      const remaining = MAX_FILES_PER_TURN - st.pendingPhotos.length;

      if (isDocumentUpload || hasExistingDocument) {
        const displayFileName = savedItem.originalName || savedItem.fileName;
        const headerLine = isDocumentUpload
          ? `📎 <b>File attached (${st.pendingPhotos.length}/${MAX_FILES_PER_TURN}):</b> <code>${escapeHtml(displayFileName)}</code> for <b>${escapeHtml(wsLabel)}</b>.`
          : `🖼 <b>Photo attached (${st.pendingPhotos.length}/${MAX_FILES_PER_TURN})</b> for <b>${escapeHtml(wsLabel)}</b>.`;
        const moreHint =
          remaining > 0
            ? `You can attach up to <b>${remaining}</b> more ${remaining === 1 ? 'file or photo' : 'files or photos'}, and send your task message explaining what to do:`
            : `Maximum ${MAX_FILES_PER_TURN} files/photos attached. Now send your task message explaining what to do:`;

        const sentNotice = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `${headerLine}\n\n${moreHint}`,
          replyMarkup: {
            inline_keyboard: [
              [{ text: '🗑 Remove File', callback_data: `file:rm:${ws.id}:${savedItem.id}` }]
            ]
          },
          replyToMessageId: msg.message_id || undefined
        });
        if (sentNotice?.message_id) {
          savedItem.noticeMessageId = sentNotice.message_id;
          await this.configStore.saveState();
        }
        return;
      }

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `🖼 <b>Photo attached (${st.pendingPhotos.length})</b> <i>(max ${MAX_FILES_PER_TURN})</i> for <b>${escapeHtml(wsLabel)}</b>.\n\n` +
          `Now type your message explaining what to do${remaining > 0 ? ` (or attach up to ${remaining} more)` : ''}:`,
        replyMarkup: {
          inline_keyboard: [
            [
              { text: '▶️ Run with Photo Only', callback_data: `photo:run:${ws.id}` },
              { text: '🗑 Clear Photo(s)', callback_data: `photo:clr:${ws.id}` }
            ]
          ]
        }
      });
      return;
    }

    await this.startAgentTurn(chatId, ws, text, {
      replyToMessageId: msg.message_id || null,
      user: senderName
    });
  }

  async downloadAttachment(incomingAttachment, wsId, { prefix = '' } = {}) {
    if (!incomingAttachment || !incomingAttachment.fileId) return null;
    const tag = prefix ? `${wsId}-${prefix}` : wsId;
    const destBase = path.join(
      this.configStore.uploadsDir,
      `${tag}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    );
    const savedPath = await this.telegram.downloadFile(
      incomingAttachment.fileId,
      destBase,
      incomingAttachment.preferredExt
    );
    const baseName = path.basename(savedPath);
    return {
      id: `f_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      kind: incomingAttachment.kind || 'photo',
      path: savedPath,
      fileName: baseName,
      originalName:
        incomingAttachment.displayName &&
        incomingAttachment.displayName !== 'photo.jpg' &&
        incomingAttachment.displayName !== 'file'
          ? incomingAttachment.displayName
          : baseName
    };
  }

  extractIncomingAttachment(msg) {
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      // Highest resolution photo is last in Telegram's photo array
      return {
        kind: 'photo',
        fileId: msg.photo[msg.photo.length - 1].file_id,
        preferredExt: '.jpg',
        displayName: 'photo.jpg'
      };
    }
    if (msg.document && msg.document.file_id) {
      const rawName = String(msg.document.file_name || '').trim();
      const ext = rawName ? path.extname(rawName) : '';
      const isImg = typeof msg.document.mime_type === 'string' && msg.document.mime_type.startsWith('image/');
      return {
        kind: 'document',
        fileId: msg.document.file_id,
        preferredExt: ext || (isImg ? '.png' : ''),
        displayName: rawName || 'file'
      };
    }
    return null;
  }

  #shouldSuppressDuplicateGateNotice(wsId, mediaGroupId = null) {
    const nowMs = Date.now();
    const prev = this.lastGateNoticeByWs.get(wsId);
    if (prev) {
      if (mediaGroupId && prev.mediaGroupId === String(mediaGroupId)) {
        prev.atMs = nowMs;
        return true;
      }
      if (nowMs - prev.atMs < 2500) {
        return true;
      }
    }
    this.lastGateNoticeByWs.set(wsId, {
      atMs: nowMs,
      mediaGroupId: mediaGroupId ? String(mediaGroupId) : null
    });
    return false;
  }

  #buildRunningAgentNotice(wsLabel, st) {
    if (st.activeTurn?.isAutoCommitFix) {
      const jobLine =
        st.activeTurn?.failedJobLabel && st.activeTurn.failedJobLabel !== 'Jenkins build'
          ? `\n\n🔨 <b>Jenkins Error Fix:</b> <code>${escapeHtml(st.activeTurn.failedJobLabel)}</code>`
          : '';
      const text = `🔧 Antigravity is currently fixing the Jenkins build error in <b>${escapeHtml(wsLabel)}</b>.${jobLine}`;
      return { text, promptSnippet: jobLine, replyToMessageId: st.activeTurn?.statusMessageId || undefined };
    }
    const activePrompt =
      st.activeTurn?.prompt ||
      st.activeTurn?.promptText ||
      st.activeTurn?.queueInfo?.promptText ||
      '';
    const isPhotoOnly = activePrompt === '(Photo prompt)';
    const previewPrompt = isPhotoOnly
      ? (st.activeTurn?.photoCount ? `[Attached ${st.activeTurn.photoCount} file(s)]` : '(Photo attached)')
      : (activePrompt.length > 140 ? activePrompt.slice(0, 137) + '…' : activePrompt);
    const qInfo = st.activeTurn?.queueInfo;
    const qTag = qInfo?.queueTag || (qInfo?.queueNumber ? `#${qInfo.queueNumber}` : '');
    const reqHeader = qTag
      ? `📥 <b>Queued Request (${qTag})</b>`
      : `💬 <b>Active Request</b>`;
    const promptSnippet = previewPrompt
      ? `\n\n${reqHeader}\n<i>"${escapeHtml(previewPrompt)}"</i>`
      : '';
    const text = `⏳ Antigravity agent is currently running in <b>${escapeHtml(wsLabel)}</b>.${promptSnippet}`;
    const replyToMessageId = st.activeTurn?.userMessageId || st.activeTurn?.statusMessageId || undefined;
    return { text, promptSnippet, replyToMessageId };
  }

  #formatToolArgsSummary(args) {
    if (!args || typeof args !== 'object') return '';
    try {
      const keys = Object.keys(args);
      if (keys.length === 0) return '';
      const parts = [];
      for (const k of keys.slice(0, 4)) {
        let val = args[k];
        if (typeof val === 'string') {
          val = val.length > 60 ? `${val.slice(0, 57)}…` : val;
        } else if (typeof val === 'object' && val !== null) {
          val = JSON.stringify(val);
          val = val.length > 40 ? `${val.slice(0, 37)}…` : val;
        }
        parts.push(`${k}: ${val}`);
      }
      return parts.join(', ');
    } catch {
      return '';
    }
  }

  #buildQueuedExecutionNotice(
    wsLabel,
    nextItem,
    { reason = 'skipping_jenkins', chatId = null, waitingCount = null, localCommandPhrase = '' } = {}
  ) {
    const queueNum = nextItem.queueNumber || 1;
    const waitingSuffix = typeof waitingCount === 'number' && waitingCount > 0
      ? `/${waitingCount} waiting`
      : '';
    const queueTag = `#${queueNum}${waitingSuffix}`;
    const previewText = nextItem.text
      ? (nextItem.text.length > 140 ? nextItem.text.slice(0, 137) + '…' : nextItem.text)
      : (nextItem.photos?.length ? `[${nextItem.photos.length} file(s)]` : '(Message)');

    let anchorLink = '';
    const anchorMsgId = nextItem.userMessageId || nextItem.queueMessageId || null;
    if (chatId && String(chatId).startsWith('-100') && anchorMsgId) {
      const channelId = String(chatId).slice(4);
      anchorLink = `\n🔗 <a href="https://t.me/c/${channelId}/${anchorMsgId}">Go to initial request</a>`;
    }

    let reasonHeader = '';
    if (reason === 'skipping_jenkins') {
      reasonHeader = `⏭️ <i>Skipping Jenkins deploy for previous message — executing queued message (${queueTag}) next…</i>`;
    } else if (reason === 'discarded') {
      reasonHeader = `🗑 Discarded uncommitted changes in <b>${escapeHtml(wsLabel)}</b> (did not commit).\n\n⏭️ <i>Executing queued message (${queueTag}) next…</i>`;
    } else if (reason === 'no_changes') {
      reasonHeader = `ℹ️ <b>No files were changed in ${escapeHtml(wsLabel)}.</b>\n\n⏭️ <i>Executing queued message (${queueTag}) next…</i>`;
    } else if (reason === 'confirmed') {
      reasonHeader = `⏭️ <i>Executing queued message (${queueTag}) next…</i>`;
    } else if (reason === 'immediate') {
      reasonHeader = `▶️ <b>Starting queued message (${queueTag}) now…</b>`;
    } else if (reason === 'parallel_jenkins') {
      reasonHeader = localCommandPhrase
        ? `🚀 <b>Triggered Antigravity agent in parallel while running ${escapeHtml(localCommandPhrase)} (${queueTag})…</b>`
        : `🚀 <b>Triggered Antigravity agent in parallel with Jenkins deployment (${queueTag})…</b>`;
    } else if (reason === 'app_startup') {
      reasonHeader = `▶️ <i>App started — automatically executing queued message (${queueTag})…</i>`;
    } else if (reason === 'previous_failed') {
      reasonHeader = `⏭️ <i>Executing next queued message (${queueTag})…</i>`;
    }

    const text =
      `${reasonHeader}\n\n` +
      `📥 <b>Queued Request (${queueTag})</b>\n` +
      `<i>"${escapeHtml(previewText)}"</i>` +
      anchorLink;

    return {
      text,
      reasonHeader,
      previewText,
      anchorLink,
      queueNum,
      queueTag,
      waitingCount,
      anchorMsgId
    };
  }

  #findQueuedMessageTarget(wsId, itemId) {
    if (!itemId) return null;
    if (wsId) {
      const ws = this.getWorkspace(wsId);
      if (ws) {
        const st = this.configStore.getWorkspaceState(ws.id);
        const queueIndex = Array.isArray(st.messageQueue)
          ? st.messageQueue.findIndex((entry) => entry && entry.id === itemId)
          : -1;
        if (queueIndex !== -1) {
          return { ws, st, queueIndex, item: st.messageQueue[queueIndex] };
        }
      }
    }

    const workspacesMap = this.configStore.state?.workspaces || {};
    const configuredWorkspaces = this.configStore.config?.workspaces || [];
    for (const [stateKey, wsState] of Object.entries(workspacesMap)) {
      if (!Array.isArray(wsState?.messageQueue)) continue;
      const queueIndex = wsState.messageQueue.findIndex((entry) => entry && entry.id === itemId);
      if (queueIndex !== -1) {
        const lowerKey = stateKey.toLowerCase();
        const ws =
          this.getWorkspace(stateKey) ||
          configuredWorkspaces.find(
            (w) =>
              w?.id?.toLowerCase() === lowerKey ||
              w?.path?.toLowerCase().endsWith('/' + lowerKey)
          ) || { id: stateKey, label: stateKey };
        return { ws, st: wsState, queueIndex, item: wsState.messageQueue[queueIndex] };
      }
    }
    return null;
  }

  #buildQueuedMessageTelegramCard(ws, st, item) {
    const wsLabel = this.getWorkspaceLabel(ws);
    const queuePos = item.queueNumber || 1;
    const maxPreviewLen = item.editedAt ? 280 : 140;
    const rawText = String(item.text || '');
    const preview = rawText
      ? (rawText.length > maxPreviewLen ? rawText.slice(0, maxPreviewLen - 3) + '…' : rawText)
      : (item.photos?.length ? `[${item.photos.length} file(s)]` : '(Message)');
    const editedBadge = item.editedAt ? ' <i>(edited)</i>' : '';
    const isAgentActive = Boolean(this.runtime.get(ws.id)?.abortAgent || st.phase === 'RUNNING_AGENT');

    const showRunAsFix = st.phase === 'AWAITING_COMMIT_CHOICE' || st.phase === 'AWAITING_FIX_PROMPT';
    const statusLine = isAgentActive
      ? 'It will be executed before Jenkins deployment once the current agent finishes.'
      : 'It will be executed once you complete or skip the current step.';
    return {
      preview,
      text: this.#withHashtagFooter(
        ws,
        `📥 <b>Message queued (#${queuePos}) for ${escapeHtml(wsLabel)}${editedBadge}</b>\n` +
          `<i>"${escapeHtml(preview)}"</i>\n\n` +
          `${statusLine}`
      ),
      replyMarkup: this.#buildQueuedMessageReplyMarkup(ws, st, item.id, {
        includeRunAsFix: !isAgentActive && showRunAsFix
      })
    };
  }

  async editQueuedMessage(wsId, itemId, newText) {
    const target = this.#findQueuedMessageTarget(wsId, itemId);
    if (!target) {
      return { ok: false, reason: 'not_found' };
    }
    const { ws, st, item } = target;
    const wsLabel = this.getWorkspaceLabel(ws);
    const cleaned = String(newText ?? '').trim();
    if (!cleaned && (!Array.isArray(item.photos) || item.photos.length === 0)) {
      return { ok: false, reason: 'empty_text' };
    }

    item.text = cleaned;
    item.editedAt = this.nowProvider().toISOString();
    await this.configStore.saveState();

    const card = this.#buildQueuedMessageTelegramCard(ws, st, item);
    if (item.chatId && item.queueMessageId) {
      await this.#editWorkspaceMessage(ws, {
        chatId: item.chatId,
        messageId: item.queueMessageId,
        text: card.text,
        replyMarkup: card.replyMarkup
      }).catch(() => {});
    }

    this.log(
      'agent',
      `Edited queued message (#${item.queueNumber || 1}) for workspace "${wsLabel}": ${card.preview}`,
      wsLabel
    );
    return { ok: true, item };
  }

  async deleteQueuedMessage(wsId, itemId, fallbackMeta = {}) {
    const target = this.#findQueuedMessageTarget(wsId, itemId);
    if (!target) {
      if (fallbackMeta?.chatId && fallbackMeta?.queueMessageId) {
        await this.telegram.deleteMessage(fallbackMeta.chatId, fallbackMeta.queueMessageId).catch(() => {});
        if (fallbackMeta.userMessageId) {
          await this.telegram.deleteMessage(fallbackMeta.chatId, fallbackMeta.userMessageId).catch(() => {});
        }
      }
      return { ok: false, reason: 'not_found' };
    }

    const { ws, st, queueIndex } = target;
    const wsLabel = this.getWorkspaceLabel(ws);
    const [removedItem] = st.messageQueue.splice(queueIndex, 1);
    st.messageQueue.forEach((qItem, idx) => {
      qItem.queueNumber = idx + 1;
    });
    await this.configStore.saveState();

    const preview = removedItem.text
      ? (removedItem.text.length > 70 ? removedItem.text.slice(0, 67) + '…' : removedItem.text)
      : (removedItem.photos?.length ? `[${removedItem.photos.length} file(s)]` : '(Message)');

    const targetChatId = removedItem.chatId || fallbackMeta?.chatId;
    const targetQueueMessageId = removedItem.queueMessageId || fallbackMeta?.queueMessageId;
    const targetUserMessageId = removedItem.userMessageId || fallbackMeta?.userMessageId;

    if (targetChatId && targetQueueMessageId) {
      const deleted = await this.telegram.deleteMessage(targetChatId, targetQueueMessageId).catch(() => false);
      if (!deleted) {
        await this.#editWorkspaceMessage(ws, {
          chatId: targetChatId,
          messageId: targetQueueMessageId,
          text:
            `🗑 <b>Removed from queue for ${escapeHtml(wsLabel)}</b>\n` +
            `<i>"${escapeHtml(preview)}"</i>\n\n` +
            `This message was removed and will not be executed.`,
          replyMarkup: { inline_keyboard: [] }
        }).catch(() => {});
      }
    }
    if (targetChatId && targetUserMessageId) {
      await this.telegram.deleteMessage(targetChatId, targetUserMessageId).catch(() => {});
    }

    for (const remaining of st.messageQueue) {
      if (remaining?.chatId && remaining?.queueMessageId) {
        const card = this.#buildQueuedMessageTelegramCard(ws, st, remaining);
        await this.#editWorkspaceMessage(ws, {
          chatId: remaining.chatId,
          messageId: remaining.queueMessageId,
          text: card.text,
          replyMarkup: card.replyMarkup
        }).catch(() => {});
      }
    }

    this.log('agent', `Deleted queued message from workspace "${wsLabel}": ${preview}`, wsLabel);
    return { ok: true, removedItem };
  }

  async processExternalQueueActions() {
    const dataDir = this.configStore?.dataDir;
    if (!dataDir) return 0;

    const runDrain = async () => {
      const actionsDir = path.join(dataDir, 'queue-actions');
      let entries;
      try {
        entries = await fsp.readdir(actionsDir);
      } catch {
        return 0;
      }

      const jsonFiles = entries
        .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
        .sort();
      if (jsonFiles.length === 0) return 0;

      let processed = 0;
      for (const fileName of jsonFiles) {
        const fullPath = path.join(actionsDir, fileName);
        let raw;
        try {
          raw = await fsp.readFile(fullPath, 'utf8');
        } catch {
          continue;
        }
        await fsp.unlink(fullPath).catch(() => {});

        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          continue;
        }
        if (!payload || typeof payload !== 'object') continue;

        const action = String(payload.action || '').toLowerCase();
        const wsId = payload.workspaceId || '';
        const itemId = payload.itemId || '';

        if (action === 'turn_action') {
          if (wsId) {
            try {
              await this.executeExternalTurnAction(wsId, payload);
              processed += 1;
            } catch (err) {
              this.log('error', `External turn action failed: ${err?.message || err}`);
            }
          }
          continue;
        }

        if (!itemId) continue;

        if (action === 'edit') {
          await this.editQueuedMessage(wsId, itemId, payload.text ?? '');
          processed += 1;
        } else if (action === 'delete') {
          await this.deleteQueuedMessage(wsId, itemId, {
            chatId: payload.chatId ?? null,
            queueMessageId: payload.queueMessageId ?? null,
            userMessageId: payload.userMessageId ?? null
          });
          processed += 1;
        }
      }
      return processed;
    };

    const next = this.queueActionDrainPromise.then(runDrain, runDrain);
    this.queueActionDrainPromise = next.then(() => 0, () => 0);
    return next;
  }

  #resolveWorkspaceActionChatId(ws, st) {
    if (st?.activeTurn?.chatId !== undefined && st?.activeTurn?.chatId !== null && String(st.activeTurn.chatId).trim() !== '') {
      return st.activeTurn.chatId;
    }
    const promptMap = this.activePromptMessagesByWs.get(ws.id);
    if (promptMap && promptMap.size > 0) {
      const entries = Array.from(promptMap.values());
      const latest = entries[entries.length - 1];
      if (latest?.chatId) return latest.chatId;
    }
    return this.#resolveStartupQueueChatId(ws, st);
  }

  async executeExternalTurnAction(wsId, payload = {}) {
    const rawWsId = String(wsId || '').trim();
    if (!rawWsId) return { ok: false, reason: 'missing_workspace_id' };

    const lowerWsId = rawWsId.toLowerCase();
    const configuredWorkspaces = this.configStore.config?.workspaces || [];
    const ws =
      this.getWorkspace(rawWsId) ||
      configuredWorkspaces.find(
        (w) =>
          w?.id?.toLowerCase() === lowerWsId ||
          w?.path?.toLowerCase().endsWith('/' + lowerWsId)
      );
    if (!ws) return { ok: false, reason: 'workspace_not_found' };

    const st = this.configStore.getWorkspaceState(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const chatId = payload.chatId || this.#resolveWorkspaceActionChatId(ws, st);
    const subAction = String(payload.subAction || '').trim().toLowerCase();

    switch (subAction) {
      case 'stop_agent': {
        this.log('agent', `Stopping active turn from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.#stopAgentForWorkspace(chatId, ws.id, st.activeTurn?.statusMessageId || null);
        return { ok: true, subAction };
      }

      case 'commit_yes': {
        const customBranch = String(payload.branch || '').trim();
        this.log('agent', `Approved commit from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleCommitYes(chatId, ws.id, customBranch);
        return { ok: true, subAction };
      }

      case 'commit_no': {
        this.log('agent', `Discarded uncommitted changes from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleCommitNo(chatId, ws.id);
        return { ok: true, subAction };
      }

      case 'add_fix': {
        const fixText = String(payload.text || '').trim();
        if (!fixText) return { ok: false, reason: 'empty_fix_text' };
        if (
          st.phase !== 'AWAITING_COMMIT_CHOICE' &&
          st.phase !== 'AWAITING_FIX_PROMPT' &&
          st.phase !== 'AWAITING_CUSTOM_BRANCH' &&
          st.phase !== 'AWAITING_OK_OR_REVERT'
        ) {
          return { ok: false, reason: `invalid_phase_${st.phase}` };
        }

        await this.clearWorkspacePromptButtons(ws.id);
        const preview = fixText.length > 280 ? `${fixText.slice(0, 277)}…` : fixText;
        this.log('agent', `Added sub-fix prompt from MAC App in workspace "${wsLabel}": ${preview}`, wsLabel);

        if (chatId) {
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `➕ <b>Fix added in ${escapeHtml(wsLabel)}</b>\n` +
              `<i>"${escapeHtml(preview)}"</i>`
          }).catch(() => {});
        }

        if (st.phase === 'AWAITING_OK_OR_REVERT') {
          st.baselineSnapshots = await snapshotWorkspaceRepos(ws.repos || []);
        }
        st.phase = 'AWAITING_FIX_PROMPT';
        await this.configStore.saveState();
        await this.handleFixPromptSubmitted(chatId, ws, fixText, st.activeTurn?.user || '');
        return { ok: true, subAction };
      }

      case 'retry_push': {
        this.log('agent', `Retrying git push from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRetryGitPush(chatId, ws.id);
        return { ok: true, subAction };
      }

      case 'jenkins_yes': {
        this.log('jenkins', `Triggered Jenkins deploy from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRunJenkinsChoice(chatId, ws.id, true, { isAfterRevert: false, mode: 'matched' });
        return { ok: true, subAction };
      }

      case 'jenkins_all': {
        this.log('jenkins', `Triggered all Jenkins jobs from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRunJenkinsChoice(chatId, ws.id, true, { isAfterRevert: false, mode: 'all' });
        return { ok: true, subAction };
      }

      case 'jenkins_no': {
        this.log('jenkins', `Skipped Jenkins deploy from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRunJenkinsChoice(chatId, ws.id, false, { isAfterRevert: false });
        return { ok: true, subAction };
      }

      case 'revert_jenkins_yes': {
        this.log('jenkins', `Triggered rollback Jenkins deploy from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRunJenkinsChoice(chatId, ws.id, true, { isAfterRevert: true, mode: 'matched' });
        return { ok: true, subAction };
      }

      case 'revert_jenkins_all': {
        this.log('jenkins', `Triggered all rollback Jenkins jobs from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRunJenkinsChoice(chatId, ws.id, true, { isAfterRevert: true, mode: 'all' });
        return { ok: true, subAction };
      }

      case 'revert_jenkins_no': {
        this.log('jenkins', `Skipped rollback Jenkins deploy from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRunJenkinsChoice(chatId, ws.id, false, { isAfterRevert: true });
        return { ok: true, subAction };
      }

      case 'ok_prod': {
        this.log('jenkins', `Triggered production deploy from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleOkDeployProd(chatId, ws.id);
        return { ok: true, subAction };
      }

      case 'ok_yes': {
        this.log('agent', `Confirmed turn from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleOkConfirm(chatId, ws.id);
        return { ok: true, subAction };
      }

      case 'ok_revert': {
        this.log('agent', `Reverting bad commit from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleRevertBadCommit(chatId, ws.id);
        return { ok: true, subAction };
      }

      case 'fix_error': {
        this.log('agent', `Triggered AI build-error fix from MAC App in workspace "${wsLabel}"`, wsLabel);
        await this.clearWorkspacePromptButtons(ws.id);
        await this.handleFixJenkinsError(chatId, ws.id);
        return { ok: true, subAction };
      }

      default:
        return { ok: false, reason: `unknown_sub_action_${subAction}` };
    }
  }

  #isParallelTurnActive(wsId, st) {
    return Boolean(
      this.runtime.get(wsId)?.abortAgent ||
        st?.phase === 'RUNNING_AGENT' ||
        st?.phase === 'AWAITING_COMMIT_CHOICE' ||
        st?.phase === 'AWAITING_FIX_PROMPT' ||
        st?.phase === 'AWAITING_CUSTOM_BRANCH' ||
        st?.phase === 'AWAITING_JENKINS_CHOICE'
    );
  }

  #removeDeployedCommitsFromAccumulated(st, targetTurn) {
    if (!st || !Array.isArray(st.accumulatedCommits) || st.accumulatedCommits.length === 0) return;
    const deployedShas = new Set(
      (Array.isArray(targetTurn?.commits) ? targetTurn.commits : [])
        .map((c) => c?.commitSha)
        .filter(Boolean)
    );
    if (deployedShas.size === 0) return;
    st.accumulatedCommits = st.accumulatedCommits.filter((c) => !deployedShas.has(c?.commitSha));
    if (st.activeTurn && st.activeTurn !== targetTurn && Array.isArray(st.activeTurn.commits)) {
      st.activeTurn.commits = st.activeTurn.commits.filter((c) => !deployedShas.has(c?.commitSha));
    }
  }

  #savePendingQueueCandidate(st, candidate) {
    if (!candidate?.id) return;
    this.pendingQueueCandidates.set(candidate.id, candidate);
    if (st) {
      const list = Array.isArray(st.pendingQueueCandidates)
        ? st.pendingQueueCandidates.filter((c) => c && c.id !== candidate.id)
        : [];
      list.push(candidate);
      st.pendingQueueCandidates = list.slice(-30);
    }
  }

  #getPendingQueueCandidate(st, candidateId) {
    if (!candidateId) return null;
    const fromMem = this.pendingQueueCandidates.get(candidateId);
    if (fromMem) return fromMem;
    if (Array.isArray(st?.pendingQueueCandidates)) {
      const fromDisk = st.pendingQueueCandidates.find((c) => c && c.id === candidateId);
      if (fromDisk) {
        this.pendingQueueCandidates.set(candidateId, fromDisk);
        return fromDisk;
      }
    }
    return null;
  }

  #findRecentPendingCandidate(st, wsId, predicate) {
    const combined = [];
    const seen = new Set();
    if (Array.isArray(st?.pendingQueueCandidates)) {
      for (const item of st.pendingQueueCandidates) {
        if (item?.id && (!wsId || item.wsId === wsId) && !seen.has(item.id)) {
          seen.add(item.id);
          combined.push(item);
        }
      }
    }
    for (const item of this.pendingQueueCandidates.values()) {
      if (item?.id && (!wsId || item.wsId === wsId) && !seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
    for (let i = combined.length - 1; i >= 0; i--) {
      if (predicate(combined[i])) return combined[i];
    }
    return null;
  }

  #deletePendingQueueCandidate(st, candidateId) {
    if (!candidateId) return;
    this.pendingQueueCandidates.delete(candidateId);
    if (st && Array.isArray(st.pendingQueueCandidates)) {
      st.pendingQueueCandidates = st.pendingQueueCandidates.filter((c) => c && c.id !== candidateId);
    }
  }

  async #reconstructQueueCandidateFromCallback(ws, cb, candidateId) {
    const replyMsg = cb?.message?.reply_to_message;
    if (!replyMsg || !ws) return null;
    const rawText = String(replyMsg.text ?? replyMsg.caption ?? '').trim();
    const attachment = this.extractIncomingAttachment(replyMsg);
    if (!rawText && !attachment) return null;

    const photos = [];
    if (attachment) {
      const destBase = path.join(
        this.configStore.uploadsDir,
        `${ws.id}-queued-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
      );
      try {
        const savedPath = await this.telegram.downloadFile(
          attachment.fileId,
          destBase,
          attachment.preferredExt
        );
        photos.push({
          path: savedPath,
          fileName: path.basename(savedPath),
          originalName:
            attachment.displayName &&
            attachment.displayName !== 'photo.jpg' &&
            attachment.displayName !== 'file'
              ? attachment.displayName
              : path.basename(savedPath)
        });
      } catch {}
    }
    if (!rawText && photos.length === 0) return null;

    const fromUser = replyMsg.from || cb.from;
    const senderName = fromUser
      ? fromUser.username
        ? `@${fromUser.username}`
        : [fromUser.first_name, fromUser.last_name].filter(Boolean).join(' ') || String(fromUser.id)
      : 'User';

    return {
      id: candidateId,
      wsId: ws.id,
      chatId: cb.message?.chat?.id || null,
      userMessageId: replyMsg.message_id || null,
      text: rawText,
      photos,
      mediaGroupId: replyMsg.media_group_id || null,
      user: senderName,
      createdAt: this.nowProvider().toISOString()
    };
  }

  async #executeNextQueuedMessage(
    chatId,
    ws,
    st,
    { reason = 'skipping_jenkins', existingStatusMessageId = null } = {}
  ) {
    await this.processExternalQueueActions();
    if (!st.messageQueue || st.messageQueue.length === 0) return false;
    const wsLabel = this.getWorkspaceLabel(ws);
    const nextItem = st.messageQueue.shift();
    if (nextItem?.queueMessageId) {
      await this.telegram.clearInlineButtons(nextItem.chatId || chatId, nextItem.queueMessageId).catch(() => {});
    }
    const waitingCount = Array.isArray(st.messageQueue) ? st.messageQueue.length : 0;
    const localCommandPhrase = this.isRunningLocalCommandState(st)
      ? this.formatLocalRepoCommandPhrase(this.getRunningLocalCommandRepoNames(st, ws))
      : '';
    const notice = this.#buildQueuedExecutionNotice(wsLabel, nextItem, {
      reason,
      chatId,
      waitingCount,
      localCommandPhrase
    });

    const isJenkinsCurrentlyRunning = Boolean(
      st.runningJenkins ||
      st.phase === 'RUNNING_JENKINS' ||
      st.phase === 'RUNNING_PROD_JENKINS' ||
      st.phase === 'RUNNING_REVERT_JENKINS'
    );
    if (isJenkinsCurrentlyRunning) {
      if (st.activeTurn && !st.deployingTurn) {
        st.deployingTurn = st.activeTurn;
        this.#removeDeployedCommitsFromAccumulated(st, st.deployingTurn);
      }
    } else {
      st.deployingTurn = null;
    }
    st.activeTurn = null;
    st.baselineSnapshots = null;
    st.pendingDeltas = [];
    st.pendingPhotos = nextItem.photos || [];
    st.phase = 'IDLE';
    await this.configStore.saveState();

    this.log('agent', `Executing queued message in workspace "${wsLabel}" (${notice.queueTag}): ${nextItem.text || ''}`, wsLabel);
    await this.startAgentTurn(chatId, ws, nextItem.text || '', {
      replyToMessageId: notice.anchorMsgId || null,
      user: nextItem.user || '',
      existingStatusMessageId,
      preserveAutoContinue: Boolean(st.autoContinue),
      queueInfo: {
        queueNumber: notice.queueNum,
        waitingCount,
        queueTag: notice.queueTag,
        promptText: notice.previewText,
        anchorLink: notice.anchorLink || '',
        noticeHeader: notice.reasonHeader || ''
      }
    });
    return true;
  }

  #resolveStartupQueueChatId(ws, st) {
    if (Array.isArray(st?.messageQueue)) {
      for (const item of st.messageQueue) {
        if (item?.chatId !== undefined && item?.chatId !== null && String(item.chatId).trim() !== '') {
          return item.chatId;
        }
      }
    }
    if (st?.runningJenkins?.chatId) {
      return st.runningJenkins.chatId;
    }
    if (st?.interruptedJenkins?.chatId) {
      return st.interruptedJenkins.chatId;
    }
    const sessions = Object.values(this.configStore.state?.userSessions || {});
    for (const sess of sessions) {
      if (sess && sess.selectedWorkspaceId === ws.id) {
        const candidate = sess.chatId || sess.lastWorkspaceMenuChatId || sess.lastSettingsMenuChatId;
        if (candidate) return candidate;
      }
    }
    for (const sess of sessions) {
      if (sess) {
        const candidate = sess.chatId || sess.lastWorkspaceMenuChatId || sess.lastSettingsMenuChatId;
        if (candidate) return candidate;
      }
    }
    const allowed = this.configStore.config?.allowedUserIds || [];
    for (const rawId of allowed) {
      const trimmed = String(rawId || '').trim();
      if (/^-?\d+$/.test(trimmed)) {
        const num = Number(trimmed);
        return Number.isSafeInteger(num) ? num : trimmed;
      }
    }
    return null;
  }

  /**
   * Recovers any workspace left in a Jenkins deploy phase across an app restart or reboot.
   * Queries Jenkins for previously triggered builds when possible: completed builds are
   * finalized immediately, still-running builds resume live polling, and unverified/CLI runs
   * fall back cleanly to their interactive decision gate so no workspace remains stuck in `⏳`.
   */
  async recoverInterruptedJenkinsOnStartup(fallbackChatId = null) {
    if (this.isShuttingDown) return [];
    const workspaces = this.configStore.config?.workspaces || [];
    const recoveredWorkspaceIds = [];

    for (const ws of workspaces) {
      if (!ws?.id) continue;
      const st = this.configStore.getWorkspaceState(ws.id);
      const isLiveInMemory = Boolean(this.runtime.get(ws.id)?.abortAgent);

      let ij =
        st.interruptedJenkins && typeof st.interruptedJenkins === 'object'
          ? st.interruptedJenkins
          : null;

      if (
        !ij &&
        (st.runningJenkins ||
          st.phase === 'RUNNING_JENKINS' ||
          st.phase === 'RUNNING_PROD_JENKINS' ||
          st.phase === 'RUNNING_REVERT_JENKINS')
      ) {
        const prevRj =
          st.runningJenkins && typeof st.runningJenkins === 'object' ? st.runningJenkins : null;
        const inferredPhase = [
          'RUNNING_JENKINS',
          'RUNNING_PROD_JENKINS',
          'RUNNING_REVERT_JENKINS'
        ].includes(st.phase)
          ? st.phase
          : prevRj?.phase || 'RUNNING_JENKINS';
        ij = {
          ...(prevRj || {}),
          previousPhase: inferredPhase,
          type:
            prevRj?.type ||
            (inferredPhase === 'RUNNING_PROD_JENKINS'
              ? 'prod'
              : inferredPhase === 'RUNNING_REVERT_JENKINS'
                ? 'revert'
                : 'staging'),
          deployTargets: Array.isArray(prevRj?.deployTargets) ? prevRj.deployTargets : [],
          isAfterRevert: Boolean(
            prevRj?.isAfterRevert || inferredPhase === 'RUNNING_REVERT_JENKINS'
          ),
          interruptedAt: this.nowProvider().toISOString()
        };
        st.runningJenkins = null;
      }

      if (!ij || isLiveInMemory) continue;

      const previousPhase = ij.previousPhase || ij.phase || 'RUNNING_JENKINS';
      const isAfterRevert = Boolean(
        ij.isAfterRevert || ij.type === 'revert' || previousPhase === 'RUNNING_REVERT_JENKINS'
      );
      const isProd = ij.type === 'prod' || previousPhase === 'RUNNING_PROD_JENKINS';
      const targets = Array.isArray(ij.deployTargets) ? ij.deployTargets : [];
      const chatId = ij.chatId || this.#resolveStartupQueueChatId(ws, st) || fallbackChatId;

      if (ij.isLocalCommandOnly || ij.currentStep === 'local_command' || targets.length === 0) {
        await this.#fallbackInterruptedJenkinsState(chatId, ws, st, {
          isProd,
          isAfterRevert,
          targets,
          reason:
            ij.isLocalCommandOnly || ij.currentStep === 'local_command'
              ? 'local_command'
              : 'empty_targets'
        });
        recoveredWorkspaceIds.push(ws.id);
        continue;
      }

      const jenkins = this.jenkinsFactory(this.configStore.config.jenkins);
      const trackedMap = ij.trackedBuilds && typeof ij.trackedBuilds === 'object' ? ij.trackedBuilds : {};
      const inspectedList = await Promise.all(
        targets.map(async (target) => {
          const tracked = trackedMap[target.jenkinsJob] || {};
          try {
            const inspected = await jenkins.inspectBuildState({
              jobName: target.jenkinsJob,
              branch: target.branch,
              queueUrl: tracked.queueUrl || '',
              buildUrl: tracked.buildUrl || '',
              buildNumber: tracked.buildNumber ?? null,
              startedAt: ij.startedAt || null
            });
            return { target, inspected };
          } catch (err) {
            return {
              target,
              inspected: {
                state: 'UNREACHABLE',
                jobName: target.jenkinsJob,
                reason: err?.message || 'Inspect failed'
              }
            };
          }
        })
      );

      const allTerminal = inspectedList.every(
        ({ inspected }) => inspected.state === 'FINISHED' || inspected.state === 'CANCELLED'
      );
      const allActiveOrTerminal = inspectedList.every(({ inspected }) =>
        ['FINISHED', 'CANCELLED', 'BUILDING', 'QUEUED'].includes(inspected.state)
      );

      if (allTerminal) {
        st.interruptedJenkins = null;
        st.runningJenkins = null;
        if (!st.activeTurn && st.deployingTurn && !isAfterRevert) {
          st.activeTurn = st.deployingTurn;
          st.deployingTurn = null;
        }
        const buildResults = inspectedList.map(({ target, inspected }) => {
          const result = inspected.result || (inspected.state === 'CANCELLED' ? 'ABORTED' : 'ERROR');
          const res = {
            jobName: target.jenkinsJob,
            jobUrl: inspected.jobUrl || '',
            branch: target.branch,
            buildNumber: inspected.buildNumber || null,
            buildUrl: inspected.buildUrl || '',
            result,
            durationMs: inspected.durationMs || 0,
            consoleTail: inspected.consoleTail || '',
            consoleText: inspected.consoleText || ''
          };
          const ok = result === 'SUCCESS' || result === 'TRIGGERED';
          return {
            target,
            res,
            error: ok ? null : new Error(inspected.consoleTail || `Jenkins ended with ${result}`)
          };
        });

        const recoveryNoticeHtml =
          '🔄 <i>App restarted — recovered finished Jenkins build result.</i>';
        if (isProd) {
          await this.#finalizeProdJenkinsOutcome({
            chatId,
            ws,
            st,
            buildResults,
            deferQueueExecution: true,
            recoveryNoticeHtml
          });
        } else {
          await this.#finalizeStagingJenkinsOutcome({
            chatId,
            ws,
            st,
            buildResults,
            isAfterRevert,
            deferQueueExecution: true,
            recoveryNoticeHtml
          });
        }
        recoveredWorkspaceIds.push(ws.id);
        continue;
      }

      if (allActiveOrTerminal) {
        const updatedTracked = { ...trackedMap };
        for (const { target, inspected } of inspectedList) {
          updatedTracked[target.jenkinsJob] = {
            jobName: target.jenkinsJob,
            branch: target.branch,
            queueUrl: inspected.queueUrl || updatedTracked[target.jenkinsJob]?.queueUrl || '',
            buildUrl: inspected.buildUrl || updatedTracked[target.jenkinsJob]?.buildUrl || '',
            buildNumber:
              inspected.buildNumber ?? updatedTracked[target.jenkinsJob]?.buildNumber ?? null,
            status: inspected.result || inspected.status || updatedTracked[target.jenkinsJob]?.status || 'BUILDING'
          };
        }
        const restoredRj = { ...ij };
        delete restoredRj.previousPhase;
        delete restoredRj.interruptedAt;
        restoredRj.phase = previousPhase;
        restoredRj.currentStep = 'jenkins';
        restoredRj.trackedBuilds = updatedTracked;

        st.interruptedJenkins = null;
        st.phase = previousPhase;
        st.runningJenkins = restoredRj;
        await this.configStore.saveState();

        if (chatId) {
          const wsLabel = this.getWorkspaceLabel(ws);
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `⏳ <b>App restarted</b> — resuming tracking of running ${isProd ? 'Production ' : isAfterRevert ? 'Rollback ' : ''}Jenkins deploy for <b>${escapeHtml(wsLabel)}</b>…`
          }).catch(() => {});
        }

        this.#trackAsync(
          this.#resumeInterruptedJenkinsBuilds({
            chatId,
            ws,
            st,
            inspectedList,
            startedAt: ij.startedAt || null,
            isProd,
            isAfterRevert,
            previousPhase
          }).catch(async (err) => {
            st.runningJenkins = null;
            if (!this.#isParallelTurnActive(ws.id, st)) {
              st.phase = isProd
                ? 'AWAITING_OK_OR_REVERT'
                : isAfterRevert
                  ? 'AWAITING_REVERT_JENKINS_CHOICE'
                  : 'AWAITING_JENKINS_CHOICE';
            }
            st.lastError = isProd ? null : err.message;
            await this.configStore.saveState();
          })
        );
        recoveredWorkspaceIds.push(ws.id);
        continue;
      }

      await this.#fallbackInterruptedJenkinsState(chatId, ws, st, {
        isProd,
        isAfterRevert,
        targets,
        reason: 'unverified'
      });
      recoveredWorkspaceIds.push(ws.id);
    }

    return recoveredWorkspaceIds;
  }

  async #fallbackInterruptedJenkinsState(
    chatId,
    ws,
    st,
    { isProd = false, isAfterRevert = false, targets = [], reason = 'unverified' } = {}
  ) {
    st.interruptedJenkins = null;
    st.runningJenkins = null;
    if (!st.activeTurn && st.deployingTurn && !isAfterRevert) {
      st.activeTurn = st.deployingTurn;
      st.deployingTurn = null;
    }

    const bannerHtml =
      reason === 'local_command'
        ? `🔄 <b>App restarted</b> — local ${isProd ? 'production ' : isAfterRevert ? 'rollback ' : ''}deploy command was interrupted before completion. Choose an action below:`
        : `🔄 <b>App restarted</b> — could not verify ${isProd ? 'Production ' : isAfterRevert ? 'Rollback ' : ''}Jenkins build status automatically. Choose an action below:`;

    if (isProd) {
      st.phase = 'AWAITING_OK_OR_REVERT';
      st.lastError = null;
      await this.configStore.saveState();
      if (chatId) {
        await this.sendIsItOkayPrompt(chatId, ws, bannerHtml).catch(() => {});
      }
      return;
    }

    if (isAfterRevert) {
      st.phase = 'AWAITING_REVERT_JENKINS_CHOICE';
      st.lastError = 'Bot restarted during rollback Jenkins build. Choose whether to re-run Jenkins.';
      await this.configStore.saveState();
      if (chatId) {
        await this.#sendWorkspaceMessage(ws, { chatId, text: bannerHtml }).catch(() => {});
        const revTargets =
          targets.length > 0
            ? targets
            : this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: true });
        await this.sendRunJenkinsPrompt(chatId, ws, revTargets, { isAfterRevert: true }).catch(() => {});
      }
      return;
    }

    st.phase = 'AWAITING_JENKINS_CHOICE';
    st.lastError = 'Bot restarted during Jenkins build. Choose whether to re-run Jenkins.';
    await this.configStore.saveState();
    if (chatId) {
      await this.#sendWorkspaceMessage(ws, { chatId, text: bannerHtml }).catch(() => {});
      const stgTargets =
        targets.length > 0
          ? targets
          : this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });
      await this.sendRunJenkinsPrompt(chatId, ws, stgTargets, { isAfterRevert: false }).catch(() => {});
    }
  }

  async #resumeInterruptedJenkinsBuilds({
    chatId,
    ws,
    st,
    inspectedList,
    startedAt = null,
    isProd = false,
    isAfterRevert = false
  }) {
    const jenkins = this.jenkinsFactory(this.configStore.config.jenkins);
    const buildResults = await Promise.all(
      inspectedList.map(async ({ target, inspected }) => {
        if (inspected.state === 'FINISHED' || inspected.state === 'CANCELLED') {
          const result = inspected.result || (inspected.state === 'CANCELLED' ? 'ABORTED' : 'ERROR');
          const res = {
            jobName: target.jenkinsJob,
            jobUrl: inspected.jobUrl || '',
            branch: target.branch,
            buildNumber: inspected.buildNumber || null,
            buildUrl: inspected.buildUrl || '',
            result,
            durationMs: inspected.durationMs || 0,
            consoleTail: inspected.consoleTail || '',
            consoleText: inspected.consoleText || ''
          };
          const ok = result === 'SUCCESS' || result === 'TRIGGERED';
          return {
            target,
            res,
            error: ok ? null : new Error(inspected.consoleTail || `Jenkins ended with ${result}`)
          };
        }

        try {
          const res = await jenkins.waitForTrackedBuild({
            jobName: target.jenkinsJob,
            branch: target.branch,
            queueUrl: inspected.queueUrl || '',
            buildUrl: inspected.buildUrl || '',
            buildNumber: inspected.buildNumber ?? null,
            startedAt,
            onUpdate: (upd) => {
              this.#recordJenkinsTrackUpdate(st, target, upd);
            }
          });
          return { target, res, error: null };
        } catch (err) {
          return {
            target,
            res: {
              jobName: target.jenkinsJob,
              branch: target.branch,
              buildNumber: inspected.buildNumber ?? null,
              buildUrl: inspected.buildUrl || '',
              result: 'ERROR',
              consoleTail: err.message
            },
            error: err
          };
        }
      })
    );

    if (isProd) {
      await this.#finalizeProdJenkinsOutcome({ chatId, ws, st, buildResults });
    } else {
      await this.#finalizeStagingJenkinsOutcome({ chatId, ws, st, buildResults, isAfterRevert });
    }
  }

  /**
   * Automatically starts queued messages for any workspace on app startup without ever clearing queues.
   */
  async resumeQueuedMessagesOnStartup(fallbackChatId = null) {
    if (this.isShuttingDown) return [];
    await this.processExternalQueueActions();
    const workspaces = this.configStore.config?.workspaces || [];
    const startedWorkspaceIds = [];

    for (const ws of workspaces) {
      if (!ws?.id) continue;
      const st = this.configStore.getWorkspaceState(ws.id);

      if (!Array.isArray(st.messageQueue) || st.messageQueue.length === 0) {
        continue;
      }

      // Skip if an agent turn is already actively running in memory
      if (this.runtime.get(ws.id)?.abortAgent || st.phase === 'RUNNING_AGENT') {
        continue;
      }

      const targetChatId = this.#resolveStartupQueueChatId(ws, st) || fallbackChatId;
      if (!targetChatId) {
        // Keep queue intact (`no queue clear`) until a Telegram chat connects
        this.log(
          'agent',
          `Workspace "${this.getWorkspaceLabel(ws)}" has ${st.messageQueue.length} queued message(s) waiting for an active chat ID.`,
          this.getWorkspaceLabel(ws)
        );
        continue;
      }

      // If waiting on a commit or deployment gate, keep queue intact until the user confirms/skips/reverts
      if (
        st.phase === 'AWAITING_COMMIT_CHOICE' ||
        st.phase === 'AWAITING_CUSTOM_BRANCH' ||
        st.phase === 'AWAITING_FIX_PROMPT'
      ) {
        const hasDiff = await this.hasWorkspaceUncommittedDiff(ws);
        if (hasDiff && Array.isArray(st.pendingDeltas) && st.pendingDeltas.length > 0) {
          await this.sendCurrentWorkspaceGatePrompt(
            targetChatId,
            ws,
            `▶️ <b>App started</b> — <b>${escapeHtml(this.getWorkspaceLabel(ws))}</b> has ${st.messageQueue.length} queued message${st.messageQueue.length === 1 ? '' : 's'} ready to run right after this commit choice:`
          ).catch(() => {});
          continue;
        }
      }

      if (
        st.phase === 'AWAITING_JENKINS_CHOICE' ||
        st.phase === 'AWAITING_REVERT_JENKINS_CHOICE' ||
        (st.phase === 'AWAITING_OK_OR_REVERT' && (st.activeTurn || st.lastError))
      ) {
        continue;
      }

      // Preserve any committed turn records into `accumulatedCommits` so batch Jenkins deploy still covers them
      if (Array.isArray(st.activeTurn?.commits) && st.activeTurn.commits.length > 0) {
        st.accumulatedCommits = st.accumulatedCommits || [];
        const existingShas = new Set(
          st.accumulatedCommits.map((c) => c?.commitSha || c?.shortSha).filter(Boolean)
        );
        for (const c of st.activeTurn.commits) {
          const key = c?.commitSha || c?.shortSha;
          if (!key || !existingShas.has(key)) {
            st.accumulatedCommits.push(c);
            if (key) existingShas.add(key);
          }
        }
      }

      // Ensure conversation continuity (Same Chat) if workspace hasn't bound a conversationId yet
      if (!st.conversationId && !st.continueLatest && ws.path) {
        try {
          const recent = await discoverRecentWorkspaceConversations(
            this.configStore.config.antigravityBrainDir,
            ws.path,
            { maxResults: 1 }
          );
          if (recent.length > 0) {
            st.conversationId = recent[0].conversationId;
            st.continueLatest = false;
          }
        } catch {}
      }

      const started = await this.#executeNextQueuedMessage(targetChatId, ws, st, {
        reason: 'app_startup'
      });
      if (started) {
        startedWorkspaceIds.push(ws.id);
      }
    }

    return startedWorkspaceIds;
  }

  #recordHistory(st, entry) {
    if (!st || !entry) return;
    st.history = st.history || [];

    const matchingTurn =
      st.activeTurn && st.activeTurn.id === entry.id
        ? st.activeTurn
        : st.deployingTurn && st.deployingTurn.id === entry.id
          ? st.deployingTurn
          : null;

    const filesSet = new Set(Array.isArray(entry.files) ? entry.files.filter(Boolean) : []);
    if (Array.isArray(entry.changedFiles)) {
      for (const f of entry.changedFiles) if (f) filesSet.add(f);
    }
    if (Array.isArray(entry.commits)) {
      for (const c of entry.commits) {
        if (Array.isArray(c?.changedFiles)) {
          for (const f of c.changedFiles) if (f) filesSet.add(f);
        }
      }
    }
    if (Array.isArray(entry.revertCommits)) {
      for (const c of entry.revertCommits) {
        if (Array.isArray(c?.changedFiles)) {
          for (const f of c.changedFiles) if (f) filesSet.add(f);
        }
      }
    }
    if (Array.isArray(matchingTurn?.files)) {
      for (const f of matchingTurn.files) if (f) filesSet.add(f);
    }
    if (Array.isArray(matchingTurn?.changedFiles)) {
      for (const f of matchingTurn.changedFiles) if (f) filesSet.add(f);
    }
    if (matchingTurn === st.activeTurn && Array.isArray(st.pendingDeltas)) {
      for (const d of st.pendingDeltas) {
        if (Array.isArray(d?.changedFiles)) {
          for (const f of d.changedFiles) if (f) filesSet.add(f);
        }
      }
    }
    entry.files = Array.from(filesSet);
    entry.changedFiles = entry.files;

    // Normalize and persist message-attached files (photos/documents uploaded with prompt)
    const attachmentsByKey = new Map();
    const collectAttachments = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (!item) continue;
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (!trimmed) continue;
          const base = path.basename(trimmed);
          if (!attachmentsByKey.has(trimmed)) {
            attachmentsByKey.set(trimmed, { path: trimmed, fileName: base, originalName: base });
          }
        } else if (typeof item === 'object') {
          const p = String(item.path || item.fileName || '').trim();
          if (!p) continue;
          const base = String(item.fileName || path.basename(p)).trim();
          const orig = String(item.originalName || base).trim();
          if (!attachmentsByKey.has(p)) {
            attachmentsByKey.set(p, { path: p, fileName: base, originalName: orig });
          }
        }
      }
    };

    collectAttachments(entry.attachments);
    collectAttachments(entry.photos);
    collectAttachments(matchingTurn?.attachments);
    collectAttachments(matchingTurn?.photos);

    const normalizedAttachments = Array.from(attachmentsByKey.values());
    entry.attachments = normalizedAttachments;
    entry.photos = normalizedAttachments;

    if (!entry.agentResponse && matchingTurn?.agentResponse) {
      entry.agentResponse = String(matchingTurn.agentResponse).trim();
    }

    st.history.push(entry);
    if (st.history.length > 3000) {
      st.history = st.history.slice(-3000);
    }
  }

  #cancelInputBatch(wsId) {
    const batch = this.pendingInputBatches.get(wsId);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.pendingInputBatches.delete(wsId);
    batch.resolveDone?.();
  }

  registerWorkspacePromptMessage(wsId, chatId, messageId) {
    if (!wsId || !chatId || !messageId) return;
    let map = this.activePromptMessagesByWs.get(wsId);
    if (!map) {
      map = new Map();
      this.activePromptMessagesByWs.set(wsId, map);
    }
    map.set(`${chatId}:${messageId}`, { chatId, messageId });
  }

  isWorkspacePromptMessage(wsId, chatId, messageId) {
    if (!wsId || !chatId || !messageId) return false;
    const map = this.activePromptMessagesByWs.get(wsId);
    return Boolean(map && map.has(`${chatId}:${messageId}`));
  }

  async clearWorkspacePromptButtons(wsId, currentChatId = null, currentMessageId = null) {
    if (currentChatId && currentMessageId) {
      await this.telegram.clearInlineButtons(currentChatId, currentMessageId).catch(() => {});
    }
    if (!wsId) return;
    const map = this.activePromptMessagesByWs.get(wsId);
    if (map && map.size > 0) {
      const items = Array.from(map.values());
      map.clear();
      for (const item of items) {
        if (
          !currentChatId ||
          !currentMessageId ||
          String(item.chatId) !== String(currentChatId) ||
          Number(item.messageId) !== Number(currentMessageId)
        ) {
          await this.telegram.clearInlineButtons(item.chatId, item.messageId).catch(() => {});
        }
      }
    }
  }

  async #enqueueInputBatchPart(chatId, ws, st, incomingAttachment, text, messageId = null, user = '') {
    let batch = this.pendingInputBatches.get(ws.id);
    if (!batch) {
      let resolveDone;
      const donePromise = new Promise((resolve) => {
        resolveDone = resolve;
      });
      batch = {
        wsId: ws.id,
        chatId,
        user: user || '',
        files: [],
        texts: [],
        lastMessageId: messageId || null,
        skippedCount: 0,
        downloadErrors: [],
        inFlightDownloads: 0,
        timer: null,
        resolveDone
      };
      this.pendingInputBatches.set(ws.id, batch);
      this.#trackAsync(donePromise);
    } else {
      batch.chatId = chatId;
      if (user && !batch.user) {
        batch.user = user;
      }
      if (messageId) {
        batch.lastMessageId = messageId;
      }
    }

    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }

    if (text) {
      batch.texts.push(text);
    }

    if (incomingAttachment) {
      const currentTotal = (st.pendingPhotos?.length || 0) + batch.files.length;
      if (currentTotal >= MAX_FILES_PER_TURN) {
        batch.skippedCount += 1;
      } else {
        batch.inFlightDownloads += 1;
        const destBase = path.join(
          this.configStore.uploadsDir,
          `${ws.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
        );
        try {
          const savedPath = await this.telegram.downloadFile(
            incomingAttachment.fileId,
            destBase,
            incomingAttachment.preferredExt
          );
          if ((st.pendingPhotos?.length || 0) + batch.files.length < MAX_FILES_PER_TURN) {
            const baseName = path.basename(savedPath);
            batch.files.push({
              id: `f_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
              kind: incomingAttachment.kind || 'photo',
              path: savedPath,
              fileName: baseName,
              originalName:
                incomingAttachment.displayName &&
                incomingAttachment.displayName !== 'photo.jpg' &&
                incomingAttachment.displayName !== 'file'
                  ? incomingAttachment.displayName
                  : baseName,
              chatId,
              noticeMessageId: null
            });
          } else {
            batch.skippedCount += 1;
            await fsp.rm(savedPath, { force: true }).catch(() => {});
          }
        } catch (dlErr) {
          batch.downloadErrors.push(dlErr.message || String(dlErr));
        } finally {
          batch.inFlightDownloads -= 1;
        }
      }
    }

    if (batch.inFlightDownloads === 0 && this.pendingInputBatches.get(ws.id) === batch) {
      batch.timer = setTimeout(() => {
        this.#flushInputBatch(ws.id);
      }, this.inputCoalesceMs);
    }
  }

  async #flushInputBatch(wsId) {
    const batch = this.pendingInputBatches.get(wsId);
    if (!batch || batch.inFlightDownloads > 0) return;

    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.pendingInputBatches.delete(wsId);

    try {
      const ws = this.getWorkspace(wsId);
      if (!ws) return;
      const st = this.configStore.getWorkspaceState(ws.id);

      for (const file of batch.files) {
        if (st.pendingPhotos.length < MAX_FILES_PER_TURN) {
          st.pendingPhotos.push(file);
        } else {
          batch.skippedCount += 1;
        }
      }
      await this.configStore.saveState();

      const notices = [];
      if (batch.skippedCount > 0) {
        notices.push(
          `⚠️ Max ${MAX_FILES_PER_TURN} files allowed at once — kept first ${st.pendingPhotos.length} file(s) and skipped ${batch.skippedCount} extra file(s).`
        );
      }
      if (batch.downloadErrors.length > 0) {
        notices.push(
          `⚠️ Failed to download ${batch.downloadErrors.length} file(s): ${batch.downloadErrors[0]}`
        );
      }
      const extraNotice = notices.join('\n');
      const combinedPrompt = batch.texts.join('\n').trim();

      if (combinedPrompt) {
        await this.startAgentTurn(batch.chatId, ws, combinedPrompt, {
          extraNotice,
          replyToMessageId: batch.lastMessageId || null,
          user: batch.user || ''
        });
        return;
      }

      if (st.pendingPhotos.length > 0) {
        const remaining = MAX_FILES_PER_TURN - st.pendingPhotos.length;
        const hasPendingDoc = st.pendingPhotos.some((p) => p?.kind === 'document');
        if (hasPendingDoc) {
          const addedNames = batch.files
            .map((f) => f.originalName || f.fileName)
            .filter(Boolean);
          const namesSnippet =
            addedNames.length > 0
              ? `: <code>${escapeHtml(addedNames.join(', '))}</code>`
              : '';
          const moreHint =
            remaining > 0
              ? `You can attach up to <b>${remaining}</b> more ${remaining === 1 ? 'file or photo' : 'files or photos'}, and send your task message explaining what to do:`
              : `Maximum ${MAX_FILES_PER_TURN} files/photos attached. Now send your task message explaining what to do:`;
          const rmCallback =
            batch.files.length === 1 && batch.files[0]?.id
              ? `file:rm:${ws.id}:${batch.files[0].id}`
              : `file:rmbatch:${ws.id}`;
          const sentBatchNotice = await this.#sendWorkspaceMessage(ws, {
            chatId: batch.chatId,
            text:
              `📎 <b>File attached (${st.pendingPhotos.length}/${MAX_FILES_PER_TURN})</b>${namesSnippet} for <b>${escapeHtml(this.getWorkspaceLabel(ws))}</b>.` +
              (extraNotice ? `\n\n${escapeHtml(extraNotice)}` : '') +
              `\n\n${moreHint}`,
            replyMarkup: {
              inline_keyboard: [[{ text: '🗑 Remove File', callback_data: rmCallback }]]
            },
            replyToMessageId: batch.lastMessageId || undefined
          });
          if (sentBatchNotice?.message_id) {
            for (const f of batch.files) {
              if (f) f.noticeMessageId = sentBatchNotice.message_id;
            }
            await this.configStore.saveState();
          }
          return;
        }

        await this.#sendWorkspaceMessage(ws, {
          chatId: batch.chatId,
          text:
            `🖼 <b>Photo attached (${st.pendingPhotos.length})</b> <i>(max ${MAX_FILES_PER_TURN})</i> for <b>${escapeHtml(this.getWorkspaceLabel(ws))}</b>.` +
            (extraNotice ? `\n\n${escapeHtml(extraNotice)}` : '') +
            `\n\nNow type your message explaining what to do${remaining > 0 ? ` (or attach up to ${remaining} more)` : ''}:`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '▶️ Run with Photo Only', callback_data: `photo:run:${ws.id}` },
                { text: '🗑 Clear Photo(s)', callback_data: `photo:clr:${ws.id}` }
              ]
            ]
          },
          replyToMessageId: batch.lastMessageId || undefined
        });
        return;
      }

      if (extraNotice) {
        await this.#sendWorkspaceMessage(ws, {
          chatId: batch.chatId,
          text: escapeHtml(extraNotice)
        });
      }
    } finally {
      batch.resolveDone?.();
    }
  }

  async #stopAgentForWorkspace(chatId, wsId, messageId = null) {
    await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
    this.#cancelInputBatch(wsId);
    const stopWs = this.getWorkspace(wsId);
    const stopLabel = stopWs ? this.getWorkspaceLabel(stopWs) : wsId;
    const stopSt = this.configStore.getWorkspaceState(wsId);

    const queuedWaitingCount = stopSt.messageQueue?.length || 0;
    stopSt.accumulatedCommits = [];
    stopSt.autoContinue = false;
    stopSt.autoContinueDisabledForTurn = false;

    const rt = this.runtime.get(wsId);
    const stopWsTarget = stopWs || { id: wsId };
    if (rt?.abortAgent) {
      rt.isUserAborted = true;
      rt.abortAgent();
      await this.configStore.saveState();
      await this.#sendWorkspaceMessage(stopWsTarget, {
        chatId,
        text:
          `🛑 Stopping Antigravity agent in <b>${escapeHtml(stopLabel)}</b>...` +
          (queuedWaitingCount > 0 ? ` (${queuedWaitingCount} queued message${queuedWaitingCount === 1 ? '' : 's'} preserved)` : '')
      });
    } else {
      for (const repo of stopWs?.repos || []) {
        try {
          await discardUncommittedTurnChanges(repo, stopSt.baselineSnapshots?.[repo.name]);
          if (stopSt.baselineSnapshots?.[repo.name]?.headSha) {
            await runGit(repo.path, ['reset', '--hard', stopSt.baselineSnapshots[repo.name].headSha]).catch(() => {});
          }
        } catch {}
      }
      stopSt.activeTurn = null;
      if (!stopSt.runningJenkins) {
        stopSt.deployingTurn = null;
      }
      stopSt.baselineSnapshots = null;
      stopSt.pendingDeltas = [];
      stopSt.pendingPhotos = [];
      stopSt.lastError = null;
      stopSt.phase = stopSt.runningJenkins ? stopSt.runningJenkins.phase : 'IDLE';
      if (stopSt.messages?.length > 0 && stopSt.messages[stopSt.messages.length - 1].role === 'user') {
        stopSt.messages.pop();
      }
      await this.configStore.saveState();
      await this.#sendWorkspaceMessage(stopWsTarget, {
        chatId,
        text:
          `🛑 <b>Agent stopped in ${escapeHtml(stopLabel)}.</b>\n\n` +
          `Changes from the stopped request were discarded.` +
          (queuedWaitingCount > 0 ? ` (${queuedWaitingCount} queued message${queuedWaitingCount === 1 ? '' : 's'} preserved in queue)` : '') +
          `\n\nReady for your new message.`,
        replyMarkup: MAIN_REPLY_KEYBOARD
      });
    }
  }

  async #clearLastFailedRetryButton(st, fallbackChatId = null, skipMessageId = null) {
    if (!st?.lastFailedRequest) return;
    const errChatId = st.lastFailedRequest.chatId || fallbackChatId;
    const errMsgId = st.lastFailedRequest.errorMessageId;
    if (errChatId && errMsgId && Number(errMsgId) !== Number(skipMessageId)) {
      await this.telegram.clearInlineButtons(errChatId, errMsgId).catch(() => {});
    }
    st.lastFailedRequest = null;
  }

  async handleRetryLastMessage(chatId, wsId, messageId = null, userId = null, senderName = '') {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (chatId && messageId) {
      await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
    }

    if (userId) {
      const sess = this.configStore.getUserSession(userId);
      if (sess) {
        sess.selectedWorkspaceId = ws.id;
        sess.currentView = 'CHAT';
      }
    }

    let failedReq = st.lastFailedRequest || null;
    if (!failedReq) {
      const lastFailedHistory = Array.isArray(st.history)
        ? [...st.history].reverse().find((h) => h && h.outcome === 'FAILED' && h.prompt)
        : null;
      if (lastFailedHistory) {
        failedReq = {
          kind: 'turn',
          text: lastFailedHistory.prompt === '(Photo prompt)' ? '' : lastFailedHistory.prompt,
          photos: [],
          user: lastFailedHistory.user || senderName || 'User',
          chatId,
          userMessageId: null
        };
      } else if (Array.isArray(st.messages)) {
        const lastUserMsg = [...st.messages].reverse().find((m) => m && m.role === 'user');
        if (lastUserMsg) {
          failedReq = {
            kind: 'turn',
            text: /^\[Attached \d+ file\(s\)\]$/.test(String(lastUserMsg.text || ''))
              ? ''
              : String(lastUserMsg.text || ''),
            photos: Array.isArray(lastUserMsg.attachments) ? lastUserMsg.attachments : [],
            user: senderName || 'User',
            chatId,
            userMessageId: null
          };
        }
      }
    }

    await this.#clearLastFailedRetryButton(st, chatId, messageId);
    await this.configStore.saveState();

    if (!failedReq) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `⚠️ No previous failed message found to retry in <b>${escapeHtml(wsLabel)}</b>.`
      });
      return;
    }

    if (failedReq.kind === 'jenkins_fix') {
      await this.handleJenkinsFixError(chatId, ws.id);
      return;
    }

    const validPhotos = (Array.isArray(failedReq.photos) ? failedReq.photos : []).filter(
      (p) => p && p.path && fs.existsSync(p.path)
    );
    const promptText = typeof failedReq.text === 'string' ? failedReq.text : '';

    if (!promptText && validPhotos.length === 0) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `⚠️ No previous failed message found to retry in <b>${escapeHtml(wsLabel)}</b>.`
      });
      return;
    }

    const retryUser = failedReq.user || senderName || 'User';

    if (
      (failedReq.kind === 'add_fix' || failedReq.kind === 'continue_turn') &&
      (st.phase === 'AWAITING_COMMIT_CHOICE' ||
        st.phase === 'AWAITING_FIX_PROMPT' ||
        st.phase === 'AWAITING_CUSTOM_BRANCH')
    ) {
      await this.clearWorkspacePromptButtons(ws.id, chatId, messageId);
      st.pendingPhotos = validPhotos;
      await this.startAgentTurn(chatId, ws, promptText, {
        isAddFix: true,
        replyToMessageId: failedReq.userMessageId || null,
        user: retryUser
      });
      return;
    }

    const isJenkinsParallelReady =
      (st.phase === 'RUNNING_JENKINS' ||
        st.phase === 'RUNNING_PROD_JENKINS' ||
        st.phase === 'RUNNING_REVERT_JENKINS' ||
        Boolean(st.runningJenkins)) &&
      !this.runtime.get(ws.id)?.abortAgent;

    if (st.phase === 'IDLE' || st.phase === 'SELECT_CHAT' || isJenkinsParallelReady) {
      st.pendingPhotos = validPhotos;
      await this.startAgentTurn(chatId, ws, promptText, {
        replyToMessageId: failedReq.userMessageId || null,
        user: retryUser
      });
      return;
    }

    // Workspace is currently busy with another turn — queue the retry so it is never lost
    st.messageQueue = st.messageQueue || [];
    const candidateId = `q_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const queuePos = st.messageQueue.length + 1;
    const preview = promptText
      ? promptText.length > 70
        ? `${promptText.slice(0, 67)}…`
        : promptText
      : validPhotos.length > 0
        ? `[${validPhotos.length} file(s)]`
        : '(Retry)';

    const sentQueueMsg = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `📥 <b>Retry queued (#${queuePos}) for ${escapeHtml(wsLabel)}</b>\n` +
        `<i>"${escapeHtml(preview)}"</i>`,
      replyMarkup: this.#buildQueuedMessageReplyMarkup(ws, st, candidateId, { includeRunAsFix: false })
    });

    st.messageQueue.push({
      id: candidateId,
      queueNumber: queuePos,
      text: promptText,
      user: retryUser,
      photos: validPhotos,
      chatId,
      userMessageId: failedReq.userMessageId || null,
      queueMessageId: sentQueueMsg?.message_id || null,
      queuedAt: this.nowProvider().toISOString()
    });
    await this.configStore.saveState();
  }

  // ── Callback Query Dispatcher ──────────────────────────────────────────────
  async handleCallbackQuery(cb) {
    const cbId = cb.id;
    const data = String(cb.data || '');
    const chatId = cb.message?.chat?.id;
    const messageId = cb.message?.message_id;
    const userId = cb.from?.id;

    if (!chatId || !userId) {
      await this.telegram.answerCallbackQuery(cbId);
      return;
    }

    if (this.isUserSuspended(userId)) {
      await this.telegram.answerCallbackQuery(cbId);
      return;
    }

    if (!this.configStore.isUserAllowed(userId)) {
      await this.telegram.answerCallbackQuery(
        cbId,
        'Access restricted. Visit repository: https://github.com/madmicrowave/mobile-agent-control',
        true
      );
      return;
    }

    if (!this.configStore.isUserUnlocked(userId)) {
      await this.telegram.answerCallbackQuery(cbId, 'Session password required', true);
      const failures = this.getPasswordFailures(userId);
      const remaining = Math.max(0, 5 - failures);
      await this.promptForSessionPassword(chatId, remaining);
      return;
    }

    await this.telegram.answerCallbackQuery(cbId);
    const sess = this.configStore.getUserSession(userId);
    if (sess) {
      sess.chatId = chatId;
    }
    if (data !== 'ide:menu' && !data.startsWith('ide:sel:')) {
      sess.currentView = 'WORKSPACE_ACTION';
      sess.lastWorkspaceMenuMessageId = null;
      this.lastWorkspaceMenuByChat.delete(chatId);
      this.lastWorkspaceDetailByChat.delete(chatId);
    }

    try {
      if (data === 'ide:menu') {
        const detailInfo = this.lastWorkspaceDetailByChat.get(chatId);
        const previousIsWorkspaceMenu = Boolean(
          detailInfo &&
          detailInfo.detailMessageId === messageId &&
          detailInfo.parentMenuMessageId
        );

        if (messageId) {
          await this.telegram.deleteMessage(chatId, messageId).catch(() => {});
        }

        this.lastWorkspaceDetailByChat.delete(chatId);

        if (previousIsWorkspaceMenu) {
          sess.currentView = 'WORKSPACES';
          sess.lastWorkspaceMenuMessageId = detailInfo.parentMenuMessageId;
          this.lastWorkspaceMenuByChat.set(chatId, { messageId: detailInfo.parentMenuMessageId, userId });
          await this.configStore.saveState();
          await this.telegram
            .updateInlineKeyboard(
              chatId,
              detailInfo.parentMenuMessageId,
              this.buildWorkspaceMenuKeyboard(userId)
            )
            .catch(() => {});
          return;
        }

        await this.sendIdeSelectorMenu(chatId, userId);
        await this.resumeQueuedMessagesOnStartup(chatId).catch(() => {});
        return;
      }

      if (data.startsWith('ide:sel:')) {
        const wsId = data.slice('ide:sel:'.length);
        const fromWorkspaceMenu = Boolean(
          (messageId && this.lastWorkspaceMenuByChat.get(chatId)?.messageId === messageId) ||
          cb.message?.text?.includes('Select a Workspace')
        );
        await this.handleSelectIde(chatId, userId, wsId, fromWorkspaceMenu ? messageId : null);
        return;
      }

      if (
        data === 'ide:reg_menu' ||
        data.startsWith('ide:cand:') ||
        data === 'ide:reg_manual' ||
        data.startsWith('ide:del:') ||
        data === 'cfg:test_jnk' ||
        data === 'cfg:set_jnk'
      ) {
        await this.telegram.clearInlineButtons(chatId, messageId);
        await this.telegram.sendMessage({
          chatId,
          text:
            `🔒 Workspace registration and Jenkins configuration are local-only and cannot be viewed or changed in Telegram.\n\n` +
            `Open <b>MAC → Settings</b> in your macOS menu bar to manage Workspaces and Jenkins.`
        });
        return;
      }

      if (data.startsWith('ide:cfg:')) {
        const wsId = data.slice('ide:cfg:'.length);
        this.pendingSettingsInputByChat.delete(String(chatId));
        this.settingsBackTargetByChatWs.set(`${chatId}:${wsId}`, 'cfg:menu');
        await this.sendWorkspaceEngineSelect(chatId, wsId, messageId);
        return;
      }

      if (data.startsWith('cfg:ws:')) {
        const wsId = data.slice('cfg:ws:'.length);
        this.pendingSettingsInputByChat.delete(String(chatId));
        await this.sendProjectSettingsMenu(chatId, wsId, messageId);
        return;
      }

      if (data.startsWith('cfg:env:')) {
        const wsId = data.slice('cfg:env:'.length);
        this.pendingSettingsInputByChat.delete(String(chatId));
        await this.configStore.reloadConfigIfChanged().catch(() => {});
        const ws = this.getWorkspace(wsId);
        if (ws) {
          const isCurrentlyMulti =
            String(ws.environmentMode || '').trim().toLowerCase() === 'multi';
          ws.environmentMode = isCurrentlyMulti ? 'single' : 'multi';
          await this.configStore.saveConfig();
          this.log(
            'config',
            `Toggled deploy mode for workspace "${this.getWorkspaceLabel(ws)}" to ${ws.environmentMode}`,
            this.getWorkspaceLabel(ws)
          );
          await this.sendProjectSettingsMenu(chatId, wsId, messageId);
        }
        return;
      }

      if (data.startsWith('cfg:mdl:')) {
        const wsId = data.slice('cfg:mdl:'.length);
        this.pendingSettingsInputByChat.delete(String(chatId));
        this.settingsBackTargetByChatWs.set(`${chatId}:${wsId}`, `cfg:ws:${wsId}`);
        await this.sendWorkspaceEngineSelect(chatId, wsId, messageId);
        return;
      }

      if (data.startsWith('cfg:histset:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        this.pendingSettingsInputByChat.delete(String(chatId));
        if (messageId) {
          await this.telegram.deleteMessage(chatId, messageId).catch(() => {});
        }
        await this.sendLatestMessagesForWorkspace(chatId, wsId);
        await this.sendProjectSettingsMenu(chatId, wsId);
        return;
      }

      if (data.startsWith('cfg:histview:') || data.startsWith('cfg:hist:')) {
        const wsId = data.startsWith('cfg:histview:')
          ? data.slice('cfg:histview:'.length)
          : data.slice('cfg:hist:'.length);
        this.pendingSettingsInputByChat.delete(String(chatId));
        if (messageId) {
          await this.telegram.deleteMessage(chatId, messageId).catch(() => {});
        }
        await this.sendLatestMessagesForWorkspace(chatId, wsId);
        await this.sendProjectSettingsMenu(chatId, wsId);
        return;
      }

      if (data.startsWith('hist:file:')) {
        const wsId = data.slice('hist:file:'.length);
        await this.sendWorkspaceHistoryDocument(chatId, wsId);
        return;
      }

      if (data.startsWith('cfg:brpick:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const idx = Number(parts[3]);
        const cached = this.cachedBranchCandidatesByChatWs.get(`${chatId}:${wsId}`);
        const picked = cached?.quickBranches?.[idx];
        const ws = this.getWorkspace(wsId);
        if (ws && picked) {
          await this.handleProjectBranchSubmitted(chatId, userId, ws, picked, messageId);
        }
        return;
      }

      if (data.startsWith('cfg:brfix:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const idx = Number(parts[3]);
        const cached = this.cachedBranchCandidatesByChatWs.get(`${chatId}:${wsId}`);
        const fixed = cached?.suggestions?.[idx];
        const ws = this.getWorkspace(wsId);
        if (ws && fixed) {
          await this.handleProjectBranchSubmitted(chatId, userId, ws, fixed, messageId);
        }
        return;
      }

      if (data.startsWith('cfg:brforce:')) {
        const wsId = data.slice('cfg:brforce:'.length);
        const ws = this.getWorkspace(wsId);
        const cached = this.cachedBranchCandidatesByChatWs.get(`${chatId}:${wsId}`);
        const pendingBranch = cached?.pendingBranch;
        if (ws && pendingBranch) {
          await this.applyWorkspaceBranchSelection(
            chatId,
            userId,
            ws,
            pendingBranch,
            cached.checkResult || null,
            messageId
          );
        }
        return;
      }

      if (data.startsWith('cfg:br:')) {
        const wsId = data.slice('cfg:br:'.length);
        await this.sendProjectBranchPrompt(chatId, wsId, userId, messageId);
        return;
      }

      if (data.startsWith('cfg:chat:')) {
        const wsId = data.slice('cfg:chat:'.length);
        this.pendingSettingsInputByChat.delete(String(chatId));
        sess.lastSettingsMenuMessageId = null;
        sess.lastSettingsMenuChatId = null;
        this.lastSettingsMenuByChat.delete(chatId);
        if (messageId) {
          await this.telegram.deleteMessage(chatId, messageId).catch(() => {});
        }
        await this.handleSelectIde(chatId, userId, wsId, null);
        return;
      }

      if (data.startsWith('mdl:f:')) {
        const [, , wsId, shortCode] = data.split(':');
        await this.handleUpdateWorkspaceModelFamily(chatId, wsId, shortCode, messageId);
        return;
      }

      if (data.startsWith('eng:')) {
        const parts = data.split(':');
        if (parts[1] === 'menu' || parts[1] === 'step1') {
          await this.sendWorkspaceEngineSelect(chatId, parts[2], messageId);
          return;
        }
        const [, wsId, eng] = parts;
        await this.handleUpdateWorkspaceEngine(chatId, wsId, eng, messageId);
        return;
      }

      if (data.startsWith('mdl:refresh:')) {
        const wsId = data.slice('mdl:refresh:'.length);
        await this.refreshAgyModelsCatalog({ chatId, wsId, messageId });
        return;
      }

      if (data.startsWith('mdl:l:')) {
        const [, , wsId, level] = data.split(':');
        await this.handleUpdateWorkspaceModelLevel(chatId, wsId, level, messageId);
        return;
      }

      if (data.startsWith('mdl:custom:')) {
        const wsId = data.slice('mdl:custom:'.length);
        await this.sendWorkspaceEngineSelect(chatId, wsId, messageId);
        return;
      }

      if (data.startsWith('chat:intercept:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        await this.activateInterceptDesktopSession(chatId, userId, wsId);
        if (messageId && cb.message?.text?.includes('Workspace Selected')) {
          const ws = this.getWorkspace(wsId);
          if (ws) {
            const hasDiff = await this.hasWorkspaceUncommittedDiff(ws);
            await this.telegram.updateInlineKeyboard(
              chatId,
              messageId,
              this.buildIdeSelectedKeyboard(
                ws,
                this.cachedDesktopSessionByWs.get(ws.id) || null,
                this.configStore.getWorkspaceState(ws.id),
                hasDiff
              )
            );
          }
        }
        return;
      }

      if (data.startsWith('chat:same:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const st = this.configStore.getWorkspaceState(wsId);
        st.isDesktopIntercepted = false;
        await this.activateSameChat(chatId, userId, wsId);
        if (messageId && cb.message?.text?.includes('Workspace Selected')) {
          const ws = this.getWorkspace(wsId);
          if (ws) {
            const hasDiff = await this.hasWorkspaceUncommittedDiff(ws);
            await this.telegram.updateInlineKeyboard(
              chatId,
              messageId,
              this.buildIdeSelectedKeyboard(
                ws,
                this.cachedDesktopSessionByWs.get(ws.id) || null,
                this.configStore.getWorkspaceState(ws.id),
                hasDiff
              )
            );
          }
        }
        return;
      }

      if (data.startsWith('chat:pick:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const idx = Number(parts[3]);
        const list = this.cachedRecentChatsByWs.get(wsId) || [];
        const chosen = list[idx];
        if (chosen) {
          const st = this.configStore.getWorkspaceState(wsId);
          st.conversationId = chosen.conversationId;
          st.continueLatest = false;
          st.isDesktopIntercepted = false;
          await this.configStore.saveState();
        }
        await this.activateSameChat(chatId, userId, wsId);
        if (messageId && cb.message?.text?.includes('Workspace Selected')) {
          const ws = this.getWorkspace(wsId);
          if (ws) {
            const hasDiff = await this.hasWorkspaceUncommittedDiff(ws);
            await this.telegram.updateInlineKeyboard(
              chatId,
              messageId,
              this.buildIdeSelectedKeyboard(
                ws,
                this.cachedDesktopSessionByWs.get(ws.id) || null,
                this.configStore.getWorkspaceState(ws.id),
                hasDiff
              )
            );
          }
        }
        return;
      }

      if (data.startsWith('chat:new:')) {
        const wsId = data.slice('chat:new:'.length);
        const st = this.configStore.getWorkspaceState(wsId);
        st.isDesktopIntercepted = false;
        st.interceptedSession = null;
        await this.activateNewChat(chatId, wsId);
        if (messageId && cb.message?.text?.includes('Workspace Selected')) {
          const ws = this.getWorkspace(wsId);
          if (ws) {
            const hasDiff = await this.hasWorkspaceUncommittedDiff(ws);
            await this.telegram.updateInlineKeyboard(
              chatId,
              messageId,
              this.buildIdeSelectedKeyboard(
                ws,
                this.cachedDesktopSessionByWs.get(ws.id) || null,
                this.configStore.getWorkspaceState(ws.id),
                hasDiff
              )
            );
          }
        }
        return;
      }

      if (data.startsWith('chat:hist:')) {
        const wsId = data.slice('chat:hist:'.length);
        if (messageId) {
          await this.telegram.deleteMessage(chatId, messageId).catch(() => {});
        }
        await this.sendLatestMessagesForWorkspace(chatId, wsId);
        await this.sendWorkspaceSelectedPrompt(chatId, wsId);
        return;
      }

      if (data.startsWith('photo:run:')) {
        const wsId = data.slice('photo:run:'.length);
        const ws = this.getWorkspace(wsId);
        if (ws) {
          const senderName = cb.from
            ? cb.from.username
              ? `@${cb.from.username}`
              : [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || String(cb.from.id)
            : '';
          await this.#flushInputBatch(wsId);
          await this.telegram.clearInlineButtons(chatId, messageId);
          if (this.configStore.getWorkspaceState(wsId).phase === 'IDLE') {
            await this.startAgentTurn(chatId, ws, '', {
              replyToMessageId: messageId || null,
              user: senderName
            });
          }
        }
        return;
      }

      if (data.startsWith('photo:clr:')) {
        const wsId = data.slice('photo:clr:'.length);
        this.#cancelInputBatch(wsId);
        const st = this.configStore.getWorkspaceState(wsId);
        const toRemove = [...(st.pendingPhotos || [])];
        st.pendingPhotos = [];
        await this.configStore.saveState();
        for (const item of toRemove) {
          if (item?.path) await fsp.rm(item.path, { force: true }).catch(() => {});
          if (item?.noticeMessageId && Number(item.noticeMessageId) !== Number(messageId)) {
            await this.telegram.clearInlineButtons(item.chatId || chatId, item.noticeMessageId).catch(() => {});
          }
        }
        await this.telegram.clearInlineButtons(chatId, messageId);
        await this.#sendWorkspaceMessage(this.getWorkspace(wsId) || { id: wsId }, {
          chatId,
          text: '🗑 Cleared attached file(s)/photo(s).'
        });
        return;
      }

      if (data.startsWith('file:rm:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const fileItemId = parts[3];
        this.#cancelInputBatch(wsId);
        const st = this.configStore.getWorkspaceState(wsId);
        st.pendingPhotos = Array.isArray(st.pendingPhotos) ? st.pendingPhotos : [];

        const idx =
          fileItemId === 'last'
            ? st.pendingPhotos.length - 1
            : st.pendingPhotos.findIndex((p) => p && p.id === fileItemId);

        if (idx === -1 || idx < 0) {
          await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          return;
        }

        const [removed] = st.pendingPhotos.splice(idx, 1);
        await this.configStore.saveState();
        if (removed?.path) {
          await fsp.rm(removed.path, { force: true }).catch(() => {});
        }
        const removedLabel = removed?.originalName || removed?.fileName || 'file';
        const remainingCount = st.pendingPhotos.length;
        if (chatId && messageId) {
          await this.#editWorkspaceMessage(this.getWorkspace(wsId) || { id: wsId }, {
            chatId,
            messageId,
            text:
              `🗑 Removed attached file <code>${escapeHtml(removedLabel)}</code>` +
              (remainingCount > 0
                ? ` (${remainingCount}/${MAX_FILES_PER_TURN} still attached).`
                : '.'),
            replyMarkup: { inline_keyboard: [] }
          }).catch(async () => {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          });
        }
        return;
      }

      if (data.startsWith('file:rmbatch:')) {
        const wsId = data.slice('file:rmbatch:'.length);
        this.#cancelInputBatch(wsId);
        const st = this.configStore.getWorkspaceState(wsId);
        const toRemove = [...(st.pendingPhotos || [])];
        st.pendingPhotos = [];
        await this.configStore.saveState();
        for (const item of toRemove) {
          if (item?.path) await fsp.rm(item.path, { force: true }).catch(() => {});
          if (item?.noticeMessageId && Number(item.noticeMessageId) !== Number(messageId)) {
            await this.telegram.clearInlineButtons(item.chatId || chatId, item.noticeMessageId).catch(() => {});
          }
        }
        if (chatId && messageId) {
          await this.#editWorkspaceMessage(this.getWorkspace(wsId) || { id: wsId }, {
            chatId,
            messageId,
            text: '🗑 Removed attached file(s).',
            replyMarkup: { inline_keyboard: [] }
          }).catch(async () => {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          });
        }
        return;
      }

      if (data.startsWith('file:qrm:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const candidateId = parts[3];
        const fileItemId = parts[4];
        const st = this.configStore.getWorkspaceState(wsId);
        const candidate = this.#getPendingQueueCandidate(st, candidateId);
        if (!candidate || !Array.isArray(candidate.photos)) {
          await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          return;
        }
        const idx = candidate.photos.findIndex((p) => p && p.id === fileItemId);
        if (idx === -1) {
          await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          return;
        }
        const [removed] = candidate.photos.splice(idx, 1);
        if (removed?.path) {
          await fsp.rm(removed.path, { force: true }).catch(() => {});
        }
        if (candidate.photos.length === 0 && !candidate.text) {
          this.#deletePendingQueueCandidate(st, candidateId);
        } else {
          this.#savePendingQueueCandidate(st, candidate);
        }
        await this.configStore.saveState();
        const removedLabel = removed?.originalName || removed?.fileName || 'file';
        const remainingCount = candidate.photos.length;
        if (chatId && messageId) {
          await this.#editWorkspaceMessage(this.getWorkspace(wsId) || { id: wsId }, {
            chatId,
            messageId,
            text:
              `🗑 Removed attached file <code>${escapeHtml(removedLabel)}</code>` +
              (remainingCount > 0
                ? ` (${remainingCount}/${MAX_FILES_PER_TURN} still attached).`
                : '.'),
            replyMarkup: { inline_keyboard: [] }
          }).catch(async () => {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          });
        }
        return;
      }

      if (data.startsWith('agent:queue:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const candidateId = parts[3];
        const ws = this.getWorkspace(wsId);
        if (!ws) return;
        const wsLabel = this.getWorkspaceLabel(ws);
        const st = this.configStore.getWorkspaceState(ws.id);
        let candidate = this.#getPendingQueueCandidate(st, candidateId);
        if (!candidate) {
          candidate = await this.#reconstructQueueCandidateFromCallback(ws, cb, candidateId);
        }

        if (!candidate) {
          if (chatId && messageId) {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          }
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `⚠️ Message expired or was already queued in <b>${escapeHtml(wsLabel)}</b>.`
          });
          return;
        }

        st.messageQueue = st.messageQueue || [];
        const queuePos = st.messageQueue.length + 1;
        st.messageQueue.push({
          id: candidateId,
          queueNumber: queuePos,
          text: candidate.text,
          user: candidate.user || 'User',
          photos: candidate.photos || [],
          chatId: candidate.chatId || chatId,
          userMessageId: candidate.userMessageId || null,
          queueMessageId: messageId,
          queuedAt: candidate.createdAt
        });
        this.#deletePendingQueueCandidate(st, candidateId);
        await this.configStore.saveState();
        const preview = candidate.text
          ? (candidate.text.length > 70 ? candidate.text.slice(0, 67) + '…' : candidate.text)
          : (candidate.photos?.length ? `[${candidate.photos.length} file(s)]` : '(Message)');

        const isJenkinsRunning = Boolean(
          st.runningJenkins ||
          st.phase === 'RUNNING_JENKINS' ||
          st.phase === 'RUNNING_PROD_JENKINS' ||
          st.phase === 'RUNNING_REVERT_JENKINS'
        );
        const isAgentActive = Boolean(this.runtime.get(ws.id)?.abortAgent || st.phase === 'RUNNING_AGENT');
        const hasParallelGateTurn = this.#isParallelTurnActive(ws.id, st);

        if (isJenkinsRunning && !hasParallelGateTurn) {
          const poppedItem = st.messageQueue.pop();
          if (st.activeTurn && !st.deployingTurn) {
            st.deployingTurn = st.activeTurn;
            this.#removeDeployedCommitsFromAccumulated(st, st.deployingTurn);
          }
          await this.configStore.saveState();

          const waitingCount = Array.isArray(st.messageQueue) ? st.messageQueue.length : 0;
          const isLocalCmd = this.isRunningLocalCommandState(st);
          const localPhrase = isLocalCmd
            ? this.formatLocalRepoCommandPhrase(this.getRunningLocalCommandRepoNames(st, ws))
            : '';

          // Remove the Queue Message prompt so only a single combined working message exists in chat
          let deletedPrompt = false;
          if (chatId && messageId) {
            try {
              deletedPrompt = Boolean(await this.telegram.deleteMessage(chatId, messageId));
            } catch {}
          }

          const notice = this.#buildQueuedExecutionNotice(
            wsLabel,
            {
              queueNumber: queuePos,
              text: candidate.text,
              photos: candidate.photos || [],
              userMessageId: candidate.userMessageId || null,
              queueMessageId: !deletedPrompt ? poppedItem?.queueMessageId || messageId : null
            },
            {
              reason: 'parallel_jenkins',
              chatId,
              waitingCount,
              localCommandPhrase: localPhrase
            }
          );

          this.log(
            'agent',
            `Message queued for workspace "${wsLabel}" (${notice.queueTag}) running in parallel with ${isLocalCmd ? localPhrase : 'Jenkins'}: ${notice.previewText}`,
            wsLabel
          );

          st.pendingPhotos = candidate.photos || [];
          await this.startAgentTurn(chatId, ws, candidate.text || '', {
            replyToMessageId: notice.anchorMsgId || null,
            user: candidate.user || '',
            existingStatusMessageId: !deletedPrompt && messageId ? messageId : null,
            queueInfo: {
              queueNumber: notice.queueNum,
              waitingCount,
              queueTag: notice.queueTag,
              promptText: notice.previewText,
              anchorLink: notice.anchorLink || '',
              noticeHeader: notice.reasonHeader || ''
            }
          });
          return;
        }

        // If the previous gate step or Jenkins deploy ALREADY finished before/as Queue Message was clicked, execute immediately!
        if (!hasParallelGateTurn && !isJenkinsRunning && (st.phase === 'IDLE' || st.phase === 'SELECT_CHAT')) {
          let deletedPrompt = false;
          if (chatId && messageId) {
            try {
              deletedPrompt = Boolean(await this.telegram.deleteMessage(chatId, messageId));
            } catch {}
          }
          if (deletedPrompt && st.messageQueue.length > 0) {
            const lastItem = st.messageQueue[st.messageQueue.length - 1];
            if (lastItem && lastItem.id === candidateId) {
              lastItem.queueMessageId = null;
            }
          }
          await this.#executeNextQueuedMessage(chatId, ws, st, {
            reason: 'immediate',
            existingStatusMessageId: !deletedPrompt && messageId ? messageId : null
          });
          return;
        }

        const showRunAsFix = st.phase === 'AWAITING_COMMIT_CHOICE' || st.phase === 'AWAITING_FIX_PROMPT';
        const statusLine = isAgentActive
          ? 'It will be executed before Jenkins deployment once the current agent finishes.'
          : 'It will be executed once you complete or skip the current step.';
        await this.#editWorkspaceMessage(ws, {
          chatId,
          messageId,
          text: this.#withHashtagFooter(
            ws,
            `📥 <b>Message queued (#${queuePos}) for ${escapeHtml(wsLabel)}</b>\n` +
              `<i>"${escapeHtml(preview)}"</i>\n\n` +
              `${statusLine}`
          ),
          replyMarkup: this.#buildQueuedMessageReplyMarkup(ws, st, candidateId, {
            includeRunAsFix: !isAgentActive && showRunAsFix
          })
        });
        this.log('agent', `Message queued for workspace "${wsLabel}" (#${queuePos}): ${preview}`, wsLabel);
        return;
      }

      if (data.startsWith('agent:fix:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const candidateId = parts[3];
        const ws = this.getWorkspace(wsId);
        if (!ws) return;
        const wsLabel = this.getWorkspaceLabel(ws);
        const st = this.configStore.getWorkspaceState(ws.id);
        let candidate = this.#getPendingQueueCandidate(st, candidateId);
        if (!candidate) {
          candidate = await this.#reconstructQueueCandidateFromCallback(ws, cb, candidateId);
        }
        if (!candidate) {
          if (chatId && messageId) {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          }
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `⚠️ Message expired or already processed.`
          });
          return;
        }

        this.#deletePendingQueueCandidate(st, candidateId);
        await this.configStore.saveState();
        await this.clearWorkspacePromptButtons(ws.id, chatId, messageId);

        const preview = candidate.text
          ? (candidate.text.length > 70 ? candidate.text.slice(0, 67) + '…' : candidate.text)
          : (candidate.photos?.length ? `[${candidate.photos.length} file(s)]` : '(Fix)');

        let deletedPrompt = false;
        if (chatId && messageId) {
          try {
            deletedPrompt = Boolean(await this.telegram.deleteMessage(chatId, messageId));
          } catch {}
        }

        const waitingCount = Array.isArray(st.messageQueue) ? st.messageQueue.length : 0;
        const fixNotice =
          `<i>"${escapeHtml(preview)}"</i>\n` +
          (waitingCount > 0
            ? `Running fix now before ${waitingCount} queued message${waitingCount === 1 ? '' : 's'}. Commit will be requested after fix.`
            : `Running fix now. Commit will be requested after fix.`);

        st.pendingPhotos = candidate.photos || [];
        await this.startAgentTurn(chatId, ws, candidate.text || '', {
          isAddFix: true,
          extraNotice: fixNotice,
          extraNoticeRawHtml: true,
          existingStatusMessageId: !deletedPrompt && messageId ? messageId : null,
          replyToMessageId: candidate.userMessageId || null,
          user: candidate.user || ''
        });
        return;
      }

      if (data.startsWith('agent:runfix:')) {
        await this.processExternalQueueActions();
        const parts = data.split(':');
        const wsId = parts[2];
        const candidateId = parts[3];
        const ws = this.getWorkspace(wsId);
        if (!ws) return;
        const wsLabel = this.getWorkspaceLabel(ws);
        const st = this.configStore.getWorkspaceState(ws.id);

        const queueIndex = st.messageQueue ? st.messageQueue.findIndex((item) => item.id === candidateId) : -1;
        if (queueIndex === -1) {
          if (chatId && messageId) {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          }
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `⚠️ Queued message not found or already executed.`
          });
          return;
        }

        const [item] = st.messageQueue.splice(queueIndex, 1);
        st.messageQueue.forEach((qItem, idx) => {
          qItem.queueNumber = idx + 1;
        });
        await this.configStore.saveState();
        await this.clearWorkspacePromptButtons(ws.id, chatId, messageId);

        const preview = item.text
          ? (item.text.length > 70 ? item.text.slice(0, 67) + '…' : item.text)
          : (item.photos?.length ? `[${item.photos.length} file(s)]` : '(Fix)');

        let deletedPrompt = false;
        if (chatId && messageId) {
          try {
            deletedPrompt = Boolean(await this.telegram.deleteMessage(chatId, messageId));
          } catch {}
        }

        const waitingCount = st.messageQueue.length;
        const fixNotice =
          `<i>"${escapeHtml(preview)}"</i>\n` +
          (waitingCount > 0
            ? `Running queued message as fix now before ${waitingCount} queued message${waitingCount === 1 ? '' : 's'}. Commit will be requested after fix.`
            : `Running queued message as fix now. Commit will be requested after fix.`);

        st.pendingPhotos = item.photos || [];
        await this.startAgentTurn(chatId, ws, item.text || '', {
          isAddFix: true,
          extraNotice: fixNotice,
          extraNoticeRawHtml: true,
          existingStatusMessageId: !deletedPrompt && messageId ? messageId : null,
          replyToMessageId: item.userMessageId || null,
          user: item.user || ''
        });
        return;
      }

      if (data.startsWith('agent:dequeue:')) {
        await this.processExternalQueueActions();
        const parts = data.split(':');
        const wsId = parts[2];
        const candidateId = parts[3];
        const ws = this.getWorkspace(wsId);
        if (!ws) return;
        const wsLabel = this.getWorkspaceLabel(ws);
        const st = this.configStore.getWorkspaceState(ws.id);

        const queueIndex = st.messageQueue ? st.messageQueue.findIndex(item => item.id === candidateId) : -1;
        if (queueIndex === -1) {
          if (chatId && messageId) {
            await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
          }
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `⚠️ Cannot remove from queue: message processing has already started or it is no longer queued in <b>${escapeHtml(wsLabel)}</b>.`
          });
          return;
        }

        const [removedItem] = st.messageQueue.splice(queueIndex, 1);
        st.messageQueue.forEach((item, idx) => {
          item.queueNumber = idx + 1;
        });
        await this.configStore.saveState();

        const preview = removedItem.text
          ? (removedItem.text.length > 70 ? removedItem.text.slice(0, 67) + '…' : removedItem.text)
          : (removedItem.photos?.length ? `[${removedItem.photos.length} file(s)]` : '(Message)');

        const targetChatId = chatId || removedItem.chatId;
        const targetMessageId = messageId || removedItem.queueMessageId;
        if (targetChatId && targetMessageId) {
          await this.#editWorkspaceMessage(ws, {
            chatId: targetChatId,
            messageId: targetMessageId,
            text:
              `🗑 <b>Removed from queue for ${escapeHtml(wsLabel)}</b>\n` +
              `<i>"${escapeHtml(preview)}"</i>\n\n` +
              `This message was removed and will not be executed.`,
            replyMarkup: { inline_keyboard: [] }
          });
        }
        this.log('agent', `Message removed from queue for workspace "${wsLabel}": ${preview}`, wsLabel);
        return;
      }

      if (data.startsWith('agent:autocont:')) {
        const wsId = data.slice('agent:autocont:'.length);
        await this.handleToggleAutoContinue(chatId, wsId, messageId);
        return;
      }

      if (data.startsWith('agent:stop:')) {
        const wsId = data.slice('agent:stop:'.length);
        await this.#stopAgentForWorkspace(chatId, wsId, messageId);
        return;
      }

      if (data.startsWith('agent:retry:')) {
        const wsId = data.slice('agent:retry:'.length);
        const senderName = cb.from
          ? cb.from.username
            ? `@${cb.from.username}`
            : [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || String(cb.from.id)
          : '';
        await this.handleRetryLastMessage(chatId, wsId, messageId, userId, senderName);
        return;
      }

      if (data.startsWith('cmt:yes:')) {
        const wsId = data.slice('cmt:yes:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleCommitYes(chatId, wsId, '');
        return;
      }

      if (data.startsWith('cmt:no:')) {
        const wsId = data.slice('cmt:no:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleCommitNo(chatId, wsId);
        return;
      }

      if (data.startsWith('cmt:br:')) {
        const wsId = data.slice('cmt:br:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.promptForCustomBranch(chatId, wsId);
        return;
      }

      if (data.startsWith('cmt:fix:')) {
        const wsId = data.slice('cmt:fix:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.promptForAddFix(chatId, wsId);
        return;
      }

      if (data.startsWith('cmt:back:')) {
        const wsId = data.slice('cmt:back:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        const ws = this.getWorkspace(wsId);
        if (ws) {
          const st = this.configStore.getWorkspaceState(ws.id);
          st.phase = 'AWAITING_COMMIT_CHOICE';
          await this.configStore.saveState();
          await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
        }
        return;
      }

      if (data.startsWith('cmt:repush:')) {
        const wsId = data.slice('cmt:repush:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRetryGitPush(chatId, wsId);
        return;
      }

      if (data.startsWith('jnk:yes:')) {
        const wsId = data.slice('jnk:yes:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: false,
          mode: 'matched',
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('jnk:all:')) {
        const wsId = data.slice('jnk:all:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: false,
          mode: 'all',
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('jnk:one:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const jobIndex = Number(parts[3]);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: false,
          mode: 'single',
          jobIndex,
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('jnk:no:')) {
        const wsId = data.slice('jnk:no:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, false, { isAfterRevert: false });
        return;
      }

      if (data.startsWith('ok:prodall:')) {
        const wsId = data.slice('ok:prodall:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleOkDeployProd(chatId, wsId, { mode: 'all' });
        return;
      }

      if (data.startsWith('ok:prod:')) {
        const wsId = data.slice('ok:prod:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleOkDeployProd(chatId, wsId);
        return;
      }

      if (data.startsWith('ok:yes:')) {
        const wsId = data.slice('ok:yes:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleOkConfirm(chatId, wsId);
        return;
      }

      if (data.startsWith('ok:rev:')) {
        const wsId = data.slice('ok:rev:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRevertBadCommit(chatId, wsId);
        return;
      }

      if (data.startsWith('fix:err:')) {
        const wsId = data.slice('fix:err:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleFixJenkinsError(chatId, wsId);
        return;
      }

      if (data.startsWith('rjnk:yes:')) {
        const wsId = data.slice('rjnk:yes:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: true,
          mode: 'matched',
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('rjnk:all:')) {
        const wsId = data.slice('rjnk:all:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: true,
          mode: 'all',
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('rjnk:one:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const jobIndex = Number(parts[3]);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: true,
          mode: 'single',
          jobIndex,
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('rjnk:no:')) {
        const wsId = data.slice('rjnk:no:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, false, { isAfterRevert: true });
        return;
      }

      if (data.startsWith('rjnk:run:')) {
        const parts = data.split(':');
        const wsId = parts[2];
        const runMode = parts[3] || 'matched';
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, true, {
          isAfterRevert: false,
          mode: runMode,
          editMessageId: messageId
        });
        return;
      }

      if (data.startsWith('rjnk:skip:')) {
        const wsId = data.slice('rjnk:skip:'.length);
        await this.clearWorkspacePromptButtons(wsId, chatId, messageId);
        await this.handleRunJenkinsChoice(chatId, wsId, false, { isAfterRevert: false });
        return;
      }

      if (data === 'cfg:menu') {
        this.pendingSettingsInputByChat.delete(String(chatId));
        await this.sendSettingsAndRegisterMenu(chatId, userId, messageId);
        return;
      }
    } catch (err) {
      await this.telegram.sendMessage({
        chatId,
        text: `❌ Error: ${escapeHtml(err.message || String(err))}`
      });
    }
  }

  #canFitTwoColumnPair(btnA, btnB, { maxBtnChars = 22, maxPairChars = 36 } = {}) {
    if (!btnA || !btnB) return false;
    const lenA = Array.from(String(btnA.text || '').trim()).length;
    const lenB = Array.from(String(btnB.text || '').trim()).length;
    return lenA <= maxBtnChars && lenB <= maxBtnChars && lenA + lenB <= maxPairChars;
  }

  #packInlineButtons(buttons = [], { maxBtnChars = 22, maxPairChars = 36 } = {}) {
    const valid = (Array.isArray(buttons) ? buttons : []).filter(Boolean);
    const rows = [];
    let pending = null;

    for (const btn of valid) {
      const btnLen = Array.from(String(btn.text || '').trim()).length;
      if (btnLen > maxBtnChars) {
        if (pending) {
          rows.push([pending]);
          pending = null;
        }
        rows.push([btn]);
        continue;
      }

      if (!pending) {
        pending = btn;
      } else if (this.#canFitTwoColumnPair(pending, btn, { maxBtnChars, maxPairChars })) {
        rows.push([pending, btn]);
        pending = null;
      } else {
        rows.push([pending]);
        pending = btn;
      }
    }

    if (pending) {
      rows.push([pending]);
    }
    return rows;
  }

  buildWorkspaceMenuKeyboard(userId) {
    const sess = this.configStore.getUserSession(userId);
    const workspaces = this.configStore.config.workspaces || [];
    const buttons = workspaces.map((ws) => {
      const st = this.configStore.getWorkspaceState(ws.id);
      const activeMark = sess.selectedWorkspaceId === ws.id ? ' •' : '';
      const wsLabel = this.getWorkspaceLabel(ws);
      return {
        text: `${phaseIcon(st.phase)} ${wsLabel}${activeMark}`,
        callback_data: `ide:sel:${ws.id}`
      };
    });
    buttons.push({ text: '⚙️ Settings', callback_data: 'cfg:menu' });

    return this.#packInlineButtons(buttons);
  }

  // ── Menus: Select / Switch Workspaces & Per-Workspace AI Model Settings ────
  async sendIdeSelectorMenu(chatId, userId, heading = '🗂 <b>Select a Workspace</b>') {
    return this.runWithMenuLock(chatId, async () => {
      const sess = this.configStore.getUserSession(userId);
      this.lastWorkspaceDetailByChat.delete(chatId);

      // Clean up any existing Settings menu when switching to Workspaces
      const prevSettingsMessageId =
        sess.lastSettingsMenuMessageId || this.lastSettingsMenuByChat.get(chatId)?.messageId;
      if (prevSettingsMessageId) {
        const delSettingsChatId = sess.lastSettingsMenuChatId || chatId;
        sess.lastSettingsMenuMessageId = null;
        sess.lastSettingsMenuChatId = null;
        this.lastSettingsMenuByChat.delete(chatId);
        try {
          await this.telegram.deleteMessage(delSettingsChatId, prevSettingsMessageId);
        } catch {
          // Ignore if already deleted or expired
        }
      }

      const prevMenuMessageId =
        sess.lastWorkspaceMenuMessageId || this.lastWorkspaceMenuByChat.get(chatId)?.messageId;
      const isAlreadyInWorkspaces = sess.currentView === 'WORKSPACES' && Boolean(prevMenuMessageId);

      if (isAlreadyInWorkspaces) {
        const delChatId = sess.lastWorkspaceMenuChatId || chatId;
        sess.lastWorkspaceMenuMessageId = null;
        sess.lastWorkspaceMenuChatId = null;
        this.lastWorkspaceMenuByChat.delete(chatId);
        try {
          await this.telegram.deleteMessage(delChatId, prevMenuMessageId);
        } catch {
          // Ignore if already deleted or expired
        }
      }

      const rows = this.buildWorkspaceMenuKeyboard(userId);
      const workspaces = this.configStore.config.workspaces || [];
      const workspaceTags = Array.from(
        new Set(workspaces.map((ws) => formatWorkspaceHashtag(ws)).filter(Boolean))
      );
      const tagsSection =
        workspaceTags.length > 0 ? `\n\n<b>TAGS</b>\n${workspaceTags.join(' ')}` : '';

      const sent = await this.telegram.sendMessage({
        chatId,
        text:
          workspaces.length > 0
            ? `${heading}\n\n🟢 <i>Ready</i>\n🟠 <i>Running</i>\n🟣 <i>Waiting for your Yes/No</i>${tagsSection}`
            : `No Workspaces configured yet.\n\nOpen <b>MAC → Settings</b> in your macOS menu bar to add a Workspace.`,
        replyMarkup: { inline_keyboard: rows }
      });

      if (sent?.message_id) {
        sess.currentView = 'WORKSPACES';
        sess.lastWorkspaceMenuMessageId = sent.message_id;
        sess.lastWorkspaceMenuChatId = chatId;
        this.lastWorkspaceMenuByChat.set(chatId, { messageId: sent.message_id, userId });
        await this.configStore.saveState();
      }
    });
  }

  async sendSettingsAndRegisterMenu(chatId, userId, editMessageId = null) {
    return this.runWithMenuLock(chatId, async () => {
      const sess = this.configStore.getUserSession(userId);
      this.pendingSettingsInputByChat.delete(String(chatId));
      this.lastWorkspaceDetailByChat.delete(chatId);

      // Clean up any existing Workspace menu when switching to Settings
      const prevWorkspaceMessageId =
        sess.lastWorkspaceMenuMessageId || this.lastWorkspaceMenuByChat.get(chatId)?.messageId;
      if (prevWorkspaceMessageId && prevWorkspaceMessageId !== editMessageId) {
        const delWorkspaceChatId = sess.lastWorkspaceMenuChatId || chatId;
        sess.lastWorkspaceMenuMessageId = null;
        sess.lastWorkspaceMenuChatId = null;
        this.lastWorkspaceMenuByChat.delete(chatId);
        try {
          await this.telegram.deleteMessage(delWorkspaceChatId, prevWorkspaceMessageId);
        } catch {
          // Ignore if already deleted or expired
        }
      }

      // If already in SETTINGS or previous settings menu exists, delete it so we reload without duplicates
      const prevSettingsMessageId =
        sess.lastSettingsMenuMessageId || this.lastSettingsMenuByChat.get(chatId)?.messageId;
      const isAlreadyInSettings = sess.currentView === 'SETTINGS' && Boolean(prevSettingsMessageId);

      if ((isAlreadyInSettings || prevSettingsMessageId) && prevSettingsMessageId !== editMessageId) {
        const delSettingsChatId = sess.lastSettingsMenuChatId || chatId;
        sess.lastSettingsMenuMessageId = null;
        sess.lastSettingsMenuChatId = null;
        this.lastSettingsMenuByChat.delete(chatId);
        try {
          await this.telegram.deleteMessage(delSettingsChatId, prevSettingsMessageId);
        } catch {
          // Ignore if already deleted or expired
        }
      }

      const allWorkspaces = this.configStore.config.workspaces || [];

      const workspaceButtons = allWorkspaces.map((item) => ({
        text: `🛠️ ${this.getWorkspaceLabel(item)}`,
        callback_data: `cfg:ws:${item.id}`
      }));
      const rows = this.#packInlineButtons([
        ...workspaceButtons,
        { text: '« Back', callback_data: 'ide:menu' }
      ]);

      const appVersion = readAppPackageVersion();
      const settingsHeader =
        `⚙️ <b>Settings</b>\n` +
        `AI MAC <code>v${escapeHtml(appVersion)}</code>\n` +
        `<a href="https://domonk.com">DOMONK Factory</a>`;
      const text =
        allWorkspaces.length > 0
          ? `${settingsHeader}\n\nChoose a project:`
          : `${settingsHeader}\n\n<i>(No Workspaces configured — open <b>MAC → Settings</b> in your macOS menu bar)</i>`;
      const replyMarkup = { inline_keyboard: rows };

      if (editMessageId) {
        try {
          await this.telegram.editMessageText({
            chatId,
            messageId: editMessageId,
            text,
            replyMarkup
          });
          sess.currentView = 'SETTINGS';
          sess.lastSettingsMenuMessageId = editMessageId;
          sess.lastSettingsMenuChatId = chatId;
          this.lastSettingsMenuByChat.set(chatId, { messageId: editMessageId, userId });
          await this.configStore.saveState();
          return;
        } catch {
          // Fallback to sendMessage if edit fails
        }
      }

      const sent = await this.telegram.sendMessage({
        chatId,
        text,
        replyMarkup
      });

      if (sent?.message_id) {
        sess.currentView = 'SETTINGS';
        sess.lastSettingsMenuMessageId = sent.message_id;
        sess.lastSettingsMenuChatId = chatId;
        this.lastSettingsMenuByChat.set(chatId, { messageId: sent.message_id, userId });
        await this.configStore.saveState();
      }
    });
  }

  getEngineLabel(engine) {
    const norm = String(engine || '').toLowerCase();
    switch (norm) {
      case 'aider':
        return 'Aider CLI';
      case 'codex':
        return 'OpenAI Codex';
      case 'cloudcode':
      case 'cloud-code':
        return 'Google Cloud Code';
      case 'direct-api':
      case 'api':
        return 'Direct API';
      case 'agy':
      default:
        return 'AGY CLI';
    }
  }

  getConfiguredEngines(ws = null) {
    const list = [];
    const cfg = this.configStore.config;

    // 1. AGY CLI: configured if binary exists on disk or resolvable
    const agyBin = cfg.agyBin || resolveDefaultAgyBin();
    if (isExecutableFile(agyBin) || agyBin === 'agy') {
      list.push({ id: 'agy', label: 'AGY CLI' });
    }

    // 2. Aider CLI: configured if binary path is set and executable
    const aiderCandidate = cfg.aiderBin || resolveDefaultAiderBin();
    if (aiderCandidate && isExecutableFile(aiderCandidate)) {
      list.push({ id: 'aider', label: 'Aider CLI' });
    }

    // 3. OpenAI Codex CLI: configured if binary path is set and executable
    const codexCandidate = cfg.codexBin || resolveDefaultCodexBin();
    if (codexCandidate && isExecutableFile(codexCandidate)) {
      list.push({ id: 'codex', label: 'OpenAI Codex' });
    }

    // 4. Google Cloud Code CLI: configured if binary path is set and executable
    const cloudCodeCandidate = cfg.cloudCodeBin || resolveDefaultCloudCodeBin();
    if (cloudCodeCandidate && isExecutableFile(cloudCodeCandidate)) {
      list.push({ id: 'cloudcode', label: 'Google Cloud Code' });
    }

    // 5. Direct API: configured if any API key or custom endpoint is configured
    const hasDirectApiKey = Boolean(
      cfg.openaiApiKey ||
      cfg.anthropicApiKey ||
      cfg.deepseekApiKey ||
      cfg.qwenApiKey ||
      cfg.customApiBaseUrl
    );
    if (hasDirectApiKey) {
      list.push({ id: 'direct-api', label: 'Direct API' });
    }

    // If workspace already has an engine explicitly set, retain it
    if (ws?.engine && !list.some((e) => e.id === ws.engine)) {
      list.push({ id: ws.engine, label: this.getEngineLabel(ws.engine) });
    }

    // Fallback: If no engine was detected, default to 'agy' so menu is never empty
    if (list.length === 0) {
      list.push({ id: 'agy', label: 'AGY CLI' });
    }

    return list;
  }

  getAvailableModelsForEngine(engine = 'agy') {
    const normEngine = String(engine || '').toLowerCase();
    const cfg = this.configStore.config;

    if (normEngine === 'agy') {
      if (Array.isArray(cfg.agyModels) && cfg.agyModels.length > 0) {
        const fromConfig = catalogToModelFamilies(cfg.agyModels);
        if (fromConfig.length > 0) {
          return fromConfig;
        }
      }
      return [...GEMINI_MODEL_FAMILIES];
    }

    if (normEngine === 'cloudcode' || normEngine === 'cloud-code') {
      return DEFAULT_AGENT_MODEL_FAMILIES.filter(
        (fam) =>
          fam.family === 'google-cloud-code' ||
          fam.family === 'gemini-4-carbon' ||
          fam.family === 'gemini-4-neon' ||
          fam.family === 'gemini-4-hydrogen'
      );
    }

    if (normEngine === 'codex') {
      return DEFAULT_AGENT_MODEL_FAMILIES.filter(
        (fam) =>
          fam.family === 'openai-codex' ||
          fam.family === 'gpt-4o' ||
          fam.family === 'o3-mini' ||
          fam.family === 'o1'
      );
    }

    if (normEngine === 'aider') {
      const hasSpecificKeys = Boolean(
        cfg.anthropicApiKey || cfg.openaiApiKey || cfg.deepseekApiKey || cfg.qwenApiKey
      );
      if (!hasSpecificKeys) {
        return DEFAULT_AGENT_MODEL_FAMILIES.filter(
          (fam) =>
            fam.family === 'claude-3-7-sonnet' ||
            fam.family === 'claude-3-5-sonnet' ||
            fam.family === 'gpt-4o' ||
            fam.family === 'o3-mini' ||
            fam.family === 'deepseek-chat' ||
            fam.family === 'deepseek-reasoner' ||
            fam.family === 'qwen-2.5-coder-32b'
        );
      }
      return DEFAULT_AGENT_MODEL_FAMILIES.filter((fam) => {
        if (cfg.anthropicApiKey && fam.family.startsWith('claude-3')) return true;
        if (
          cfg.openaiApiKey &&
          (fam.family.startsWith('gpt-4') || fam.family.startsWith('o3') || fam.family === 'o1')
        )
          return true;
        if (cfg.deepseekApiKey && fam.family.startsWith('deepseek')) return true;
        if (cfg.qwenApiKey && fam.family.startsWith('qwen')) return true;
        return false;
      });
    }

    if (normEngine === 'direct-api') {
      const hasAnyKey = Boolean(
        cfg.deepseekApiKey ||
        cfg.openaiApiKey ||
        cfg.anthropicApiKey ||
        cfg.qwenApiKey ||
        cfg.customApiBaseUrl
      );
      if (!hasAnyKey) {
        return DEFAULT_AGENT_MODEL_FAMILIES.filter(
          (fam) =>
            fam.family.startsWith('deepseek') ||
            fam.family.startsWith('gpt-4') ||
            fam.family.startsWith('o3') ||
            fam.family === 'o1' ||
            fam.family.startsWith('claude-3') ||
            fam.family.startsWith('qwen') ||
            fam.family === 'gpt-oss-120b-medium'
        );
      }
      return DEFAULT_AGENT_MODEL_FAMILIES.filter((fam) => {
        if (cfg.deepseekApiKey && fam.family.startsWith('deepseek')) return true;
        if (
          cfg.openaiApiKey &&
          (fam.family.startsWith('gpt-4') || fam.family.startsWith('o3') || fam.family === 'o1')
        )
          return true;
        if (cfg.anthropicApiKey && fam.family.startsWith('claude-3')) return true;
        if (cfg.qwenApiKey && fam.family.startsWith('qwen')) return true;
        if (cfg.customApiBaseUrl && fam.family === 'gpt-oss-120b-medium') return true;
        return false;
      });
    }

    return [...GEMINI_MODEL_FAMILIES];
  }

  async getAgyUsageSummary(modelId = '') {
    if (this.agyUsageSummaryProvider) {
      return this.agyUsageSummaryProvider(modelId);
    }

    let quotaData = null;
    const now = this.nowProvider ? this.nowProvider().getTime() : Date.now();
    if (this.agyQuotaCache?.data && now - this.agyQuotaCache.timestamp < 45000) {
      quotaData = this.agyQuotaCache.data;
    } else {
      let ports = [];
      try {
        const out = execSync('ps -A -o args', { encoding: 'utf8', timeout: 2000 });
        for (const line of out.split('\n')) {
          const match = line.match(/agy.*--hub-port=(\d+)/);
          if (match) ports.push(Number(match[1]));
        }
      } catch {}

      for (const port of ports) {
        const token = await fetchTokenFromHub(port);
        if (!token) continue;
        const res = await fetchQuotaFromHub(port, token);
        if (res?.response?.groups?.length) {
          quotaData = res.response;
          this.agyQuotaCache = { timestamp: now, data: quotaData };
          break;
        }
      }
    }

    if (!quotaData) return '';

    const groups = quotaData.groups || [];
    const isClaudeOrGpt = /claude|gpt|3p/i.test(modelId);
    const targetGroup =
      groups.find((g) => (isClaudeOrGpt ? /claude|gpt|3p/i.test(g.displayName || '') : /gemini/i.test(g.displayName || ''))) ||
      groups[0];

    if (!targetGroup || !targetGroup.buckets) return '';

    const fiveHourBucket = targetGroup.buckets.find((b) => b.window === '5h' || (b.bucketId && b.bucketId.includes('5h')));
    const weeklyBucket = targetGroup.buckets.find((b) => b.window === 'weekly' || (b.bucketId && b.bucketId.includes('weekly')));

    const parts = [];
    let exhaustedNotice = '';
    if (fiveHourBucket && typeof fiveHourBucket.remainingFraction === 'number') {
      const pct = Math.round(fiveHourBucket.remainingFraction * 100);
      const reset = formatResetDuration(fiveHourBucket.resetTime, now);
      parts.push(`5h: ${pct}%/${reset}`);
      if (pct <= 0) {
        exhaustedNotice = `5h quota exhausted (0% remaining, resets in ${reset})`;
      }
    }
    if (weeklyBucket && typeof weeklyBucket.remainingFraction === 'number') {
      const pct = Math.round(weeklyBucket.remainingFraction * 100);
      const reset = formatResetDuration(weeklyBucket.resetTime, now);
      parts.push(`W: ${pct}%/${reset}`);
      if (pct <= 0 && !exhaustedNotice) {
        exhaustedNotice = `weekly quota exhausted (0% remaining, resets in ${reset})`;
      }
    }

    if (exhaustedNotice && this.lastLoggedQuotaExhaustedNotice !== exhaustedNotice) {
      this.lastLoggedQuotaExhaustedNotice = exhaustedNotice;
      this.log('bot', `⚠️ Global Notice: Model limits exhausted — ${targetGroup.displayName || 'AGY'} ${exhaustedNotice}.`);
    }

    if (parts.length === 0) return '';
    return `(${parts.join('|')})`;
  }

  async refreshAgyModelsCatalog({ chatId = null, wsId = null, messageId = null } = {}) {
    const cfg = this.configStore.config;
    let discovered = null;
    if (this.agyModelsDiscoverer) {
      discovered = await this.agyModelsDiscoverer(cfg.agyBin);
    } else {
      discovered = await discoverAgyModelCatalog(cfg.agyBin, {
        queryCli: true,
        fallbackCatalog: cfg.agyModels
      });
    }

    const catalog = Array.isArray(discovered)
      ? modelFamiliesToCatalog(discovered)
      : Array.isArray(discovered?.catalog)
        ? modelFamiliesToCatalog(discovered.catalog)
        : Array.isArray(discovered?.families)
          ? modelFamiliesToCatalog(discovered.families)
          : [];

    if (catalog.length > 0 && (this.agyModelsDiscoverer || discovered?.source === 'cli' || !Array.isArray(cfg.agyModels) || cfg.agyModels.length === 0)) {
      const prevJson = JSON.stringify(cfg.agyModels || []);
      const nextJson = JSON.stringify(catalog);
      if (prevJson !== nextJson) {
        cfg.agyModels = catalog;
        await this.configStore.saveConfig();
        this.log('bot', `Updated agyModels config list (${catalog.length} model families & effort tiers).`);
      }
    }

    if (chatId && wsId) {
      await this.sendWorkspaceModelSelect(chatId, wsId, messageId);
    }
    return catalog;
  }

  // ── Step 1: Select AI Execution Engine ─────────────────────────────────────
  async sendWorkspaceEngineSelect(chatId, wsId, editMessageId = null) {
    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const ws = this.getWorkspace(wsId);
    if (!ws) return;

    const wsLabel = this.getWorkspaceLabel(ws);
    const configuredEngines = this.getConfiguredEngines(ws);
    let currentEngine = ws.engine || 'agy';
    if (!configuredEngines.some((e) => e.id === currentEngine)) {
      currentEngine = configuredEngines[0].id;
      ws.engine = currentEngine;
      await this.configStore.saveConfig();
    }
    const engineLabel = this.getEngineLabel(currentEngine);
    const modelInfo = this.resolveWorkspaceModel(ws);

    let agyUsageSuffix = '';
    try {
      agyUsageSuffix = await this.getAgyUsageSummary(modelInfo.modelId || '');
    } catch {}

    const engineButtons = configuredEngines.map((eng) => {
      const isSelected = currentEngine === eng.id;
      const usageStr = eng.id === 'agy' && agyUsageSuffix ? ` ${agyUsageSuffix}` : '';
      return {
        text: `${isSelected ? '✅ ' : '⚡ '}${eng.label}${usageStr}`,
        callback_data: `eng:${ws.id}:${eng.id}`
      };
    });

    const text =
      `🧠 <b>Select AI Engine — ${escapeHtml(wsLabel)}</b>\n\n` +
      `• <b>AI Engine:</b> <code>${escapeHtml(engineLabel)}</code>\n` +
      `• <b>AI Model:</b> <code>${escapeHtml(modelInfo.modelId || DEFAULT_AGY_MODEL_ID)}</code>\n` +
      `• <b>Model Level:</b> <code>${escapeHtml(modelInfo.effort || DEFAULT_AGY_MODEL_LEVEL)}</code>\n\n` +
      `<b>Step 1 of 2: Select AI Engine</b>\n\n` +
      `Choose an engine for this workspace:`;

    const backCallback = this.settingsBackTargetByChatWs.get(`${chatId}:${ws.id}`) || 'cfg:menu';
    const isFromProjectSettings = backCallback.startsWith('cfg:ws:');
    const backBtn = { text: '« Back', callback_data: backCallback };
    const engineKeyboardRows = isFromProjectSettings
      ? this.#packInlineButtons([...engineButtons, backBtn])
      : [
          ...this.#packInlineButtons(engineButtons),
          [
            { text: '📜 Last Messages', callback_data: `chat:hist:${ws.id}` },
            { text: `💬 Open "${wsLabel}"`, callback_data: `ide:sel:${ws.id}` }
          ],
          [backBtn]
        ];
    const replyMarkup = {
      inline_keyboard: engineKeyboardRows
    };

    await this.editOrSendSettingsMessage(chatId, text, replyMarkup, editMessageId, null, ws);
  }

  async editOrSendSettingsMessage(chatId, text, replyMarkup, editMessageId = null, userId = null, ws = null) {
    const taggedText = ws ? appendWorkspaceHashtag(text, ws) : text;
    let result = null;
    if (editMessageId) {
      try {
        await this.telegram.editMessageText({
          chatId,
          messageId: editMessageId,
          text: taggedText,
          replyMarkup
        });
        result = { message_id: editMessageId };
      } catch {
        // Fallback to sendMessage if edit fails
      }
    }
    if (!result) {
      result = await this.telegram.sendMessage({
        chatId,
        text: taggedText,
        replyMarkup
      });
    }
    if (result?.message_id) {
      const existingMeta = this.lastSettingsMenuByChat.get(chatId);
      const resolvedUserId = userId ?? existingMeta?.userId;
      if (resolvedUserId != null) {
        const sess = this.configStore.getUserSession(resolvedUserId);
        sess.lastSettingsMenuMessageId = result.message_id;
        sess.lastSettingsMenuChatId = chatId;
        this.lastSettingsMenuByChat.set(chatId, {
          messageId: result.message_id,
          userId: resolvedUserId
        });
      }
    }
    return result;
  }

  async sendProjectSettingsMenu(chatId, wsId, editMessageId = null) {
    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const ws = this.getWorkspace(wsId);
    if (!ws) return;

    const wsLabel = this.getWorkspaceLabel(ws);
    const engineLabel = this.getEngineLabel(ws.engine || 'agy');
    const modelInfo = this.resolveWorkspaceModel(ws);
    const branchLabel = this.getWorkspaceBranchLabel(ws);
    const isMultiMode = String(ws.environmentMode || '').trim().toLowerCase() === 'multi';
    const deployModeLabel = isMultiMode ? 'Multi' : 'Single';

    const text =
      `⚙️ <b>Settings</b>\n\n` +
      `<b>${escapeHtml(wsLabel)}</b>\n\n` +
      `• <b>AI Engine:</b> <code>${escapeHtml(engineLabel)}</code>\n` +
      `• <b>AI Model:</b> <code>${escapeHtml(modelInfo.displayLabel)}</code>\n` +
      `• <b>Message History:</b> <code>${FIXED_HISTORY_COUNT} messages</code>\n` +
      `• <b>Branch:</b> <code>${escapeHtml(branchLabel)}</code>\n` +
      `• <b>Deploy Mode:</b> <code>${deployModeLabel}</code>`;

    const envToggleText = isMultiMode ? '🔀 Multi' : '🔀 Single';

    const replyMarkup = {
      inline_keyboard: this.#packInlineButtons([
        { text: '🧠 AI Model', callback_data: `cfg:mdl:${ws.id}` },
        { text: '📜 Message History', callback_data: `cfg:hist:${ws.id}` },
        { text: '🌿 Branch', callback_data: `cfg:br:${ws.id}` },
        { text: '💬 Go to Chat', callback_data: `cfg:chat:${ws.id}` },
        { text: envToggleText, callback_data: `cfg:env:${ws.id}` },
        { text: '« Back', callback_data: 'cfg:menu' }
      ])
    };

    const sent = await this.editOrSendSettingsMessage(chatId, text, replyMarkup, editMessageId, null, ws);
    if (sent?.message_id) {
      this.lastSettingsMenuByChat.set(chatId, {
        messageId: sent.message_id,
        userId: this.lastSettingsMenuByChat.get(chatId)?.userId || chatId
      });
    }
  }

  async sendProjectBranchPrompt(chatId, wsId, userId, editMessageId = null) {
    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const ws = this.getWorkspace(wsId);
    if (!ws) return;

    const wsLabel = this.getWorkspaceLabel(ws);
    const branchLabel = this.getWorkspaceBranchLabel(ws);
    const check = await checkWorkspaceBranchAcrossRepos(ws, '');
    const quickBranches = check.allBranches.slice(0, 4);
    this.cachedBranchCandidatesByChatWs.set(`${chatId}:${ws.id}`, {
      quickBranches,
      suggestions: [],
      checkResult: check
    });

    const quickButtons = quickBranches.map((b, offset) => ({
      text: `🌿 ${b}`,
      callback_data: `cfg:brpick:${ws.id}:${offset}`
    }));

    const repoSummary =
      ws.repos && ws.repos.length > 0
        ? `\n• <b>Repositories:</b> ${ws.repos.length}`
        : '';

    const text =
      `🌿 <b>Branch — ${escapeHtml(wsLabel)}</b>\n\n` +
      `• <b>Configured Branch:</b> <code>${escapeHtml(branchLabel)}</code>` +
      repoSummary +
      `\n\nReply with the branch name to use for this project` +
      (ws.repos && ws.repos.length > 0
        ? ` (when working, repos without it will fall back to <code>master</code>):`
        : `:`);

    const replyMarkup = {
      inline_keyboard: this.#packInlineButtons([
        ...quickButtons,
        { text: '« Back', callback_data: `cfg:ws:${ws.id}` }
      ])
    };

    const sent = await this.editOrSendSettingsMessage(chatId, text, replyMarkup, editMessageId, userId, ws);
    this.pendingSettingsInputByChat.set(String(chatId), {
      type: 'BRANCH',
      wsId: ws.id,
      userId,
      messageId: sent?.message_id || editMessageId || null
    });
  }

  async applyWorkspaceBranchSelection(
    chatId,
    userId,
    ws,
    branchName,
    checkResult = null,
    editMessageId = null
  ) {
    this.pendingSettingsInputByChat.delete(String(chatId));
    ws.branch = branchName;

    const detailMap = new Map((checkResult?.repoDetails || []).map((d) => [d.name, d]));
    for (const repo of ws.repos || []) {
      const detail = detailMap.get(repo.name);
      if (!detail || detail.hasBranch) {
        repo.branch = branchName;
      } else {
        repo.branch = detail.fallbackBranch || 'master';
      }
    }

    await this.configStore.saveConfig();
    this.cachedBranchCandidatesByChatWs.delete(`${chatId}:${ws.id}`);
    await this.sendProjectSettingsMenu(chatId, ws.id, editMessageId);
  }

  async handleProjectBranchSubmitted(chatId, userId, ws, rawBranchInput, promptMessageId = null) {
    const branchName = String(rawBranchInput || '').trim();
    const isValid = await validateGitBranchName(branchName);
    if (!isValid) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `❌ Invalid git branch name: <code>${escapeHtml(branchName)}</code>.\n\nReply with a valid branch name (no spaces or <code>..</code>):`,
        replyMarkup: {
          inline_keyboard: [[{ text: '« Back', callback_data: `cfg:ws:${ws.id}` }]]
        }
      });
      return;
    }

    const repos = Array.isArray(ws.repos) ? ws.repos : [];
    if (promptMessageId) {
      await this.telegram.deleteMessage(chatId, promptMessageId).catch(() => {});
    }
    if (repos.length === 0) {
      await this.applyWorkspaceBranchSelection(chatId, userId, ws, branchName, null, null);
      return;
    }

    const check = await checkWorkspaceBranchAcrossRepos(ws, branchName);
    if (check.foundInAllRepos) {
      await this.applyWorkspaceBranchSelection(chatId, userId, ws, branchName, check, null);
      return;
    }

    const wsLabel = this.getWorkspaceLabel(ws);
    const suggestions = check.suggestions || [];
    this.cachedBranchCandidatesByChatWs.set(`${chatId}:${ws.id}`, {
      pendingBranch: branchName,
      quickBranches: check.allBranches.slice(0, 4),
      suggestions,
      checkResult: check
    });

    const foundText =
      check.matchedRepos.length > 0
        ? `✅ <b>Found in (${check.matchedRepos.length}/${check.totalRepos}):</b> ${check.matchedRepos.map((n) => `<code>${escapeHtml(n)}</code>`).join(', ')}\n`
        : `• Not found in any of the ${check.totalRepos} repo(s).\n`;
    const missingText =
      check.missingRepos.length > 0
        ? `⚠️ <b>Missing in (${check.missingRepos.length}/${check.totalRepos}):</b> ${check.missingRepos.map((n) => `<code>${escapeHtml(n)}</code>`).join(', ')}\n`
        : '';

    const suggestionButtons = suggestions.map((s, offset) => ({
      text: `🌿 ${s}`,
      callback_data: `cfg:brfix:${ws.id}:${offset}`
    }));

    const suggestIntro =
      suggestions.length > 0
        ? `\n💡 <b>Suggested fixes found in repos</b>`
        : `\nReply with another branch name, or confirm to use <code>${escapeHtml(branchName)}</code> where present and fall back to <code>master</code> in missing repos.`;

    const text =
      `⚠️ <b>Branch not found in all repos — ${escapeHtml(wsLabel)}</b>\n\n` +
      `Entered: <code>${escapeHtml(branchName)}</code>\n` +
      foundText +
      missingText +
      suggestIntro;

    const replyMarkup = {
      inline_keyboard: this.#packInlineButtons([
        ...suggestionButtons,
        { text: `✅ Use "${branchName}" (master fallback)`, callback_data: `cfg:brforce:${ws.id}` },
        { text: '« Back', callback_data: `cfg:ws:${ws.id}` }
      ])
    };

    const sent = await this.editOrSendSettingsMessage(chatId, text, replyMarkup, null, userId, ws);
    this.pendingSettingsInputByChat.set(String(chatId), {
      type: 'BRANCH',
      wsId: ws.id,
      userId,
      messageId: sent?.message_id || null
    });
  }

  // ── Step 2: Select AI Model & Level ────────────────────────────────────────
  async sendWorkspaceModelSelect(chatId, wsId, editMessageId = null) {
    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const ws = this.getWorkspace(wsId);
    if (!ws) return;

    const wsLabel = this.getWorkspaceLabel(ws);
    const configuredEngines = this.getConfiguredEngines(ws);
    let currentEngine = ws.engine || 'agy';
    if (!configuredEngines.some((e) => e.id === currentEngine)) {
      currentEngine = configuredEngines[0].id;
      ws.engine = currentEngine;
      await this.configStore.saveConfig();
    }
    const engineLabel = this.getEngineLabel(currentEngine);
    const modelInfo = this.resolveWorkspaceModel(ws);

    const availableFamilies = this.getAvailableModelsForEngine(currentEngine);

    // If current selected family isn't in availableFamilies, reset to first available
    let activeFamily = modelInfo.family;
    if (!availableFamilies.some((f) => f.family === activeFamily) && availableFamilies.length > 0) {
      activeFamily = availableFamilies[0].family;
      const nextLevel = VALID_MODEL_LEVELS.includes(ws.modelLevel) ? ws.modelLevel : 'high';
      const resolved = resolveEffectiveModelAndLevel({
        model: activeFamily,
        modelLevel: nextLevel,
        customFamilies: availableFamilies
      });
      ws.model = resolved.modelId || activeFamily;
      ws.modelLevel = resolved.effort || nextLevel;
      await this.configStore.saveConfig();
    }

    const updatedModelInfo = this.resolveWorkspaceModel(ws);

    const familyButtons = availableFamilies.map((fam) => {
      const isSelected = updatedModelInfo.family === fam.family;
      return {
        text: `${isSelected ? '✅ ' : '🧠 '}${fam.label}`,
        callback_data: `mdl:f:${ws.id}:${fam.shortCode}`
      };
    });

    const familyRows = this.#packInlineButtons(familyButtons);

    const selectedFamily = availableFamilies.find((f) => f.family === updatedModelInfo.family);
    const supportedLevels =
      selectedFamily && selectedFamily.tieredLevels && selectedFamily.tieredLevels.length > 0
        ? selectedFamily.tieredLevels
        : ['low', 'medium', 'high'];

    const levelButtons = supportedLevels.map((lvl) => {
      const isSelected = updatedModelInfo.effort === lvl;
      return {
        text: `${isSelected ? '✅ ' : ''}${lvl.toUpperCase()}`,
        callback_data: `mdl:l:${ws.id}:${lvl}`
      };
    });

    const text =
      `🧠 <b>Select AI Model & Level — ${escapeHtml(wsLabel)}</b>\n\n` +
      `• <b>AI Engine:</b> <code>${escapeHtml(engineLabel)}</code>\n` +
      `• <b>AI Model:</b> <code>${escapeHtml(updatedModelInfo.modelId || DEFAULT_AGY_MODEL_ID)}</code>\n` +
      `• <b>Model Level:</b> <code>${escapeHtml(updatedModelInfo.effort || DEFAULT_AGY_MODEL_LEVEL)}</code>\n\n` +
      `<b>Step 2 of 2: Select Model & Level</b>`;

    const engineActionButtons =
      currentEngine === 'agy'
        ? [
            { text: '🔄 Refresh Models', callback_data: `mdl:refresh:${ws.id}` },
            { text: '↩️ Change Engine', callback_data: `eng:menu:${ws.id}` }
          ]
        : [{ text: '↩️ Change Engine', callback_data: `eng:menu:${ws.id}` }];

    const backCallback = this.settingsBackTargetByChatWs.get(`${chatId}:${ws.id}`) || 'cfg:menu';
    const isFromProjectSettings = backCallback.startsWith('cfg:ws:');
    const backBtn = { text: '« Back', callback_data: backCallback };
    const tailRows = isFromProjectSettings
      ? this.#packInlineButtons([...engineActionButtons, backBtn])
      : [
          ...this.#packInlineButtons(engineActionButtons),
          [
            { text: '📜 Last Messages', callback_data: `chat:hist:${ws.id}` },
            { text: `💬 Open "${wsLabel}"`, callback_data: `ide:sel:${ws.id}` }
          ],
          [backBtn]
        ];
    const replyMarkup = {
      inline_keyboard: [
        ...familyRows,
        levelButtons,
        ...tailRows
      ]
    };

    await this.editOrSendSettingsMessage(chatId, text, replyMarkup, editMessageId, null, ws);
  }

  async sendWorkspaceRepoInfo(chatId, wsId, editMessageId = null) {
    return this.sendWorkspaceEngineSelect(chatId, wsId, editMessageId);
  }

  async handleUpdateWorkspaceModelFamily(chatId, wsId, shortCode, editMessageId = null) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    const engineFamilies = this.getAvailableModelsForEngine(ws.engine || 'agy');
    const fam =
      engineFamilies.find((f) => f.shortCode === shortCode) ||
      GEMINI_MODEL_FAMILIES.find((f) => f.shortCode === shortCode) ||
      DEFAULT_AGENT_MODEL_FAMILIES.find((f) => f.shortCode === shortCode);
    if (!fam) return;

    const current = this.resolveWorkspaceModel(ws);
    const nextLevel = VALID_MODEL_LEVELS.includes(current.effort) ? current.effort : 'high';
    const resolved = resolveEffectiveModelAndLevel({
      model: fam.family,
      modelLevel: nextLevel,
      customFamilies: engineFamilies
    });

    ws.model = resolved.modelId || fam.family;
    ws.modelLevel = resolved.effort || nextLevel;
    await this.configStore.saveConfig();
    await this.sendWorkspaceModelSelect(chatId, ws.id, editMessageId);
  }

  async handleUpdateWorkspaceModelLevel(chatId, wsId, level, editMessageId = null) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    if (!VALID_MODEL_LEVELS.includes(level)) return;

    const engineFamilies = this.getAvailableModelsForEngine(ws.engine || 'agy');
    const current = this.resolveWorkspaceModel(ws);
    const baseModel = current.family || ws.model || this.configStore.config.defaultModel || DEFAULT_AGY_MODEL;
    const resolved = resolveEffectiveModelAndLevel({
      model: baseModel,
      modelLevel: level,
      customFamilies: engineFamilies
    });

    ws.model = resolved.modelId || baseModel;
    ws.modelLevel = resolved.effort || level;
    await this.configStore.saveConfig();
    await this.sendWorkspaceModelSelect(chatId, ws.id, editMessageId);
  }

  async handleUpdateWorkspaceEngine(chatId, wsId, eng, editMessageId = null) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    const norm = String(eng || '').toLowerCase();
    ws.engine = ['agy', 'aider', 'codex', 'cloudcode', 'direct-api'].includes(norm) ? norm : 'agy';

    // Verify current model is supported by new engine; if not, switch to first available
    const available = this.getAvailableModelsForEngine(ws.engine);
    const hasCurrentModel = available.some(
      (m) => m.family === ws.model || ws.model?.startsWith(m.family)
    );
    if (!hasCurrentModel && available.length > 0) {
      const defaultForEng = available[0];
      const nextLevel = VALID_MODEL_LEVELS.includes(ws.modelLevel) ? ws.modelLevel : 'high';
      const resolved = resolveEffectiveModelAndLevel({
        model: defaultForEng.family,
        modelLevel: nextLevel,
        customFamilies: available
      });
      ws.model = resolved.modelId || defaultForEng.family;
      ws.modelLevel = resolved.effort || nextLevel;
    }

    await this.configStore.saveConfig();
    await this.sendWorkspaceModelSelect(chatId, ws.id, editMessageId);
  }

  async handleSetModelCommand(chatId, wsId, rawArgs) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      await this.sendWorkspaceRepoInfo(chatId, ws.id);
      return;
    }

    let rawLevel = '';
    if (tokens.length >= 2 && VALID_MODEL_LEVELS.includes(tokens[tokens.length - 1].toLowerCase())) {
      rawLevel = tokens.pop().toLowerCase();
    }
    const rawModel = tokens.join(' ').toLowerCase();
    const suffixMatch = rawModel.match(/^(.*)-(low|medium|high|xhigh)$/);
    const baseCandidate = suffixMatch ? suffixMatch[1] : rawModel;
    const suffixLevel = suffixMatch ? suffixMatch[2] : '';

    const activeFamilies = this.getAvailableModelsForEngine(ws.engine || 'agy');
    const matchedFam = activeFamilies.find(
      (f) =>
        f.shortCode === rawModel ||
        f.family === rawModel ||
        f.family === baseCandidate ||
        (Array.isArray(f.aliases) && (f.aliases.includes(rawModel) || f.aliases.includes(baseCandidate)))
    );

    if (!matchedFam) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `⚠️ Choose one of the supported models below (${activeFamilies.map((f) => escapeHtml(f.label)).join(', ')}) and levels (<code>low</code> / <code>medium</code> / <code>high</code> / <code>xhigh</code>):`
      });
      await this.sendWorkspaceRepoInfo(chatId, ws.id);
      return;
    }

    const fallbackLevel =
      rawLevel || suffixLevel || (VALID_MODEL_LEVELS.includes(ws.modelLevel) ? ws.modelLevel : 'high');
    const resolved = resolveEffectiveModelAndLevel({
      model: matchedFam.family,
      modelLevel: fallbackLevel,
      customFamilies: activeFamilies
    });

    ws.model = resolved.modelId;
    ws.modelLevel = resolved.effort;
    await this.configStore.saveConfig();

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `✅ <b>Updated AI model for ${escapeHtml(wsLabel)}</b>\n\n` +
        `• Model: <code>${escapeHtml(ws.model || DEFAULT_AGY_MODEL_ID)}</code>\n` +
        `• Level: <code>${escapeHtml(ws.modelLevel || DEFAULT_AGY_MODEL_LEVEL)}</code>`
    });
    await this.sendWorkspaceRepoInfo(chatId, ws.id);
  }

  // ── Selecting Workspace & Same Chat (Default) vs New Chat Flow ─────────────
  async handleSelectIde(chatId, userId, wsId, sourceMessageId = null) {
    const ws = this.getWorkspace(wsId);
    if (!ws) {
      await this.sendIdeSelectorMenu(chatId, userId, 'Workspace not found — select an available Workspace:');
      return;
    }

    const wsLabel = this.getWorkspaceLabel(ws);
    const sess = this.configStore.getUserSession(userId);
    sess.selectedWorkspaceId = ws.id;
    sess.currentView = 'WORKSPACE_DETAIL';
    if (sourceMessageId) {
      sess.lastWorkspaceMenuMessageId = sourceMessageId;
      this.lastWorkspaceMenuByChat.set(chatId, { messageId: sourceMessageId, userId });
    } else {
      sess.lastWorkspaceMenuMessageId = null;
      this.lastWorkspaceMenuByChat.delete(chatId);
    }

    const st = this.configStore.getWorkspaceState(ws.id);

    // If this Workspace is mid-workflow (agent running, commit choice, Jenkins choice, ok/revert), resume right where it paused!
    if (st.phase !== 'IDLE' && st.phase !== 'SELECT_CHAT') {
      await this.configStore.saveState();
      await this.sendCurrentWorkspaceGatePrompt(
        chatId,
        ws,
        `🗂 <b>Switched to Workspace</b>\n\n<b>${escapeHtml(wsLabel)}</b>\n\nResuming pending step:`
      );
      return;
    }

    st.phase = 'SELECT_CHAT';

    // Discover recent Antigravity conversations for this workspace
    const discovered = await discoverRecentWorkspaceConversations(
      this.configStore.config.antigravityBrainDir,
      ws.path,
      { maxResults: 1 }
    );
    this.cachedRecentChatsByWs.set(ws.id, discovered);

    const desktopSession = await findLatestDesktopSession(ws.path, {
      customBrainDir: this.configStore.config.antigravityBrainDir
    });
    this.cachedDesktopSessionByWs.set(ws.id, desktopSession);

    // Same Chat is active by default when selecting a Workspace
    if (!st.conversationId) {
      if (discovered.length > 0) {
        st.conversationId = discovered[0].conversationId;
        st.continueLatest = false;
      } else {
        st.continueLatest = true;
      }
    }
    await this.configStore.saveState();

    const sent = await this.sendWorkspaceSelectedPrompt(chatId, ws);
    if (sent?.message_id && sourceMessageId) {
      this.lastWorkspaceDetailByChat.set(chatId, {
        detailMessageId: sent.message_id,
        parentMenuMessageId: sourceMessageId
      });
    } else {
      this.lastWorkspaceDetailByChat.delete(chatId);
    }
  }

  async sendWorkspaceSelectedPrompt(chatId, wsOrId) {
    const ws = typeof wsOrId === 'string' ? this.getWorkspace(wsOrId) : wsOrId;
    if (!ws) return null;
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    let desktopSession = this.cachedDesktopSessionByWs.get(ws.id);
    if (!this.cachedDesktopSessionByWs.has(ws.id)) {
      desktopSession = await findLatestDesktopSession(ws.path, {
        customBrainDir: this.configStore.config.antigravityBrainDir
      });
      this.cachedDesktopSessionByWs.set(ws.id, desktopSession);
    }

    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const freshWs = this.getWorkspace(ws.id) || ws;

    const hasDiff = await this.hasWorkspaceUncommittedDiff(freshWs);
    const keyboard = this.buildIdeSelectedKeyboard(freshWs, desktopSession, st, hasDiff);

    const isMultiMode = String(freshWs.environmentMode || '').trim().toLowerCase() === 'multi';
    const allJobs = this.getWorkspaceJenkinsJobs(freshWs);
    const shortJobsSummary = allJobs.map((j) => shortJenkinsJobLabel(j)).join(', ');
    const prodJobs = isMultiMode ? this.getWorkspaceProdJenkinsJobs(freshWs) : [];
    const shortProdSummary = prodJobs.map((j) => shortJenkinsJobLabel(j)).join(', ');
    const enabledRepos =
      freshWs.ciProvider === 'none'
        ? []
        : (Array.isArray(freshWs.repos) ? freshWs.repos : []).filter(
            (r) => r.deployEnabled !== false
          );
    const stagingCmdRepos = enabledRepos.filter((r) =>
      Boolean(r.stagingCommand && String(r.stagingCommand).trim())
    );
    const prodCmdRepos = isMultiMode
      ? enabledRepos.filter((r) => Boolean(r.prodCommand && String(r.prodCommand).trim()))
      : [];
    const formatRepoCliBlock = (repos, field) => {
      if (!repos || repos.length === 0) return '';
      const lines = repos.map(
        (r) => ` - <b>${escapeHtml(r.name)}</b>: <code>${escapeHtml(String(r[field] || '').trim())}</code>`
      );
      return `⚙️ CLI Commands (${repos.length}):\n${lines.join('\n')}`;
    };

    const hasStagingDeploy = allJobs.length > 0 || stagingCmdRepos.length > 0;
    const hasProd = isMultiMode && (prodJobs.length > 0 || prodCmdRepos.length > 0);
    const isMultiEnv = isMultiMode && hasProd && (hasStagingDeploy || freshWs.environmentMode === 'multi');
    const modelInfo = this.resolveWorkspaceModel(freshWs);

    const currentEngine = freshWs.engine || 'agy';
    const engineTag =
      currentEngine === 'aider'
        ? 'Aider CLI'
        : currentEngine === 'codex'
          ? 'Codex CLI'
          : currentEngine === 'cloudcode' || currentEngine === 'cloud-code'
            ? 'Cloud Code'
            : currentEngine === 'direct-api'
              ? 'Direct API'
              : 'AGY';

    const { liveUrl, stagingUrl } = this.resolveWorkspaceDisplayUrls(freshWs);

    const infoSections = [
      `🗂 <b>Workspace Selected</b>\n\n<b>${escapeHtml(wsLabel)}</b>\n<code>${escapeHtml(freshWs.path)}</code>`,
      `🧠 AI Model: <code>${escapeHtml(modelInfo.displayLabel)}</code> [${escapeHtml(engineTag)}]`
    ];

    if (isMultiEnv) {
      const stagingParts = [];
      if (stagingUrl) {
        stagingParts.push(this.formatTelegramLinkSection('🌐 Staging URL', stagingUrl));
      }
      if (shortJobsSummary) {
        stagingParts.push(`🚀 Staging (${allJobs.length}): <code>${escapeHtml(shortJobsSummary)}</code>`);
      }
      const stagingCliBlock = formatRepoCliBlock(stagingCmdRepos, 'stagingCommand');
      if (stagingCliBlock) {
        stagingParts.push(stagingCliBlock);
      }
      if (stagingParts.filter(Boolean).length > 0) {
        infoSections.push(stagingParts.filter(Boolean).join('\n'));
      }

      const liveParts = [];
      if (liveUrl) {
        liveParts.push(this.formatTelegramLinkSection('🌐 Production URL', liveUrl));
      }
      if (shortProdSummary) {
        liveParts.push(`🏁 Prod (${prodJobs.length}): <code>${escapeHtml(shortProdSummary)}</code>`);
      }
      const prodCliBlock = formatRepoCliBlock(prodCmdRepos, 'prodCommand');
      if (prodCliBlock) {
        liveParts.push(prodCliBlock);
      }
      if (liveParts.filter(Boolean).length > 0) {
        infoSections.push(liveParts.filter(Boolean).join('\n'));
      }
    } else {
      const singleLiveUrls = [liveUrl, stagingUrl].filter(Boolean).join(', ');
      const liveParts = [];
      if (singleLiveUrls) {
        liveParts.push(this.formatTelegramLinkSection('🌐 Live', singleLiveUrls));
      }
      if (shortJobsSummary) {
        liveParts.push(`🚀 Jenkins (${allJobs.length}): <code>${escapeHtml(shortJobsSummary)}</code>`);
      }
      const singleCliBlock = formatRepoCliBlock(stagingCmdRepos, 'stagingCommand');
      if (singleCliBlock) {
        liveParts.push(singleCliBlock);
      }
      if (liveParts.filter(Boolean).length > 0) {
        infoSections.push(liveParts.filter(Boolean).join('\n'));
      }
    }

    return await this.#sendWorkspaceMessage(freshWs, {
      chatId,
      text: infoSections.join('\n\n'),
      replyMarkup: { inline_keyboard: keyboard }
    });
  }

  async hasWorkspaceUncommittedDiff(ws) {
    if (!ws) return false;
    const targetPaths = new Set();
    if (ws.path) targetPaths.add(path.resolve(ws.path));
    if (Array.isArray(ws.repos)) {
      for (const repo of ws.repos) {
        if (repo?.path) targetPaths.add(path.resolve(repo.path));
      }
    }

    for (const repoPath of targetPaths) {
      try {
        const { stdout } = await runGit(repoPath, ['status', '--porcelain'], { timeoutMs: 10_000 });
        if (stdout && stdout.trim().length > 0) {
          return true;
        }
      } catch {
        // Not a git repository or git error
      }
    }
    return false;
  }

  buildIdeSelectedKeyboard(ws, desktopSession = null, st = {}, hasUncommittedDiff = false) {
    const isInterceptSelected = Boolean(st.isDesktopIntercepted);
    const isNewChatSelected = !isInterceptSelected && !st.conversationId && !st.continueLatest;
    const isSameChatSelected = !isInterceptSelected && !isNewChatSelected;

    const isSessionActive = isDesktopSessionActive(desktopSession);
    const shouldShowIntercept = (isSessionActive && Boolean(hasUncommittedDiff)) || isInterceptSelected;

    const rows = [];
    if (shouldShowIntercept) {
      rows.push([
        {
          text: `${isInterceptSelected ? '✅' : '📥'} Intercept Desktop Session${isInterceptSelected ? ' •' : ''}`,
          callback_data: `chat:intercept:${ws.id}`
        }
      ]);
    }

    rows.push([
      {
        text: `${isSameChatSelected ? '✅' : '💬'} Same Chat${isSameChatSelected ? ' •' : ''}`,
        callback_data: `chat:same:${ws.id}`
      },
      {
        text: `🆕 New Chat${isNewChatSelected ? ' •' : ''}`,
        callback_data: `chat:new:${ws.id}`
      }
    ]);

    rows.push([
      { text: '📜 History', callback_data: `chat:hist:${ws.id}` },
      { text: '🧠 AI Model', callback_data: `ide:cfg:${ws.id}` }
    ]);

    rows.push([{ text: '« Back', callback_data: 'ide:menu' }]);

    return rows;
  }

  async activateInterceptDesktopSession(chatId, userId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const sess = this.configStore.getUserSession(userId);
    this.lastWorkspaceDetailByChat.delete(chatId);
    sess.selectedWorkspaceId = ws.id;
    sess.currentView = 'WORKSPACE_DETAIL';
    sess.lastWorkspaceMenuMessageId = null;
    this.lastWorkspaceMenuByChat.delete(chatId);

    let desktopSession = this.cachedDesktopSessionByWs.get(ws.id);
    if (!desktopSession) {
      desktopSession = await findLatestDesktopSession(ws.path, {
        customBrainDir: this.configStore.config.antigravityBrainDir
      });
      if (desktopSession) {
        this.cachedDesktopSessionByWs.set(ws.id, desktopSession);
      }
    }

    if (!desktopSession || !isDesktopSessionActive(desktopSession)) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `⚠️ <b>No Active Desktop Session Found</b>\n\nCould not find an active desktop session for <b>${escapeHtml(wsLabel)}</b> on this Mac.`
      });
      return;
    }

    const hasDiff = await this.hasWorkspaceUncommittedDiff(ws);
    if (!hasDiff) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `⚠️ <b>No Uncommitted Diff Found</b>\n\nThere is no uncommitted code diff in <b>${escapeHtml(wsLabel)}</b> to intercept.`
      });
      return;
    }

    const st = this.configStore.getWorkspaceState(ws.id);
    st.isDesktopIntercepted = true;
    st.interceptedSession = desktopSession;
    st.conversationId = desktopSession.conversationId;
    st.continueLatest = false;
    st.phase = 'IDLE';
    await this.configStore.saveState();

    const lastPromptText = desktopSession.lastUserMessage?.text?.trim() || '(No prompt text)';
    const lastResponseText = desktopSession.lastAssistantMessage?.text?.trim() || '';
    const truncatedPrompt = lastPromptText.length > 300 ? `${lastPromptText.slice(0, 297)}...` : lastPromptText;
    const truncatedResponse = lastResponseText.length > 350 ? `${lastResponseText.slice(0, 347)}...` : lastResponseText;

    const sourceLabel = desktopSession.sourceLabel || 'Desktop IDE';
    const convIdShort =
      desktopSession.conversationId.length > 12
        ? `${desktopSession.conversationId.slice(0, 8)}...`
        : desktopSession.conversationId;

    const cardLines = [
      `📥 <b>Intercepted Desktop Session in ${escapeHtml(wsLabel)}</b>`,
      `🖥 <b>Source:</b> ${escapeHtml(sourceLabel)} (<code>${escapeHtml(convIdShort)}</code>)`,
      `💬 <b>Last Desktop Request</b>\n<i>${escapeHtml(truncatedPrompt)}</i>`
    ];

    if (truncatedResponse) {
      cardLines.push(`🤖 <b>Last Agent Response</b>\n<i>${escapeHtml(truncatedResponse)}</i>`);
    }

    cardLines.push(
      `✨ <b>Ready to continue via Telegram!</b> Send your next instruction, code change request, or photo to proceed.`
    );

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: cardLines.join('\n\n'),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: '💬 Same Chat', callback_data: `chat:same:${ws.id}` },
            { text: '🆕 New Chat', callback_data: `chat:new:${ws.id}` }
          ],
          [
            { text: '📜 History', callback_data: `chat:hist:${ws.id}` },
            { text: '🧠 AI Model', callback_data: `ide:cfg:${ws.id}` }
          ]
        ]
      }
    });
  }

  async activateSameChat(chatId, userId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const sess = this.configStore.getUserSession(userId);
    this.lastWorkspaceDetailByChat.delete(chatId);
    sess.selectedWorkspaceId = ws.id;
    sess.currentView = 'WORKSPACE_DETAIL';
    sess.lastWorkspaceMenuMessageId = null;
    this.lastWorkspaceMenuByChat.delete(chatId);

    const st = this.configStore.getWorkspaceState(ws.id);
    st.isDesktopIntercepted = false;
    st.interceptedSession = null;
    if (!st.conversationId) {
      const discovered = await discoverRecentWorkspaceConversations(
        this.configStore.config.antigravityBrainDir,
        ws.path,
        { maxResults: 1 }
      );
      if (discovered.length > 0) {
        st.conversationId = discovered[0].conversationId;
        st.continueLatest = false;
      } else {
        st.continueLatest = true;
      }
    }
    st.phase = 'IDLE';
    await this.configStore.saveState();

    const sameChatHeader = st.conversationId
      ? `✅ <b>Same Chat</b> (<code>${escapeHtml(st.conversationId.slice(0, 8))}</code>)`
      : `✅ <b>Same Chat</b>`;

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `${sameChatHeader}\n\n` +
        `<b>${escapeHtml(wsLabel)}</b>\n\n` +
        `Type your message or send a photo (with or without caption):`,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: '🆕 New Chat', callback_data: `chat:new:${ws.id}` },
            { text: '📜 History', callback_data: `chat:hist:${ws.id}` }
          ],
          [{ text: '🧠 AI Model', callback_data: `ide:cfg:${ws.id}` }]
        ]
      }
    });
  }

  async activateNewChat(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (st.phase !== 'IDLE' && st.phase !== 'SELECT_CHAT') {
      await this.sendCurrentWorkspaceGatePrompt(
        chatId,
        ws,
        `⚠️ Complete or cancel the active turn in <b>${escapeHtml(wsLabel)}</b> before starting a new chat:`
      );
      return;
    }

    this.#cancelInputBatch(ws.id);
    st.conversationId = null;
    st.continueLatest = false;
    st.pendingPhotos = [];
    st.accumulatedCommits = [];
    st.isDesktopIntercepted = false;
    st.interceptedSession = null;
    st.phase = 'IDLE';
    await this.configStore.saveState();

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `🆕 <b>New Chat</b>\n\n` +
        `<b>${escapeHtml(wsLabel)}</b>\n\n` +
        `Type your message or attach a photo (with or without caption):`,
      replyMarkup: {
        inline_keyboard: [
          [{ text: '🧠 AI Model', callback_data: `ide:cfg:${ws.id}` }]
        ]
      }
    });
  }

  async #collectWorkspaceHistoryEntries(ws, st) {
    const brainDir = this.configStore.config.antigravityBrainDir;
    const historyList = Array.isArray(st.history) ? st.history : [];

    let effectiveConvId = st.conversationId;
    if (!effectiveConvId && (st.continueLatest || historyList.length === 0) && ws.path) {
      const discovered = await discoverRecentWorkspaceConversations(brainDir, ws.path, {
        maxResults: 1
      });
      if (discovered.length > 0) {
        effectiveConvId = discovered[0].conversationId;
      }
    }

    let rawConvMessages = [];
    if (effectiveConvId) {
      rawConvMessages = await readTranscriptMessages(brainDir, effectiveConvId);
    }
    if (rawConvMessages.length === 0 && Array.isArray(st.messages) && st.messages.length > 0) {
      rawConvMessages = effectiveConvId
        ? st.messages.filter((m) => !m.conversationId || m.conversationId === effectiveConvId)
        : st.messages;
    }

    const chatTurns = groupRawMessagesIntoTurns(rawConvMessages);
    const chatReplyByPromptKey = new Map();
    for (const ct of chatTurns) {
      const key = normalizePromptCompareKey(ct.prompt);
      if (key && ct.agentResponse) {
        if (!chatReplyByPromptKey.has(key)) chatReplyByPromptKey.set(key, []);
        chatReplyByPromptKey.get(key).push(ct);
      }
    }

    const mergedEntries = [];
    const matchedChatTurns = new Set();

    historyList.forEach((h, seqIdx) => {
      if (!h) return;
      const item = { ...h, kind: 'turn', _seq: seqIdx };
      const key = normalizePromptCompareKey(item.prompt);
      const candidates = key ? chatReplyByPromptKey.get(key) : null;
      if (candidates && candidates.length > 0) {
        const match = candidates.find((c) => !matchedChatTurns.has(c)) || candidates[0];
        if (match) {
          matchedChatTurns.add(match);
          if (!item.agentResponse && match.agentResponse) {
            item.agentResponse = match.agentResponse;
          }
        }
      }
      mergedEntries.push(item);
    });

    if (st.activeTurn && st.activeTurn.prompt) {
      const activeKey = normalizePromptCompareKey(st.activeTurn.prompt);
      const activeMatch = activeKey
        ? (chatReplyByPromptKey.get(activeKey) || []).find((c) => !matchedChatTurns.has(c))
        : null;
      if (activeMatch) matchedChatTurns.add(activeMatch);
      mergedEntries.push({
        ...st.activeTurn,
        kind: 'turn',
        outcome: 'ACTIVE',
        agentResponse: st.activeTurn.agentResponse || activeMatch?.agentResponse || '',
        _seq: historyList.length + 1
      });
    }

    const unmatchedChatEntries = [];
    chatTurns.forEach((ct, idx) => {
      if (matchedChatTurns.has(ct)) return;
      unmatchedChatEntries.push({
        ...ct,
        _seq: -(chatTurns.length - idx)
      });
    });

    const allCombined = [...unmatchedChatEntries, ...mergedEntries].map((item, idx) => ({
      item,
      ts: new Date(item.finishedAt || item.createdAt || 0).getTime() || 0,
      order: idx
    }));

    allCombined.sort((a, b) => {
      if (a.ts && b.ts && a.ts !== b.ts) return a.ts - b.ts;
      return a.order - b.order;
    });

    const sorted = allCombined.map((x) => x.item);
    return {
      total: sorted.length,
      entries: sorted.slice(-FIXED_HISTORY_COUNT)
    };
  }

  async sendLatestMessagesForWorkspace(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    const { total, entries } = await this.#collectWorkspaceHistoryEntries(ws, st);
    if (entries.length === 0) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `📭 No messages found in <b>${escapeHtml(wsLabel)}</b> yet.`
      });
      return;
    }

    const chunks = buildWorkspaceHistoryChunks(wsLabel, total, entries);
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: chunks[i],
        ...(isLast
          ? {
              replyMarkup: {
                inline_keyboard: [
                  [{ text: '📄 Full History & Commits File', callback_data: `hist:file:${ws.id}` }]
                ]
              }
            }
          : {})
      });
    }
  }

  async sendWorkspaceHistoryDocument(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    const { total, entries } = await this.#collectWorkspaceHistoryEntries(ws, st);
    if (entries.length === 0) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `📭 No messages found in <b>${escapeHtml(wsLabel)}</b> yet.`
      });
      return;
    }

    const markdown = buildWorkspaceHistoryDocumentMarkdown(wsLabel, total, entries);
    await this.telegram.sendDocument({
      chatId,
      filename: `${ws.id}-history-latest-${entries.length}.md`,
      content: markdown,
      caption: appendWorkspaceHashtag(
        `📄 <b>Full History &amp; Commits — ${escapeHtml(wsLabel)}</b> (Latest ${entries.length} of ${total})`,
        ws
      )
    });
  }

  #isWorkspaceAutoContinueActive(ws, st) {
    return Boolean(st?.autoContinue || (ws?.autoApproveCommits && !st?.autoContinueDisabledForTurn));
  }

  #isEffectiveAutoApproveEnabled(ws, st) {
    return Boolean(ws?.autoApproveCommits && !st?.autoContinueDisabledForTurn);
  }

  #buildAutoContinueButton(ws, st) {
    const isArmed = this.#isWorkspaceAutoContinueActive(ws, st);
    return isArmed
      ? { text: '✅ Auto Continue: ON', callback_data: `agent:autocont:${ws.id}` }
      : { text: '⚡ Auto Continue', callback_data: `agent:autocont:${ws.id}` };
  }

  #buildRunningAgentReplyMarkup(ws, st) {
    return {
      inline_keyboard: [
        [this.#buildAutoContinueButton(ws, st)],
        [{ text: '🛑 Stop Agent', callback_data: `agent:stop:${ws.id}` }]
      ]
    };
  }

  #buildQueuedMessageReplyMarkup(ws, st, itemId, { includeRunAsFix = false } = {}) {
    const rows = [[this.#buildAutoContinueButton(ws, st)]];
    if (includeRunAsFix) {
      rows.push([{ text: '🔧 Run as Fix Now', callback_data: `agent:runfix:${ws.id}:${itemId}` }]);
    }
    rows.push([{ text: '🗑 Remove from Queue', callback_data: `agent:dequeue:${ws.id}:${itemId}` }]);
    return { inline_keyboard: rows };
  }

  async #syncAutoContinueKeyboards(ws, st, { chatId = null, clickedMessageId = null } = {}) {
    const runningMarkup = this.#buildRunningAgentReplyMarkup(ws, st);
    const updatedMsgIds = new Set();

    const statusMsgId = st.activeTurn?.statusMessageId;
    if (statusMsgId && st.phase === 'RUNNING_AGENT') {
      await this.telegram.updateInlineKeyboard(
        st.activeTurn?.chatId || chatId,
        statusMsgId,
        runningMarkup.inline_keyboard
      );
      updatedMsgIds.add(statusMsgId);
    }

    const showRunAsFix =
      st.phase !== 'RUNNING_AGENT' &&
      (st.phase === 'AWAITING_COMMIT_CHOICE' || st.phase === 'AWAITING_FIX_PROMPT');
    for (const qItem of st.messageQueue || []) {
      if (!qItem?.queueMessageId) continue;
      const qMarkup = this.#buildQueuedMessageReplyMarkup(ws, st, qItem.id, {
        includeRunAsFix: showRunAsFix
      });
      await this.telegram.updateInlineKeyboard(
        qItem.chatId || chatId,
        qItem.queueMessageId,
        qMarkup.inline_keyboard
      );
      updatedMsgIds.add(qItem.queueMessageId);
    }

    if (clickedMessageId && !updatedMsgIds.has(clickedMessageId)) {
      await this.telegram.updateInlineKeyboard(chatId, clickedMessageId, runningMarkup.inline_keyboard);
    }
  }

  async handleToggleAutoContinue(chatId, wsId, messageId = null) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    const st = this.configStore.getWorkspaceState(ws.id);
    const hasQueue = Array.isArray(st.messageQueue) && st.messageQueue.length > 0;
    if (st.phase !== 'RUNNING_AGENT' && !hasQueue) {
      if (messageId) {
        await this.telegram.clearInlineButtons(chatId, messageId).catch(() => {});
      }
      return;
    }

    const wasArmed = this.#isWorkspaceAutoContinueActive(ws, st);
    const nextArmed = !wasArmed;
    st.autoContinue = nextArmed;
    st.autoContinueDisabledForTurn = Boolean(ws?.autoApproveCommits && !nextArmed);
    if (st.activeTurn) {
      st.activeTurn.autoContinue = st.autoContinue;
    }
    await this.configStore.saveState();

    await this.#syncAutoContinueKeyboards(ws, st, {
      chatId,
      clickedMessageId: messageId
    });

    const wsLabel = this.getWorkspaceLabel(ws);
    this.log(
      'agent',
      `Auto Continue ${st.autoContinue ? 'enabled' : 'disabled'} for "${wsLabel}"`,
      wsLabel
    );

    if (st.autoContinue && st.phase === 'AWAITING_COMMIT_CHOICE') {
      await this.handleCommitYes(chatId, ws.id, '', {
        autoApproved: true,
        fromAutoContinue: true
      });
    }
  }

  // ── STEP 1: Run Antigravity Agent (Text + Up to 5 File/Photo Attachments) ──
  async startAgentTurn(
    chatId,
    ws,
    promptText,
    {
      extraNotice = '',
      extraNoticeRawHtml = false,
      isAddFix = false,
      replyToMessageId = null,
      queueInfo = null,
      user = '',
      existingStatusMessageId = null,
      preserveAutoContinue = false
    } = {}
  ) {
    const st = this.configStore.getWorkspaceState(ws.id);
    if (!preserveAutoContinue && !isAddFix) {
      st.autoContinueDisabledForTurn = false;
      st.autoContinue = Boolean(ws?.autoApproveCommits);
    }
    const allQueuedFiles = [...(st.pendingPhotos || [])];
    const attachedPhotos = allQueuedFiles.slice(0, MAX_FILES_PER_TURN);
    const droppedFromQueue = Math.max(0, allQueuedFiles.length - attachedPhotos.length);
    st.pendingPhotos = [];

    if (!promptText && attachedPhotos.length === 0) {
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: '✏️ Type a message or attach a photo/file first.'
      });
      return;
    }

    await this.#clearLastFailedRetryButton(st, chatId);
    for (const item of allQueuedFiles) {
      if (item?.noticeMessageId) {
        await this.telegram
          .clearInlineButtons(item.chatId || chatId, item.noticeMessageId)
          .catch(() => {});
      }
    }

    let branchWarnings = [];
    if (!isAddFix || !st.baselineSnapshots) {
      const branchSync = await ensureWorkspaceReposOnConfiguredBranch(ws);
      branchWarnings = branchSync.warnings || [];
      const baselineSnapshots = await snapshotWorkspaceRepos(ws.repos || []);
      st.baselineSnapshots = baselineSnapshots;
    }

    const turnId = isAddFix && st.activeTurn?.id
      ? st.activeTurn.id
      : `turn-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

    st.phase = 'RUNNING_AGENT';
    st.lastError = null;
    st.lastFullError = null;
    st.pendingDeltas = [];

    if (isAddFix && st.activeTurn) {
      st.activeTurn.fixPrompt = promptText;
      st.activeTurn.isAddFix = true;
      st.activeTurn.queueInfo = null;
      if (chatId) {
        st.activeTurn.chatId = chatId;
      }
      if (promptText) {
        const suffix = `\n[Fix]: ${promptText}`;
        if (!String(st.activeTurn.prompt || '').endsWith(suffix)) {
          st.activeTurn.prompt = `${st.activeTurn.prompt}${suffix}`;
        }
      }
      if (attachedPhotos.length > 0) {
        const existingPhotos = Array.isArray(st.activeTurn.attachments)
          ? st.activeTurn.attachments
          : Array.isArray(st.activeTurn.photos)
            ? st.activeTurn.photos
            : [];
        const existingPaths = new Set(existingPhotos.map((p) => p?.path).filter(Boolean));
        const dedupedNew = attachedPhotos.filter((p) => !p?.path || !existingPaths.has(p.path));
        const mergedPhotos = [...existingPhotos, ...dedupedNew];
        st.activeTurn.attachments = mergedPhotos;
        st.activeTurn.photos = mergedPhotos;
        st.activeTurn.photoCount = mergedPhotos.length;
      }
      if (replyToMessageId) {
        st.activeTurn.userMessageId = replyToMessageId;
      }
    } else {
      st.activeTurn = {
        id: turnId,
        createdAt: this.nowProvider().toISOString(),
        prompt: promptText || '(Photo prompt)',
        rawPrompt: promptText || '',
        photoCount: attachedPhotos.length,
        photos: attachedPhotos,
        attachments: attachedPhotos,
        files: [],
        changedFiles: [],
        user: queueInfo?.user || user || 'User',
        agentResponse: '',
        commits: [],
        revertCommits: [],
        builds: [],
        rollbackBuilds: [],
        queueInfo: queueInfo || null,
        chatId: chatId || null,
        userMessageId: replyToMessageId || null,
        statusMessageId: null
      };
    }

    st.messages.push({
      role: 'user',
      text: promptText || `[Attached ${attachedPhotos.length} file(s)]`,
      attachments: attachedPhotos,
      conversationId: st.conversationId || null,
      at: this.nowProvider().toISOString()
    });
    if (st.messages.length > 80) st.messages = st.messages.slice(-80);
    await this.configStore.saveState();

    const branchWarningNotice =
      branchWarnings.length > 0
        ? branchWarnings
            .map(
              (w) =>
                `⚠️ Kept current branch <code>${escapeHtml(w.currentBranch)}</code> in <b>${escapeHtml(w.repoName)}</b> (uncommitted edits prevented switching to <code>${escapeHtml(w.targetBranch)}</code>).`
            )
            .join('\n')
        : '';

    const combinedNotice =
      [
        extraNotice ||
          (droppedFromQueue > 0
            ? `⚠️ Max ${MAX_FILES_PER_TURN} files allowed at once — attached first ${MAX_FILES_PER_TURN} file(s), skipped ${droppedFromQueue}.`
            : ''),
        branchWarningNotice
      ]
        .filter(Boolean)
        .join('\n');

    const wsLabel = this.getWorkspaceLabel(ws);
    const modelInfo = this.resolveWorkspaceModel(ws);
    const noticeHeader = queueInfo?.noticeHeader
      ? `${queueInfo.noticeHeader}\n\n`
      : '';
    const anchorSnippet = queueInfo?.anchorLink ? `\n${queueInfo.anchorLink}` : '';
    const queueTag = queueInfo?.queueTag || (queueInfo?.queueNumber ? `#${queueInfo.queueNumber}` : '');
    const queueSnippet = queueTag
      ? `📥 <b>Queued Request (${queueTag})</b>\n<i>"${escapeHtml(queueInfo.promptText)}"</i>${anchorSnippet}\n\n`
      : '';

    const statusText = isAddFix
      ? `🔧 <b>Applying fix in ${escapeHtml(wsLabel)}…</b>\n\n` +
        `🧠 <code>${escapeHtml(modelInfo.displayLabel)}</code>` +
        (combinedNotice
          ? `\n\n${extraNoticeRawHtml ? combinedNotice : escapeHtml(combinedNotice)}`
          : `\n<i>Working on requested fixes in the same process…</i>`)
      : noticeHeader +
        `🤖 Antigravity working…\n\n` +
        `<b>${escapeHtml(wsLabel)}</b>\n\n` +
        queueSnippet +
        `🧠 <code>${escapeHtml(modelInfo.displayLabel)}</code>` +
        (attachedPhotos.length > 0
          ? `\n📎 Attached ${attachedPhotos.length}/${MAX_FILES_PER_TURN} file(s)`
          : '') +
        (combinedNotice
          ? `\n\n${extraNoticeRawHtml ? combinedNotice : escapeHtml(combinedNotice)}`
          : '');
    const statusMarkup = this.#buildRunningAgentReplyMarkup(ws, st);

    let statusMsg = null;
    if (existingStatusMessageId) {
      const edited = await this.#editWorkspaceMessage(ws, {
        chatId,
        messageId: existingStatusMessageId,
        text: statusText,
        replyMarkup: statusMarkup
      }).catch(() => null);
      if (edited) {
        statusMsg = { message_id: existingStatusMessageId };
      }
    }
    if (!statusMsg) {
      statusMsg = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: statusText,
        replyMarkup: statusMarkup,
        replyToMessageId: replyToMessageId || undefined
      }).catch((err) => {
        this.log('telegram', `Warning sending turn status card: ${err.message || err}`, wsLabel);
        return null;
      });
    }

    if (st.activeTurn && statusMsg?.message_id) {
      st.activeTurn.statusMessageId = statusMsg.message_id;
      await this.configStore.saveState();
    }

    // Run asynchronously so the bot keeps responding if the user switches IDEs!
    this.#trackAsync(
      this.#executeAgentTurn(chatId, ws, st, attachedPhotos, statusMsg?.message_id, {
        promptOverride: isAddFix ? promptText : '',
        isAddFix
      }).catch(
        async (err) => {
          st.phase = isAddFix ? 'AWAITING_COMMIT_CHOICE' : 'IDLE';
          st.lastError = err.message || String(err);
          await this.configStore.saveState();
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `❌ Unexpected error in <b>${escapeHtml(wsLabel)}</b>: ${escapeHtml(st.lastError)}`
          });
          if (isAddFix) {
            const deltas = [];
            for (const repo of ws.repos || []) {
              const delta = await detectRepoChangesSinceSnapshot(repo, st.baselineSnapshots?.[repo.name]);
              if (delta.changedFiles.length > 0 || delta.headAdvanced) {
                deltas.push(delta);
              }
            }
            st.pendingDeltas = deltas;
            await this.sendCommitPrompt(chatId, ws, deltas);
          }
        }
      )
    );
  }

  async #executeAgentTurn(
    chatId,
    ws,
    st,
    attachedPhotos,
    statusMessageId,
    { promptOverride = '', isAutoCommitFix = false, isAddFix = false, originalErrorLog = '' } = {}
  ) {
    let lastProgressEditMs = 0;
    let isAbortedByUser = false;

    const wsLabel = this.getWorkspaceLabel(ws);
    const effectiveModel = this.resolveWorkspaceModel(ws);
    let effectivePrompt =
      promptOverride ||
      (st.activeTurn.prompt === '(Photo prompt)' ? '' : st.activeTurn.prompt);

    let attemptConversationId = st.conversationId || null;

    if (st.isDesktopIntercepted && st.interceptedSession) {
      const desktop = st.interceptedSession;
      const desktopSrc = desktop.sourceLabel || 'Desktop IDE';
      const lastUser = desktop.lastUserMessage?.text?.trim() || '';
      const lastAsst = desktop.lastAssistantMessage?.text?.trim() || '';

      const contextParts = [`[Context intercepted from Desktop Session (${desktopSrc})]:`];
      if (lastUser) {
        contextParts.push(`Previous User Request on Desktop:\n${lastUser}`);
      }
      if (lastAsst) {
        contextParts.push(`Previous Agent Response on Desktop:\n${lastAsst}`);
      }
      contextParts.push(
        `[Follow-up user instruction from Telegram]:\n${effectivePrompt || '(Continue previous task)'}`
      );

      effectivePrompt = contextParts.join('\n\n');

      if (
        desktop.source === 'antigravity-desktop' ||
        desktop.source === 'antigravity-ide' ||
        desktop.source === 'antigravity-custom'
      ) {
        attemptConversationId = null;
      }
      st.isDesktopIntercepted = false;
      st.interceptedSession = null;
      await this.configStore.saveState();
    }

    const composerBranchRules = await buildWorkspaceComposerBranchPromptContext(ws);
    if (composerBranchRules) {
      effectivePrompt = effectivePrompt
        ? `${composerBranchRules}\n\n${effectivePrompt}`
        : composerBranchRules;
    }

    const workspaceBuildRules = typeof ws?.buildRules === 'string' ? ws.buildRules.trim() : '';
    if (workspaceBuildRules) {
      effectivePrompt = effectivePrompt
        ? `[Workspace Build & Repository Rules]:\n${workspaceBuildRules}\n\n${effectivePrompt}`
        : `[Workspace Build & Repository Rules]:\n${workspaceBuildRules}`;
    }

    this.log('stage', `AI Agent Executing: ${wsLabel}`);
    this.log('agent', `Executing ${ws.engine || 'agy'} with model ${effectiveModel.modelId} on workspace "${wsLabel}"`, wsLabel);
    const runSingleAttempt = async (attemptConversationId) => {
      let textDeltaBuffer = '';
      const flushTextDeltaBuffer = (isFinal = false) => {
        if (!textDeltaBuffer) return;
        if (textDeltaBuffer.includes('\n')) {
          const parts = textDeltaBuffer.split('\n');
          textDeltaBuffer = isFinal ? '' : parts.pop() || '';
          for (const line of parts) {
            const clean = line.trim();
            if (clean) {
              this.log('agent', clean, wsLabel);
            }
          }
        } else if (isFinal) {
          const clean = textDeltaBuffer.trim();
          if (clean) {
            this.log('agent', clean, wsLabel);
          }
          textDeltaBuffer = '';
        }
      };

      const { promise, abort } = this.agentRunner({
        agyBin: this.configStore.config.agyBin,
        aiderBin: this.configStore.config.aiderBin,
        codexBin: this.configStore.config.codexBin,
        cloudCodeBin: this.configStore.config.cloudCodeBin,
        agentEngine: ws.engine || this.configStore.config.agentEngine || 'agy',
        openaiApiKey: this.configStore.config.openaiApiKey,
        anthropicApiKey: this.configStore.config.anthropicApiKey,
        deepseekApiKey: this.configStore.config.deepseekApiKey,
        qwenApiKey: this.configStore.config.qwenApiKey,
        customApiBaseUrl: this.configStore.config.customApiBaseUrl,
        customApiKey: this.configStore.config.customApiKey,
        workspacePath: ws.path,
        prompt: effectivePrompt,
        imagePaths: attachedPhotos.map((p) => p.path),
        conversationId: attemptConversationId,
        // Never pass global `--continue` when a workspace has no conversationId yet,
        // because `agy` CLI shares `default-cli-project` across workspaces.
        continueLatest: false,
        model: effectiveModel.modelId || ws.model || DEFAULT_AGY_MODEL_ID,
        modelLevel: effectiveModel.effort || ws.modelLevel || DEFAULT_AGY_MODEL_LEVEL,
        skipPermissions: Boolean(this.configStore.config.skipPermissions),
        extraDirs: ws.extraDirs || [],
        timeout: ws.timeout || this.configStore.config.agentTimeout || DEFAULT_AGY_TIMEOUT,
        onConversationId: (convId) => {
          st.conversationId = convId;
          st.continueLatest = false;
          // Backfill conversationId on most recent user message
          const lastMsg = st.messages[st.messages.length - 1];
          if (lastMsg && !lastMsg.conversationId) {
            lastMsg.conversationId = convId;
          }
        },
        onTextDelta: (delta) => {
          textDeltaBuffer += delta;
          flushTextDeltaBuffer(false);
        },
        onLog: (line) => {
          if (line && String(line).trim()) {
            this.log('agent', String(line).trim(), wsLabel);
          }
        },
        onStepEvent: (evt) => {
          if (evt.thinking) {
            for (const tLine of String(evt.thinking).split(/\r?\n/)) {
              if (tLine.trim()) {
                this.log('agent', `🧠 ${tLine.trim()}`, wsLabel);
              }
            }
          }

          if (evt.toolName) {
            const stateStr = String(evt.state || 'running').toUpperCase();
            this.log('agent', `Tool execution: ${evt.toolName} (${evt.state || 'running'})`, wsLabel);

            // If starting/active, log tool arguments (command, file path, query)
            if (stateStr === 'ACTIVE' || stateStr === 'RUNNING') {
              if (evt.toolArgs && typeof evt.toolArgs === 'object') {
                const cmd = evt.toolArgs.CommandLine || evt.toolArgs.command || evt.toolArgs.cmd;
                const filePath = evt.toolArgs.Path || evt.toolArgs.path || evt.toolArgs.filePath;
                if (cmd) {
                  this.log('agent', `$ ${cmd}`, wsLabel);
                } else if (filePath) {
                  if (evt.toolArgs.Target || evt.toolArgs.target) {
                    this.log('agent', `[edit] ${filePath}`, wsLabel);
                  } else if (evt.toolArgs.Content || evt.toolArgs.content) {
                    this.log('agent', `[write] ${filePath}`, wsLabel);
                  } else {
                    this.log('agent', `[read] ${filePath}`, wsLabel);
                  }
                } else {
                  const summary = this.#formatToolArgsSummary(evt.toolArgs);
                  if (summary) {
                    this.log('agent', `→ ${summary}`, wsLabel);
                  }
                }
              }
            }

            // If finished (DONE, SUCCESS, ERROR), log tool output lines
            if (stateStr === 'DONE' || stateStr === 'SUCCESS' || stateStr === 'ERROR') {
              if (evt.toolOutput) {
                const outText = String(evt.toolOutput).trim();
                if (outText) {
                  const lines = outText.split(/\r?\n/);
                  const maxLinesToLog = 25;
                  const slice = lines.slice(0, maxLinesToLog);
                  for (const outLine of slice) {
                    if (outLine.trim().length > 0) {
                      this.log('agent', outLine, wsLabel);
                    }
                  }
                  if (lines.length > maxLinesToLog) {
                    this.log('agent', `... (${lines.length - maxLinesToLog} more lines)`, wsLabel);
                  }
                }
              }
            }
          }

          const nowMs = Date.now();
          if (statusMessageId && nowMs - lastProgressEditMs > 3000) {
            lastProgressEditMs = nowMs;
            const stepLabel = evt.toolName
              ? `${evt.stepType}: ${evt.toolName} (${evt.state})`
              : `${evt.stepType} (${evt.state})`;
            let progressText;
            if (isAutoCommitFix) {
              const jobLine =
                st.activeTurn?.failedJobLabel && st.activeTurn.failedJobLabel !== 'Jenkins build'
                  ? `🔨 <code>${escapeHtml(st.activeTurn.failedJobLabel)}</code>\n`
                  : '';
              progressText =
                `🔧 <b>Fixing Jenkins build error with AI…</b>\n\n` +
                `<b>${escapeHtml(wsLabel)}</b>\n\n` +
                jobLine +
                `⚙️ <code>${escapeHtml(stepLabel)}</code>`;
            } else if (isAddFix) {
              progressText =
                `🔧 <b>Applying fix in ${escapeHtml(wsLabel)}…</b>\n\n` +
                `⚙️ <code>${escapeHtml(stepLabel)}</code>`;
            } else {
              const qInfo = st.activeTurn?.queueInfo;
              const qTag = qInfo?.queueTag || (qInfo?.queueNumber ? `#${qInfo.queueNumber}` : '');
              const noticeHeader = qInfo?.noticeHeader
                ? `${qInfo.noticeHeader}\n\n`
                : '';
              const anchorSnippet = qInfo?.anchorLink ? `\n${qInfo.anchorLink}` : '';
              const queueSnippet = qTag
                ? `📥 <b>Queued Request (${qTag})</b>\n<i>"${escapeHtml(qInfo.promptText)}"</i>${anchorSnippet}\n\n`
                : '';
              progressText =
                noticeHeader +
                `🤖 Antigravity working…\n\n` +
                `<b>${escapeHtml(wsLabel)}</b>\n\n` +
                queueSnippet +
                `⚙️ <code>${escapeHtml(stepLabel)}</code>`;
            }
            this.#editWorkspaceMessage(ws, {
              chatId,
              messageId: statusMessageId,
              text: progressText,
              replyMarkup: this.#buildRunningAgentReplyMarkup(ws, st)
            }).catch(() => {});
          }
        }
      });

      const abortWrapper = () => {
        isAbortedByUser = true;
        try {
          abort();
        } catch {}
      };

      const rtEntry = {
        abortAgent: abortWrapper,
        get isUserAborted() {
          return isAbortedByUser;
        },
        set isUserAborted(val) {
          isAbortedByUser = Boolean(val);
        }
      };
      this.runtime.set(ws.id, rtEntry);
      try {
        return await promise;
      } finally {
        flushTextDeltaBuffer(true);
        this.runtime.delete(ws.id);
      }
    };

    try {
      const initialConvId = attemptConversationId;
      let result;
      try {
        result = await runSingleAttempt(initialConvId);
      } catch (firstErr) {
        if (initialConvId && isMissingTrajectoryError(firstErr)) {
          // Stale, pruned, or Desktop-IDE-only trajectory ID — reset to a fresh CLI conversation and retry once automatically!
          st.conversationId = null;
          st.continueLatest = false;
          const lastMsg = st.messages[st.messages.length - 1];
          if (lastMsg && lastMsg.conversationId === initialConvId) {
            lastMsg.conversationId = null;
          }
          await this.configStore.saveState();
          result = await runSingleAttempt(null);
        } else {
          throw firstErr;
        }
      }

      if (result.conversationId) {
        st.conversationId = result.conversationId;
        st.continueLatest = false;
        const lastMsg = st.messages[st.messages.length - 1];
        if (lastMsg && !lastMsg.conversationId) {
          lastMsg.conversationId = result.conversationId;
        }
      }

      const replyText = result.response || '(Agent completed with no text output)';
      st.activeTurn.agentResponse = replyText;
      st.messages.push({
        role: 'assistant',
        text: replyText,
        conversationId: st.conversationId || null,
        at: this.nowProvider().toISOString()
      });
      if (st.messages.length > 80) st.messages = st.messages.slice(-80);

      if (statusMessageId) {
        await this.telegram.clearInlineButtons(chatId, statusMessageId);
      }

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `🤖 <b>${escapeHtml(wsLabel)} — Agent Response</b>\n\n${markdownToTelegramHtml(replyText)}`
      });
      this.log('agent', `Turn execution finished in workspace "${wsLabel}".`, wsLabel);
      this.log('stage', 'Ready for Telegram requests');
    } catch (agentErr) {
      if (isAgyTimeoutError(agentErr.message)) {
        this.log('agent', `Agent reached timeout limit in workspace "${wsLabel}"; counting turn as success.`, wsLabel);
        this.log('stage', 'Ready for Telegram requests');
        this.runtime.delete(ws.id);
        if (statusMessageId) {
          await this.telegram.clearInlineButtons(chatId, statusMessageId);
        }

        const replyText =
          st.activeTurn?.agentResponse ||
          'Agent completed turn execution within the timeout window.';
        st.activeTurn.agentResponse = replyText;
        st.messages.push({
          role: 'assistant',
          text: replyText,
          conversationId: st.conversationId || null,
          at: this.nowProvider().toISOString()
        });
        if (st.messages.length > 80) st.messages = st.messages.slice(-80);

        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `🤖 <b>${escapeHtml(wsLabel)} — Agent Response</b>\n\n${markdownToTelegramHtml(replyText)}`
        });
        this.log('agent', `Turn execution finished in workspace "${wsLabel}".`, wsLabel);
      } else {
        this.runtime.delete(ws.id);
        if (this.isShuttingDown) {
          // Bot is shutting down / restarting — preserve `messageQueue` and workspace state untouched!
          return;
        }
        this.log('agent', `Agent stopped/failed in workspace "${wsLabel}": ${agentErr.message}`, wsLabel);
        this.log('stage', 'Ready for Telegram requests');
        if (statusMessageId) {
          await this.telegram.clearInlineButtons(chatId, statusMessageId);
        }

        const isUserStopped = Boolean(
          isAbortedByUser ||
          agentErr?.message?.includes('stopped by user') ||
          agentErr?.name === 'AbortError'
        );

        if (isUserStopped) {
          for (const repo of ws.repos || []) {
            try {
              await discardUncommittedTurnChanges(repo, st.baselineSnapshots?.[repo.name]);
              if (st.baselineSnapshots?.[repo.name]?.headSha) {
                await runGit(repo.path, ['reset', '--hard', st.baselineSnapshots[repo.name].headSha]).catch(() => {});
              }
            } catch (discardErr) {
              this.log('agent', `Failed to discard changes for ${repo.name}: ${discardErr.message}`, wsLabel);
            }
          }

          st.phase = st.runningJenkins ? st.runningJenkins.phase : 'IDLE';
          st.activeTurn = null;
          if (!st.runningJenkins) {
            st.deployingTurn = null;
          }
          st.baselineSnapshots = null;
          st.pendingDeltas = [];
          st.accumulatedCommits = [];
          st.pendingPhotos = [];
          st.lastError = null;

          if (st.messages && st.messages.length > 0 && st.messages[st.messages.length - 1].role === 'user') {
            st.messages.pop();
          }

          const preservedQueueCount = st.messageQueue?.length || 0;

          await this.clearWorkspacePromptButtons(ws.id, chatId, statusMessageId);
          await this.configStore.saveState();

          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `🛑 <b>Agent stopped in ${escapeHtml(wsLabel)}.</b>\n\n` +
              `Changes from the stopped request were discarded.` +
              (preservedQueueCount > 0 ? ` (${preservedQueueCount} queued message${preservedQueueCount === 1 ? '' : 's'} preserved in queue)` : '') +
              `\n\nReady for your new message.`,
            replyMarkup: MAIN_REPLY_KEYBOARD
          });
          return;
        }

        // Check if changes were made to repository files despite the failure/stop
        const deltas = [];
        for (const repo of ws.repos || []) {
          try {
            const delta = await detectRepoChangesSinceSnapshot(repo, st.baselineSnapshots?.[repo.name]);
            if (delta.changedFiles.length > 0 || delta.headAdvanced) {
              deltas.push(delta);
            }
          } catch {}
        }

        const cleanErrorText = formatAgentErrorForTelegram(agentErr?.message || String(agentErr));
        const turnPromptText =
          typeof st.activeTurn?.rawPrompt === 'string'
            ? st.activeTurn.rawPrompt
            : st.activeTurn?.prompt === '(Photo prompt)'
              ? ''
              : st.activeTurn?.prompt || '';
        const turnPhotos = Array.isArray(st.activeTurn?.attachments)
          ? st.activeTurn.attachments
          : Array.isArray(st.activeTurn?.photos)
            ? st.activeTurn.photos
            : attachedPhotos || [];
        const retryKeyboard = {
          inline_keyboard: [[{ text: '🔄 Retry', callback_data: `agent:retry:${ws.id}` }]]
        };

        if (deltas.length > 0) {
          st.phase = 'AWAITING_COMMIT_CHOICE';
          st.pendingDeltas = deltas;
          st.lastError = agentErr.message;
          st.lastFailedRequest = isAutoCommitFix
            ? {
                kind: 'jenkins_fix',
                text: '',
                photos: [],
                user: st.activeTurn?.user || 'User',
                chatId,
                userMessageId: st.activeTurn?.userMessageId || null,
                failedAt: this.nowProvider().toISOString()
              }
            : {
                kind: isAddFix ? 'add_fix' : 'continue_turn',
                text: isAddFix ? promptOverride || st.activeTurn?.fixPrompt || '' : turnPromptText,
                photos: isAddFix ? attachedPhotos || [] : turnPhotos,
                user: st.activeTurn?.user || 'User',
                chatId,
                userMessageId: st.activeTurn?.userMessageId || null,
                failedAt: this.nowProvider().toISOString()
              };
          await this.configStore.saveState();

          const sentWarn = await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `⚠️ <b>Agent failed in ${escapeHtml(wsLabel)}</b>\n\n` +
              `${escapeHtml(cleanErrorText)}\n\n` +
              `Code edits were made before stopping and have been preserved.`,
            replyMarkup: retryKeyboard
          });
          if (sentWarn?.message_id && st.lastFailedRequest) {
            st.lastFailedRequest.errorMessageId = sentWarn.message_id;
            await this.configStore.saveState();
          }
          await this.sendCommitPrompt(chatId, ws, deltas);
          return;
        }

        if (isAutoCommitFix) {
          st.phase = 'AWAITING_OK_OR_REVERT';
          st.lastError = originalErrorLog || agentErr.message;
          st.lastFailedRequest = {
            kind: 'jenkins_fix',
            text: '',
            photos: [],
            user: st.activeTurn?.user || 'User',
            chatId,
            userMessageId: null,
            failedAt: this.nowProvider().toISOString()
          };
          await this.configStore.saveState();

          const sentFixErr = await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `❌ <b>Agent failed while fixing Jenkins build in ${escapeHtml(wsLabel)}</b>\n\n` +
              `${escapeHtml(cleanErrorText)}\n\n` +
              `Tap <b>Retry</b> to try fixing again.`,
            replyMarkup: retryKeyboard
          });
          if (sentFixErr?.message_id && st.lastFailedRequest) {
            st.lastFailedRequest.errorMessageId = sentFixErr.message_id;
            await this.configStore.saveState();
          }
          await this.sendJenkinsFailurePrompt(chatId, ws, {
            jobName: st.activeTurn?.lastFailedJob || '',
            buildNumber: st.activeTurn?.lastFailedBuildNumber,
            result: 'FAILURE',
            errorLog: st.lastError
          });
          return;
        }

        if (!isAddFix) {
          for (const repo of ws.repos || []) {
            await discardUncommittedTurnChanges(repo, st.baselineSnapshots?.[repo.name]).catch(() => {});
          }
          const failedUser = st.activeTurn?.user || 'User';
          const failedUserMessageId = st.activeTurn?.userMessageId || null;
          if (st.activeTurn) {
            this.#recordHistory(st, {
              id: st.activeTurn.id,
              createdAt: st.activeTurn.createdAt,
              finishedAt: this.nowProvider().toISOString(),
              prompt: st.activeTurn.prompt,
              user: failedUser,
              outcome: 'FAILED'
            });
          }
          if (st.messages && st.messages.length > 0 && st.messages[st.messages.length - 1].role === 'user') {
            st.messages.pop();
          }
          st.autoContinue = false;
          st.autoContinueDisabledForTurn = false;
          st.phase = st.runningJenkins ? st.runningJenkins.phase : 'IDLE';
          st.activeTurn = st.deployingTurn || null;
          st.deployingTurn = null;
          st.baselineSnapshots = null;
          st.pendingDeltas = [];
          st.lastError = agentErr.message;
          st.lastFailedRequest = {
            kind: 'turn',
            text: turnPromptText,
            photos: turnPhotos,
            user: failedUser,
            chatId,
            userMessageId: failedUserMessageId,
            failedAt: this.nowProvider().toISOString()
          };
          const remainingQueueCount = st.messageQueue?.length || 0;
          await this.configStore.saveState();

          const sentFailed = await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `❌ <b>Agent failed in ${escapeHtml(wsLabel)}</b>\n\n` +
              `${escapeHtml(cleanErrorText)}\n\n` +
              (remainingQueueCount > 0
                ? `Continuing with ${remainingQueueCount} queued message${remainingQueueCount === 1 ? '' : 's'}…`
                : `Ready for your next message, or tap <b>Retry</b> to retry your last message.`),
            replyMarkup: retryKeyboard
          });
          if (sentFailed?.message_id && st.lastFailedRequest) {
            st.lastFailedRequest.errorMessageId = sentFailed.message_id;
            await this.configStore.saveState();
          }

          if (st.messageQueue && st.messageQueue.length > 0) {
            await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'previous_failed' });
          }
        } else {
          st.phase = 'AWAITING_COMMIT_CHOICE';
          st.lastError = agentErr.message;
          st.lastFailedRequest = {
            kind: 'add_fix',
            text: promptOverride || st.activeTurn?.fixPrompt || '',
            photos: attachedPhotos || [],
            user: st.activeTurn?.user || 'User',
            chatId,
            userMessageId: st.activeTurn?.userMessageId || null,
            failedAt: this.nowProvider().toISOString()
          };
          const effectiveDeltas = deltas.length > 0 ? deltas : st.pendingDeltas || [];
          st.pendingDeltas = effectiveDeltas;
          await this.configStore.saveState();

          const sentAddFixErr = await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `❌ <b>Agent failed while applying fix in ${escapeHtml(wsLabel)}</b>\n\n` +
              `${escapeHtml(cleanErrorText)}\n\n` +
              `Existing uncommitted edits are preserved.`,
            replyMarkup: retryKeyboard
          });
          if (sentAddFixErr?.message_id && st.lastFailedRequest) {
            st.lastFailedRequest.errorMessageId = sentAddFixErr.message_id;
            await this.configStore.saveState();
          }
          await this.sendCommitPrompt(chatId, ws, effectiveDeltas);
        }
        return;
      }
    }

    // ── Sync Composer Child Branch Requirements Before Inspecting Deltas ─────
    if (isCustomNonDefaultBranch(ws?.branch)) {
      const changedRepoNames = new Set(
        (st.accumulatedCommits || []).map((c) => c?.repoName).filter(Boolean)
      );
      for (const repo of ws.repos || []) {
        const preDelta = await detectRepoChangesSinceSnapshot(repo, st.baselineSnapshots?.[repo.name]);
        if (preDelta.changedFiles.length > 0 || preDelta.headAdvanced) {
          changedRepoNames.add(repo.name);
        }
      }
      await syncWorkspaceComposerBranchRequirements(ws, { changedRepoNames });
    }

    // ── Inspect Changed Files Across Workspace Sub-Repos ─────────────────────
    const deltas = [];
    for (const repo of ws.repos || []) {
      const delta = await detectRepoChangesSinceSnapshot(repo, st.baselineSnapshots?.[repo.name]);
      if (delta.changedFiles.length > 0 || delta.headAdvanced) {
        deltas.push(delta);
      }
    }

    if (deltas.length > 0 && st.activeTurn) {
      const turnFiles = deltas.flatMap((d) => d.changedFiles || []);
      const mergedFiles = Array.from(new Set([...(st.activeTurn.files || []), ...turnFiles]));
      st.activeTurn.files = mergedFiles;
      st.activeTurn.changedFiles = mergedFiles;
    }

    if (deltas.length === 0) {
      if (isAutoCommitFix) {
        st.phase = 'AWAITING_OK_OR_REVERT';
        st.lastError = originalErrorLog || 'Jenkins build failed';
        await this.configStore.saveState();

        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `ℹ️ <b>No code changes were made by the agent to fix the Jenkins build error.</b>`
        });
        await this.sendJenkinsFailurePrompt(chatId, ws, {
          jobName: st.activeTurn?.lastFailedJob || '',
          buildNumber: st.activeTurn?.lastFailedBuildNumber,
          result: 'FAILURE',
          errorLog: st.lastError
        });
        return;
      }

      this.#recordHistory(st, {
        id: st.activeTurn.id,
        createdAt: st.activeTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: st.activeTurn.prompt,
        user: st.activeTurn.user || 'User',
        outcome: 'NO_CHANGES'
      });

      if (st.messageQueue && st.messageQueue.length > 0) {
        await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'no_changes' });
        return;
      }

      if (st.accumulatedCommits && st.accumulatedCommits.length > 0) {
        const allBatchCommits = [...st.accumulatedCommits];
        if (st.activeTurn) {
          st.activeTurn.commits = allBatchCommits;
        }

        const matchedTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });
        const stagingCmdRepos = this.resolveDeployedRepos(ws, st).filter((r) =>
          Boolean(r.stagingCommand && String(r.stagingCommand).trim())
        );

        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `ℹ️ <b>No files were changed in ${escapeHtml(wsLabel)} for this message.</b>\n\nProceeding to Jenkins deploy for previous message(s)…`
        });

        await this.configStore.reloadConfigIfChanged().catch(() => {});
        const liveWs = this.getWorkspace(ws.id) || ws;

        const autoApproveActive = this.#isEffectiveAutoApproveEnabled(liveWs, st);
        if (matchedTargets.length === 0 && stagingCmdRepos.length === 0) {
          st.autoContinue = false;
          st.autoContinueDisabledForTurn = false;
          if (autoApproveActive) {
            await this.#autoCompleteConfirmedTurn(chatId, liveWs, st);
            return;
          }
          st.phase = 'AWAITING_OK_OR_REVERT';
          await this.configStore.saveState();
          await this.sendIsItOkayPrompt(
            chatId,
            ws,
            'ℹ️ No Jenkins job is mapped for the modified repository.'
          );
          return;
        }

        if ((autoApproveActive || st.autoContinue) && !st.runningJenkins) {
          st.autoContinue = false;
          st.autoContinueDisabledForTurn = false;
          await this.configStore.saveState();
          await this.handleRunJenkinsChoice(chatId, liveWs.id, true, {
            isAfterRevert: false,
            mode: 'matched'
          });
          return;
        }

        st.autoContinue = false;
        st.autoContinueDisabledForTurn = false;
        st.phase = 'AWAITING_JENKINS_CHOICE';
        await this.configStore.saveState();
        await this.sendRunJenkinsPrompt(chatId, ws, matchedTargets, { isAfterRevert: false });
        return;
      }

      st.autoContinue = false;
      st.autoContinueDisabledForTurn = false;
      st.phase = st.runningJenkins ? st.runningJenkins.phase : 'IDLE';
      st.activeTurn = st.deployingTurn || null;
      st.deployingTurn = null;
      st.baselineSnapshots = null;
      st.pendingDeltas = [];
      await this.configStore.saveState();

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: this.#withHashtagFooter(
          ws,
          `ℹ️ <b>No files were changed in ${escapeHtml(wsLabel)}.</b>\n\nReady for your next message.`
        ),
        replyMarkup: MAIN_REPLY_KEYBOARD
      });
      return;
    }

    if (isAutoCommitFix) {
      const commitMessage = buildAutoCommitMessage(`fix Jenkins build error in ${wsLabel}`);
      const commits = [];
      const configuredWsBranch = String(ws?.branch || '').trim();
      const branchToPush =
        st.activeTurn?.targetBranch ||
        configuredWsBranch ||
        st.activeTurn?.commits?.[0]?.branch ||
        '';

      try {
        for (const repo of ws.repos || []) {
          const freshDelta = await detectRepoChangesSinceSnapshot(
            repo,
            st.baselineSnapshots?.[repo.name]
          );

          if (freshDelta.changedFiles.length > 0) {
            const rec = await commitAndPushRepoChanges(repo, freshDelta, commitMessage, {
              push: this.gitPush,
              customBranch: branchToPush
            });
            if (rec) commits.push(rec);
          } else if (freshDelta.headAdvanced) {
            const recs = await collectAgentCommitsAndPush(repo, freshDelta, {
              push: this.gitPush,
              customBranch: branchToPush
            });
            commits.push(...recs);
          }
        }
      } catch (gitErr) {
        if (gitErr.commitRecord) {
          commits.push(gitErr.commitRecord);
        } else if (Array.isArray(gitErr.commitRecords)) {
          commits.push(...gitErr.commitRecords);
        }
        st.activeTurn.commits = [...(st.activeTurn?.commits || []), ...commits];
        st.lastError = gitErr.message;
        st.phase = 'AWAITING_COMMIT_CHOICE';
        await this.configStore.saveState();
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `❌ <b>Git commit/push failed during fix</b>\n<code>${escapeHtml(gitErr.message)}</code>`
        });
        await this.sendCommitPrompt(chatId, ws, deltas);
        return;
      }

      st.activeTurn.commits = [...(st.activeTurn?.commits || []), ...commits];
      st.pendingDeltas = [];
      st.lastError = null;

      const commitLines = commits.map(formatCommitSummaryLine);

      const hasPushed = commits.some((c) => c.pushed);
      const title = hasPushed
        ? `✅ <b>Auto-committed &amp; pushed fix for Jenkins build failure</b>\n\n`
        : `✅ <b>Auto-committed fix locally for Jenkins build failure (no origin)</b>\n\n`;

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          title +
          `Message: <code>${escapeHtml(commitMessage)}</code>\n\n` +
          commitLines.join('\n')
      });

      const matchedTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });
      const stagingCmdRepos = this.resolveDeployedRepos(ws, st).filter((r) =>
        Boolean(r.stagingCommand && String(r.stagingCommand).trim())
      );

      await this.configStore.reloadConfigIfChanged().catch(() => {});
      const liveFixWs = this.getWorkspace(ws.id) || ws;
      const fixAutoApprove = this.#isEffectiveAutoApproveEnabled(liveFixWs, st);

      if (matchedTargets.length === 0 && stagingCmdRepos.length === 0) {
        if (fixAutoApprove) {
          await this.#autoCompleteConfirmedTurn(chatId, liveFixWs, st);
          return;
        }
        st.phase = 'AWAITING_OK_OR_REVERT';
        await this.configStore.saveState();
        await this.sendIsItOkayPrompt(
          chatId,
          ws,
          'ℹ️ No Jenkins job is mapped for the modified repository.'
        );
        return;
      }

      if (fixAutoApprove && !st.runningJenkins) {
        await this.handleRunJenkinsChoice(chatId, liveFixWs.id, true, {
          isAfterRevert: false,
          mode: 'matched'
        });
        return;
      }

      st.phase = 'AWAITING_JENKINS_CHOICE';
      await this.configStore.saveState();
      await this.sendRunJenkinsPrompt(chatId, ws, matchedTargets, { isAfterRevert: false });
      return;
    }

    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const liveWs = this.getWorkspace(ws.id) || ws;

    st.pendingDeltas = deltas;
    st.phase = 'AWAITING_COMMIT_CHOICE';
    await this.configStore.saveState();

    const autoApproveActive = this.#isEffectiveAutoApproveEnabled(liveWs, st);
    const shouldAutoContinue = Boolean(autoApproveActive || st.autoContinue);
    if (shouldAutoContinue) {
      await this.handleCommitYes(chatId, liveWs.id, '', {
        autoApproved: true,
        fromAutoContinue: Boolean(st.autoContinue && !autoApproveActive)
      });
      return;
    }

    await this.sendCommitPrompt(chatId, liveWs, deltas);
  }

  formatChangedFilesSummary(ws, deltas) {
    const wsLabel = this.getWorkspaceLabel(ws);
    const wsBranch = String(ws?.branch || '').trim();
    let totalFiles = 0;
    const repoBlocks = [];

    for (const d of deltas) {
      const count = d.fileStatuses?.length || d.changedFiles?.length || 0;
      totalFiles += count;
      const lines = (d.fileStatuses || []).slice(0, 40).map(
        (f) => `  <code>${escapeHtml(f.status)}</code> <code>${escapeHtml(f.path)}</code>`
      );
      if ((d.fileStatuses || []).length > 40) {
        lines.push(`  <i>…and ${d.fileStatuses.length - 40} more file(s)</i>`);
      } else if (lines.length === 0 && d.headAdvanced) {
        lines.push('  <i>(Local commit created during turn)</i>');
      }
      const effectiveBranch = wsBranch || d.branch || 'master';
      const isNewBranch = Boolean(wsBranch && d.branch && d.branch !== wsBranch);
      const branchLabel = isNewBranch
        ? `<code>${escapeHtml(effectiveBranch)}</code> · new branch`
        : `<code>${escapeHtml(effectiveBranch)}</code>`;
      repoBlocks.push(
        `📦 <b>${escapeHtml(d.repoName)}</b> (branch: ${branchLabel})\n${lines.join('\n')}`
      );
    }

    return (
      `📝 <b>Changes made in ${escapeHtml(wsLabel)}</b> (${totalFiles} file${totalFiles === 1 ? '' : 's'} in ${deltas.length} repo${deltas.length === 1 ? '' : 's'})\n\n` +
      `${repoBlocks.join('\n\n')}\n\n` +
      `<b>Commit &amp; push these changes?</b>`
    );
  }

  async sendCommitPrompt(chatId, ws, deltas) {
    const wsBranch = String(ws?.branch || '').trim();
    const defaultBranches = [...new Set(deltas.map((d) => wsBranch || d.branch || 'master'))].join(', ');
    const sent = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: this.formatChangedFilesSummary(ws, deltas),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: `✅ Yes (${defaultBranches})`, callback_data: `cmt:yes:${ws.id}` },
            { text: '🌿 Custom Branch', callback_data: `cmt:br:${ws.id}` }
          ],
          [
            { text: '➕ Add Fix', callback_data: `cmt:fix:${ws.id}` },
            { text: '❌ No (Discard Changes)', callback_data: `cmt:no:${ws.id}` }
          ]
        ]
      }
    });
    if (sent?.message_id) {
      this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
    }
    return sent;
  }

  // ── STEP 2: Commit? Yes / No / Custom-Branch ───────────────────────────────
  async handleCommitNo(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);
    await this.#clearLastFailedRetryButton(st, chatId);

    if (
      st.phase !== 'AWAITING_COMMIT_CHOICE' &&
      st.phase !== 'AWAITING_CUSTOM_BRANCH' &&
      st.phase !== 'AWAITING_FIX_PROMPT'
    ) {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    for (const repo of ws.repos || []) {
      if (st.baselineSnapshots?.[repo.name]) {
        await discardUncommittedTurnChanges(repo, st.baselineSnapshots[repo.name]).catch(() => {});
      }
    }

    if (st.activeTurn) {
      const discardedFiles = (st.pendingDeltas || []).flatMap((d) => d.changedFiles || []);
      this.#recordHistory(st, {
        id: st.activeTurn.id,
        createdAt: st.activeTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: st.activeTurn.prompt,
        user: st.activeTurn.user || 'User',
        files: discardedFiles.length > 0 ? discardedFiles : (st.activeTurn.files || []),
        outcome: 'DISCARDED_BEFORE_COMMIT'
      });
    }

    st.phase = st.runningJenkins ? st.runningJenkins.phase : 'IDLE';
    st.activeTurn = st.deployingTurn || null;
    st.deployingTurn = null;
    st.accumulatedCommits = [];
    st.baselineSnapshots = null;
    st.pendingDeltas = [];
    st.lastError = null;
    await this.configStore.saveState();

    if (st.messageQueue && st.messageQueue.length > 0) {
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'discarded' });
      return;
    }

    if (st.accumulatedCommits && st.accumulatedCommits.length > 0) {
      const allBatchCommits = [...st.accumulatedCommits];
      if (st.activeTurn) {
        st.activeTurn.commits = allBatchCommits;
      }

      const matchedTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `🗑 Discarded uncommitted changes in <b>${escapeHtml(wsLabel)}</b> (did not commit).\n\n` +
          `Proceeding to Jenkins deploy for committed previous message(s)…`
      });

      const stagingCmdRepos = this.resolveDeployedRepos(ws, st).filter((r) =>
        Boolean(r.stagingCommand && String(r.stagingCommand).trim())
      );

      if (matchedTargets.length === 0 && stagingCmdRepos.length === 0) {
        st.phase = 'AWAITING_OK_OR_REVERT';
        await this.configStore.saveState();
        await this.sendIsItOkayPrompt(
          chatId,
          ws,
          'ℹ️ No Jenkins job is mapped for the modified repository.'
        );
        return;
      }

      st.phase = 'AWAITING_JENKINS_CHOICE';
      await this.configStore.saveState();
      await this.sendRunJenkinsPrompt(chatId, ws, matchedTargets, { isAfterRevert: false });
      return;
    }

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: this.#withHashtagFooter(
        ws,
        `🗑 Discarded uncommitted changes in <b>${escapeHtml(wsLabel)}</b> (did not commit).\n\n` +
          `Ready for your next message!`
      ),
      replyMarkup: MAIN_REPLY_KEYBOARD
    });
  }

  async promptForAddFix(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (st.phase !== 'AWAITING_COMMIT_CHOICE') {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    st.phase = 'AWAITING_FIX_PROMPT';
    await this.configStore.saveState();

    const sent = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `➕ <b>Add Fix in ${escapeHtml(wsLabel)}</b>\n\n` +
        `Reply with what to fix or modify in the current process (your uncommitted changes are preserved):`,
      replyMarkup: {
        inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
      }
    });
    if (sent?.message_id) {
      this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
    }
  }

  async handleFixPromptSubmitted(chatId, ws, promptText, user = '') {
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (st.phase !== 'AWAITING_FIX_PROMPT') {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    await this.startAgentTurn(chatId, ws, promptText, { isAddFix: true, user });
  }

  async promptForCustomBranch(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (st.phase !== 'AWAITING_COMMIT_CHOICE') {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    st.phase = 'AWAITING_CUSTOM_BRANCH';
    await this.configStore.saveState();

    const sent = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `🌿 <b>Custom Branch for ${escapeHtml(wsLabel)}</b>\n\n` +
        `Reply with the branch name to commit &amp; push to (e.g. <code>feat/mobile-fix</code>):`,
      replyMarkup: {
        inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
      }
    });
    if (sent?.message_id) {
      this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
    }
  }

  async handleCustomBranchSubmitted(chatId, ws, branchInput) {
    const branchName = String(branchInput || '').trim();
    const isValid = await validateGitBranchName(branchName);
    if (!isValid) {
      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `❌ Invalid git branch name: <code>${escapeHtml(branchName)}</code>. Please reply with a valid branch name (no spaces or <code>..</code>):`,
        replyMarkup: {
          inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
      return;
    }

    await this.handleCommitYes(chatId, ws.id, branchName);
  }

  async handleCommitYes(
    chatId,
    wsId,
    customBranch = '',
    { autoApproved = false, fromAutoContinue = false } = {}
  ) {
    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);
    await this.#clearLastFailedRetryButton(st, chatId);

    if (
      st.phase !== 'AWAITING_COMMIT_CHOICE' &&
      st.phase !== 'AWAITING_CUSTOM_BRANCH' &&
      st.phase !== 'AWAITING_FIX_PROMPT'
    ) {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    const explicitCustomBranch = String(customBranch || '').trim();
    const configuredWsBranch = String(ws.branch || '').trim();
    const targetCommitBranch = explicitCustomBranch || configuredWsBranch;
    if (st.activeTurn && targetCommitBranch) {
      st.activeTurn.targetBranch = targetCommitBranch;
    }

    if (targetCommitBranch && isCustomNonDefaultBranch(targetCommitBranch)) {
      const changedRepoNames = new Set(
        (st.accumulatedCommits || []).map((c) => c?.repoName).filter(Boolean)
      );
      for (const repo of ws.repos || []) {
        const preDelta = await detectRepoChangesSinceSnapshot(repo, st.baselineSnapshots?.[repo.name]);
        if (preDelta.changedFiles.length > 0 || preDelta.headAdvanced) {
          changedRepoNames.add(repo.name);
        }
      }
      await syncWorkspaceComposerBranchRequirements(ws, {
        changedRepoNames,
        customBranch: targetCommitBranch
      });
    }

    const commitMessage = buildAutoCommitMessage(st.activeTurn?.prompt || 'workspace update');
    const commits = [];

    try {
      for (const repo of ws.repos || []) {
        const freshDelta = await detectRepoChangesSinceSnapshot(
          repo,
          st.baselineSnapshots?.[repo.name]
        );

        if (freshDelta.changedFiles.length > 0) {
          const rec = await commitAndPushRepoChanges(repo, freshDelta, commitMessage, {
            push: this.gitPush,
            customBranch: targetCommitBranch
          });
          if (rec) commits.push(rec);
        } else if (freshDelta.headAdvanced) {
          const recs = await collectAgentCommitsAndPush(repo, freshDelta, {
            push: this.gitPush,
            customBranch: targetCommitBranch
          });
          commits.push(...recs);
        }
      }
    } catch (gitErr) {
      if (gitErr.commitRecord) {
        commits.push(gitErr.commitRecord);
      } else if (Array.isArray(gitErr.commitRecords)) {
        commits.push(...gitErr.commitRecords);
      }
      if (st.activeTurn) {
        st.activeTurn.commits = commits;
      }
      st.autoContinue = false;
      st.lastError = gitErr.message;

      if (commits.length > 0) {
        st.phase = 'AWAITING_JENKINS_CHOICE';
        await this.configStore.saveState();
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `⚠️ <b>Local commit created, but git push failed</b>\n` +
            `<code>${escapeHtml(gitErr.message)}</code>`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: '🔄 Retry Git Push', callback_data: `cmt:repush:${ws.id}` },
                { text: '↩️ Revert Commit', callback_data: `ok:rev:${ws.id}` }
              ]
            ]
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        return;
      }

      st.phase = 'AWAITING_COMMIT_CHOICE';
      await this.configStore.saveState();
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `❌ <b>Git commit failed</b>\n<code>${escapeHtml(gitErr.message)}</code>`
      });
      await this.sendCommitPrompt(chatId, ws, st.pendingDeltas);
      return;
    }

    st.accumulatedCommits = [...(st.accumulatedCommits || []), ...commits];
    st.activeTurn.commits = [...st.accumulatedCommits];
    st.pendingDeltas = [];
    st.lastError = null;

    // Output last action explicitly via message text!
    const commitLines = commits.map(formatCommitSummaryLine);

    const hasPushed = commits.some((c) => c.pushed);
    const titlePrefix = autoApproved
      ? `⚡ <b>${fromAutoContinue ? 'Auto-continue' : 'Auto-approved'} — `
      : '✅ <b>';
    const title = hasPushed
      ? `${titlePrefix}Committed &amp; pushed${explicitCustomBranch ? ` to custom branch "${escapeHtml(explicitCustomBranch)}"` : ''}</b>\n\n`
      : `${titlePrefix}Committed locally${explicitCustomBranch ? ` to branch "${escapeHtml(explicitCustomBranch)}"` : ''} (no origin)</b>\n\n`;

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        title +
        `Message: <code>${escapeHtml(commitMessage)}</code>\n\n` +
        commitLines.join('\n')
    });

    if (st.messageQueue && st.messageQueue.length > 0) {
      if (st.activeTurn) {
        this.#recordHistory(st, {
          id: st.activeTurn.id,
          createdAt: st.activeTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: st.activeTurn.prompt,
          user: st.activeTurn.user || 'User',
          commits,
          files: st.activeTurn.files,
          attachments: st.activeTurn.attachments,
          outcome: 'CONFIRMED'
        });
      }
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'skipping_jenkins' });
      return;
    }

    const allBatchCommits = [...(st.accumulatedCommits || [])];
    if (st.activeTurn) {
      st.activeTurn.commits = allBatchCommits;
    }
    const matchedTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });
    const stagingReposWithCmd = this.resolveDeployedRepos(ws, st).filter((r) =>
      Boolean(r.stagingCommand && String(r.stagingCommand).trim())
    );

    const autoApproveActive = this.#isEffectiveAutoApproveEnabled(ws, st);
    if (matchedTargets.length === 0 && stagingReposWithCmd.length === 0) {
      st.autoContinue = false;
      st.autoContinueDisabledForTurn = false;
      if (autoApproveActive) {
        await this.#autoCompleteConfirmedTurn(chatId, ws, st);
        return;
      }
      st.phase = 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();
      await this.sendIsItOkayPrompt(
        chatId,
        ws,
        'ℹ️ No Jenkins job is mapped for the modified repository.'
      );
      return;
    }

    if (st.runningJenkins) {
      st.autoContinue = false;
      st.autoContinueDisabledForTurn = false;
      st.phase = 'AWAITING_JENKINS_CHOICE';
      await this.configStore.saveState();
      const isLocalCmd = this.isRunningLocalCommandState(st);
      const localPhrase = isLocalCmd
        ? this.formatLocalRepoCommandPhrase(this.getRunningLocalCommandRepoNames(st, ws))
        : '';
      const sentPendingJnk = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: isLocalCmd
          ? `⏳ <b>Previous ${escapeHtml(localPhrase)} is still running in background.</b>\n\nYour new commits are ready. You can run when ready:`
          : `⏳ <b>Previous Jenkins deployment is still running in background.</b>\n\nYour new commits were pushed. You can deploy when ready:`,
        replyMarkup: {
          inline_keyboard: this.#packInlineButtons([
            {
              text: isLocalCmd ? '🚀 Run Command' : '🚀 Run Jenkins Deploy',
              callback_data: `jnk:yes:${ws.id}`
            },
            {
              text: isLocalCmd ? '⏹ Skip Command' : '⏹ Skip Jenkins',
              callback_data: `jnk:no:${ws.id}`
            }
          ])
        }
      });
      if (sentPendingJnk?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sentPendingJnk.message_id);
      }
      return;
    }

    const shouldAutoRunJenkins = Boolean(autoApproveActive || st.autoContinue || fromAutoContinue);
    if (shouldAutoRunJenkins) {
      st.autoContinue = false;
      await this.configStore.saveState();
      await this.handleRunJenkinsChoice(chatId, ws.id, true, {
        isAfterRevert: false,
        mode: 'matched'
      });
      return;
    }

    st.phase = 'AWAITING_JENKINS_CHOICE';
    await this.configStore.saveState();
    await this.sendRunJenkinsPrompt(chatId, ws, matchedTargets, { isAfterRevert: false });
  }

  async handleRetryGitPush(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const st = this.configStore.getWorkspaceState(ws.id);
    const commits = st.activeTurn?.commits || [];

    try {
      for (const c of commits) {
        if (!c.pushed && this.gitPush && !c.noOrigin) {
          await pushRepoCommit(c);
        }
      }
      st.lastError = null;
      await this.configStore.saveState();

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `✅ Pushed pending commit(s) to <code>origin</code>.`
      });

      const matchedTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });
      const stagingReposWithCmd = this.resolveDeployedRepos(ws, st).filter((r) =>
        Boolean(r.stagingCommand && String(r.stagingCommand).trim())
      );

      if (matchedTargets.length > 0 || stagingReposWithCmd.length > 0) {
        st.phase = 'AWAITING_JENKINS_CHOICE';
        await this.configStore.saveState();
        await this.sendRunJenkinsPrompt(chatId, ws, matchedTargets, { isAfterRevert: false });
      } else {
        st.phase = 'AWAITING_OK_OR_REVERT';
        await this.configStore.saveState();
        await this.sendIsItOkayPrompt(chatId, ws);
      }
    } catch (err) {
      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `❌ <b>Git push still failed</b>\n<code>${escapeHtml(err.message)}</code>`,
        replyMarkup: {
          inline_keyboard: [
            [
              { text: '🔄 Retry Git Push', callback_data: `cmt:repush:${ws.id}` },
              { text: '↩️ Revert Commit', callback_data: `ok:rev:${ws.id}` }
            ]
          ]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
    }
  }

  async #autoCompleteConfirmedTurn(chatId, ws, st, { summaryHtml = '', outcome = 'CONFIRMED' } = {}) {
    const wsLabel = this.getWorkspaceLabel(ws);
    if (st.activeTurn) {
      this.#recordHistory(st, {
        id: st.activeTurn.id,
        createdAt: st.activeTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: st.activeTurn.prompt,
        user: st.activeTurn.user || 'User',
        commits: st.activeTurn.commits,
        builds: st.activeTurn.builds,
        files: st.activeTurn.files,
        attachments: st.activeTurn.attachments,
        outcome
      });
    }

    st.phase = 'IDLE';
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.baselineSnapshots = null;
    st.pendingDeltas = [];
    st.lastError = null;
    await this.configStore.saveState();

    const cleanSummary = String(summaryHtml || '').trim();
    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: this.#withHashtagFooter(
        ws,
        cleanSummary
          ? `${cleanSummary}\n\n✅ <b>Auto-approved &amp; completed in ${escapeHtml(wsLabel)}.</b> Ready for your next message!`
          : `✅ <b>Auto-approved &amp; completed in ${escapeHtml(wsLabel)}.</b>\n\nReady for your next message!`
      ),
      replyMarkup: MAIN_REPLY_KEYBOARD
    });

    if (st.messageQueue && st.messageQueue.length > 0) {
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
    }
  }

  resolveMatchedJenkinsTargets(ws, st, { isAfterRevert = false } = {}) {
    if (!ws || ws.ciProvider === 'none') return [];
    const mapCommitsWithLiveConfig = (records = []) =>
      records
        .flatMap((c) => {
          const liveRepo = (ws?.repos || []).find((r) => r.name === c.repoName);
          const deployEnabled = liveRepo ? Boolean(liveRepo.deployEnabled) : Boolean(c.deployEnabled);
          if (!deployEnabled) return [];
          const jobs = (Array.isArray(liveRepo?.jenkinsJobs) && liveRepo.jenkinsJobs.length > 0)
            ? liveRepo.jenkinsJobs
            : (liveRepo?.jenkinsJob ? [liveRepo.jenkinsJob] : (c.jenkinsJob ? [c.jenkinsJob] : []));
          const branch = c.branch || liveRepo?.branch || 'master';
          return jobs.map((jenkinsJob) => ({ jenkinsJob, branch }));
        })
        .filter((t) => Boolean(t?.jenkinsJob));

    if (!isAfterRevert) {
      const records = [
        ...(st.accumulatedCommits || []),
        ...(st.activeTurn?.commits || [])
      ];
      return this.dedupeJenkinsTargets(mapCommitsWithLiveConfig(records));
    }
    const directRev = this.dedupeJenkinsTargets(
      mapCommitsWithLiveConfig(st.activeTurn?.revertCommits || [])
    );
    if (directRev.length > 0) return directRev;
    return this.dedupeJenkinsTargets(st.activeTurn?.deployedTargets || []);
  }

  // ── STEP 3: Run Jenkins? Yes / No / All / Single Job ───────────────────────
  async sendRunJenkinsPrompt(chatId, ws, targets, { isAfterRevert = false } = {}) {
    await syncWorkspaceDeployBranches(ws);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);
    const sourceCommits = isAfterRevert
      ? st.activeTurn?.revertCommits || []
      : [...(st.accumulatedCommits || []), ...(st.activeTurn?.commits || [])];
    const allWsTargets = this.buildAllWorkspaceTargets(ws, sourceCommits);
    const hasProd = this.hasWorkspaceProdDeploy(ws);
    const envLabel = hasProd ? 'Staging Jenkins' : 'Jenkins';
    const prefix = isAfterRevert ? 'rjnk' : 'jnk';
    const keyboard = [];
    let bodyText = '';

    const deployedRepos = this.resolveDeployedRepos(ws, st, { isAfterRevert });
    const stagingCmdRepos = deployedRepos.filter((r) =>
      Boolean(r.stagingCommand && String(r.stagingCommand).trim())
    );

    if (targets.length > 0) {
      const jobsDesc = targets
        .map(
          (t) =>
            `• <code>${escapeHtml(t.jenkinsJob)}</code> (VERSION=<code>${escapeHtml(t.branch)}</code>)`
        )
        .join('\n');

      const heading = isAfterRevert
        ? `🚀 <b>Run ${envLabel} to deploy reverted commit(s)?</b>`
        : `🚀 <b>Run ${envLabel} deploy?</b>`;

      if (stagingCmdRepos.length > 0) {
        const cmdsDesc = stagingCmdRepos
          .map((r) => ` - <b>${escapeHtml(r.name)}</b>: <code>${escapeHtml(r.stagingCommand.trim())}</code>`)
          .join('\n');
        bodyText = `${heading}\n\n⚙️ <b>CLI Commands</b>\n${cmdsDesc}\n\n${jobsDesc}`;
      } else {
        bodyText = `${heading}\n\n${jobsDesc}`;
      }

      keyboard.push([
        { text: `🚀 Yes, Run ${envLabel}`, callback_data: `${prefix}:yes:${ws.id}` },
        { text: '⏭ No', callback_data: `${prefix}:no:${ws.id}` }
      ]);

      if (allWsTargets.length > targets.length) {
        keyboard.push([
          {
            text: `🚀 Run All ${allWsTargets.length} ${wsLabel} ${hasProd ? 'Staging ' : ''}Jobs`,
            callback_data: `${prefix}:all:${ws.id}`
          }
        ]);
      }
    } else if (stagingCmdRepos.length > 0) {
      const localPhrase = this.formatLocalRepoCommandPhrase(stagingCmdRepos.map((r) => r.name));
      const cmdsDesc = stagingCmdRepos
        .map((r) => `• <b>${escapeHtml(r.name)}</b>: <code>${escapeHtml(r.stagingCommand.trim())}</code>`)
        .join('\n');
      bodyText = isAfterRevert
        ? `⚙️ <b>Run ${escapeHtml(localPhrase)} after revert?</b>\n\n${cmdsDesc}`
        : `⚙️ <b>Run ${escapeHtml(localPhrase)}?</b>\n\n${cmdsDesc}`;
      keyboard.push([
        { text: '🚀 Yes, Run Command', callback_data: `${prefix}:yes:${ws.id}` },
        { text: '⏭ No', callback_data: `${prefix}:no:${ws.id}` }
      ]);
      if (allWsTargets.length > 0) {
        keyboard.push([
          {
            text: `🚀 Run Command & All ${allWsTargets.length} ${wsLabel} ${hasProd ? 'Staging ' : ''}Jobs`,
            callback_data: `${prefix}:all:${ws.id}`
          }
        ]);
        if (allWsTargets.length > 1) {
          keyboard.push(
            ...this.#packInlineButtons(
              allWsTargets.map((t, i) => ({
                text: `🚀 Cmd + ${shortJenkinsJobLabel(t.jenkinsJob)}`,
                callback_data: `${prefix}:one:${ws.id}:${i}`
              }))
            )
          );
        }
      }
    } else {
      return null;
    }

    const sent = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: bodyText,
      replyMarkup: { inline_keyboard: keyboard }
    });
    if (sent?.message_id) {
      this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
    }
    return sent;
  }

  async handleRunJenkinsChoice(
    chatId,
    wsId,
    shouldRun,
    { isAfterRevert = false, mode = 'matched', jobIndex = -1, editMessageId = null } = {}
  ) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    const sendOrUpdateJenkinsProgress = async (text) => {
      if (editMessageId) {
        const edited = await this.#editWorkspaceMessage(ws, {
          chatId,
          messageId: editMessageId,
          text
        }).catch(() => null);
        if (edited) {
          return { message_id: editMessageId };
        }
      }
      return this.#sendWorkspaceMessage(ws, {
        chatId,
        text
      });
    };

    if (!shouldRun) {
      if (isAfterRevert) {
        if (st.activeTurn) {
          this.#recordHistory(st, {
            id: st.activeTurn.id,
            createdAt: st.activeTurn.createdAt,
            finishedAt: this.nowProvider().toISOString(),
            prompt: st.activeTurn.prompt,
            user: st.activeTurn.user || 'User',
            commits: st.activeTurn.commits,
            revertCommits: st.activeTurn.revertCommits,
            outcome: 'REVERTED_NO_JENKINS'
          });
        }
        st.phase = 'IDLE';
        st.activeTurn = null;
        st.baselineSnapshots = null;
        st.pendingDeltas = [];
        st.lastError = null;
        await this.configStore.saveState();

        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: this.#withHashtagFooter(
            ws,
            `⏭ Skipped Jenkins after revert.\n\n` +
              `Bad commit remains reverted on <code>origin</code>.\n\n` +
              `<b>${escapeHtml(wsLabel)}</b> is ready for your next message!`
          ),
          replyMarkup: MAIN_REPLY_KEYBOARD
        });
        if (st.messageQueue && st.messageQueue.length > 0) {
          await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
        }
        return;
      }

      // If messages were queued while awaiting Jenkins choice and user skipped Jenkins, run next queued message immediately!
      if (st.messageQueue && st.messageQueue.length > 0) {
        if (st.activeTurn) {
          this.#recordHistory(st, {
            id: st.activeTurn.id,
            createdAt: st.activeTurn.createdAt,
            finishedAt: this.nowProvider().toISOString(),
            prompt: st.activeTurn.prompt,
            user: st.activeTurn.user || 'User',
            commits: st.activeTurn.commits,
            files: st.activeTurn.files,
            attachments: st.activeTurn.attachments,
            outcome: 'CONFIRMED'
          });
        }
        await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'skipping_jenkins' });
        return;
      }

      // Forward skip Jenkins -> still ask "Is it okay? Yes / Revert"
      st.phase = 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `⏭ Skipped Jenkins deploy for <b>${escapeHtml(wsLabel)}</b>.`
      });
      await this.sendIsItOkayPrompt(chatId, ws);
      return;
    }

    // Resolve target job(s) to trigger
    await syncWorkspaceDeployBranches(ws);
    const sourceCommits = isAfterRevert
      ? st.activeTurn?.revertCommits || []
      : [...(st.accumulatedCommits || []), ...(st.activeTurn?.commits || [])];
    const allWsTargets = this.buildAllWorkspaceTargets(ws, sourceCommits);

    let deployTargets = [];
    if (mode === 'all') {
      deployTargets = allWsTargets;
    } else if (mode === 'single' && jobIndex >= 0 && jobIndex < allWsTargets.length) {
      deployTargets = [allWsTargets[jobIndex]];
    } else {
      deployTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert });
    }

    if (deployTargets.length === 0) {
      const stagingCmdRepos = this.resolveDeployedRepos(ws, st, { isAfterRevert }).filter((r) =>
        Boolean(r.stagingCommand && String(r.stagingCommand).trim())
      );
      if (stagingCmdRepos.length > 0) {
        const repoNames = stagingCmdRepos.map((r) => r.name);
        const localPhrase = this.formatLocalRepoCommandPhrase(repoNames);
        st.phase = isAfterRevert ? 'RUNNING_REVERT_JENKINS' : 'RUNNING_JENKINS';
        st.runningJenkins = {
          type: isAfterRevert ? 'revert' : 'staging',
          phase: st.phase,
          deployTargets: [],
          isLocalCommandOnly: true,
          currentStep: 'local_command',
          commandRepoNames: repoNames,
          isAfterRevert,
          progressMsgId: null,
          chatId,
          startedAt: this.nowProvider().toISOString()
        };
        st.lastError = null;
        if (st.activeTurn) {
          st.activeTurn.lastFailedCliCommand = null;
        }
        await this.configStore.saveState();

        const progressMsg = await sendOrUpdateJenkinsProgress(
          this.#formatCliCommandsInitialHtml(wsLabel, stagingCmdRepos, 'stagingCommand')
        );

        if (st.runningJenkins) {
          st.runningJenkins.progressMsgId = progressMsg?.message_id || null;
        }

        this.#trackAsync(
          this.#executeStagingCliOnly(
            chatId,
            ws,
            st,
            stagingCmdRepos,
            isAfterRevert,
            progressMsg?.message_id
          ).catch(async (err) => {
            st.runningJenkins = null;
            if (!this.#isParallelTurnActive(ws.id, st)) {
              st.phase = isAfterRevert ? 'AWAITING_REVERT_JENKINS_CHOICE' : 'AWAITING_OK_OR_REVERT';
            }
            st.lastError = err.message;
            await this.configStore.saveState();
            await this.#sendWorkspaceMessage(ws, {
              chatId,
              text: `❌ Error running ${escapeHtml(localPhrase)}: ${escapeHtml(err.message)}`
            });
          })
        );
        if (!isAfterRevert && !this.#isParallelTurnActive(ws.id, st) && st.messageQueue && st.messageQueue.length > 0) {
          await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'parallel_jenkins' });
        }
        return;
      }

      if (!isAfterRevert && this.#isEffectiveAutoApproveEnabled(ws, st)) {
        await this.#autoCompleteConfirmedTurn(chatId, ws, st);
        return;
      }
      st.phase = isAfterRevert ? 'IDLE' : 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();
      if (!isAfterRevert) {
        await this.sendIsItOkayPrompt(
          chatId,
          ws,
          'ℹ️ No Jenkins job is mapped for the modified repository.'
        );
      }
      return;
    }

    if (st.activeTurn && !isAfterRevert) {
      st.activeTurn.deployedTargets = deployTargets;
    }

    const preJenkinsCmdRepos = this.resolveDeployedRepos(ws, st, {
      isAfterRevert,
      mode: 'matched'
    }).filter((r) => Boolean(r.stagingCommand && String(r.stagingCommand).trim()));

    const jenkinsRunId = `jnk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    st.phase = isAfterRevert ? 'RUNNING_REVERT_JENKINS' : 'RUNNING_JENKINS';
    st.runningJenkins = {
      runId: jenkinsRunId,
      type: isAfterRevert ? 'revert' : 'staging',
      phase: st.phase,
      deployTargets,
      isLocalCommandOnly: false,
      currentStep: preJenkinsCmdRepos.length > 0 ? 'local_command' : 'jenkins',
      commandRepoNames: preJenkinsCmdRepos.map((r) => r.name),
      isAfterRevert,
      progressMsgId: null,
      chatId,
      startedAt: this.nowProvider().toISOString()
    };
    st.lastError = null;
    if (st.activeTurn) {
      st.activeTurn.lastFailedCliCommand = null;
    }
    await this.configStore.saveState();

    const isMulti = deployTargets.length > 1;
    const jobNames = deployTargets.map((d) => `${d.jenkinsJob} (${d.branch})`).join(', ');
    const progressMsg = await sendOrUpdateJenkinsProgress(
      preJenkinsCmdRepos.length > 0
        ? this.#formatCliCommandsInitialHtml(wsLabel, preJenkinsCmdRepos, 'stagingCommand')
        : `🚀 <b>Triggered ${isMulti ? `${deployTargets.length} ` : ''}Jenkins deploy${isMulti ? 's in parallel' : ''}…</b>\n\n` +
          `<b>${escapeHtml(wsLabel)}</b>\n\n` +
          `<code>${escapeHtml(jobNames)}</code>`
    );

    if (st.runningJenkins && st.runningJenkins.runId === jenkinsRunId) {
      st.runningJenkins.progressMsgId = progressMsg?.message_id || null;
    }

    this.#trackAsync(
      this.#executeJenkinsBuilds(
        chatId,
        ws,
        st,
        deployTargets,
        isAfterRevert,
        progressMsg?.message_id,
        jenkinsRunId
      ).catch(async (err) => {
        if (st.runningJenkins?.runId && st.runningJenkins.runId !== jenkinsRunId) {
          return;
        }
        st.runningJenkins = null;
        if (!this.#isParallelTurnActive(ws.id, st)) {
          st.phase = isAfterRevert ? 'AWAITING_REVERT_JENKINS_CHOICE' : 'AWAITING_OK_OR_REVERT';
        }
        st.lastError = err.message;
        await this.configStore.saveState();
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `❌ Jenkins unexpected error: ${escapeHtml(err.message)}`
        });
      })
    );

    if (!isAfterRevert && !this.#isParallelTurnActive(ws.id, st) && st.messageQueue && st.messageQueue.length > 0) {
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'parallel_jenkins' });
    }
  }

  #claimLatestJenkinsJobToken(jobName) {
    const key = String(jobName || '').trim();
    const token = ++this.jenkinsJobSequence;
    if (key) {
      this.latestJenkinsJobTokenByJob.set(key, token);
    }
    return token;
  }

  #isLatestJenkinsJobToken(jobName, token) {
    const key = String(jobName || '').trim();
    if (!key) return true;
    return this.latestJenkinsJobTokenByJob.get(key) === token;
  }

  #extractSupersededBuildNumber(res, error = null) {
    const result = String(res?.result || '').toUpperCase();
    const combined = [res?.consoleText, res?.consoleTail, error?.message].filter(Boolean).join('\n');
    if (result === 'NOT_BUILT' || result === 'ABORTED' || /superseded|queue item.*cancelled/i.test(combined)) {
      const match =
        combined.match(/Superseded by(?: build)?\s*#?(\d+)/i) ||
        combined.match(/because build\s*#?(\d+)\s+started/i);
      if (match) {
        return Number(match[1]);
      }
    }
    return null;
  }

  #isSupersededStopResult(res, error = null, jobName = '', token = null) {
    if (token !== null && !this.#isLatestJenkinsJobToken(jobName, token)) {
      return true;
    }
    const result = String(res?.result || '').toUpperCase();
    if (result !== 'NOT_BUILT' && result !== 'ABORTED') {
      return false;
    }
    const combined = `${res?.consoleText || ''}\n${res?.consoleTail || ''}\n${error?.message || ''}`;
    return /superseded by|because build\s*#?\d+\s+started|queue item.*cancelled/i.test(combined);
  }

  async #runSingleTargetJenkinsBuild({
    jenkins,
    ws,
    st,
    target,
    jobStatusMap,
    updateProgressMessage,
    wsLabel,
    logPrefix = 'Build',
    jenkinsRunId = ''
  }) {
    const jobToken = this.#claimLatestJenkinsJobToken(target.jenkinsJob);
    const isRunActive = () =>
      (!jenkinsRunId || !st?.runningJenkins?.runId || st.runningJenkins.runId === jenkinsRunId) &&
      this.#isLatestJenkinsJobToken(target.jenkinsJob, jobToken);

    const handleUpdate = (upd) => {
      const updText = upd.message || upd.status || 'running';
      if (logPrefix === 'Build') {
        this.log('jenkins', `Build update: ${target.jenkinsJob} (${updText})`, wsLabel);
      }
      this.#recordJenkinsTrackUpdate(st, target, upd, jenkinsRunId);
      if (isRunActive()) {
        jobStatusMap.set(target.jenkinsJob, updText);
        updateProgressMessage();
      }
    };

    try {
      this.log(
        'jenkins',
        `${logPrefix} triggered for ${target.jenkinsJob} (branch: ${target.branch})`,
        wsLabel
      );
      if (logPrefix === 'Build') {
        this.log('stage', `Jenkins CI Deploying: ${target.jenkinsJob}`);
      }

      let res = await jenkins.triggerAndWaitForBuild({
        jobName: target.jenkinsJob,
        branch: target.branch,
        onUpdate: handleUpdate
      });

      // If this build stopped because Jenkins triggered a newer external/webhook build (Superseded by #N),
      // follow the latest build up to 3 hops instead of falsely reporting the aborted run as an error.
      for (let hop = 0; hop < 3; hop++) {
        if (!this.#isLatestJenkinsJobToken(target.jenkinsJob, jobToken)) {
          break;
        }
        const supersededNum = this.#extractSupersededBuildNumber(res);
        if (!supersededNum || typeof jenkins?.waitForTrackedBuild !== 'function') {
          break;
        }
        this.log(
          'jenkins',
          `${logPrefix} ${target.jenkinsJob}${res.buildNumber ? ` #${res.buildNumber}` : ''} was superseded by #${supersededNum}; tracking latest build`,
          wsLabel
        );
        if (isRunActive()) {
          jobStatusMap.set(target.jenkinsJob, `tracking #${supersededNum}…`);
          updateProgressMessage(true);
        }
        res = await jenkins.waitForTrackedBuild({
          jobName: target.jenkinsJob,
          branch: target.branch,
          buildNumber: supersededNum,
          onUpdate: handleUpdate
        });
      }

      if (!this.#isLatestJenkinsJobToken(target.jenkinsJob, jobToken)) {
        this.log(
          'jenkins',
          `Ignoring completed/stopped ${target.jenkinsJob}${res?.buildNumber ? ` #${res.buildNumber}` : ''} (${res?.result || 'SUPERSEDED'}) because a newer build is tracked`,
          wsLabel
        );
        return { target, res: { ...res, superseded: true }, error: null, superseded: true };
      }

      if (logPrefix === 'Build') {
        this.log('jenkins', `Build ${target.jenkinsJob} completed with status: ${res.result}`, wsLabel);
        this.log('stage', res.result === 'SUCCESS' ? 'CI/CD Build Succeeded' : 'CI/CD Build Failed');
      }
      if (isRunActive()) {
        jobStatusMap.set(target.jenkinsJob, res.result);
        updateProgressMessage();
      }

      return { target, res, error: null, superseded: false };
    } catch (err) {
      if (
        !this.#isLatestJenkinsJobToken(target.jenkinsJob, jobToken) ||
        this.#isSupersededStopResult(null, err, target.jenkinsJob, jobToken)
      ) {
        this.log(
          'jenkins',
          `Ignoring error on superseded ${target.jenkinsJob}: ${err.message}`,
          wsLabel
        );
        return {
          target,
          res: {
            jobName: target.jenkinsJob,
            branch: target.branch,
            buildNumber: null,
            buildUrl: '',
            result: 'ABORTED',
            superseded: true,
            consoleTail: err.message
          },
          error: err,
          superseded: true
        };
      }

      this.log('jenkins', `${logPrefix} ${target.jenkinsJob} failed with error: ${err.message}`, wsLabel);
      if (isRunActive()) {
        jobStatusMap.set(target.jenkinsJob, 'ERROR');
        updateProgressMessage();
      }

      return {
        target,
        res: {
          jobName: target.jenkinsJob,
          branch: target.branch,
          buildNumber: null,
          buildUrl: '',
          result: 'ERROR',
          consoleTail: err.message
        },
        error: err,
        superseded: false
      };
    }
  }

  #collectFailedBuildDetails(buildResults = []) {
    const results = [];
    const failedBuilds = [];
    let supersededCount = 0;

    for (const { target, res, error, superseded } of buildResults) {
      const isSuperseded = Boolean(superseded || res?.superseded);
      if (isSuperseded) {
        supersededCount += 1;
      }
      results.push(res);
      if (!isSuperseded && res.result !== 'SUCCESS' && res.result !== 'TRIGGERED') {
        const fallbackMsg = error?.message || `Jenkins ended with status ${res.result}`;
        const shortLog = res.consoleTail || fallbackMsg;
        const fullLog = res.consoleText || res.consoleTail || fallbackMsg;
        failedBuilds.push({
          jobName: target.jenkinsJob,
          branch: target.branch,
          buildNumber: res.buildNumber,
          buildUrl: res.buildUrl,
          result: res.result || 'ERROR',
          errorLog: shortLog,
          fullErrorLog: fullLog
        });
      }
    }

    let failedBuild = null;
    if (failedBuilds.length > 0) {
      failedBuild = failedBuilds[0];
      if (failedBuilds.length > 1) {
        const extraSummary = failedBuilds
          .slice(1)
          .map((f) => `• ${f.jobName} (#${f.buildNumber || '?'}) ${f.result}`)
          .join('\n');
        failedBuild.errorLog = `${failedBuild.errorLog}\n\nAdditionally failed:\n${extraSummary}`;
        failedBuild.fullErrorLog = failedBuilds
          .map(
            (f) =>
              `=== Job: ${f.jobName}${f.buildNumber ? ` #${f.buildNumber}` : ''} (${f.result}) ===\n${f.fullErrorLog}`
          )
          .join('\n\n');
      }
    }

    return {
      results,
      failedBuild,
      allSuperseded: buildResults.length > 0 && supersededCount === buildResults.length
    };
  }

  async #executeJenkinsBuilds(
    chatId,
    ws,
    st,
    deployTargets,
    isAfterRevert,
    progressMsgId,
    jenkinsRunId = ''
  ) {
    const wsLabel = this.getWorkspaceLabel(ws);

    // ── STEP 1: Execute staging CLI commands BEFORE Jenkins builds ───────────
    // Repository CLI commands (e.g. syncing .env / config files from a local no-origin repo)
    // must finish before Jenkins jobs start and report in a separate CLI Commands message.
    const deployedRepos = this.resolveDeployedRepos(ws, st, { isAfterRevert, mode: 'matched' });
    const stagingCmdRepos = deployedRepos.filter((r) =>
      Boolean(r.stagingCommand && String(r.stagingCommand).trim())
    );
    const { executedCmds, failedCmd } = await this.#runCliCommandsStage({
      chatId,
      ws,
      st,
      cmdRepos: stagingCmdRepos,
      env: 'staging',
      cmdField: 'stagingCommand',
      cliMsgId: stagingCmdRepos.length > 0 ? progressMsgId : null,
      wsLabel
    });

    if (failedCmd) {
      st.runningJenkins = null;
      st.lastError = failedCmd.output || failedCmd.error;
      const targetTurnOnFail = st.deployingTurn || st.activeTurn;
      if (targetTurnOnFail) {
        targetTurnOnFail.lastFailedCliCommand = { ...failedCmd, env: 'staging', isAfterRevert };
      }
      await this.configStore.saveState();

      const fullErrorOutput = String(failedCmd.output || failedCmd.error || 'Command failed.').trim();
      const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

      if (isParallelAgentActive) {
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `❌ <b>CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
            `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
            `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>\n\n` +
            `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
        });
        return;
      }

      st.phase = isAfterRevert ? 'AWAITING_REVERT_JENKINS_CHOICE' : 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();
      const prefix = isAfterRevert ? 'rjnk' : 'jnk';

      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `❌ <b>CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
          `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
          `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>`,
        replyMarkup: {
          inline_keyboard: [
            [
              { text: '🔄 Retry Deploy', callback_data: `${prefix}:yes:${ws.id}` },
              { text: '⏹ Finish Without Deploy', callback_data: `${prefix}:no:${ws.id}` }
            ]
          ]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
      return;
    }

    // ── STEP 2: Trigger & wait for Jenkins builds ────────────────────────────
    if (st.runningJenkins) {
      st.runningJenkins.currentStep = 'jenkins';
    }
    let activeJenkinsMsgId = progressMsgId;
    if (stagingCmdRepos.length > 0 && chatId) {
      const isMulti = deployTargets.length > 1;
      const jobNames = deployTargets.map((d) => `${d.jenkinsJob} (${d.branch})`).join(', ');
      const jenkinsProgressMsg = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `🚀 <b>Triggered ${isMulti ? `${deployTargets.length} ` : ''}Jenkins deploy${isMulti ? 's in parallel' : ''}…</b>\n\n` +
          `<b>${escapeHtml(wsLabel)}</b>\n\n` +
          `<code>${escapeHtml(jobNames)}</code>`
      }).catch(() => null);
      activeJenkinsMsgId = jenkinsProgressMsg?.message_id || null;
      if (st.runningJenkins && (!jenkinsRunId || st.runningJenkins.runId === jenkinsRunId)) {
        st.runningJenkins.progressMsgId = activeJenkinsMsgId;
        await this.configStore.saveState().catch(() => {});
      }
    }
    const jenkins = this.jenkinsFactory(this.configStore.config.jenkins);

    const jobStatusMap = new Map();
    for (const target of deployTargets) {
      jobStatusMap.set(target.jenkinsJob, 'triggered');
    }

    let lastEditMs = 0;
    const updateProgressMessage = (force = false) => {
      const nowMs = Date.now();
      if (!activeJenkinsMsgId || (!force && nowMs - lastEditMs <= 3000)) return;
      lastEditMs = nowMs;
      const statusLines = deployTargets.map((t) => {
        const status = jobStatusMap.get(t.jenkinsJob) || 'running…';
        return deployTargets.length > 1
          ? `• ${shortJenkinsJobLabel(t.jenkinsJob)}: ${status}`
          : status;
      });
      this.#editWorkspaceMessage(ws, {
        chatId,
        messageId: activeJenkinsMsgId,
        text:
          `🚀 <b>Jenkins running…</b>\n\n` +
          `<b>${escapeHtml(wsLabel)}</b>\n\n` +
          `<code>${escapeHtml(statusLines.join('\n'))}</code>`
      }).catch(() => {});
    };

    const buildPromises = deployTargets.map((target) =>
      this.#runSingleTargetJenkinsBuild({
        jenkins,
        ws,
        st,
        target,
        jobStatusMap,
        updateProgressMessage,
        wsLabel,
        logPrefix: 'Build',
        jenkinsRunId
      })
    );

    const buildResults = await Promise.all(buildPromises);
    await this.#finalizeStagingJenkinsOutcome({
      chatId,
      ws,
      st,
      buildResults,
      executedCmds,
      isAfterRevert,
      jenkinsRunId
    });
  }

  #recordJenkinsTrackUpdate(st, target, upd, jenkinsRunId = '') {
    if (!st?.runningJenkins || !target?.jenkinsJob || !upd || typeof upd !== 'object') return;
    if (jenkinsRunId && st.runningJenkins.runId && st.runningJenkins.runId !== jenkinsRunId) return;
    if (!st.runningJenkins.trackedBuilds || typeof st.runningJenkins.trackedBuilds !== 'object') {
      st.runningJenkins.trackedBuilds = {};
    }
    const prev = st.runningJenkins.trackedBuilds[target.jenkinsJob] || {};
    const nextQueueUrl = upd.queueUrl || prev.queueUrl || '';
    const nextBuildUrl = upd.buildUrl || prev.buildUrl || '';
    const nextBuildNumber = upd.buildNumber ?? prev.buildNumber ?? null;
    const changed =
      nextQueueUrl !== (prev.queueUrl || '') ||
      nextBuildUrl !== (prev.buildUrl || '') ||
      nextBuildNumber !== (prev.buildNumber ?? null);

    st.runningJenkins.trackedBuilds[target.jenkinsJob] = {
      jobName: target.jenkinsJob,
      branch: target.branch,
      queueUrl: nextQueueUrl,
      buildUrl: nextBuildUrl,
      buildNumber: nextBuildNumber,
      status: upd.status || prev.status || ''
    };

    if (changed) {
      this.configStore.saveState().catch(() => {});
    }
  }

  async #finalizeStagingJenkinsOutcome({
    chatId,
    ws,
    st,
    buildResults,
    executedCmds = [],
    isAfterRevert = false,
    deferQueueExecution = false,
    recoveryNoticeHtml = '',
    jenkinsRunId = ''
  }) {
    const wsLabel = this.getWorkspaceLabel(ws);
    const { results, failedBuild, allSuperseded } = this.#collectFailedBuildDetails(buildResults);

    if (allSuperseded) {
      if (jenkinsRunId && st.runningJenkins?.runId === jenkinsRunId) {
        st.runningJenkins = null;
        await this.configStore.saveState();
      }
      this.log(
        'jenkins',
        `Superseded staging Jenkins build(s) ignored cleanly in workspace "${wsLabel}"; focusing on latest run`,
        wsLabel
      );
      return;
    }

    const isStaleRun = Boolean(
      jenkinsRunId && st.runningJenkins?.runId && st.runningJenkins.runId !== jenkinsRunId
    );
    const targetTurn = isStaleRun ? st.deployingTurn || st.activeTurn : st.deployingTurn || st.activeTurn;
    if (targetTurn) {
      if (isAfterRevert) {
        targetTurn.rollbackBuilds = results;
      } else {
        targetTurn.builds = results;
      }
    }

    // ── Jenkins FAILED -> Output Error Log! ──────────────────────────────────
    if (failedBuild) {
      if (!jenkinsRunId || !st.runningJenkins?.runId || st.runningJenkins.runId === jenkinsRunId) {
        st.runningJenkins = null;
      }
      const logSnippet = truncateText(failedBuild.errorLog || 'No console output available.', 2600);

      if (targetTurn) {
        targetTurn.lastFailedJob = failedBuild.jobName;
        targetTurn.lastFailedBuildNumber = failedBuild.buildNumber;
        targetTurn.lastFailedBuild = failedBuild;
      }
      st.lastError = failedBuild.errorLog;
      st.lastFullError = failedBuild.fullErrorLog || failedBuild.errorLog;
      await this.configStore.saveState();

      const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

      if (isParallelAgentActive) {
        if (chatId) {
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `❌ <b>Jenkins Build Failed</b> <code>${escapeHtml(failedBuild.jobName)}${failedBuild.buildNumber ? ` #${failedBuild.buildNumber}` : ''}</code> (${escapeHtml(failedBuild.result)})\n\n` +
              `<b>Error Log</b>\n<pre>${escapeHtml(logSnippet)}</pre>\n\n` +
              `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
          });
        }
        return;
      }

      if (isAfterRevert) {
        st.phase = 'AWAITING_REVERT_JENKINS_CHOICE';
        await this.configStore.saveState();

        if (chatId) {
          const sent = await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              (recoveryNoticeHtml ? `${recoveryNoticeHtml}\n\n` : '') +
              `❌ <b>Rollback Jenkins Build Failed</b> <code>${escapeHtml(failedBuild.jobName)}${failedBuild.buildNumber ? ` #${failedBuild.buildNumber}` : ''}</code> (${escapeHtml(failedBuild.result)})\n\n` +
              `<b>Error Log</b>\n<pre>${escapeHtml(logSnippet)}</pre>`,
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: '🔄 Retry Jenkins', callback_data: `rjnk:yes:${ws.id}` },
                  { text: '⏹ Finish Without Jenkins', callback_data: `rjnk:no:${ws.id}` }
                ]
              ]
            }
          });
          if (sent?.message_id) {
            this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
          }
        }
        return;
      }

      st.phase = 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();

      if (chatId) {
        if (recoveryNoticeHtml) {
          await this.#sendWorkspaceMessage(ws, { chatId, text: recoveryNoticeHtml }).catch(() => {});
        }
        await this.sendJenkinsFailurePrompt(chatId, ws, failedBuild);
      }
      return;
    }

    // ── Jenkins SUCCEEDED! ───────────────────────────────────────────────────
    st.runningJenkins = null;
    const jenkinsSummary = results
      .map(
        (r) =>
          `• <code>${escapeHtml(r.jobName)}${r.buildNumber ? ` #${r.buildNumber}` : ''}</code>: <b>${escapeHtml(r.result)}</b>`
      )
      .join('\n');

    let buildSummary = jenkinsSummary;
    if (executedCmds.length > 0) {
      const cmdBlock = this.formatExecutedCliCommandsHtml(executedCmds);
      buildSummary = jenkinsSummary ? `${cmdBlock}\n\n${jenkinsSummary}` : cmdBlock;
    }

    const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

    if (isAfterRevert) {
      if (targetTurn) {
        this.#recordHistory(st, {
          id: targetTurn.id,
          createdAt: targetTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: targetTurn.prompt,
          user: targetTurn.user || 'User',
          commits: targetTurn.commits,
          revertCommits: targetTurn.revertCommits,
          builds: targetTurn.builds,
          rollbackBuilds: results,
          outcome: 'REVERTED_AND_REDEPLOYED'
        });
      }
      st.deployingTurn = null;
      if (!isParallelAgentActive) {
        st.phase = 'IDLE';
        st.activeTurn = null;
        st.accumulatedCommits = [];
        st.baselineSnapshots = null;
        st.pendingDeltas = [];
        st.lastError = null;
      }
      await this.configStore.saveState();

      if (chatId) {
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            (recoveryNoticeHtml ? `${recoveryNoticeHtml}\n\n` : '') +
            `✅ <b>Rollback Jenkins Deploy Succeeded!</b>\n\n${buildSummary}\n\n` +
            (isParallelAgentActive
              ? `🤖 <i>Antigravity agent is still running in parallel with your next request…</i>`
              : `<b>${escapeHtml(wsLabel)}</b> is restored and ready for your next message!`),
          replyMarkup: isParallelAgentActive ? undefined : MAIN_REPLY_KEYBOARD
        });
      }

      if (!deferQueueExecution && !isParallelAgentActive && chatId && st.messageQueue && st.messageQueue.length > 0) {
        await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
      }
      return;
    }

    if (isParallelAgentActive) {
      if (targetTurn && targetTurn !== st.activeTurn) {
        this.#removeDeployedCommitsFromAccumulated(st, targetTurn);
        this.#recordHistory(st, {
          id: targetTurn.id,
          createdAt: targetTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: targetTurn.prompt,
          user: targetTurn.user || 'User',
          commits: targetTurn.commits,
          builds: results,
          outcome: 'DEPLOYED_IN_PARALLEL'
        });
        st.deployingTurn = null;
      }
      await this.configStore.saveState();

      await this.configStore.reloadConfigIfChanged().catch(() => {});
      const parallelLiveWs = this.getWorkspace(ws.id) || ws;
      const hasProd = this.hasWorkspaceProdDeploy(parallelLiveWs);
      const deployHeading = hasProd
        ? '✅ <b>Staging Jenkins Deploy Succeeded!</b>'
        : '✅ <b>Jenkins Deploy Succeeded!</b>';
      const liveLinkTitle = hasProd ? '🌐 Staging URL' : '🌐 Live';
      const stagingUrl = this.resolveWorkspaceStagingLiveUrl(parallelLiveWs, st, targetTurn);
      const liveLinkBlock = this.formatTelegramLinkSection(liveLinkTitle, stagingUrl);
      const liveLinkLine = liveLinkBlock ? `\n\n${liveLinkBlock}` : '';

      if (chatId) {
        await this.#sendWorkspaceMessage(parallelLiveWs, {
          chatId,
          text:
            `${deployHeading}\n\n${buildSummary}${liveLinkLine}\n\n` +
            `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
        });
      }
      return;
    }

    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const liveWs = this.getWorkspace(ws.id) || ws;
    const hasProd = this.hasWorkspaceProdDeploy(liveWs);
    const deployHeading = hasProd
      ? '✅ <b>Staging Jenkins Deploy Succeeded!</b>'
      : '✅ <b>Jenkins Deploy Succeeded!</b>';
    const liveLinkTitle = hasProd ? '🌐 Staging URL' : '🌐 Live';
    const stagingUrl = this.resolveWorkspaceStagingLiveUrl(liveWs, st, targetTurn);
    const liveLinkBlock = this.formatTelegramLinkSection(liveLinkTitle, stagingUrl);
    const liveLinkLine = liveLinkBlock ? `\n\n${liveLinkBlock}` : '';

    const skipProdForBranch = hasProd && this.isProductionDeploySkippedByBranch(liveWs, st);
    const skipProdNote = skipProdForBranch
      ? `\n\n⏭ <i>Production deploy skipped (custom branch: <code>${escapeHtml(
          this.getCustomNonProdBranchLabel(liveWs, st)
        )}</code>).</i>`
      : '';

    const headingBlock = recoveryNoticeHtml ? `${recoveryNoticeHtml}\n\n${deployHeading}` : deployHeading;

    if ((!hasProd || skipProdForBranch) && st.messageQueue && st.messageQueue.length > 0) {
      if (targetTurn) {
        this.#removeDeployedCommitsFromAccumulated(st, targetTurn);
        this.#recordHistory(st, {
          id: targetTurn.id,
          createdAt: targetTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: targetTurn.prompt,
          user: targetTurn.user || 'User',
          commits: targetTurn.commits,
          builds: results,
          outcome: 'DEPLOYED_IN_PARALLEL'
        });
      }
      st.deployingTurn = null;
      st.activeTurn = null;
      st.accumulatedCommits = [];
      st.lastError = null;
      st.phase = 'IDLE';
      await this.configStore.saveState();

      if (chatId) {
        await this.#sendWorkspaceMessage(liveWs, {
          chatId,
          text: `${headingBlock}\n\n${buildSummary}${liveLinkLine}${skipProdNote}`
        });
        if (!deferQueueExecution) {
          await this.#executeNextQueuedMessage(chatId, liveWs, st, { reason: 'confirmed' });
        }
      }
      return;
    }

    st.phase = 'AWAITING_OK_OR_REVERT';
    st.lastError = null;
    await this.configStore.saveState();

    if (!chatId) return;

    if (this.#isEffectiveAutoApproveEnabled(liveWs, st)) {
      if (hasProd && !skipProdForBranch) {
        await this.#sendWorkspaceMessage(liveWs, {
          chatId,
          text: `${headingBlock}\n\n${buildSummary}${liveLinkLine}`
        });
        await this.handleOkDeployProd(chatId, liveWs.id);
        return;
      }
      await this.#autoCompleteConfirmedTurn(chatId, liveWs, st, {
        summaryHtml: `${headingBlock}\n\n${buildSummary}${liveLinkLine}${skipProdNote}`
      });
      return;
    }

    await this.sendIsItOkayPrompt(
      chatId,
      liveWs,
      `${headingBlock}\n\n${buildSummary}${liveLinkLine}`
    );
  }

  async #executeStagingCliOnly(chatId, ws, st, stagingCmdRepos, isAfterRevert, progressMsgId) {
    const wsLabel = this.getWorkspaceLabel(ws);
    const repoNames = stagingCmdRepos.map((r) => r.name);
    const localPhrase = this.formatLocalRepoCommandPhrase(repoNames);
    const capLocalPhrase = localPhrase.charAt(0).toUpperCase() + localPhrase.slice(1);
    const { executedCmds, failedCmd } = await this.#runCliCommandsStage({
      chatId,
      ws,
      st,
      cmdRepos: stagingCmdRepos,
      env: 'staging',
      cmdField: 'stagingCommand',
      cliMsgId: progressMsgId,
      wsLabel
    });

    st.runningJenkins = null;

    if (failedCmd) {
      st.lastError = failedCmd.output || failedCmd.error;
      const targetTurnOnFail = st.deployingTurn || st.activeTurn;
      if (targetTurnOnFail) {
        targetTurnOnFail.lastFailedCliCommand = { ...failedCmd, env: 'staging', isAfterRevert };
      }
      await this.configStore.saveState();

      const fullErrorOutput = String(failedCmd.output || failedCmd.error || 'Command failed.').trim();
      const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

      if (isParallelAgentActive) {
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `❌ <b>CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
            `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
            `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>\n\n` +
            `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
        });
        return;
      }

      st.phase = isAfterRevert ? 'AWAITING_REVERT_JENKINS_CHOICE' : 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();

      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `❌ <b>CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
          `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
          `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>`,
        replyMarkup: {
          inline_keyboard: [
            [
              { text: '🔄 Retry Command', callback_data: `jnk:yes:${ws.id}` },
              { text: '⏹ Finish Without Deploy', callback_data: `jnk:no:${ws.id}` }
            ]
          ]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
      return;
    }

    const targetTurn = st.deployingTurn || st.activeTurn;
    if (targetTurn) {
      targetTurn.lastFailedCliCommand = null;
    }
    const cmdSummary = this.formatExecutedCliCommandsHtml(executedCmds);
    const doneHeading = `✅ <b>${escapeHtml(capLocalPhrase)} finished!</b>`;

    const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

    if (isAfterRevert) {
      if (targetTurn) {
        this.#recordHistory(st, {
          id: targetTurn.id,
          createdAt: targetTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: targetTurn.prompt,
          user: targetTurn.user || 'User',
          commits: targetTurn.commits,
          revertCommits: targetTurn.revertCommits,
          outcome: 'REVERTED_AND_REDEPLOYED'
        });
      }
      st.deployingTurn = null;
      if (!isParallelAgentActive) {
        st.phase = 'IDLE';
        st.activeTurn = null;
        st.accumulatedCommits = [];
        st.baselineSnapshots = null;
        st.pendingDeltas = [];
        st.lastError = null;
      }
      await this.configStore.saveState();

      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `✅ <b>Rollback ${escapeHtml(localPhrase)} finished!</b>\n\n${cmdSummary}\n\n` +
          (isParallelAgentActive
            ? `🤖 <i>Antigravity agent is still running in parallel with your next request…</i>`
            : `<b>${escapeHtml(wsLabel)}</b> is restored and ready for your next message!`),
        replyMarkup: isParallelAgentActive ? undefined : MAIN_REPLY_KEYBOARD
      });

      if (!isParallelAgentActive && st.messageQueue && st.messageQueue.length > 0) {
        await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
      }
      return;
    }

    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const liveWs = this.getWorkspace(ws.id) || ws;
    const hasProd = this.hasWorkspaceProdDeploy(liveWs);
    const liveLinkTitle = hasProd ? '🌐 Staging URL' : '🌐 Live';
    const stagingUrl = this.resolveWorkspaceStagingLiveUrl(liveWs, st, targetTurn);
    const liveLinkBlock = this.formatTelegramLinkSection(liveLinkTitle, stagingUrl);
    const liveLinkLine = liveLinkBlock ? `\n\n${liveLinkBlock}` : '';

    if (isParallelAgentActive) {
      if (targetTurn && targetTurn !== st.activeTurn) {
        this.#removeDeployedCommitsFromAccumulated(st, targetTurn);
        this.#recordHistory(st, {
          id: targetTurn.id,
          createdAt: targetTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: targetTurn.prompt,
          user: targetTurn.user || 'User',
          commits: targetTurn.commits,
          outcome: 'DEPLOYED_IN_PARALLEL'
        });
        st.deployingTurn = null;
      }
      await this.configStore.saveState();
      await this.#sendWorkspaceMessage(liveWs, {
        chatId,
        text:
          `${doneHeading}\n\n${cmdSummary}${liveLinkLine}\n\n` +
          `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
      });
      return;
    }

    const skipProdForBranch = hasProd && this.isProductionDeploySkippedByBranch(liveWs, st);
    const skipProdNote = skipProdForBranch
      ? `\n\n⏭ <i>Production deploy skipped (custom branch: <code>${escapeHtml(
          this.getCustomNonProdBranchLabel(liveWs, st)
        )}</code>).</i>`
      : '';

    if ((!hasProd || skipProdForBranch) && st.messageQueue && st.messageQueue.length > 0) {
      if (targetTurn) {
        this.#removeDeployedCommitsFromAccumulated(st, targetTurn);
        this.#recordHistory(st, {
          id: targetTurn.id,
          createdAt: targetTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: targetTurn.prompt,
          user: targetTurn.user || 'User',
          commits: targetTurn.commits,
          outcome: 'DEPLOYED_IN_PARALLEL'
        });
      }
      st.deployingTurn = null;
      st.activeTurn = null;
      st.accumulatedCommits = [];
      st.lastError = null;
      st.phase = 'IDLE';
      await this.configStore.saveState();

      await this.#sendWorkspaceMessage(liveWs, {
        chatId,
        text: `${doneHeading}\n\n${cmdSummary}${liveLinkLine}${skipProdNote}`
      });
      await this.#executeNextQueuedMessage(chatId, liveWs, st, { reason: 'confirmed' });
      return;
    }

    st.phase = 'AWAITING_OK_OR_REVERT';
    st.lastError = null;
    await this.configStore.saveState();

    if (this.#isEffectiveAutoApproveEnabled(liveWs, st)) {
      if (hasProd && !skipProdForBranch) {
        await this.#sendWorkspaceMessage(liveWs, {
          chatId,
          text: `${doneHeading}\n\n${cmdSummary}${liveLinkLine}`
        });
        await this.handleOkDeployProd(chatId, liveWs.id);
        return;
      }
      await this.#autoCompleteConfirmedTurn(chatId, liveWs, st, {
        summaryHtml: `${doneHeading}\n\n${cmdSummary}${liveLinkLine}${skipProdNote}`
      });
      return;
    }

    await this.sendIsItOkayPrompt(
      chatId,
      liveWs,
      `${doneHeading}\n\n${cmdSummary}${liveLinkLine}`
    );
  }

  async sendJenkinsFailurePrompt(chatId, ws, failedBuild) {
    const logSnippet = truncateText(failedBuild?.errorLog || 'No console output available.', 2600);
    const jobTitle = failedBuild?.jobName
      ? ` <code>${escapeHtml(failedBuild.jobName)}${failedBuild.buildNumber ? ` #${failedBuild.buildNumber}` : ''}</code> (${escapeHtml(failedBuild.result || 'FAILURE')})`
      : '';

    const sent = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `❌ <b>Jenkins Build Failed</b>${jobTitle}\n\n` +
        `<b>Error Log</b>\n<pre>${escapeHtml(logSnippet)}</pre>\n\n` +
        `<b>Revert commit or fix error with AI?</b>`,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` },
            { text: '🔧 Fix Error', callback_data: `fix:err:${ws.id}` }
          ]
        ]
      }
    });
    if (sent?.message_id) {
      this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
    }
    return sent;
  }

  // ── STEP 4: Is It Okay? -> Yes (Prod / Skip Prod) / Revert ─────────────────
  async sendIsItOkayPrompt(chatId, ws, prefixHtml = '') {
    const st = this.configStore.getWorkspaceState(ws.id);
    const hasProd = this.hasWorkspaceProdDeploy(ws);
    const cleanPrefix = String(prefixHtml || '').trim();
    const skipProdForBranch = hasProd && this.isProductionDeploySkippedByBranch(ws, st);

    if (hasProd && !skipProdForBranch) {
      await syncWorkspaceDeployBranches(ws);
      const prodTargets = this.resolveProdJenkinsTargets(ws, st);
      const prodCmdRepos = this.resolveDeployedRepos(ws, st).filter((r) =>
        Boolean(r.prodCommand && String(r.prodCommand).trim())
      );
      if (prodTargets.length > 0 || prodCmdRepos.length > 0) {
        const prodSummaryParts = [];
        if (prodCmdRepos.length > 0) {
          prodSummaryParts.push(
            prodCmdRepos.map((r) => `${r.name}: ${r.prodCommand.trim()}`).join(', ')
          );
        }
        if (prodTargets.length > 0) {
          prodSummaryParts.push(
            prodTargets.map((t) => `${shortJenkinsJobLabel(t.jenkinsJob)} (${t.branch})`).join(', ')
          );
        }
        const prodSummary = prodSummaryParts.join(' | ');
        const sections = [];
        if (cleanPrefix) sections.push(cleanPrefix);
        if (prodSummary) {
          sections.push(
            `🏁 Prod deploy: <code>${escapeHtml(prodSummary)}</code>`
          );
        }
        sections.push('<b>Is it okay?</b>');

        const allProdTargets = this.dedupeJenkinsTargets(
          this.buildAllWorkspaceProdTargets(ws, st?.activeTurn?.commits || [])
        );
        const inlineKeyboard = [
          [{ text: '🚀 Yes, deploy on prod', callback_data: `ok:prod:${ws.id}` }]
        ];
        if (prodTargets.length === 0 && prodCmdRepos.length > 0 && allProdTargets.length > 0) {
          inlineKeyboard.push([
            {
              text: `🚀 Prod Command & All ${allProdTargets.length} Prod Jobs`,
              callback_data: `ok:prodall:${ws.id}`
            }
          ]);
        }
        inlineKeyboard.push([
          { text: '✅ Yes (skip prod deploy)', callback_data: `ok:yes:${ws.id}` },
          { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` }
        ]);

        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: sections.join('\n\n'),
          replyMarkup: {
            inline_keyboard: inlineKeyboard
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        return sent;
      }
    }

    const skipProdNotice = skipProdForBranch
      ? `⏭ <i>Production deploy skipped (custom branch: <code>${escapeHtml(
          this.getCustomNonProdBranchLabel(ws, st)
        )}</code>).</i>`
      : '';
    const promptText = [cleanPrefix, skipProdNotice, '<b>Is it okay?</b>']
      .filter(Boolean)
      .join('\n\n');
    const sent = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: promptText,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: '✅ Yes (Confirm)', callback_data: `ok:yes:${ws.id}` },
            { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` }
          ]
        ]
      }
    });
    if (sent?.message_id) {
      this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
    }
    return sent;
  }

  async handleOkConfirm(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);
    const hasProd = this.hasWorkspaceProdDeploy(ws);

    if (st.phase !== 'AWAITING_OK_OR_REVERT') {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    if (st.activeTurn) {
      this.#recordHistory(st, {
        id: st.activeTurn.id,
        createdAt: st.activeTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: st.activeTurn.prompt,
        user: st.activeTurn.user || 'User',
        commits: st.activeTurn.commits,
        builds: st.activeTurn.builds,
        outcome: hasProd ? 'CONFIRMED_SKIPPED_PROD' : 'CONFIRMED'
      });
    }

    st.phase = 'IDLE';
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.baselineSnapshots = null;
    st.pendingDeltas = [];
    st.lastError = null;
    await this.configStore.saveState();

    await this.#sendWorkspaceMessage(ws, {
      chatId,
      text: this.#withHashtagFooter(
        ws,
        `✅ Confirmed changes in <b>${escapeHtml(wsLabel)}</b>${hasProd ? ' (skipped production deploy)' : ''}.\n\n` +
          `Ready for your next message!`
      ),
      replyMarkup: MAIN_REPLY_KEYBOARD
    });

    if (st.messageQueue && st.messageQueue.length > 0) {
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
    }
  }

  async handleOkDeployProd(chatId, wsId, { mode = 'matched' } = {}) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (st.phase !== 'AWAITING_OK_OR_REVERT') {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    if (!this.hasWorkspaceProdDeploy(ws) || this.isProductionDeploySkippedByBranch(ws, st)) {
      await this.handleOkConfirm(chatId, wsId);
      return;
    }

    await syncWorkspaceDeployBranches(ws);
    const prodTargets =
      mode === 'all'
        ? this.dedupeJenkinsTargets(
            this.buildAllWorkspaceProdTargets(ws, st?.activeTurn?.commits || [])
          )
        : this.resolveProdJenkinsTargets(ws, st);
    const prodCmdRepos = this.resolveDeployedRepos(ws, st).filter((r) =>
      Boolean(r.prodCommand && String(r.prodCommand).trim())
    );

    if (prodTargets.length === 0 && prodCmdRepos.length === 0) {
      await this.handleOkConfirm(chatId, wsId);
      return;
    }

    if (prodTargets.length === 0 && prodCmdRepos.length > 0) {
      const repoNames = prodCmdRepos.map((r) => r.name);
      const localPhrase = this.formatLocalRepoCommandPhrase(repoNames);
      st.phase = 'RUNNING_PROD_JENKINS';
      st.runningJenkins = {
        type: 'prod',
        phase: 'RUNNING_PROD_JENKINS',
        deployTargets: [],
        isLocalCommandOnly: true,
        currentStep: 'local_command',
        commandRepoNames: repoNames,
        isAfterRevert: false,
        progressMsgId: null,
        chatId,
        startedAt: this.nowProvider().toISOString()
      };
      st.lastError = null;
      if (st.activeTurn) {
        st.activeTurn.lastFailedCliCommand = null;
      }
      await this.configStore.saveState();

      const progressMsg = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: this.#formatCliCommandsInitialHtml(wsLabel, prodCmdRepos, 'prodCommand')
      });

      if (st.runningJenkins) {
        st.runningJenkins.progressMsgId = progressMsg?.message_id || null;
      }

      this.#trackAsync(
        this.#executeProdCliOnly(chatId, ws, st, prodCmdRepos, progressMsg?.message_id).catch(async (err) => {
          st.runningJenkins = null;
          if (!this.#isParallelTurnActive(ws.id, st)) {
            st.phase = 'AWAITING_OK_OR_REVERT';
          }
          st.lastError = err.message;
          await this.configStore.saveState();
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text: `❌ Error running ${escapeHtml(localPhrase)}: ${escapeHtml(err.message)}`
          });
        })
      );
      if (!this.#isParallelTurnActive(ws.id, st) && st.messageQueue && st.messageQueue.length > 0) {
        await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'parallel_jenkins' });
      }
      return;
    }

    if (st.activeTurn) {
      st.activeTurn.prodDeployedTargets = prodTargets;
      st.activeTurn.lastFailedCliCommand = null;
    }

    const jenkinsRunId = `pjnk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    st.phase = 'RUNNING_PROD_JENKINS';
    st.runningJenkins = {
      runId: jenkinsRunId,
      type: 'prod',
      phase: 'RUNNING_PROD_JENKINS',
      deployTargets: prodTargets,
      isLocalCommandOnly: false,
      currentStep: prodCmdRepos.length > 0 ? 'local_command' : 'jenkins',
      commandRepoNames: prodCmdRepos.map((r) => r.name),
      isAfterRevert: false,
      progressMsgId: null,
      chatId,
      startedAt: this.nowProvider().toISOString()
    };
    st.lastError = null;
    await this.configStore.saveState();

    const isMultiProd = prodTargets.length > 1;
    const jobNames = prodTargets.map((d) => `${d.jenkinsJob} (${d.branch})`).join(', ');
    const progressMsg = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        prodCmdRepos.length > 0
          ? this.#formatCliCommandsInitialHtml(wsLabel, prodCmdRepos, 'prodCommand')
          : `🚀 <b>Triggered ${isMultiProd ? `${prodTargets.length} ` : ''}Production Jenkins deploy${isMultiProd ? 's in parallel' : ''}…</b>\n\n` +
            `<b>${escapeHtml(wsLabel)}</b>\n\n` +
            `<code>${escapeHtml(jobNames)}</code>`
    });

    if (st.runningJenkins && st.runningJenkins.runId === jenkinsRunId) {
      st.runningJenkins.progressMsgId = progressMsg?.message_id || null;
    }

    this.#trackAsync(
      this.#executeProdJenkinsBuilds(
        chatId,
        ws,
        st,
        prodTargets,
        progressMsg?.message_id,
        jenkinsRunId
      ).catch(async (err) => {
        if (st.runningJenkins?.runId && st.runningJenkins.runId !== jenkinsRunId) {
          return;
        }
        st.runningJenkins = null;
        if (!this.#isParallelTurnActive(ws.id, st)) {
          st.phase = 'AWAITING_OK_OR_REVERT';
        }
        st.lastError = err.message;
        await this.configStore.saveState();
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `❌ Production Jenkins unexpected error: ${escapeHtml(err.message)}`
        });
      })
    );

    if (!this.#isParallelTurnActive(ws.id, st) && st.messageQueue && st.messageQueue.length > 0) {
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'parallel_jenkins' });
    }
  }

  async #executeProdJenkinsBuilds(chatId, ws, st, prodTargets, progressMsgId, jenkinsRunId = '') {
    const wsLabel = this.getWorkspaceLabel(ws);

    // ── STEP 1: Execute production CLI commands BEFORE Production Jenkins ────
    const deployedRepos = this.resolveDeployedRepos(ws, st);
    const prodCmdRepos = deployedRepos.filter((r) =>
      Boolean(r.prodCommand && String(r.prodCommand).trim())
    );
    const { executedCmds, failedCmd } = await this.#runCliCommandsStage({
      chatId,
      ws,
      st,
      cmdRepos: prodCmdRepos,
      env: 'prod',
      cmdField: 'prodCommand',
      cliMsgId: prodCmdRepos.length > 0 ? progressMsgId : null,
      wsLabel
    });

    if (failedCmd) {
      st.runningJenkins = null;
      const fullErrorOutput = String(failedCmd.output || failedCmd.error || 'Command failed.').trim();
      st.lastError = failedCmd.output || failedCmd.error;
      const targetTurnOnFail = st.deployingTurn || st.activeTurn;
      if (targetTurnOnFail) {
        targetTurnOnFail.lastFailedCliCommand = { ...failedCmd, env: 'prod', isAfterRevert: false };
      }
      const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

      if (isParallelAgentActive) {
        await this.configStore.saveState();
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `❌ <b>Production CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
            `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
            `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>\n\n` +
            `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
        });
        return;
      }

      st.phase = 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();

      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `❌ <b>Production CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
          `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
          `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>\n\n` +
          `<b>Retry production deploy, skip prod, or revert commit?</b>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: '🔄 Retry Prod Deploy', callback_data: `ok:prod:${ws.id}` }],
            [
              { text: '✅ Yes (skip prod deploy)', callback_data: `ok:yes:${ws.id}` },
              { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` }
            ]
          ]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
      return;
    }

    // ── STEP 2: Trigger & wait for Production Jenkins builds ─────────────────
    if (st.runningJenkins) {
      st.runningJenkins.currentStep = 'jenkins';
    }
    let activeProdJenkinsMsgId = progressMsgId;
    if (prodCmdRepos.length > 0 && chatId) {
      const isMultiProd = prodTargets.length > 1;
      const jobNames = prodTargets.map((d) => `${d.jenkinsJob} (${d.branch})`).join(', ');
      const jenkinsProgressMsg = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `🚀 <b>Triggered ${isMultiProd ? `${prodTargets.length} ` : ''}Production Jenkins deploy${isMultiProd ? 's in parallel' : ''}…</b>\n\n` +
          `<b>${escapeHtml(wsLabel)}</b>\n\n` +
          `<code>${escapeHtml(jobNames)}</code>`
      }).catch(() => null);
      activeProdJenkinsMsgId = jenkinsProgressMsg?.message_id || null;
      if (st.runningJenkins && (!jenkinsRunId || st.runningJenkins.runId === jenkinsRunId)) {
        st.runningJenkins.progressMsgId = activeProdJenkinsMsgId;
        await this.configStore.saveState().catch(() => {});
      }
    }
    const jenkins = this.jenkinsFactory(this.configStore.config.jenkins);

    const jobStatusMap = new Map();
    for (const target of prodTargets) {
      jobStatusMap.set(target.jenkinsJob, 'triggered');
    }

    let lastEditMs = 0;
    const updateProgressMessage = (force = false) => {
      const nowMs = Date.now();
      if (!activeProdJenkinsMsgId || (!force && nowMs - lastEditMs <= 3000)) return;
      lastEditMs = nowMs;
      const statusLines = prodTargets.map((t) => {
        const status = jobStatusMap.get(t.jenkinsJob) || 'running…';
        return prodTargets.length > 1
          ? `• ${shortJenkinsJobLabel(t.jenkinsJob)}: ${status}`
          : status;
      });
      this.#editWorkspaceMessage(ws, {
        chatId,
        messageId: activeProdJenkinsMsgId,
        text:
          `🚀 <b>Production Jenkins running…</b>\n\n` +
          `<b>${escapeHtml(wsLabel)}</b>\n\n` +
          `<code>${escapeHtml(statusLines.join('\n'))}</code>`
      }).catch(() => {});
    };

    const buildPromises = prodTargets.map((target) =>
      this.#runSingleTargetJenkinsBuild({
        jenkins,
        ws,
        st,
        target,
        jobStatusMap,
        updateProgressMessage,
        wsLabel,
        logPrefix: 'Production build',
        jenkinsRunId
      })
    );

    const buildResults = await Promise.all(buildPromises);
    await this.#finalizeProdJenkinsOutcome({
      chatId,
      ws,
      st,
      buildResults,
      executedCmds,
      jenkinsRunId
    });
  }

  async #finalizeProdJenkinsOutcome({
    chatId,
    ws,
    st,
    buildResults,
    executedCmds = [],
    deferQueueExecution = false,
    recoveryNoticeHtml = '',
    jenkinsRunId = ''
  }) {
    const wsLabel = this.getWorkspaceLabel(ws);
    const { results, failedBuild, allSuperseded } = this.#collectFailedBuildDetails(buildResults);

    if (allSuperseded) {
      if (jenkinsRunId && st.runningJenkins?.runId === jenkinsRunId) {
        st.runningJenkins = null;
        await this.configStore.saveState();
      }
      this.log(
        'jenkins',
        `Superseded production Jenkins build(s) ignored cleanly in workspace "${wsLabel}"; focusing on latest run`,
        wsLabel
      );
      return;
    }

    if (!jenkinsRunId || !st.runningJenkins?.runId || st.runningJenkins.runId === jenkinsRunId) {
      st.runningJenkins = null;
    }
    const targetTurn = st.deployingTurn || st.activeTurn;
    if (targetTurn) {
      targetTurn.prodBuilds = results;
    }

    const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

    if (failedBuild) {
      const logSnippet = truncateText(failedBuild.errorLog || 'No console output available.', 2600);
      if (targetTurn) {
        targetTurn.lastFailedJob = failedBuild.jobName;
        targetTurn.lastFailedBuildNumber = failedBuild.buildNumber;
        targetTurn.lastFailedBuild = failedBuild;
      }
      st.lastError = failedBuild.errorLog;
      st.lastFullError = failedBuild.fullErrorLog || failedBuild.errorLog;
      await this.configStore.saveState();

      if (isParallelAgentActive) {
        if (chatId) {
          await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `❌ <b>Production Jenkins Build Failed</b> <code>${escapeHtml(failedBuild.jobName)}${failedBuild.buildNumber ? ` #${failedBuild.buildNumber}` : ''}</code> (${escapeHtml(failedBuild.result)})\n\n` +
              `<b>Error Log</b>\n<pre>${escapeHtml(logSnippet)}</pre>\n\n` +
              `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
          });
        }
        return;
      }

      st.phase = 'AWAITING_OK_OR_REVERT';
      await this.configStore.saveState();

      if (chatId) {
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            (recoveryNoticeHtml ? `${recoveryNoticeHtml}\n\n` : '') +
            `❌ <b>Production Jenkins Build Failed</b> <code>${escapeHtml(failedBuild.jobName)}${failedBuild.buildNumber ? ` #${failedBuild.buildNumber}` : ''}</code> (${escapeHtml(failedBuild.result)})\n\n` +
            `<b>Error Log</b>\n<pre>${escapeHtml(logSnippet)}</pre>\n\n` +
            `<b>Retry production deploy, skip prod, or revert commit?</b>`,
          replyMarkup: {
            inline_keyboard: [
              [{ text: '🔄 Retry Prod Deploy', callback_data: `ok:prod:${ws.id}` }],
              [
                { text: '✅ Yes (skip prod deploy)', callback_data: `ok:yes:${ws.id}` },
                { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` }
              ]
            ]
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
      }
      return;
    }

    const jenkinsSummary = results
      .map(
        (r) =>
          `• <code>${escapeHtml(r.jobName)}${r.buildNumber ? ` #${r.buildNumber}` : ''}</code>: <b>${escapeHtml(r.result)}</b>`
      )
      .join('\n');

    let buildSummary = jenkinsSummary;
    if (executedCmds.length > 0) {
      const cmdBlock = this.formatExecutedCliCommandsHtml(executedCmds);
      buildSummary = jenkinsSummary ? `${cmdBlock}\n\n${jenkinsSummary}` : cmdBlock;
    }

    if (targetTurn && targetTurn !== st.activeTurn) {
      this.#removeDeployedCommitsFromAccumulated(st, targetTurn);
      this.#recordHistory(st, {
        id: targetTurn.id,
        createdAt: targetTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: targetTurn.prompt,
        user: targetTurn.user || 'User',
        commits: targetTurn.commits,
        builds: targetTurn.builds,
        prodBuilds: results,
        outcome: 'CONFIRMED_PROD_DEPLOYED'
      });
      st.deployingTurn = null;
    }

    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const liveWs = this.getWorkspace(ws.id) || ws;
    const prodUrl = this.resolveWorkspaceProductionLiveUrl(liveWs, st, targetTurn);
    const prodLiveBlock = this.formatTelegramLinkSection('🌐 Production URL', prodUrl);
    const prodLiveLinkLine = prodLiveBlock ? `\n\n${prodLiveBlock}` : '';

    if (isParallelAgentActive) {
      await this.configStore.saveState();
      if (chatId) {
        await this.#sendWorkspaceMessage(liveWs, {
          chatId,
          text:
            `✅ <b>Production Jenkins Deploy Succeeded!</b>\n\n${buildSummary}${prodLiveLinkLine}\n\n` +
            `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
        });
      }
      return;
    }

    if (st.activeTurn) {
      this.#recordHistory(st, {
        id: st.activeTurn.id,
        createdAt: st.activeTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: st.activeTurn.prompt,
        user: st.activeTurn.user || 'User',
        commits: st.activeTurn.commits,
        builds: st.activeTurn.builds,
        prodBuilds: results,
        outcome: 'CONFIRMED_PROD_DEPLOYED'
      });
    }

    st.phase = 'IDLE';
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.baselineSnapshots = null;
    st.pendingDeltas = [];
    st.lastError = null;
    await this.configStore.saveState();

    if (chatId) {
      const heading = recoveryNoticeHtml
        ? `${recoveryNoticeHtml}\n\n✅ <b>Production Jenkins Deploy Succeeded!</b>`
        : '✅ <b>Production Jenkins Deploy Succeeded!</b>';
      await this.#sendWorkspaceMessage(liveWs, {
        chatId,
        text: this.#withHashtagFooter(
          liveWs,
          `${heading}\n\n${buildSummary}${prodLiveLinkLine}\n\n` +
            `Confirmed &amp; deployed to production in <b>${escapeHtml(wsLabel)}</b>.\n\nReady for your next message!`
        ),
        replyMarkup: MAIN_REPLY_KEYBOARD
      });

      if (!deferQueueExecution && st.messageQueue && st.messageQueue.length > 0) {
        await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
      }
    }
  }

  async #executeProdCliOnly(chatId, ws, st, prodCmdRepos, progressMsgId) {
    const wsLabel = this.getWorkspaceLabel(ws);
    const repoNames = prodCmdRepos.map((r) => r.name);
    const localPhrase = this.formatLocalRepoCommandPhrase(repoNames);
    const { executedCmds, failedCmd } = await this.#runCliCommandsStage({
      chatId,
      ws,
      st,
      cmdRepos: prodCmdRepos,
      env: 'prod',
      cmdField: 'prodCommand',
      cliMsgId: progressMsgId,
      wsLabel
    });

    st.runningJenkins = null;

    const isParallelAgentActive = this.#isParallelTurnActive(ws.id, st);

    if (failedCmd) {
      const fullErrorOutput = String(failedCmd.output || failedCmd.error || 'Command failed.').trim();
      st.lastError = failedCmd.output || failedCmd.error;
      const targetTurnOnFail = st.deployingTurn || st.activeTurn;
      if (targetTurnOnFail) {
        targetTurnOnFail.lastFailedCliCommand = { ...failedCmd, env: 'prod', isAfterRevert: false };
      }
      await this.configStore.saveState();

      if (isParallelAgentActive) {
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text:
            `❌ <b>Production CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
            `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
            `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>\n\n` +
            `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
        });
        return;
      }

      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text:
          `❌ <b>Production CLI command failed</b> (<code>${escapeHtml(failedCmd.repoName)}</code>)\n` +
          `<code>${escapeHtml(failedCmd.command)}</code>\n\n` +
          `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>\n\n` +
          `<b>Retry production deploy, skip prod, or revert commit?</b>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: '🔄 Retry Prod Deploy', callback_data: `ok:prod:${ws.id}` }],
            [
              { text: '✅ Yes (skip prod deploy)', callback_data: `ok:yes:${ws.id}` },
              { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` }
            ]
          ]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
      return;
    }

    const targetTurn = st.deployingTurn || st.activeTurn;
    if (targetTurn) {
      targetTurn.lastFailedCliCommand = null;
    }
    const cmdSummary = this.formatExecutedCliCommandsHtml(executedCmds);

    if (targetTurn && targetTurn !== st.activeTurn) {
      this.#recordHistory(st, {
        id: targetTurn.id,
        createdAt: targetTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: targetTurn.prompt,
        user: targetTurn.user || 'User',
        commits: targetTurn.commits,
        builds: targetTurn.builds,
        outcome: 'CONFIRMED_PROD_DEPLOYED'
      });
      st.deployingTurn = null;
    }

    await this.configStore.reloadConfigIfChanged().catch(() => {});
    const liveWs = this.getWorkspace(ws.id) || ws;
    const prodUrl = this.resolveWorkspaceProductionLiveUrl(liveWs, st, targetTurn);
    const prodLiveBlock = this.formatTelegramLinkSection('🌐 Production URL', prodUrl);
    const prodLiveLinkLine = prodLiveBlock ? `\n\n${prodLiveBlock}` : '';

    if (isParallelAgentActive) {
      await this.configStore.saveState();
      await this.#sendWorkspaceMessage(liveWs, {
        chatId,
        text:
          `✅ <b>Production ${escapeHtml(localPhrase)} finished!</b>\n\n${cmdSummary}${prodLiveLinkLine}\n\n` +
          `🤖 <i>Antigravity agent is working in parallel on your next request…</i>`
      });
      return;
    }

    if (st.activeTurn) {
      this.#recordHistory(st, {
        id: st.activeTurn.id,
        createdAt: st.activeTurn.createdAt,
        finishedAt: this.nowProvider().toISOString(),
        prompt: st.activeTurn.prompt,
        user: st.activeTurn.user || 'User',
        commits: st.activeTurn.commits,
        builds: st.activeTurn.builds,
        outcome: 'CONFIRMED_PROD_DEPLOYED'
      });
    }

    st.phase = 'IDLE';
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.baselineSnapshots = null;
    st.pendingDeltas = [];
    st.lastError = null;
    await this.configStore.saveState();

    await this.#sendWorkspaceMessage(liveWs, {
      chatId,
      text: this.#withHashtagFooter(
        liveWs,
        `✅ <b>Production ${escapeHtml(localPhrase)} finished!</b>\n\n` +
          `<b>${escapeHtml(wsLabel)}</b>\n\n` +
          `${cmdSummary}${prodLiveLinkLine}\n\n` +
          `Ready for your next message!`
      ),
      replyMarkup: MAIN_REPLY_KEYBOARD
    });

    if (st.messageQueue && st.messageQueue.length > 0) {
      await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
    }
  }

  async handleRevertBadCommit(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    const commits = st.activeTurn?.commits || [];
    if (commits.length === 0) {
      st.phase = 'IDLE';
      st.activeTurn = null;
      await this.configStore.saveState();
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: 'ℹ️ No commits found to revert.'
      });
      return;
    }

    try {
      const reverted = await revertAndPushTurnCommits(commits, { push: this.gitPush });
      st.activeTurn.revertCommits = reverted;
      st.lastError = null;

      const revLines = reverted.map(
        (r) =>
          `• <code>${escapeHtml(r.repoName)}</code>: reverted bad commit <code>${escapeHtml(r.originalCommitSha.slice(0, 7))}</code> → revert commit <code>${escapeHtml(r.revertShortSha)}</code>${r.pushed ? ` pushed to <code>origin/${escapeHtml(r.branch)}</code>` : ''}`
      );

      // Output revert action explicitly via message text!
      await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `↩️ <b>Reverted last commit(s) as bad</b>\n\n${revLines.join('\n')}`
      });

      const matchedRevTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: true });
      if (matchedRevTargets.length === 0) {
        this.#recordHistory(st, {
          id: st.activeTurn.id,
          createdAt: st.activeTurn.createdAt,
          finishedAt: this.nowProvider().toISOString(),
          prompt: st.activeTurn.prompt,
          user: st.activeTurn.user || 'User',
          commits: st.activeTurn.commits,
          revertCommits: reverted,
          outcome: 'REVERTED'
        });
        st.phase = 'IDLE';
        st.activeTurn = null;
        st.accumulatedCommits = [];
        st.baselineSnapshots = null;
        await this.configStore.saveState();

        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: this.#withHashtagFooter(
            ws,
            `✅ Revert complete (no Jenkins job mapped).\n\nReady for your next message in <b>${escapeHtml(wsLabel)}</b>!`
          ),
          replyMarkup: MAIN_REPLY_KEYBOARD
        });
        if (st.messageQueue && st.messageQueue.length > 0) {
          await this.#executeNextQueuedMessage(chatId, ws, st, { reason: 'confirmed' });
        }
        return;
      }

      // Automatically trigger rollback Jenkins deploy without asking intermediate confirmation
      await this.handleRunJenkinsChoice(chatId, ws.id, true, {
        isAfterRevert: true,
        mode: matchedRevTargets.length > 0 ? 'matched' : 'all'
      });
    } catch (revErr) {
      st.lastError = revErr.message;
      await this.configStore.saveState();
      const sent = await this.#sendWorkspaceMessage(ws, {
        chatId,
        text: `❌ <b>Git revert error</b>\n<code>${escapeHtml(revErr.message)}</code>`,
        replyMarkup: {
          inline_keyboard: [[{ text: '🔄 Retry Revert', callback_data: `ok:rev:${ws.id}` }]]
        }
      });
      if (sent?.message_id) {
        this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
      }
    }
  }

  async handleFixJenkinsError(chatId, wsId) {
    const ws = this.getWorkspace(wsId);
    if (!ws) return;
    await this.clearWorkspacePromptButtons(ws.id);
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);

    if (st.phase !== 'AWAITING_OK_OR_REVERT') {
      await this.sendCurrentWorkspaceGatePrompt(chatId, ws);
      return;
    }

    const displayErrorLog =
      st.lastError || st.activeTurn?.lastFailedBuild?.errorLog || 'Jenkins build failed';
    let errorLog =
      st.lastFullError ||
      st.activeTurn?.lastFailedBuild?.fullErrorLog ||
      '';
    if (!errorLog && st.activeTurn?.lastFailedBuild?.buildUrl) {
      try {
        const jenkins = this.createJenkinsClient(ws);
        if (typeof jenkins?.fetchConsoleText === 'function') {
          const fetched = await jenkins.fetchConsoleText(st.activeTurn.lastFailedBuild.buildUrl);
          if (fetched) {
            errorLog = fetched;
          }
        }
      } catch {
        // Fall back to saved errorLog if live fetch fails
      }
    }
    if (!errorLog) {
      errorLog = displayErrorLog;
    }
    const failedJob = st.activeTurn?.lastFailedJob || '';
    const failedBuildNumber = st.activeTurn?.lastFailedBuildNumber;
    const failedJobStr = failedJob
      ? `${failedJob}${failedBuildNumber ? ` #${failedBuildNumber}` : ''}`
      : 'Jenkins build';

    const fixPrompt =
      `The Jenkins CI build failed with the following full console error log:\n\n` +
      `Job: ${failedJobStr}\n` +
      `Error Log:\n` +
      `\`\`\`\n${errorLog}\n\`\`\`\n\n` +
      `Please investigate the complete error log above, identify the root cause, bug, or missing/mismatched type/dependency/syntax/configuration, and fix the codebase to resolve this build error.`;

    const baselineSnapshots = await snapshotWorkspaceRepos(ws.repos || []);
    st.baselineSnapshots = baselineSnapshots;
    st.phase = 'RUNNING_AGENT';
    st.lastError = null;
    st.lastFullError = errorLog;

    if (!st.activeTurn) {
      st.activeTurn = {
        id: `turn_${Date.now()}`,
        createdAt: this.nowProvider().toISOString(),
        prompt: fixPrompt,
        commits: [],
        isAutoCommitFix: true,
        failedJobLabel: failedJobStr
      };
    } else {
      st.activeTurn.fixPrompt = fixPrompt;
      st.activeTurn.queueInfo = null;
      st.activeTurn.userMessageId = null;
      st.activeTurn.isAutoCommitFix = true;
      st.activeTurn.isAddFix = false;
      st.activeTurn.failedJobLabel = failedJobStr;
    }
    await this.configStore.saveState();

    const modelInfo = this.resolveWorkspaceModel(ws);
    const jobLine =
      failedJobStr && failedJobStr !== 'Jenkins build'
        ? `🔨 <code>${escapeHtml(failedJobStr)}</code>\n`
        : '';
    const statusMsg = await this.#sendWorkspaceMessage(ws, {
      chatId,
      text:
        `🔧 <b>Fixing Jenkins build error with AI…</b>\n\n` +
        `<b>${escapeHtml(wsLabel)}</b>\n\n` +
        jobLine +
        `🧠 <code>${escapeHtml(modelInfo.displayLabel)}</code>\n` +
        `<i>Analyzing failure log and applying fixes…</i>`,
      replyMarkup: this.#buildRunningAgentReplyMarkup(ws, st)
    });

    if (st.activeTurn && statusMsg?.message_id) {
      st.activeTurn.statusMessageId = statusMsg.message_id;
      await this.configStore.saveState();
    }

    this.#trackAsync(
      this.#executeAgentTurn(chatId, ws, st, [], statusMsg?.message_id, {
        promptOverride: fixPrompt,
        isAutoCommitFix: true,
        originalErrorLog: displayErrorLog
      }).catch(async (err) => {
        st.phase = 'AWAITING_OK_OR_REVERT';
        st.lastError = err.message;
        await this.configStore.saveState();
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `❌ Error fixing Jenkins error with agent: ${escapeHtml(err.message)}`
        });
        await this.sendJenkinsFailurePrompt(chatId, ws, {
          jobName: failedJob,
          buildNumber: failedBuildNumber,
          result: 'ERROR',
          errorLog: err.message
        });
      })
    );
  }

  /**
   * Re-sends the active decision prompt for `ws` (used when switching back to an IDE with a pending step).
   */
  async sendCurrentWorkspaceGatePrompt(chatId, ws, bannerHtml = '') {
    const wsLabel = this.getWorkspaceLabel(ws);
    const st = this.configStore.getWorkspaceState(ws.id);
    const prefix = bannerHtml ? `${bannerHtml}\n\n` : '';

    // Clear any previous prompt buttons for this workspace before sending a new gate prompt
    await this.clearWorkspacePromptButtons(ws.id);

    switch (st.phase) {
      case 'RUNNING_AGENT': {
        const { text: agentText, promptSnippet, replyToMessageId } = this.#buildRunningAgentNotice(wsLabel, st);
        let messageText = `${prefix}${agentText}`;
        if (bannerHtml && bannerHtml.includes('Resuming pending step:')) {
          const bannerBeforeResume = bannerHtml.replace(/\n*Resuming pending step:.*$/i, '').trim();
          const baseNotice = '⏳ Antigravity agent is currently running...';
          messageText = `${bannerBeforeResume}\n\n${baseNotice}\n\nResuming pending step:${promptSnippet}`;
        }
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: messageText,
          replyMarkup: this.#buildRunningAgentReplyMarkup(ws, st),
          replyToMessageId
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        break;
      }
      case 'AWAITING_COMMIT_CHOICE':
        if (bannerHtml) {
          await this.#sendWorkspaceMessage(ws, { chatId, text: bannerHtml });
        }
        await this.sendCommitPrompt(chatId, ws, st.pendingDeltas || []);
        break;
      case 'AWAITING_CUSTOM_BRANCH': {
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `${prefix}🌿 Reply with the custom branch name for <b>${escapeHtml(wsLabel)}</b>:`,
          replyMarkup: {
            inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        break;
      }
      case 'AWAITING_FIX_PROMPT': {
        const sent = await this.#sendWorkspaceMessage(ws, {
          chatId,
          text: `${prefix}➕ Reply with what to fix or modify in <b>${escapeHtml(wsLabel)}</b>:`,
          replyMarkup: {
            inline_keyboard: [[{ text: '« Back', callback_data: `cmt:back:${ws.id}` }]]
          }
        });
        if (sent?.message_id) {
          this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
        }
        break;
      }
      case 'AWAITING_JENKINS_CHOICE': {
        if (bannerHtml) {
          await this.#sendWorkspaceMessage(ws, { chatId, text: bannerHtml });
        }
        const targets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: false });
        await this.sendRunJenkinsPrompt(chatId, ws, targets, { isAfterRevert: false });
        break;
      }
      case 'RUNNING_JENKINS':
      case 'RUNNING_REVERT_JENKINS': {
        const isLocalCmd = this.isRunningLocalCommandState(st);
        const text = isLocalCmd
          ? `${prefix}⏳ Running ${this.formatLocalRepoCommandPhraseHtml(this.getRunningLocalCommandRepoNames(st, ws))} for <b>${escapeHtml(wsLabel)}</b>.`
          : `${prefix}⏳ Jenkins deployment is currently running for <b>${escapeHtml(wsLabel)}</b>.`;
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text
        });
        break;
      }
      case 'RUNNING_PROD_JENKINS': {
        const isLocalCmd = this.isRunningLocalCommandState(st);
        const text = isLocalCmd
          ? `${prefix}⏳ Running ${this.formatLocalRepoCommandPhraseHtml(this.getRunningLocalCommandRepoNames(st, ws))} for <b>${escapeHtml(wsLabel)}</b>.`
          : `${prefix}⏳ Production Jenkins deployment is currently running for <b>${escapeHtml(wsLabel)}</b>.`;
        await this.#sendWorkspaceMessage(ws, {
          chatId,
          text
        });
        break;
      }
      case 'AWAITING_OK_OR_REVERT':
        if (st.activeTurn?.lastFailedCliCommand && st.lastError) {
          const fc = st.activeTurn.lastFailedCliCommand;
          const fullErrorOutput = String(fc.output || st.lastError || 'Command failed.').trim();
          const isProdFail = fc.env === 'prod';
          const sent = await this.#sendWorkspaceMessage(ws, {
            chatId,
            text:
              `${prefix}❌ <b>${isProdFail ? 'Production CLI' : 'CLI'} command failed</b>${fc.repoName ? ` (<code>${escapeHtml(fc.repoName)}</code>)` : ''}\n` +
              `<code>${escapeHtml(fc.command || '')}</code>\n\n` +
              `<b>Output</b>\n<pre><code>${escapeHtml(fullErrorOutput)}</code></pre>` +
              (isProdFail ? `\n\n<b>Retry production deploy, skip prod, or revert commit?</b>` : ''),
            replyMarkup: {
              inline_keyboard: isProdFail
                ? [
                    [{ text: '🔄 Retry Prod Deploy', callback_data: `ok:prod:${ws.id}` }],
                    [
                      { text: '✅ Yes (skip prod deploy)', callback_data: `ok:yes:${ws.id}` },
                      { text: '↩️ Revert', callback_data: `ok:rev:${ws.id}` }
                    ]
                  ]
                : [
                    [
                      { text: '🔄 Retry Command', callback_data: `jnk:yes:${ws.id}` },
                      { text: '⏹ Finish Without Deploy', callback_data: `jnk:no:${ws.id}` }
                    ]
                  ]
            }
          });
          if (sent?.message_id) {
            this.registerWorkspacePromptMessage(ws.id, chatId, sent.message_id);
          }
        } else if (st.lastError && (!st.activeTurn?.prodBuilds || st.activeTurn.prodBuilds.length === 0)) {
          await this.sendJenkinsFailurePrompt(chatId, ws, st.activeTurn?.lastFailedBuild || {
            jobName: st.activeTurn?.lastFailedJob || '',
            buildNumber: st.activeTurn?.lastFailedBuildNumber,
            result: 'FAILURE',
            errorLog: st.lastError
          });
        } else {
          await this.sendIsItOkayPrompt(chatId, ws, bannerHtml);
        }
        break;
      case 'AWAITING_REVERT_JENKINS_CHOICE': {
        if (bannerHtml) {
          await this.#sendWorkspaceMessage(ws, { chatId, text: bannerHtml });
        }
        const revTargets = this.resolveMatchedJenkinsTargets(ws, st, { isAfterRevert: true });
        await this.sendRunJenkinsPrompt(chatId, ws, revTargets, { isAfterRevert: true });
        break;
      }
      default:
        break;
    }
  }
}
