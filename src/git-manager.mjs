import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C'
};

export async function runGit(repoPath, args, { timeoutMs = 120_000, envOverrides = {} } = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd: repoPath,
    env: { ...GIT_ENV, ...envOverrides },
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    encoding: 'buffer'
  });
  return {
    stdoutBuf: stdout,
    stdout: stdout.toString('utf8'),
    stderr: stderr.toString('utf8')
  };
}

/**
 * Parses `git status --porcelain=v1 -z -uall` output buffer into file records.
 */
export function parsePorcelainZ(buf) {
  const records = [];
  if (!buf || buf.length === 0) return records;

  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    let origPath = null;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      origPath = parts[++i] || null;
    }
    records.push({ xy, path: filePath, origPath });
  }
  return records;
}

async function hashWorkingFile(repoPath, relPath) {
  const fullPath = path.join(repoPath, relPath);
  try {
    const stat = await fsp.lstat(fullPath);
    if (stat.isSymbolicLink()) {
      const linkTarget = await fsp.readlink(fullPath);
      return `SYMLINK:${linkTarget}`;
    }
    if (!stat.isFile()) {
      return `TYPE:${stat.mode}`;
    }
    const content = await fsp.readFile(fullPath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return 'MISSING';
  }
}

export async function getRepoSnapshot(repo) {
  let branch = repo.branch || '';
  if (!branch) {
    try {
      const { stdout } = await runGit(repo.path, ['branch', '--show-current']);
      branch = stdout.trim();
    } catch {
      branch = '';
    }
  }
  if (!branch) {
    branch = 'master';
  }

  let headSha = null;
  try {
    const { stdout } = await runGit(repo.path, ['rev-parse', 'HEAD']);
    headSha = stdout.trim();
  } catch {
    headSha = null;
  }

  const { stdoutBuf } = await runGit(repo.path, ['status', '--porcelain=v1', '-z', '-uall']);
  const statusRecords = parsePorcelainZ(stdoutBuf);
  const files = {};

  for (const rec of statusRecords) {
    const digest = await hashWorkingFile(repo.path, rec.path);
    files[rec.path] = {
      xy: rec.xy,
      origPath: rec.origPath,
      digest
    };
  }

  return {
    repoName: repo.name,
    repoPath: repo.path,
    branch,
    headSha,
    files
  };
}

export async function snapshotWorkspaceRepos(repos) {
  const snapshots = {};
  for (const repo of repos) {
    try {
      snapshots[repo.name] = await getRepoSnapshot(repo);
    } catch {
      // Ignore inaccessible repo
    }
  }
  return snapshots;
}

function normalizeShortStatus(xy) {
  const code = String(xy || '').trim();
  if (code === '??' || code.includes('A')) return 'A';
  if (code.includes('D')) return 'D';
  if (code.includes('R')) return 'R';
  return 'M';
}

/**
 * Compares a repo's current working tree against its pre-agent snapshot and returns
 * the exact relative file paths touched during the agent turn.
 */
export async function detectRepoChangesSinceSnapshot(repo, prevSnapshot) {
  const current = await getRepoSnapshot(repo);
  const baselineFiles = prevSnapshot?.files || {};
  const touchedSet = new Set();
  const statusByPath = new Map();

  for (const [relPath, info] of Object.entries(current.files)) {
    const prev = baselineFiles[relPath];
    if (!prev || prev.xy !== info.xy || prev.digest !== info.digest) {
      touchedSet.add(relPath);
      statusByPath.set(relPath, normalizeShortStatus(info.xy));
      if (info.origPath) {
        touchedSet.add(info.origPath);
        if (!statusByPath.has(info.origPath)) {
          statusByPath.set(info.origPath, 'D');
        }
      }
    }
  }

  const changedFiles = [...touchedSet].sort();
  const fileStatuses = changedFiles.map((filePath) => ({
    status: statusByPath.get(filePath) || 'M',
    path: filePath
  }));

  return {
    repoName: repo.name,
    repoPath: repo.path,
    branch: repo.branch || current.branch || 'master',
    preHeadSha: prevSnapshot?.headSha || current.headSha,
    currentHeadSha: current.headSha,
    headAdvanced: Boolean(
      prevSnapshot?.headSha && current.headSha && prevSnapshot.headSha !== current.headSha
    ),
    changedFiles,
    fileStatuses
  };
}

/**
 * Validates whether `branchName` is a legal Git branch name.
 */
export async function validateGitBranchName(branchName) {
  const trimmed = String(branchName || '').trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  try {
    await execFileAsync('git', ['check-ref-format', '--branch', trimmed], {
      env: GIT_ENV,
      timeout: 5_000
    });
    return true;
  } catch {
    return false;
  }
}

function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

export async function listRepoBranches(repoPath) {
  const localBranches = new Set();
  const remoteBranches = new Set();
  let currentBranch = '';
  try {
    const { stdout } = await runGit(repoPath, ['branch', '--show-current']);
    currentBranch = stdout.trim();
    if (currentBranch) localBranches.add(currentBranch);
  } catch {
    // Ignore detached or unborn HEAD
  }

  try {
    const { stdout } = await runGit(repoPath, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/heads',
      'refs/remotes/origin'
    ]);
    for (const raw of stdout.split('\n')) {
      const ref = raw.trim();
      if (!ref) continue;
      if (ref.startsWith('refs/heads/')) {
        const name = ref.slice('refs/heads/'.length);
        if (name) localBranches.add(name);
      } else if (ref.startsWith('refs/remotes/origin/')) {
        const name = ref.slice('refs/remotes/origin/'.length);
        if (name && name !== 'HEAD') {
          remoteBranches.add(name);
        }
      }
    }
  } catch {
    // Ignore inaccessible repo
  }

  const allSet = new Set([...localBranches, ...remoteBranches]);
  return {
    currentBranch,
    localBranches,
    remoteBranches,
    allBranches: [...allSet].sort()
  };
}

