import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VALID_MODEL_LEVELS = ['low', 'medium', 'high', 'xhigh'];
export const DEFAULT_AGY_MODEL = 'gemini-pro-orchestrator';
export const DEFAULT_AGY_MODEL_ID = 'gemini-pro-orchestrator';
export const DEFAULT_AGY_MODEL_LEVEL = 'medium';

export const GEMINI_MODEL_FAMILIES = [
  {
    shortCode: 'g4n',
    family: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    aliases: ['gemini-4-neon', 'gemini 4 neon', 'neon'],
    tieredLevels: ['low', 'medium', 'high', 'xhigh']
  },
  {
    shortCode: 'g4c',
    family: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    aliases: [
      'gemini-4-carbon',
      'gemini 4 carbon',
      'gemini-carbon',
      'gemini carbon',
      'carbon',
      'gemeni-4-carbon',
      'gemeni 4 carbon'
    ],
    tieredLevels: ['low', 'medium', 'high']
  },
  {
    shortCode: 'g4h',
    family: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    aliases: ['gemini-4-hydrogen', 'gemini 4 hydrogen', 'hydrogen'],
    tieredLevels: ['low', 'medium', 'high', 'xhigh']
  },
  {
    shortCode: 'orch',
    family: 'gemini-pro-orchestrator',
    label: 'Orchestrator',
    aliases: [
      'orchestrator',
      'gemini-pro-orchestrator',
      'gemini pro orchestrator',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator-carbon',
      'gemini-pro-orchestrator-argon'
    ],
    tieredLevels: ['low', 'medium', 'high'],
    levelModelIds: {
      low: 'gemini-pro-orchestrator-argon',
      medium: 'gemini-pro-orchestrator',
      high: 'gemini-pro-orchestrator-neon'
    }
  },
  {
    shortCode: 'co55',
    family: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    aliases: [
      'claude-opus',
      'claude opus',
      'claude-opus-5-5',
      'claude opus 5.5',
      'claude-opus-5.5',
      'cloud-opus',
      'cloud opus',
      'cloud-opus-5-5',
      'cloud opus 5.5',
      'cloud-opus-5.5'
    ],
    tieredLevels: ['low', 'medium', 'high']
  },
  {
    shortCode: 'cs55',
    family: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    aliases: [
      'claude-sonnet',
      'claude sonnet',
      'claude-sonnet-5-5',
      'claude sonnet 5.5',
      'claude-sonnet-5.5'
    ],
    tieredLevels: ['low', 'medium', 'high']
  }
];

export const LEGACY_GEMINI_MODEL_FAMILIES = [
  {
    shortCode: 'g38',
    family: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    aliases: [
      'gemini-3.8',
      'gemini 3.8',
      'gemini-3.8-flash',
      'gemini 3.8 flash',
      'gemeni-3.8',
      'gemeni 3.8',
      'gemeni-3.8-flash'
    ],
    tieredLevels: ['low', 'medium', 'high']
  },
  {
    shortCode: 'g4',
    family: 'gemini-4-argon',
    label: 'Gemini 4 Argon',
    aliases: ['gemini-4', 'gemini 4', 'gemini-4-argon', 'gemini 4 argon', 'gemeni-4', 'gemeni 4'],
    tieredLevels: ['low', 'medium', 'high']
  }
];

