import http from 'node:http';
import https from 'node:https';

/**
 * Normalizes a job identifier (`my-service`, `Folder/my-service`, `/job/Folder/job/my-service`,
 * or a full Jenkins job URL) into a relative Jenkins path like `/job/Folder/job/my-service`.
 */
export function normalizeJenkinsJobPath(rawJob, jobPrefix = '') {
  if (!rawJob || !String(rawJob).trim()) return '';
  let input = String(rawJob).trim();

  // Strip full URL origin if pasted
  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      input = parsed.pathname;
    } catch {
      // keep raw
    }
  }

  input = input.replace(/\/+$/, '');
  if (!input) return '';

  // Already in `/job/...` format
  if (input.startsWith('/job/') || input.startsWith('job/')) {
    return input.startsWith('/') ? input : `/${input}`;
  }

  const prefix = String(jobPrefix || '').trim().replace(/^\/+|\/+$/g, '');
  const combined = prefix && !input.includes('/') ? `${prefix}/${input}` : input;

  const segments = combined
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  return `/job/${segments.map((s) => encodeURIComponent(s)).join('/job/')}`;
}

/**
 * Rewrites internal Jenkins URLs (like http://127.0.0.1:8080/...) to use the configured baseUrl origin.
 */
export function rewriteToBaseOrigin(targetUrl, baseUrl) {
  if (!targetUrl) return '';
  try {
    const base = new URL(baseUrl);
    const target = new URL(targetUrl, base);
    target.protocol = base.protocol;
    target.hostname = base.hostname;
    target.port = base.port;
    return target.toString();
  } catch {
    return targetUrl;
  }
}