export function suggestClosestBranches(query, availableBranches, { maxSuggestions = 5 } = {}) {
  const rawQuery = String(query || '').trim();
  if (!rawQuery || !Array.isArray(availableBranches) || availableBranches.length === 0) {
    return [];
  }
  const lowerQuery = rawQuery.toLowerCase();
  const queryTail = lowerQuery.split('/').pop() || lowerQuery;
  const maxDist = Math.max(3, Math.ceil(lowerQuery.length * 0.45));

  const scored = [];
  for (const branch of new Set(availableBranches.map((b) => String(b || '').trim()).filter(Boolean))) {
    if (branch === rawQuery) continue;
    const lowerBranch = branch.toLowerCase();
    const branchTail = lowerBranch.split('/').pop() || lowerBranch;

    let score = Infinity;
    if (lowerBranch === lowerQuery) {
      score = 0;
    } else if (lowerBranch.includes(lowerQuery) || lowerQuery.includes(lowerBranch)) {
      score = 1 + Math.abs(lowerBranch.length - lowerQuery.length) * 0.05;
    } else if (branchTail.includes(queryTail) || queryTail.includes(branchTail)) {
      score = 2 + Math.abs(branchTail.length - queryTail.length) * 0.05;
    } else {
      const fullDist = levenshteinDistance(lowerQuery, lowerBranch);
      const tailDist = levenshteinDistance(queryTail, branchTail);
      const bestDist = Math.min(fullDist, tailDist);
      if (bestDist <= maxDist) {
        score = 3 + bestDist;
      }
    }

    if (Number.isFinite(score)) {
      scored.push({ branch, score });
    }
  }

  scored.sort((a, b) => a.score - b.score || a.branch.localeCompare(b.branch));
  return scored.slice(0, maxSuggestions).map((item) => item.branch);
}

/**
 * Checks whether `candidateBranch` exists (locally or on `origin`) across all workspace repos,
 * returning matched/missing repos and close branch-name suggestions if missing anywhere.
 */
