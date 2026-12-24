import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import {
  resolveDefaultAgyBin,
  normalizeAgyTimeout,
  normalizeAgentTimeoutMinutes,
  isAgyTimeoutDisabled,
  DEFAULT_AGY_TIMEOUT,
  DEFAULT_AGENT_TIMEOUT_MINUTES,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_MODEL_ID,
  DEFAULT_AGY_MODEL_LEVEL,
  VALID_MODEL_LEVELS,
  modelFamiliesToCatalog
} from './agy-runner.mjs';
import { isExecutableFile, resolveDefaultAiderBin, resolveDefaultCodexBin, resolveDefaultCloudCodeBin } from './agent-runner.mjs';

export const INITIAL_WORKSPACES_SEED = [];

/**
 * Returns the default Antigravity CLI (`agy`) brain directory (`~/.gemini/antigravity-cli/brain`).
 * Note: Desktop Antigravity IDE uses `~/.gemini/antigravity/brain`, whose trajectories are NOT in
 * the headless `agy` CLI trajectory store (`~/.gemini/antigravity-cli/conversations/*.db`).
 */
export function resolveDefaultAgyBrainDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
}

export function resolveLegacyDesktopBrainDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'antigravity', 'brain');
}

/**
 * Expands leading `~` and strips surrounding quotes (e.g. when dragging folders into Terminal).
 */
export function expandUserPath(rawInput) {
  let cleaned = String(rawInput || '').trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return '';
  if (cleaned === '~') return os.homedir();
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.resolve(os.homedir(), cleaned.slice(2));
  }
  return path.resolve(cleaned);
}

/**
 * Returns candidate parent directories to scan when suggesting unregistered workspaces.
 */
export function getCandidateScanRoots(configuredWorkspaces = []) {
  const home = os.homedir();
  const roots = new Set();

  for (const ws of configuredWorkspaces || []) {
    if (ws?.path) {
      roots.add(path.dirname(path.resolve(ws.path)));
    }
  }

  for (const rel of ['code', 'projects', 'workspace', 'workspaces', 'dev', 'src']) {
    roots.add(path.join(home, rel));
  }

  return [...roots];
}

/**
 * Returns local calendar date formatted as `YYYY-MM-DD` for daily password expiration.
 */
export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Extracts `def name = 'foo'` or `name = 'foo'` from a Jenkinsfile if present.
 */
export function parseJenkinsfileJobName(jenkinsfileContent) {
  if (!jenkinsfileContent) return null;
  const match = jenkinsfileContent.match(/^\s*(?:def\s+)?name\s*=\s*['"]([^'"]+)['"]/m);
  return match ? match[1].trim() : null;
}

/**
 * Scans a workspace directory to discover git repositories (either the root itself
 * or immediate child directories) and extracts default Jenkins job names from Jenkinsfiles.
 */
export async function discoverWorkspaceRepos(
  workspacePath,
  existingRepoOverrides = {},
  presetRepoJobs = null,
  extraDirs = []
) {
  const resolvedRoot = workspacePath ? expandUserPath(workspacePath) : '';
  const repos = [];

  async function inspectCandidate(repoDir, relName) {
    if (!repoDir) return;
    const normalizedDir = path.resolve(repoDir);
    if (repos.some((r) => path.resolve(r.path) === normalizedDir)) {
      return;
    }
    const gitMarker = path.join(repoDir, '.git');
    try {
      await fsp.access(gitMarker);
    } catch {
      return;
    }

    let detectedJob = null;
    const jenkinsfilePath = path.join(repoDir, 'Jenkinsfile');
    try {
      const content = await fsp.readFile(jenkinsfilePath, 'utf8');
      detectedJob = parseJenkinsfileJobName(content);
    } catch {
      // Shared library or repo without Jenkinsfile
    }

    const prev = existingRepoOverrides[relName] || {};

    let jenkinsJob;
    let deployEnabled;

    if (presetRepoJobs && Object.prototype.hasOwnProperty.call(presetRepoJobs, relName)) {
      jenkinsJob = prev.jenkinsJob || presetRepoJobs[relName] || '';
      deployEnabled =
        prev.deployEnabled !== undefined ? Boolean(prev.deployEnabled) : Boolean(jenkinsJob);
    } else {
      jenkinsJob = prev.jenkinsJob !== undefined ? prev.jenkinsJob : (detectedJob || '');
      deployEnabled =
        prev.deployEnabled !== undefined
          ? Boolean(prev.deployEnabled)
          : Boolean(detectedJob || prev.jenkinsJob);
    }

    const resolvedStagingJobs = Array.isArray(prev.jenkinsJobs) && prev.jenkinsJobs.length > 0
      ? prev.jenkinsJobs
      : (jenkinsJob ? [jenkinsJob] : []);
    const resolvedProdJobs = Array.isArray(prev.prodJenkinsJobs) && prev.prodJenkinsJobs.length > 0
      ? prev.prodJenkinsJobs
      : (prev.prodJenkinsJob ? [prev.prodJenkinsJob] : []);

    repos.push({
      name: relName,
      path: prev.path ? expandUserPath(prev.path) : repoDir,
      jenkinsJob,
      prodJenkinsJob: prev.prodJenkinsJob || '',
      jenkinsJobs: resolvedStagingJobs,
      prodJenkinsJobs: resolvedProdJobs,
      branch: prev.branch || '',
      stagingCommand: prev.stagingCommand || '',
      prodCommand: prev.prodCommand || '',
      noOrigin: Boolean(prev.noOrigin),
      deployEnabled
    });
  }

  const IGNORED_SCAN_DIRS = new Set([
    'node_modules',
    'Pods',
    'Carthage',
    'DerivedData',
    'build',
    'dist',
    'target',
    'vendor',
    'venv',
    '.venv',
    '__pycache__'
  ]);

  async function scanDirUpToTwoLevels(baseDir) {
    if (!baseDir) return;
    const countBefore = repos.length;
    await inspectCandidate(baseDir, path.basename(baseDir));

    const level1Subdirs = [];
    try {
      const entries = await fsp.readdir(baseDir, { withFileTypes: true });
      const sorted = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !IGNORED_SCAN_DIRS.has(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of sorted) {
        const childPath = path.join(baseDir, entry.name);
        const beforeChild = repos.length;
        await inspectCandidate(childPath, entry.name);
        if (repos.length === beforeChild) {
          level1Subdirs.push({ name: entry.name, path: childPath });
        }
      }
    } catch {
      // Ignore missing directory in synthetic tests
      return;
    }

    // If no .git repository was detected at root or level 1, verify 2nd-level subdirectories
    if (repos.length === countBefore) {
      for (const sub of level1Subdirs) {
        try {
          const subEntries = await fsp.readdir(sub.path, { withFileTypes: true });
          const subSorted = subEntries
            .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !IGNORED_SCAN_DIRS.has(e.name))
            .sort((a, b) => a.name.localeCompare(b.name));

          for (const grandchild of subSorted) {
            const grandchildPath = path.join(sub.path, grandchild.name);
            const candidateName = repos.some((r) => r.name === grandchild.name)
              ? `${sub.name}/${grandchild.name}`
              : grandchild.name;
            await inspectCandidate(grandchildPath, candidateName);
          }
        } catch {}
      }
    }
  }

  if (resolvedRoot) {
    await scanDirUpToTwoLevels(resolvedRoot);
  }

  if (Array.isArray(extraDirs)) {
    for (const extraDir of extraDirs) {
      const resolvedExtra = expandUserPath(extraDir);
      if (!resolvedExtra) continue;
      await scanDirUpToTwoLevels(resolvedExtra);
    }
  }

  return repos;
}