function rawHttpRequest(urlString, { method = 'GET', headers = {}, body = null, insecureTls = false, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const req = transport.request(
      url,
      {
        method,
        headers,
        rejectUnauthorized: !insecureTls,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Jenkins request timed out after ${timeoutMs}ms: ${urlString}`));
    });
    req.on('error', reject);

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class JenkinsClient {
  constructor(jenkinsConfig) {
    this.config = jenkinsConfig;
  }

  get baseUrl() {
    return String(this.config?.baseUrl || '').replace(/\/+$/, '');
  }

  ensureBaseUrl() {
    if (!this.baseUrl) {
      throw new Error(
        'Jenkins Base URL is not configured yet. Run "npm run setup" or "npm run jenkins-add-user" in terminal.'
      );
    }
    return this.baseUrl;
  }

  buildAuthHeaders(extra = {}) {
    const headers = {
      Accept: 'application/json',
      ...extra
    };
    if (this.config.username && this.config.apiToken) {
      const token = Buffer.from(`${this.config.username}:${this.config.apiToken}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
    return headers;
  }

  async fetchCrumb() {
    try {
      const res = await rawHttpRequest(`${this.baseUrl}/crumbIssuer/api/json`, {
        method: 'GET',
        headers: this.buildAuthHeaders(),
        insecureTls: Boolean(this.config.insecureTls),
        timeoutMs: 10_000
      });
      if (res.status >= 200 && res.status < 300) {
        const data = JSON.parse(res.text);
        const setCookie = res.headers['set-cookie'];
        const cookieHeader = Array.isArray(setCookie)
          ? setCookie.map((c) => c.split(';')[0]).join('; ')
          : '';
        return {
          crumbField: data.crumbRequestField,
          crumbValue: data.crumb,
          cookieHeader
        };
      }
    } catch {
      // Crumb issuer disabled or using API token directly
    }
    return null;
  }

  async testConnection() {
    const base = this.ensureBaseUrl();
    const res = await rawHttpRequest(
      `${base}/api/json?tree=jobs[name,url,jobs[name,url,jobs[name,url,jobs[name,url]]]]`,
      {
        method: 'GET',
        headers: this.buildAuthHeaders(),
        insecureTls: Boolean(this.config.insecureTls),
        timeoutMs: 12_000
      }
    );

    if (res.status === 401 || res.status === 403) {
      const isProxyIpBlock = res.status === 403 && /nginx/i.test(res.text || '');
      throw new Error(
        isProxyIpBlock
          ? 'Jenkins returned HTTP 403 from reverse proxy (IP allowlist / VPN check). Ensure your host VPN/IP is permitted or tunnel Jenkins over SSH.'
          : `Jenkins authentication failed (HTTP ${res.status}). Run "npm run jenkins-add-user" or "npm run setup" in terminal.`
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Jenkins returned HTTP ${res.status}`);
    }

    const parsed = JSON.parse(res.text);
    const jobs = [];
    function collectJobs(items, prefix = '') {
      for (const item of items || []) {
        const fullName = prefix ? `${prefix}/${item.name}` : item.name;
        if (Array.isArray(item.jobs) && item.jobs.length > 0) {
          collectJobs(item.jobs, fullName);
        } else {
          jobs.push(fullName);
        }
      }
    }
    collectJobs(parsed.jobs || []);

    return { ok: true, jobs };
  }

  /**
   * Triggers a Jenkins build for `jobName` with `VERSION=<branch>` and polls until completion.
   */
  async triggerAndWaitForBuild({ jobName, branch = 'master', onUpdate = () => {}, signal } = {}) {
    const base = this.ensureBaseUrl();
    const jobPath = normalizeJenkinsJobPath(jobName, this.config.jobPrefix);
    if (!jobPath) {
      throw new Error('Empty Jenkins job name');
    }

    const jobUrl = `${base}${jobPath}`;
    const crumb = await this.fetchCrumb();
    const postHeaders = this.buildAuthHeaders();
    if (crumb?.crumbField && crumb?.crumbValue) {
      postHeaders[crumb.crumbField] = crumb.crumbValue;
    }
    if (crumb?.cookieHeader) {
      postHeaders.Cookie = crumb.cookieHeader;
    }

    const paramUrl = `${jobUrl}/buildWithParameters?VERSION=${encodeURIComponent(branch)}`;
    onUpdate({
      jobName,
      jobUrl,
      status: 'TRIGGERING',
      message: `Triggering ${jobName} (VERSION=${branch})...`
    });

    let triggerRes = await rawHttpRequest(paramUrl, {
      method: 'POST',
      headers: postHeaders,
      insecureTls: Boolean(this.config.insecureTls),
      timeoutMs: 20_000
    });

    // Fallback if job does not accept parameters
    if (triggerRes.status === 400) {
      triggerRes = await rawHttpRequest(`${jobUrl}/build`, {
        method: 'POST',
        headers: postHeaders,
        insecureTls: Boolean(this.config.insecureTls),
        timeoutMs: 20_000
      });
    }

    if (triggerRes.status === 401 || triggerRes.status === 403) {
      const isProxyIpBlock = triggerRes.status === 403 && /nginx/i.test(triggerRes.text || '');
      throw new Error(
        isProxyIpBlock
          ? `Jenkins rejected "${jobName}" with reverse-proxy HTTP 403 (IP allowlist / VPN check). Ensure your host VPN/IP is permitted or tunnel Jenkins over SSH.`
          : `Jenkins rejected trigger for "${jobName}" (HTTP ${triggerRes.status}). Run "npm run jenkins-add-user" or "npm run setup" in terminal.`
      );
    }
    if (triggerRes.status === 404) {
      throw new Error(
        `Jenkins job not found at ${jobPath} (HTTP 404). Check the job path via "npm run setup" or "npm run add-workspace" in terminal.`
      );
    }
    if (triggerRes.status < 200 || triggerRes.status >= 400) {
      throw new Error(`Jenkins trigger failed for "${jobName}" (HTTP ${triggerRes.status})`);
    }

    const rawLocation = triggerRes.headers.location;
    if (!rawLocation) {
      return {
        jobName,
        jobUrl,
        buildNumber: null,
        buildUrl: jobUrl,
        result: 'TRIGGERED',
        consoleTail: ''
      };
    }

    const queueUrl = rewriteToBaseOrigin(rawLocation, this.baseUrl).replace(/\/+$/, '');
    return await this.#waitForQueueAndBuild({
      jobName,
      jobUrl,
      queueUrl,
      onUpdate,
      signal
    });
  }

  /**
   * Inspects the current Jenkins queue/build status for an interrupted build without triggering a new one.
   * Uses persisted `buildUrl` / `queueUrl` first, falling back to recent job builds near `startedAt`.
   */
  async inspectBuildState({
    jobName,
    branch = '',
    queueUrl = '',
    buildUrl = '',
    buildNumber = null,
    startedAt = null
  } = {}) {
    const base = this.ensureBaseUrl();
    const jobPath = normalizeJenkinsJobPath(jobName, this.config.jobPrefix);
    if (!jobPath) {
      return { state: 'UNKNOWN', jobName: String(jobName || ''), reason: 'Empty Jenkins job name.' };
    }
    const jobUrl = `${base}${jobPath}`;

    let resolvedQueueUrl = queueUrl
      ? rewriteToBaseOrigin(queueUrl, this.baseUrl).replace(/\/+$/, '')
      : '';
    let resolvedBuildNumber = buildNumber ? Number(buildNumber) : null;
    let resolvedBuildUrl = buildUrl
      ? rewriteToBaseOrigin(buildUrl, this.baseUrl).replace(/\/+$/, '')
      : resolvedBuildNumber
        ? `${jobUrl}/${resolvedBuildNumber}`
        : '';

    if (!resolvedBuildUrl && resolvedQueueUrl) {
      try {
        const qRes = await rawHttpRequest(`${resolvedQueueUrl}/api/json`, {
          method: 'GET',
          headers: this.buildAuthHeaders(),
          insecureTls: Boolean(this.config.insecureTls),
          timeoutMs: 12_000
        });
        if (qRes.status >= 200 && qRes.status < 300) {
          const qData = JSON.parse(qRes.text);
          if (qData.cancelled) {
            return {
              state: 'CANCELLED',
              jobName,
              jobUrl,
              queueUrl: resolvedQueueUrl,
              result: 'ABORTED',
              consoleTail: `Jenkins queue item for "${jobName}" was cancelled`,
              consoleText: `Jenkins queue item for "${jobName}" was cancelled`
            };
          }
          if (qData.executable && qData.executable.number) {
            resolvedBuildNumber = qData.executable.number;
            resolvedBuildUrl = qData.executable.url
              ? rewriteToBaseOrigin(qData.executable.url, this.baseUrl).replace(/\/+$/, '')
              : `${jobUrl}/${resolvedBuildNumber}`;
          } else {
            return {
              state: 'QUEUED',
              jobName,
              jobUrl,
              queueUrl: resolvedQueueUrl,
              status: 'QUEUED',
              message: qData.why ? `Queued: ${qData.why}` : `Queued in Jenkins (${jobName})...`
            };
          }
        } else if (qRes.status === 401 || qRes.status === 403) {
          return { state: 'UNREACHABLE', jobName, jobUrl, reason: `HTTP ${qRes.status}` };
        }
        // 404 on queue item means Jenkins already executed and evicted the queue entry -> inspect recent job builds below.
      } catch (err) {
        return { state: 'UNREACHABLE', jobName, jobUrl, reason: err?.message || 'Queue lookup failed' };
      }
    }

    if (!resolvedBuildUrl && startedAt) {
      const startedAtMs = Date.parse(startedAt);
      if (!Number.isNaN(startedAtMs)) {
        try {
          const treeQuery = 'builds[number,url,result,building,timestamp,duration,actions[parameters[name,value]]]{0,10}';
          let jRes = await rawHttpRequest(`${jobUrl}/api/json?tree=${encodeURIComponent(treeQuery)}`, {
            method: 'GET',
            headers: this.buildAuthHeaders(),
            insecureTls: Boolean(this.config.insecureTls),
            timeoutMs: 12_000
          });
          if (jRes.status === 400) {
            jRes = await rawHttpRequest(`${jobUrl}/api/json`, {
              method: 'GET',
              headers: this.buildAuthHeaders(),
              insecureTls: Boolean(this.config.insecureTls),
              timeoutMs: 12_000
            });
          }
          if (jRes.status >= 200 && jRes.status < 300) {
            const jData = JSON.parse(jRes.text);
            const builds = Array.isArray(jData?.builds) ? jData.builds : [];
            const minTs = startedAtMs - 120_000;
            const cleanBranch = String(branch || '').trim();
            const candidates = builds.filter(
              (b) => b && Number(b.number) > 0 && (Number(b.timestamp) || 0) >= minTs
            );
            const branchMatched = cleanBranch
              ? candidates.find((b) =>
                  (b.actions || []).some((a) =>
                    (a?.parameters || []).some(
                      (p) =>
                        ['VERSION', 'BRANCH', 'branch', 'GIT_BRANCH'].includes(String(p?.name || '')) &&
                        String(p?.value || '').trim() === cleanBranch
                    )
                  )
                )
              : null;
            const chosen = branchMatched || candidates[0] || null;
            if (chosen) {
              resolvedBuildNumber = chosen.number;
              resolvedBuildUrl = chosen.url
                ? rewriteToBaseOrigin(chosen.url, this.baseUrl).replace(/\/+$/, '')
                : `${jobUrl}/${resolvedBuildNumber}`;
            } else {
              return { state: 'NOT_FOUND', jobName, jobUrl, reason: 'No matching Jenkins build found since deploy start.' };
            }
          } else {
            return { state: 'UNREACHABLE', jobName, jobUrl, reason: `HTTP ${jRes.status}` };
          }
        } catch (err) {
          return { state: 'UNREACHABLE', jobName, jobUrl, reason: err?.message || 'Job lookup failed' };
        }
      }
    }

    if (!resolvedBuildUrl) {
      return { state: 'UNKNOWN', jobName, jobUrl, reason: 'No tracked Jenkins build URL or start time.' };
    }

    try {
      const bRes = await rawHttpRequest(`${resolvedBuildUrl}/api/json`, {
        method: 'GET',
        headers: this.buildAuthHeaders(),
        insecureTls: Boolean(this.config.insecureTls),
        timeoutMs: 15_000
      });
      if (bRes.status < 200 || bRes.status >= 300) {
        return {
          state: bRes.status === 404 ? 'NOT_FOUND' : 'UNREACHABLE',
          jobName,
          jobUrl,
          buildNumber: resolvedBuildNumber,
          buildUrl: `${resolvedBuildUrl}/`,
          reason: `HTTP ${bRes.status}`
        };
      }
      const bData = JSON.parse(bRes.text);
      const effectiveBuildNumber = bData.number || resolvedBuildNumber || null;

      if (!bData.building && bData.result) {
        const finalStatus = bData.result;
        const isSuccess = finalStatus === 'SUCCESS' || finalStatus === 'TRIGGERED';
        const consoleText = isSuccess ? '' : await this.fetchConsoleText(resolvedBuildUrl);
        const consoleTail = isSuccess
          ? await this.fetchConsoleTail(resolvedBuildUrl)
          : consoleText.length > 2400
            ? `…${consoleText.slice(-2400)}`
            : consoleText;
        return {
          state: 'FINISHED',
          jobName,
          jobUrl,
          buildNumber: effectiveBuildNumber,
          buildUrl: `${resolvedBuildUrl}/`,
          result: finalStatus,
          durationMs: bData.duration || 0,
          consoleTail,
          consoleText
        };
      }

      return {
        state: 'BUILDING',
        jobName,
        jobUrl,
        queueUrl: resolvedQueueUrl,
        buildNumber: effectiveBuildNumber,
        buildUrl: `${resolvedBuildUrl}/`,
        status: 'BUILDING',
        message: `Building ${jobName}${effectiveBuildNumber ? ` #${effectiveBuildNumber}` : ''}...`
      };
    } catch (err) {
      return {
        state: 'UNREACHABLE',
        jobName,
        jobUrl,
        buildNumber: resolvedBuildNumber,
        buildUrl: `${resolvedBuildUrl}/`,
        reason: err?.message || 'Build lookup failed'
      };
    }
  }

  /**
   * Resumes waiting on a Jenkins build that was already queued or building before restart.
   */
  async waitForTrackedBuild({
    jobName,
    branch = '',
    queueUrl = '',
    buildUrl = '',
    buildNumber = null,
    startedAt = null,
    onUpdate = () => {},
    signal
  } = {}) {
    const inspected = await this.inspectBuildState({
      jobName,
      branch,
      queueUrl,
      buildUrl,
      buildNumber,
      startedAt
    });

    if (inspected.state === 'FINISHED') {
      onUpdate({
        jobName,
        jobUrl: inspected.jobUrl,
        buildNumber: inspected.buildNumber,
        buildUrl: inspected.buildUrl,
        status: inspected.result,
        consoleTail: inspected.consoleTail,
        consoleText: inspected.consoleText,
        message: `${jobName} #${inspected.buildNumber || '?'}: ${inspected.result}`
      });
      return {
        jobName,
        jobUrl: inspected.jobUrl,
        buildNumber: inspected.buildNumber,
        buildUrl: inspected.buildUrl,
        result: inspected.result,
        durationMs: inspected.durationMs || 0,
        consoleTail: inspected.consoleTail || '',
        consoleText: inspected.consoleText || ''
      };
    }

    if (inspected.state === 'CANCELLED') {
      throw new Error(`Jenkins queue item for "${jobName}" was cancelled`);
    }

    if (inspected.state !== 'QUEUED' && inspected.state !== 'BUILDING') {
      throw new Error(inspected.reason || `Cannot track Jenkins build for "${jobName}"`);
    }

    return await this.#waitForQueueAndBuild({
      jobName,
      jobUrl: inspected.jobUrl,
      queueUrl: inspected.queueUrl || '',
      buildNumber: inspected.buildNumber || null,
      buildUrl: inspected.buildUrl ? inspected.buildUrl.replace(/\/+$/, '') : '',
      onUpdate,
      signal
    });
  }

  async #waitForQueueAndBuild({
    jobName,
    jobUrl,
    queueUrl = '',
    buildNumber = null,
    buildUrl = '',
    onUpdate = () => {},
    signal
  }) {
    const pollIntervalMs = Number(this.config.pollIntervalMs) || 3000;
    const timeoutMs = Number(this.config.buildTimeoutMs) || 25 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;

    if (!buildUrl && queueUrl) {
      onUpdate({
        jobName,
        jobUrl,
        queueUrl,
        status: 'QUEUED',
        message: `Queued in Jenkins (${jobName})...`
      });

      while (Date.now() < deadline) {
        await sleep(pollIntervalMs, signal);

        const qRes = await rawHttpRequest(`${queueUrl}/api/json`, {
          method: 'GET',
          headers: this.buildAuthHeaders(),
          insecureTls: Boolean(this.config.insecureTls),
          timeoutMs: 15_000
        });

        if (qRes.status >= 200 && qRes.status < 300) {
          const qData = JSON.parse(qRes.text);
          if (qData.cancelled) {
            throw new Error(`Jenkins queue item for "${jobName}" was cancelled`);
          }
          if (qData.executable && qData.executable.number) {
            buildNumber = qData.executable.number;
            buildUrl = qData.executable.url
              ? rewriteToBaseOrigin(qData.executable.url, this.baseUrl).replace(/\/+$/, '')
              : `${jobUrl}/${buildNumber}`;
            break;
          }
          if (qData.why) {
            onUpdate({
              jobName,
              jobUrl,
              queueUrl,
              status: 'QUEUED',
              message: `Queued: ${qData.why}`
            });
          }
        }
      }
    }

    if (!buildNumber || !buildUrl) {
      throw new Error(`Timed out waiting for Jenkins queue to start build for "${jobName}"`);
    }

    onUpdate({
      jobName,
      jobUrl,
      buildNumber,
      buildUrl,
      status: 'BUILDING',
      message: `Building ${jobName} #${buildNumber}...`
    });

    while (Date.now() < deadline) {
      const bRes = await rawHttpRequest(`${buildUrl}/api/json`, {
        method: 'GET',
        headers: this.buildAuthHeaders(),
        insecureTls: Boolean(this.config.insecureTls),
        timeoutMs: 15_000
      });

      if (bRes.status >= 200 && bRes.status < 300) {
        const bData = JSON.parse(bRes.text);

        if (!bData.building && bData.result) {
          const finalStatus = bData.result;
          const isSuccess = finalStatus === 'SUCCESS' || finalStatus === 'TRIGGERED';
          const consoleText = isSuccess ? '' : await this.fetchConsoleText(buildUrl);
          const consoleTail = isSuccess
            ? await this.fetchConsoleTail(buildUrl)
            : (consoleText.length > 2400 ? `…${consoleText.slice(-2400)}` : consoleText);
          onUpdate({
            jobName,
            jobUrl,
            buildNumber,
            buildUrl,
            status: finalStatus,
            consoleTail,
            consoleText,
            message: `${jobName} #${buildNumber}: ${finalStatus}`
          });
          return {
            jobName,
            jobUrl,
            buildNumber,
            buildUrl: `${buildUrl}/`,
            result: finalStatus,
            durationMs: bData.duration || 0,
            consoleTail,
            consoleText
          };
        }

        const consoleTail = await this.fetchConsoleTail(buildUrl);
        onUpdate({
          jobName,
          jobUrl,
          buildNumber,
          buildUrl,
          status: 'BUILDING',
          consoleTail,
          message: `Building ${jobName} #${buildNumber}...`
        });
      }

      await sleep(pollIntervalMs, signal);
    }

    throw new Error(`Timed out waiting for Jenkins build ${jobName} #${buildNumber} to complete`);
  }

  async fetchConsoleText(buildUrl, maxChars = 0) {
    const cleanBuildUrl = String(buildUrl || '').replace(/\/+$/, '');
    if (!cleanBuildUrl) return '';
    try {
      const res = await rawHttpRequest(`${cleanBuildUrl}/consoleText`, {
        method: 'GET',
        headers: this.buildAuthHeaders({ Accept: 'text/plain' }),
        insecureTls: Boolean(this.config.insecureTls),
        timeoutMs: 20_000
      });
      if (res.status >= 200 && res.status < 300 && res.text) {
        if (maxChars > 0 && res.text.length > maxChars) {
          return `…${res.text.slice(-maxChars)}`;
        }
        return res.text;
      }
    } catch {
      // Optional log preview
    }
    return '';
  }

  async fetchConsoleTail(buildUrl, maxChars = 2400) {
    return await this.fetchConsoleText(buildUrl, maxChars);
  }
}