export const DEFAULT_AGENT_MODEL_FAMILIES = [
  ...GEMINI_MODEL_FAMILIES,
  ...LEGACY_GEMINI_MODEL_FAMILIES,
  {
    shortCode: 'gcc',
    family: 'google-cloud-code',
    label: 'Google Cloud Code',
    aliases: [
      'google-cloud-code',
      'google cloud code',
      'cloud-code',
      'cloud code',
      'cloudcode',
      'gemini-code-assist'
    ],
    tieredLevels: ['low', 'medium', 'high']
  },
  {
    shortCode: 'cdx',
    family: 'openai-codex',
    label: 'OpenAI Codex',
    aliases: [
      'openai-codex',
      'openai codex',
      'codex',
      'codex-control',
      'code-davinci'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'c37s',
    family: 'claude-3-7-sonnet',
    label: 'Claude 3.7 Sonnet',
    aliases: [
      'claude-3-7-sonnet',
      'claude-3.7-sonnet',
      'claude 3.7 sonnet',
      'claude-3.7',
      'claude 3.7',
      'claude-3-7'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'c35s',
    family: 'claude-3-5-sonnet',
    label: 'Claude 3.5 Sonnet',
    aliases: [
      'claude-3-5-sonnet',
      'claude-3.5-sonnet',
      'claude 3.5 sonnet',
      'claude-3.5',
      'claude 3.5',
      'claude-3-5'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'dsk',
    family: 'deepseek-chat',
    label: 'DeepSeek V3',
    aliases: [
      'deepseek-chat',
      'deepseek-v3',
      'deepseek v3',
      'deepseek'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'dsr',
    family: 'deepseek-reasoner',
    label: 'DeepSeek R1',
    aliases: [
      'deepseek-reasoner',
      'deepseek-r1',
      'deepseek r1',
      'r1'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'g4o',
    family: 'gpt-4o',
    label: 'OpenAI GPT-4o',
    aliases: [
      'gpt-4o',
      'gpt4o',
      '4o',
      'chatgpt-4o',
      'openai-gpt-4o'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'o3m',
    family: 'o3-mini',
    label: 'OpenAI o3-mini',
    aliases: [
      'o3-mini',
      'o3mini',
      'o3',
      'openai-o3-mini'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'o1',
    family: 'o1',
    label: 'OpenAI o1',
    aliases: [
      'o1',
      'openai-o1',
      'chatgpt-o1'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'q25c',
    family: 'qwen-2.5-coder-32b',
    label: 'Qwen 2.5 Coder 32B',
    aliases: [
      'qwen-2.5-coder-32b',
      'qwen-coder',
      'qwen-2.5-coder',
      'qwen coder',
      'qwen 2.5 coder'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'q25',
    family: 'qwen-2.5-72b',
    label: 'Qwen 2.5 72B',
    aliases: [
      'qwen-2.5-72b',
      'qwen-72b',
      'qwen',
      'qwen 2.5 72b'
    ],
    tieredLevels: []
  },
  {
    shortCode: 'gpt120',
    family: 'gpt-oss-120b-medium',
    label: 'GPT-OSS 120B',
    aliases: ['gpt-oss', 'gpt-oss-120b', 'gpt-oss-120b-medium'],
    tieredLevels: []
  }
];

export const DEFAULT_AGENT_TIMEOUT_MINUTES = 45;
export const MIN_AGENT_TIMEOUT_MINUTES = 5;
export const MAX_AGY_TIMEOUT_SECONDS = 0; // 0 = unlimited (no artificial cap)
export const DEFAULT_AGY_TIMEOUT = '45m0s';

/**
 * Returns true if the requested timeout indicates timeouts should be completely disabled.
 */
export function isAgyTimeoutDisabled(timeout) {
  if (timeout === 0 || timeout === '0' || timeout === '0s' || timeout === false) return true;
  if (typeof timeout === 'string') {
    const trimmed = timeout.trim().toLowerCase();
    return (
      trimmed === '0' ||
      trimmed === '0s' ||
      trimmed === '0m' ||
      trimmed === '0m0s' ||
      trimmed === 'none' ||
      trimmed === 'disable' ||
      trimmed === 'disabled' ||
      trimmed === 'off' ||
      trimmed === 'unlimited'
    );
  }
  return false;
}

/**
 * Parses a duration value into total seconds (`0` for disabled/unlimited, `null` if invalid).
 * Plain numbers (e.g. `45` or `'45'`) are treated as minutes.
 */
export function parseAgyTimeoutSeconds(rawTimeout) {
  if (isAgyTimeoutDisabled(rawTimeout)) {
    return 0;
  }
  if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)) {
    return rawTimeout <= 0 ? 0 : Math.round(rawTimeout * 60);
  }
  if (!rawTimeout || typeof rawTimeout !== 'string') {
    return null;
  }
  const trimmed = rawTimeout.trim().toLowerCase();
  if (isAgyTimeoutDisabled(trimmed)) {
    return 0;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const mins = parseFloat(trimmed);
    return mins <= 0 ? 0 : Math.round(mins * 60);
  }
  const hrMinSecMatch = trimmed.match(
    /^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:in|ins|inutes)?)?\s*(?:(\d+(?:\.\d+)?)\s*s(?:ec|ecs|econds)?)?$/
  );
  if (hrMinSecMatch && (hrMinSecMatch[1] || hrMinSecMatch[2] || hrMinSecMatch[3])) {
    const hours = hrMinSecMatch[1] ? parseFloat(hrMinSecMatch[1]) : 0;
    const mins = hrMinSecMatch[2] ? parseFloat(hrMinSecMatch[2]) : 0;
    const secs = hrMinSecMatch[3] ? parseFloat(hrMinSecMatch[3]) : 0;
    const totalSecs = Math.round(hours * 3600 + mins * 60 + secs);
    return totalSecs <= 0 ? 0 : totalSecs;
  }
  return null;
}

/**
 * Normalizes a requested timeout into agy CLI `--print-timeout` format (e.g. '45m0s' or '0s' for unlimited).
 * Defaults to 45 minutes ('45m0s'). Allows disabling with 0, '0', '0s', 'none', 'disabled', 'off', or 'unlimited'.
 */
export function normalizeAgyTimeout(rawTimeout = DEFAULT_AGY_TIMEOUT) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') {
    return DEFAULT_AGY_TIMEOUT;
  }
  const totalSecs = parseAgyTimeoutSeconds(rawTimeout);
  if (totalSecs === null) {
    return DEFAULT_AGY_TIMEOUT;
  }
  if (totalSecs <= 0) {
    return '0s';
  }
  const totalMins = Math.floor(totalSecs / 60);
  const remSecs = Math.floor(totalSecs % 60);
  return `${totalMins}m${remSecs}s`;
}

/**
 * Normalizes UI/config timeout minutes:
 * - Default: 45 minutes
 * - Minimum non-zero: 5 minutes
 * - 0: Unlimited (no timeout)
 */
export function normalizeAgentTimeoutMinutes(rawMinutes, fallbackTimeout = '') {
  if (rawMinutes !== undefined && rawMinutes !== null && rawMinutes !== '') {
    const parsed = Math.floor(Number(rawMinutes));
    if (!Number.isFinite(parsed)) {
      return DEFAULT_AGENT_TIMEOUT_MINUTES;
    }
    if (parsed <= 0) {
      return 0;
    }
    return Math.max(MIN_AGENT_TIMEOUT_MINUTES, parsed);
  }

  if (fallbackTimeout !== undefined && fallbackTimeout !== null && String(fallbackTimeout).trim() !== '') {
    const rawStr = String(fallbackTimeout).trim();
    if (isAgyTimeoutDisabled(rawStr)) {
      return 0;
    }
    const normStr = normalizeAgyTimeout(rawStr);
    // Migrate legacy implicit defaults ('30m0s' / '5m0s') when `agentTimeoutMinutes` was never saved
    if (normStr === '30m0s' || normStr === '5m0s') {
      return DEFAULT_AGENT_TIMEOUT_MINUTES;
    }
    const secs = parseAgyTimeoutSeconds(normStr);
    if (secs !== null) {
      return secs <= 0 ? 0 : Math.max(MIN_AGENT_TIMEOUT_MINUTES, Math.round(secs / 60));
    }
  }

  return DEFAULT_AGENT_TIMEOUT_MINUTES;
}

export function formatAgyTimeoutHumanLabel(rawTimeout = DEFAULT_AGY_TIMEOUT) {
  const norm = normalizeAgyTimeout(rawTimeout);
  const exactMinMatch = norm.match(/^(\d+)m0s$/);
  if (exactMinMatch) {
    return `${exactMinMatch[1]}-minute`;
  }
  return norm;
}

/**
 * Returns true if an error or output message represents an agy CLI timeout / deadline exceeded.
 */
export function isAgyTimeoutError(textOrError) {
  if (!textOrError) return false;
  const msg =
    typeof textOrError === 'string'
      ? textOrError
      : String(
          textOrError?.message ||
            textOrError?.short_error ||
            textOrError?.reason ||
            textOrError ||
            ''
        );
  return (
    /print\s+timeout/i.test(msg) ||
    /DEADLINE_EXCEEDED/i.test(msg) ||
    /print_timeout/i.test(msg) ||
    /timed?\s*out\s+after/i.test(msg) ||
    /timeout\s+after\s+\d+/i.test(msg)
  );
}

export function resolveDefaultAgyBin() {
  const localCandidate = path.join(os.homedir(), '.local', 'bin', 'agy');
  return fs.existsSync(localCandidate) ? localCandidate : 'agy';
}

/**
 * Returns true when `agy` failed because the requested `--conversation` / trajectory ID
 * does not exist in the CLI trajectory store (e.g. a Desktop IDE conversation ID, or a
 * deleted/pruned CLI conversation).
 */
export function isMissingTrajectoryError(error) {
  const msg = String(error?.message || error || '');
  return /trajectory\s+[^\s:]+\s+not\s+found|trajectory\s+not\s+found|failed\s+to\s+load\s+trajectory|conversation\s+[^\s:]+\s+not\s+found/i.test(
    msg
  );
}

export function isInvalidModelSelectionError(error) {
  const msg = String(error?.message || error || '');
  return /invalid\s+model\s+selection|not\s+recognized\s+as\s+a\s+known\s+model|--effort\s+is\s+not\s+supported\s+for\s+model/i.test(
    msg
  );
}

/**
 * Returns true if a non-SUCCESS agent result text represents an unrecoverable system/API error
 * rather than legitimate assistant conversational text.
 */
export function isFatalAgentResponseError(responseText) {
  const trimmed = String(responseText || '').trim();
  if (!trimmed) return true;
  if (isAgyTimeoutError(trimmed)) return false;
  return (
    isMissingTrajectoryError(trimmed) ||
    /^(?:error:\s*failed to send message|failed to send message:|resource_exhausted|quota exceeded|rate limit exceeded|unauthenticated|you are not logged in|failed to load conversation)/i.test(
      trimmed
    )
  );
}

/**
 * Normalizes a user-configured `model` + `modelLevel` pair into the exact `--model` ID
 * and `--effort` level expected by the `agy` CLI.
 */
export function resolveEffectiveModelAndLevel({
  model = '',
  modelLevel = '',
  customFamilies = []
} = {}) {
  const rawLevel = String(modelLevel || '').trim().toLowerCase();
  const normalizedLevel = ['extra high', 'extra-high', 'max'].includes(rawLevel) ? 'xhigh' : rawLevel;
  const explicitLevel = VALID_MODEL_LEVELS.includes(normalizedLevel) ? normalizedLevel : '';

  const rawModel = String(model || '').trim();
  const lowerModel = rawModel.toLowerCase();

  if (!rawModel || ['default', 'auto', 'none', '-'].includes(lowerModel)) {
    return {
      family: '',
      modelId: '',
      effort: explicitLevel,
      displayLabel: explicitLevel ? `default (${explicitLevel})` : 'default'
    };
  }

  // Detect if rawModel already ends with a tier suffix like `-low`, `-medium`, `-high`, `-xhigh`
  const suffixMatch = lowerModel.match(/^(.*)-(low|medium|high|xhigh)$/);
  const baseCandidate = suffixMatch ? suffixMatch[1] : lowerModel;
  const suffixLevel = suffixMatch ? suffixMatch[2] : '';

  const searchFamilies = [
    ...(Array.isArray(customFamilies) ? customFamilies : []),
    ...DEFAULT_AGENT_MODEL_FAMILIES
  ];

  const matchedFamily = searchFamilies.find(
    (entry) =>
      entry.shortCode === lowerModel ||
      entry.family === lowerModel ||
      entry.family === baseCandidate ||
      (Array.isArray(entry.aliases) &&
        (entry.aliases.includes(lowerModel) || entry.aliases.includes(baseCandidate)))
  );

  if (matchedFamily) {
    let inferredOrchestratorLevel = '';
    if (matchedFamily.family === 'gemini-pro-orchestrator') {
      if (lowerModel.endsWith('-argon')) {
        inferredOrchestratorLevel = 'low';
      } else if (lowerModel.endsWith('-neon')) {
        inferredOrchestratorLevel = 'high';
      } else if (lowerModel === 'gemini-pro-orchestrator' || lowerModel.endsWith('-carbon')) {
        inferredOrchestratorLevel = 'medium';
      }
    }

    const effectiveEffort =
      explicitLevel ||
      suffixLevel ||
      inferredOrchestratorLevel ||
      (matchedFamily.tieredLevels.length > 0 ? 'high' : '');

    if (matchedFamily.levelModelIds) {
      const modelTier = matchedFamily.tieredLevels.includes(effectiveEffort)
        ? effectiveEffort
        : (matchedFamily.tieredLevels.includes('high') ? 'high' : matchedFamily.tieredLevels[0]);
      const resolvedId = matchedFamily.levelModelIds[modelTier] || matchedFamily.family;
      return {
        family: matchedFamily.family,
        modelId: resolvedId,
        effort: modelTier,
        displayLabel: `${matchedFamily.label} (${modelTier})`
      };
    }

    if (matchedFamily.tieredLevels.length > 0) {
      const modelTier = matchedFamily.tieredLevels.includes(effectiveEffort)
        ? effectiveEffort
        : (matchedFamily.tieredLevels.includes('high') ? 'high' : matchedFamily.tieredLevels[0]);
      const resolvedId = `${matchedFamily.family}-${modelTier}`;
      return {
        family: matchedFamily.family,
        modelId: resolvedId,
        effort: effectiveEffort,
        displayLabel: `${matchedFamily.label} (${effectiveEffort || modelTier})`
      };
    }

    return {
      family: matchedFamily.family,
      modelId: matchedFamily.family,
      effort: effectiveEffort,
      displayLabel: effectiveEffort
        ? `${matchedFamily.label} (${effectiveEffort})`
        : matchedFamily.label
    };
  }

  const fallbackEffort = explicitLevel || suffixLevel || '';
  return {
    family: rawModel,
    modelId: rawModel,
    effort: fallbackEffort,
    displayLabel: fallbackEffort ? `${rawModel} (${fallbackEffort})` : rawModel
  };
}

/**
 * Builds a deterministic Telegram-safe short code (`<= 12` chars) for a model family ID.
 */
function buildModelShortCode(familyId) {
  const known = DEFAULT_AGENT_MODEL_FAMILIES.find((f) => f.family === familyId);
  if (known?.shortCode) return known.shortCode;
  const compact = String(familyId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 10);
  return compact || 'mdl';
}

function isOrchestratorModelIdOrLabel(value = '') {
  const lower = String(value || '').trim().toLowerCase();
  return (
    lower === 'orchestrator' ||
    lower === 'gemini-pro-orchestrator' ||
    lower === 'gemini pro orchestrator' ||
    lower.startsWith('gemini-pro-orchestrator-') ||
    lower.startsWith('orchestrator ') ||
    lower.startsWith('orchestrator-')
  );
}

/**
 * Parses raw `agy models` stdout into deduplicated model families and exact supported effort levels.
 */
export function parseAgyModelsOutput(rawText) {
  const cleanText = String(rawText || '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\r/g, '\n');

  const discovered = [];
  const seen = new Set();
  const familyLevels = new Map();
  const nonTieredFamilies = new Set();

  for (const rawLine of cleanText.split('\n')) {
    const line = rawLine.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, '').trim();
    if (!line || /Fetching available models/i.test(line)) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._-]*)\s+(.+)$/i);
    if (!match) continue;

    const fullId = match[1].trim().toLowerCase();
    const rawDisplay = match[2].trim();

    if (isOrchestratorModelIdOrLabel(fullId) || isOrchestratorModelIdOrLabel(rawDisplay)) {
      const orchId = 'gemini-pro-orchestrator';
      familyLevels.set(orchId, ['low', 'medium', 'high']);
      if (!seen.has(orchId)) {
        seen.add(orchId);
        discovered.push({
          id: orchId,
          family: orchId,
          shortCode: 'orch',
          label: 'Orchestrator',
          aliases: [
            'orchestrator',
            'gemini-pro-orchestrator',
            'gemini pro orchestrator',
            'gemini-pro-orchestrator-neon',
            'gemini-pro-orchestrator-carbon',
            'gemini-pro-orchestrator-argon'
          ],
          tiered: true,
          tieredLevels: ['low', 'medium', 'high'],
          levelModelIds: {
            low: 'gemini-pro-orchestrator-argon',
            medium: 'gemini-pro-orchestrator',
            high: 'gemini-pro-orchestrator-neon'
          }
        });
      }
      continue;
    }

    let family = fullId;
    let tierLevel = '';
    for (const [sfx, normLvl] of [
      ['-xhigh', 'xhigh'],
      ['-high', 'high'],
      ['-medium', 'medium'],
      ['-low', 'low'],
      ['-max', 'xhigh']
    ]) {
      if (fullId.endsWith(sfx)) {
        family = fullId.slice(0, -sfx.length);
        tierLevel = normLvl;
        break;
      }
    }

    if (tierLevel) {
      if (!familyLevels.has(family)) {
        familyLevels.set(family, []);
      }
      const list = familyLevels.get(family);
      if (!list.includes(tierLevel)) {
        list.push(tierLevel);
      }
    } else {
      nonTieredFamilies.add(family);
    }

    if (!seen.has(family)) {
      seen.add(family);
      const known = DEFAULT_AGENT_MODEL_FAMILIES.find((f) => f.family === family);
      const strippedLabel = rawDisplay
        .replace(/\s*\((?:low|medium|high|xhigh|extra\s*high|max)\)\s*$/i, '')
        .trim();
      const label = known?.label || strippedLabel || rawDisplay || family;
      discovered.push({
        id: family,
        family,
        shortCode: buildModelShortCode(family),
        label,
        aliases: known?.aliases || [family, family.replace(/-/g, ' ')],
        tiered: Boolean(tierLevel),
        tieredLevels: known?.tieredLevels || ['low', 'medium', 'high']
      });
    }
  }

  return discovered.map((item) => {
    const levels = familyLevels.get(item.family);
    if (levels && levels.length > 0) {
      const ordered = VALID_MODEL_LEVELS.filter((lvl) => levels.includes(lvl));
      return {
        ...item,
        tiered: true,
        tieredLevels: ordered.length > 0 ? ordered : levels
      };
    }
    if (nonTieredFamilies.has(item.family)) {
      return {
        ...item,
        tiered: false,
        tieredLevels: ['low', 'medium', 'high']
      };
    }
    return item;
  });
}