/**
 * Scans parent directories to suggest candidate IDE workspaces in Telegram.
 */
export async function scanCandidateWorkspaces(
  roots = getCandidateScanRoots(),
  alreadyConfiguredPaths = new Set()
) {
  const candidates = [];
  const seen = new Set([...alreadyConfiguredPaths].map((p) => path.resolve(p)));

  for (const root of roots) {
    let entries;
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const fullPath = path.resolve(root, entry.name);
      if (seen.has(fullPath)) continue;

      const repos = await discoverWorkspaceRepos(fullPath);
      if (repos.length > 0) {
        seen.add(fullPath);
        candidates.push({
          name: entry.name,
          path: fullPath,
          repoCount: repos.length,
          jenkinsJobs: repos.filter((r) => r.jenkinsJob).map((r) => r.jenkinsJob)
        });
      }
    }
  }

  return candidates.sort((a, b) => a.name.localeCompare(b.name));
}

export function slugifyWorkspaceId(name) {
  const base = String(name || 'workspace')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `ws-${crypto.randomBytes(3).toString('hex')}`;
}

function parseAllowedUserIds(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export class ConfigStore {
  #saveStateQueue = Promise.resolve();

  constructor(dataDir) {
    this.dataDir = dataDir;
    this.uploadsDir = path.join(dataDir, 'uploads');
    this.configFile = path.join(dataDir, 'config.json');
    this.stateFile = path.join(dataDir, 'state.json');
    this.config = null;
    this.state = null;
    this.lastConfigMtimeMs = 0;
    this.runSessionId = crypto.randomUUID();
    this.runtimePassword = '';
  }

  setRuntimePassword(password, { preserveUnlockedSessions = false } = {}) {
    const cleaned = String(password || '').trim();
    if (!cleaned) {
      throw new Error('Session password cannot be empty');
    }
    this.runtimePassword = cleaned;
    const nextRunSessionId = crypto.randomUUID();
    if (preserveUnlockedSessions && this.state?.userSessions) {
      for (const [, sess] of Object.entries(this.state.userSessions)) {
        if (sess && typeof sess === 'object' && sess.unlockedRunId) {
          sess.unlockedRunId = nextRunSessionId;
        }
      }
    }
    this.runSessionId = nextRunSessionId;
  }

  #normalizeConfigShape() {
    const defaultBrainDir = resolveDefaultAgyBrainDir();
    const legacyDesktopBrainDir = resolveLegacyDesktopBrainDir();

    // Password is entered fresh on every `npm start` run and never stored on disk
    delete this.config.password;
    delete this.config.pin;
    delete this.config.sessionSecret;

    if (process.env.TELEGRAM_BOT_TOKEN) {
      this.config.telegramBotToken = process.env.TELEGRAM_BOT_TOKEN.trim();
    } else if (typeof this.config.telegramBotToken !== 'string') {
      this.config.telegramBotToken = '';
    }
    if (process.env.TELEGRAM_API_BASE_URL) {
      this.config.telegramApiBaseUrl = process.env.TELEGRAM_API_BASE_URL.trim();
    } else if (!this.config.telegramApiBaseUrl) {
      this.config.telegramApiBaseUrl = 'https://api.telegram.org';
    }
    if (process.env.ALLOWED_TELEGRAM_USER_IDS) {
      this.config.allowedUserIds = parseAllowedUserIds(process.env.ALLOWED_TELEGRAM_USER_IDS);
    } else if (!Array.isArray(this.config.allowedUserIds)) {
      this.config.allowedUserIds = [];
    }
    if (!Array.isArray(this.config.suspendedUsers)) {
      this.config.suspendedUsers = [];
    }
    this.config.defaultHistoryCount = 20;
    if (!this.config.agyBin || !isExecutableFile(this.config.agyBin)) {
      this.config.agyBin = isExecutableFile(process.env.AGY_BIN) ? process.env.AGY_BIN : resolveDefaultAgyBin();
    }
    if (this.config.aiderBin === undefined || this.config.aiderBin === 'aider' || !isExecutableFile(this.config.aiderBin)) {
      this.config.aiderBin = isExecutableFile(process.env.AIDER_BIN) ? process.env.AIDER_BIN : resolveDefaultAiderBin();
    }
    if (this.config.codexBin === undefined || this.config.codexBin === 'codex' || !isExecutableFile(this.config.codexBin)) {
      this.config.codexBin = isExecutableFile(process.env.CODEX_BIN) ? process.env.CODEX_BIN : resolveDefaultCodexBin();
    }
    if (this.config.cloudCodeBin === undefined || this.config.cloudCodeBin === 'cloud-code' || !isExecutableFile(this.config.cloudCodeBin)) {
      this.config.cloudCodeBin = isExecutableFile(process.env.CLOUD_CODE_BIN) ? process.env.CLOUD_CODE_BIN : resolveDefaultCloudCodeBin();
    }
    if (!this.config.agentEngine || this.config.agentEngine === 'auto') {
      this.config.agentEngine = process.env.AGENT_ENGINE || 'agy';
    }
    const resolvedTimeoutMinutes = normalizeAgentTimeoutMinutes(
      this.config.agentTimeoutMinutes,
      process.env.AGENT_TIMEOUT || this.config.agentTimeout || ''
    );
    this.config.agentTimeoutMinutes = resolvedTimeoutMinutes;
    this.config.agentTimeout = resolvedTimeoutMinutes === 0 ? '0s' : `${resolvedTimeoutMinutes}m0s`;
    if (process.env.DEEPSEEK_API_KEY && !this.config.deepseekApiKey) {
      this.config.deepseekApiKey = process.env.DEEPSEEK_API_KEY.trim();
    } else if (typeof this.config.deepseekApiKey !== 'string') {
      this.config.deepseekApiKey = '';
    }
    if (process.env.OPENAI_API_KEY && !this.config.openaiApiKey) {
      this.config.openaiApiKey = process.env.OPENAI_API_KEY.trim();
    } else if (typeof this.config.openaiApiKey !== 'string') {
      this.config.openaiApiKey = '';
    }
    if (process.env.ANTHROPIC_API_KEY && !this.config.anthropicApiKey) {
      this.config.anthropicApiKey = process.env.ANTHROPIC_API_KEY.trim();
    } else if (typeof this.config.anthropicApiKey !== 'string') {
      this.config.anthropicApiKey = '';
    }
    if (
      (process.env.QWEN_API_KEY || process.env.DASHSCOPE_API_KEY) &&
      !this.config.qwenApiKey
    ) {
      this.config.qwenApiKey = (process.env.QWEN_API_KEY || process.env.DASHSCOPE_API_KEY).trim();
    } else if (typeof this.config.qwenApiKey !== 'string') {
      this.config.qwenApiKey = '';
    }
    if (process.env.CUSTOM_API_BASE_URL && !this.config.customApiBaseUrl) {
      this.config.customApiBaseUrl = process.env.CUSTOM_API_BASE_URL.trim();
    } else if (typeof this.config.customApiBaseUrl !== 'string') {
      this.config.customApiBaseUrl = '';
    }
    if (process.env.CUSTOM_API_KEY && !this.config.customApiKey) {
      this.config.customApiKey = process.env.CUSTOM_API_KEY.trim();
    } else if (typeof this.config.customApiKey !== 'string') {
      this.config.customApiKey = '';
    }
    if (process.env.ANTIGRAVITY_BRAIN_DIR) {
      this.config.antigravityBrainDir = process.env.ANTIGRAVITY_BRAIN_DIR;
    } else if (
      !this.config.antigravityBrainDir ||
      path.resolve(this.config.antigravityBrainDir) === path.resolve(legacyDesktopBrainDir)
    ) {
      this.config.antigravityBrainDir = defaultBrainDir;
    }
    if (typeof this.config.defaultModel !== 'string') {
      this.config.defaultModel = process.env.DEFAULT_AGENT_MODEL || DEFAULT_AGY_MODEL;
    }
    if (typeof this.config.defaultModelLevel !== 'string') {
      this.config.defaultModelLevel = process.env.DEFAULT_AGENT_MODEL_LEVEL || DEFAULT_AGY_MODEL_LEVEL;
    }
    if (this.config.defaultModelLevel) {
      const normDefaultLvl = this.config.defaultModelLevel.trim().toLowerCase();
      this.config.defaultModelLevel = VALID_MODEL_LEVELS.includes(normDefaultLvl)
        ? normDefaultLvl
        : 'high';
    }
    this.config.agyModels = Array.isArray(this.config.agyModels)
      ? modelFamiliesToCatalog(this.config.agyModels)
      : [];
    if (this.config.skipPermissions === undefined) {
      this.config.skipPermissions = true;
    }
    if (!this.config.jenkins) {
      this.config.jenkins = {
        baseUrl: '',
        username: '',
        apiToken: '',
        jobPrefix: '',
        insecureTls: false,
        pollIntervalMs: 3000,
        buildTimeoutMs: 25 * 60 * 1000
      };
    }
    if (process.env.JENKINS_BASE_URL && !this.config.jenkins.baseUrl) {
      this.config.jenkins.baseUrl = process.env.JENKINS_BASE_URL.trim();
    }
    if (process.env.JENKINS_USER && !this.config.jenkins.username) {
      this.config.jenkins.username = process.env.JENKINS_USER.trim();
    }
    if (process.env.JENKINS_API_TOKEN && !this.config.jenkins.apiToken) {
      this.config.jenkins.apiToken = process.env.JENKINS_API_TOKEN.trim();
    }
    if (
      process.env.JENKINS_JOB_PREFIX !== undefined &&
      process.env.JENKINS_JOB_PREFIX !== '' &&
      !this.config.jenkins.jobPrefix
    ) {
      this.config.jenkins.jobPrefix = process.env.JENKINS_JOB_PREFIX.trim();
    }
    if (!this.config.github) {
      this.config.github = {
        token: '',
        owner: ''
      };
    }
    if (process.env.GITHUB_TOKEN && !this.config.github.token) {
      this.config.github.token = process.env.GITHUB_TOKEN.trim();
    }
    if (process.env.GITHUB_OWNER && !this.config.github.owner) {
      this.config.github.owner = process.env.GITHUB_OWNER.trim();
    }
    this.config.githubToken = this.config.github.token || this.config.githubToken || '';
    this.config.githubOwner = this.config.github.owner || this.config.githubOwner || '';

    if (!this.config.googleCloud) {
      this.config.googleCloud = {
        projectId: '',
        serviceAccountKey: '',
        region: 'us-central1'
      };
    }
    if (process.env.GCP_PROJECT_ID && !this.config.googleCloud.projectId) {
      this.config.googleCloud.projectId = process.env.GCP_PROJECT_ID.trim();
    }
    if (process.env.GCP_KEY && !this.config.googleCloud.serviceAccountKey) {
      this.config.googleCloud.serviceAccountKey = process.env.GCP_KEY.trim();
    }
    if (process.env.GCP_REGION && !this.config.googleCloud.region) {
      this.config.googleCloud.region = process.env.GCP_REGION.trim();
    }
    this.config.gcpProjectId = this.config.googleCloud.projectId || this.config.gcpProjectId || '';
    this.config.gcpKey = this.config.googleCloud.serviceAccountKey || this.config.gcpKey || '';
    this.config.gcpRegion = this.config.googleCloud.region || this.config.gcpRegion || 'us-central1';

    if (!Array.isArray(this.config.workspaces)) {
      this.config.workspaces = [];
    }

    for (const ws of this.config.workspaces) {
      const fallbackSlug = slugifyWorkspaceId(
        ws.label || ws.name || path.basename(String(ws.path || 'workspace'))
      );
      ws.id = String(ws.id || fallbackSlug).trim();
      ws.label = String(ws.label || ws.name || ws.id).trim();
      delete ws.name;

      if (!Array.isArray(ws.jenkinsJobs)) {
        ws.jenkinsJobs = [];
      }
      if (!Array.isArray(ws.prodJenkinsJobs)) {
        ws.prodJenkinsJobs = [];
      }
      if (!Array.isArray(ws.extraDirs)) {
        ws.extraDirs = [];
      }
      if (typeof ws.buildRules !== 'string') {
        ws.buildRules = ws.buildRules == null ? '' : String(ws.buildRules);
      }
      if (typeof ws.branch !== 'string') {
        ws.branch = ws.branch == null ? '' : String(ws.branch).trim();
      } else {
        ws.branch = ws.branch.trim();
      }
      ws.historyCount = null;
      if (typeof ws.model !== 'string') {
        ws.model = '';
      }
      if (typeof ws.modelLevel !== 'string') {
        ws.modelLevel = '';
      } else if (ws.modelLevel.trim()) {
        const normLvl = ws.modelLevel.trim().toLowerCase();
        ws.modelLevel = VALID_MODEL_LEVELS.includes(normLvl) ? normLvl : 'high';
      }
      const rawEngine = String(ws.engine || '').trim().toLowerCase();
      ws.engine = ['agy', 'aider', 'codex', 'cloudcode', 'direct-api'].includes(rawEngine) ? rawEngine : 'agy';

      if (typeof ws.ciProvider !== 'string' || !ws.ciProvider.trim()) {
        const hasJenkins =
          (ws.jenkinsJobs && ws.jenkinsJobs.length > 0) ||
          (ws.prodJenkinsJobs && ws.prodJenkinsJobs.length > 0) ||
          (ws.repos && ws.repos.some((r) => r.jenkinsJob || r.prodJenkinsJob));
        const hasGithub = Boolean(ws.githubRepo || ws.githubWorkflow || (ws.repos && ws.repos.some((r) => r.githubWorkflow)));
        const hasGcp = Boolean(ws.gcpTrigger || (ws.repos && ws.repos.some((r) => r.gcpTrigger)));
        ws.ciProvider = hasGithub ? 'github' : (hasGcp ? 'google' : (hasJenkins ? 'jenkins' : 'none'));
      } else {
        const normCi = ws.ciProvider.trim().toLowerCase();
        ws.ciProvider = ['jenkins', 'github', 'google', 'none'].includes(normCi) ? normCi : 'none';
      }
      ws.autoApproveCommits = Boolean(ws.autoApproveCommits);
      ws.githubRepo = String(ws.githubRepo || '').trim();
      ws.githubWorkflow = String(ws.githubWorkflow || '').trim();
      ws.prodGithubWorkflow = String(ws.prodGithubWorkflow || '').trim();
      ws.gcpTrigger = String(ws.gcpTrigger || '').trim();
      ws.prodGcpTrigger = String(ws.prodGcpTrigger || '').trim();

      if (!Array.isArray(ws.repos)) {
        ws.repos = [];
      }
      for (const r of ws.repos) {
        if (!Array.isArray(r.jenkinsJobs)) {
          r.jenkinsJobs = r.jenkinsJob ? [r.jenkinsJob] : [];
        }
        if (!Array.isArray(r.prodJenkinsJobs)) {
          r.prodJenkinsJobs = r.prodJenkinsJob ? [r.prodJenkinsJob] : [];
        }
        if (!r.jenkinsJob && r.jenkinsJobs.length > 0) {
          r.jenkinsJob = r.jenkinsJobs[0];
        }
        if (!r.prodJenkinsJob && r.prodJenkinsJobs.length > 0) {
          r.prodJenkinsJob = r.prodJenkinsJobs[0];
        }
        if (typeof r.prodJenkinsJob !== 'string') {
          r.prodJenkinsJob = '';
        } else {
          r.prodJenkinsJob = r.prodJenkinsJob.trim();
        }
        if (typeof r.ciProvider !== 'string' || !r.ciProvider.trim()) {
          r.ciProvider = r.githubWorkflow ? 'github' : (r.gcpTrigger ? 'google' : (r.jenkinsJob ? 'jenkins' : (ws.ciProvider || 'none')));
        } else {
          const normRepoCi = r.ciProvider.trim().toLowerCase();
          r.ciProvider = ['jenkins', 'github', 'google', 'none'].includes(normRepoCi) ? normRepoCi : ws.ciProvider;
        }
        r.githubRepo = String(r.githubRepo || ws.githubRepo || '').trim();
        r.githubWorkflow = String(r.githubWorkflow || '').trim();
        r.prodGithubWorkflow = String(r.prodGithubWorkflow || '').trim();
        r.gcpTrigger = String(r.gcpTrigger || '').trim();
        r.prodGcpTrigger = String(r.prodGcpTrigger || '').trim();
        r.stagingCommand = String(r.stagingCommand || '').trim();
        r.prodCommand = String(r.prodCommand || '').trim();
        if (typeof r.deployEnabled !== 'boolean') {
          r.deployEnabled = Boolean(
            r.jenkinsJob ||
              r.prodJenkinsJob ||
              r.githubWorkflow ||
              r.prodGithubWorkflow ||
              r.gcpTrigger ||
              r.prodGcpTrigger ||
              r.stagingCommand ||
              r.prodCommand
          );
        }
        r.liveUrl = String(r.liveUrl || r.stagingUrl || r.stagingLiveUrl || '').trim();
        r.prodLiveUrl = String(
          r.prodLiveUrl ||
            r.prodUrl ||
            r.productionUrl ||
            r.productionLiveUrl ||
            r.prod_live_url ||
            r.liveProdUrl ||
            ''
        ).trim();
        r.noOrigin = Boolean(r.noOrigin);
      }

      ws.liveUrl = String(ws.liveUrl || '').trim();
      ws.prodLiveUrl = String(
        ws.prodLiveUrl ||
          ws.prodUrl ||
          ws.productionUrl ||
          ws.productionLiveUrl ||
          ws.prod_live_url ||
          ws.liveProdUrl ||
          ''
      ).trim();

      const rawEnvMode = String(ws.environmentMode || '').trim().toLowerCase();
      const hasAnyProdJob =
        ws.prodJenkinsJobs.length > 0 ||
        Boolean(ws.prodGithubWorkflow || ws.prodGcpTrigger) ||
        ws.repos.some((r) =>
          Boolean(
            r.prodJenkinsJob ||
              (Array.isArray(r.prodJenkinsJobs) && r.prodJenkinsJobs.length > 0) ||
              r.prodGithubWorkflow ||
              r.prodGcpTrigger
          )
        );
      ws.environmentMode =
        rawEnvMode === 'multi'
          ? 'multi'
          : rawEnvMode === 'single'
            ? 'single'
            : hasAnyProdJob
              ? 'multi'
              : 'single';
      if (ws.environmentMode === 'single') {
        ws.prodJenkinsJobs = [];
      }
    }
  }

  async init({ seedWorkspaces = INITIAL_WORKSPACES_SEED, preserveUnlockedSessions = false } = {}) {
    await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });

    try {
      const raw = await fsp.readFile(this.configFile, 'utf8');
      this.config = JSON.parse(raw);
    } catch {
      this.config = null;
    }

    const defaultBrainDir = resolveDefaultAgyBrainDir();

    if (!this.config) {
      this.config = {
        telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
        telegramApiBaseUrl: process.env.TELEGRAM_API_BASE_URL || 'https://api.telegram.org',
        allowedUserIds: parseAllowedUserIds(process.env.ALLOWED_TELEGRAM_USER_IDS),
        defaultHistoryCount: 20,
        agyBin: isExecutableFile(process.env.AGY_BIN) ? process.env.AGY_BIN : resolveDefaultAgyBin(),
        aiderBin: isExecutableFile(process.env.AIDER_BIN) ? process.env.AIDER_BIN : resolveDefaultAiderBin(),
        codexBin: isExecutableFile(process.env.CODEX_BIN) ? process.env.CODEX_BIN : resolveDefaultCodexBin(),
        cloudCodeBin: isExecutableFile(process.env.CLOUD_CODE_BIN) ? process.env.CLOUD_CODE_BIN : resolveDefaultCloudCodeBin(),
        agentEngine: process.env.AGENT_ENGINE || 'agy',
        deepseekApiKey: process.env.DEEPSEEK_API_KEY || '',
        openaiApiKey: process.env.OPENAI_API_KEY || '',
        anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
        qwenApiKey: process.env.QWEN_API_KEY || process.env.DASHSCOPE_API_KEY || '',
        customApiBaseUrl: process.env.CUSTOM_API_BASE_URL || '',
        customApiKey: process.env.CUSTOM_API_KEY || '',
        antigravityBrainDir: process.env.ANTIGRAVITY_BRAIN_DIR || defaultBrainDir,
        agentTimeoutMinutes: normalizeAgentTimeoutMinutes(
          process.env.AGENT_TIMEOUT_MINUTES,
          process.env.AGENT_TIMEOUT || ''
        ),
        agentTimeout: normalizeAgyTimeout(process.env.AGENT_TIMEOUT || DEFAULT_AGY_TIMEOUT),
        defaultModel: process.env.DEFAULT_AGENT_MODEL || DEFAULT_AGY_MODEL_ID,
        defaultModelLevel: process.env.DEFAULT_AGENT_MODEL_LEVEL || DEFAULT_AGY_MODEL_LEVEL,
        agyModels: [],
        skipPermissions: true,
        jenkins: {
          baseUrl: process.env.JENKINS_BASE_URL || '',
          username: process.env.JENKINS_USER || '',
          apiToken: process.env.JENKINS_API_TOKEN || '',
          jobPrefix: process.env.JENKINS_JOB_PREFIX || '',
          insecureTls: false,
          pollIntervalMs: 3000,
          buildTimeoutMs: 25 * 60 * 1000
        },
        github: {
          token: process.env.GITHUB_TOKEN || '',
          owner: process.env.GITHUB_OWNER || ''
        },
        googleCloud: {
          projectId: process.env.GCP_PROJECT_ID || '',
          serviceAccountKey: process.env.GCP_KEY || '',
          region: process.env.GCP_REGION || 'us-central1'
        },
        workspaces: []
      };

      for (const seed of seedWorkspaces) {
        if (fs.existsSync(seed.path)) {
          const repos = await discoverWorkspaceRepos(seed.path, {}, seed.repoJobs || null);
          const wsId =
            seed.id || slugifyWorkspaceId(seed.label || seed.name || path.basename(seed.path));
          const wsLabel = String(seed.label || seed.name || wsId).trim();
          const prodJenkinsJobs = seed.prodJenkinsJobs ? [...seed.prodJenkinsJobs] : [];
          this.config.workspaces.push({
            id: wsId,
            label: wsLabel,
            path: seed.path,
            extraDirs: seed.extraDirs || [],
            liveUrl: seed.liveUrl || '',
            prodLiveUrl: seed.prodLiveUrl || seed.prodUrl || seed.productionUrl || '',
            environmentMode:
              seed.environmentMode === 'multi' || prodJenkinsJobs.length > 0 ? 'multi' : 'single',
            jenkinsJobs: seed.jenkinsJobs ? [...seed.jenkinsJobs] : [],
            prodJenkinsJobs,
            model: seed.model || '',
            modelLevel: seed.modelLevel || '',
            engine: seed.engine || 'agy',
            repos
          });
        }
      }
    } else {
      this.#normalizeConfigShape();
    }

    for (const ws of this.config.workspaces) {
      if (ws.path || (ws.extraDirs && ws.extraDirs.length > 0)) {
        if (!Array.isArray(ws.repos) || ws.repos.length === 0) {
          ws.repos = await discoverWorkspaceRepos(ws.path, {}, null, ws.extraDirs || []);
        } else {
          const existingPaths = new Set(ws.repos.map((r) => path.resolve(r.path)));
          const existingNames = new Set(ws.repos.map((r) => r.name));
          const existingOverrides = {};
          for (const r of ws.repos) {
            existingOverrides[r.name] = r;
          }
          const discovered = await discoverWorkspaceRepos(
            ws.path,
            existingOverrides,
            null,
            ws.extraDirs || []
          );
          for (const d of discovered) {
            const norm = path.resolve(d.path);
            if (!existingPaths.has(norm) && !existingNames.has(d.name)) {
              ws.repos.push(d);
              existingPaths.add(norm);
              existingNames.add(d.name);
            }
          }
        }
      }
    }
    await this.saveConfig();

    try {
      const rawState = await fsp.readFile(this.stateFile, 'utf8');
      this.state = JSON.parse(rawState);
    } catch {
      this.state = null;
    }

    if (!this.state || typeof this.state !== 'object') {
      this.state = {
        telegramOffset: 0,
        userSessions: {},
        workspaces: {}
      };
    }
    this.state.telegramOffset = Number(this.state.telegramOffset || 0);
    this.state.userSessions = this.state.userSessions || {};
    this.state.workspaces = this.state.workspaces || {};

    // Every new manual application run requires re-authenticating with the new startup password.
    // On automatic background/crash recovery (`preserveUnlockedSessions: true`), retain unlocked sessions.
    for (const [, sess] of Object.entries(this.state.userSessions)) {
      if (sess && typeof sess === 'object') {
        if (!preserveUnlockedSessions) {
          sess.unlockedRunId = null;
        }
        sess.inputMode = null;
        sess.inputTargetWsId = null;
        delete sess.unlockedDate;
        delete sess.historyCount;
      }
    }

    // Recover any transient running states if bot restarted mid-operation
    // without ever clearing workspace `messageQueue`,
    // and clear any Desktop IDE conversation IDs that were cached before the CLI brain dir fix.
    const cliBrainDir = resolveDefaultAgyBrainDir();
    const legacyDesktopBrainDir = resolveLegacyDesktopBrainDir();
    const isUsingDefaultCliBrain =
      path.resolve(this.config.antigravityBrainDir) === path.resolve(cliBrainDir);

    for (const [, wsState] of Object.entries(this.state.workspaces)) {
      if (!Array.isArray(wsState.messageQueue)) {
        wsState.messageQueue = [];
      }

      const prevRunningJenkins =
        wsState.runningJenkins && typeof wsState.runningJenkins === 'object'
          ? { ...wsState.runningJenkins }
          : null;

      if (
        wsState.phase === 'RUNNING_JENKINS' ||
        wsState.phase === 'RUNNING_PROD_JENKINS' ||
        wsState.phase === 'RUNNING_REVERT_JENKINS' ||
        prevRunningJenkins
      ) {
        const interruptedPhase = [
          'RUNNING_JENKINS',
          'RUNNING_PROD_JENKINS',
          'RUNNING_REVERT_JENKINS'
        ].includes(wsState.phase)
          ? wsState.phase
          : prevRunningJenkins?.phase || 'RUNNING_JENKINS';

        wsState.interruptedJenkins = {
          ...(prevRunningJenkins || {}),
          previousPhase: interruptedPhase,
          type:
            prevRunningJenkins?.type ||
            (interruptedPhase === 'RUNNING_PROD_JENKINS'
              ? 'prod'
              : interruptedPhase === 'RUNNING_REVERT_JENKINS'
                ? 'revert'
                : 'staging'),
          deployTargets: Array.isArray(prevRunningJenkins?.deployTargets)
            ? prevRunningJenkins.deployTargets
            : [],
          isAfterRevert: Boolean(
            prevRunningJenkins?.isAfterRevert || interruptedPhase === 'RUNNING_REVERT_JENKINS'
          ),
          interruptedAt: new Date().toISOString()
        };
        wsState.runningJenkins = null;
      }

      if (wsState.phase === 'RUNNING_AGENT') {
        wsState.phase = 'IDLE';
        wsState.activeTurn = null;
        wsState.lastError = 'Previous agent run was interrupted by bot restart.';
      } else if (wsState.phase === 'RUNNING_JENKINS') {
        wsState.phase = 'AWAITING_JENKINS_CHOICE';
        wsState.lastError = 'Bot restarted during Jenkins build. Choose whether to re-run Jenkins.';
      } else if (wsState.phase === 'RUNNING_REVERT_JENKINS') {
        wsState.phase = 'AWAITING_REVERT_JENKINS_CHOICE';
        wsState.lastError = 'Bot restarted during rollback Jenkins build. Choose whether to re-run Jenkins.';
      } else if (wsState.phase === 'RUNNING_PROD_JENKINS') {
        wsState.phase = 'AWAITING_OK_OR_REVERT';
        // Leave lastError clear so AWAITING_OK_OR_REVERT presents the Prod deploy / Yes / Revert
        // actions rather than misidentifying the interruption as a staging Jenkins build error.
        wsState.lastError = null;
      } else if (wsState.phase === 'AWAITING_DECISION') {
        wsState.phase = 'AWAITING_OK_OR_REVERT';
      } else if (wsState.phase === 'AWAITING_FIX_PROMPT') {
        wsState.phase = 'AWAITING_COMMIT_CHOICE';
      }

      if (
        wsState.phase === 'IDLE' &&
        !wsState.runningJenkins &&
        !wsState.interruptedJenkins &&
        wsState.deployingTurn
      ) {
        wsState.deployingTurn = null;
      }

      if (
        isUsingDefaultCliBrain &&
        typeof wsState.conversationId === 'string' &&
        wsState.conversationId &&
        !fs.existsSync(path.join(cliBrainDir, wsState.conversationId)) &&
        fs.existsSync(path.join(legacyDesktopBrainDir, wsState.conversationId))
      ) {
        wsState.conversationId = null;
        wsState.continueLatest = false;
        if (wsState.lastError && /trajectory.*not found/i.test(wsState.lastError)) {
          wsState.lastError = null;
        }
      }
    }
    await this.saveState();
  }

  /**
   * Hot-reloads `config.json` from disk if modified externally (e.g. via `npm run setup` or manual edits),
   * so background service updates take effect immediately without restarting.
   */
  async reloadConfigIfChanged() {
    try {
      const stat = await fsp.stat(this.configFile);
      if (stat.mtimeMs > this.lastConfigMtimeMs) {
        const raw = await fsp.readFile(this.configFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.config = parsed;
          this.#normalizeConfigShape();
          this.lastConfigMtimeMs = stat.mtimeMs;
          return true;
        }
      }
    } catch {
      // Ignore transient write/rename races
    }
    return false;
  }

  async saveConfig() {
    const tmp = `${this.configFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, this.configFile);
    try {
      const stat = await fsp.stat(this.configFile);
      this.lastConfigMtimeMs = stat.mtimeMs;
    } catch {
      // ignore
    }
  }

  async saveState() {
    const runWrite = async () => {
      const tmp = `${this.stateFile}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      await fsp.rename(tmp, this.stateFile);
    };
    const next = this.#saveStateQueue.then(runWrite, runWrite);
    this.#saveStateQueue = next.catch(() => {});
    return next;
  }

  getWorkspaceState(workspaceId) {
    if (!this.state.workspaces[workspaceId]) {
      this.state.workspaces[workspaceId] = {
        phase: 'SELECT_CHAT',
        conversationId: null,
        continueLatest: false,
        pendingPhotos: [],
        messageQueue: [],
        accumulatedCommits: [],
        baselineSnapshots: null,
        pendingDeltas: [],
        activeTurn: null,
        lastError: null,
        messages: [],
        history: []
      };
    }
    const st = this.state.workspaces[workspaceId];
    st.pendingPhotos = st.pendingPhotos || [];
    st.messageQueue = st.messageQueue || [];
    st.accumulatedCommits = st.accumulatedCommits || [];
    st.pendingDeltas = st.pendingDeltas || [];
    st.messages = st.messages || [];
    st.history = (st.history || []).map((h) => {
      if (!Array.isArray(h.files) || h.files.length === 0) {
        const s = new Set();
        if (Array.isArray(h.commits)) {
          for (const c of h.commits) {
            if (Array.isArray(c?.changedFiles)) {
              for (const f of c.changedFiles) if (f) s.add(f);
            }
          }
        }
        if (Array.isArray(h.revertCommits)) {
          for (const c of h.revertCommits) {
            if (Array.isArray(c?.changedFiles)) {
              for (const f of c.changedFiles) if (f) s.add(f);
            }
          }
        }
        if (Array.isArray(h.changedFiles)) {
          for (const f of h.changedFiles) if (f) s.add(f);
        }
        h.files = Array.from(s);
        h.changedFiles = h.files;
      }
      if (!Array.isArray(h.attachments)) {
        h.attachments = Array.isArray(h.photos) ? h.photos : [];
      }
      if (!Array.isArray(h.photos)) {
        h.photos = h.attachments;
      }
      return h;
    });
    return st;
  }

  getUserSession(telegramUserId) {
    const key = String(telegramUserId);
    if (!this.state.userSessions[key]) {
      this.state.userSessions[key] = {
        unlockedRunId: null,
        unlockedAt: null,
        chatId: null,
        selectedWorkspaceId: null,
        inputMode: null,
        inputTargetWsId: null,
        currentView: null,
        lastWorkspaceMenuMessageId: null,
        lastWorkspaceMenuChatId: null,
        lastSettingsMenuMessageId: null,
        lastSettingsMenuChatId: null
      };
    }
    const sess = this.state.userSessions[key];
    delete sess.unlockedDate;
    delete sess.historyCount;
    return sess;
  }

  isUserAllowed(telegramUserId) {
    const allowlist = this.config.allowedUserIds || [];
    if (allowlist.length === 0) return true;
    return allowlist.includes(String(telegramUserId));
  }

  isUserSuspended(telegramUserId) {
    const list = this.config.suspendedUsers || [];
    const uidStr = String(telegramUserId);
    return list.some((u) => (typeof u === 'string' ? u === uidStr : String(u.userId) === uidStr));
  }

  suspendUser(
    telegramUserId,
    { username = '', firstName = '', reason = 'Exceeded 5 failed password attempts', failedAttempts = 5 } = {}
  ) {
    const uidStr = String(telegramUserId);
    if (!Array.isArray(this.config.suspendedUsers)) {
      this.config.suspendedUsers = [];
    }
    const existingIdx = this.config.suspendedUsers.findIndex((u) =>
      typeof u === 'string' ? u === uidStr : String(u.userId) === uidStr
    );
    const entry = {
      userId: uidStr,
      username: username || '',
      firstName: firstName || '',
      suspendedAt: new Date().toISOString(),
      failedAttempts,
      reason
    };
    if (existingIdx !== -1) {
      this.config.suspendedUsers[existingIdx] = entry;
    } else {
      this.config.suspendedUsers.push(entry);
    }
    return entry;
  }

  unblockUser(telegramUserId) {
    const uidStr = String(telegramUserId);
    if (!Array.isArray(this.config.suspendedUsers)) {
      this.config.suspendedUsers = [];
      return false;
    }
    const initialLen = this.config.suspendedUsers.length;
    this.config.suspendedUsers = this.config.suspendedUsers.filter((u) =>
      typeof u === 'string' ? u !== uidStr : String(u.userId) !== uidStr
    );
    return this.config.suspendedUsers.length < initialLen;
  }

  unbanUser(telegramUserId) {
    return this.unblockUser(telegramUserId);
  }

  isUserUnlocked(telegramUserId) {
    if (!this.runtimePassword) return false;
    const sess = this.getUserSession(telegramUserId);
    return sess.unlockedRunId === this.runSessionId;
  }

  unlockUser(telegramUserId, now = new Date(), username = '') {
    const sess = this.getUserSession(telegramUserId);
    sess.unlockedRunId = this.runSessionId;
    sess.unlockedAt = now.toISOString();
    if (username) {
      sess.username = username;
    }
  }

  lockUser(telegramUserId) {
    const sess = this.getUserSession(telegramUserId);
    sess.unlockedRunId = null;
    sess.inputMode = null;
    sess.inputTargetWsId = null;
    sess.currentView = null;
    sess.lastWorkspaceMenuMessageId = null;
    sess.lastWorkspaceMenuChatId = null;
    sess.lastSettingsMenuMessageId = null;
    sess.lastSettingsMenuChatId = null;
  }

  verifyPassword(candidate) {
    const expected = Buffer.from(String(this.runtimePassword || ''), 'utf8');
    const actual = Buffer.from(String(candidate || ''), 'utf8');
    if (expected.length === 0 || expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }
}