export async function checkWorkspaceBranchAcrossRepos(ws, candidateBranch) {
  const branch = String(candidateBranch || '').trim();
  const repos = Array.isArray(ws?.repos) ? ws.repos : [];
  const matchedRepos = [];
  const missingRepos = [];
  const repoDetails = [];
  const freq = new Map();

  for (const repo of repos) {
    const info = await listRepoBranches(repo.path);
    for (const b of info.allBranches) {
      freq.set(b, (freq.get(b) || 0) + 1);
    }
    const hasBranch = Boolean(
      branch && (info.localBranches.has(branch) || info.remoteBranches.has(branch))
    );
    const fallbackBranch =
      info.localBranches.has('master') || info.remoteBranches.has('master')
        ? 'master'
        : info.localBranches.has('main') || info.remoteBranches.has('main')
          ? 'main'
          : info.currentBranch || 'master';

    if (branch) {
      if (hasBranch) {
        matchedRepos.push(repo.name);
      } else {
        missingRepos.push(repo.name);
      }
    }
    repoDetails.push({
      name: repo.name,
      path: repo.path,
      hasBranch,
      fallbackBranch,
      currentBranch: info.currentBranch,
      localBranches: info.localBranches,
      remoteBranches: info.remoteBranches
    });
  }

  const allBranches = [...freq.keys()].sort((a, b) => {
    const diff = (freq.get(b) || 0) - (freq.get(a) || 0);
    return diff !== 0 ? diff : a.localeCompare(b);
  });

  return {
    branch,
    totalRepos: repos.length,
    matchedRepos,
    missingRepos,
    foundInAllRepos: Boolean(branch && repos.length > 0 && missingRepos.length === 0),
    repoDetails,
    allBranches,
    suggestions: branch ? suggestClosestBranches(branch, allBranches) : allBranches.slice(0, 4)
  };
}

/**
 * Ensures each repo in `ws.repos` uses the workspace's configured branch if present in that repo,
 * or falls back to `master` (then `main`) when absent. Only switches clean working trees so
 * uncommitted changes are never clobbered.
 */
export async function ensureWorkspaceReposOnConfiguredBranch(ws) {
  const wsBranch = String(ws?.branch || '').trim();
  const repos = Array.isArray(ws?.repos) ? ws.repos : [];
  const resolvedBranches = [];
  const warnings = [];

  for (const repo of repos) {
    const desiredBranch = wsBranch || String(repo.branch || '').trim();
    if (!desiredBranch) continue;

    const info = await listRepoBranches(repo.path);
    const hasDesired = info.localBranches.has(desiredBranch) || info.remoteBranches.has(desiredBranch);
    const hasMaster = info.localBranches.has('master') || info.remoteBranches.has('master');
    const hasMain = info.localBranches.has('main') || info.remoteBranches.has('main');

    let targetBranch = desiredBranch;
    let usedFallback = false;
    if (!hasDesired) {
      targetBranch = hasMaster ? 'master' : hasMain ? 'main' : info.currentBranch || 'master';
      usedFallback = true;
    }

    const targetExists = info.localBranches.has(targetBranch) || info.remoteBranches.has(targetBranch);
    if (!targetExists || info.currentBranch === targetBranch) {
      repo.branch = targetBranch;
      resolvedBranches.push({ repoName: repo.name, branch: targetBranch, usedFallback });
      continue;
    }

    try {
      const { stdoutBuf } = await runGit(repo.path, ['status', '--porcelain=v1', '-z']);
      if (stdoutBuf.length > 0) {
        if (info.currentBranch) repo.branch = info.currentBranch;
        warnings.push({
          repoName: repo.name,
          currentBranch: info.currentBranch || '(detached)',
          targetBranch,
          reason: 'uncommitted_changes'
        });
        continue;
      }

      if (info.localBranches.has(targetBranch)) {
        await runGit(repo.path, ['checkout', targetBranch]);
      } else if (info.remoteBranches.has(targetBranch)) {
        await runGit(repo.path, ['checkout', '-b', targetBranch, '--track', `origin/${targetBranch}`]);
      }
      repo.branch = targetBranch;
      resolvedBranches.push({ repoName: repo.name, branch: targetBranch, usedFallback });
    } catch (err) {
      if (info.currentBranch) repo.branch = info.currentBranch;
      warnings.push({
        repoName: repo.name,
        currentBranch: info.currentBranch || '(unknown)',
        targetBranch,
        reason: err?.message || 'checkout_failed'
      });
    }
  }

  return { resolvedBranches, warnings };
}

/**
 * Syncs each repo's `branch` field for deploy parameter resolution when a workspace custom branch
 * (`ws.branch`) is configured: uses `ws.branch` for repos where that branch already exists (or was
 * created during commit), and falls back to `master`/`main` for repos where it does not exist.
 */