/**
 * Converts family entries (`GEMINI_MODEL_FAMILIES` or parsed `agy models` items)
 * into serializable `config.json` `agyModels` objects: `{ id, label, tiered, tieredLevels }`.
 */
export function modelFamiliesToCatalog(families = []) {
  const seen = new Set();
  const out = [];
  for (const fam of families || []) {
    const id = String(fam?.id || fam?.family || '').trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const levels = Array.isArray(fam?.tieredLevels)
      ? VALID_MODEL_LEVELS.filter((lvl) => fam.tieredLevels.includes(lvl))
      : [];
    out.push({
      id,
      label: String(fam?.label || id).trim(),
      tiered: fam?.tiered !== false,
      tieredLevels: levels.length > 0 ? levels : ['low', 'medium', 'high']
    });
  }
  return out;
}

/**
 * Converts serialized `config.agyModels` catalog entries back into family objects
 * with deterministic `shortCode`, `aliases`, and Orchestrator `levelModelIds`.
 */
export function catalogToModelFamilies(catalog = []) {
  const seen = new Set();
  const out = [];
  for (const entry of catalog || []) {
    const family = String(entry?.id || entry?.family || '').trim().toLowerCase();
    if (!family || seen.has(family)) continue;
    seen.add(family);
    const known = DEFAULT_AGENT_MODEL_FAMILIES.find((f) => f.family === family);
    const rawLevels = Array.isArray(entry?.tieredLevels)
      ? VALID_MODEL_LEVELS.filter((lvl) => entry.tieredLevels.includes(lvl))
      : [];
    const tieredLevels =
      rawLevels.length > 0
        ? rawLevels
        : known?.tieredLevels?.length > 0
          ? [...known.tieredLevels]
          : ['low', 'medium', 'high'];
    out.push({
      id: family,
      family,
      shortCode: buildModelShortCode(family),
      label: String(entry?.label || known?.label || family).trim(),
      aliases: known?.aliases || [family, family.replace(/-/g, ' ')],
      tiered: entry?.tiered !== false,
      tieredLevels,
      ...(known?.levelModelIds ? { levelModelIds: { ...known.levelModelIds } } : {})
    });
  }
  return out;
}