export async function syncWorkspaceDeployBranches(ws) {
  const wsBranch = String(ws?.branch || '').trim();
  const repos = Array.isArray(ws?.repos) ? ws.repos : [];
  if (!wsBranch || repos.length === 0) return;

  for (const repo of repos) {
    if (!repo?.path) continue;
    try {
      const info = await listRepoBranches(repo.path);
      if (!info.currentBranch && info.localBranches.size === 0 && info.remoteBranches.size === 0) {
        continue;
      }
      const hasWsBranch = info.localBranches.has(wsBranch) || info.remoteBranches.has(wsBranch);
      if (hasWsBranch) {
        repo.branch = wsBranch;
      } else {
        const hasMaster = info.localBranches.has('master') || info.remoteBranches.has('master');
        const hasMain = info.localBranches.has('main') || info.remoteBranches.has('main');
        repo.branch = hasMaster ? 'master' : hasMain ? 'main' : (info.currentBranch || 'master');
      }
    } catch {
      // Preserve existing repo.branch if git inspection fails
    }
  }
}

export function isCustomNonDefaultBranch(branchName) {
  const b = String(branchName || '').trim();
  return Boolean(b && b !== 'master' && b !== 'main');
}

export function formatComposerBranchConstraint(branchName) {
  const b = String(branchName || '').trim().replace(/^dev-/, '');
  if (!b) return '';
  if (/^v?\d+(?:\.\d+)*\.x$/i.test(b)) {
    return `${b}-dev`;
  }
  return `dev-${b}`;
}

async function readRepoComposerJson(repoPath) {
  if (!repoPath) return null;
  const composerPath = path.join(repoPath, 'composer.json');
  try {
    const rawText = await fsp.readFile(composerPath, 'utf8');
    const data = JSON.parse(rawText);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }
    return { composerPath, rawText, data };
  } catch {
    return null;
  }
}

async function inspectWorkspaceComposerDependencies(ws) {
  const repos = Array.isArray(ws?.repos) ? ws.repos : [];
  const entries = [];
  const packageOwners = new Map();

  for (const repo of repos) {
    const parsed = await readRepoComposerJson(repo?.path);
    if (!parsed) continue;
    entries.push({ repo, ...parsed });
    const ownName = typeof parsed.data.name === 'string' ? parsed.data.name.trim() : '';
    if (ownName) {
      packageOwners.set(ownName.toLowerCase(), { repo, packageName: ownName });
    }
  }

  const parents = [];
  for (const entry of entries) {
    const matchedDeps = [];
    for (const section of ['require', 'require-dev']) {
      const depsObj = entry.data?.[section];
      if (!depsObj || typeof depsObj !== 'object' || Array.isArray(depsObj)) continue;
      for (const [depKey, currentConstraint] of Object.entries(depsObj)) {
        const owner = packageOwners.get(String(depKey || '').trim().toLowerCase());
        if (!owner || owner.repo.name === entry.repo.name) continue;
        matchedDeps.push({
          section,
          depKey,
          currentConstraint: String(currentConstraint ?? ''),
          childRepo: owner.repo,
          childPackageName: owner.packageName
        });
      }
    }
    if (matchedDeps.length > 0) {
      parents.push({
        ...entry,
        matchedDeps
      });
    }
  }

  return { entries, packageOwners, parents };
}

/**
 * Builds Composer branch instructions for the AI agent when working on a custom (non-master/main)
 * branch so parent repositories require `dev-<branch>` for workspace child libraries that have it.
 */
export async function buildWorkspaceComposerBranchPromptContext(ws) {
  const targetBranch = String(ws?.branch || '').trim();
  if (!isCustomNonDefaultBranch(targetBranch)) return '';

  const { parents } = await inspectWorkspaceComposerDependencies(ws);
  if (parents.length === 0) return '';

  const branchCache = new Map();
  const repoHasBranch = async (repo) => {
    if (!repo?.path) return false;
    if (branchCache.has(repo.name)) return branchCache.get(repo.name);
    const info = await listRepoBranches(repo.path);
    const has = Boolean(
      info.localBranches.has(targetBranch) ||
        info.remoteBranches.has(targetBranch) ||
        info.currentBranch === targetBranch
    );
    branchCache.set(repo.name, has);
    return has;
  };

  const constraint = formatComposerBranchConstraint(targetBranch);
  const lines = [];
  for (const parent of parents) {
    for (const dep of parent.matchedDeps) {
      const childHasBranch = await repoHasBranch(dep.childRepo);
      const statusNote = childHasBranch
        ? `child repo "${dep.childRepo.name}" ALREADY HAS branch "${targetBranch}" (currently "${dep.currentConstraint}") -> require "${constraint}" in "${parent.repo.name}/composer.json"`
        : `if child repo "${dep.childRepo.name}" gets branch "${targetBranch}" during this task -> require "${constraint}" in "${parent.repo.name}/composer.json"`;
      lines.push(`- ${parent.repo.name} (${dep.section} "${dep.depKey}"): ${statusNote}`);
    }
  }

  if (lines.length === 0) return '';
  return (
    `[Composer Workspace Branch Dependencies]:\n` +
    `Workspace is targeting custom branch "${targetBranch}". Any repository working on/creating "${targetBranch}" that requires another workspace Composer library having branch "${targetBranch}" MUST require "${constraint}" in its composer.json:\n` +
    lines.join('\n')
  );
}

/**
 * Ensures any workspace repository active on or creating custom `targetBranch` requires
 * `dev-<targetBranch>` in `composer.json` for child workspace libraries that also have `targetBranch`.
 */
export async function syncWorkspaceComposerBranchRequirements(
  ws,
  { changedRepoNames = new Set(), customBranch = '' } = {}
) {
  const targetBranch = String(customBranch || ws?.branch || '').trim();
  if (!isCustomNonDefaultBranch(targetBranch)) {
    return { updatedRepos: [] };
  }

  const repos = Array.isArray(ws?.repos) ? ws.repos : [];
  if (repos.length === 0) {
    return { updatedRepos: [] };
  }

  const changedSet =
    changedRepoNames instanceof Set ? changedRepoNames : new Set(changedRepoNames || []);
  const { parents } = await inspectWorkspaceComposerDependencies(ws);
  if (parents.length === 0) {
    return { updatedRepos: [] };
  }

  const activeInTargetBranch = new Map();
  for (const repo of repos) {
    if (!repo?.name) continue;
    if (changedSet.has(repo.name)) {
      activeInTargetBranch.set(repo.name, true);
      continue;
    }
    if (!repo.path) {
      activeInTargetBranch.set(repo.name, repo.branch === targetBranch);
      continue;
    }
    const info = await listRepoBranches(repo.path);
    const hasBranch = Boolean(
      info.localBranches.has(targetBranch) ||
        info.remoteBranches.has(targetBranch) ||
        info.currentBranch === targetBranch
    );
    activeInTargetBranch.set(repo.name, hasBranch);
  }

  const desiredConstraint = formatComposerBranchConstraint(targetBranch);
  const updatedRepos = [];

  for (const parent of parents) {
    if (!activeInTargetBranch.get(parent.repo.name)) continue;

    let changedAnyDep = false;
    const updatedDeps = [];

    for (const dep of parent.matchedDeps) {
      if (!activeInTargetBranch.get(dep.childRepo.name)) continue;
      const cur = String(parent.data?.[dep.section]?.[dep.depKey] || '').trim();
      if (cur === desiredConstraint || cur.startsWith(`${desiredConstraint} as `)) continue;

      parent.data[dep.section][dep.depKey] = desiredConstraint;
      changedAnyDep = true;
      updatedDeps.push({
        section: dep.section,
        packageName: dep.depKey,
        previousConstraint: cur,
        constraint: desiredConstraint,
        childRepo: dep.childRepo.name
      });
    }

    if (changedAnyDep) {
      const eol = parent.rawText.includes('\r\n') ? '\r\n' : '\n';
      const indentMatch = parent.rawText.match(/\r?\n([ \t]+)"/);
      const indent = indentMatch ? indentMatch[1] : '    ';
      const hasTrailingNewline = /\r?\n$/.test(parent.rawText);
      let nextText = JSON.stringify(parent.data, null, indent);
      if (eol !== '\n') {
        nextText = nextText.replace(/\n/g, eol);
      }
      if (hasTrailingNewline) {
        nextText += eol;
      }
      await fsp.writeFile(parent.composerPath, nextText, 'utf8');
      updatedRepos.push({
        repoName: parent.repo.name,
        composerPath: parent.composerPath,
        updatedDeps
      });
    }
  }

  return { updatedRepos };
}

export function buildAutoCommitMessage(promptText) {
  const oneLine = String(promptText || '')
    .replace(/\s+/g, ' ')
    .trim();
  const summary = oneLine.length > 68 ? `${oneLine.slice(0, 65)}...` : (oneLine || 'workspace update');
  return `feat(mobile-agent): ${summary}`;
}

async function ensureGitAuthorArgs(repoPath) {
  try {
    const { stdout: nameOut } = await runGit(repoPath, ['config', 'user.name']);
    const { stdout: emailOut } = await runGit(repoPath, ['config', 'user.email']);
    if (nameOut.trim() && emailOut.trim()) {
      return [];
    }
  } catch {
    // Fallback author when repo has no git user configured (e.g. test containers)
  }
  return ['-c', 'user.name=Antigravity Mobile', '-c', 'user.email=mobile@antigravity.local'];
}

/**
 * Pushes an existing local commit to `origin <branch>`, rebasing once automatically
 * if `origin/<branch>` advanced ahead cleanly (non-fast-forward).
 */
export async function pushRepoCommit(commitRecord) {
  if (commitRecord.noOrigin) {
    return commitRecord;
  }

  const destRef = commitRecord.branch.startsWith('refs/')
    ? commitRecord.branch
    : `refs/heads/${commitRecord.branch}`;

  try {
    await runGit(
      commitRecord.repoPath,
      ['push', '-u', 'origin', `${commitRecord.commitSha}:${destRef}`],
      { timeoutMs: 180_000 }
    );
  } catch (firstPushErr) {
    const msg = `${firstPushErr.stderr || ''} ${firstPushErr.message || ''}`;
    if (/non-fast-forward|fetch first|rejected/i.test(msg)) {
      await runGit(
        commitRecord.repoPath,
        ['pull', '--rebase', '--autostash', 'origin', commitRecord.branch],
        { timeoutMs: 120_000 }
      );
      const { stdout: newShaOut } = await runGit(commitRecord.repoPath, ['rev-parse', 'HEAD']);
      commitRecord.commitSha = newShaOut.trim();
      commitRecord.shortSha = commitRecord.commitSha.slice(0, 7);
      await runGit(
        commitRecord.repoPath,
        ['push', '-u', 'origin', `HEAD:${destRef}`],
        { timeoutMs: 180_000 }
      );
    } else {
      throw firstPushErr;
    }
  }

  commitRecord.pushed = true;
  return commitRecord;
}

function parseSemverVersion(rawJson) {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson);
    const rawVer = String(parsed?.version || '').trim().replace(/^v/i, '');
    return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(rawVer) ? rawVer : null;
  } catch {
    return null;
  }
}