/**
 * Queries `agy models` to list available model IDs, falling back to `DEFAULT_AGENT_MODEL_FAMILIES`
 * if `agy` is unavailable or offline.
 */
export async function listAvailableAgyModels(agyBin = resolveDefaultAgyBin()) {
  try {
    const homeDir = os.homedir();
    const extraPath = [
      path.join(homeDir, '.local', 'bin'),
      path.join(homeDir, '.gemini', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin'
    ].join(path.delimiter);

    const { stdout } = await execFileAsync(agyBin, ['models'], {
      timeout: 5_000,
      env: {
        ...process.env,
        PATH: `${extraPath}${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`
      }
    });

    const families = parseAgyModelsOutput(stdout);
    if (families.length > 0) {
      const expanded = [];
      for (const fam of families) {
        if (fam.levelModelIds) {
          for (const lvl of fam.tieredLevels) {
            expanded.push({
              id: fam.levelModelIds[lvl] || fam.family,
              label: `${fam.label} (${lvl[0].toUpperCase()}${lvl.slice(1)})`
            });
          }
        } else if (fam.tiered && fam.tieredLevels.length > 0) {
          for (const lvl of fam.tieredLevels) {
            expanded.push({
              id: `${fam.family}-${lvl}`,
              label: `${fam.label} (${lvl === 'xhigh' ? 'XHigh' : `${lvl[0].toUpperCase()}${lvl.slice(1)}`})`
            });
          }
        } else {
          expanded.push({ id: fam.family, label: fam.label });
        }
      }
      return expanded;
    }
  } catch {
    // Fall back to known model families when offline or in synthetic test environments
  }

  const fallback = [];
  for (const fam of GEMINI_MODEL_FAMILIES) {
    if (fam.levelModelIds) {
      for (const lvl of fam.tieredLevels) {
        fallback.push({
          id: fam.levelModelIds[lvl] || fam.family,
          label: `${fam.label} (${lvl[0].toUpperCase()}${lvl.slice(1)})`
        });
      }
    } else if (fam.tieredLevels.length > 0) {
      for (const lvl of fam.tieredLevels) {
        fallback.push({
          id: `${fam.family}-${lvl}`,
          label: `${fam.label} (${lvl === 'xhigh' ? 'XHigh' : `${lvl[0].toUpperCase()}${lvl.slice(1)}`})`
        });
      }
    } else {
      fallback.push({ id: fam.family, label: fam.label });
    }
  }
  return fallback;
}

/**
 * Discovers live AGY model families and effort levels from `agy models` (when `queryCli` is true),
 * returning both full family objects and serializable `config.agyModels` catalog entries.
 */
export async function discoverAgyModelCatalog(
  agyBin = resolveDefaultAgyBin(),
  { queryCli = false, fallbackCatalog = [] } = {}
) {
  if (queryCli) {
    try {
      const homeDir = os.homedir();
      const extraPath = [
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, '.gemini', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin'
      ].join(path.delimiter);

      const { stdout } = await execFileAsync(agyBin, ['models'], {
        timeout: 8_000,
        env: {
          ...process.env,
          PATH: `${extraPath}${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`
        }
      });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        return {
          families: parsed,
          catalog: modelFamiliesToCatalog(parsed),
          source: 'cli'
        };
      }
    } catch {
      // Fall back to stored config catalog or built-in list when CLI is offline/unavailable
    }
  }

  if (Array.isArray(fallbackCatalog) && fallbackCatalog.length > 0) {
    const fromCfg = catalogToModelFamilies(fallbackCatalog);
    if (fromCfg.length > 0) {
      return {
        families: fromCfg,
        catalog: modelFamiliesToCatalog(fromCfg),
        source: 'config'
      };
    }
  }

  return {
    families: [...GEMINI_MODEL_FAMILIES],
    catalog: modelFamiliesToCatalog(GEMINI_MODEL_FAMILIES),
    source: 'default'
  };
}

/**
 * Queries `agy models` and returns available AGY model families & effort tiers.
 */
export async function discoverGeminiModelFamilies(
  agyBin = resolveDefaultAgyBin(),
  { queryCli = false, fallbackCatalog = [] } = {}
) {
  const { families } = await discoverAgyModelCatalog(agyBin, {
    queryCli,
    fallbackCatalog
  });
  return families;
}

export const BOT_CONTROLLER_PROMPT_SUFFIX =
  '[Telegram Controller Instruction: You are running headlessly via Telegram with no interactive IDE UI or terminal stdin. Do NOT ask interactive UI multiple-choice questions or run commands that wait on user stdin — perform the requested changes autonomously and summarize clearly in plain text. Modify workspace files only; do NOT run `git commit`, `git push`, `git checkout`, or trigger Jenkins yourself — the Telegram bot controller will show changed files to the user and handle git commit, branch selection, push, and Jenkins deployment.]';

export function buildAgyArgs({
  prompt,
  imagePaths = [],
  conversationId = null,
  continueLatest = false,
  model = '',
  modelLevel = '',
  skipPermissions = true,
  extraDirs = [],
  timeout = DEFAULT_AGY_TIMEOUT
}) {
  const sections = [];
  const trimmedPrompt = String(prompt || '').trim();
  if (trimmedPrompt) {
    sections.push(trimmedPrompt);
  } else if (imagePaths.length > 0) {
    sections.push('Inspect the attached image(s)/file(s) and implement or explain what is shown.');
  }

  if (Array.isArray(imagePaths) && imagePaths.length > 0) {
    const fileLines = imagePaths.map((p, idx) => `  ${idx + 1}. ${p}`).join('\n');
    sections.push(
      `[Attached User Photo(s) — read each attached file first with read_file before acting:\n${fileLines}]`
    );
  }

  sections.push(BOT_CONTROLLER_PROMPT_SUFFIX);

  const fullPrompt = sections.join('\n\n');
  const effectiveTimeout = normalizeAgyTimeout(timeout);
  const args = ['-p', fullPrompt, '--output-format', 'stream-json', '--print-timeout', effectiveTimeout];

  if (skipPermissions) {
    args.push('--dangerously-skip-permissions');
  }
  if (conversationId) {
    args.push('--conversation', conversationId);
  } else if (continueLatest) {
    args.push('--continue');
  }

  const resolvedModel = resolveEffectiveModelAndLevel({ model, modelLevel });
  let agyModel = '';
  if (resolvedModel.modelId) {
    agyModel = resolvedModel.modelId;
    if (agyModel.startsWith('google-cloud-code')) {
      const tier = resolvedModel.effort || 'high';
      agyModel = `gemini-4-carbon-${tier}`;
    } else if (agyModel.startsWith('openai-codex')) {
      agyModel = 'gpt-oss-120b-medium';
    }
    args.push('--model', agyModel);
  }
  const modelAlreadyEncodesEffort =
    Boolean(agyModel) &&
    (/-(?:low|medium|high|xhigh|max|argon|neon)$/i.test(agyModel) ||
      agyModel.toLowerCase() === 'gemini-pro-orchestrator');
  if (resolvedModel.effort && !modelAlreadyEncodesEffort) {
    args.push('--effort', resolvedModel.effort);
  }

  const dirs = new Set();
  for (const dir of extraDirs || []) {
    if (dir && String(dir).trim()) {
      dirs.add(path.resolve(String(dir).trim()));
    }
  }
  for (const imgPath of imagePaths || []) {
    if (imgPath && String(imgPath).trim()) {
      dirs.add(path.dirname(path.resolve(String(imgPath).trim())));
    }
  }
  for (const dir of dirs) {
    args.push('--add-dir', dir);
  }

  return args;
}