async function readPackageJsonVersionAtRev(repoPath, spec) {
  try {
    const { stdout } = await runGit(repoPath, ['show', `${spec}:package.json`]);
    return parseSemverVersion(stdout);
  } catch {
    return null;
  }
}

/**
 * When a commit on `master` or `main` bumps `package.json` `"version"`, creates `v<version>`
 * and pushes it to `origin` so `.github/workflows/release.yml` publishes a GitHub Release.
 */
async function maybeCreateAndPushReleaseTag(commitRecord, { push = true } = {}) {
  if (!commitRecord || !commitRecord.commitSha) return commitRecord;
  const branch = String(commitRecord.branch || '').trim();
  if (branch !== 'master' && branch !== 'main') return commitRecord;
  if (!Array.isArray(commitRecord.changedFiles) || !commitRecord.changedFiles.includes('package.json')) {
    return commitRecord;
  }

  const nextVersion = await readPackageJsonVersionAtRev(commitRecord.repoPath, commitRecord.commitSha);
  if (!nextVersion) return commitRecord;

  const prevVersion = await readPackageJsonVersionAtRev(commitRecord.repoPath, `${commitRecord.commitSha}^`);
  if (prevVersion === nextVersion) return commitRecord;

  const tagName = `v${nextVersion}`;
  try {
    await runGit(commitRecord.repoPath, ['rev-parse', '--verify', '-q', `refs/tags/${tagName}`]);
    // Tag already exists locally — skip overwriting
    return commitRecord;
  } catch {
    // Expected when tag does not exist yet
  }

  try {
    await runGit(commitRecord.repoPath, ['tag', tagName, commitRecord.commitSha]);
    commitRecord.releaseTag = tagName;
  } catch (tagErr) {
    commitRecord.releaseTagError = tagErr?.message || String(tagErr);
    return commitRecord;
  }

  if (push && commitRecord.pushed && !commitRecord.noOrigin) {
    try {
      await runGit(
        commitRecord.repoPath,
        ['push', 'origin', `refs/tags/${tagName}`],
        { timeoutMs: 120_000 }
      );
      commitRecord.releaseTagPushed = true;
    } catch (pushTagErr) {
      commitRecord.releaseTagError = pushTagErr?.message || String(pushTagErr);
    }
  }
  return commitRecord;
}

/**
 * Stages only the files modified during this turn, commits them, and pushes to `origin <branch>`.
 * If `git commit` succeeds locally before `git push` fails, attaches `err.commitRecord` so the
 * orchestrator can still allow retrying the push or reverting the local commit cleanly.
 */
export async function commitAndPushRepoChanges(
  repo,
  delta,
  commitMessage,
  { push = true, customBranch = '' } = {}
) {
  if (!delta.changedFiles || delta.changedFiles.length === 0) {
    return null;
  }

  const targetBranch = String(customBranch || '').trim() || delta.branch || 'master';
  if (customBranch && String(customBranch).trim() && delta.branch !== targetBranch) {
    await runGit(repo.path, ['checkout', '-B', targetBranch]);
  }

  // Stage modified/added/deleted paths from this turn in chunks to avoid argv limits
  const chunkSize = 100;
  for (let i = 0; i < delta.changedFiles.length; i += chunkSize) {
    const slice = delta.changedFiles.slice(i, i + chunkSize);
    await runGit(repo.path, ['add', '-A', '--', ...slice]);
  }

  const { stdout: stagedOut } = await runGit(repo.path, ['diff', '--cached', '--name-only']);
  const stagedFiles = stagedOut
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  if (stagedFiles.length === 0) {
    return null;
  }

  const authorArgs = await ensureGitAuthorArgs(repo.path);
  await runGit(repo.path, [...authorArgs, 'commit', '-m', commitMessage]);

  const { stdout: shaOut } = await runGit(repo.path, ['rev-parse', 'HEAD']);
  const commitSha = shaOut.trim();
  const shortSha = commitSha.slice(0, 7);

  const { stdout: statOut } = await runGit(repo.path, ['show', '--stat', '--format=', commitSha]);

  const commitRecord = {
    repoName: repo.name,
    repoPath: repo.path,
    branch: targetBranch,
    previousBranch: delta.branch || 'master',
    preHeadSha: delta.preHeadSha,
    commitSha,
    shortSha,
    commitMessage,
    changedFiles: stagedFiles,
    statSummary: statOut.trim(),
    pushed: false,
    noOrigin: Boolean(repo.noOrigin),
    jenkinsJob: repo.jenkinsJob || '',
    deployEnabled: Boolean(repo.deployEnabled && repo.jenkinsJob)
  };

  const shouldPush = push && !repo.noOrigin;
  if (shouldPush) {
    try {
      await pushRepoCommit(commitRecord);
    } catch (pushErr) {
      pushErr.commitRecord = commitRecord;
      throw pushErr;
    }
  }

  await maybeCreateAndPushReleaseTag(commitRecord, { push: shouldPush });
  return commitRecord;
}

/**
 * Fallback collector if the agent itself created local git commit(s) during the turn.
 */
export async function collectAgentCommitsAndPush(repo, delta, { push = true, customBranch = '' } = {}) {
  if (!delta.headAdvanced || !delta.preHeadSha || !delta.currentHeadSha) {
    return [];
  }
  const desiredBranch = String(customBranch || '').trim();
  const targetBranch = desiredBranch || delta.branch || 'master';
  if (desiredBranch && delta.branch && delta.branch !== desiredBranch) {
    await runGit(repo.path, ['checkout', '-B', desiredBranch, delta.currentHeadSha]);
    if (delta.branch !== 'HEAD') {
      await runGit(repo.path, ['branch', '-f', delta.branch, delta.preHeadSha]).catch(() => {});
    }
  }
  const { stdout } = await runGit(repo.path, [
    'rev-list',
    '--reverse',
    `${delta.preHeadSha}..${delta.currentHeadSha}`
  ]);
  const shas = stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  const records = [];
  for (const sha of shas) {
    const { stdout: filesOut } = await runGit(repo.path, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      sha
    ]);
    const { stdout: statOut } = await runGit(repo.path, ['show', '--stat', '--format=', sha]);
    records.push({
      repoName: repo.name,
      repoPath: repo.path,
      branch: targetBranch,
      preHeadSha: delta.preHeadSha,
      commitSha: sha,
      shortSha: sha.slice(0, 7),
      changedFiles: filesOut.split('\n').map((s) => s.trim()).filter(Boolean),
      statSummary: statOut.trim(),
      pushed: false,
      noOrigin: Boolean(repo.noOrigin),
      jenkinsJob: repo.jenkinsJob || '',
      deployEnabled: Boolean(repo.deployEnabled && repo.jenkinsJob)
    });
  }

  const shouldPush = push && !repo.noOrigin;
  if (shouldPush && records.length > 0) {
    const lastRecord = records[records.length - 1];
    try {
      await pushRepoCommit(lastRecord);
      for (const r of records) r.pushed = true;
    } catch (pushErr) {
      pushErr.commitRecords = records;
      throw pushErr;
    }
  }

  for (const record of records) {
    await maybeCreateAndPushReleaseTag(record, { push: shouldPush });
  }

  return records;
}