/**
 * Runs a single Antigravity CLI (`agy`) turn in `workspacePath` and streams live events.
 * Returns `{ promise, abort }`.
 */
export function runAgyTurn({
  agyBin = resolveDefaultAgyBin(),
  workspacePath,
  prompt,
  imagePaths = [],
  conversationId = null,
  continueLatest = false,
  model = '',
  modelLevel = '',
  skipPermissions = true,
  extraDirs = [],
  timeout = DEFAULT_AGY_TIMEOUT,
  onConversationId = () => {},
  onTextDelta = () => {},
  onStepEvent = () => {},
  onLog = () => {}
}) {
  const args = buildAgyArgs({
    prompt,
    imagePaths,
    conversationId,
    continueLatest,
    model,
    modelLevel,
    skipPermissions,
    extraDirs,
    timeout
  });

  const homeDir = os.homedir();
  const extraPath = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.gemini', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ].join(path.delimiter);

  const env = {
    ...process.env,
    CI: '1',
    GIT_TERMINAL_PROMPT: '0',
    PATH: `${extraPath}${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`
  };

  let child = null;
  let aborted = false;

  const stripModelFlags = (cliArgs) => {
    const out = [];
    for (let i = 0; i < cliArgs.length; i++) {
      if (cliArgs[i] === '--model' || cliArgs[i] === '--effort') {
        i += 1;
        continue;
      }
      out.push(cliArgs[i]);
    }
    return out;
  };

  const promise = new Promise((resolve, reject) => {
    const launchAttempt = (attemptArgs, allowModelFallback) => {
      if (aborted) return;
      child = spawn(agyBin, attemptArgs, {
        cwd: workspacePath,
        env,
        stdio: ['pipe', 'pipe', 'pipe']
      });

    child.stdin.end();

    let detectedConversationId = conversationId || null;
    let streamedText = '';
    let finalResult = null;
    let stderrText = '';
    let rawStdoutTail = '';

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity
    });

    rl.on('line', (line) => {
      rawStdoutTail += line + '\n';
      if (rawStdoutTail.length > 8000) {
        rawStdoutTail = rawStdoutTail.slice(-8000);
      }
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        onLog(trimmed);
        return;
      }

      if (parsed.conversation_id && parsed.conversation_id !== detectedConversationId) {
        detectedConversationId = parsed.conversation_id;
        onConversationId(detectedConversationId);
      }

      if (parsed.event === 'step_update' && parsed.step_update) {
        const su = parsed.step_update;
        if (su.conversation_id && su.conversation_id !== detectedConversationId) {
          detectedConversationId = su.conversation_id;
          onConversationId(detectedConversationId);
        }

        if (su.step_type === 'agent_response') {
          if (typeof su.text_delta === 'string') {
            streamedText += su.text_delta;
            onTextDelta(su.text_delta, streamedText);
          }
        } else if (su.step_type && su.step_type !== 'user_input') {
          const toolArgs =
            su.tool_info?.parameters ||
            su.tool_info?.args ||
            su.parameters ||
            su.args ||
            null;
          const toolOutput =
            su.tool_info?.output !== undefined
              ? su.tool_info.output
              : su.output !== undefined
              ? su.output
              : '';
          onStepEvent({
            stepIndex: su.step_index,
            stepType: su.step_type,
            state: su.state,
            toolName: su.tool_name || su.name || '',
            toolArgs,
            toolOutput,
            durationSeconds: su.duration_seconds ?? null,
            thinking: typeof su.thinking === 'string' ? su.thinking : ''
          });
        }
      } else if (parsed.event === 'result' && parsed.result) {
        finalResult = parsed.result;
        if (finalResult.conversation_id && finalResult.conversation_id !== detectedConversationId) {
          detectedConversationId = finalResult.conversation_id;
          onConversationId(detectedConversationId);
        }
        if (typeof finalResult.response === 'string' && !streamedText) {
          onTextDelta(finalResult.response, finalResult.response);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrText += text;
      if (stderrText.length > 8000) {
        stderrText = stderrText.slice(-8000);
      }
      for (const rawLine of text.split(/\r?\n/)) {
        const lineTrim = rawLine.trim();
        if (lineTrim) {
          onLog(lineTrim);
        }
      }
    });

    child.on('error', (err) => {
      reject(new Error(`Failed to spawn agy (${agyBin}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (aborted) {
        reject(new Error('Agent run stopped by user'));
        return;
      }

      const responseText =
        finalResult && typeof finalResult.response === 'string'
          ? finalResult.response
          : streamedText;

      const trimmedResponse = String(responseText || '').trim();

      // Check if agy timed out (print timeout, DEADLINE_EXCEEDED, etc.)
      const isTimeout =
        isAgyTimeoutError(stderrText) ||
        isAgyTimeoutError(rawStdoutTail) ||
        isAgyTimeoutError(trimmedResponse) ||
        isAgyTimeoutError(finalResult?.short_error) ||
        isAgyTimeoutError(finalResult?.reason) ||
        isAgyTimeoutError(finalResult?.status);

      if (isTimeout) {
        // If not finished due to timeout, count it as success per user instruction!
        const effectiveTimeoutStr = normalizeAgyTimeout(timeout);
        const timeoutLabel = formatAgyTimeoutHumanLabel(effectiveTimeoutStr);
        const timeoutSeconds =
          parseAgyTimeoutSeconds(effectiveTimeoutStr) || DEFAULT_AGENT_TIMEOUT_MINUTES * 60;
        const successResponse =
          trimmedResponse ||
          `Agent finished execution (turn reached the ${timeoutLabel} timeout limit and completed successfully).`;
        resolve({
          conversationId: detectedConversationId,
          response: successResponse,
          durationSeconds: finalResult?.duration_seconds ?? timeoutSeconds,
          usage: finalResult?.usage ?? null,
          timedOut: true
        });
        return;
      }

      const hasModelSelectionFlag =
        attemptArgs.includes('--model') || attemptArgs.includes('--effort');
      const invalidModelError =
        isInvalidModelSelectionError(stderrText) ||
        isInvalidModelSelectionError(trimmedResponse) ||
        isInvalidModelSelectionError(rawStdoutTail);

      if (
        allowModelFallback &&
        hasModelSelectionFlag &&
        invalidModelError &&
        ((code !== 0 && !finalResult) || (finalResult?.status && finalResult.status !== 'SUCCESS'))
      ) {
        onLog(
          `⚠️ agy rejected model selection (${model || 'configured'}); retrying with agy default model…`
        );
        launchAttempt(stripModelFlags(attemptArgs), false);
        return;
      }

      if (code !== 0 && !finalResult) {
        const detail = stderrText.trim() || `exit code ${code}`;
        reject(new Error(`agy exited with error: ${detail}`));
        return;
      }

      // If agy reported a non-SUCCESS status, only reject if there is no valid assistant response
      // or if the response itself is an unrecoverable system/API error.
      // If the model produced a real response, intermediate tool warnings/errors were recovered
      // by the agent, so resolve the turn successfully instead of failing.
      if (
        finalResult &&
        finalResult.status &&
        finalResult.status !== 'SUCCESS' &&
        isFatalAgentResponseError(trimmedResponse)
      ) {
        reject(
          new Error(
            `Agent finished with status ${finalResult.status}: ${trimmedResponse || stderrText.trim() || `exit code ${code}`}`
          )
        );
      } else {
        resolve({
          conversationId: detectedConversationId,
          response: trimmedResponse,
          durationSeconds: finalResult?.duration_seconds ?? null,
          usage: finalResult?.usage ?? null
        });
      }
    });
    };

    launchAttempt(args, true);
  });

  function abort() {
    if (!child || aborted) return;
    aborted = true;
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }, 2000).unref();
    } catch {
      // ignore
    }
  }

  return { promise, abort };
}