/**
 * Discards uncommitted working-tree edits created since `prevSnapshot` (used when aborting an in-flight agent run).
 */
export async function discardUncommittedTurnChanges(repo, prevSnapshot) {
  const delta = await detectRepoChangesSinceSnapshot(repo, prevSnapshot);
  if (delta.changedFiles.length === 0) return;

  const baselineFiles = prevSnapshot?.files || {};
  const trackedToCheckout = [];
  const newlyUntrackedToDelete = [];

  for (const relPath of delta.changedFiles) {
    if (baselineFiles[relPath]) {
      // Pre-existing dirty file: leave alone to avoid losing user's manual work
      continue;
    }
    try {
      await runGit(repo.path, ['ls-files', '--error-unmatch', '--', relPath]);
      trackedToCheckout.push(relPath);
    } catch {
      newlyUntrackedToDelete.push(relPath);
    }
  }

  if (trackedToCheckout.length > 0) {
    await runGit(repo.path, ['checkout', 'HEAD', '--', ...trackedToCheckout]).catch(() => {});
  }
  for (const relPath of newlyUntrackedToDelete) {
    const target = path.join(repo.path, relPath);
    await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Reverts each commit created in a turn (`git revert --no-edit <sha>`) and pushes to `origin <branch>`.
 */
export async function revertAndPushTurnCommits(commits, { push = true, onLog = () => {} } = {}) {
  const reverted = [];

  // Revert in LIFO (reverse) order so multiple commits in the same repo unwind cleanly
  for (const commit of [...commits].reverse()) {
    onLog(`Reverting bad commit ${commit.repoName}@${commit.shortSha}...`);
    const authorArgs = await ensureGitAuthorArgs(commit.repoPath);

    const { stdout: origSubjOut } = await runGit(commit.repoPath, [
      'log',
      '-1',
      '--pretty=%s',
      commit.commitSha
    ]);
    const origSubject = origSubjOut.trim();

    await runGit(commit.repoPath, [...authorArgs, 'revert', '--no-edit', commit.commitSha]);
    await runGit(commit.repoPath, [
      ...authorArgs,
      'commit',
      '--amend',
      '-m',
      `Revert "${origSubject}" (bad commit)`,
      '-m',
      `This reverts bad commit ${commit.commitSha}.`
    ]);

    const { stdout: shaOut } = await runGit(commit.repoPath, ['rev-parse', 'HEAD']);
    const revertCommitSha = shaOut.trim();
    const revertShortSha = revertCommitSha.slice(0, 7);

    const revertRecord = {
      repoName: commit.repoName,
      repoPath: commit.repoPath,
      branch: commit.branch,
      originalCommitSha: commit.commitSha,
      commitSha: revertCommitSha,
      shortSha: revertShortSha,
      revertCommitSha,
      revertShortSha,
      pushed: false,
      jenkinsJob: commit.jenkinsJob || '',
      deployEnabled: Boolean(commit.deployEnabled && commit.jenkinsJob)
    };

    if (push && commit.pushed) {
      onLog(`Pushing revert ${revertShortSha} for ${commit.repoName} to origin/${commit.branch}...`);
      await pushRepoCommit(revertRecord);
    }

    reverted.push(revertRecord);
  }

  return reverted;
}

