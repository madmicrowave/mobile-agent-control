import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  ConfigStore,
  discoverWorkspaceRepos,
  expandUserPath,
  parseJenkinsfileJobName,
  resolveDefaultAgyBrainDir,
  resolveLegacyDesktopBrainDir
} from '../src/config.mjs';
import {
  runGit,
  validateGitBranchName,
  getRepoSnapshot,
  detectRepoChangesSinceSnapshot,
  commitAndPushRepoChanges
} from '../src/git-manager.mjs';
import {
  JenkinsClient,
  normalizeJenkinsJobPath,
  rewriteToBaseOrigin
} from '../src/jenkins-client.mjs';
import {
  GitHubClient,
  parseGitHubRepoSlug
} from '../src/github-client.mjs';
import { GoogleCloudClient } from '../src/google-cloud-client.mjs';
import {
  VALID_MODEL_LEVELS,
  GEMINI_MODEL_FAMILIES,
  DEFAULT_AGENT_MODEL_FAMILIES,
  buildAgyArgs,
  isMissingTrajectoryError,
  isFatalAgentResponseError,
  isInvalidModelSelectionError,
  isAgyTimeoutError,
  runAgyTurn,
  normalizeAgyTimeout,
  normalizeAgentTimeoutMinutes,
  isAgyTimeoutDisabled,
  DEFAULT_AGY_TIMEOUT,
  DEFAULT_AGENT_TIMEOUT_MINUTES,
  MIN_AGENT_TIMEOUT_MINUTES,
  MAX_AGY_TIMEOUT_SECONDS,
  parseAgyModelsOutput,
  resolveEffectiveModelAndLevel
} from '../src/agy-runner.mjs';
import {
  executeWorkspaceTool,
  runDirectApiTurn,
  runUnifiedAgentTurn
} from '../src/agent-runner.mjs';
import {
  cleanUserPromptText,
  readTranscriptMessages,
  discoverRecentWorkspaceConversations
} from '../src/transcript-reader.mjs';
import {
  TelegramApi,
  escapeHtml,
  markdownToTelegramHtml,
  splitTelegramText
} from '../src/telegram-api.mjs';
import {
  BotController,
  REPLY_BTN_SETTINGS,
  REPLY_BTN_SWITCH_IDE,
  REPLY_BTN_SWITCH_WORKSPACE,
  formatResetDuration,
  formatAgentErrorForTelegram,
  formatWorkspaceHashtag,
  appendWorkspaceHashtag
} from '../src/bot-controller.mjs';
import { PassThrough } from 'node:stream';
import {
  BOT_COMMANDS,
  startBotRunner,
  acquireSingleInstanceLock,
  promptStartupPassword,
  executeConsoleCommand,
  MissingBotTokenError,
  MissingSessionPasswordError
} from '../src/bot.mjs';
import {
  runSetupWizard,
  runAddIdeWizard,
  runConfigureJenkinsWizard,
  runConfigureGithubWizard,
  runConfigureGoogleCloudWizard,
  runConfigureAiEnginesWizard,
  runTestJenkinsConsole,
  runTestGithubConsole,
  runTestGoogleCloudConsole
} from '../src/setup.mjs';
import { buildLaunchdPlistXml } from '../src/service.mjs';

/**
 * Local HTTP Mock Telegram Bot API server supporting:
 * - getMe, setMyCommands, getUpdates, sendMessage, editMessageText,
 *   editMessageReplyMarkup, answerCallbackQuery, deleteMessage, getFile, and /file/bot<token>/...
 */
async function startMockTelegramServer() {
  const sentMessages = [];
  const sentDocuments = [];
  const deletedMessages = [];
  const editedMessages = [];
  const clearedMarkupMessages = [];
  const callbackAnswers = [];
  const updateQueue = [];
  const pollErrors = [];
  const myCommandsCalls = [];
  const deleteMyCommandsCalls = [];
  let lastPollConnectionHeader = '';
  let nextMsgId = 100;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname.startsWith('/file/bot')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(Buffer.from('FAKE_JPEG_IMAGE_BYTES_12345', 'utf8'));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const bodyText = bodyBuf.toString('utf8');
    const contentTypeHeader = String(req.headers['content-type'] || '');
    const method = url.pathname.split('/').pop();

    if (method === 'sendDocument') {
      const boundaryMatch = contentTypeHeader.match(/boundary=([^\s;]+)/i);
      const boundary = boundaryMatch ? boundaryMatch[1] : '';
      const rawMultipart = bodyBuf.toString('utf8');
      const chatMatch = rawMultipart.match(/name="chat_id"\r\n\r\n([^\r\n]+)/);
      const fnMatch = rawMultipart.match(/filename="([^"]+)"/);
      const captionMatch = rawMultipart.match(/name="caption"\r\n\r\n([\s\S]*?)\r\n--/);
      const docPartMatch = rawMultipart.match(/name="document"[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/);
      const docMsg = {
        message_id: nextMsgId++,
        chat: { id: chatMatch ? Number(chatMatch[1]) || chatMatch[1] : null },
        document: {
          file_name: fnMatch ? fnMatch[1] : 'file.md',
          content: docPartMatch ? docPartMatch[1] : ''
        },
        caption: captionMatch ? captionMatch[1] : ''
      };
      sentDocuments.push(docMsg);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: docMsg }));
      return;
    }

    const payload = bodyText ? JSON.parse(bodyText) : {};

    if (method === 'getMe') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          result: { id: 999001, is_bot: true, first_name: 'AGY Controller', username: 'agy_ctrl_bot' }
        })
      );
      return;
    }

    if (method === 'setMyCommands') {
      myCommandsCalls.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'deleteMyCommands') {
      deleteMyCommandsCalls.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'getUpdates') {
      lastPollConnectionHeader = String(req.headers.connection || '');
      if (pollErrors.length > 0) {
        const nextErr = pollErrors.shift();
        res.writeHead(nextErr.status || 429, { 'Content-Type': nextErr.contentType || 'application/json' });
        res.end(nextErr.rawBody ?? JSON.stringify(nextErr.body));
        return;
      }
      const offset = Number(payload.offset || 0);
      const ready = updateQueue.filter((u) => u.update_id >= offset);
      while (updateQueue.length > 0 && updateQueue[0].update_id < offset) {
        updateQueue.shift();
      }
      const batch = ready.splice(0, 10);
      for (const item of batch) {
        const idx = updateQueue.findIndex((u) => u.update_id === item.update_id);
        if (idx !== -1) updateQueue.splice(idx, 1);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: batch }));
      return;
    }

    if (method === 'sendMessage') {
      const msg = {
        message_id: nextMsgId++,
        chat: { id: payload.chat_id },
        text: payload.text,
        parse_mode: payload.parse_mode || null,
        reply_markup: payload.reply_markup || null,
        reply_to_message_id: payload.reply_to_message_id || null
      };
      sentMessages.push(msg);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: msg }));
      return;
    }

    if (method === 'editMessageText') {
      editedMessages.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: payload }));
      return;
    }

    if (method === 'editMessageReplyMarkup') {
      clearedMarkupMessages.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'deleteMessage') {
      deletedMessages.push({ chatId: payload.chat_id, messageId: payload.message_id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'answerCallbackQuery') {
      callbackAnswers.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }

    if (method === 'getFile') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            file_id: payload.file_id,
            file_path: `photos/${payload.file_id}.jpg`
          }
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, description: `Unknown mock Telegram method: ${method}` }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sentMessages,
    sentDocuments,
    deletedMessages,
    editedMessages,
    clearedMarkupMessages,
    callbackAnswers,
    updateQueue,
    pollErrors,
    myCommandsCalls,
    deleteMyCommandsCalls,
    getLastPollConnectionHeader: () => lastPollConnectionHeader,
    clearSent() {
      sentMessages.length = 0;
      sentDocuments.length = 0;
      editedMessages.length = 0;
      clearedMarkupMessages.length = 0;
    },
    lastSent() {
      return sentMessages[sentMessages.length - 1] || null;
    },
    lastEdited() {
      return editedMessages[editedMessages.length - 1] || null;
    },
    lastSentOrEdited() {
      return editedMessages[editedMessages.length - 1] || sentMessages[sentMessages.length - 1] || null;
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/**
 * Local HTTP Mock Jenkins server supporting nested folder paths (`/job/A/job/B/job/C`),
 * parameterized triggers (`VERSION=<branch>`), queue polling, and configurable `SUCCESS` / `FAILURE`.
 */
async function startMockJenkinsServer() {
  const state = {
    nextBuildNum: 1,
    triggeredBuilds: [],
    nextOutcome: {
      result: 'SUCCESS',
      consoleText: 'Deploying container...\nHealthcheck OK\nFinished: SUCCESS\n'
    }
  };

  const builds = new Map();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/crumbIssuer/api/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ crumbRequestField: 'Jenkins-Crumb', crumb: 'crumb-xyz' }));
      return;
    }

    if (url.pathname === '/api/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jobs: [
            {
              name: 'Prod',
              jobs: [
                {
                  name: 'payments',
                  jobs: [
                    { name: 'payments.example.com-GATE' },
                    { name: 'payments.example.com-BACKOFFICE' }
                  ]
                }
              ]
            },
            { name: 'extra_service', url: `${state.baseUrl}/job/extra_service/` }
          ]
        })
      );
      return;
    }

    function decodeJobSegments(jobPathPart) {
      return jobPathPart
        .split('/job/')
        .filter(Boolean)
        .map((s) => decodeURIComponent(s))
        .join('/');
    }

    const triggerMatch = url.pathname.match(/^((?:\/job\/[^/]+)+)\/buildWithParameters$/);
    if (req.method === 'POST' && triggerMatch) {
      const jobName = decodeJobSegments(triggerMatch[1]);
      const jobUrlSegments = triggerMatch[1];
      const version = url.searchParams.get('VERSION') || 'master';
      const buildNumber = state.nextBuildNum++;
      const record = {
        jobName,
        jobUrlSegments,
        version,
        buildNumber,
        result: state.nextOutcome.result,
        consoleText: state.nextOutcome.consoleText,
        polls: 0
      };
      builds.set(`${jobName}:${buildNumber}`, record);
      state.triggeredBuilds.push(record);
      if (typeof state.onBuildTriggered === 'function') {
        state.onBuildTriggered(record);
      }

      res.writeHead(201, {
        Location: `http://127.0.0.1:8080/queue/item/${buildNumber}/`
      });
      res.end();
      return;
    }

    const queueMatch = url.pathname.match(/^\/queue\/item\/(\d+)\/api\/json$/);
    if (queueMatch) {
      const num = Number(queueMatch[1]);
      const rec = state.triggeredBuilds.find((b) => b.buildNumber === num);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          cancelled: false,
          executable: {
            number: num,
            url: `http://127.0.0.1:8080${rec.jobUrlSegments}/${num}/`
          }
        })
      );
      return;
    }

    const buildJsonMatch = url.pathname.match(/^((?:\/job\/[^/]+)+)\/(\d+)\/api\/json$/);
    if (buildJsonMatch) {
      const jobName = decodeJobSegments(buildJsonMatch[1]);
      const num = Number(buildJsonMatch[2]);
      const rec = builds.get(`${jobName}:${num}`);
      rec.polls += 1;
      const stillBuilding = Boolean(rec.holdBuilding) || rec.polls < 2;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          building: stillBuilding,
          result: stillBuilding ? null : rec.result,
          duration: 420
        })
      );
      return;
    }

    const consoleMatch = url.pathname.match(/^((?:\/job\/[^/]+)+)\/(\d+)\/consoleText$/);
    if (consoleMatch) {
      const jobName = decodeJobSegments(consoleMatch[1]);
      const num = Number(consoleMatch[2]);
      const rec = builds.get(`${jobName}:${num}`);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(rec?.consoleText || '');
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  state.baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl: state.baseUrl,
    triggeredBuilds: state.triggeredBuilds,
    setNextOutcome(result, consoleText) {
      state.nextOutcome = { result, consoleText };
    },
    setOnBuildTriggered(fn) {
      state.onBuildTriggered = fn;
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/**
 * Creates a bare origin repo and local clone checked out on `branchName`.
 */
async function createBareAndClonedRepo(
  baseDir,
  repoName,
  jenkinsJobName = '',
  { workRootOverride = '', branchName = 'master' } = {}
) {
  const bareDir = path.join(baseDir, 'remotes', `${repoName}.git`);
  const workRoot = workRootOverride || path.join(baseDir, 'workspaces', `${repoName}-ws`);
  const cloneDir = path.join(workRoot, repoName);

  await fsp.mkdir(bareDir, { recursive: true });
  await fsp.mkdir(workRoot, { recursive: true });

  await runGit(bareDir, ['init', '--bare', `--initial-branch=${branchName}`]);
  await runGit(workRoot, ['clone', bareDir, cloneDir]);
  await runGit(cloneDir, ['config', 'user.name', 'Test User']);
  await runGit(cloneDir, ['config', 'user.email', 'test@example.com']);
  await runGit(cloneDir, ['checkout', '-B', branchName]);

  await fsp.mkdir(path.join(cloneDir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(cloneDir, 'src', 'app.js'), 'export const version = 1;\n', 'utf8');
  if (jenkinsJobName) {
    await fsp.writeFile(
      path.join(cloneDir, 'Jenkinsfile'),
      `def name = '${jenkinsJobName}'\npipeline {}\n`,
      'utf8'
    );
  }

  await runGit(cloneDir, ['add', '-A']);
  await runGit(cloneDir, ['commit', '-m', 'Initial commit']);
  await runGit(cloneDir, ['push', '-u', 'origin', branchName]);

  return { bareDir, workRoot, cloneDir };
}

describe('Unit Helpers & Interactive Setup Wizard', () => {
  it('parses Jenkinsfile job name, expands paths, and normalizes nested Jenkins URLs cleanly', () => {
    assert.equal(parseJenkinsfileJobName("def name = 'billing_api'\n"), 'billing_api');
    assert.equal(parseJenkinsfileJobName('name = "portal_web"'), 'portal_web');
    assert.equal(parseJenkinsfileJobName('pipeline {}'), null);

    assert.equal(expandUserPath("'~/my-folder'"), path.join(os.homedir(), 'my-folder'));

    assert.equal(normalizeJenkinsJobPath('billing_api'), '/job/billing_api');
    assert.equal(
      normalizeJenkinsJobPath('Prod/payments/payments.example.com-GATE'),
      '/job/Prod/job/payments/job/payments.example.com-GATE'
    );
    assert.equal(
      rewriteToBaseOrigin('http://127.0.0.1:8080/queue/item/99/', 'https://jenkins.example.com'),
      'https://jenkins.example.com/queue/item/99/'
    );
  });

  it('builds agy CLI arguments with attached photos, --add-dir, AI models (Gemini & Claude Opus 5.5), and 4 model levels (low/medium/high/xhigh)', async () => {
    assert.deepEqual(VALID_MODEL_LEVELS, ['low', 'medium', 'high', 'xhigh']);
    assert.ok(GEMINI_MODEL_FAMILIES.some((f) => f.family === 'claude-opus-5-5'));
    assert.ok(GEMINI_MODEL_FAMILIES.some((f) => f.family === 'gemini-4-carbon'));
    assert.ok(GEMINI_MODEL_FAMILIES.some((f) => f.family === 'gemini-4-neon'));
    assert.ok(GEMINI_MODEL_FAMILIES.some((f) => f.family === 'gemini-4-hydrogen'));
    assert.ok(GEMINI_MODEL_FAMILIES.some((f) => f.family === 'gemini-pro-orchestrator' && f.label === 'Orchestrator'));

    // Orchestrator maps low -> argon, medium -> carbon (base), high -> neon without separate submodels
    const orchLow = resolveEffectiveModelAndLevel({ model: 'orchestrator', modelLevel: 'low' });
    assert.equal(orchLow.family, 'gemini-pro-orchestrator');
    assert.equal(orchLow.modelId, 'gemini-pro-orchestrator-argon');
    assert.equal(orchLow.effort, 'low');
    assert.equal(orchLow.displayLabel, 'Orchestrator (low)');

    const orchMed = resolveEffectiveModelAndLevel({ model: 'gemini-pro-orchestrator', modelLevel: 'medium' });
    assert.equal(orchMed.family, 'gemini-pro-orchestrator');
    assert.equal(orchMed.modelId, 'gemini-pro-orchestrator');
    assert.equal(orchMed.effort, 'medium');
    assert.equal(orchMed.displayLabel, 'Orchestrator (medium)');

    const orchHigh = resolveEffectiveModelAndLevel({ model: 'gemini-pro-orchestrator', modelLevel: 'high' });
    assert.equal(orchHigh.family, 'gemini-pro-orchestrator');
    assert.equal(orchHigh.modelId, 'gemini-pro-orchestrator-neon');
    assert.equal(orchHigh.effort, 'high');
    assert.equal(orchHigh.displayLabel, 'Orchestrator (high)');

    const orchFromSubmodel = resolveEffectiveModelAndLevel({ model: 'gemini-pro-orchestrator-argon', modelLevel: '' });
    assert.equal(orchFromSubmodel.family, 'gemini-pro-orchestrator');
    assert.equal(orchFromSubmodel.modelId, 'gemini-pro-orchestrator-argon');
    assert.equal(orchFromSubmodel.effort, 'low');

    const resolved = resolveEffectiveModelAndLevel({ model: 'gemeni 3.8', modelLevel: 'high' });
    assert.equal(resolved.modelId, 'gemini-3.8-flash-high');
    assert.equal(resolved.effort, 'high');

    const switchedTier = resolveEffectiveModelAndLevel({
      model: 'gemini-3.8-flash-high',
      modelLevel: 'low'
    });
    assert.equal(switchedTier.modelId, 'gemini-3.8-flash-low');
    assert.equal(switchedTier.effort, 'low');

    const neonXHigh = resolveEffectiveModelAndLevel({
      model: 'gemini-4-neon',
      modelLevel: 'extra high'
    });
    assert.equal(neonXHigh.modelId, 'gemini-4-neon-xhigh');
    assert.equal(neonXHigh.effort, 'xhigh');
    assert.equal(neonXHigh.displayLabel, 'Gemini 4 Neon (xhigh)');

    const hydrogenXHigh = resolveEffectiveModelAndLevel({
      model: 'gemini 4 hydrogen',
      modelLevel: 'xhigh'
    });
    assert.equal(hydrogenXHigh.modelId, 'gemini-4-hydrogen-xhigh');
    assert.equal(hydrogenXHigh.effort, 'xhigh');
    assert.equal(hydrogenXHigh.displayLabel, 'Gemini 4 Hydrogen (xhigh)');

    const carbonLow = resolveEffectiveModelAndLevel({
      model: 'gemini 4 carbon',
      modelLevel: 'low'
    });
    assert.equal(carbonLow.modelId, 'gemini-4-carbon-low');
    assert.equal(carbonLow.effort, 'low');
    assert.equal(carbonLow.displayLabel, 'Gemini 4 Carbon (low)');

    const carbonMed = resolveEffectiveModelAndLevel({
      model: 'gemini-4-carbon',
      modelLevel: 'medium'
    });
    assert.equal(carbonMed.modelId, 'gemini-4-carbon-medium');
    assert.equal(carbonMed.effort, 'medium');
    assert.equal(carbonMed.displayLabel, 'Gemini 4 Carbon (medium)');

    const carbonHigh = resolveEffectiveModelAndLevel({
      model: 'carbon',
      modelLevel: 'high'
    });
    assert.equal(carbonHigh.modelId, 'gemini-4-carbon-high');
    assert.equal(carbonHigh.effort, 'high');
    assert.equal(carbonHigh.displayLabel, 'Gemini 4 Carbon (high)');

    const opusResolved = resolveEffectiveModelAndLevel({
      model: 'cloud opus 5.5',
      modelLevel: 'medium'
    });
    assert.equal(opusResolved.modelId, 'claude-opus-5-5-medium');
    assert.equal(opusResolved.effort, 'medium');
    assert.equal(opusResolved.displayLabel, 'Claude Opus 5.5 (medium)');

    // Model without xhigh tier falls back to high
    const flashMax = resolveEffectiveModelAndLevel({
      model: 'gemini-3.8-flash',
      modelLevel: 'max'
    });
    assert.equal(flashMax.modelId, 'gemini-3.8-flash-high');
    assert.equal(flashMax.effort, 'xhigh');

    const args = buildAgyArgs({
      prompt: 'Update header',
      imagePaths: ['/tmp/bot-uploads/shot1.jpg'],
      conversationId: 'conv-abc',
      model: 'gemini-3.8-flash',
      modelLevel: 'high',
      skipPermissions: true,
      extraDirs: ['/tmp/shared-lib']
    });
    assert.ok(args.includes('--dangerously-skip-permissions'));
    assert.ok(args.includes('--conversation'));
    assert.ok(args.includes('conv-abc'));
    assert.ok(args.includes('--model'));
    assert.ok(args.includes('gemini-3.8-flash-high'));
    assert.ok(!args.includes('--effort'));
    assert.ok(args.includes('/tmp/bot-uploads'));
    assert.ok(args.includes('/tmp/shared-lib'));
    assert.match(args[1], /Attached User Photo\(s\)/);
    assert.match(args[1], /\/tmp\/bot-uploads\/shot1\.jpg/);

    // Tier-suffixed and Orchestrator models omit --effort since agy encodes effort in the model ID
    const carbonArgs = buildAgyArgs({
      prompt: 'Fix bug',
      model: 'gemini-4-carbon',
      modelLevel: 'medium'
    });
    assert.ok(carbonArgs.includes('--model'));
    assert.ok(carbonArgs.includes('gemini-4-carbon-medium'));
    assert.ok(!carbonArgs.includes('--effort'));

    const orchArgs = buildAgyArgs({
      prompt: 'Plan task',
      model: 'gemini-pro-orchestrator',
      modelLevel: 'medium'
    });
    assert.ok(orchArgs.includes('--model'));
    assert.ok(orchArgs.includes('gemini-pro-orchestrator'));
    assert.ok(!orchArgs.includes('--effort'));

    // Default model (no --model flag) still forwards --effort when specified
    const defaultArgs = buildAgyArgs({
      prompt: 'Quick check',
      model: 'default',
      modelLevel: 'high'
    });
    assert.ok(!defaultArgs.includes('--model'));
    assert.ok(defaultArgs.includes('--effort'));
    assert.ok(defaultArgs.includes('high'));

    // Automatic fallback when agy rejects --model as unrecognized
    assert.equal(
      isInvalidModelSelectionError(
        'error: invalid model selection (--model "gemini-4-carbon-medium" --effort ""): model gemini-4-carbon-medium is not recognized as a known model or custom model in settings'
      ),
      true
    );
    assert.equal(isInvalidModelSelectionError('normal network error'), false);

    const mockAgyDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-mock-agy-'));
    const mockAgyPath = path.join(mockAgyDir, 'agy');
    await fsp.writeFile(
      mockAgyPath,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--model')) {
  console.error('error: invalid model selection (--model "gemini-4-carbon-medium" --effort ""): model gemini-4-carbon-medium is not recognized as a known model or custom model in settings');
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '' } }));
  process.exit(1);
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-fallback', status: 'SUCCESS', response: 'fallback ok' } }));
`,
      { mode: 0o755 }
    );
    try {
      const logs = [];
      const fallbackRes = await runAgyTurn({
        agyBin: mockAgyPath,
        workspacePath: mockAgyDir,
        prompt: 'Test fallback',
        model: 'gemini-4-carbon',
        modelLevel: 'medium',
        onLog: (line) => logs.push(line)
      }).promise;
      assert.equal(fallbackRes.response, 'fallback ok');
      assert.equal(fallbackRes.conversationId, 'conv-fallback');
      assert.ok(logs.some((l) => /retrying with agy default model/i.test(l)));
    } finally {
      await fsp.rm(mockAgyDir, { recursive: true, force: true });
    }

    // Timeout normalization: defaults to 45m0s (45 min), min non-zero 5 min in settings, 0 = unlimited ('0s'), uncapped above 30m
    assert.equal(DEFAULT_AGENT_TIMEOUT_MINUTES, 45);
    assert.equal(MIN_AGENT_TIMEOUT_MINUTES, 5);
    assert.equal(DEFAULT_AGY_TIMEOUT, '45m0s');
    assert.equal(normalizeAgyTimeout(), '45m0s');
    assert.equal(normalizeAgyTimeout('45m0s'), '45m0s');
    assert.equal(normalizeAgyTimeout('45m'), '45m0s');
    assert.equal(normalizeAgyTimeout(45), '45m0s');
    assert.equal(normalizeAgyTimeout('60m'), '60m0s');
    assert.equal(normalizeAgyTimeout('120m'), '120m0s');
    assert.equal(normalizeAgyTimeout('30m0s'), '30m0s');
    assert.equal(normalizeAgyTimeout('30m'), '30m0s');
    assert.equal(normalizeAgyTimeout('10m'), '10m0s');
    assert.equal(normalizeAgyTimeout('600s'), '10m0s');
    assert.equal(normalizeAgyTimeout('2m30s'), '2m30s');
    assert.equal(normalizeAgyTimeout('120s'), '2m0s');
    assert.equal(normalizeAgyTimeout(0), '0s');
    assert.equal(normalizeAgyTimeout('0'), '0s');
    assert.equal(normalizeAgyTimeout('0s'), '0s');
    assert.equal(normalizeAgyTimeout('none'), '0s');
    assert.equal(normalizeAgyTimeout('disabled'), '0s');
    assert.equal(normalizeAgyTimeout('off'), '0s');
    assert.equal(normalizeAgyTimeout('unlimited'), '0s');
    assert.ok(isAgyTimeoutDisabled(0));
    assert.ok(isAgyTimeoutDisabled('0s'));
    assert.ok(isAgyTimeoutDisabled('disabled'));
    assert.ok(isAgyTimeoutDisabled('unlimited'));
    assert.equal(isAgyTimeoutDisabled('45m0s'), false);

    // Settings minutes normalization: default 45, min non-zero 5, 0 = unlimited, legacy '30m0s' migrates to 45
    assert.equal(normalizeAgentTimeoutMinutes(undefined, ''), 45);
    assert.equal(normalizeAgentTimeoutMinutes(undefined, '30m0s'), 45);
    assert.equal(normalizeAgentTimeoutMinutes(30, '30m0s'), 30);
    assert.equal(normalizeAgentTimeoutMinutes(45), 45);
    assert.equal(normalizeAgentTimeoutMinutes(90), 90);
    assert.equal(normalizeAgentTimeoutMinutes(5), 5);
    assert.equal(normalizeAgentTimeoutMinutes(3), 5);
    assert.equal(normalizeAgentTimeoutMinutes(1), 5);
    assert.equal(normalizeAgentTimeoutMinutes(0), 0);
    assert.equal(normalizeAgentTimeoutMinutes(-5), 0);
    assert.equal(normalizeAgentTimeoutMinutes(undefined, '0s'), 0);

    // Timeout error detection & non-fatal resolution
    assert.ok(isAgyTimeoutError('[agy] print timeout after 45m0s with turn in progress; returning partial output'));
    assert.ok(isAgyTimeoutError('[agy] print timeout after 30m0s with turn in progress; returning partial output'));
    assert.ok(isAgyTimeoutError('[agy] print timeout after 5m0s with turn in progress; returning partial output'));
    assert.ok(isAgyTimeoutError('AGY_ERROR: {"status":"DEADLINE_EXCEEDED","reason":"print_timeout"}'));
    assert.ok(isAgyTimeoutError('error: print timeout after 5m0s'));
    assert.equal(isAgyTimeoutError('syntax error: unexpected token'), false);
    assert.equal(isFatalAgentResponseError('[agy] print timeout after 5m0s'), false);

    // buildAgyArgs default timeout is 45m0s, supports custom durations (e.g. 60m0s), and supports disabled 0s
    assert.ok(args.includes('--print-timeout'));
    assert.equal(args[args.indexOf('--print-timeout') + 1], '45m0s');
    const customArgs = buildAgyArgs({ prompt: 'test', timeout: '60m' });
    assert.equal(customArgs[customArgs.indexOf('--print-timeout') + 1], '60m0s');
    const disabledArgs = buildAgyArgs({ prompt: 'test', timeout: '0' });
    assert.equal(disabledArgs[disabledArgs.indexOf('--print-timeout') + 1], '0s');

    const plistXml = buildLaunchdPlistXml({
      projectRoot: '/opt/mobile-agent-control',
      homeDir: '/Users/example'
    });
    assert.match(plistXml, /com\.domonk\.mobile-agent-control/);
    assert.match(plistXml, /GIT_TERMINAL_PROMPT/);
  });

  it('executes workspace tools and supports Option 1 (CLI) & Option 2 (Direct API) unified runner', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-tools-test-'));
    try {
      // 1. write_file
      const writeRes = await executeWorkspaceTool(tmpDir, 'write_file', {
        path: 'src/main.js',
        content: 'console.log("hello world");\n'
      });
      assert.match(writeRes, /Successfully wrote/);

      // 2. read_file
      const readContent = await executeWorkspaceTool(tmpDir, 'read_file', { path: 'src/main.js' });
      assert.equal(readContent, 'console.log("hello world");\n');

      // 3. edit_file
      const editRes = await executeWorkspaceTool(tmpDir, 'edit_file', {
        path: 'src/main.js',
        target: 'hello world',
        replacement: 'hello agent'
      });
      assert.match(editRes, /Successfully edited/);
      const afterEdit = await executeWorkspaceTool(tmpDir, 'read_file', { path: 'src/main.js' });
      assert.equal(afterEdit, 'console.log("hello agent");\n');

      // 4. list_dir
      const listRes = await executeWorkspaceTool(tmpDir, 'list_dir', { path: 'src' });
      assert.match(listRes, /main\.js/);

      // 5. run_command
      const cmdRes = await executeWorkspaceTool(tmpDir, 'run_command', { command: 'node src/main.js' });
      assert.equal(cmdRes, 'hello agent');

      // 6. Direct API error when key missing
      assert.rejects(
        async () => {
          const { promise } = runDirectApiTurn({
            workspacePath: tmpDir,
            prompt: 'Test prompt',
            provider: 'deepseek',
            apiKey: ''
          });
          await promise;
        },
        /DeepSeek API key is not configured/
      );

      // 7. Model normalization for new providers
      const dskNorm = resolveEffectiveModelAndLevel({ model: 'deepseek-chat' });
      assert.equal(dskNorm.modelId, 'deepseek-chat');
      assert.equal(dskNorm.displayLabel, 'DeepSeek V3');

      const gpt4oNorm = resolveEffectiveModelAndLevel({ model: 'gpt-4o' });
      assert.equal(gpt4oNorm.modelId, 'gpt-4o');
      assert.equal(gpt4oNorm.displayLabel, 'OpenAI GPT-4o');

      const qwenNorm = resolveEffectiveModelAndLevel({ model: 'qwen-2.5-coder' });
      assert.equal(qwenNorm.modelId, 'qwen-2.5-coder-32b');
      assert.equal(qwenNorm.displayLabel, 'Qwen 2.5 Coder 32B');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates git branch names accurately', async () => {
    assert.equal(await validateGitBranchName('feat/mobile-fix'), true);
    assert.equal(await validateGitBranchName('release-2.0'), true);
    assert.equal(await validateGitBranchName('bad branch name'), false);
    assert.equal(await validateGitBranchName('bad..branch'), false);
    assert.equal(await validateGitBranchName('-flag'), false);
  });

  it('escapes HTML and splits oversized Telegram messages safely', () => {
    assert.equal(escapeHtml('<b>a & b</b>'), '&lt;b&gt;a &amp; b&lt;/b&gt;');
    const longText = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${'x'.repeat(40)}`).join('\n');
    const chunks = splitTelegramText(longText, 1500);
    assert.ok(chunks.length >= 4);
    for (const c of chunks) {
      assert.ok(c.length <= 1500);
    }
  });

  it('cleans Antigravity transcript XML wrappers and discovers workspace conversations', async () => {
    const raw =
      '<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_REQUEST>\nFix login button\n[Attached User Photo(s) — read each image file:\n  1. /tmp/a.jpg]\n\n[Telegram Controller Instruction: Modify workspace files only.]\n</USER_REQUEST>';
    assert.equal(cleanUserPromptText(raw), 'Fix login button');

    const tmpBrain = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-brain-unit-'));
    try {
      const convDir = path.join(tmpBrain, 'conv-111', '.system_generated', 'logs');
      await fsp.mkdir(convDir, { recursive: true });
      const lines = [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Active Workspaces:\n- /tmp/ws-alpha\n<USER_REQUEST>First prompt</USER_REQUEST>'
        }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'First answer' }),
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Second prompt</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Second answer' })
      ];
      await fsp.writeFile(path.join(convDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, 'utf8');

      const msgs = await readTranscriptMessages(tmpBrain, 'conv-111');
      assert.equal(msgs.length, 4);
      assert.equal(msgs[0].text, 'First prompt');
      assert.equal(msgs[3].text, 'Second answer');

      const found = await discoverRecentWorkspaceConversations(tmpBrain, '/tmp/ws-alpha');
      assert.equal(found.length, 1);
      assert.equal(found[0].conversationId, 'conv-111');
      assert.equal(found[0].preview, 'Second prompt');

      // When a sibling `conversations/` trajectory store exists (like `~/.gemini/antigravity-cli/conversations`),
      // only conversations with a corresponding `<id>.db` file are treated as resumable.
      const tmpCliRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-cli-root-'));
      try {
        const cliBrain = path.join(tmpCliRoot, 'brain');
        const cliConvs = path.join(tmpCliRoot, 'conversations');
        await fsp.mkdir(cliConvs, { recursive: true });
        for (const id of ['conv-has-db', 'conv-missing-db']) {
          const logsDir = path.join(cliBrain, id, '.system_generated', 'logs');
          await fsp.mkdir(logsDir, { recursive: true });
          await fsp.writeFile(
            path.join(logsDir, 'transcript.jsonl'),
            `${JSON.stringify({
              type: 'USER_INPUT',
              content: 'Active Workspaces:\n- /tmp/ws-beta\n<USER_REQUEST>Hello</USER_REQUEST>'
            })}\n`,
            'utf8'
          );
        }
        await fsp.writeFile(path.join(cliConvs, 'conv-has-db.db'), 'sqlite', 'utf8');

        const cliFound = await discoverRecentWorkspaceConversations(cliBrain, '/tmp/ws-beta');
        assert.deepEqual(
          cliFound.map((c) => c.conversationId),
          ['conv-has-db']
        );
      } finally {
        await fsp.rm(tmpCliRoot, { recursive: true, force: true });
      }

      // Verify CLI brain dir default & legacy Desktop IDE brain dir auto-migration
      assert.match(resolveDefaultAgyBrainDir('/Users/demo'), /\/Users\/demo\/\.gemini\/antigravity-cli\/brain$/);
      assert.equal(
        isMissingTrajectoryError(
          new Error(
            'Agent finished with status ERROR: error: failed to send message: not_found: trajectory not found: 554658dd-7e8d-41fb-8d30-74c4673458dc: not found'
          )
        ),
        true
      );
      assert.equal(isMissingTrajectoryError(new Error('Agent run stopped by user')), false);
      assert.equal(
        isFatalAgentResponseError(
          'error: failed to send message: not_found: trajectory not found: 123'
        ),
        true
      );
      assert.equal(isFatalAgentResponseError(''), true);
      assert.equal(isFatalAgentResponseError('   '), true);
      assert.equal(isFatalAgentResponseError('resource_exhausted: quota exceeded'), true);
      assert.equal(
        isFatalAgentResponseError(
          'All 4 requested changes have been implemented across the project:\n\n### 1. Updated strings'
        ),
        false
      );
      assert.equal(
        isFatalAgentResponseError('I have updated the code according to your instructions.'),
        false
      );

      const tmpMigrateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-cfg-migrate-'));
      try {
        await fsp.writeFile(
          path.join(tmpMigrateDir, 'config.json'),
          JSON.stringify({
            telegramBotToken: '111:TOK',
            antigravityBrainDir: resolveLegacyDesktopBrainDir()
          }),
          'utf8'
        );
        const migStore = new ConfigStore(tmpMigrateDir);
        await migStore.init({ seedWorkspaces: [] });
        assert.equal(migStore.config.antigravityBrainDir, resolveDefaultAgyBrainDir());
      } finally {
        await fsp.rm(tmpMigrateDir, { recursive: true, force: true });
      }
    } finally {
      await fsp.rm(tmpBrain, { recursive: true, force: true });
    }
  });

  it('throws MissingBotTokenError / MissingSessionPasswordError and prompts startup password on stdin', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-missing-token-'));
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    try {
      await assert.rejects(
        () => startBotRunner({ dataDir: tmpDir, seedWorkspaces: [], sessionPassword: 'abc' }),
        (err) => err instanceof MissingBotTokenError
      );

      process.env.TELEGRAM_BOT_TOKEN = '123456:DUMMY_TOKEN';
      await assert.rejects(
        () => startBotRunner({ dataDir: tmpDir, seedWorkspaces: [], sessionPassword: '   ' }),
        (err) => err instanceof MissingSessionPasswordError
      );

      // Verify promptStartupPassword re-prompts on empty line and returns trimmed password
      const fakeIn = new PassThrough();
      const fakeOut = new PassThrough();
      let outText = '';
      fakeOut.on('data', (c) => {
        outText += c.toString('utf8');
      });
      fakeIn.write('   \n');
      fakeIn.write('run-only-pass-42\n');
      fakeIn.end();

      const entered = await promptStartupPassword({
        inputStream: fakeIn,
        outputStream: fakeOut
      });
      assert.equal(entered, 'run-only-pass-42');
      assert.match(outText, /Password cannot be empty/);
    } finally {
      if (prevToken !== undefined) {
        process.env.TELEGRAM_BOT_TOKEN = prevToken;
      } else {
        delete process.env.TELEGRAM_BOT_TOKEN;
      }
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs interactive setup wizard (Steps 1-7) scanning folders, Gemini models/levels, branches, paths, and Jenkins jobs', async () => {
    const tmpSetupRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-setup-wiz-'));
    try {
      const wsDir = path.join(tmpSetupRoot, 'my-stack');
      await createBareAndClonedRepo(tmpSetupRoot, 'api-service', 'api_default', {
        workRootOverride: wsDir,
        branchName: 'main'
      });
      await createBareAndClonedRepo(tmpSetupRoot, 'shared-utils', '', {
        workRootOverride: wsDir,
        branchName: 'develop'
      });
      // Non-git docs folder should be ignored gracefully
      await fsp.mkdir(path.join(wsDir, 'docs-notes'), { recursive: true });

      const answers = [
        '999888:BOT_TOK',             // 1. Telegram Bot Token
        '1001, 1002',                 // 2. Allowed User IDs
        'https://jenkins.example.com',// 3. Jenkins Base URL
        'deploy-bot',                 // 5. Jenkins Username
        'jenkins-api-tok-xyz',        // 6. Jenkins API Token
        'ghp_mock_token_12345',       // 7. GitHub Personal Access Token (PAT)
        'acme-org',                   // 8. Default GitHub Owner / Org
        'my-gcp-project',             // 9. Google Cloud Project ID
        '-',                          // 10. Service Account Key JSON
        'us-central1',                // 11. Google Cloud Region
        'gemini-4-hydrogen',        // 12. Default AI Model
        'high',                       // 13. Default Effort
        '1',                          // 14. AI Execution Engine (1: agy)
        '',                           // 15. Antigravity CLI path (keep default)
        '',                           // 16. Aider CLI path (keep default)
        'n',                          // 17. Configure Direct API keys? -> No
        wsDir,                        // 18. Paste workspace directory
        'stack',                      // Workspace short name
        'My Stack',                   // Workspace display label
        'gemini 4 hydrogen',          // Gemini model
        'high',                       // Model level
        'https://app.example.com',    // Staging URL
        '-',                          // Extra --add-dir paths
        'multi',                      // Deployment environments: multi (staging + prod)
        'https://prod.example.com',   // Production URL (optional)
        // Repo 1: api-service
        'y',                          // Include repo?
        '',                           // Repo path (keep default)
        '',                           // Git branch (keep detected 'main')
        'y',                          // Enable Jenkins deploy?
        'Staging/MyStack/api-service',// Staging Jenkins job path
        'https://jenkins.example.com/job/Prod/job/MyStack/job/api-service/', // Prod Jenkins job URL link!
        // Repo 2: shared-utils
        'y',                          // Include repo?
        '',                           // Repo path (keep default)
        'develop',                    // Git branch
        'n',                          // Enable Jenkins deploy? -> No!
        // Extra workspace-level Staging Jenkins jobs
        'Staging/MyStack/web-frontend',
        // Extra workspace-level Production Jenkins jobs
        'Prod/MyStack/web-frontend',
        // Quick `model 1` shortcut to verify changing Gemini model & level in setup
        'model 1',
        '2',                          // Select 2) gemini-4-carbon
        'medium',                     // Level: medium
        // Switch back to Gemini 4 Hydrogen (high) via `model 1`
        'model 1',
        '3',                          // Select 3) gemini-4-hydrogen
        'high',                       // Level: high
        // Finish workspace loop
        ''
      ];

      let ansIdx = 0;
      const store = await runSetupWizard({
        dataDir: path.join(tmpSetupRoot, 'data'),
        ask: async () => answers[ansIdx++] ?? '',
        log: () => {},
        warn: () => {},
        verifyTelegram: false
      });

      assert.equal(store.config.telegramBotToken, '999888:BOT_TOK');
      assert.equal(store.config.password, undefined);
      assert.deepEqual(store.config.allowedUserIds, ['1001', '1002']);
      assert.equal(store.config.defaultHistoryCount, 20);
      assert.equal(store.config.jenkins.baseUrl, 'https://jenkins.example.com');
      assert.equal(store.config.jenkins.username, 'deploy-bot');
      assert.equal(store.config.github.token, 'ghp_mock_token_12345');
      assert.equal(store.config.github.owner, 'acme-org');
      assert.equal(store.config.googleCloud.projectId, 'my-gcp-project');
      assert.equal(store.config.googleCloud.region, 'us-central1');
      assert.ok(Array.isArray(store.config.agyModels) && store.config.agyModels.length >= 6);
      assert.deepEqual(
        store.config.agyModels.find((m) => m.id === 'gemini-4-neon')?.tieredLevels,
        ['low', 'medium', 'high', 'xhigh']
      );

      assert.equal(store.config.workspaces.length, 1);
      const ws = store.config.workspaces[0];
      assert.equal(ws.id, 'stack');
      assert.equal(ws.label, 'My Stack');
      assert.equal(ws.name, undefined);
      assert.equal(ws.model, 'gemini-4-hydrogen-high');
      assert.equal(ws.modelLevel, 'high');
      assert.equal(ws.liveUrl, 'https://app.example.com');
      assert.equal(ws.prodLiveUrl, 'https://prod.example.com');
      assert.equal(ws.environmentMode, 'multi');
      assert.deepEqual(ws.jenkinsJobs, [
        'Staging/MyStack/api-service',
        'Staging/MyStack/web-frontend'
      ]);
      assert.deepEqual(ws.prodJenkinsJobs, [
        'Prod/MyStack/api-service',
        'Prod/MyStack/web-frontend'
      ]);
      assert.equal(ws.repos.length, 2);

      const apiRepo = ws.repos.find((r) => r.name === 'api-service');
      assert.equal(apiRepo.branch, 'main');
      assert.equal(apiRepo.deployEnabled, true);
      assert.equal(apiRepo.jenkinsJob, 'Staging/MyStack/api-service');
      assert.equal(apiRepo.prodJenkinsJob, 'Prod/MyStack/api-service');

      const sharedRepo = ws.repos.find((r) => r.name === 'shared-utils');
      assert.equal(sharedRepo.branch, 'develop');
      assert.equal(sharedRepo.deployEnabled, false);
      assert.equal(sharedRepo.jenkinsJob, '');
      assert.equal(sharedRepo.prodJenkinsJob, '');
    } finally {
      await fsp.rm(tmpSetupRoot, { recursive: true, force: true });
    }
  });

  it('supports GitHub & Google Cloud CI/CD clients, repo parsing, and console access commands', async () => {
    // 1. Repo slug parsing
    assert.deepEqual(parseGitHubRepoSlug('owner/repo'), { owner: 'owner', repo: 'repo', fullName: 'owner/repo' });
    assert.deepEqual(parseGitHubRepoSlug('repo', 'default-org'), { owner: 'default-org', repo: 'repo', fullName: 'default-org/repo' });
    assert.deepEqual(parseGitHubRepoSlug('https://github.com/my-org/my-project.git'), { owner: 'my-org', repo: 'my-project', fullName: 'my-org/my-project' });

    // 2. Google Cloud client validation & mock trigger
    const gcp = new GoogleCloudClient({ projectId: 'demo-gcp-project', region: 'europe-west1' });
    const gcpConn = await gcp.testConnection();
    assert.equal(gcpConn.ok, true);
    assert.equal(gcpConn.projectId, 'demo-gcp-project');
    assert.equal(gcpConn.region, 'europe-west1');

    const gcpBuild = await gcp.triggerBuild({ triggerId: 'my-trigger', branch: 'master' });
    assert.equal(gcpBuild.ok, true);
    assert.equal(gcpBuild.status, 'SUCCESS');
    assert.equal(gcpBuild.triggerId, 'my-trigger');

    // 3. GitHub client error when token missing
    const ghMissing = new GitHubClient({ token: '' });
    await assert.rejects(async () => ghMissing.testConnection(), /GitHub Personal Access Token is required/);

    // 4. Test console commands routing via executeConsoleCommand
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ci-cmd-test-'));
    try {
      const store = new ConfigStore(path.join(tmpDir, 'data'));
      await store.init();

      // Test github-test-access when unconfigured
      const logs = [];
      const warns = [];
      const testRes = await runTestGithubConsole({
        store,
        log: (m) => logs.push(m),
        warn: (m) => warns.push(m)
      });
      assert.equal(testRes.ok, false);

      // Test google-cloud-test-access
      store.config.googleCloud.projectId = 'valid-gcp-project';
      const gcpTestRes = await runTestGoogleCloudConsole({
        store,
        log: (m) => logs.push(m),
        warn: (m) => warns.push(m)
      });
      assert.equal(gcpTestRes.ok, true);

      // Verify executeConsoleCommand handles the new commands
      const resGh = await executeConsoleCommand('github-test-access', {
        configStore: store,
        log: () => {},
        warn: () => {}
      });
      assert.equal(resGh.handled, true);
      assert.equal(resGh.command, 'github-test-access');

      const resGcp = await executeConsoleCommand('google-cloud-test-access', {
        configStore: store,
        log: () => {},
        warn: () => {}
      });
      assert.equal(resGcp.handled, true);
      assert.equal(resGcp.command, 'google-cloud-test-access');

      const resJnk = await executeConsoleCommand('jenkins-test-access', {
        configStore: store,
        log: () => {},
        warn: () => {}
      });
      assert.equal(resJnk.handled, true);
      assert.equal(resJnk.command, 'jenkins-test-access');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('discovers Git repositories in 1st-level and 2nd-level subdirectories when root has no .git', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'two-level-repos-'));
    try {
      await fsp.mkdir(path.join(tmpDir, 'packages', 'web-frontend', '.git'), { recursive: true });
      await fsp.mkdir(path.join(tmpDir, 'services', 'billing-api', '.git'), { recursive: true });
      await fsp.mkdir(path.join(tmpDir, 'node_modules', 'ignored-pkg', '.git'), { recursive: true });

      const discovered = await discoverWorkspaceRepos(tmpDir);
      assert.equal(discovered.length, 2);
      assert.deepEqual(
        discovered.map((r) => r.name).sort(),
        ['billing-api', 'web-frontend']
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-creates and pushes v<version> release tag on master when package.json version bumps', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-release-tag-'));
    try {
      const created = await createBareAndClonedRepo(tmpDir, 'mac-app-repo', '', {
        branchName: 'master'
      });
      const repo = { name: 'mac-app-repo', path: created.cloneDir, branch: 'master' };
      await fsp.writeFile(
        path.join(repo.path, 'package.json'),
        JSON.stringify({ name: 'mac-app-repo', version: '3.3.17' }, null, 2) + '\n',
        'utf8'
      );
      await runGit(repo.path, ['add', 'package.json']);
      await runGit(repo.path, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'init pkg'
      ]);
      await runGit(repo.path, ['push', 'origin', 'master']);

      // 1. Commit without bumping package.json version -> no tag
      const snap1 = await getRepoSnapshot(repo);
      await fsp.writeFile(path.join(repo.path, 'notes.txt'), 'hello\n', 'utf8');
      const delta1 = await detectRepoChangesSinceSnapshot(repo, snap1);
      const rec1 = await commitAndPushRepoChanges(repo, delta1, 'feat: docs tweak', { push: true });
      assert.equal(rec1.releaseTag, undefined);

      // 2. Bump package.json patch version -> creates & pushes v3.3.18 tag on master
      const snap2 = await getRepoSnapshot(repo);
      await fsp.writeFile(
        path.join(repo.path, 'package.json'),
        JSON.stringify({ name: 'mac-app-repo', version: '3.3.18' }, null, 2) + '\n',
        'utf8'
      );
      const delta2 = await detectRepoChangesSinceSnapshot(repo, snap2);
      const rec2 = await commitAndPushRepoChanges(repo, delta2, 'chore: bump 3.3.18', { push: true });
      assert.equal(rec2.releaseTag, 'v3.3.18');
      assert.equal(rec2.releaseTagPushed, true);
      const { stdout: remoteTags } = await runGit(repo.path, ['ls-remote', '--tags', 'origin', 'v3.3.18']);
      assert.match(remoteTags, /refs\/tags\/v3\.3\.18/);

      // 3. Bump package.json on custom non-master branch -> does not push release tag
      const snap3 = await getRepoSnapshot(repo);
      await fsp.writeFile(
        path.join(repo.path, 'package.json'),
        JSON.stringify({ name: 'mac-app-repo', version: '3.3.19' }, null, 2) + '\n',
        'utf8'
      );
      const delta3 = await detectRepoChangesSinceSnapshot(repo, snap3);
      const rec3 = await commitAndPushRepoChanges(repo, delta3, 'feat: branch work', {
        push: true,
        customBranch: 'feat/test-branch'
      });
      assert.equal(rec3.releaseTag, undefined);
      const { stdout: noBranchTag } = await runGit(repo.path, ['ls-remote', '--tags', 'origin', 'v3.3.19']);
      assert.equal(noBranchTag.trim(), '');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Telegram Bot End-to-End Controller & Workflow', () => {
  let tmpRoot;
  let mockTg;
  let mockJenkins;
  let coreRepo;
  let webRepo;
  let brainDir;
  let configStore;
  let telegram;
  let controller;
  let currentNow;
  let nextAgentBehavior;
  let nextAgentAbort = () => {};
  let lastAgentCallArgs;

  const CHAT_ID = 7001;
  const USER_ID = 42001;
  let msgSeq = 1;
  let cbSeq = 1;

  function makeUserMsg(text, extra = {}) {
    return {
      update_id: msgSeq,
      message: {
        message_id: msgSeq++,
        chat: { id: CHAT_ID, type: 'private' },
        from: { id: USER_ID, username: 'alice' },
        ...(text !== undefined ? { text } : {}),
        ...extra
      }
    };
  }

  function makeCallback(data, messageId = 101) {
    return {
      update_id: 10000 + cbSeq,
      callback_query: {
        id: `cb-${cbSeq++}`,
        from: { id: USER_ID, username: 'alice' },
        message: {
          message_id: messageId,
          chat: { id: CHAT_ID, type: 'private' }
        },
        data
      }
    };
  }

  before(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-tg-e2e-'));
    mockTg = await startMockTelegramServer();
    mockJenkins = await startMockJenkinsServer();

    coreRepo = await createBareAndClonedRepo(tmpRoot, 'payments_gate', 'payments_gate');
    webRepo = await createBareAndClonedRepo(tmpRoot, 'portal_web', '');

    brainDir = path.join(tmpRoot, 'brain');
    const existingConvDir = path.join(brainDir, 'conv-core-existing', '.system_generated', 'logs');
    await fsp.mkdir(existingConvDir, { recursive: true });
    await fsp.writeFile(
      path.join(existingConvDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: `Active Workspaces:\n- ${coreRepo.workRoot}\n<USER_REQUEST>Earlier desktop question 1</USER_REQUEST>`
        }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Earlier desktop answer 1' }),
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Earlier desktop question 2</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Earlier desktop answer 2' })
      ].join('\n') + '\n',
      'utf8'
    );

    configStore = new ConfigStore(path.join(tmpRoot, 'data'));
    await configStore.init({
      seedWorkspaces: [
        {
          id: 'payments',
          name: 'payments',
          label: 'Payments Platform',
          path: coreRepo.workRoot,
          liveUrl: 'https://payments.example.com',
          jenkinsJobs: [
            'Prod/payments/payments.example.com-BACKOFFICE',
            'Prod/payments/payments.example.com-GATE'
          ],
          repoJobs: {
            payments_gate: 'Prod/payments/payments.example.com-GATE'
          }
        },
        {
          id: 'portal',
          name: 'portal',
          label: 'Web Portal',
          path: webRepo.workRoot,
          jenkinsJobs: ['Prod/portal/portal.example.com-FRONTEND']
        }
      ]
    });

    configStore.config.telegramBotToken = '123456:TEST_BOT_TOKEN';
    configStore.config.telegramApiBaseUrl = mockTg.baseUrl;
    configStore.config.defaultHistoryCount = 20;
    configStore.config.antigravityBrainDir = brainDir;
    configStore.config.jenkins = {
      baseUrl: mockJenkins.baseUrl,
      username: 'admin',
      apiToken: 'tok-123',
      jobPrefix: '',
      insecureTls: false,
      pollIntervalMs: 25,
      buildTimeoutMs: 10_000
    };
    await configStore.saveConfig();
    configStore.setRuntimePassword('run-secret-1');

    telegram = new TelegramApi({
      token: configStore.config.telegramBotToken,
      baseUrl: mockTg.baseUrl
    });

    currentNow = new Date('2026-11-08T10:00:00');
    nextAgentBehavior = async () => ({
      conversationId: 'conv-new-1',
      response: 'Done.'
    });

    controller = new BotController({
      configStore,
      telegram,
      nowProvider: () => currentNow,
      inputCoalesceMs: 40,
      jenkinsFactory: (cfg) => new JenkinsClient(cfg),
      agentRunner: (opts) => {
        lastAgentCallArgs = opts;
        return {
          promise: Promise.resolve().then(() => nextAgentBehavior(opts)),
          abort: () => nextAgentAbort(opts)
        };
      }
    });
  });

  after(async () => {
    await mockTg?.close();
    await mockJenkins?.close();
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces per-run startup password, stays unlocked across days, and requires new password on app re-run', async () => {
    mockTg.clearSent();

    // Never persists password into config.json
    const savedCfgRaw = JSON.parse(await fsp.readFile(configStore.configFile, 'utf8'));
    assert.equal(savedCfgRaw.password, undefined);

    await controller.handleUpdate(makeUserMsg('/start'));
    const firstAuthPromptMsg = mockTg.lastSent();
    assert.match(firstAuthPromptMsg.text, /Session requires authentication/);
    assert.match(firstAuthPromptMsg.text, /Mobile Agent Control \(MAC\)/);

    const wrongUpd = makeUserMsg('wrong-pass');
    await controller.handleUpdate(wrongUpd);
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === wrongUpd.message.message_id));
    assert.match(mockTg.lastSentOrEdited().text, /Invalid password/);

    const rightUpd = makeUserMsg('run-secret-1');
    await controller.handleUpdate(rightUpd);
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === rightUpd.message.message_id));
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === firstAuthPromptMsg.message_id));
    assert.ok(mockTg.sentMessages.some((m) => /Session unlocked!/.test(m.text)));
    assert.match(mockTg.lastSent().text, /Select a Workspace/);
    assert.doesNotMatch(mockTg.lastSent().text, /\bIDE\b/);

    // Advance several calendar days WITHOUT restarting app -> stays unlocked (NOT daily!)
    currentNow = new Date('2026-11-12T14:30:00');
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/workspaces'));
    assert.match(mockTg.lastSent().text, /Select a Workspace/);

    // Simulate restarting the application with a brand-new password (`npm start`)
    configStore.setRuntimePassword('run-secret-2');
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/ides'));
    const reAuthPromptMsg = mockTg.lastSent();
    assert.match(reAuthPromptMsg.text, /Session requires authentication/);
    assert.match(reAuthPromptMsg.text, /5\/5 attempts remaining/);

    // Old run password must fail; new run password unlocks
    await controller.handleUpdate(makeUserMsg('run-secret-1'));
    assert.match(mockTg.lastSentOrEdited().text, /Invalid password/);
    assert.match(mockTg.lastSentOrEdited().text, /4\/5/);

    await controller.handleUpdate(makeUserMsg('run-secret-2'));
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === reAuthPromptMsg.message_id));
    const unlockedMsg = mockTg.sentMessages.find((m) => /Session unlocked!/.test(m.text));
    assert.ok(unlockedMsg);
    assert.deepEqual(unlockedMsg.reply_markup.keyboard, [
      [{ text: REPLY_BTN_SWITCH_IDE }, { text: REPLY_BTN_SETTINGS }]
    ]);
  });

  it('shows workspace labels (without name field), makes ✅ Same Chat default when typing immediately, and supports New Chat & Latest Messages', async () => {
    // Verify `name` property is stripped from config.json workspaces in favor of `id` + `label`
    for (const wsCfg of configStore.config.workspaces) {
      assert.equal(wsCfg.name, undefined);
      assert.ok(wsCfg.id);
      assert.ok(wsCfg.label);
    }

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/ides'));
    const ideMenuMsg = mockTg.lastSent();
    assert.match(
      ideMenuMsg.text,
      /🗂 <b>Select a Workspace<\/b>\n\n🟢 <i>Ready<\/i>\n🟠 <i>Running<\/i>\n🟣 <i>Waiting for your Yes\/No<\/i>\n\n<b>TAGS<\/b>\n#payments #portal$/
    );
    // 2 workspaces (even) -> Row 1 has 2 workspaces, Row 2 has full-width ⚙️ Settings
    assert.equal(ideMenuMsg.reply_markup.inline_keyboard.length, 2);
    assert.equal(ideMenuMsg.reply_markup.inline_keyboard[0].length, 2);
    assert.deepEqual(ideMenuMsg.reply_markup.inline_keyboard[1], [
      { text: '⚙️ Settings', callback_data: 'cfg:menu' }
    ]);
    const ideMenuBtns = ideMenuMsg.reply_markup.inline_keyboard.flat().map((b) => b.text);
    assert.ok(ideMenuBtns.some((t) => t.includes('Payments Platform')));
    assert.ok(ideMenuBtns.some((t) => t.includes('Web Portal')));
    assert.ok(!ideMenuBtns.some((t) => /\bpayments\b/.test(t)));

    // Settings menu must show clean project buttons (no AI models summary list in text, only project name + project settings emoji)
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/settings'));
    const settingsMsg = mockTg.lastSent();
    const expectedPkgVersion = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    ).version;
    assert.match(settingsMsg.text, /⚙️ <b>Settings<\/b>\n/);
    assert.doesNotMatch(settingsMsg.text, /⚙️ <b>Settings:<\/b>/);
    assert.match(
      settingsMsg.text,
      new RegExp(`AI MAC <code>v${expectedPkgVersion.replace(/\./g, '\\.')}<\\/code>`)
    );
    assert.match(settingsMsg.text, /<a href="https:\/\/domonk\.com">DOMONK Factory<\/a>/);
    assert.doesNotMatch(settingsMsg.text, /AI Model Settings|Select a Workspace below to change its AI model|→ <code>/);
    assert.doesNotMatch(settingsMsg.text, /X=5|X=10/);
    const settingsRows = settingsMsg.reply_markup.inline_keyboard;
    assert.equal(settingsRows.length, 2, 'Two workspaces form 1 two-column row + 1 full-width Back row');
    assert.equal(settingsRows[0].length, 2);
    assert.deepEqual(settingsRows[1], [{ text: '« Back', callback_data: 'ide:menu' }]);
    const settingsFlatBtns = settingsRows.flat();
    const settingsCbs = settingsFlatBtns.map((b) => b.callback_data);
    assert.ok(!settingsCbs.some((c) => c.startsWith('cfg:x:')));
    assert.ok(settingsCbs.includes('cfg:ws:payments'));
    assert.ok(settingsCbs.includes('cfg:ws:portal'));
    const paymentsCfgBtn = settingsFlatBtns.find((b) => b.callback_data === 'cfg:ws:payments');
    assert.equal(paymentsCfgBtn.text, '🛠️ Payments Platform');
    const portalCfgBtn = settingsFlatBtns.find((b) => b.callback_data === 'cfg:ws:portal');
    assert.equal(portalCfgBtn.text, '🛠️ Web Portal');

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    let selectMsg = mockTg.lastSent();
    assert.equal(REPLY_BTN_SWITCH_IDE, '🔀 Workspace');
    assert.match(
      selectMsg.text,
      /🗂 <b>Workspace Selected<\/b>\n\n<b>Payments Platform<\/b> #payments\n<code>[^<]+<\/code>\n\n🧠 AI Model:[^\n]+\n\n🌐 Live:\n - https:\/\/payments\.example\.com\n🚀 Jenkins \(\d+\): <code>[^<]+<\/code>/
    );
    assert.doesNotMatch(selectMsg.text, /Staging URL:/);
    assert.doesNotMatch(selectMsg.text, /Production URL:/);
    assert.doesNotMatch(selectMsg.text, /📁/);
    assert.doesNotMatch(selectMsg.text, /\bIDE\b/);
    assert.doesNotMatch(selectMsg.text, /Show Latest/i);
    assert.doesNotMatch(selectMsg.text, /is active by default/i);
    const selectRows = selectMsg.reply_markup.inline_keyboard;
    // When working tree is clean (no uncommitted diff), Intercept Desktop Session button must NOT appear
    assert.equal(selectRows.length, 3);
    assert.deepEqual(
      selectRows[0].map((b) => b.text),
      ['✅ Same Chat •', '🆕 New Chat']
    );
    assert.deepEqual(selectRows[1], [
      { text: '📜 History', callback_data: 'chat:hist:payments' },
      { text: '🧠 AI Model', callback_data: 'ide:cfg:payments' }
    ]);
    assert.deepEqual(selectRows[2], [
      { text: '« Back', callback_data: 'ide:menu' }
    ]);
    const flatButtons = selectRows.flat();
    assert.ok(!flatButtons.some((b) => b.callback_data.startsWith('chat:intercept:')));
    assert.ok(!flatButtons.some((b) => b.callback_data.startsWith('chat:pick:')));
    assert.ok(!flatButtons.some((b) => /AI Model & Level/i.test(b.text)));

    // Tapping '< BACK' when previous message was NOT a workspace menu deletes Workspace Selected and shows Select a Workspace menu
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeCallback('ide:menu', selectMsg.message_id));
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === selectMsg.message_id));
    assert.match(mockTg.lastSent().text, /Select a Workspace/);

    // When previous message IS Select a Workspace, tapping '< BACK' removes Workspace Selected without duplicating Select a Workspace
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/workspaces'));
    const wsMenuMsg = mockTg.lastSent();

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments', wsMenuMsg.message_id));
    const wsSelectedFromMenu = mockTg.lastSent();

    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeCallback('ide:menu', wsSelectedFromMenu.message_id));
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === wsSelectedFromMenu.message_id));
    assert.equal(mockTg.sentMessages.length, 0, 'Must NOT duplicate Select a Workspace message');

    // Re-select Payments Platform for the rest of this test
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments', wsMenuMsg.message_id));
    selectMsg = mockTg.lastSent();

    // Tapping 📜 History on Workspace Selected deletes previous Workspace Selected message, shows compressed latest 20 history, and re-renders Workspace Selected below
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeCallback('chat:hist:payments', selectMsg.message_id));
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === selectMsg.message_id));
    assert.ok(
      mockTg.sentMessages.some((m) =>
        /Message History — Payments Platform \(Latest 2 of 2\)/.test(m.text)
      )
    );
    assert.match(
      mockTg.lastSent().text,
      /🗂 <b>Workspace Selected<\/b>\n\n<b>Payments Platform<\/b> #payments/
    );

    // Without clicking ✅ Same Chat, typing a prompt immediately must auto-continue Same Chat!
    nextAgentBehavior = async () => ({
      conversationId: 'conv-core-existing',
      response: 'Continued existing desktop chat seamlessly.'
    });
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Continue what we discussed earlier'));
    await controller.waitForBackgroundTasks();
    assert.equal(lastAgentCallArgs.conversationId, 'conv-core-existing');

    // Passing `/history 10` always uses fixed limit 20 and displays all compressed turns cleanly
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/history 10'));
    assert.match(mockTg.lastSent().text, /Message History — Payments Platform \(Latest 3 of 3\)/);
    assert.match(mockTg.lastSent().text, /Earlier desktop question 1/);
    assert.match(mockTg.lastSent().text, /Earlier desktop answer 1/);
    assert.match(mockTg.lastSent().text, /Earlier desktop question 2/);
    assert.match(mockTg.lastSent().text, /Earlier desktop answer 2/);
    assert.match(mockTg.lastSent().text, /Continue what we discussed earlier/);
    assert.match(mockTg.lastSent().text, /Continued existing desktop chat seamlessly\./);

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    assert.match(mockTg.lastSent().text, /New Chat<\/b>[\s\S]*<b>Payments Platform<\/b>/);
    assert.equal(configStore.getWorkspaceState('payments').conversationId, null);
    assert.deepEqual(mockTg.lastSent().reply_markup.inline_keyboard, [
      [{ text: '🧠 AI Model', callback_data: 'ide:cfg:payments' }]
    ]);

    // Tapping ✅ Same Chat switches back to continuing Same Chat without dumping history
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('chat:same:payments'));
    assert.equal(mockTg.sentMessages.length, 1);
    assert.match(mockTg.lastSent().text, /Same Chat<\/b>[\s\S]*<b>Payments Platform<\/b>/);
    const sameChatBtns = mockTg.lastSent().reply_markup.inline_keyboard.flat();
    const newChatBtnInSame = sameChatBtns.find((b) => b.callback_data === 'chat:new:payments');
    assert.equal(newChatBtnInSame.text, '🆕 New Chat');
    assert.ok(!sameChatBtns.some((b) => /Instead/i.test(b.text)));
    assert.ok(!sameChatBtns.some((b) => b.callback_data === 'ide:menu'));

    // Reset back to New Chat for the next test
    await controller.handleUpdate(makeCallback('chat:new:payments'));
  });

  it('deletes latest workspaces and draws again when clicking workspaces while already in workspaces (refresh)', async () => {
    // 1. Initial invocation shows workspaces menu
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeUserMsg('/workspaces'));
    const firstMenu = mockTg.lastSent();
    assert.match(firstMenu.text, /Select a Workspace/);
    const firstMenuMsgId = firstMenu.message_id;
    assert.ok(firstMenuMsgId);

    // 2. User is already in workspaces and clicks "🔀 Workspace"
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE));
    const secondMenu = mockTg.lastSent();
    assert.match(secondMenu.text, /Select a Workspace/);
    const secondMenuMsgId = secondMenu.message_id;
    assert.notEqual(firstMenuMsgId, secondMenuMsgId);

    // The first workspace menu message MUST have been deleted!
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === firstMenuMsgId),
      'Expected first workspace menu message to be deleted on refresh'
    );

    // 3. User clicks "🔀 Workspace" again (another refresh)
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE));
    const thirdMenu = mockTg.lastSent();
    assert.match(thirdMenu.text, /Select a Workspace/);
    const thirdMenuMsgId = thirdMenu.message_id;
    assert.notEqual(secondMenuMsgId, thirdMenuMsgId);

    // The second workspace menu message MUST have been deleted!
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === secondMenuMsgId),
      'Expected second workspace menu message to be deleted on second refresh'
    );

    // 4. User selects a workspace -> transitions away from workspaces
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    assert.match(mockTg.lastSent().text, /Workspace Selected/);

    // 5. User clicks "🔀 Workspace" while in workspace details -> should NOT delete (not already in workspaces)
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE));
    assert.match(mockTg.lastSent().text, /Select a Workspace/);
    // None of the previous messages should be deleted here
    assert.equal(mockTg.deletedMessages.length, 0);

    // Reset back to New Chat for subsequent tests
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
  });

  it('reloads settings without duplicating on double-click/refresh, and cleans up between workspaces and settings menus', async () => {
    // 1. Initial invocation of /settings
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeUserMsg('/settings'));
    const firstSettings = mockTg.lastSent();
    assert.match(firstSettings.text, /⚙️ <b>Settings<\/b>/);
    const firstSettingsMsgId = firstSettings.message_id;
    assert.ok(firstSettingsMsgId);

    // 2. Double-click or click "⚙️ Settings" again while already in settings -> must delete previous settings message and reload cleanly (no duplicates)
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SETTINGS));
    const secondSettings = mockTg.lastSent();
    assert.match(secondSettings.text, /⚙️ <b>Settings<\/b>/);
    const secondSettingsMsgId = secondSettings.message_id;
    assert.notEqual(firstSettingsMsgId, secondSettingsMsgId);
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === firstSettingsMsgId),
      'Expected first settings message to be deleted on refresh'
    );

    // 3. Click "🔀 Workspace" while in Settings -> must delete the settings message and display workspaces
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE));
    const wsMenu = mockTg.lastSent();
    assert.match(wsMenu.text, /Select a Workspace/);
    const wsMenuMsgId = wsMenu.message_id;
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === secondSettingsMsgId),
      'Expected settings message to be deleted when switching to Workspaces'
    );

    // 4. Click "⚙️ Settings" while in Workspaces -> must delete the workspace message and display settings
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SETTINGS));
    const thirdSettings = mockTg.lastSent();
    assert.match(thirdSettings.text, /⚙️ <b>Settings<\/b>/);
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === wsMenuMsgId),
      'Expected workspace menu to be deleted when switching to Settings'
    );

    // 5. Rapid repeated clicks on Workspaces -> serialized by lock, leaves only 1 active workspace menu
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await Promise.all([
      controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE)),
      controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE)),
      controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_WORKSPACE))
    ]);
    const wsSent = mockTg.sentMessages.filter((m) => /Select a Workspace/.test(m.text));
    assert.equal(wsSent.length, 3);
    // The first 2 menus sent during the 3 rapid clicks must have been deleted
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === wsSent[0].message_id));
    assert.ok(mockTg.deletedMessages.some((d) => d.messageId === wsSent[1].message_id));
    // The final menu must NOT be deleted
    assert.ok(!mockTg.deletedMessages.some((d) => d.messageId === wsSent[2].message_id));

    // Reset back to workspace
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
  });

  it('handles photo + text prompt, lists changed files, and discards cleanly on Commit -> No', async () => {
    const manualWipFile = path.join(coreRepo.cloneDir, 'manual-wip.txt');
    await fsp.writeFile(manualWipFile, 'keep my manual notes\n', 'utf8');

    mockTg.clearSent();
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        photo: [
          { file_id: 'small_id', width: 100, height: 100 },
          { file_id: 'hires_photo_1', width: 1200, height: 800 }
        ]
      })
    );
    assert.match(mockTg.lastSent().text, /Photo attached \(1\)/);
    assert.equal(configStore.getWorkspaceState('payments').pendingPhotos.length, 1);

    nextAgentBehavior = async () => {
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'app.js'),
        'export const version = 2;\n',
        'utf8'
      );
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'photo-widget.js'),
        'export const widget = true;\n',
        'utf8'
      );
      return {
        conversationId: 'conv-photo-turn',
        response: 'Updated app.js and added photo-widget.js based on your screenshot.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Implement the widget from this photo'));
    await controller.waitForBackgroundTasks();

    assert.equal(lastAgentCallArgs.imagePaths.length, 1);
    const stat = await fsp.stat(lastAgentCallArgs.imagePaths[0]);
    assert.ok(stat.size > 0);

    const commitAsk = mockTg.lastSent();
    assert.match(commitAsk.text, /Changes made in Payments Platform/);
    assert.match(commitAsk.text, /src\/app\.js/);
    assert.match(commitAsk.text, /src\/photo-widget\.js/);
    assert.doesNotMatch(commitAsk.text, /manual-wip\.txt/);

    const commitCbs = commitAsk.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(commitCbs.includes('cmt:yes:payments'));
    assert.ok(commitCbs.includes('cmt:br:payments'));
    assert.ok(commitCbs.includes('cmt:fix:payments'));
    assert.ok(commitCbs.includes('cmt:no:payments'));

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:no:payments', commitAsk.message_id));
    assert.doesNotMatch(mockTg.lastSent().text, /Last action:/);
    assert.match(
      mockTg.lastSent().text,
      /Discarded uncommitted changes in <b>Payments Platform<\/b> \(did not commit\)\.\n\nReady for your next message!\n\n#payments$/
    );
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');

    assert.equal(
      await fsp.readFile(path.join(coreRepo.cloneDir, 'src', 'app.js'), 'utf8'),
      'export const version = 1;\n'
    );
    await assert.rejects(() => fsp.access(path.join(coreRepo.cloneDir, 'src', 'photo-widget.js')));
    assert.equal(await fsp.readFile(manualWipFile, 'utf8'), 'keep my manual notes\n');
    await fsp.rm(manualWipFile, { force: true });
  });

  it('supports Add Fix in commit prompt to provide follow-up fix in the same process', async () => {
    // 1) Initial agent turn: creates src/first-fix.js
    nextAgentBehavior = async () => {
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'first-fix.js'),
        'export const step1 = true;\n',
        'utf8'
      );
      return {
        conversationId: 'conv-add-fix-proc',
        response: 'Created first-fix.js'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Create step 1'));
    await controller.waitForBackgroundTasks();

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    const commitAsk = mockTg.lastSent();
    assert.match(commitAsk.text, /Commit &amp; push these changes\?/);
    assert.match(commitAsk.text, /src\/first-fix\.js/);

    const commitButtons = commitAsk.reply_markup.inline_keyboard.flat();
    const fixBtn = commitButtons.find((b) => b.callback_data === 'cmt:fix:payments');
    assert.ok(fixBtn, '➕ Add Fix button must be present in commit prompt');
    assert.match(fixBtn.text, /Add Fix/);

    // 2) User taps ➕ Add Fix -> must ask for fix prompt
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:fix:payments', commitAsk.message_id));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_FIX_PROMPT');
    assert.match(mockTg.lastSent().text, /Add Fix in/);
    assert.match(mockTg.lastSent().text, /Reply with what to fix or modify in the current process/);

    // 2b) Test back button works: ↩️ Back to Commit Options returns to AWAITING_COMMIT_CHOICE
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:back:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    assert.match(mockTg.lastSent().text, /Commit &amp; push these changes\?/);

    // Click ➕ Add Fix again to proceed
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:fix:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_FIX_PROMPT');

    // 3) User replies with fix message -> agent runs in same process and creates src/second-fix.js
    let fixCalledOpts = null;
    nextAgentBehavior = async (opts) => {
      fixCalledOpts = opts;
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'second-fix.js'),
        'export const step2 = true;\n',
        'utf8'
      );
      return {
        conversationId: 'conv-add-fix-proc',
        response: 'Added second-fix.js in same process'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Also create step 2'));
    await controller.waitForBackgroundTasks();

    // Verify same conversation ID and prompt passed
    assert.equal(fixCalledOpts.conversationId, 'conv-add-fix-proc');
    assert.equal(fixCalledOpts.prompt, 'Also create step 2');

    // 4) Verify commit prompt reappears showing BOTH uncommitted changes
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    const updatedCommitAsk = mockTg.lastSent();
    assert.match(updatedCommitAsk.text, /Commit &amp; push these changes\?/);
    assert.match(updatedCommitAsk.text, /src\/first-fix\.js/);
    assert.match(updatedCommitAsk.text, /src\/second-fix\.js/);

    // 5) Commit both changes together
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');

    // Verify both files committed in single git commit
    const { stdout: filesOut } = await runGit(coreRepo.cloneDir, ['show', '--name-only', '--pretty=']);
    assert.match(filesOut, /src\/first-fix\.js/);
    assert.match(filesOut, /src\/second-fix\.js/);

    // Cleanup: skip Jenkins and confirm
    await controller.handleUpdate(makeCallback('jnk:no:payments'));
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('commits & pushes to a Custom Branch, triggers Jenkins with VERSION=<branch>, and confirms Is it okay -> Yes', async () => {
    nextAgentBehavior = async (opts) => {
      opts.onStepEvent?.({ stepType: 'tool', toolName: 'read_file', state: 'ACTIVE' });
      await new Promise((r) => setTimeout(r, 25));
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'branch-feature.js'),
        'export const feat = "custom";\n',
        'utf8'
      );
      return {
        conversationId: 'conv-photo-turn',
        response: 'Created branch-feature.js.'
      };
    };

    mockTg.clearSent();
    mockTg.editedMessages.length = 0;
    await controller.handleUpdate(makeUserMsg('Add custom branch feature'));
    await controller.waitForBackgroundTasks();

    assert.ok(
      mockTg.sentMessages.some((m) =>
        /🤖 Antigravity working…\n\n<b>Payments Platform<\/b> #payments\n\n🧠/.test(m.text)
      )
    );
    assert.ok(
      mockTg.editedMessages.some((e) =>
        /🤖 Antigravity working…\n\n<b>Payments Platform<\/b> #payments\n\n⚙️ <code>tool: read_file \(ACTIVE\)<\/code>/.test(
          e.text
        )
      )
    );

    const commitPrompt = mockTg.lastSent();
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:br:payments', commitPrompt.message_id));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_CUSTOM_BRANCH');
    assert.match(mockTg.lastSent().text, /Reply with the branch name/);

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('invalid..branch'));
    assert.match(mockTg.lastSent().text, /Invalid git branch name/);

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('feat/tg-branch'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');

    assert.ok(!mockTg.sentMessages.some((m) => /Last action:/.test(m.text)));
    assert.ok(
      mockTg.sentMessages.some((m) =>
        /Committed &amp; pushed to custom branch "feat\/tg-branch"/.test(m.text)
      )
    );
    assert.match(mockTg.lastSent().text, /Run Jenkins deploy\?/);
    assert.match(mockTg.lastSent().text, /VERSION=<code>feat\/tg-branch<\/code>/);

    const { stdout: remoteBranches } = await runGit(coreRepo.bareDir, ['branch', '--list']);
    assert.match(remoteBranches, /feat\/tg-branch/);

    mockJenkins.setNextOutcome('SUCCESS', 'Built feat/tg-branch\nFinished: SUCCESS\n');
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();

    const lastTriggered = mockJenkins.triggeredBuilds[mockJenkins.triggeredBuilds.length - 1];
    assert.equal(
      lastTriggered.jobName,
      'Prod/payments/payments.example.com-GATE'
    );
    assert.equal(lastTriggered.version, 'feat/tg-branch');

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');
    assert.match(mockTg.lastSent().text, /Jenkins Deploy Succeeded!/);
    assert.match(mockTg.lastSent().text, /Is it okay\?/);

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
    assert.doesNotMatch(mockTg.lastSent().text, /Last action:/);
    assert.match(
      mockTg.lastSent().text,
      /^✅ Confirmed changes in <b>Payments Platform<\/b>\.\n\nReady for your next message!\n\n#payments$/
    );

    await runGit(coreRepo.cloneDir, ['checkout', 'master']);
  });

  it('outputs Jenkins error log on FAILURE, reverts bad commit, and runs rollback Jenkins deploy', async () => {
    nextAgentBehavior = async () => {
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'app.js'),
        'export const broken = ;\n',
        'utf8'
      );
      return {
        conversationId: 'conv-master-bad',
        response: 'Modified src/app.js.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Introduce risky edit'));
    await controller.waitForBackgroundTasks();

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    assert.ok(!mockTg.sentMessages.some((m) => /Last action:/.test(m.text)));
    assert.ok(mockTg.sentMessages.some((m) => /Committed &amp; pushed/.test(m.text)));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');

    mockJenkins.setNextOutcome(
      'FAILURE',
      'Compiling bundle...\nERROR in src/app.js:1:23 Unexpected token ;\nBuild step failed!\nFinished: FAILURE'
    );
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();

    const failMsg = mockTg.lastSent();
    assert.match(failMsg.text, /Jenkins Build Failed/);
    assert.match(failMsg.text, /ERROR in src\/app\.js:1:23 Unexpected token ;/);
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

    const failButtons = (failMsg.reply_markup?.inline_keyboard || [])
      .flat()
      .map((b) => ({ text: b.text, data: b.callback_data }));
    assert.deepEqual(failButtons, [
      { text: '↩️ Revert', data: 'ok:rev:payments' },
      { text: '🔧 Fix Error', data: 'fix:err:payments' }
    ]);

    mockJenkins.setNextOutcome('SUCCESS', 'Redeployed reverted master cleanly!\nFinished: SUCCESS');
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ok:rev:payments', failMsg.message_id));
    await controller.waitForBackgroundTasks();

    assert.ok(!mockTg.sentMessages.some((m) => /Last action:/.test(m.text)));
    assert.ok(
      mockTg.sentMessages.some((m) => /Reverted last commit\(s\) as bad/.test(m.text))
    );

    const { stdout: lastSubject } = await runGit(coreRepo.cloneDir, ['log', '-1', '--pretty=%s']);
    assert.match(lastSubject.trim(), /^Revert ".*" \(bad commit\)$/);
    assert.equal(
      await fsp.readFile(path.join(coreRepo.cloneDir, 'src', 'app.js'), 'utf8'),
      'export const version = 1;\n'
    );

    const { stdout: localHead } = await runGit(coreRepo.cloneDir, ['rev-parse', 'HEAD']);
    const { stdout: remoteHead } = await runGit(coreRepo.bareDir, ['rev-parse', 'master']);
    assert.equal(localHead.trim(), remoteHead.trim());

    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
    assert.match(mockTg.lastSent().text, /Rollback Jenkins Deploy Succeeded!/);
  });

  it('handles Fix Error flow on Jenkins failure with AI auto-commit and prompt to deploy', async () => {
    // 1) Agent makes a breaking change
    nextAgentBehavior = async () => {
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'app.js'),
        'export const brokenSyntax = ;\n',
        'utf8'
      );
      return {
        conversationId: 'conv-fix-error-test',
        response: 'Introduced syntax error.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Introduce syntax error in payments'));
    await controller.waitForBackgroundTasks();

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');

    // 2) Jenkins fails with long (>5000 char) pipeline console log where root error is far above trailing boilerplate
    const longBoilerplatePadding = `${'[Pipeline] withEnv step output line for build verification\n'.repeat(80)}`;
    const buildErrorLog =
      'Running composer & typecheck...\n' +
      'ROOT_CAUSE_EARLY_LOG_LINE: SyntaxError: Unexpected token ; at src/app.js:1:30\n' +
      longBoilerplatePadding +
      '[Pipeline] // withEnv\n[Pipeline] }\n[Pipeline] // node\n[Pipeline] End of Pipeline\nERROR: script returned exit code 2\nFinished: FAILURE';
    mockJenkins.setNextOutcome('FAILURE', buildErrorLog);
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();

    const failMsg = mockTg.lastSent();
    assert.match(failMsg.text, /Jenkins Build Failed/);
    assert.match(failMsg.text, /ERROR: script returned exit code 2/);
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

    const failButtons = (failMsg.reply_markup?.inline_keyboard || [])
      .flat()
      .map((b) => ({ text: b.text, data: b.callback_data }));
    assert.deepEqual(failButtons, [
      { text: '↩️ Revert', data: 'ok:rev:payments' },
      { text: '🔧 Fix Error', data: 'fix:err:payments' }
    ]);

    // 3) User clicks "Fix Error" -> Agent receives ENTIRE untruncated Jenkins log (including lines >2400 chars above tail)
    let receivedPrompt = '';
    nextAgentBehavior = async (args) => {
      receivedPrompt = args.prompt || '';
      await fsp.writeFile(
        path.join(coreRepo.cloneDir, 'src', 'app.js'),
        'export const fixedSyntax = true;\n',
        'utf8'
      );
      return {
        conversationId: 'conv-fix-error-test',
        response: 'Fixed syntax error in src/app.js.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('fix:err:payments', failMsg.message_id));
    await controller.waitForBackgroundTasks();

    // Verify agent received the ENTIRE Jenkins console log from top to bottom
    assert.match(receivedPrompt, /ROOT_CAUSE_EARLY_LOG_LINE: SyntaxError: Unexpected token ; at src\/app\.js:1:30/);
    assert.match(receivedPrompt, /ERROR: script returned exit code 2/);

    // Verify AI auto-committed and pushed the fix
    assert.ok(mockTg.sentMessages.some((m) => /Auto-committed &amp; pushed fix for Jenkins build failure/.test(m.text)));

    // Verify phase transitioned to AWAITING_JENKINS_CHOICE with "Run Jenkins deploy?" prompt
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');
    const deployPrompt = mockTg.lastSent();
    assert.match(deployPrompt.text, /Run Jenkins deploy\?/);
    const deployButtons = (deployPrompt.reply_markup?.inline_keyboard || [])
      .flat()
      .map((b) => b.callback_data);
    assert.ok(deployButtons.includes('jnk:yes:payments'));
    assert.ok(deployButtons.includes('jnk:no:payments'));

    // 4) User clicks Run Jenkins -> Succeeds
    mockJenkins.setNextOutcome('SUCCESS', 'Build succeeded cleanly!\nFinished: SUCCESS');
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('jnk:yes:payments', deployPrompt.message_id));
    await controller.waitForBackgroundTasks();

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');
    assert.match(mockTg.lastSent().text, /Is it okay\?/);

    // 5) Confirm changes -> phase becomes IDLE
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
    assert.match(mockTg.lastSent().text, /Confirmed changes/);
  });

  it('locks down Telegram settings to AI models only, runs add-ide & update-jenkins in console, and preserves pending state across IDE switches', async () => {
    const extraRepo = await createBareAndClonedRepo(tmpRoot, 'extra_service', 'extra_service');

    // 1) Verify Telegram Settings exposes ONLY AI model selection per IDE (no Register IDE, no Jenkins URL/auth/test)
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SETTINGS));
    const settingsMsg = mockTg.lastSent();
    assert.match(settingsMsg.text, /⚙️ <b>Settings<\/b>/);
    assert.doesNotMatch(settingsMsg.text, /Jenkins/i);
    assert.doesNotMatch(settingsMsg.text, /Register Available IDE/);

    const settingsCallbacks = (settingsMsg.reply_markup?.inline_keyboard || [])
      .flat()
      .map((b) => b.callback_data);
    assert.ok(!settingsCallbacks.includes('ide:reg_menu'));
    assert.ok(!settingsCallbacks.includes('cfg:test_jnk'));
    assert.ok(!settingsCallbacks.includes('cfg:set_jnk'));
    assert.ok(settingsCallbacks.includes('cfg:ws:payments'));
    assert.ok(settingsCallbacks.includes('cfg:ws:portal'));

    // Also verify Project Settings & per-IDE model screen have NO unregister button and NO Jenkins paths
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cfg:ws:payments'));
    const projSettingsMsg = mockTg.lastSentOrEdited();
    assert.match(projSettingsMsg.text, /⚙️ <b>Settings<\/b>\n\n<b>Payments Platform<\/b> #payments\n/);
    const projCbs = (projSettingsMsg.reply_markup?.inline_keyboard || [])
      .flat()
      .map((b) => b.callback_data);
    assert.ok(projCbs.includes('cfg:mdl:payments'));
    assert.ok(projCbs.includes('cfg:hist:payments'));
    assert.ok(projCbs.includes('cfg:br:payments'));
    assert.ok(projCbs.includes('cfg:chat:payments'));
    assert.ok(projCbs.includes('cfg:env:payments'));
    assert.ok(!projCbs.some((cb) => cb.startsWith('ide:del:')));
    assert.doesNotMatch(projSettingsMsg.text, /Jenkins/i);

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:cfg:payments'));
    const ideModelMsg = mockTg.lastSentOrEdited();
    const ideModelCallbacks = (ideModelMsg.reply_markup?.inline_keyboard || [])
      .flat()
      .map((b) => b.callback_data);
    assert.ok(!ideModelCallbacks.some((cb) => cb.startsWith('ide:del:')));
    assert.doesNotMatch(ideModelMsg.text, /Jenkins/i);

    // 2) Verify /register and /setjenkins cannot mutate config from Telegram
    const wsCountBefore = configStore.config.workspaces.length;
    const prevJenkinsUser = configStore.config.jenkins.username;
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(`/register extra ${extraRepo.workRoot}`));
    assert.equal(configStore.config.workspaces.length, wsCountBefore);
    assert.match(mockTg.lastSent().text, /local-only/);
    assert.match(mockTg.lastSent().text, /MAC → Settings/);

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/setjenkins https://evil.example.com hacker secret'));
    assert.equal(configStore.config.jenkins.username, prevJenkinsUser);
    assert.match(mockTg.lastSent().text, /local-only/);

    // 3) Update & test Jenkins strictly via console command (`update-jenkins` + `test-jenkins`)
    const jnkLogs = [];
    const jnkAnswers = [
      mockJenkins.baseUrl, // 1. Jenkins Base URL
      'console-ci-user',   // 2. Jenkins Username
      'console-ci-token',  // 3. Jenkins API Token
      'y'                  // Test Jenkins connection now?
    ];
    let jnkIdx = 0;
    await executeConsoleCommand('update-jenkins', {
      configStore,
      dataDir: path.join(tmpRoot, 'data'),
      ask: async () => jnkAnswers[jnkIdx++] ?? '',
      log: (m) => jnkLogs.push(m),
      warn: (m) => jnkLogs.push(m)
    });
    assert.equal(configStore.config.jenkins.username, 'console-ci-user');
    assert.ok(jnkLogs.some((line) => /Jenkins Connected! Found 3 job\(s\)/.test(line)));

    const directTestRes = await runTestJenkinsConsole({
      store: configStore,
      log: () => {},
      warn: () => {}
    });
    assert.equal(directTestRes.ok, true);
    assert.equal(directTestRes.jobs.length, 3);

    // 4) Register `extra` IDE strictly via console command (`add-ide`), then use & switch in Telegram
    const addIdeAnswers = [
      extraRepo.workRoot, // Paste workspace directory path
      'extra',            // Workspace short name
      'Extra Service',    // Workspace display label
      '3',                // 3) gemini-4-hydrogen
      'high',             // Model level: high
      '-',                // Live URL
      '-',                // Extra --add-dir
      'single',           // Environment mode: single
      'y',                // Include repo?
      '',                 // Repo path
      '',                 // Git branch
      'y',                // Enable Jenkins deploy?
      'extra_service',    // Jenkins job name
      '-',                // Additional workspace-level Jenkins jobs
      ''                  // Press Enter on empty line to finish
    ];
    let addIdx = 0;
    await executeConsoleCommand('add-ide', {
      configStore,
      dataDir: path.join(tmpRoot, 'data'),
      ask: async () => addIdeAnswers[addIdx++] ?? '',
      log: () => {},
      warn: () => {}
    });

    assert.ok(configStore.config.workspaces.some((w) => w.id === 'extra'));

    await controller.handleUpdate(makeCallback('ide:sel:extra'));
    assert.equal(configStore.getUserSession(USER_ID).selectedWorkspaceId, 'extra');

    nextAgentBehavior = async () => {
      await fsp.writeFile(
        path.join(extraRepo.cloneDir, 'src', 'app.js'),
        'export const extraUpdated = true;\n',
        'utf8'
      );
      return { conversationId: 'conv-extra-1', response: 'Updated extra_service.' };
    };
    await controller.handleUpdate(makeCallback('chat:new:extra'));
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Update extra service'));
    await controller.waitForBackgroundTasks();
    assert.equal(configStore.getWorkspaceState('extra').phase, 'AWAITING_COMMIT_CHOICE');

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg(REPLY_BTN_SWITCH_IDE));
    assert.match(mockTg.lastSent().text, /Select a Workspace/);
    // 3 workspaces (odd) -> Row 1 has 2 workspaces, Row 2 pairs the 3rd workspace with ⚙️ Settings on half width!
    const oddWsRows = mockTg.lastSent().reply_markup.inline_keyboard;
    assert.equal(oddWsRows.length, 2);
    assert.equal(oddWsRows[0].length, 2);
    assert.equal(oddWsRows[1].length, 2);
    assert.equal(oddWsRows[1][0].callback_data, 'ide:sel:extra');
    assert.deepEqual(oddWsRows[1][1], { text: '⚙️ Settings', callback_data: 'cfg:menu' });
    const selectorCallbacks = oddWsRows.flat().map((b) => b.callback_data);
    assert.ok(!selectorCallbacks.includes('ide:reg_menu'));

    await controller.handleUpdate(makeCallback('ide:sel:portal'));
    assert.equal(configStore.getUserSession(USER_ID).selectedWorkspaceId, 'portal');
    assert.equal(configStore.getWorkspaceState('portal').phase, 'SELECT_CHAT');

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:extra'));
    assert.equal(configStore.getUserSession(USER_ID).selectedWorkspaceId, 'extra');
    assert.ok(mockTg.sentMessages.some((m) => /Switched to Workspace<\/b>\n\n<b>Extra Service<\/b>/.test(m.text)));
    assert.match(mockTg.lastSent().text, /Commit &amp; push these changes\?/);

    await controller.handleUpdate(makeCallback('cmt:no:extra'));
    assert.equal(configStore.getWorkspaceState('extra').phase, 'IDLE');
  });

  it('configures & changes AI model (including Claude Opus 5.5) and 3 levels (low/medium/high) per IDE without custom model option', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('/model'));
    const step1Msg = mockTg.lastSent();
    assert.match(step1Msg.text, /Step 1 of 2/i);
    assert.match(step1Msg.text, /AI Engine:/);
    assert.match(step1Msg.text, /AI Model:/);
    assert.match(step1Msg.text, /Model Level:/);

    // Step 1: Only configured engines are shown (AGY CLI only in default test environment)
    const step1Btns = step1Msg.reply_markup.inline_keyboard.flat();
    const step1Cbs = step1Btns.map((b) => b.callback_data);
    assert.ok(step1Cbs.includes('eng:payments:agy'));
    assert.ok(!step1Cbs.includes('eng:payments:aider'));
    assert.ok(!step1Cbs.includes('eng:payments:codex'));
    assert.ok(!step1Cbs.includes('eng:payments:cloudcode'));
    assert.ok(!step1Cbs.includes('eng:payments:direct-api'));

    // Step 1 -> Step 2: Click AGY CLI engine
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('eng:payments:agy', step1Msg.message_id));
    const step2Msg = mockTg.lastSentOrEdited();
    assert.match(step2Msg.text, /Step 2 of 2/i);
    assert.ok(!/Choose a model and effort level/i.test(step2Msg.text));
    assert.match(step2Msg.text, /AI Engine:/);
    assert.match(step2Msg.text, /AI Model:/);
    assert.match(step2Msg.text, /Model Level:/);

    const flatModelBtns = step2Msg.reply_markup.inline_keyboard.flat();
    const cbs = flatModelBtns.map((b) => b.callback_data);
    // AGY engine shows ONLY active AGY models: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator, Claude Opus 5.5, Claude Sonnet 5.5
    assert.ok(cbs.includes('mdl:f:payments:g4n'));
    assert.ok(cbs.includes('mdl:f:payments:g4c'));
    assert.ok(cbs.includes('mdl:f:payments:g4h'));
    assert.ok(cbs.includes('mdl:f:payments:orch'));
    assert.ok(cbs.includes('mdl:f:payments:co55'));
    assert.ok(cbs.includes('mdl:f:payments:cs55'));
    assert.ok(cbs.includes('mdl:refresh:payments'));

    // Removed/deprecated and non-AGY models must NOT be shown under AGY engine
    assert.ok(!cbs.includes('mdl:f:payments:g38'));
    assert.ok(!cbs.includes('mdl:f:payments:g4'));
    assert.ok(!cbs.includes('mdl:f:payments:gpt120'));
    assert.ok(!cbs.includes('mdl:f:payments:dsk'));
    assert.ok(!cbs.includes('mdl:f:payments:dsr'));
    assert.ok(!cbs.includes('mdl:f:payments:g4o'));
    assert.ok(!cbs.includes('mdl:f:payments:cdx'));
    assert.ok(!cbs.includes('mdl:f:payments:q25c'));

    assert.ok(cbs.includes('mdl:l:payments:low'));
    assert.ok(cbs.includes('mdl:l:payments:medium'));
    assert.ok(cbs.includes('mdl:l:payments:high'));
    assert.ok(!cbs.some((c) => c.startsWith('mdl:custom:')));
    assert.ok(cbs.includes('eng:menu:payments')); // Back to Step 1
    assert.ok(cbs.includes('chat:hist:payments'));
    assert.ok(!flatModelBtns.some((b) => /All IDEs/i.test(b.text)));

    const rows = step2Msg.reply_markup.inline_keyboard;
    const actionRow = rows[rows.length - 2];
    assert.equal(actionRow.length, 2);
    assert.match(actionRow[0].text, /Last Messages/);
    assert.equal(actionRow[0].callback_data, 'chat:hist:payments');
    assert.match(actionRow[1].text, /Open "Payments Platform"/);
    const backRow = rows[rows.length - 1];
    assert.deepEqual(backRow, [{ text: '« Back', callback_data: 'cfg:menu' }]);

    const paymentsWs = configStore.config.workspaces.find((w) => w.id === 'payments');

    // Configure `payments` IDE -> Gemini 4 Hydrogen (xhigh) and verify xhigh persists through ConfigStore normalization!
    await controller.handleUpdate(makeCallback('mdl:f:payments:g4h', step2Msg.message_id));
    await controller.handleUpdate(makeCallback('mdl:l:payments:xhigh', step2Msg.message_id));
    assert.equal(paymentsWs.model, 'gemini-4-hydrogen-xhigh');
    assert.equal(paymentsWs.modelLevel, 'xhigh');

    // Switch `payments` to Gemini 4 Carbon with low, medium, and high levels
    await controller.handleUpdate(makeCallback('mdl:f:payments:g4c', step2Msg.message_id));
    await controller.handleUpdate(makeCallback('mdl:l:payments:low', step2Msg.message_id));
    assert.equal(paymentsWs.model, 'gemini-4-carbon-low');
    assert.equal(paymentsWs.modelLevel, 'low');

    await controller.handleUpdate(makeCallback('mdl:l:payments:medium', step2Msg.message_id));
    assert.equal(paymentsWs.model, 'gemini-4-carbon-medium');
    assert.equal(paymentsWs.modelLevel, 'medium');

    await controller.handleUpdate(makeCallback('mdl:l:payments:high', step2Msg.message_id));
    assert.equal(paymentsWs.model, 'gemini-4-carbon-high');
    assert.equal(paymentsWs.modelLevel, 'high');

    // Verify Gemini 4 Carbon step2 does NOT offer xhigh
    const carbonStep2 = mockTg.lastSentOrEdited();
    const carbonLvlCbs = carbonStep2.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(!carbonLvlCbs.some((c) => c.endsWith(':xhigh') || c.endsWith(':max')));

    // Switch back to Gemini 4 Hydrogen (high) for following assertions
    await controller.handleUpdate(makeCallback('mdl:f:payments:g4h', step2Msg.message_id));
    await controller.handleUpdate(makeCallback('mdl:l:payments:high', step2Msg.message_id));

    // Verify Telegram `🔄 Refresh Models` (`mdl:refresh:payments`) updates configStore.config.agyModels with newly parsed models & efforts
    const prevDiscoverer = controller.agyModelsDiscoverer;
    controller.agyModelsDiscoverer = async () =>
      parseAgyModelsOutput(
        [
          'gemini-4-neon-high\tGemini 4 Neon (High)',
          'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
          'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
          'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
          'gemini-5-krypton-low\tGemini 5 Krypton (Low)',
          'gemini-5-krypton-xhigh\tGemini 5 Krypton (XHigh)',
          'gemini-pro-orchestrator\tOrchestrator (Carbon)',
          'gemini-pro-orchestrator-neon\tOrchestrator (Neon)'
        ].join('\n')
      );
    try {
      await controller.handleUpdate(makeCallback('mdl:refresh:payments', step2Msg.message_id));
      const refreshedMsg = mockTg.lastSentOrEdited();
      const refreshedCbs = refreshedMsg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
      assert.ok(
        configStore.config.agyModels.some((m) => m.id === 'gemini-5-krypton'),
        'Refresh Models must persist updated agyModels list to config'
      );
      assert.ok(
        refreshedCbs.some((cb) => cb === 'mdl:f:payments:gemini5kry'),
        'Telegram model menu must render newly discovered model from config.agyModels'
      );
    } finally {
      controller.agyModelsDiscoverer = prevDiscoverer;
      configStore.config.agyModels = [];
      await configStore.saveConfig();
      await controller.handleUpdate(makeCallback('mdl:f:payments:g4h', step2Msg.message_id));
      await controller.handleUpdate(makeCallback('mdl:l:payments:high', step2Msg.message_id));
    }

    // Configure `portal` IDE independently -> Claude Opus 5.5 (medium) via Settings -> IDE card -> Step 1 -> Step 2
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:cfg:portal'));
    const portalStep1 = mockTg.lastSentOrEdited();
    assert.match(portalStep1.text, /Step 1/i);
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('eng:portal:agy', portalStep1.message_id));
    const portalStep2 = mockTg.lastSentOrEdited();
    assert.match(portalStep2.text, /Step 2/i);

    await controller.handleUpdate(makeCallback('mdl:f:portal:co55', portalStep2.message_id));
    await controller.handleUpdate(makeCallback('mdl:l:portal:medium', portalStep2.message_id));

    const portalWs = configStore.config.workspaces.find((w) => w.id === 'portal');
    assert.equal(paymentsWs.model, 'gemini-4-hydrogen-high');
    assert.equal(paymentsWs.modelLevel, 'high');
    assert.equal(portalWs.model, 'claude-opus-5-5-medium');
    assert.equal(portalWs.modelLevel, 'medium');

    // Verify navigating back to Step 1 via '↩️ Change Engine' button
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('eng:menu:portal', portalStep2.message_id));
    const backToStep1 = mockTg.lastSentOrEdited();
    assert.match(backToStep1.text, /Step 1/i);

    // Verify '« Back' replaces current message in place and does NOT add a new message
    mockTg.clearSent();
    mockTg.editedMessages.length = 0;
    await controller.handleUpdate(makeCallback('cfg:menu', backToStep1.message_id));
    assert.equal(mockTg.sentMessages.length, 0, 'Must not send a new message on « Back');
    assert.equal(mockTg.editedMessages.length, 1, 'Must replace current message in place on « Back');
    const backSettingsMsg = mockTg.lastEdited();
    assert.match(backSettingsMsg.text, /⚙️ <b>Settings<\/b>/);
    const settingsRows = backSettingsMsg.reply_markup.inline_keyboard;
    assert.deepEqual(settingsRows[settingsRows.length - 1], [
      { text: '🛠️ Extra Service', callback_data: 'cfg:ws:extra' },
      { text: '« Back', callback_data: 'ide:menu' }
    ]);

    // Verify dynamic engine configuration & filtering: configure OpenAI API Key
    configStore.config.openaiApiKey = 'sk-test-key-123';
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('eng:menu:payments', step2Msg.message_id));
    const dynStep1 = mockTg.lastSentOrEdited();
    const dynStep1Cbs = dynStep1.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(dynStep1Cbs.includes('eng:payments:agy'));
    assert.ok(dynStep1Cbs.includes('eng:payments:direct-api'));
    assert.ok(!dynStep1Cbs.includes('eng:payments:aider'));
    assert.ok(!dynStep1Cbs.includes('eng:payments:codex'));

    // Verify AGY CLI button label displays usage summary: AGY CLI (5h: 63%/2H|W: 34%/4d)
    const baseNow = 1700000000000;
    assert.equal(formatResetDuration(new Date(baseNow + 4 * 86400000).toISOString(), baseNow), '4d');
    assert.equal(formatResetDuration(new Date(baseNow + 2 * 3600000).toISOString(), baseNow), '2H');
    assert.equal(formatResetDuration(new Date(baseNow + 45 * 60000).toISOString(), baseNow), '45m');
    assert.equal(formatResetDuration(new Date(baseNow - 1000).toISOString(), baseNow), '0m');

    controller.agyUsageSummaryProvider = () => '(5h: 63%/2H|W: 34%/4d)';
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('eng:menu:payments', dynStep1.message_id));
    const agyUsageStep1 = mockTg.lastSentOrEdited();
    const agyBtn = agyUsageStep1.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === 'eng:payments:agy');
    assert.ok(agyBtn, 'AGY button must exist');
    assert.match(agyBtn.text, /AGY CLI \(5h: 63%\/2H\|W: 34%\/4d\)/);
    controller.agyUsageSummaryProvider = null;

    // Switch to Direct API engine -> Step 2 displays ONLY OpenAI models
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('eng:payments:direct-api', dynStep1.message_id));
    const directApiStep2 = mockTg.lastSentOrEdited();
    const directApiCbs = directApiStep2.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(directApiCbs.includes('mdl:f:payments:g4o'));
    assert.ok(directApiCbs.includes('mdl:f:payments:o3m'));
    assert.ok(directApiCbs.includes('mdl:f:payments:o1'));
    assert.ok(!directApiCbs.includes('mdl:f:payments:dsk')); // deepseek key not set
    assert.ok(!directApiCbs.includes('mdl:f:payments:c37s')); // anthropic key not set
    assert.ok(!directApiCbs.includes('mdl:f:payments:g38')); // agy gemini not in direct-api

    // Clean up direct API key and switch back to AGY engine
    configStore.config.openaiApiKey = '';
    await controller.handleUpdate(makeCallback('eng:payments:agy', directApiStep2.message_id));
    await controller.handleUpdate(makeCallback('mdl:f:payments:g4h', directApiStep2.message_id));
    await controller.handleUpdate(makeCallback('mdl:l:payments:high', directApiStep2.message_id));

    nextAgentBehavior = async () => ({
      conversationId: 'conv-model-check',
      response: 'Ran with Gemini 4 Hydrogen high.'
    });
    await controller.handleUpdate(makeUserMsg('Quick check'));
    await controller.waitForBackgroundTasks();
    assert.equal(lastAgentCallArgs.model, 'gemini-4-hydrogen-high');
    assert.equal(lastAgentCallArgs.modelLevel, 'high');
    assert.equal(lastAgentCallArgs.agentEngine, 'agy');

    // Simulate external config.json edit on disk (e.g. from `npm run setup`) and verify hot-reload
    await new Promise((r) => setTimeout(r, 15));
    const diskCfg = JSON.parse(await fsp.readFile(configStore.configFile, 'utf8'));
    diskCfg.workspaces.find((w) => w.id === 'payments').model = 'claude-opus-5-5-low';
    diskCfg.workspaces.find((w) => w.id === 'payments').modelLevel = 'low';
    diskCfg.workspaces.find((w) => w.id === 'payments').engine = 'aider';
    await fsp.writeFile(configStore.configFile, JSON.stringify(diskCfg, null, 2), 'utf8');

    await controller.handleUpdate(makeUserMsg('Second check after hot reload'));
    await controller.waitForBackgroundTasks();
    assert.equal(lastAgentCallArgs.model, 'claude-opus-5-5-low');
    assert.equal(lastAgentCallArgs.modelLevel, 'low');
    assert.equal(lastAgentCallArgs.agentEngine, 'aider');

    // Switch to Codex CLI via Telegram inline callback
    await controller.handleUpdate(makeCallback('eng:payments:codex'));
    await controller.handleUpdate(makeUserMsg('Third check with Codex'));
    await controller.waitForBackgroundTasks();
    assert.equal(lastAgentCallArgs.agentEngine, 'codex');

    // Switch to Cloud Code via Telegram inline callback
    await controller.handleUpdate(makeCallback('eng:payments:cloudcode'));
    await controller.handleUpdate(makeUserMsg('Fourth check with Cloud Code'));
    await controller.waitForBackgroundTasks();
    assert.equal(lastAgentCallArgs.agentEngine, 'cloudcode');
  });

  it('coalesces multi-photo albums + split big messages into a single agent run and caps uploads at 10 files', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));

    let agentRunsCount = 0;
    nextAgentBehavior = async () => {
      agentRunsCount += 1;
      return {
        conversationId: 'conv-album-coalesced',
        response: 'Processed album and big prompt in a single run.'
      };
    };

    mockTg.clearSent();

    // Send a 12-file Telegram album (media_group_id) + caption + overflow follow-up text
    for (let i = 1; i <= 12; i++) {
      await controller.handleUpdate(
        makeUserMsg(undefined, {
          media_group_id: 'album-12-photos',
          ...(i === 1 ? { caption: '1. Fix menu wrap\n2. Enable top categories' } : {}),
          photo: [{ file_id: `album_pic_${i}`, width: 1200, height: 800 }]
        })
      );
    }
    await controller.handleUpdate(makeUserMsg('3. Fix inline edit buttons'));

    await controller.waitForBackgroundTasks();

    assert.equal(agentRunsCount, 1);
    assert.equal(lastAgentCallArgs.imagePaths.length, 10);
    assert.match(lastAgentCallArgs.prompt, /1\. Fix menu wrap/);
    assert.match(lastAgentCallArgs.prompt, /3\. Fix inline edit buttons/);
    assert.ok(
      !mockTg.sentMessages.some((m) => /currently in step <code>RUNNING_AGENT<\/code>/.test(m.text))
    );
    assert.ok(mockTg.sentMessages.some((m) => /Attached 10\/10 file\(s\)/.test(m.text)));
    assert.ok(mockTg.sentMessages.some((m) => /Max 10 files allowed at once/.test(m.text)));

    // Also test a split >3800-char pure text message coalescing into 1 single agent run
    agentRunsCount = 0;
    mockTg.clearSent();
    const bigPart1 = `PART_ONE_${'A'.repeat(3900)}`;
    const bigPart2 = 'PART_TWO_FINAL_REQUIREMENT';
    await controller.handleUpdate(makeUserMsg(bigPart1));
    await controller.handleUpdate(makeUserMsg(bigPart2));
    await controller.waitForBackgroundTasks();

    assert.equal(agentRunsCount, 1);
    assert.match(lastAgentCallArgs.prompt, /^PART_ONE_A+/);
    assert.match(lastAgentCallArgs.prompt, /PART_TWO_FINAL_REQUIREMENT$/);
    assert.ok(
      !mockTg.sentMessages.some((m) => /currently in step <code>RUNNING_AGENT<\/code>/.test(m.text))
    );
  });

  it('converts GFM agent responses into valid Telegram HTML and strips local file:// links', async () => {
    const sampleMarkdown = [
      '7. **Icon Edit Actions Anchored Directly Around the Icon**',
      '   - In [HeroTrustStrip.jsx](file:///Users/dev/projects/portal.ch/marketing/src/components/HeroTrustStrip.jsx) and [SecurityComplianceSection.jsx](file:///Users/dev/projects/portal.ch/marketing/src/components/SecurityComplianceSection.jsx#L12-L24), moved the icon edit trigger (`.icon-edit-action-btn`) directly inside `.hero-trust-icon-wrap`.',
      '   - Updated [`AdminRoute`](file:///Users/dev/projects/portal.ch/app/(dashboard)/page.tsx#L40) and snake_case_var `max_files_per_turn`.',
      '',
      '---',
      '',
      '### Verification',
      '- **Automated Tests**: Vitest suite passed (`✓ src/test/AdminInlineCMS.test.jsx (11 tests)`).',
      '- **Responsive & Layout Design**: Used `flex-shrink: 0` on `<button>` inside <section> elements; see [Web Docs](https://developer.mozilla.org/en-US/docs/Web/CSS/:has).',
      '',
      '> [!NOTE]',
      '> Scoped `:has()` selectors avoid parent hover transforms.',
      '',
      '```jsx',
      'const btn = <button className="a & b">{label}</button>;',
      '```'
    ].join('\n');

    const html = markdownToTelegramHtml(sampleMarkdown);

    // Bold, headings, bullets, horizontal rules, inline code, blockquotes, external links, code blocks
    assert.match(html, /7\. <b>Icon Edit Actions Anchored Directly Around the Icon<\/b>/);
    assert.match(html, /• In <code>HeroTrustStrip\.jsx<\/code> and <code>SecurityComplianceSection\.jsx#L12-L24<\/code>/);
    assert.match(html, /<code>\.icon-edit-action-btn<\/code>/);
    assert.match(html, /<code>AdminRoute<\/code>/);
    assert.match(html, /snake_case_var <code>max_files_per_turn<\/code>/);
    assert.match(html, /──────────────/);
    assert.match(html, /<b>Verification<\/b>/);
    assert.match(
      html,
      /• <b>Responsive &amp; Layout Design<\/b>: Used <code>flex-shrink: 0<\/code> on <code>&lt;button&gt;<\/code> inside &lt;section&gt; elements/
    );
    assert.match(
      html,
      /<a href="https:\/\/developer\.mozilla\.org\/en-US\/docs\/Web\/CSS\/:has">Web Docs<\/a>/
    );
    assert.match(html, /<blockquote>ℹ️ <b>Note<\/b>\nScoped <code>:has\(\)<\/code> selectors/);
    assert.match(
      html,
      /<pre><code class="language-jsx">const btn = &lt;button className="a &amp; b"&gt;\{label\}&lt;\/button&gt;;<\/code><\/pre>/
    );

    // Must NOT leak raw markdown markers or local file:/// paths
    assert.doesNotMatch(html, /file:\/\/\//);
    assert.doesNotMatch(html, /portal\.ch\/marketing/);
    assert.doesNotMatch(html, /### Verification/);
    assert.doesNotMatch(html, /\*\*Automated Tests\*\*/);

    // Splitting multi-chunk HTML across <pre><code>...</code></pre> keeps every chunk balanced & <= maxLen
    const longCodeLines = Array.from({ length: 30 }, (_, idx) => `const item_${idx} = a < b && c > ${idx};`).join('\n');
    const longHtml = markdownToTelegramHtml(`### Code Output\n\n\`\`\`js\n${longCodeLines}\n\`\`\`\n\n**Done!**`);
    const splitChunks = splitTelegramText(longHtml, 320);
    assert.ok(splitChunks.length >= 3);

    for (const chunk of splitChunks) {
      assert.ok(chunk.length <= 320, `chunk exceeded maxLen: ${chunk.length}`);
      // Verify balanced HTML tags in each chunk independently
      const stack = [];
      for (const m of chunk.matchAll(/<\/?([a-zA-Z0-9-]+)(?:\s[^>]*)?>/g)) {
        const name = m[1].toLowerCase();
        if (m[0].startsWith('</')) {
          assert.equal(stack.pop(), name, `mismatched closing </${name}> in chunk: ${chunk}`);
        } else {
          stack.push(name);
        }
      }
      assert.deepEqual(stack, [], `unclosed HTML tags in chunk: ${chunk}`);
    }

    // E2E check through BotController: agent response renders formatted HTML in Telegram
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    nextAgentBehavior = async () => ({
      conversationId: 'conv-markdown-e2e',
      response:
        '### Summary\n- Updated [HeroCard.jsx](file:///Users/dev/projects/portal.ch/src/HeroCard.jsx) with **dark theme** and `.card-btn`.'
    });
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Polish hero card markup'));
    await controller.waitForBackgroundTasks();

    const agentMsg = mockTg.sentMessages.find((m) => /Agent Response<\/b>/.test(m.text));
    assert.ok(agentMsg, 'expected Agent Response message');
    assert.equal(agentMsg.parse_mode, 'HTML');
    assert.match(agentMsg.text, /<b>Summary<\/b>/);
    assert.match(agentMsg.text, /• Updated <code>HeroCard\.jsx<\/code> with <b>dark theme<\/b> and <code>\.card-btn<\/code>\./);
    assert.doesNotMatch(agentMsg.text, /file:\/\/\//);
  });

  it('supports multi-environment (Staging -> Production) Jenkins deploy and skip-prod confirmation', async () => {
    // Configure `payments` workspace as multi-environment (Staging + Production)
    const paymentsWs = configStore.config.workspaces.find((w) => w.id === 'payments');
    paymentsWs.environmentMode = 'multi';
    paymentsWs.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];
    paymentsWs.prodLiveUrl = 'https://payments-prod.example.com';
    const coreRepoEntry = paymentsWs.repos.find((r) => r.name === 'payments_gate');
    coreRepoEntry.prodJenkinsJob = 'HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE';
    await configStore.saveConfig();

    try {
      await controller.handleUpdate(makeCallback('ide:sel:portal'));
      assert.doesNotMatch(mockTg.lastSent().text, /🌐 Production URL:/);
      assert.doesNotMatch(mockTg.lastSent().text, /🌐 Staging URL:/);
      assert.doesNotMatch(mockTg.lastSent().text, /🌐 Live:/);

      // No deploy (just links) must show 🌐 Live: even if environmentMode was set to 'multi'
      const portalWs = configStore.config.workspaces.find((w) => w.id === 'portal');
      const prevPortalLiveUrl = portalWs.liveUrl;
      const prevPortalEnv = portalWs.environmentMode;
      portalWs.liveUrl = 'https://portal.example.com';
      portalWs.environmentMode = 'multi';
      await configStore.saveConfig();
      await controller.handleUpdate(makeCallback('ide:sel:portal'));
      assert.match(mockTg.lastSent().text, /🌐 Live:\n - https:\/\/portal\.example\.com/);
      assert.doesNotMatch(mockTg.lastSent().text, /Staging URL:/);
      assert.doesNotMatch(mockTg.lastSent().text, /Production URL:/);
      portalWs.liveUrl = prevPortalLiveUrl;
      portalWs.environmentMode = prevPortalEnv;
      await configStore.saveConfig();

      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      assert.match(
        mockTg.lastSent().text,
        /🧠 AI Model:[^\n]+\n\n🌐 Staging URL:\n - https:\/\/payments\.example\.com\n🚀 Staging \(\d+\): <code>[^<]+<\/code>\n\n🌐 Production URL:\n - https:\/\/payments-prod\.example\.com\n🏁 Prod \(1\): <code>[^<]+<\/code>/
      );
      assert.doesNotMatch(mockTg.lastSent().text, /🌐 Live:/);
      await controller.handleUpdate(makeCallback('chat:new:payments'));

      // Turn 1: Staging deploy -> Yes, deploy on prod!
      nextAgentBehavior = async () => {
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, 'src-gate.js'),
          'export const gateVersion = 2;\n',
          'utf8'
        );
        return {
          conversationId: 'conv-multi-env-1',
          response: 'Updated payment gate.'
        };
      };

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Deploy gate update to staging then prod'));
      await controller.waitForBackgroundTasks();

      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');
      assert.match(mockTg.lastSent().text, /Run Staging Jenkins deploy\?/);

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('jnk:yes:payments'));
      await controller.waitForBackgroundTasks();

      // Staging build finished -> must show 3 choices: Yes, deploy on prod / Yes (skip prod deploy) / Revert (Bad Commit)
      assert.equal(mockJenkins.triggeredBuilds.length, 1);
      assert.equal(mockJenkins.triggeredBuilds[0].jobName, 'Prod/payments/payments.example.com-GATE');
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

      const isOkMsg = mockTg.lastSent();
      assert.match(isOkMsg.text, /Staging Jenkins Deploy Succeeded!/);
      assert.match(isOkMsg.text, /🌐 Staging URL:\n - https:\/\/payments\.example\.com/);
      assert.doesNotMatch(isOkMsg.text, /Live:/);
      assert.match(isOkMsg.text, /Is it okay\?/);
      const okBtns = isOkMsg.reply_markup.inline_keyboard.flat();
      assert.ok(
        okBtns.some(
          (b) => b.callback_data === 'ok:prod:payments' && /Yes, deploy on prod/i.test(b.text)
        )
      );
      assert.ok(
        okBtns.some(
          (b) => b.callback_data === 'ok:yes:payments' && /Yes \(skip prod deploy\)/i.test(b.text)
        )
      );
      assert.ok(
        okBtns.some(
          (b) => b.callback_data === 'ok:rev:payments' && /Revert/i.test(b.text)
        )
      );

      // Click `🚀 Yes, deploy on prod` -> must run Production Jenkins job!
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ok:prod:payments'));
      await controller.waitForBackgroundTasks();

      assert.equal(mockJenkins.triggeredBuilds.length, 2);
      assert.equal(
        mockJenkins.triggeredBuilds[1].jobName,
        'HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'
      );
      assert.equal(mockJenkins.triggeredBuilds[1].version, mockJenkins.triggeredBuilds[0].version);
      assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
      assert.match(mockTg.lastSent().text, /Production Jenkins Deploy Succeeded!/);
      assert.match(
        mockTg.lastSent().text,
        /🌐 Production URL:\n - https:\/\/payments-prod\.example\.com/
      );
      assert.doesNotMatch(mockTg.lastSent().text, /Live:/);

      // Turn 2: Staging deploy -> `✅ Yes (skip prod deploy)` must confirm WITHOUT triggering Prod Jenkins!
      nextAgentBehavior = async () => {
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, 'src-gate.js'),
          'export const gateVersion = 3;\n',
          'utf8'
        );
        return {
          conversationId: 'conv-multi-env-1',
          response: 'Staging-only tweak.'
        };
      };

      await controller.handleUpdate(makeUserMsg('Make staging-only tweak'));
      await controller.waitForBackgroundTasks();
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));
      mockJenkins.triggeredBuilds.length = 0;
      await controller.handleUpdate(makeCallback('jnk:yes:payments'));
      await controller.waitForBackgroundTasks();
      assert.equal(mockJenkins.triggeredBuilds.length, 1);

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ok:yes:payments'));
      assert.equal(mockJenkins.triggeredBuilds.length, 1);
      assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
      assert.match(mockTg.lastSent().text, /skipped production deploy/);
    } finally {
      paymentsWs.environmentMode = 'single';
      paymentsWs.prodJenkinsJobs = [];
      paymentsWs.prodLiveUrl = '';
      coreRepoEntry.prodJenkinsJob = '';
      await configStore.saveConfig();
    }
  });

  it('resolves production live URL with aliases, repo overrides, and single-environment fallback', () => {
    // 1. Multi-mode with explicit prodLiveUrl
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl({
        environmentMode: 'multi',
        liveUrl: 'https://staging.example.com',
        prodLiveUrl: 'https://example.com'
      }),
      'https://example.com'
    );

    // 2. Multi-mode with aliases (prodUrl, productionUrl)
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl({
        environmentMode: 'multi',
        liveUrl: 'https://staging.example.com',
        prodUrl: 'https://alias-prod.example.com'
      }),
      'https://alias-prod.example.com'
    );
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl({
        environmentMode: 'multi',
        liveUrl: 'https://staging.example.com',
        productionUrl: 'https://production-url.example.com'
      }),
      'https://production-url.example.com'
    );

    // 3. Multi-mode with repo-level production URL
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl({
        environmentMode: 'multi',
        liveUrl: 'https://staging.example.com',
        repos: [{ prodLiveUrl: 'https://repo-prod.example.com' }]
      }),
      'https://repo-prod.example.com'
    );

    // 4. Multi-mode with no production URL defined -> returns empty string (never leaks staging URL)
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl({
        environmentMode: 'multi',
        liveUrl: 'https://staging.example.com'
      }),
      ''
    );

    // 5. Single-mode fallback to liveUrl
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl({
        environmentMode: 'single',
        liveUrl: 'https://single-app.example.com'
      }),
      'https://single-app.example.com'
    );
  });

  it('auto-recovers transparently when Same Chat holds a Desktop IDE or missing trajectory ID (trajectory not found)', async () => {
    // Select Web Portal (which has no conversation in brainDir -> starts clean without global --continue)
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:portal'));
    const portalState = configStore.getWorkspaceState('portal');

    // Simulate a stale Desktop IDE trajectory ID (exact error seen in MAC OS workspace)
    portalState.conversationId = '554658dd-7e8d-41fb-8d30-74c4673458dc';
    portalState.phase = 'IDLE';
    await configStore.saveState();

    const callHistory = [];
    nextAgentBehavior = async (opts) => {
      callHistory.push({
        conversationId: opts.conversationId,
        continueLatest: opts.continueLatest
      });
      if (opts.conversationId === '554658dd-7e8d-41fb-8d30-74c4673458dc') {
        throw new Error(
          'Agent finished with status ERROR: error: failed to send message: not_found: trajectory not found: 554658dd-7e8d-41fb-8d30-74c4673458dc: not found'
        );
      }
      opts.onConversationId?.('cli-conv-recovered-999');
      return {
        conversationId: 'cli-conv-recovered-999',
        response: 'Recovered seamlessly on a fresh CLI trajectory!'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Update Telegram UI in MAC OS'));
    await controller.waitForBackgroundTasks();

    // Must have attempted the old ID once, detected trajectory-not-found, cleared it, and retried cleanly with conversationId: null!
    assert.deepEqual(callHistory, [
      { conversationId: '554658dd-7e8d-41fb-8d30-74c4673458dc', continueLatest: false },
      { conversationId: null, continueLatest: false }
    ]);
    assert.ok(!mockTg.sentMessages.some((m) => /Agent stopped\/failed/.test(m.text)));
    assert.ok(
      mockTg.sentMessages.some((m) => /Recovered seamlessly on a fresh CLI trajectory!/.test(m.text))
    );
    assert.equal(portalState.conversationId, 'cli-conv-recovered-999');

    // Subsequent message in Same Chat uses the valid CLI trajectory ID
    callHistory.length = 0;
    await controller.handleUpdate(makeUserMsg('Follow-up message in Same Chat'));
    await controller.waitForBackgroundTasks();
    assert.deepEqual(callHistory, [
      { conversationId: 'cli-conv-recovered-999', continueLatest: false }
    ]);
  });

  it('intercepts Desktop IDE sessions, shows summary card, and continues via Telegram injecting desktop context', async () => {
    // 1) Verify clean repo does NOT show Intercept Desktop Session button
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    let selectMsg = mockTg.lastSent();
    let selectRows = selectMsg.reply_markup.inline_keyboard;
    assert.ok(!selectRows.flat().some((b) => b.callback_data.startsWith('chat:intercept:')));

    // 2) Introduce an uncommitted diff in coreRepo working tree
    await fsp.writeFile(
      path.join(coreRepo.cloneDir, 'src', 'app.js'),
      'export const version = 2;\n// uncommitted desktop diff\n',
      'utf8'
    );

    // 3) Selecting workspace with active desktop session + uncommitted diff MUST show Intercept button!
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    selectMsg = mockTg.lastSent();
    selectRows = selectMsg.reply_markup.inline_keyboard;
    assert.equal(selectRows.length, 4);
    assert.deepEqual(
      selectRows[0].map((b) => b.text),
      ['📥 Intercept Desktop Session']
    );

    // Tapping 📥 Intercept Desktop Session intercepts and sends summary card with last prompt and answer
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('chat:intercept:payments'));
    const interceptMsg = mockTg.lastSent();
    assert.match(
      interceptMsg.text,
      /📥 <b>Intercepted Desktop Session in Payments Platform<\/b>/
    );
    assert.match(interceptMsg.text, /🖥 <b>Source:<\/b> Antigravity Desktop IDE/);
    assert.match(interceptMsg.text, /Earlier desktop question 2/);
    assert.match(interceptMsg.text, /Earlier desktop answer 2/);
    assert.match(interceptMsg.text, /Ready to continue via Telegram/);

    const pmntState = configStore.getWorkspaceState('payments');
    assert.equal(pmntState.isDesktopIntercepted, true);

    // Continuing via Telegram turn injects previous desktop context cleanly
    let interceptedPromptReceived = '';
    nextAgentBehavior = async ({ prompt }) => {
      interceptedPromptReceived = prompt;
      return {
        conversationId: 'conv-intercepted-new-99',
        response: 'Continued from desktop interception.'
      };
    };
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Now implement the remaining tests'));
    await controller.waitForBackgroundTasks();
    assert.match(interceptedPromptReceived, /\[Context intercepted from Desktop Session/);
    assert.match(interceptedPromptReceived, /Earlier desktop question 2/);
    assert.match(interceptedPromptReceived, /Earlier desktop answer 2/);
    assert.match(interceptedPromptReceived, /Now implement the remaining tests/);
    assert.equal(lastAgentCallArgs.conversationId, null); // Fresh CLI trajectory initialized with full context!
    assert.equal(pmntState.conversationId, 'conv-intercepted-new-99');
    assert.equal(pmntState.isDesktopIntercepted, false);
  });

  it('restricts users not in allowedUserIds when list is non-empty with repository link', async () => {
    // Set allowedUserIds to only allow USER_ID (42001)
    configStore.config.allowedUserIds = [String(USER_ID)];
    await configStore.saveConfig();

    const strangerUserId = 999999;
    const strangerMsg = {
      update_id: 8888,
      message: {
        message_id: 8888,
        chat: { id: 7002, type: 'private' },
        from: { id: strangerUserId, username: 'stranger' },
        text: 'Hello bot'
      }
    };

    mockTg.clearSent();
    await controller.handleUpdate(strangerMsg);
    const sent = mockTg.lastSent();
    assert.match(sent.text, /Access Restricted<\/b>/);
    assert.match(sent.text, /https:\/\/github\.com\/madmicrowave\/mobile-agent-control/);
    assert.ok(
      sent.reply_markup.inline_keyboard.some((row) =>
        row.some((b) => b.url === 'https://github.com/madmicrowave/mobile-agent-control')
      )
    );

    // Callbacks from restricted user are answered with restriction message
    const strangerCb = {
      update_id: 8889,
      callback_query: {
        id: 'cb-stranger',
        from: { id: strangerUserId, username: 'stranger' },
        message: { message_id: 101, chat: { id: 7002, type: 'private' } },
        data: 'ide:menu'
      }
    };
    mockTg.callbackAnswers.length = 0;
    await controller.handleUpdate(strangerCb);
    assert.match(mockTg.callbackAnswers[0]?.text, /Access restricted/);
    assert.match(mockTg.callbackAnswers[0]?.text, /madmicrowave\/mobile-agent-control/);

    // Reset allowedUserIds back to empty (allow all with session password)
    configStore.config.allowedUserIds = [];
    await configStore.saveConfig();
  });

  it('throttles authorization password to 5 attempts, suspends user on 5th failure, and unblocking allows 5 attempts again', async () => {
    const testUserId = 555001;
    const testChatId = 888001;
    function makeTestUserMsg(text) {
      return {
        update_id: 99000,
        message: {
          message_id: 99000,
          chat: { id: testChatId, type: 'private' },
          from: { id: testUserId, username: 'badactor', first_name: 'Bad', last_name: 'Actor' },
          text
        }
      };
    }

    configStore.lockUser(testUserId);
    configStore.unblockUser(testUserId);
    controller.clearPasswordFailures(testUserId);

    // Initial prompt shows remaining 5 attempts
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('/start'));
    assert.match(mockTg.lastSent().text, /5\/5 attempts remaining/);

    // Clicking "🗂 Workspaces", "/workspaces", or "Workspaces" without authorizing does NOT count as a password failure
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('🗂 Workspaces'));
    assert.match(mockTg.lastSent().text, /5\/5 attempts remaining/);
    assert.equal(controller.getPasswordFailures(testUserId), 0);

    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('/workspaces'));
    assert.match(mockTg.lastSent().text, /5\/5 attempts remaining/);
    assert.equal(controller.getPasswordFailures(testUserId), 0);

    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('Workspaces'));
    assert.match(mockTg.lastSent().text, /5\/5 attempts remaining/);
    assert.equal(controller.getPasswordFailures(testUserId), 0);

    // Attempt 1 (actual invalid password - replaces last message, does NOT add new message)
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('bad-1'));
    assert.match(mockTg.lastSentOrEdited().text, /Attempts remaining: <b>4\/5<\/b>/);
    assert.equal(mockTg.sentMessages.length, 0); // Replaced in place
    assert.equal(configStore.isUserSuspended(testUserId), false);

    // Clicking navigation again after 1 failure still shows 4/5 remaining without adding another failure
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('🗂 Workspaces'));
    assert.match(mockTg.lastSentOrEdited().text, /4\/5 attempts remaining/);
    assert.equal(controller.getPasswordFailures(testUserId), 1);

    // Attempt 2 (replaces last message)
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('bad-2'));
    assert.match(mockTg.lastSentOrEdited().text, /Attempts remaining: <b>3\/5<\/b>/);
    assert.equal(mockTg.sentMessages.length, 0);
    assert.equal(configStore.isUserSuspended(testUserId), false);

    // Attempt 3 (replaces last message)
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('bad-3'));
    assert.match(mockTg.lastSentOrEdited().text, /Attempts remaining: <b>2\/5<\/b>/);
    assert.equal(mockTg.sentMessages.length, 0);
    assert.equal(configStore.isUserSuspended(testUserId), false);

    // Attempt 4 (replaces last message)
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('bad-4'));
    assert.match(mockTg.lastSentOrEdited().text, /Attempts remaining: <b>1\/5<\/b>/);
    assert.equal(mockTg.sentMessages.length, 0);
    assert.equal(configStore.isUserSuspended(testUserId), false);

    // Attempt 5 -> Exceeds 5 attempts -> Account Suspended! (replaces last message)
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('bad-5'));
    assert.match(mockTg.lastSentOrEdited().text, /Access Suspended<\/b>/);
    assert.match(mockTg.lastSentOrEdited().text, /exceeded 5 failed password attempts/);
    assert.match(mockTg.lastSentOrEdited().text, /account in <b>AI MAC → General → Telegram → Suspended Users<\/b>/);
    assert.equal(mockTg.sentMessages.length, 0);
    assert.equal(configStore.isUserSuspended(testUserId), true);

    // In config.json, user is recorded in suspendedUsers with username and full name
    const suspended = configStore.config.suspendedUsers.find((u) => String(u.userId) === String(testUserId));
    assert.ok(suspended);
    assert.equal(suspended.username, 'badactor');
    assert.equal(suspended.firstName, 'Bad Actor');
    assert.equal(suspended.failedAttempts, 5);

    // Any subsequent message from suspended user is completely ignored (bot does NOT answer until unblocked)
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('any message'));
    assert.equal(mockTg.sentMessages.length, 0);

    // Callback queries from suspended user are also dismissed silently without answering
    const testCb = {
      update_id: 99001,
      callback_query: {
        id: 'cb-suspended',
        from: { id: testUserId, username: 'badactor' },
        message: { message_id: 101, chat: { id: testChatId, type: 'private' } },
        data: 'ide:menu'
      }
    };
    mockTg.callbackAnswers.length = 0;
    await controller.handleUpdate(testCb);
    assert.equal(mockTg.sentMessages.length, 0);
    assert.equal(mockTg.callbackAnswers[0]?.callback_query_id, 'cb-suspended');

    // Unblock the user (simulating administrator clicking Unblock in Mac app Settings)
    configStore.unblockUser(testUserId);
    await configStore.saveConfig();
    assert.equal(configStore.isUserSuspended(testUserId), false);

    // User can now try again with 5 fresh attempts!
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg('still-wrong'));
    assert.match(mockTg.lastSentOrEdited().text, /Attempts remaining: <b>4\/5<\/b>/);
    assert.equal(mockTg.sentMessages.length, 0);

    // And entering the right password unlocks successfully
    mockTg.clearSent();
    await controller.handleUpdate(makeTestUserMsg(configStore.runtimePassword));
    assert.ok(mockTg.sentMessages.some((m) => /Session unlocked!/.test(m.text)));
  });

  it('polls getUpdates, honors 429 retry_after + fresh socket recovery, requires new startup password on fresh run, and persists telegramOffset via startBotRunner', async () => {
    mockTg.clearSent();
    mockTg.pollErrors.push({
      status: 429,
      body: {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 1',
        parameters: { retry_after: 1 }
      }
    });
    mockTg.updateQueue.push(
      {
        update_id: 500,
        message: {
          message_id: 900,
          chat: { id: CHAT_ID, type: 'private' },
          from: { id: USER_ID, username: 'alice' },
          text: '/start'
        }
      },
      {
        update_id: 501,
        message: {
          message_id: 901,
          chat: { id: CHAT_ID, type: 'private' },
          from: { id: USER_ID, username: 'alice' },
          text: 'fresh-runner-pass-999'
        }
      }
    );

    const logs = [];
    const warns = [];
    const runner = await startBotRunner({
      dataDir: path.join(tmpRoot, 'data'),
      sessionPassword: 'fresh-runner-pass-999',
      nowProvider: () => currentNow,
      pollTimeoutSec: 1,
      logger: {
        log: (m) => logs.push(String(m)),
        warn: (m) => warns.push(String(m)),
        error: () => {}
      }
    });

    const deadline = Date.now() + 5000;
    while (runner.configStore.state.telegramOffset < 502 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }

    await runner.stop();
    assert.equal(runner.configStore.state.telegramOffset, 502);
    assert.deepEqual(
      BOT_COMMANDS.map((c) => c.command),
      ['start', 'stop', 'settings', 'restart', 'update', 'lock']
    );
    assert.ok(mockTg.deleteMyCommandsCalls.length >= 2);
    assert.ok(
      mockTg.myCommandsCalls.some(
        (call) =>
          Array.isArray(call.commands) &&
          JSON.stringify(call.commands.map((c) => c.command)) ===
            JSON.stringify(['start', 'stop', 'settings', 'restart', 'update', 'lock'])
      )
    );
    assert.ok(warns.some((w) => /Too Many Requests: retry after 1.*Waiting 2s/i.test(w)));
    assert.ok(logs.some((l) => /Telegram connection restored/i.test(l)));
    assert.ok(mockTg.sentMessages.some((m) => /Session requires authentication/.test(m.text)));
    assert.ok(mockTg.sentMessages.some((m) => /Select a Workspace/.test(m.text)));
  });

  it('allows queuing messages when agent is currently running, commits previous turn without deploying, and executes queued message before Jenkins', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));

    const backofficeRepo = await createBareAndClonedRepo(
      tmpRoot,
      'payments_backoffice',
      'payments_backoffice'
    );
    const paymentsWs = controller.getWorkspace('payments');
    paymentsWs.repos.push({
      name: 'payments_backoffice',
      path: backofficeRepo.cloneDir,
      branch: 'master',
      deployEnabled: true,
      jenkinsJob: 'Prod/payments/payments.example.com-BACKOFFICE'
    });
    await configStore.saveConfig();

    let turn1Resolver;
    const turn1Promise = new Promise((resolve) => {
      turn1Resolver = resolve;
    });

    let turn1Started = false;
    let turn2Started = false;
    let turn2PromptReceived = '';

    nextAgentBehavior = async ({ prompt }) => {
      if (!turn1Started) {
        turn1Started = true;
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, 'src', 'turn1.js'),
          'export const t1 = 1;\n',
          'utf8'
        );
        await turn1Promise;
        return {
          conversationId: 'conv-queue-turn-1',
          response: 'Turn 1 finished successfully.'
        };
      } else {
        turn2Started = true;
        turn2PromptReceived = prompt;
        await fsp.writeFile(
          path.join(backofficeRepo.cloneDir, 'src', 'turn2.js'),
          'export const t2 = 2;\n',
          'utf8'
        );
        return {
          conversationId: 'conv-queue-turn-2',
          response: 'Turn 2 finished successfully.'
        };
      }
    };

    // 1) Start Turn 1
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Start turn 1'));

    // Wait until agent is in RUNNING_AGENT phase
    assert.equal(configStore.getWorkspaceState('payments').phase, 'RUNNING_AGENT');

    // 2) Send Turn 2 while agent is currently running
    mockTg.clearSent();
    const turn2UserMsg = makeUserMsg('Start turn 2 queued');
    await controller.handleUpdate(turn2UserMsg);

    // Verify "agent is currently running" message was sent and replies to user's message
    const runningMsg = mockTg.lastSent();
    assert.match(runningMsg.text, /Antigravity agent is currently running/);
    assert.equal(runningMsg.reply_to_message_id, turn2UserMsg.message.message_id);

    // Verify inline keyboard has only "Queue Message" (single button)
    const kb = runningMsg.reply_markup?.inline_keyboard?.[0] || [];
    assert.equal(kb.length, 1);
    assert.equal(kb[0].text, '📥 Queue Message');
    assert.match(kb[0].callback_data, /^agent:queue:payments:q_/);

    // 3) User clicks "Queue Message" button
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback(kb[0].callback_data, runningMsg.message_id));

    // Verify confirmation and message edit with "Remove from Queue" button
    assert.equal(configStore.getWorkspaceState('payments').messageQueue.length, 1);
    const queuedEdited = mockTg.lastSentOrEdited();
    assert.match(queuedEdited.text, /Message queued \(#1\)/);
    assert.match(queuedEdited.text, /Start turn 2 queued/);
    const queueRows = queuedEdited.reply_markup?.inline_keyboard || [];
    assert.equal(queueRows.length, 2);
    assert.equal(queueRows[0].length, 1);
    assert.equal(queueRows[0][0].text, '⚡ Auto Continue');
    assert.equal(queueRows[1].length, 1);
    assert.equal(queueRows[1][0].text, '🗑 Remove from Queue');
    assert.match(queueRows[1][0].callback_data, /^agent:dequeue:payments:q_/);

    // 4) Finish Turn 1
    mockTg.clearSent();
    turn1Resolver();
    await controller.waitForBackgroundTasks();

    // 5) User gets the standard commit & push or revert prompt
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    const commitPromptMsg = mockTg.lastSent();
    assert.match(commitPromptMsg.text, /Commit &amp; push these changes\?/);
    const commitButtons = commitPromptMsg.reply_markup?.inline_keyboard?.flat() || [];
    assert.ok(commitButtons.some((b) => b.callback_data === 'cmt:yes:payments'));
    assert.ok(commitButtons.some((b) => b.callback_data === 'cmt:no:payments'));

    // 6) User clicks Yes to commit -> commits changes, skips Jenkins deploy, and executes queued message
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments', commitPromptMsg.message_id));
    await controller.waitForBackgroundTasks();

    // Verify Turn 1 was committed to git
    const { stdout: logOut } = await runGit(coreRepo.cloneDir, ['log', '-2', '--pretty=%s']);
    assert.match(logOut, /Start turn 1/);

    // Verify commit confirmation and that Jenkins deploy was skipped for queued message in a single combined message
    assert.ok(
      mockTg.sentMessages.some((m) =>
        /Committed &(?:amp;)? pushed/i.test(m.text)
      )
    );
    const combinedWorkingMsg = mockTg.sentMessages.find((m) =>
      /Skipping Jenkins deploy for previous message/i.test(m.text)
    );
    assert.ok(combinedWorkingMsg, 'Expected single combined message with Skipping Jenkins deploy header');
    // Verify single combined message includes skipping notice, Antigravity working, and queue details
    assert.match(combinedWorkingMsg.text, /executing queued message \(#1\)/i);
    assert.match(combinedWorkingMsg.text, /Antigravity working…/i);
    assert.match(combinedWorkingMsg.text, /Queued Request \(#1\)<\/b>/i);
    assert.match(combinedWorkingMsg.text, /Start turn 2 queued/);
    // Verify anchored to original user request via reply_to_message_id
    assert.equal(combinedWorkingMsg.reply_to_message_id, turn2UserMsg.message.message_id);
    // Verify Stop Agent button is present on the combined message
    assert.ok(
      combinedWorkingMsg.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data === 'agent:stop:payments')
    );

    // 7) Verify Turn 2 started and ran before Jenkins
    assert.equal(turn2Started, true);
    assert.equal(turn2PromptReceived, 'Start turn 2 queued');

    // 8) Now Turn 2 finishes -> queue is empty -> prompts for commit choice for Turn 2 changes
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    const commit2PromptMsg = mockTg.lastSent();
    assert.match(commit2PromptMsg.text, /Changes made in Payments Platform/);

    // 9) User clicks Yes on Turn 2 commit -> queue is empty -> Jenkins prompt includes ALL jobs from all messages!
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments', commit2PromptMsg.message_id));
    await controller.waitForBackgroundTasks();

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');
    const jnkPromptMsg = mockTg.lastSent();
    assert.match(jnkPromptMsg.text, /Run (?:Staging )?Jenkins deploy\?/);
    // MUST contain BOTH jobs from Turn 1 (GATE) and Turn 2 (BACKOFFICE)!
    assert.match(jnkPromptMsg.text, /Prod\/payments\/payments\.example\.com-GATE/);
    assert.match(jnkPromptMsg.text, /Prod\/payments\/payments\.example\.com-BACKOFFICE/);
  });

  it('allows removing queued message from queue before processing starts, and disallows after processing starts', async () => {
    // 1) Select payments workspace and reset to IDLE
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.runningJenkins = null;
    st.activeTurn = null;
    st.messageQueue = [];
    st.accumulatedCommits = [];
    await configStore.saveState();

    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    let turn1Resolver;
    const turn1Promise = new Promise((resolve) => {
      turn1Resolver = resolve;
    });

    nextAgentBehavior = async () => {
      await turn1Promise;
      return {
        conversationId: 'conv-dequeue-test',
        response: 'Turn 1 finished.'
      };
    };

    // User sends prompt to start Turn 1
    const turn1Msg = makeUserMsg('Start turn 1');
    await controller.handleUpdate(turn1Msg);
    assert.equal(configStore.getWorkspaceState('payments').phase, 'RUNNING_AGENT');

    // User sends prompt while Turn 1 is running
    mockTg.clearSent();
    const queuedUserMsg = makeUserMsg('This should be queued and then removed');
    await controller.handleUpdate(queuedUserMsg);

    const runningNotice = mockTg.lastSent();
    assert.match(runningNotice.text, /Antigravity agent is currently running/);
    const queuePromptButtons = runningNotice.reply_markup?.inline_keyboard?.[0] || [];
    assert.equal(queuePromptButtons.length, 1, 'Must have only 1 button: Queue Message');
    assert.equal(queuePromptButtons[0].text, '📥 Queue Message');

    // Click Queue Message
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback(queuePromptButtons[0].callback_data, runningNotice.message_id));
    assert.equal(configStore.getWorkspaceState('payments').messageQueue.length, 1);

    const queuedMsg = mockTg.lastSentOrEdited();
    assert.match(queuedMsg.text, /Message queued \(#1\)/);
    const dequeueBtn = (queuedMsg.reply_markup?.inline_keyboard || [])
      .flat()
      .find((b) => String(b.callback_data || '').startsWith('agent:dequeue:payments:'));
    assert.ok(dequeueBtn, 'Must have Remove from Queue button');
    assert.equal(dequeueBtn.text, '🗑 Remove from Queue');
    assert.match(dequeueBtn.callback_data, /^agent:dequeue:payments:/);

    // Click Remove from Queue before Turn 1 finishes (processing not started)
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback(dequeueBtn.callback_data, queuedMsg.message_id));

    // Must be removed from queue!
    assert.equal(configStore.getWorkspaceState('payments').messageQueue.length, 0);
    const removedMsg = mockTg.lastSentOrEdited();
    assert.match(removedMsg.text, /Removed from queue for Payments/);
    assert.match(removedMsg.text, /This message was removed and will not be executed/);
    assert.deepEqual(removedMsg.reply_markup?.inline_keyboard, []);

    // Attempting to remove from queue again (or once already removed)
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback(dequeueBtn.callback_data, queuedMsg.message_id));
    const warningMsg = mockTg.lastSent();
    assert.match(warningMsg.text, /Cannot remove from queue/);

    // Finish Turn 1
    turn1Resolver();
    await controller.waitForBackgroundTasks();
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('shows waiting count in skipping notice and queued request header when multiple messages are queued (e.g. #1/2 waiting)', async () => {
    // 1) Select payments workspace and set IDLE
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.runningJenkins = null;
    st.messageQueue = [];

    let turn1Resolver;
    const turn1Promise = new Promise((resolve) => {
      turn1Resolver = resolve;
    });
    let turn1Started = false;
    let turn2Started = false;

    nextAgentBehavior = async ({ prompt }) => {
      if (!turn1Started) {
        turn1Started = true;
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, 'src', 'turn1_multi.js'),
          'export const m1 = 1;\n',
          'utf8'
        );
        await turn1Promise;
        return {
          conversationId: 'conv-multi-1',
          response: 'Turn 1 done'
        };
      } else {
        turn2Started = true;
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, 'src', 'turn2_multi.js'),
          'export const m2 = 2;\n',
          'utf8'
        );
        return {
          conversationId: 'conv-multi-2',
          response: 'Turn 2 done'
        };
      }
    };

    // Start Turn 1
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Start turn 1 multi'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'RUNNING_AGENT');

    // Queue Message #1
    mockTg.clearSent();
    const q1Msg = makeUserMsg('Queued request A');
    await controller.handleUpdate(q1Msg);
    const runningNotice1 = mockTg.lastSent();
    const kb1 = runningNotice1.reply_markup?.inline_keyboard?.[0] || [];
    assert.equal(kb1[0].text, '📥 Queue Message');
    await controller.handleUpdate(makeCallback(kb1[0].callback_data, runningNotice1.message_id));

    // Queue Message #2
    mockTg.clearSent();
    const q2Msg = makeUserMsg('Queued request B');
    await controller.handleUpdate(q2Msg);
    const runningNotice2 = mockTg.lastSent();
    const kb2 = runningNotice2.reply_markup?.inline_keyboard?.[0] || [];
    assert.equal(kb2[0].text, '📥 Queue Message');
    await controller.handleUpdate(makeCallback(kb2[0].callback_data, runningNotice2.message_id));

    // Queue Message #3
    mockTg.clearSent();
    const q3Msg = makeUserMsg('Queued request C');
    await controller.handleUpdate(q3Msg);
    const runningNotice3 = mockTg.lastSent();
    const kb3 = runningNotice3.reply_markup?.inline_keyboard?.[0] || [];
    assert.equal(kb3[0].text, '📥 Queue Message');
    await controller.handleUpdate(makeCallback(kb3[0].callback_data, runningNotice3.message_id));

    assert.equal(st.messageQueue.length, 3);
    assert.equal(st.messageQueue[0].queueNumber, 1);
    assert.equal(st.messageQueue[1].queueNumber, 2);
    assert.equal(st.messageQueue[2].queueNumber, 3);

    // Finish Turn 1
    mockTg.clearSent();
    turn1Resolver();
    await controller.waitForBackgroundTasks();

    // Verify commit prompt appeared
    assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');
    const commitPromptMsg = mockTg.lastSent();
    assert.match(commitPromptMsg.text, /Changes made in Payments Platform/);

    // Click Yes to commit -> skips Jenkins deploy and executes queued message #1 while 2 remain waiting!
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments', commitPromptMsg.message_id));
    await controller.waitForBackgroundTasks();

    const combinedWorkingMsg = mockTg.sentMessages.find((m) =>
      /Skipping Jenkins deploy for previous message/i.test(m.text)
    );
    assert.ok(combinedWorkingMsg, 'Expected single combined message with Skipping Jenkins deploy header');

    // Verify reason header contains (#1/2 waiting)
    assert.match(combinedWorkingMsg.text, /executing queued message \(#1\/2 waiting\) next…/i);
    // Verify Queued Request header contains (#1/2 waiting)
    assert.match(combinedWorkingMsg.text, /Queued Request \(#1\/2 waiting\)<\/b>/i);
    assert.match(combinedWorkingMsg.text, /Queued request A/);

    // Remaining in queue: 2 messages (#2 and #3)
    assert.equal(st.messageQueue.length, 2);

    // Clean up payments workspace state for subsequent tests
    st.phase = 'IDLE';
    st.messageQueue = [];
    st.activeTurn = null;
    st.runningJenkins = null;
    await configStore.saveState();
  });

  it('clears inline buttons on both original prompt message and subsequent gate notice messages when user confirms', async () => {
    // 1) Select payments workspace
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    // 2) Set phase to AWAITING_OK_OR_REVERT and send initial "Is it okay?" prompt
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'AWAITING_OK_OR_REVERT';
    await configStore.saveState();

    const originalPrompt = await controller.sendIsItOkayPrompt(CHAT_ID, ws, 'Deploy completed');
    assert.ok(originalPrompt?.message_id);
    const originalMsgId = originalPrompt.message_id;

    // 3) User sends a message while in AWAITING_OK_OR_REVERT -> triggers sendCurrentWorkspaceGatePrompt
    mockTg.clearedMarkupMessages.length = 0;
    await controller.handleUpdate(makeUserMsg('what is the status now?'));

    const gateNoticeMsg = mockTg.lastSent();
    assert.ok(gateNoticeMsg?.message_id);
    const gateMsgId = gateNoticeMsg.message_id;
    assert.notEqual(gateMsgId, originalMsgId);
    assert.match(gateNoticeMsg.text, /Is it okay\?/);

    // When gate notice was sent, originalMsgId's buttons were cleared
    assert.ok(
      mockTg.clearedMarkupMessages.some((p) => p.message_id === originalMsgId),
      'Original prompt message buttons should be cleared when gate notice is sent'
    );

    // 4) User clicks [✅ Yes (Confirm)] on the earlier original prompt message
    mockTg.clearedMarkupMessages.length = 0;
    await controller.handleUpdate(makeCallback('ok:yes:payments', originalMsgId));

    // 5) Verify buttons on BOTH messages are cleared!
    const clearedIds = mockTg.clearedMarkupMessages.map((p) => p.message_id);
    assert.ok(
      clearedIds.includes(originalMsgId),
      `Original message (${originalMsgId}) buttons must be cleared on confirm`
    );
    assert.ok(
      clearedIds.includes(gateMsgId),
      `Gate notice message (${gateMsgId}) buttons must also be cleared on confirm`
    );

    // Verify workspace returned to IDLE
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('does not treat recovered transient errors as agent failures when assistant response is provided, preserving edits and prompting for commit', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    nextAgentBehavior = async () => {
      // Modify a file in the workspace repo
      const targetFile = path.join(coreRepo.cloneDir, 'recovered_feature.js');
      await fsp.writeFile(targetFile, 'export const feature = true;\n', 'utf8');

      return {
        conversationId: 'conv-recovered-status',
        response: 'All 4 requested changes have been implemented across the project:\n\n### 1. Updated files'
      };
    };

    // User sends prompt
    await controller.handleUpdate(makeUserMsg('Implement feature'));
    await controller.waitForBackgroundTasks();

    // Verify response sent as normal agent response (NOT ❌ Agent stopped/failed)
    assert.ok(
      mockTg.sentMessages.some((m) =>
        /Agent Response<\/b>[\s\S]*All 4 requested changes have been implemented/.test(m.text)
      ),
      'Normal agent response must be sent'
    );
    assert.ok(
      !mockTg.sentMessages.some((m) => /Agent (?:stopped\/)?failed/i.test(m.text)),
      'Must not send Agent failed message'
    );

    // Verify workspace entered AWAITING_COMMIT_CHOICE with commit prompt for the modified file
    const st = configStore.getWorkspaceState('payments');
    assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');
    const commitMsg = mockTg.lastSent();
    assert.match(commitMsg.text, /Commit &amp; push these changes\?/);
    assert.match(commitMsg.text, /recovered_feature\.js/);

    // Discard uncommitted changes to reset phase to IDLE
    await controller.handleUpdate(makeCallback('cmt:no:payments', commitMsg.message_id));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('counts timeout as success when execution reaches timeout limit, preserving edits and prompting for commit', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    nextAgentBehavior = async () => {
      // Modify a file in the workspace repo
      const targetFile = path.join(coreRepo.cloneDir, 'timeout_feature.js');
      await fsp.writeFile(targetFile, 'export const timeoutWorkDone = true;\n', 'utf8');

      throw new Error(
        'Agent finished with status ERROR: [agy] print timeout after 5m0s with turn in progress; returning partial output\nerror: print timeout after 5m0s\nAGY_ERROR: {"status":"DEADLINE_EXCEEDED","reason":"print_timeout"}'
      );
    };

    await controller.handleUpdate(makeUserMsg('Run long-running task'));
    await controller.waitForBackgroundTasks();

    // Must be treated as success (NOT ❌ Agent stopped/failed)
    assert.ok(
      !mockTg.sentMessages.some((m) => /❌.*Agent (?:stopped\/)?failed/i.test(m.text)),
      'Timeout must not send failure error message'
    );
    assert.ok(
      mockTg.sentMessages.some((m) => /Agent Response<\/b>/i.test(m.text)),
      'Must send normal agent response on timeout'
    );

    // Workspace must enter AWAITING_COMMIT_CHOICE for the modified file
    const st = configStore.getWorkspaceState('payments');
    assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');
    const commitMsg = mockTg.lastSent();
    assert.match(commitMsg.text, /Commit &amp; push these changes\?/);
    assert.match(commitMsg.text, /timeout_feature\.js/);

    // Reset workspace to IDLE
    await controller.handleUpdate(makeCallback('cmt:no:payments', commitMsg.message_id));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('preserves code edits when a fatal agent error occurs instead of silently discarding them', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    nextAgentBehavior = async () => {
      // Create a file before throwing a fatal error
      const targetFile = path.join(coreRepo.cloneDir, 'partial_work.js');
      await fsp.writeFile(targetFile, 'export const partial = true;\n', 'utf8');

      throw new Error('Process killed unexpectedly');
    };

    await controller.handleUpdate(makeUserMsg('Do some partial work'));
    await controller.waitForBackgroundTasks();

    // Notice that edits were preserved instead of being wiped
    assert.ok(
      mockTg.sentMessages.some((m) =>
        /Code edits were made before stopping and have been preserved/i.test(m.text)
      )
    );
    const st = configStore.getWorkspaceState('payments');
    assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');
    const commitMsg = mockTg.lastSent();
    assert.match(commitMsg.text, /Commit &amp; push these changes\?/);
    assert.match(commitMsg.text, /partial_work\.js/);

    // Verify the file still exists on disk and was not discarded!
    assert.equal(fs.existsSync(path.join(coreRepo.cloneDir, 'partial_work.js')), true);

    // Clean up
    await controller.handleUpdate(makeCallback('cmt:no:payments', commitMsg.message_id));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('allows queuing messages when Jenkins is running and triggers agent in parallel with Jenkins deployment', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    // 1) Set phase to RUNNING_JENKINS with mock Jenkins running in background
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'RUNNING_JENKINS';
    st.runningJenkins = {
      type: 'staging',
      phase: 'RUNNING_JENKINS',
      deployTargets: [{ jenkinsJob: 'Prod/payments/payments.example.com-GATE', branch: 'master' }],
      isAfterRevert: false,
      progressMsgId: 9999,
      chatId: CHAT_ID,
      startedAt: new Date().toISOString()
    };
    st.activeTurn = {
      id: 'turn-deploying-1',
      createdAt: new Date().toISOString(),
      prompt: 'Earlier turn deployed on Jenkins',
      commits: []
    };
    await configStore.saveState();

    let parallelAgentStarted = false;
    let parallelPromptReceived = '';
    nextAgentBehavior = async ({ prompt }) => {
      parallelAgentStarted = true;
      parallelPromptReceived = prompt;
      const targetFile = path.join(coreRepo.cloneDir, 'parallel_feature.js');
      await fsp.writeFile(targetFile, 'export const parallel = true;\n', 'utf8');
      return {
        conversationId: 'conv-parallel-jenkins',
        response: 'Parallel feature implemented successfully.'
      };
    };

    // 2) User sends a message while Jenkins is running
    const userMsg = makeUserMsg('In dashboard overview disabled projects put as last services');
    await controller.handleUpdate(userMsg);

    // Verify Jenkins running notification with "✅ Yes, Start" button
    const queuePromptMsg = mockTg.lastSent();
    assert.match(queuePromptMsg.text, /Jenkins deployment is currently running/);
    assert.match(queuePromptMsg.text, /Start this message with AI in parallel with Jenkins\?/);
    assert.equal(queuePromptMsg.reply_to_message_id, userMsg.message.message_id);
    const queueBtn = queuePromptMsg.reply_markup?.inline_keyboard?.flat()?.find((b) => b.text.includes('Yes, Start'));
    assert.ok(queueBtn, 'Must provide [ ✅ Yes, Start ] button when Jenkins is running');
    assert.equal(queueBtn.text, '✅ Yes, Start');

    // 3) User clicks "✅ Yes, Start" (starts immediately in parallel with Jenkins)
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeCallback(queueBtn.callback_data, queuePromptMsg.message_id));
    await controller.waitForBackgroundTasks();

    // Must remove the clicked Queue Message prompt and send a SINGLE combined message (no duplicate working card!)
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === queuePromptMsg.message_id),
      'Must delete Queue Message prompt when starting immediately in parallel'
    );
    const parallelWorkingMsgs = mockTg.sentMessages.filter((m) =>
      /Antigravity working…/.test(m.text)
    );
    assert.equal(parallelWorkingMsgs.length, 1, 'Must send exactly one combined working message');
    assert.match(parallelWorkingMsgs[0].text, /Triggered Antigravity agent in parallel with Jenkins deployment/);
    assert.match(parallelWorkingMsgs[0].text, /Queued Request \(#1\)/);
    assert.equal(parallelWorkingMsgs[0].reply_to_message_id, userMsg.message.message_id);
    assert.ok(
      !mockTg.editedMessages.some((e) => /Message queued \(#1\)/.test(e.text)),
      'Must NOT leave a separate "Message queued (#1)" message in chat'
    );

    // Verify the parallel agent executed and prompt was received!
    assert.equal(parallelAgentStarted, true);
    assert.match(parallelPromptReceived, /In dashboard overview disabled projects/);

    // Verify agent response was sent and commit choice prompt is presented
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    const commitMsg = mockTg.lastSent();
    assert.match(commitMsg.text, /Commit &amp; push these changes\?/);
    assert.match(commitMsg.text, /parallel_feature\.js/);

    // 4) Simulate Jenkins completion while parallel agent finishes
    st.runningJenkins = null;
    await configStore.saveState();

    // Clean up
    await controller.handleUpdate(makeCallback('cmt:no:payments', commitMsg.message_id));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('allows queuing messages when awaiting commit choice and executes queued message once choice is made', async () => {
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');
    st.runningJenkins = null;
    st.phase = 'AWAITING_COMMIT_CHOICE';
    st.activeTurn = {
      id: 'turn-commit-choice',
      createdAt: new Date().toISOString(),
      prompt: 'Previous turn prompt',
      commits: []
    };
    st.pendingDeltas = [{ repoName: 'payments_gate', branch: 'master', changedFiles: ['src/app.js'] }];
    await configStore.saveState();

    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    mockTg.clearSent();

    let queuedTurnExecuted = false;
    nextAgentBehavior = async () => {
      queuedTurnExecuted = true;
      return {
        conversationId: 'conv-queued-after-commit',
        response: 'Queued turn executed.'
      };
    };

    // User sends message while awaiting commit choice
    const userMsg = makeUserMsg('Follow-up task while reviewing diff');
    await controller.handleUpdate(userMsg);

    const queuePromptMsg = mockTg.sentMessages.find((m) =>
      m.reply_markup?.inline_keyboard?.flat()?.some((b) => b.text.includes('Queue Message'))
    );
    assert.ok(queuePromptMsg, 'Must provide Queue Message button in AWAITING_COMMIT_CHOICE');
    const queueBtn = queuePromptMsg.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Queue Message'));

    // User clicks Queue Message
    await controller.handleUpdate(makeCallback(queueBtn.callback_data, queuePromptMsg.message_id));
    assert.equal(configStore.getWorkspaceState('payments').messageQueue.length, 1);

    // User discards current commit choice -> queued message should run next!
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:no:payments'));
    await controller.waitForBackgroundTasks();

    assert.equal(queuedTurnExecuted, true);
    assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
  });

  it('replies to user request and includes active request reference when agent is running', async () => {
    let agentTurnDeferred;
    nextAgentBehavior = async () => {
      await new Promise((resolve) => {
        agentTurnDeferred = resolve;
      });
      return {
        conversationId: 'conv-reply-ref',
        response: 'Done with active request.'
      };
    };

    // User sends a request
    const userMsg = makeUserMsg('Refactor auth session handling and token validation');
    const userMessageId = userMsg.message.message_id;
    await controller.handleUpdate(userMsg);

    // Let the initial startAgentTurn execute up to agent execution
    await new Promise((r) => setTimeout(r, 100));

    const st = configStore.getWorkspaceState('payments');
    assert.equal(st.phase, 'RUNNING_AGENT');
    assert.equal(st.activeTurn.userMessageId, userMessageId);
    assert.ok(st.activeTurn.statusMessageId, 'Must store statusMessageId on activeTurn');
    assert.ok(
      controller
        .buildWorkspaceMenuKeyboard(USER_ID)
        .flat()
        .some(
          (b) => b.text.startsWith('🟠 Payments Platform') && b.callback_data === 'ide:sel:payments'
        ),
      'Expected running workspace button to display orange dot 🟠'
    );

    // 1) Test sending gate prompt while agent is running (e.g. switching back or querying status)
    mockTg.clearSent();
    const ws = controller.getWorkspace('payments');
    await controller.sendCurrentWorkspaceGatePrompt(CHAT_ID, ws);

    const gateMsg = mockTg.lastSent();
    assert.ok(gateMsg, 'Gate message must be sent');
    assert.match(gateMsg.text, /⏳ Antigravity agent is currently running in <b>/);
    assert.match(gateMsg.text, /💬 <b>Active Request<\/b>/);
    assert.match(gateMsg.text, /Refactor auth session handling and token validation/);
    assert.equal(gateMsg.reply_to_message_id, userMessageId);

    // 1b) Test switching to workspace while agent is running -> Antigravity running notice comes BEFORE "Resuming pending step:"
    mockTg.clearSent();
    await controller.sendCurrentWorkspaceGatePrompt(
      CHAT_ID,
      ws,
      `🗂 <b>Switched to Workspace</b>\n\n<b>${ws.label || ws.id}</b>\n\nResuming pending step:`
    );
    const switchedMsg = mockTg.lastSent();
    assert.ok(switchedMsg, 'Switched message must be sent');
    assert.match(
      switchedMsg.text,
      /Switched to Workspace<\/b>[\s\S]*⏳ Antigravity agent is currently running\.\.\.[\s\S]*Resuming pending step:[\s\S]*Active Request<\/b>/
    );
    assert.equal(switchedMsg.reply_to_message_id, userMessageId);

    // 2) User sends a new message while agent is running -> prompt to queue should quote the new message
    mockTg.clearSent();
    const secondUserMsg = makeUserMsg('Add tests for token expiry');
    await controller.handleUpdate(secondUserMsg);

    const queuePrompt = mockTg.lastSent();
    assert.ok(queuePrompt, 'Queue prompt must be sent');
    assert.match(queuePrompt.text, /💬 <b>Active Request<\/b>/);
    assert.match(queuePrompt.text, /Refactor auth session handling and token validation/);
    assert.equal(queuePrompt.reply_to_message_id, secondUserMsg.message.message_id);

    // Resolve active turn
    agentTurnDeferred();
    await controller.waitForBackgroundTasks();
    assert.equal(st.phase, 'IDLE');
  });

  it('streams tool inputs, command outputs, engine logs, and agent responses to live agent logs', async () => {
    const loggedLines = [];
    controller.logger = {
      log: (msg) => loggedLines.push(msg)
    };

    nextAgentBehavior = async (opts) => {
      // 1. Engine startup / raw log
      opts.onLog?.('Engine initialized (58 tools available)');

      // 2. Thinking
      opts.onStepEvent?.({
        stepType: 'model_call',
        state: 'RUNNING',
        thinking: 'Investigating auth configuration in package.json'
      });

      // 3. Tool Active with tool arguments
      opts.onStepEvent?.({
        stepType: 'tool',
        toolName: 'run_command',
        state: 'ACTIVE',
        toolArgs: { CommandLine: 'npm test -- --grep "session"' }
      });

      // 4. Tool Done with tool output
      opts.onStepEvent?.({
        stepType: 'tool',
        toolName: 'run_command',
        state: 'DONE',
        toolArgs: { CommandLine: 'npm test -- --grep "session"' },
        toolOutput: 'PASS src/session.test.js\n  ✓ validates session token (42ms)\n  ✓ refreshes expired token (15ms)'
      });

      // 5. File read tool
      opts.onStepEvent?.({
        stepType: 'tool',
        toolName: 'read_file',
        state: 'ACTIVE',
        toolArgs: { Path: 'src/session.js' }
      });
      opts.onStepEvent?.({
        stepType: 'tool',
        toolName: 'read_file',
        state: 'DONE',
        toolOutput: 'export function validate() { return true; }'
      });

      // 6. Streaming agent response
      opts.onTextDelta?.('Checked session tests. All 2 tests passed.');

      return {
        conversationId: 'conv-live-logs',
        response: 'Checked session tests. All 2 tests passed.'
      };
    };

    await controller.handleUpdate(makeUserMsg('Verify session tests in Payments'));
    await controller.waitForBackgroundTasks();

    assert.ok(loggedLines.some((l) => l.includes('[agent] Engine initialized (58 tools available) [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] 🧠 Investigating auth configuration in package.json [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] Tool execution: run_command (ACTIVE) [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] $ npm test -- --grep "session" [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] PASS src/session.test.js [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent]   ✓ validates session token (42ms) [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] Tool execution: run_command (DONE) [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] Tool execution: read_file (ACTIVE) [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] [read] src/session.js [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] export function validate() { return true; } [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] Tool execution: read_file (DONE) [ws:Payments Platform]')));
    assert.ok(loggedLines.some((l) => l.includes('[agent] Checked session tests. All 2 tests passed. [ws:Payments Platform]')));
  });

  it('triggers multiple Jenkins jobs in parallel when running all workspace jobs', async () => {
    nextAgentBehavior = async () => {
      await fsp.writeFile(path.join(coreRepo.workRoot, 'payments_gate', 'parallel_test.txt'), 'parallel deploy test\n');
      return {
        conversationId: 'conv-parallel-jobs',
        response: 'Implemented parallel jobs change'
      };
    };

    mockJenkins.triggeredBuilds.length = 0;
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Change for parallel jobs deploy'));
    await controller.waitForBackgroundTasks();

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');

    mockJenkins.triggeredBuilds.length = 0;
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('jnk:all:payments'));
    await controller.waitForBackgroundTasks();

    assert.equal(mockJenkins.triggeredBuilds.length, 2);
    const triggeredNames = mockJenkins.triggeredBuilds.map((b) => b.jobName);
    assert.ok(triggeredNames.includes('Prod/payments/payments.example.com-GATE'));
    assert.ok(triggeredNames.includes('Prod/payments/payments.example.com-BACKOFFICE'));

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');
    assert.ok(
      mockTg.editedMessages.some((m) => /Triggered 2 Jenkins deploys in parallel/.test(m.text))
    );
    assert.ok(mockTg.sentMessages.some((m) => /Jenkins Deploy Succeeded!/.test(m.text)));
  });

  it('executes repository staging and production CLI commands inside repository folder', async () => {
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.messageQueue = [];
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.runningJenkins = null;
    await configStore.saveState();

    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    assert.ok(ws);
    const gateRepo = ws.repos.find((r) => r.name === 'payments_gate');
    assert.ok(gateRepo);

    const stagingMarker = path.join(gateRepo.path, 'staging_cli_ran.marker');
    const prodMarker = path.join(gateRepo.path, 'prod_cli_ran.marker');

    await fsp.rm(stagingMarker, { force: true });
    await fsp.rm(prodMarker, { force: true });

    gateRepo.stagingCommand = `echo "staging: $(pwd)" > "${stagingMarker}"`;
    gateRepo.prodCommand = `echo "prod: $(pwd)" > "${prodMarker}"`;

    const prevEnvMode = ws.environmentMode;
    const prevProdUrl = ws.prodLiveUrl;
    const prevProdJobs = ws.prodJenkinsJobs;

    try {
      // Verify Workspace Selected card shows Staging URL block before Production URL block with CLI commands last in each
    ws.environmentMode = 'multi';
    ws.prodLiveUrl = 'https://payments-prod.example.com';
    ws.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    assert.match(
      mockTg.lastSent().text,
      /🌐 Staging URL:\n - https:\/\/payments\.example\.com\n🚀 Staging \(\d+\): <code>[^<]+<\/code>\n⚙️ CLI Commands \(1\):\n - <b>payments_gate<\/b>: <code>echo "staging:[\s\S]*?<\/code>\n\n🌐 Production URL:\n - https:\/\/payments-prod\.example\.com\n🏁 Prod \(1\): <code>[^<]+<\/code>\n⚙️ CLI Commands \(1\):\n - <b>payments_gate<\/b>: <code>echo "prod:[\s\S]*?<\/code>/
    );
    ws.environmentMode = 'single';

    // Also verify single-environment mode places stagingCommand at the end of the Live block (ignoring leftover prod fields)
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    assert.match(
      mockTg.lastSent().text,
      /🌐 Live:\n - https:\/\/payments\.example\.com\n🚀 Jenkins \(\d+\): <code>[^<]+<\/code>\n⚙️ CLI Commands \(1\):\n - <b>payments_gate<\/b>: <code>echo "staging:[\s\S]*?<\/code>/
    );
    assert.doesNotMatch(mockTg.lastSent().text, /Staging URL:|Production URL:|🏁 Prod/);

    // Switch back to multi mode for end-to-end Staging -> Production CLI deploy flow
    ws.environmentMode = 'multi';
    ws.prodLiveUrl = 'https://payments-prod.example.com';
    ws.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];

    nextAgentBehavior = async () => {
      await fsp.writeFile(path.join(gateRepo.path, 'code_cli_test.txt'), 'cli command test\n');
      return {
        conversationId: 'conv-cli-commands',
        response: 'Added CLI test change'
      };
    };

    mockJenkins.triggeredBuilds.length = 0;
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Change for repo CLI commands test'));
    await controller.waitForBackgroundTasks();

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');
    assert.match(
      mockTg.lastSent().text,
      /⚙️ <b>CLI Commands<\/b>\n - <b>payments_gate<\/b>: <code>echo "staging:/
    );

    mockJenkins.triggeredBuilds.length = 0;
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();

    // Staging command should have executed inside repo folder
    const stagingContent = await fsp.readFile(stagingMarker, 'utf8');
    assert.ok(stagingContent.includes(gateRepo.path));
    assert.ok(mockTg.sentMessages.some((m) => /CLI Commands<\/b>/.test(m.text)));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

    // Trigger Production deploy
    mockJenkins.triggeredBuilds.length = 0;
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('ok:prod:payments'));
    await controller.waitForBackgroundTasks();

      // Production command should have executed inside repo folder
      const prodContent = await fsp.readFile(prodMarker, 'utf8');
      assert.ok(prodContent.includes(gateRepo.path));
      assert.ok(
        mockTg.sentMessages.some((m) =>
          /Production (CLI command finished|.*Deploy Succeeded)!/i.test(m.text)
        )
      );
      assert.ok(mockTg.sentMessages.some((m) => /CLI Commands<\/b>/.test(m.text)));
    } finally {
      // Cleanup markers, commands, and restore multi-env config fields
      ws.environmentMode = prevEnvMode;
      ws.prodLiveUrl = prevProdUrl;
      ws.prodJenkinsJobs = prevProdJobs;
      await fsp.rm(stagingMarker, { force: true });
      await fsp.rm(prodMarker, { force: true });
      gateRepo.stagingCommand = '';
      gateRepo.prodCommand = '';
    }
  });

  it('executes CLI commands from a noOrigin repo with no Jenkins jobs strictly BEFORE workspace Jenkins jobs in both Staging and Production', async () => {
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.messageQueue = [];
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.runningJenkins = null;
    await configStore.saveState();

    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    const backofficeRepo = ws.repos.find((r) => r.name === 'payments_backoffice');
    const gateRepo = ws.repos.find((r) => r.name === 'payments_gate');
    assert.ok(backofficeRepo && gateRepo);

    const prevEnvMode = ws.environmentMode;
    const prevWsJobs = [...(ws.jenkinsJobs || [])];
    const prevProdJobs = ws.prodJenkinsJobs;
    const prevGateProdJob = gateRepo.prodJenkinsJob;
    const prevBoJob = backofficeRepo.jenkinsJob;
    const prevBoJobs = backofficeRepo.jenkinsJobs;
    const prevBoProdJob = backofficeRepo.prodJenkinsJob;
    const prevBoNoOrigin = backofficeRepo.noOrigin;
    const prevBoDeploy = backofficeRepo.deployEnabled;

    const markerDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-cli-order-'));
    const stgSyncFile = path.join(markerDir, 'synced_staging_env.marker');
    const prodSyncFile = path.join(markerDir, 'synced_prod_env.marker');

    // Configure backofficeRepo to mimic the `jenkins` config repo:
    // noOrigin: true, NO Jenkins jobs mapped, but HAS staging & prod CLI commands
    ws.environmentMode = 'multi';
    ws.jenkinsJobs = ['Prod/payments/payments.example.com-GATE'];
    ws.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];
    gateRepo.prodJenkinsJob = 'HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE';
    backofficeRepo.noOrigin = true;
    backofficeRepo.jenkinsJob = '';
    backofficeRepo.jenkinsJobs = [];
    backofficeRepo.prodJenkinsJob = '';
    backofficeRepo.deployEnabled = true;
    backofficeRepo.stagingCommand = `printf "SYNC_STG_LINE_1\\nSYNC_STG_LINE_2 <ok>\\n" && echo "stg-env-ready" > "${stgSyncFile}"`;
    backofficeRepo.prodCommand = `printf "SYNC_PROD_LINE_1\\nSYNC_PROD_LINE_2 <done>\\n" && echo "prod-env-ready" > "${prodSyncFile}"`;
    await configStore.saveConfig();

    const markerStateWhenJenkinsTriggered = [];
    mockJenkins.setOnBuildTriggered((rec) => {
      markerStateWhenJenkinsTriggered.push({
        jobName: rec.jobName,
        stgSyncedBeforeBuild: fs.existsSync(stgSyncFile),
        prodSyncedBeforeBuild: fs.existsSync(prodSyncFile)
      });
    });

    try {
      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      await controller.handleUpdate(makeCallback('chat:new:payments'));

      // 1) Modify ONLY the noOrigin CLI-only repo -> must offer CLI command AND Cmd + workspace Jenkins jobs
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(backofficeRepo.path, 'ai_portfolio.env'), 'PORT=8080\n');
        return { conversationId: 'conv-noorigin-cli-before-jnk', response: 'Updated .env in local config repo' };
      };

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Update .env in config repo'));
      await controller.waitForBackgroundTasks();

      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));

      // Must NOT say "No Jenkins job is mapped" — must prompt to run staging command (with option to also run workspace Jenkins jobs!)
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');
      const jnkPrompt = mockTg.lastSent();
      assert.match(jnkPrompt.text, /Run CLI command\?/);
      const jnkCbs = jnkPrompt.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
      assert.ok(jnkCbs.includes('jnk:yes:payments'));
      assert.ok(jnkCbs.includes('jnk:all:payments'), 'Expected option to run CLI command + all workspace Jenkins jobs');

      // Click `jnk:all:payments` -> must show separate CLI Commands message (executing -> result) BEFORE separate Jenkins message triggers!
      mockJenkins.triggeredBuilds.length = 0;
      markerStateWhenJenkinsTriggered.length = 0;
      mockTg.clearSent();
      mockTg.editedMessages.length = 0;
      await controller.handleUpdate(makeCallback('jnk:all:payments'));
      await controller.waitForBackgroundTasks();

      assert.equal(markerStateWhenJenkinsTriggered.length, 1);
      assert.equal(
        markerStateWhenJenkinsTriggered[0].stgSyncedBeforeBuild,
        true,
        'Staging CLI command must finish BEFORE Staging Jenkins job is triggered'
      );
      const stgCliStartMsg = [...mockTg.sentMessages, ...mockTg.editedMessages].find(
        (m) => /⚙️ <b>CLI Commands<\/b>/.test(m.text) && /payments_backoffice/.test(m.text) && /⏳ Executing…/.test(m.text)
      );
      assert.ok(stgCliStartMsg, 'Staging CLI commands must start in a dedicated CLI Commands message');
      const stgCliResultEdit = mockTg.editedMessages.find(
        (m) =>
          m.message_id === stgCliStartMsg.message_id &&
          /⚙️ <b>CLI Commands<\/b>/.test(m.text) &&
          /✅ Done/.test(m.text) &&
          /SYNC_STG_LINE_1\nSYNC_STG_LINE_2 &lt;ok&gt;/.test(m.text)
      );
      assert.ok(stgCliResultEdit, 'CLI Commands message must update in-place with ✅ Done and execution result');
      const stgJenkinsMsg = mockTg.sentMessages.find(
        (m) => /🚀 <b>Triggered Jenkins deploy…<\/b>/.test(m.text)
      );
      assert.ok(stgJenkinsMsg, 'Jenkins deploy must be sent as a separate message after CLI Commands');
      assert.notEqual(
        stgJenkinsMsg.message_id,
        stgCliStartMsg.message_id,
        'CLI Commands and Jenkins progress must use separate message IDs'
      );
      assert.ok(
        [...mockTg.sentMessages, ...mockTg.editedMessages].every(
          (m) => !/🚀 <b>Jenkins running…<\/b>[\s\S]*CLI Commands \(\d+\): ✅/.test(m.text)
        ),
        'Jenkins running message must NOT embed inline CLI Commands summary line'
      );
      assert.match(
        mockTg.lastSent().text,
        /<pre><code>SYNC_STG_LINE_1\nSYNC_STG_LINE_2 &lt;ok&gt;<\/code><\/pre>/,
        'Staging deploy completion message must include full CLI command output in a code block'
      );
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

      // Click `ok:prod:payments` -> separate CLI Commands message must complete BEFORE separate Production Jenkins message triggers!
      mockJenkins.triggeredBuilds.length = 0;
      markerStateWhenJenkinsTriggered.length = 0;
      mockTg.clearSent();
      mockTg.editedMessages.length = 0;
      await controller.handleUpdate(makeCallback('ok:prod:payments'));
      await controller.waitForBackgroundTasks();

      assert.equal(markerStateWhenJenkinsTriggered.length, 1);
      assert.equal(
        markerStateWhenJenkinsTriggered[0].jobName,
        'HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'
      );
      assert.equal(
        markerStateWhenJenkinsTriggered[0].prodSyncedBeforeBuild,
        true,
        'Production CLI command must finish BEFORE Production Jenkins job is triggered'
      );
      const prodCliStartMsg = mockTg.sentMessages.find(
        (m) => /⚙️ <b>CLI Commands<\/b>/.test(m.text) && /payments_backoffice/.test(m.text) && /⏳ Executing…/.test(m.text)
      );
      assert.ok(prodCliStartMsg, 'Prod CLI commands must start in a dedicated CLI Commands message');
      const prodCliResultEdit = mockTg.editedMessages.find(
        (m) =>
          m.message_id === prodCliStartMsg.message_id &&
          /✅ Done/.test(m.text) &&
          /SYNC_PROD_LINE_1\nSYNC_PROD_LINE_2 &lt;done&gt;/.test(m.text)
      );
      assert.ok(prodCliResultEdit, 'Prod CLI Commands message must update in-place with ✅ Done and execution result');
      const prodJenkinsMsg = mockTg.sentMessages.find(
        (m) => /🚀 <b>Triggered Production Jenkins deploy…<\/b>/.test(m.text)
      );
      assert.ok(prodJenkinsMsg, 'Production Jenkins deploy must be sent as a separate message after CLI Commands');
      assert.notEqual(prodJenkinsMsg.message_id, prodCliStartMsg.message_id);
      assert.match(
        mockTg.lastSent().text,
        /<pre><code>SYNC_PROD_LINE_1\nSYNC_PROD_LINE_2 &lt;done&gt;<\/code><\/pre>/,
        'Production deploy completion message must include full CLI command output in a code block'
      );
      assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
    } finally {
      mockJenkins.setOnBuildTriggered(null);
      ws.environmentMode = prevEnvMode;
      ws.jenkinsJobs = prevWsJobs;
      ws.prodJenkinsJobs = prevProdJobs;
      gateRepo.prodJenkinsJob = prevGateProdJob;
      backofficeRepo.jenkinsJob = prevBoJob;
      backofficeRepo.jenkinsJobs = prevBoJobs;
      backofficeRepo.prodJenkinsJob = prevBoProdJob;
      backofficeRepo.noOrigin = prevBoNoOrigin;
      backofficeRepo.deployEnabled = prevBoDeploy;
      backofficeRepo.stagingCommand = '';
      backofficeRepo.prodCommand = '';
      st.phase = 'IDLE';
      st.activeTurn = null;
      st.accumulatedCommits = [];
      st.runningJenkins = null;
      await configStore.saveConfig();
      await configStore.saveState();
      await fsp.rm(markerDir, { recursive: true, force: true });
    }
  });

  it('names local repository command execution without calling it Jenkins and runs in the repository root folder', async () => {
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.messageQueue = [];
    st.activeTurn = null;
    st.accumulatedCommits = [];
    st.runningJenkins = null;
    await configStore.saveState();

    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    const jenkinsLocalRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-local-jenkins-repo-'));
    const realJenkinsRoot = await fsp.realpath(jenkinsLocalRoot);
    await runGit(realJenkinsRoot, ['init', '-b', 'master']);
    await runGit(realJenkinsRoot, ['config', 'user.name', 'Test']);
    await runGit(realJenkinsRoot, ['config', 'user.email', 'test@example.com']);
    const nestedDir = path.join(realJenkinsRoot, 'application-configuration', 'HS2');
    await fsp.mkdir(nestedDir, { recursive: true });
    await fsp.writeFile(path.join(realJenkinsRoot, 'deploy.sh'), '#!/usr/bin/env bash\npwd\n', { mode: 0o755 });
    await fsp.writeFile(path.join(nestedDir, 'app.env'), 'A=1\n');
    await runGit(realJenkinsRoot, ['add', '.']);
    await runGit(realJenkinsRoot, ['commit', '-m', 'init local jenkins repo']);

    const localJenkinsRepo = {
      name: 'jenkins',
      path: realJenkinsRoot,
      branch: 'master',
      noOrigin: true,
      deployEnabled: true,
      jenkinsJob: '',
      jenkinsJobs: [],
      prodJenkinsJob: '',
      stagingCommand: 'bash deploy.sh',
      prodCommand: ''
    };
    ws.repos.push(localJenkinsRepo);
    await configStore.saveConfig();

    try {
      // Verify resolveRepoRootPath resolves subfolder back to repository root folder
      const resolvedFromSubdir = await controller.resolveRepoRootPath(
        { name: 'jenkins', path: nestedDir },
        ws
      );
      assert.equal(await fsp.realpath(resolvedFromSubdir), realJenkinsRoot);

      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      await controller.handleUpdate(makeCallback('chat:new:payments'));

      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(nestedDir, 'app.env'), 'A=2\n');
        return { conversationId: 'conv-local-jenkins-cmd', response: 'Updated app.env' };
      };

      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Update app.env in jenkins repo'));
      await controller.waitForBackgroundTasks();

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');
      assert.match(mockTg.lastSent().text, /⚙️ <b>Run CLI command\?<\/b>/);

      // Pause command execution briefly so we can verify in-progress workspace status wording
      const origExec = controller.executeRepoCliCommand.bind(controller);
      let releaseCmd;
      const gatePromise = new Promise((resolve) => {
        releaseCmd = resolve;
      });
      controller.executeRepoCliCommand = async (repo, command, opts) => {
        await gatePromise;
        return origExec(repo, command, opts);
      };

      try {
        mockTg.clearSent();
        mockTg.editedMessages.length = 0;
        await controller.handleUpdate(makeCallback('jnk:yes:payments'));

        // Progress message must edit the prompt in place to show dedicated "CLI Commands" with repo, command, and "Executing…" (not "local jenkins command")
        assert.ok(
          mockTg.editedMessages.some(
            (m) =>
              /⚙️ <b>CLI Commands<\/b>/.test(m.text) &&
              /<b>jenkins<\/b>: <code>bash deploy\.sh<\/code>/.test(m.text) &&
              /⏳ Executing…/.test(m.text)
          ),
          'Start message must show CLI Commands with repo name, command, and Executing status'
        );
        assert.ok(
          [...mockTg.sentMessages, ...mockTg.editedMessages].every(
            (m) => !/Running local jenkins command/i.test(m.text)
          ),
          'Start message must NOT call it a jenkins command'
        );

        // Selecting workspace while running must NOT say "Jenkins deployment is currently running"
        mockTg.clearSent();
        await controller.handleUpdate(makeCallback('ide:sel:payments'));
        const statusMsg = mockTg.lastSent().text;
        assert.match(statusMsg, /⏳ Running CLI command for <b>/);
        assert.doesNotMatch(statusMsg, /Jenkins deployment is currently running/);
      } finally {
        controller.executeRepoCliCommand = origExec;
        releaseCmd();
      }

      await controller.waitForBackgroundTasks();

      assert.ok(
        mockTg.editedMessages.some(
          (m) =>
            /⚙️ <b>CLI Commands<\/b>/.test(m.text) &&
            /<b>jenkins<\/b>: <code>bash deploy\.sh<\/code>/.test(m.text) &&
            /✅ Done/.test(m.text) &&
            m.text.includes(`<pre><code>${realJenkinsRoot}</code></pre>`)
        ),
        'CLI Commands message must update in-place with ✅ Done and execution result'
      );

      // Command must have executed in realJenkinsRoot (`bash deploy.sh` works and outputs realJenkinsRoot)
      const doneTexts = mockTg.sentMessages.map((m) => m.text).join('\n');
      assert.match(doneTexts, /✅ <b>CLI command finished!<\/b>/);
      assert.ok(
        doneTexts.includes(`<pre><code>${realJenkinsRoot}</code></pre>`),
        `Expected pwd output in <pre><code> to equal repo root ${realJenkinsRoot}, got:\n${doneTexts}`
      );

      // Verify closed stdin (no hang on `read`) + ANSI stripping + clean exit code error message
      const ansiAndStdinRes = await controller.executeRepoCliCommand(
        localJenkinsRepo,
        'printf "\\033[0;32mTarget: HS1 only\\033[0m\\n"; read -r ANSWER || true; echo "after-read:$ANSWER"',
        { env: 'staging', wsLabel: 'Payments Platform', ws }
      );
      assert.equal(ansiAndStdinRes.success, true);
      assert.equal(ansiAndStdinRes.output, 'Target: HS1 only\nafter-read:');

      const failRes = await controller.executeRepoCliCommand(
        localJenkinsRepo,
        'printf "\\033[1;31mBad flag\\033[0m\\n"; exit 7',
        { env: 'staging', wsLabel: 'Payments Platform', ws }
      );
      assert.equal(failRes.success, false);
      assert.match(failRes.output, /^Bad flag[\s\S]*Command exited with code 7$/);
    } finally {
      ws.repos = ws.repos.filter((r) => r !== localJenkinsRepo);
      st.phase = 'IDLE';
      st.activeTurn = null;
      st.accumulatedCommits = [];
      st.runningJenkins = null;
      await configStore.saveConfig();
      await configStore.saveState();
      await fsp.rm(realJenkinsRoot, { recursive: true, force: true });
    }
  });

  it('skips repository CLI commands when Deploy checkbox is unchecked (deployEnabled: false)', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    const ws = controller.getWorkspace('payments');
    const gateRepo = ws.repos.find((r) => r.name === 'payments_gate');
    assert.ok(gateRepo);

    const stagingMarker = path.join(gateRepo.path, 'staging_cli_disabled.marker');
    await fsp.rm(stagingMarker, { force: true });

    const originalRepoDeploy = ws.repos.map((r) => ({ repo: r, deployEnabled: r.deployEnabled }));
    const originalWsJobs = [...(ws.jenkinsJobs || [])];
    for (const r of ws.repos) {
      r.deployEnabled = false;
    }
    ws.jenkinsJobs = [];
    gateRepo.stagingCommand = `echo "staging: $(pwd)" > "${stagingMarker}"`;

    try {
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      assert.doesNotMatch(mockTg.lastSent().text, /CLI Commands/);
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(gateRepo.path, 'disabled_deploy_test.txt'), 'testing disabled deploy\n');
        return {
          conversationId: 'conv-disabled-deploy',
          response: 'Disabled deploy test change'
        };
      };

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Change for disabled deploy test'));
      await controller.waitForBackgroundTasks();

      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));
      await controller.waitForBackgroundTasks();

      // Because deployEnabled is false and no workspace jobs are enabled, neither Jenkins nor CLI commands run
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');
      assert.equal(fs.existsSync(stagingMarker), false, 'Staging command should NOT execute when deployEnabled is false');

      // Confirm prompt says no Jenkins/deploy mapped
      assert.ok(mockTg.sentMessages.some((m) => /No Jenkins job is mapped/i.test(m.text)));

      await controller.handleUpdate(makeCallback('ok:yes:payments'));
      await controller.waitForBackgroundTasks();
    } finally {
      for (const item of originalRepoDeploy) {
        item.repo.deployEnabled = item.deployEnabled;
      }
      ws.jenkinsJobs = originalWsJobs;
      gateRepo.stagingCommand = '';
      await fsp.rm(stagingMarker, { force: true });
    }
  });

  it('does not trigger or prompt Jenkins jobs for other repositories when only a repo without deploy/job is changed', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    const ws = controller.getWorkspace('payments');
    const backofficeRepo = ws.repos.find((r) => r.name === 'payments_backoffice');
    const gateRepo = ws.repos.find((r) => r.name === 'payments_gate');
    assert.ok(backofficeRepo);
    assert.ok(gateRepo);

    const prevBackofficeDeploy = backofficeRepo.deployEnabled;
    const prevBackofficeJob = backofficeRepo.jenkinsJob;
    const prevAutoApprove = ws.autoApproveCommits;

    // Sibling repo (payments_gate) remains deployEnabled: true with its Jenkins job,
    // while payments_backoffice has deployEnabled: false and no Jenkins job.
    backofficeRepo.deployEnabled = false;
    backofficeRepo.jenkinsJob = '';
    ws.autoApproveCommits = false;

    try {
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(backofficeRepo.path, 'isolated_repo_change.txt'), 'only backoffice\n');
        return {
          conversationId: 'conv-isolated-repo',
          response: 'Updated backoffice only'
        };
      };

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Change only payments_backoffice'));
      await controller.waitForBackgroundTasks();

      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));
      await controller.waitForBackgroundTasks();

      assert.equal(mockJenkins.triggeredBuilds.length, 0, 'Must NOT trigger Jenkins jobs for sibling repos');
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');
      assert.ok(mockTg.sentMessages.some((m) => /No Jenkins job is mapped/i.test(m.text)));
      assert.ok(!mockTg.sentMessages.some((m) => /payments\.example\.com-GATE/i.test(m.text)));

      await controller.handleUpdate(makeCallback('ok:yes:payments'));
      await controller.waitForBackgroundTasks();

      // Also verify with autoApproveCommits: true
      ws.autoApproveCommits = true;
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(backofficeRepo.path, 'isolated_repo_auto.txt'), 'auto approve backoffice\n');
        return {
          conversationId: 'conv-isolated-repo-auto',
          response: 'Auto-approved backoffice only'
        };
      };

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Auto-approve change only in payments_backoffice'));
      await controller.waitForBackgroundTasks();

      assert.equal(mockJenkins.triggeredBuilds.length, 0, 'Auto-approve must NOT trigger Jenkins jobs for sibling repos');
      assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
    } finally {
      backofficeRepo.deployEnabled = prevBackofficeDeploy;
      backofficeRepo.jenkinsJob = prevBackofficeJob;
      ws.autoApproveCommits = prevAutoApprove;
    }
  });

  it('saves files in history next to each message', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    const ws = controller.getWorkspace('payments');
    const gateRepo = ws.repos.find((r) => r.name === 'payments_gate');
    assert.ok(gateRepo);

    let capturedRunningAttachments = null;
    nextAgentBehavior = async () => {
      capturedRunningAttachments = configStore.getWorkspaceState('payments').activeTurn?.attachments;
      await fsp.writeFile(path.join(gateRepo.path, 'history_files_test.txt'), 'testing files in history\n');
      return {
        conversationId: 'conv-history-files',
        response: 'Added history files test'
      };
    };

    // Send a message with an attached screenshot/file + caption
    await controller.handleUpdate(
      makeUserMsg('Change to verify files saved in history', {
        photo: [
          { file_id: 'thumb_hist_1', width: 100, height: 100 },
          { file_id: 'hires_history_photo_1', width: 1200, height: 800 }
        ]
      })
    );
    await new Promise((r) => setTimeout(r, 80));
    await controller.waitForBackgroundTasks();

    assert.ok(Array.isArray(capturedRunningAttachments), 'Active turn should save attached files');
    assert.equal(capturedRunningAttachments.length, 1);

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    await controller.waitForBackgroundTasks();

    // Answer No to Jenkins prompt to finalize into history
    await controller.handleUpdate(makeCallback('jnk:no:payments'));
    await controller.waitForBackgroundTasks();

    // Confirm okay
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    await controller.waitForBackgroundTasks();

    const st = configStore.getWorkspaceState('payments');
    const lastHistory = st.history[st.history.length - 1];
    assert.ok(lastHistory, 'Expected history entry to exist');
    assert.ok(Array.isArray(lastHistory.files), 'Expected files array on history entry');
    assert.ok(lastHistory.files.includes('history_files_test.txt'), 'Expected changed file to be saved in history entry files');
    assert.ok(Array.isArray(lastHistory.attachments), 'Expected attachments array on history entry');
    assert.equal(lastHistory.attachments.length, 1, 'Expected attached photo saved next to message in history');
    assert.equal(fs.existsSync(lastHistory.attachments[0].path), true, 'Expected saved attachment file to exist on disk');
  });

  it('stops agent, discards uncommitted changes, and runs new message from clean state without finalizing stopped turn', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    const targetFile = path.join(coreRepo.cloneDir, 'stopped_turn_file.js');
    let turn1Reject;
    const turn1Promise = new Promise((resolve, reject) => {
      turn1Reject = reject;
    });
    let turn1StartedResolve;
    const turn1StartedPromise = new Promise((resolve) => {
      turn1StartedResolve = resolve;
    });

    nextAgentBehavior = async () => {
      // Simulate agent creating a file before being stopped
      await fsp.writeFile(targetFile, 'export const badCode = true;\n', 'utf8');
      turn1StartedResolve();
      return await turn1Promise;
    };
    nextAgentAbort = () => {
      turn1Reject(new Error('Agent run stopped by user'));
    };

    // 1) User sends message 1
    const userMsg1 = makeUserMsg('Message with a typo that user will stop');
    await controller.handleUpdate(userMsg1);
    await turn1StartedPromise;

    assert.equal(configStore.getWorkspaceState('payments').phase, 'RUNNING_AGENT');
    assert.ok(fs.existsSync(targetFile), 'Target file should exist while agent is running');

    // 2) User clicks Stop Agent
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('agent:stop:payments'));
    await controller.waitForBackgroundTasks();

    // Verify file was discarded and removed
    assert.ok(!fs.existsSync(targetFile), 'Uncommitted file from stopped turn must be discarded');

    // Verify workspace phase returned to IDLE
    const stAfterStop = configStore.getWorkspaceState('payments');
    assert.equal(stAfterStop.phase, 'IDLE');
    assert.equal(stAfterStop.activeTurn, null);
    assert.equal(stAfterStop.deployingTurn, null);
    assert.deepEqual(stAfterStop.pendingDeltas, []);

    // Verify stop message was sent and NO commit prompt was sent
    assert.ok(mockTg.sentMessages.some((m) => /Agent stopped[\s\S]*Changes from the stopped request were discarded/i.test(m.text)));
    assert.ok(!mockTg.sentMessages.some((m) => /Awaiting commit choice|Commit changes|Changes made in Payments/i.test(m.text)));

    // 3) User sends fixed message 2
    const cleanFile = path.join(coreRepo.cloneDir, 'clean_fixed_file.js');
    nextAgentAbort = () => {};
    nextAgentBehavior = async () => {
      await fsp.writeFile(cleanFile, 'export const fixedCode = true;\n', 'utf8');
      return {
        conversationId: 'conv-new-clean',
        response: 'Fixed message completed.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Corrected new message'));
    await controller.waitForBackgroundTasks();

    // Verify Turn 2 prompts for commit choice
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
    assert.ok(mockTg.sentMessages.some((m) => /Changes made in Payments Platform/i.test(m.text)));

    // 4) User commits Turn 2
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    await controller.waitForBackgroundTasks();

    // Skip Jenkins and confirm OK to finalize Turn 2 into history and return workspace to IDLE
    await controller.handleUpdate(makeCallback('rjnk:no:payments'));
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    await controller.waitForBackgroundTasks();

    // 5) Verify work history only contains Turn 2, NOT Turn 1
    const finalSt = configStore.getWorkspaceState('payments');
    const historyEntries = finalSt.history || [];
    assert.ok(historyEntries.every((h) => !h.prompt?.includes('typo that user will stop')));
    assert.ok(historyEntries.some((h) => h.prompt?.includes('Corrected new message')));

    // Cleanup
    await fsp.rm(cleanFile, { force: true });
    nextAgentAbort = () => {};
  });

  it('commits changes locally without pushing to git origin when repo has noOrigin: true', async () => {
    const ws = controller.getWorkspace('payments');
    const targetRepo = ws.repos.find((r) => r.name === 'payments_gate') || ws.repos[0];
    assert.ok(targetRepo);
    const prevNoOrigin = targetRepo.noOrigin;
    targetRepo.noOrigin = true;

    const testFile = path.join(targetRepo.path, 'no-origin-test.txt');
    nextAgentBehavior = async () => {
      await fsp.writeFile(testFile, 'no origin content\n', 'utf8');
      return {
        conversationId: 'conv-no-origin',
        response: 'Created local-only file.'
      };
    };

    const { stdout: preHead } = await runGit(targetRepo.path, ['rev-parse', 'HEAD']);
    const { stdout: preRemoteHead } = await runGit(coreRepo.bareDir, ['rev-parse', 'master']);

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Add local-only feature'));
    await controller.waitForBackgroundTasks();

    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    await controller.waitForBackgroundTasks();

    // Verify commit was created locally in repo
    const { stdout: postHead } = await runGit(targetRepo.path, ['rev-parse', 'HEAD']);
    assert.notEqual(postHead.trim(), preHead.trim());

    // Verify git push was NEVER executed against remote bare repository
    const { stdout: postRemoteHead } = await runGit(coreRepo.bareDir, ['rev-parse', 'master']);
    assert.equal(postRemoteHead.trim(), preRemoteHead.trim(), 'Remote bare repository should not be pushed');

    // Verify notification message explains commit is local without origin
    const commitMsg = mockTg.sentMessages.find((m) => /Committed locally/i.test(m.text) || /local commit, no origin/i.test(m.text));
    assert.ok(commitMsg, 'Telegram message should report local commit with no origin');

    // Cleanup
    targetRepo.noOrigin = prevNoOrigin;
    await controller.handleUpdate(makeCallback('rjnk:no:payments'));
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    await controller.waitForBackgroundTasks();
    await fsp.rm(testFile, { force: true });
  });

  it('runs fix message before queued messages, claims commit after fix, and then continues with queued messages', async () => {
    const ws = controller.getWorkspace('payments');
    const targetRepo = ws.repos.find((r) => r.name === 'payments_gate') || ws.repos[0];
    assert.ok(targetRepo);

    const testFile = path.join(targetRepo.path, 'turn-and-fix.txt');

    // 1) Turn 1 runs and introduces initial changes
    nextAgentBehavior = async () => {
      await fsp.writeFile(testFile, 'initial code with typo\n', 'utf8');
      return {
        conversationId: 'conv-turn-1',
        response: 'Implemented turn 1.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Start turn 1'));
    await controller.waitForBackgroundTasks();

    // Turn 1 completes and enters AWAITING_COMMIT_CHOICE
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');

    // 2) User queues a message while waiting for commit
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Queued subsequent feature'));
    const queuePromptMsg = mockTg.sentMessages.find((m) => /waiting for your commit choice/i.test(m.text));
    assert.ok(queuePromptMsg, 'Should prompt with Apply as Fix vs Queue Message options');

    // Extract candidate ID from queue button
    const queueBtn = queuePromptMsg.reply_markup?.inline_keyboard?.[1]?.[0];
    assert.ok(queueBtn && queueBtn.callback_data?.startsWith('agent:queue:'));
    await controller.handleUpdate(makeCallback(queueBtn.callback_data));

    // Verify message is in queue
    const st = configStore.getWorkspaceState('payments');
    assert.equal(st.messageQueue?.length, 1);
    assert.equal(st.messageQueue[0].text, 'Queued subsequent feature');

    // 3) Now user sends a FIX message while in AWAITING_COMMIT_CHOICE
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Fix the typo in file'));
    const fixPromptMsg = mockTg.sentMessages.find((m) => /waiting for your commit choice/i.test(m.text));
    assert.ok(fixPromptMsg);

    const fixBtn = fixPromptMsg.reply_markup?.inline_keyboard?.[0]?.[0];
    assert.ok(fixBtn && fixBtn.callback_data?.startsWith('agent:fix:'));

    // Fix agent modifies the file before queued messages run
    let fixExecuted = false;
    nextAgentBehavior = async () => {
      fixExecuted = true;
      await fsp.writeFile(testFile, 'fixed code without typo\n', 'utf8');
      return {
        conversationId: 'conv-turn-1',
        response: 'Fixed typo in file.'
      };
    };

    mockTg.clearSent();
    await controller.handleUpdate(makeCallback(fixBtn.callback_data));
    await controller.waitForBackgroundTasks();

    // 4) Verify fix ran immediately BEFORE queued message was dequeued
    assert.ok(fixExecuted, 'Fix must have executed');
    assert.equal(st.messageQueue?.length, 1, 'Queued message must still be in queue waiting');
    assert.equal(st.messageQueue[0].text, 'Queued subsequent feature');

    // 5) Verify bot claims commit after fix (AWAITING_COMMIT_CHOICE)
    assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');
    const commitPrompt = mockTg.sentMessages.find((m) => /Commit & push these changes\?/i.test(m.text) || /turn-and-fix\.txt/i.test(m.text));
    assert.ok(commitPrompt, 'Must claim commit after fix');

    // 6) Next agent behavior for the queued message once commit is confirmed
    let queuedExecuted = false;
    nextAgentBehavior = async () => {
      queuedExecuted = true;
      return {
        conversationId: 'conv-turn-1',
        response: 'Finished queued message.'
      };
    };

    // User confirms commit for Turn 1 + Fix
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    await controller.waitForBackgroundTasks();

    // 7) Verify queued message is now executed
    assert.ok(queuedExecuted, 'Queued message must execute after commit');
    assert.equal(st.messageQueue?.length, 0, 'Queue should now be empty');

    // Cleanup
    await controller.handleUpdate(makeCallback('cmt:no:payments'));
    await controller.waitForBackgroundTasks();
    await fsp.rm(testFile, { force: true });
  });

  it('auto-starts workspace queued messages on app startup without clearing queue and preserves queues across errors/stops/shutdown', async () => {
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'RUNNING_AGENT';
    st.accumulatedCommits = [];
    st.runningJenkins = null;
    st.activeTurn = {
      id: 'interrupted-turn',
      createdAt: currentNow.toISOString(),
      prompt: 'Interrupted before app restart'
    };
    st.messageQueue = [
      {
        id: 'q_boot_1',
        queueNumber: 1,
        text: 'Auto-run queued message 1 on boot',
        user: '@alice',
        photos: [],
        chatId: CHAT_ID,
        userMessageId: 9101,
        queueMessageId: 9102,
        queuedAt: currentNow.toISOString()
      },
      {
        id: 'q_boot_2',
        queueNumber: 2,
        text: 'Auto-run queued message 2 after 1',
        user: '@alice',
        photos: [],
        chatId: CHAT_ID,
        userMessageId: 9103,
        queueMessageId: 9104,
        queuedAt: currentNow.toISOString()
      }
    ];
    // Mark user unlocked prior to simulated app auto-restart
    configStore.unlockUser(USER_ID, currentNow, '@alice');
    await configStore.saveState();

    const executedPrompts = [];
    let holdFirstBootTurn;
    const firstBootTurnGate = new Promise((resolve) => {
      holdFirstBootTurn = resolve;
    });

    mockTg.clearSent();
    const runner = await startBotRunner({
      dataDir: path.join(tmpRoot, 'data'),
      sessionPassword: 'run-secret-restored',
      preserveUnlockedSessions: true,
      pollTimeoutSec: 1,
      nowProvider: () => currentNow,
      agentRunner: (opts) => ({
        promise: (async () => {
          executedPrompts.push(opts.prompt);
          if (opts.prompt === 'Auto-run queued message 1 on boot') {
            await firstBootTurnGate;
          }
          return {
            conversationId: 'conv-boot-queue',
            response: `Done: ${opts.prompt}`
          };
        })(),
        abort: () => {}
      }),
      logger: { log: () => {}, warn: () => {}, error: () => {} }
    });

    try {
      // 1) Unlocked session is preserved across auto-restart (`preserveUnlockedSessions: true`)
      assert.equal(runner.configStore.isUserUnlocked(USER_ID), true);

      // 2) Queued message #1 auto-started immediately on app start, and #2 was NOT cleared!
      const bootSt = runner.configStore.getWorkspaceState('payments');
      assert.equal(bootSt.phase, 'RUNNING_AGENT');
      assert.equal(bootSt.messageQueue.length, 1, 'Second queued item must remain in queue (no queue clear)');
      assert.equal(bootSt.messageQueue[0].id, 'q_boot_2');
      assert.ok(
        mockTg.sentMessages.some((m) =>
          /App started — automatically executing queued message \(#1\/1 waiting\)/i.test(m.text)
        ),
        'Expected startup auto-execution notice in Telegram'
      );

      // 3) Let #1 finish (no repo file changes) -> #2 automatically starts and finishes!
      holdFirstBootTurn();
      await runner.controller.waitForBackgroundTasks();

      assert.deepEqual(executedPrompts, [
        'Auto-run queued message 1 on boot',
        'Auto-run queued message 2 after 1'
      ]);
      assert.equal(bootSt.messageQueue.length, 0);
      assert.equal(bootSt.phase, 'IDLE');

      // 4) Verify agent error does NOT clear remaining queued messages and continues to next queued message
      let failAttempt = 0;
      const customController = runner.controller;
      bootSt.messageQueue = [
        {
          id: 'q_after_err_1',
          queueNumber: 1,
          text: 'Run after previous turn failed',
          user: '@alice',
          photos: [],
          chatId: CHAT_ID,
          queuedAt: currentNow.toISOString()
        },
        {
          id: 'q_after_err_2',
          queueNumber: 2,
          text: 'Keep me in queue on stop',
          user: '@alice',
          photos: [],
          chatId: CHAT_ID,
          queuedAt: currentNow.toISOString()
        }
      ];
      await runner.configStore.saveState();

      let holdAfterErrGate;
      const afterErrGate = new Promise((resolve) => {
        holdAfterErrGate = resolve;
      });
      let notifySecondStarted;
      const secondTurnStarted = new Promise((resolve) => {
        notifySecondStarted = resolve;
      });
      let abortSecondFn = false;

      customController.agentRunner = (opts) => {
        failAttempt += 1;
        if (failAttempt === 1) {
          return {
            promise: Promise.reject(new Error('Simulated CLI crash')),
            abort: () => {}
          };
        }
        return {
          promise: (async () => {
            executedPrompts.push(opts.prompt);
            notifySecondStarted();
            await afterErrGate;
            throw new Error('Agent run stopped by user');
          })(),
          abort: () => {
            abortSecondFn = true;
            holdAfterErrGate();
          }
        };
      };

      await customController.startAgentTurn(CHAT_ID, customController.getWorkspace('payments'), 'Failing turn', {
        user: '@alice'
      });
      await secondTurnStarted;

      // `q_after_err_1` auto-started after failure, while `q_after_err_2` stayed preserved in queue!
      assert.ok(executedPrompts.includes('Run after previous turn failed'));
      assert.equal(bootSt.messageQueue.length, 1, 'Queue must NOT be cleared on agent failure');
      assert.equal(bootSt.messageQueue[0].id, 'q_after_err_2');

      // 5) Stopping active agent turn also preserves `q_after_err_2` in queue (no queue clear)
      await customController.handleUpdate({
        update_id: 999901,
        callback_query: {
          id: 'cb-stop-preserve-q',
          from: { id: USER_ID, username: 'alice' },
          message: { message_id: 9200, chat: { id: CHAT_ID } },
          data: 'agent:stop:payments'
        }
      });
      await customController.waitForBackgroundTasks();
      assert.equal(abortSecondFn, true);
      assert.equal(bootSt.messageQueue.length, 1, 'Queue must NOT be cleared when stopping current turn');
      assert.equal(bootSt.messageQueue[0].id, 'q_after_err_2');

      // Clean up queue for clean test teardown
      bootSt.messageQueue = [];
      bootSt.phase = 'IDLE';
      await runner.configStore.saveState();
    } finally {
      holdFirstBootTurn?.();
      await runner.controller.waitForBackgroundTasks().catch(() => {});
      await runner.stop();
    }
  });

  it('edits and deletes queued messages from Work History queue-actions and updates Telegram immediately', async () => {
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.runningJenkins = null;
    st.activeTurn = null;
    st.messageQueue = [];
    st.accumulatedCommits = [];
    await configStore.saveState();

    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    let turn1Resolver;
    const turn1Promise = new Promise((resolve) => {
      turn1Resolver = resolve;
    });
    const executedPrompts = [];

    nextAgentBehavior = async (opts) => {
      executedPrompts.push(opts.prompt);
      if (executedPrompts.length === 1) {
        await turn1Promise;
      }
      return {
        conversationId: 'conv-queue-edit-delete',
        response: `Completed: ${opts.prompt}`
      };
    };

    // 1) Start Turn 1 so subsequent messages can be queued
    await controller.handleUpdate(makeUserMsg('Active turn 1'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'RUNNING_AGENT');

    // 2) Queue Message #1
    mockTg.clearSent();
    const q1UserUpdate = makeUserMsg('First queued draft to delete');
    await controller.handleUpdate(q1UserUpdate);
    const q1PromptMsg = mockTg.lastSent();
    const q1Btn = q1PromptMsg.reply_markup.inline_keyboard[0][0];
    await controller.handleUpdate(makeCallback(q1Btn.callback_data, q1PromptMsg.message_id));

    // 3) Queue Message #2
    mockTg.clearSent();
    const q2UserUpdate = makeUserMsg('Second queued draft before edit');
    await controller.handleUpdate(q2UserUpdate);
    const q2PromptMsg = mockTg.lastSent();
    const q2Btn = q2PromptMsg.reply_markup.inline_keyboard[0][0];
    await controller.handleUpdate(makeCallback(q2Btn.callback_data, q2PromptMsg.message_id));

    assert.equal(st.messageQueue.length, 2);
    const firstQueued = { ...st.messageQueue[0] };
    const secondQueued = { ...st.messageQueue[1] };
    assert.equal(firstQueued.queueNumber, 1);
    assert.equal(secondQueued.queueNumber, 2);

    // 4) Simulate Work History Delete button writing queue-actions file for #1
    const actionsDir = path.join(configStore.dataDir, 'queue-actions');
    await fsp.mkdir(actionsDir, { recursive: true });
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;

    await fsp.writeFile(
      path.join(actionsDir, '1001-delete.json'),
      JSON.stringify({
        action: 'delete',
        workspaceId: 'payments',
        itemId: firstQueued.id,
        chatId: firstQueued.chatId,
        queueMessageId: firstQueued.queueMessageId,
        userMessageId: firstQueued.userMessageId
      })
    );
    await controller.processExternalQueueActions();

    // Verify #1 was deleted in state AND deleted in Telegram, and #2 renumbered to #1 in Telegram
    assert.equal(st.messageQueue.length, 1);
    assert.equal(st.messageQueue[0].id, secondQueued.id);
    assert.equal(st.messageQueue[0].queueNumber, 1);
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === firstQueued.queueMessageId),
      'Expected queued notice message to be deleted in Telegram'
    );
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === firstQueued.userMessageId),
      'Expected original queued user message to be deleted in Telegram'
    );
    const renumberedEdit = mockTg.editedMessages.find((e) => e.message_id === secondQueued.queueMessageId);
    assert.ok(renumberedEdit, 'Remaining queued message must be updated to #1 in Telegram');
    assert.match(renumberedEdit.text, /Message queued \(#1\)/);

    // 5) Simulate Work History Edit button writing queue-actions file for remaining #1
    mockTg.clearSent();
    await fsp.writeFile(
      path.join(actionsDir, '1002-edit.json'),
      JSON.stringify({
        action: 'edit',
        workspaceId: 'payments',
        itemId: secondQueued.id,
        text: 'Second queued prompt AFTER Work History edit'
      })
    );
    await controller.processExternalQueueActions();

    assert.equal(st.messageQueue[0].text, 'Second queued prompt AFTER Work History edit');
    assert.ok(st.messageQueue[0].editedAt);
    const tgEditedCard = mockTg.editedMessages.find((e) => e.message_id === secondQueued.queueMessageId);
    assert.ok(tgEditedCard, 'Edited queued message must update in Telegram');
    assert.match(tgEditedCard.text, /\(edited\)/);
    assert.match(tgEditedCard.text, /Second queued prompt AFTER Work History edit/);

    // 6) Finish Turn 1 (no changes) -> automatically executes edited queued message (NOT deleted one!)
    turn1Resolver();
    await controller.waitForBackgroundTasks();

    assert.deepEqual(executedPrompts, [
      'Active turn 1',
      'Second queued prompt AFTER Work History edit'
    ]);
    assert.equal(st.messageQueue.length, 0);
  });

  it('auto-approves commits, chains queued messages, auto-starts Jenkins, and stops only on failure when autoApproveCommits is enabled', async () => {
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');
    const prevAutoApprove = ws.autoApproveCommits;
    const prevEnvMode = ws.environmentMode;
    const prevCiProvider = ws.ciProvider;

    ws.autoApproveCommits = true;
    ws.environmentMode = 'single';
    ws.ciProvider = 'jenkins';
    st.phase = 'IDLE';
    st.runningJenkins = null;
    st.activeTurn = null;
    st.messageQueue = [];
    st.accumulatedCommits = [];
    await configStore.saveConfig();
    await configStore.saveState();

    try {
      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      await controller.handleUpdate(makeCallback('chat:new:payments'));
      mockTg.clearSent();
      mockJenkins.triggeredBuilds.length = 0;
      mockJenkins.setNextOutcome('SUCCESS', 'Auto build succeeded!\nFinished: SUCCESS');

      let releaseTurn1;
      const turn1Gate = new Promise((resolve) => {
        releaseTurn1 = resolve;
      });
      let turnCounter = 0;

      nextAgentBehavior = async (opts) => {
        turnCounter += 1;
        const currentTurn = turnCounter;
        if (currentTurn === 1) {
          await turn1Gate;
        }
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, `auto-approve-${currentTurn}.txt`),
          `auto content ${currentTurn}: ${opts.prompt}\n`
        );
        return {
          conversationId: 'conv-auto-approve',
          response: `Edited file in turn ${currentTurn}`
        };
      };

      // 1) Start Turn 1 and queue Turn 2 while Turn 1 is running
      await controller.handleUpdate(makeUserMsg('Auto turn 1 feature'));
      assert.equal(st.phase, 'RUNNING_AGENT');
      const autoWorkingMsg = mockTg.sentMessages.find((m) => /Antigravity working/.test(m.text));
      assert.ok(autoWorkingMsg);
      assert.equal(
        autoWorkingMsg.reply_markup?.inline_keyboard?.[0]?.[0]?.text,
        '✅ Auto Continue: ON',
        'Auto Continue button must start ON when workspace autoApproveCommits is checked'
      );

      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Auto turn 2 queued feature'));
      const queueNotice = mockTg.lastSent();
      const queueBtn = queueNotice.reply_markup.inline_keyboard[0][0];
      await controller.handleUpdate(makeCallback(queueBtn.callback_data, queueNotice.message_id));
      assert.equal(st.messageQueue.length, 1);
      const autoQueuedCard = mockTg.lastSentOrEdited();
      assert.equal(
        autoQueuedCard.reply_markup?.inline_keyboard?.[0]?.[0]?.text,
        '✅ Auto Continue: ON',
        'Queued card must also show Auto Continue: ON when workspace autoApproveCommits is checked'
      );

      // 2) Release Turn 1 -> without ANY manual click, Turn 1 auto-commits, runs queued Turn 2,
      //    Turn 2 auto-commits, Jenkins auto-starts, and upon SUCCESS finishes to IDLE!
      mockTg.clearSent();
      releaseTurn1();
      await controller.waitForBackgroundTasks();

      assert.equal(st.messageQueue.length, 0, 'Queued message must be executed automatically');
      assert.equal(mockJenkins.triggeredBuilds.length, 1, 'Jenkins must start automatically after queue drains');
      assert.equal(st.phase, 'IDLE', 'Must auto-complete to IDLE when Jenkins succeeds');
      assert.equal(st.deployingTurn, null, 'Must not leave stale deployingTurn after queue transition');
      const idxTurn1 = st.history.findIndex((h) => h.prompt === 'Auto turn 1 feature');
      const idxTurn2 = st.history.findIndex((h) => h.prompt === 'Auto turn 2 queued feature');
      assert.ok(idxTurn1 >= 0 && idxTurn2 > idxTurn1, 'Both Turn 1 and queued Turn 2 must be recorded in chronological history order');
      assert.ok(
        mockTg.sentMessages.some((m) => /Auto-approved — Committed &amp; pushed/i.test(m.text)),
        'Expected Auto-approved commit confirmation message'
      );
      assert.ok(
        mockTg.sentMessages.some(
          (m) => /Auto-approved &amp; completed/i.test(m.text) && m.text.endsWith('\n\n#payments')
        ),
        'Expected Auto-approved completion message after Jenkins success to end with hashtag after empty line'
      );

      // 3) Now verify "only if fail then stop for resolve": Jenkins FAILURE stops at AWAITING_OK_OR_REVERT
      mockTg.clearSent();
      mockJenkins.triggeredBuilds.length = 0;
      mockJenkins.setNextOutcome('FAILURE', 'Unit test failure in module X\nFinished: FAILURE');

      await controller.handleUpdate(makeUserMsg('Auto turn 3 with failing build'));
      await controller.waitForBackgroundTasks();

      assert.equal(mockJenkins.triggeredBuilds.length, 1, 'Jenkins must trigger automatically for Turn 3');
      assert.equal(st.phase, 'AWAITING_OK_OR_REVERT', 'Must stop for resolve when Jenkins build fails');
      const failPrompt = mockTg.lastSent();
      assert.match(failPrompt.text, /Jenkins Build Failed/i);
      const failBtns = failPrompt.reply_markup?.inline_keyboard?.flat() || [];
      assert.ok(failBtns.some((b) => b.callback_data === 'ok:rev:payments'));
      assert.ok(failBtns.some((b) => b.callback_data === 'fix:err:payments'));

      // Clean up failed turn state
      await controller.handleUpdate(makeCallback('ok:rev:payments', failPrompt.message_id));
      await controller.waitForBackgroundTasks();
      if (st.phase === 'AWAITING_REVERT_JENKINS_CHOICE') {
        await controller.handleUpdate(makeCallback('rjnk:no:payments'));
        await controller.waitForBackgroundTasks();
      }
    } finally {
      ws.autoApproveCommits = prevAutoApprove;
      ws.environmentMode = prevEnvMode;
      ws.ciProvider = prevCiProvider;
      st.phase = 'IDLE';
      st.activeTurn = null;
      st.messageQueue = [];
      st.accumulatedCommits = [];
      st.lastError = null;
      await configStore.saveConfig();
      await configStore.saveState();
    }
  });

  it('executes active turn actions (add_fix sub-message, commit_yes, jenkins_yes, ok_yes, commit_no) from MAC App queue-actions identically to Telegram buttons', async () => {
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');
    const actionsDir = path.join(configStore.dataDir, 'queue-actions');
    await fsp.mkdir(actionsDir, { recursive: true });

    const writeTurnAction = async (name, payload) => {
      const filePath = path.join(actionsDir, `${Date.now()}-${name}.json`);
      await fsp.writeFile(filePath, JSON.stringify({ action: 'turn_action', workspaceId: 'payments', ...payload }));
    };

    try {
      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      await controller.handleUpdate(makeCallback('chat:new:payments'));
      mockTg.clearSent();
      mockJenkins.triggeredBuilds.length = 0;

      // 1) Initial prompt modifies a file -> enters AWAITING_COMMIT_CHOICE
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(coreRepo.cloneDir, 'header-zindex.js'), 'export const zIndex = 100;\n');
        return { conversationId: 'conv-turn-actions-1', response: 'Added header zIndex 100' };
      };
      await controller.handleUpdate(makeUserMsg('header menu must go over cookie consent'));
      await controller.waitForBackgroundTasks();

      assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');
      const initialTurnId = st.activeTurn.id;
      assert.equal(st.activeTurn.prompt, 'header menu must go over cookie consent');

      // 2) Submit Fix from MAC App -> appends [Fix]: sub-message to SAME activeTurn and runs agent again
      let fixAgentPrompt = '';
      nextAgentBehavior = async (args) => {
        fixAgentPrompt = args.prompt;
        await fsp.writeFile(path.join(coreRepo.cloneDir, 'header-zindex.js'), 'export const zIndex = 9999;\n');
        return { conversationId: 'conv-turn-actions-1', response: 'Updated zIndex to 9999' };
      };
      mockTg.clearSent();
      await writeTurnAction('01-add-fix', {
        itemId: initialTurnId,
        subAction: 'add_fix',
        text: 'bump z-index to 9999 over modal'
      });
      await controller.processExternalQueueActions();
      await controller.waitForBackgroundTasks();

      assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE', 'Must return to AWAITING_COMMIT_CHOICE after sub-fix');
      assert.equal(st.activeTurn.id, initialTurnId, 'Must preserve same activeTurn id when adding fix');
      assert.equal(
        st.activeTurn.prompt,
        'header menu must go over cookie consent\n[Fix]: bump z-index to 9999 over modal',
        'Must append [Fix]: sub-message onto same activeTurn prompt'
      );
      assert.equal(fixAgentPrompt, 'bump z-index to 9999 over modal');
      assert.ok(
        mockTg.sentMessages.some((m) => /Fix added in/i.test(m.text) && m.text.includes('bump z-index to 9999 over modal')),
        'Telegram must receive notification of the sub-fix'
      );

      // 3) Click Commit from MAC App -> commits & pushes and transitions to AWAITING_JENKINS_CHOICE
      mockTg.clearSent();
      await writeTurnAction('02-commit-yes', { itemId: initialTurnId, subAction: 'commit_yes' });
      await controller.processExternalQueueActions();
      await controller.waitForBackgroundTasks();

      assert.equal(st.phase, 'AWAITING_JENKINS_CHOICE');
      assert.ok(mockTg.sentMessages.some((m) => /Committed &amp; pushed/i.test(m.text)));

      // 4) Click Run Jenkins from MAC App -> runs Jenkins and transitions to AWAITING_OK_OR_REVERT
      mockJenkins.setNextOutcome('SUCCESS', 'Build succeeded\nFinished: SUCCESS');
      mockTg.clearSent();
      await writeTurnAction('03-jenkins-yes', { itemId: initialTurnId, subAction: 'jenkins_yes' });
      await controller.processExternalQueueActions();
      await controller.waitForBackgroundTasks();

      assert.equal(mockJenkins.triggeredBuilds.length, 1);
      assert.equal(st.phase, 'AWAITING_OK_OR_REVERT');

      // 5) Click Confirm from MAC App -> completes turn to IDLE and saves full prompt + [Fix] in history
      mockTg.clearSent();
      await writeTurnAction('04-ok-yes', { itemId: initialTurnId, subAction: 'ok_yes' });
      await controller.processExternalQueueActions();
      await controller.waitForBackgroundTasks();

      assert.equal(st.phase, 'IDLE');
      assert.equal(st.activeTurn, null);
      const lastHist = st.history[st.history.length - 1];
      assert.equal(lastHist.id, initialTurnId);
      assert.equal(
        lastHist.prompt,
        'header menu must go over cookie consent\n[Fix]: bump z-index to 9999 over modal'
      );

      // 6) Verify Cancel / Discard (commit_no) from MAC App discards uncommitted changes
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(coreRepo.cloneDir, 'temp-discard.js'), 'export const bad = true;\n');
        return { conversationId: 'conv-turn-actions-1', response: 'Created temp file' };
      };
      await controller.handleUpdate(makeUserMsg('temporary experimental change'));
      await controller.waitForBackgroundTasks();
      assert.equal(st.phase, 'AWAITING_COMMIT_CHOICE');

      await writeTurnAction('05-commit-no', { itemId: st.activeTurn.id, subAction: 'commit_no' });
      await controller.processExternalQueueActions();
      await controller.waitForBackgroundTasks();

      assert.equal(st.phase, 'IDLE');
      assert.equal(st.activeTurn, null);
      await assert.rejects(() => fsp.access(path.join(coreRepo.cloneDir, 'temp-discard.js')));
    } finally {
      st.phase = 'IDLE';
      st.activeTurn = null;
      st.messageQueue = [];
      st.accumulatedCommits = [];
      st.lastError = null;
      await configStore.saveState();
    }
  });

  it('normalizes and resolves per-repository Staging and Production URLs across workspace cards and deploy messages', () => {
    const multiRepoWs = {
      id: 'dai',
      label: 'DAI',
      environmentMode: 'multi',
      liveUrl: '',
      prodLiveUrl: '',
      repos: [
        {
          name: 'ai-chat-api',
          jenkinsJob: 'HS-1/DomonkAI/domonkai-api',
          prodJenkinsJob: 'PROD/DomonkAI/domonkai-api',
          liveUrl: 'https://stg-api.domonkai.example.com',
          prodLiveUrl: 'https://api.domonkai.example.com',
          deployEnabled: true
        },
        {
          name: 'ai-chat-web',
          jenkinsJob: 'HS-1/DomonkAI/domonkai-web',
          prodJenkinsJob: 'PROD/DomonkAI/domonkai-web',
          liveUrl: 'https://stg-web.domonkai.example.com',
          prodLiveUrl: 'https://domonkai.example.com',
          deployEnabled: true
        }
      ]
    };

    const displayMulti = controller.resolveWorkspaceDisplayUrls(multiRepoWs);
    assert.equal(displayMulti.liveUrl, 'https://api.domonkai.example.com, https://domonkai.example.com');
    assert.equal(displayMulti.stagingUrl, 'https://stg-api.domonkai.example.com, https://stg-web.domonkai.example.com');

    // Turn-matched URL resolution picks only the deployed repository's URL
    const webTurnState = {
      activeTurn: {
        commits: [{ repoName: 'ai-chat-web', branch: 'master' }],
        deployedTargets: [{ jenkinsJob: 'HS-1/DomonkAI/domonkai-web', branch: 'master' }]
      }
    };
    assert.equal(
      controller.resolveWorkspaceStagingLiveUrl(multiRepoWs, webTurnState),
      'https://stg-web.domonkai.example.com'
    );
    assert.equal(
      controller.resolveWorkspaceProductionLiveUrl(multiRepoWs, webTurnState),
      'https://domonkai.example.com'
    );

    // Single-environment workspace with URL configured on repository
    const singleRepoWs = {
      id: 'single-repo-ws',
      environmentMode: 'single',
      liveUrl: '',
      prodLiveUrl: '',
      repos: [
        {
          name: 'landing',
          liveUrl: 'https://landing.example.com',
          prodLiveUrl: '',
          deployEnabled: true
        }
      ]
    };
    assert.deepEqual(controller.resolveWorkspaceDisplayUrls(singleRepoWs), {
      liveUrl: 'https://landing.example.com',
      stagingUrl: ''
    });
    assert.equal(controller.resolveWorkspaceStagingLiveUrl(singleRepoWs), 'https://landing.example.com');
    assert.equal(controller.resolveWorkspaceProductionLiveUrl(singleRepoWs), 'https://landing.example.com');

    // Multi-line bullet formatting for single and multiple URLs in Telegram messages
    assert.equal(
      controller.formatTelegramLinkSection('🌐 Production URL', displayMulti.liveUrl),
      '🌐 Production URL:\n - https://api.domonkai.example.com\n - https://domonkai.example.com'
    );
    assert.equal(
      controller.formatTelegramLinkSection('🌐 Staging URL:', displayMulti.stagingUrl),
      '🌐 Staging URL:\n - https://stg-api.domonkai.example.com\n - https://stg-web.domonkai.example.com'
    );
    assert.equal(
      controller.formatTelegramLinkSection('🌐 Live', 'https://landing.example.com'),
      '🌐 Live:\n - https://landing.example.com'
    );
    assert.equal(controller.formatTelegramLinkSection('🌐 Production URL', ''), '');
  });

  it('never deletes or penalizes user prompt messages sent across a local mac.app restart before password prompt', async () => {
    const previousPassword = configStore.runtimePassword;
    let agentInvoked = false;
    nextAgentBehavior = async () => {
      agentInvoked = true;
      return { conversationId: 'conv-reforward-1', response: 'Applied re-forwarded fix!' };
    };

    try {
      // Simulate local mac.app restart with a new session password while user is typing in Telegram
      configStore.setRuntimePassword('restarted-session-secret');
      mockTg.clearSent();
      mockTg.deletedMessages.length = 0;

      // 1) User sends a single-line prompt message right across the restart (before any auth prompt was shown)
      const inFlightPrompt = makeUserMsg('align header badge to right side of card');
      await controller.handleUpdate(inFlightPrompt);

      assert.equal(
        mockTg.deletedMessages.some((d) => d.messageId === inFlightPrompt.message.message_id),
        false,
        'User prompt sent across restart must NEVER be deleted from Telegram chat'
      );
      assert.equal(controller.getPasswordFailures(USER_ID), 0, 'Must NOT count as a failed password attempt');
      assert.equal(agentInvoked, false, 'Must NOT run workspace/agent actions while locked');
      assert.match(mockTg.lastSent().text, /Session requires authentication/);
      assert.match(mockTg.lastSent().text, /5\/5 attempts remaining/);
      assert.doesNotMatch(mockTg.lastSent().text, /Invalid password/);

      // 2) Even after auth prompt is shown, sending a multi-line prompt or photo/album is NEVER deleted or penalized
      mockTg.clearSent();
      const photoAlbumPart1 = makeUserMsg(undefined, {
        caption: '1. remove CLI ID\n2. keep gray checkmark',
        media_group_id: 'album-restart-1',
        photo: [{ file_id: 'ph-restart-1', width: 800, height: 600 }]
      });
      const photoAlbumPart2 = makeUserMsg(undefined, {
        media_group_id: 'album-restart-1',
        photo: [{ file_id: 'ph-restart-2', width: 800, height: 600 }]
      });
      await controller.handleUpdate(photoAlbumPart1);
      await controller.handleUpdate(photoAlbumPart2);

      assert.equal(
        mockTg.deletedMessages.some(
          (d) =>
            d.messageId === photoAlbumPart1.message.message_id ||
            d.messageId === photoAlbumPart2.message.message_id
        ),
        false,
        'Photo/multi-line prompt messages must NEVER be deleted'
      );
      assert.equal(controller.getPasswordFailures(USER_ID), 0);
      assert.equal(mockTg.sentMessages.length, 1, 'Multi-photo album posts only a single auth prompt below');

      // 3) Plain single-line wrong password attempt AFTER auth prompt IS deleted for privacy and counted
      const wrongAttempt = makeUserMsg('wrong-guess-123');
      await controller.handleUpdate(wrongAttempt);
      assert.ok(mockTg.deletedMessages.some((d) => d.messageId === wrongAttempt.message.message_id));
      assert.equal(controller.getPasswordFailures(USER_ID), 1);
      assert.match(mockTg.lastSentOrEdited().text, /Invalid password/);

      // 4) Correct password unlocks, and user can immediately re-forward their preserved prompt message!
      const correctAttempt = makeUserMsg('restarted-session-secret');
      await controller.handleUpdate(correctAttempt);
      assert.ok(mockTg.deletedMessages.some((d) => d.messageId === correctAttempt.message.message_id));
      assert.ok(configStore.isUserUnlocked(USER_ID));

      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      await controller.handleUpdate(makeCallback('chat:new:payments'));
      await controller.handleUpdate(
        makeUserMsg('align header badge to right side of card', { forward_date: 1700000100 })
      );
      await controller.waitForBackgroundTasks();
      assert.equal(agentInvoked, true, 'Re-forwarded prompt executes cleanly after unlocking');
    } finally {
      configStore.setRuntimePassword(previousPassword);
      controller.clearPasswordFailures(USER_ID);
      configStore.unlockUser(USER_ID, currentNow);
      await configStore.saveState();
    }
  });

  it('cleans up AGY_ERROR failure messages, renders Retry button, and retries last message with attachments', async () => {
    const raw503Error =
      'Agent finished with status ERROR: error: Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-high on the server)\n' +
      'AGY_ERROR: {"short_error":"UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-high on the server","status":"UNAVAILABLE","error_code":503,"code_kind":"http","retryable":true,"error_id":"0ffeec24-4f30-4142-b17e-68bd73b8afd4-7741-2010"}';

    assert.equal(
      formatAgentErrorForTelegram(raw503Error),
      'Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-high on the server)'
    );
    assert.equal(
      formatAgentErrorForTelegram(
        'Agent finished with status ERROR: AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Quota exceeded","status":"RESOURCE_EXHAUSTED","error_code":429}'
      ),
      'RESOURCE_EXHAUSTED (code 429): Quota exceeded'
    );

    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    mockTg.clearSent();

    // Attach a photo and send a prompt that fails twice with 503 before succeeding on second Retry
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        photo: [
          { file_id: 'retry_thumb', width: 100, height: 100 },
          { file_id: 'retry_hires_photo', width: 1200, height: 800 }
        ]
      })
    );
    assert.equal(configStore.getWorkspaceState('payments').pendingPhotos.length, 1);

    const capturedRuns = [];
    let attemptCount = 0;
    nextAgentBehavior = async (opts) => {
      attemptCount += 1;
      capturedRuns.push({
        prompt: opts.prompt,
        imagePaths: [...(opts.imagePaths || [])]
      });
      throw new Error(raw503Error);
    };

    mockTg.clearSent();
    const userPromptUpdate = makeUserMsg('Update portfolio hero animation');
    await controller.handleUpdate(userPromptUpdate);
    await controller.waitForBackgroundTasks();

    assert.equal(attemptCount, 1);
    assert.equal(capturedRuns[0].prompt, 'Update portfolio hero animation');
    assert.equal(capturedRuns[0].imagePaths.length, 1);

    const firstFailMsg = mockTg.lastSent();
    assert.match(firstFailMsg.text, /❌ <b>Agent failed in Payments Platform<\/b>/);
    assert.match(
      firstFailMsg.text,
      /Our servers are experiencing high traffic right now, please try again in a minute\./
    );
    assert.doesNotMatch(firstFailMsg.text, /Agent finished with status/i);
    assert.doesNotMatch(firstFailMsg.text, /AGY_ERROR:/i);
    assert.doesNotMatch(firstFailMsg.text, /Uncommitted edits from this run were cleaned up/i);
    assert.deepEqual(firstFailMsg.reply_markup?.inline_keyboard, [
      [{ text: '🔄 Retry', callback_data: 'agent:retry:payments' }]
    ]);

    // First Retry tap -> still 503 -> clears button on firstFailMsg and renders a fresh Retry button
    nextAgentBehavior = async (opts) => {
      attemptCount += 1;
      capturedRuns.push({
        prompt: opts.prompt,
        imagePaths: [...(opts.imagePaths || [])]
      });
      throw new Error(raw503Error);
    };
    await controller.handleUpdate(makeCallback('agent:retry:payments', firstFailMsg.message_id));
    await controller.waitForBackgroundTasks();

    assert.equal(attemptCount, 2);
    assert.equal(capturedRuns[1].prompt, 'Update portfolio hero animation');
    assert.equal(capturedRuns[1].imagePaths.length, 1);
    const secondFailMsg = mockTg.lastSent();
    assert.deepEqual(secondFailMsg.reply_markup?.inline_keyboard, [
      [{ text: '🔄 Retry', callback_data: 'agent:retry:payments' }]
    ]);

    // Second Retry tap -> succeeds with exact same prompt and photo attachment!
    nextAgentBehavior = async (opts) => {
      attemptCount += 1;
      capturedRuns.push({
        prompt: opts.prompt,
        imagePaths: [...(opts.imagePaths || [])]
      });
      return {
        conversationId: 'conv-retry-recovered',
        response: 'Portfolio hero animation updated successfully!'
      };
    };
    mockTg.clearSent();
    await controller.handleUpdate(makeCallback('agent:retry:payments', secondFailMsg.message_id));
    await controller.waitForBackgroundTasks();

    assert.equal(attemptCount, 3);
    assert.equal(capturedRuns[2].prompt, 'Update portfolio hero animation');
    assert.equal(capturedRuns[2].imagePaths.length, 1);
    assert.ok(
      mockTg.sentMessages.some((m) =>
        /Agent Response<\/b>[\s\S]*Portfolio hero animation updated successfully!/.test(m.text)
      )
    );
    assert.equal(configStore.getWorkspaceState('payments').lastFailedRequest, null);
  });

  it('starts queued messages reliably after AWAITING_OK_OR_REVERT confirm (both tap orders & across memory resets) and during/after Jenkins deploy', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    const ws = controller.getWorkspace('payments');
    const st = configStore.getWorkspaceState('payments');

    // ── Part 1A: AWAITING_OK_OR_REVERT -> send photo + text -> Queue Message -> Okay ──
    st.phase = 'AWAITING_OK_OR_REVERT';
    st.runningJenkins = null;
    st.messageQueue = [];
    st.lastError = 'stale transient cli warning';
    st.activeTurn = {
      id: 'turn-awaiting-ok-1',
      createdAt: currentNow.toISOString(),
      prompt: 'Previous deployed feature',
      commits: [],
      builds: []
    };
    await configStore.saveState();

    const executedRuns = [];
    nextAgentBehavior = async (opts) => {
      executedRuns.push({
        prompt: opts.prompt,
        imagePaths: [...(opts.imagePaths || [])]
      });
      return {
        conversationId: 'conv-after-ok-1',
        response: `Executed: ${opts.prompt}`
      };
    };

    mockTg.clearSent();
    // Send captionless photo followed by text prompt while in AWAITING_OK_OR_REVERT
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        photo: [{ file_id: 'ok_queue_photo_1', width: 1200, height: 800 }]
      })
    );
    await controller.handleUpdate(
      makeUserMsg('Add red SALE badge with tooltip next to plan currency')
    );

    const queueCards = mockTg.sentMessages.filter((m) =>
      m.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data?.startsWith('agent:queue:'))
    );
    const latestQueueCard = queueCards[queueCards.length - 1];
    assert.ok(latestQueueCard, 'Expected Queue Message card during AWAITING_OK_OR_REVERT');
    const queueBtn1 = latestQueueCard.reply_markup.inline_keyboard
      .flat()
      .find((b) => b.callback_data?.startsWith('agent:queue:'));

    // Simulate in-memory Map loss (e.g. bot reload) — persisted st.pendingQueueCandidates must still resolve!
    controller.pendingQueueCandidates.clear();

    await controller.handleUpdate(makeCallback(queueBtn1.callback_data, latestQueueCard.message_id));
    assert.equal(st.messageQueue.length, 1);
    assert.equal(st.messageQueue[0].photos.length, 1, 'Coalesced photo must be preserved on queued message');

    // Click Okay (ok:yes) -> queued message MUST start even if st.lastError had stale text!
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    await controller.waitForBackgroundTasks();

    assert.equal(executedRuns.length, 1, 'Queued message must start right after clicking Okay');
    assert.equal(executedRuns[0].prompt, 'Add red SALE badge with tooltip next to plan currency');
    assert.equal(executedRuns[0].imagePaths.length, 1);
    assert.equal(st.messageQueue.length, 0);
    assert.equal(st.phase, 'IDLE');

    // ── Part 1B: Race order — user clicks Okay FIRST, then clicks Queue Message ──
    st.phase = 'AWAITING_OK_OR_REVERT';
    st.activeTurn = {
      id: 'turn-awaiting-ok-2',
      createdAt: currentNow.toISOString(),
      prompt: 'Second deployed feature',
      commits: [],
      builds: []
    };
    await configStore.saveState();
    mockTg.clearSent();

    const raceUserUpdate = makeUserMsg('Run me even if Okay was tapped before Queue Message');
    await controller.handleUpdate(raceUserUpdate);
    const raceQueueCard = mockTg.sentMessages.find((m) =>
      m.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data?.startsWith('agent:queue:'))
    );
    const raceQueueBtn = raceQueueCard.reply_markup.inline_keyboard
      .flat()
      .find((b) => b.callback_data?.startsWith('agent:queue:'));

    // Tap Okay FIRST (workspace becomes IDLE), then tap Queue Message!
    await controller.handleUpdate(makeCallback('ok:yes:payments'));
    assert.equal(st.phase, 'IDLE');
    mockTg.clearSent();
    mockTg.deletedMessages.length = 0;
    await controller.handleUpdate(makeCallback(raceQueueBtn.callback_data, raceQueueCard.message_id));
    await controller.waitForBackgroundTasks();

    assert.equal(executedRuns.length, 2, 'Tapping Queue Message after Okay must start immediately instead of deadlocking');
    assert.equal(executedRuns[1].prompt, 'Run me even if Okay was tapped before Queue Message');
    assert.equal(st.messageQueue.length, 0);
    assert.ok(
      mockTg.deletedMessages.some((d) => d.messageId === raceQueueCard.message_id),
      'Must delete Queue Message prompt when starting immediately in IDLE'
    );
    assert.equal(
      mockTg.sentMessages.filter((m) => /Antigravity working…/.test(m.text)).length,
      1,
      'Must send only one combined working message on immediate queue start'
    );
    assert.ok(
      !mockTg.editedMessages.some((e) => /Starting queued message now/.test(e.text)),
      'Must NOT leave a duplicate edited queue card when starting immediately'
    );

    // ── Part 2A: Jenkins deploy prompt (AWAITING_JENKINS_CHOICE) -> add message -> Run Jenkins ──
    const deployCommit = {
      repoName: 'payments_gate',
      repoPath: coreRepo.cloneDir,
      branch: 'master',
      commitSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      shortSha: 'aaaa111',
      commitMessage: 'feat: initial jenkins turn',
      changedFiles: ['src/app.js'],
      pushed: true,
      jenkinsJob: 'Prod/payments/payments.example.com-GATE',
      deployEnabled: true
    };
    st.phase = 'AWAITING_JENKINS_CHOICE';
    st.accumulatedCommits = [deployCommit];
    st.activeTurn = {
      id: 'turn-jnk-prompt-1',
      createdAt: currentNow.toISOString(),
      prompt: 'Turn awaiting Jenkins deploy choice',
      commits: [deployCommit]
    };
    await configStore.saveState();
    mockTg.clearSent();
    mockJenkins.triggeredBuilds.length = 0;
    mockJenkins.setNextOutcome('SUCCESS', 'Build OK\nFinished: SUCCESS');

    // User adds a message while "Run Jenkins deploy?" is shown and clicks Queue Message
    await controller.handleUpdate(makeUserMsg('Start this task when Jenkins deploy runs'));
    const jnkPromptQueueCard = mockTg.sentMessages.find((m) =>
      m.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data?.startsWith('agent:queue:'))
    );
    const jnkPromptQueueBtn = jnkPromptQueueCard.reply_markup.inline_keyboard
      .flat()
      .find((b) => b.callback_data?.startsWith('agent:queue:'));
    await controller.handleUpdate(
      makeCallback(jnkPromptQueueBtn.callback_data, jnkPromptQueueCard.message_id)
    );
    assert.equal(st.messageQueue.length, 1);

    // User clicks "Yes, Run Jenkins" -> Jenkins triggers AND queued message starts!
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();

    assert.equal(mockJenkins.triggeredBuilds.length, 1, 'Jenkins deploy must run');
    assert.equal(executedRuns.length, 3, 'Queued message added on Jenkins deploy prompt must execute');
    assert.equal(executedRuns[2].prompt, 'Start this task when Jenkins deploy runs');
    assert.equal(st.accumulatedCommits.length, 0, 'Already-deployed commits must not leak into subsequent turns');

    // ── Part 2B: Parallel agent fails while Jenkins is running -> next queued message still starts! ──
    let releaseParallel1;
    const parallel1Gate = new Promise((resolve) => {
      releaseParallel1 = resolve;
    });
    st.phase = 'RUNNING_JENKINS';
    st.runningJenkins = {
      type: 'staging',
      phase: 'RUNNING_JENKINS',
      deployTargets: [{ jenkinsJob: 'Prod/payments/payments.example.com-GATE', branch: 'master' }],
      isAfterRevert: false,
      progressMsgId: null,
      chatId: CHAT_ID,
      startedAt: currentNow.toISOString()
    };
    st.activeTurn = {
      id: 'turn-deploying-bg',
      createdAt: currentNow.toISOString(),
      prompt: 'Background Jenkins turn',
      commits: [deployCommit]
    };
    await configStore.saveState();
    mockTg.clearSent();

    let parallelCallIdx = 0;
    nextAgentBehavior = async (opts) => {
      parallelCallIdx += 1;
      if (parallelCallIdx === 1) {
        await parallel1Gate;
        throw new Error('UNAVAILABLE (code 503): temporary overload');
      }
      executedRuns.push({ prompt: opts.prompt, imagePaths: [] });
      return {
        conversationId: 'conv-parallel-2',
        response: 'Second message during Jenkins completed!'
      };
    };

    // Add Message #1 while Jenkins is running (starts in parallel)
    await controller.handleUpdate(makeUserMsg('Parallel message 1 during Jenkins'));
    const p1Card = mockTg.lastSent();
    const p1Btn = p1Card.reply_markup.inline_keyboard[0][0];
    await controller.handleUpdate(makeCallback(p1Btn.callback_data, p1Card.message_id));
    assert.equal(st.phase, 'RUNNING_AGENT');

    // Add Message #2 while Jenkins + Parallel Message #1 are both running
    mockTg.clearSent();
    await controller.handleUpdate(makeUserMsg('Message 2 added while Jenkins and parallel agent run'));
    const p2Card = mockTg.lastSent();
    const p2Btn = p2Card.reply_markup.inline_keyboard[0][0];
    await controller.handleUpdate(makeCallback(p2Btn.callback_data, p2Card.message_id));
    assert.equal(st.messageQueue.length, 1);

    // Parallel Message #1 fails while st.runningJenkins is still active -> Message #2 MUST still start!
    releaseParallel1();
    await controller.waitForBackgroundTasks();

    assert.equal(executedRuns.length, 4, 'Second queued message during Jenkins must start even when first parallel run fails');
    assert.equal(executedRuns[3].prompt, 'Message 2 added while Jenkins and parallel agent run');

    // Clean up background Jenkins flag
    st.runningJenkins = null;
    st.deployingTurn = null;
    st.phase = 'IDLE';
    await configStore.saveState();
  });

  it('holds uploaded documents/files with a single Remove File button, waits for task message (including photos), and combines them into one agy run', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.pendingPhotos = [];
    await configStore.saveState();

    const capturedRuns = [];
    nextAgentBehavior = async (opts) => {
      capturedRuns.push({
        prompt: opts.prompt,
        imagePaths: [...(opts.imagePaths || [])]
      });
      return {
        conversationId: 'conv-doc-combined-1',
        response: 'Processed attached .doc file and screenshot together.'
      };
    };

    // 1) Auto-sent document upload (no caption) -> must NOT start agy, shows 1/10 + "up to 9 more" + single "🗑 Remove File" button
    mockTg.clearSent();
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        document: {
          file_id: 'doc_resume_1',
          file_name: 'My RESUME.doc',
          mime_type: 'application/msword'
        }
      })
    );
    await controller.waitForBackgroundTasks();

    assert.equal(capturedRuns.length, 0, 'Uploading a document without task text must NOT execute agy');
    assert.equal(st.pendingPhotos.length, 1);
    const docCard1 = mockTg.lastSent();
    assert.match(docCard1.text, /📎 <b>File attached \(1\/10\):<\/b> <code>My RESUME\.doc<\/code>/);
    assert.match(docCard1.text, /up to <b>9<\/b> more files or photos/i);
    assert.match(docCard1.text, /send your task message explaining what to do/i);
    assert.equal(docCard1.reply_markup?.inline_keyboard?.length, 1);
    assert.equal(docCard1.reply_markup.inline_keyboard[0].length, 1, 'Must have only ONE button on file message');
    assert.equal(docCard1.reply_markup.inline_keyboard[0][0].text, '🗑 Remove File');
    assert.match(docCard1.reply_markup.inline_keyboard[0][0].callback_data, /^file:rm:payments:f_/);

    // 2) Upload a 2nd document and test clicking "🗑 Remove File" removes only that 2nd file
    mockTg.clearSent();
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        document: {
          file_id: 'doc_extra_2',
          file_name: 'Draft.pdf',
          mime_type: 'application/pdf'
        }
      })
    );
    const docCard2 = mockTg.lastSent();
    assert.match(docCard2.text, /File attached \(2\/10\).*Draft\.pdf/);
    assert.match(docCard2.text, /up to <b>8<\/b> more files or photos/i);
    const rmBtn2 = docCard2.reply_markup.inline_keyboard[0][0];
    assert.equal(rmBtn2.text, '🗑 Remove File');

    await controller.handleUpdate(makeCallback(rmBtn2.callback_data, docCard2.message_id));
    assert.equal(st.pendingPhotos.length, 1, 'Only the clicked file should be removed');
    assert.equal(st.pendingPhotos[0].originalName, 'My RESUME.doc');
    assert.match(mockTg.lastSentOrEdited().text, /Removed attached file.*Draft\.pdf.*1\/10 still attached/);

    // 3) Second message has a screenshot photo + task caption -> combines My RESUME.doc + photo + task text!
    mockTg.clearSent();
    mockTg.clearedMarkupMessages.length = 0;
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        caption: 'Fix central directory zip error when parsing this .doc resume',
        photo: [{ file_id: 'err_screenshot_1', width: 1200, height: 800 }]
      })
    );
    await controller.waitForBackgroundTasks();

    assert.equal(capturedRuns.length, 1, 'agy must execute once task message arrives');
    assert.equal(capturedRuns[0].prompt, 'Fix central directory zip error when parsing this .doc resume');
    assert.equal(capturedRuns[0].imagePaths.length, 2, 'Must combine .doc file and screenshot photo');
    assert.match(capturedRuns[0].imagePaths[0], /\.doc$/);
    assert.match(capturedRuns[0].imagePaths[1], /\.jpg$/);
    assert.ok(
      mockTg.clearedMarkupMessages.some((m) => m.message_id === docCard1.message_id),
      'Remove File button on first file card must be cleared once execution starts'
    );

    // 4) Also verify: document -> captionless photo -> separate text message combines all 3 cleanly!
    mockTg.clearSent();
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        document: {
          file_id: 'doc_spec_3',
          file_name: 'Spec.docx',
          mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }
      })
    );
    await controller.handleUpdate(
      makeUserMsg(undefined, {
        photo: [{ file_id: 'ui_mockup_3', width: 1200, height: 800 }]
      })
    );
    assert.equal(capturedRuns.length, 1, 'Captionless photo after document must still wait for task text');
    const holdPhotoCard = mockTg.lastSent();
    assert.equal(holdPhotoCard.reply_markup.inline_keyboard.flat().length, 1);
    assert.equal(holdPhotoCard.reply_markup.inline_keyboard[0][0].text, '🗑 Remove File');

    await controller.handleUpdate(makeUserMsg('Implement spec with this UI mockup'));
    await controller.waitForBackgroundTasks();

    assert.equal(capturedRuns.length, 2);
    assert.equal(capturedRuns[1].prompt, 'Implement spec with this UI mockup');
    assert.equal(capturedRuns[1].imagePaths.length, 2);
    assert.match(capturedRuns[1].imagePaths[0], /\.docx$/);
    assert.match(capturedRuns[1].imagePaths[1], /\.jpg$/);
  });

  it('injects workspace buildRules into the agent prompt when configured', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    await configStore.saveState();

    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    const rules = 'repo-pkg is a non-deployable package. When repo-pkg changes, tag vX.Y.Z and update repo-app to require it.';
    ws.buildRules = rules;
    await configStore.saveConfig();

    const capturedPrompts = [];
    nextAgentBehavior = async (opts) => {
      capturedPrompts.push(opts.prompt);
      return {
        conversationId: 'conv-build-rules',
        response: 'Done with build rules.'
      };
    };

    try {
      await controller.handleUpdate(makeUserMsg('Update repo-pkg helper'));
      await controller.waitForBackgroundTasks();

      assert.equal(capturedPrompts.length, 1);
      assert.ok(
        capturedPrompts[0].includes('[Workspace Build & Repository Rules]:'),
        'Prompt must include build rules header'
      );
      assert.ok(
        capturedPrompts[0].includes(rules),
        'Prompt must include configured workspace buildRules text'
      );
      assert.ok(
        capturedPrompts[0].endsWith('Update repo-pkg helper'),
        'Prompt must preserve user prompt after build rules'
      );
    } finally {
      ws.buildRules = '';
      await configStore.saveConfig();
    }
  });

  it('handles Telegram messages to restart and update mac.app without triggering agent runs', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    await configStore.saveState();

    const controlEvents = [];
    const prevHook = controller.onMacControlAction;
    controller.onMacControlAction = (evt) => {
      controlEvents.push(evt);
    };

    let agentCalled = 0;
    nextAgentBehavior = async () => {
      agentCalled += 1;
      return { conversationId: 'conv-mac-ctl', response: 'Agent ran.' };
    };

    try {
      await controller.handleUpdate(makeUserMsg('restart mac.app'));
      assert.match(mockTg.lastSent().text, /Restarting AI MAC/);

      await controller.handleUpdate(makeUserMsg('/restart'));
      await controller.handleUpdate(makeUserMsg('update mac.app'));
      const expectedVersion = JSON.parse(
        fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
      ).version;
      assert.match(mockTg.lastSent().text, /Checking for AI MAC/);
      assert.ok(
        mockTg.lastSent().text.includes(`(<code>mac.app</code> v${expectedVersion})`),
        `Expected checking message to include current version v${expectedVersion}, got: ${mockTg.lastSent().text}`
      );

      await controller.handleUpdate(makeUserMsg('/update'));
      assert.deepEqual(
        controlEvents.map((e) => e.action),
        ['restart_app', 'restart_app', 'update_app', 'update_app']
      );
      assert.equal(agentCalled, 0, 'Direct restart/update messages must not invoke AI agent');

      // Standalone warning when neither onMacControlAction nor MAC_MANAGED_BY_APP=1 is set
      controller.onMacControlAction = null;
      const prevManaged = process.env.MAC_MANAGED_BY_APP;
      delete process.env.MAC_MANAGED_BY_APP;
      try {
        await controller.handleUpdate(makeUserMsg('restart mac.app'));
        assert.match(mockTg.lastSent().text, /running standalone/);
      } finally {
        if (prevManaged !== undefined) {
          process.env.MAC_MANAGED_BY_APP = prevManaged;
        }
      }

      // Longer coding prompt mentioning restart mac.app still goes to AI agent
      await controller.handleUpdate(makeUserMsg('Fix bug in SettingsView.swift and restart mac.app'));
      await controller.waitForBackgroundTasks();
      assert.equal(agentCalled, 1);
    } finally {
      controller.onMacControlAction = prevHook;
    }
  });

  it('supports Project Settings Hub (model, message history, go to chat, branch prompt + multi-repo typo suggestions + master fallback when working)', async () => {
    const tmpBranchRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-proj-settings-'));
    try {
      // Multi-repo workspace: repoA has `feature/payments` and `master`; repoB has `feature/checkout` and `master` (no `feature/payments`)
      const createdA = await createBareAndClonedRepo(tmpBranchRoot, 'svc_core', '', {
        branchName: 'master'
      });
      const createdB = await createBareAndClonedRepo(tmpBranchRoot, 'svc_web', '', {
        branchName: 'master'
      });
      await runGit(createdA.cloneDir, ['checkout', '-b', 'feature/payments']);
      await runGit(createdA.cloneDir, ['push', '-u', 'origin', 'feature/payments']);
      await runGit(createdA.cloneDir, ['checkout', 'master']);

      await runGit(createdB.cloneDir, ['checkout', '-b', 'feature/checkout']);
      await runGit(createdB.cloneDir, ['push', '-u', 'origin', 'feature/checkout']);
      await runGit(createdB.cloneDir, ['checkout', 'master']);

      const branchWs = {
        id: 'multi-branch-ws',
        label: 'Multi Repo App',
        path: createdA.workRoot,
        model: 'gemini-4-carbon-high',
        modelLevel: 'high',
        engine: 'agy',
        ciProvider: 'none',
        repos: [
          { name: 'svc_core', path: createdA.cloneDir, branch: 'master', deployEnabled: false },
          { name: 'svc_web', path: createdB.cloneDir, branch: 'master', deployEnabled: false }
        ]
      };
      configStore.config.workspaces.push(branchWs);
      await configStore.saveConfig();

      // 1. Open Settings -> clean header + project-only button text with 🛠️ emoji
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('/settings'));
      const settingsMsg = mockTg.lastSent();
      assert.match(settingsMsg.text, /Settings/);
      assert.doesNotMatch(settingsMsg.text, /Gemini 4 Carbon|AI Model Settings/);
      const multiBtn = settingsMsg.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data === 'cfg:ws:multi-branch-ws');
      assert.ok(multiBtn);
      assert.equal(multiBtn.text, '🛠️ Multi Repo App');

      // 2. Enter Project Settings Hub -> shows ⚙️ Settings + workspace hashtag + AI Model, Message History, Branch, Go to Chat, Multi/Single toggle
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:ws:multi-branch-ws', settingsMsg.message_id));
      const hubMsg = mockTg.lastSentOrEdited();
      assert.match(hubMsg.text, /⚙️ <b>Settings<\/b>\n\n<b>Multi Repo App<\/b> #multi_branch_ws\n\n/);
      assert.match(hubMsg.text, /AI Model:/);
      assert.match(hubMsg.text, /Message History:/);
      assert.match(hubMsg.text, /Branch:.*master/);
      assert.match(hubMsg.text, /Deploy Mode:/);
      const hubCbs = hubMsg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
      assert.deepEqual(hubCbs, [
        'cfg:mdl:multi-branch-ws',
        'cfg:hist:multi-branch-ws',
        'cfg:br:multi-branch-ws',
        'cfg:chat:multi-branch-ws',
        'cfg:env:multi-branch-ws',
        'cfg:menu'
      ]);
      assert.deepEqual(
        hubMsg.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
        [
          ['cfg:mdl:multi-branch-ws', 'cfg:hist:multi-branch-ws'],
          ['cfg:br:multi-branch-ws', 'cfg:chat:multi-branch-ws'],
          ['cfg:env:multi-branch-ws', 'cfg:menu']
        ],
        'Project settings must keep Single/Multi and Back on the same 2-column row'
      );

      // 3. Enter AI Model from Project Settings -> Back returns cleanly to Project Settings
      await controller.handleUpdate(makeCallback('cfg:mdl:multi-branch-ws', hubMsg.message_id));
      const mdlStep1 = mockTg.lastSentOrEdited();
      const step1Back = mdlStep1.reply_markup.inline_keyboard.flat().pop();
      assert.equal(step1Back.callback_data, 'cfg:ws:multi-branch-ws');

      // 4. Message History -> clicking Message History directly shows latest 20 compressed messages (with commit data & file export button), no count picker!
      const branchSt = configStore.getWorkspaceState('multi-branch-ws');
      branchSt.history = [
        {
          id: 'turn_hist_1',
          createdAt: '2026-12-18T05:10:00.000Z',
          finishedAt: '2026-12-18T05:11:15.000Z',
          prompt: 'Implement checkout webhook retry handling',
          user: '@maksim',
          agentResponse: 'Added idempotency key check and retry backoff.',
          commits: [
            {
              repoName: 'svc_core',
              branch: 'master',
              shortSha: 'a1b2c3d',
              commitSha: 'a1b2c3d4e5f6',
              commitMessage: 'feat: add webhook retry backoff',
              changedFiles: ['src/webhook.php', 'tests/WebhookTest.php']
            }
          ],
          outcome: 'CONFIRMED_PROD_DEPLOYED'
        }
      ];
      await configStore.saveState();

      await controller.handleUpdate(makeCallback('cfg:ws:multi-branch-ws', mdlStep1.message_id));
      const refreshedHubMsg = mockTg.lastSentOrEdited();
      assert.match(refreshedHubMsg.text, /Message History:.*20 messages/);

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:hist:multi-branch-ws', refreshedHubMsg.message_id));
      const histOutputMsg = mockTg.sentMessages.find((m) =>
        /Message History — Multi Repo App \(Latest 1 of 1\)/.test(m.text)
      );
      assert.ok(histOutputMsg, 'Clicking Message History must directly send compressed messages');
      assert.match(histOutputMsg.text, /Implement checkout webhook retry handling/);
      assert.match(histOutputMsg.text, /Added idempotency key check/);
      assert.match(histOutputMsg.text, /a1b2c3d/);
      assert.match(histOutputMsg.text, /svc_core/);
      assert.match(mockTg.lastSent().text, /⚙️ <b>Settings<\/b>\n\n<b>Multi Repo App<\/b> #multi_branch_ws\n/);

      // Clicking Full History & Commits File sends downloadable .md document with complete commit data
      const fileBtn = histOutputMsg.reply_markup?.inline_keyboard
        ?.flat()
        ?.find((b) => b.callback_data === 'hist:file:multi-branch-ws');
      assert.ok(fileBtn, 'Expected Full History & Commits File button');
      await controller.handleUpdate(makeCallback(fileBtn.callback_data, histOutputMsg.message_id));
      assert.equal(mockTg.sentDocuments.length, 1);
      assert.match(mockTg.sentDocuments[0].document.file_name, /multi-branch-ws-history-latest-1\.md/);
      assert.match(mockTg.sentDocuments[0].document.content, /a1b2c3d4e5f6/);
      assert.match(mockTg.sentDocuments[0].document.content, /src\/webhook\.php/);

      const settingsAfterHist = mockTg.sentMessages.findLast((m) =>
        /⚙️ <b>Settings<\/b>\n\n<b>Multi Repo App<\/b>/.test(m.text)
      );
      assert.ok(settingsAfterHist);

      // 5. Branch -> enter typo `feture/paymnt` -> suggests `feature/payments` -> tap suggestion -> missing in svc_web -> confirm fallback to master
      await controller.handleUpdate(
        makeCallback('cfg:br:multi-branch-ws', settingsAfterHist.message_id)
      );
      const branchPrompt = mockTg.lastSentOrEdited();
      assert.match(branchPrompt.text, /Reply with the branch name/);

      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('feture/paymnt'));
      const typoWarn = mockTg.lastSentOrEdited();
      assert.match(typoWarn.text, /not found in all repos/i);
      assert.match(typoWarn.text, /Suggested fixes/);
      const fixBtns = typoWarn.reply_markup.inline_keyboard.flat();
      const payFixBtn = fixBtns.find((b) => b.text.includes('feature/payments'));
      assert.ok(payFixBtn, 'Closest matching branch feature/payments must be suggested');

      // Tapping suggested fix checks across all repos: found in svc_core, missing in svc_web
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback(payFixBtn.callback_data, typoWarn.message_id));
      const partialWarn = mockTg.lastSentOrEdited();
      assert.match(partialWarn.text, /Found in \(1\/2\).*svc_core/);
      assert.match(partialWarn.text, /Missing in \(1\/2\).*svc_web/);
      const forceBtn = partialWarn.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data === 'cfg:brforce:multi-branch-ws');
      assert.ok(forceBtn);

      await controller.handleUpdate(makeCallback(forceBtn.callback_data, partialWarn.message_id));
      assert.equal(branchWs.branch, 'feature/payments');
      assert.equal(branchWs.repos.find((r) => r.name === 'svc_core').branch, 'feature/payments');
      assert.equal(branchWs.repos.find((r) => r.name === 'svc_web').branch, 'master');
      assert.match(mockTg.lastSentOrEdited().text, /Branch:.*feature\/payments/);

      // 6. Click Go to Chat -> switches active workspace and shows Workspace Selected
      await controller.handleUpdate(
        makeCallback('cfg:chat:multi-branch-ws', mockTg.lastSentOrEdited().message_id)
      );
      assert.equal(configStore.getUserSession(USER_ID).selectedWorkspaceId, 'multi-branch-ws');
      assert.match(mockTg.lastSent().text, /Multi Repo App/);

      // 7. When working, repo with branch checks out `feature/payments` and missing repo uses `master`
      await runGit(createdB.cloneDir, ['checkout', 'feature/checkout']);
      nextAgentBehavior = async () => ({
        conversationId: 'conv-branch-run',
        response: 'Checked branch behavior.'
      });
      await controller.handleUpdate(makeUserMsg('Verify working branch per repo'));
      await controller.waitForBackgroundTasks();

      const { stdout: curA } = await runGit(createdA.cloneDir, ['branch', '--show-current']);
      const { stdout: curB } = await runGit(createdB.cloneDir, ['branch', '--show-current']);
      assert.equal(curA.trim(), 'feature/payments');
      assert.equal(curB.trim(), 'master');
      assert.equal(branchWs.repos.find((r) => r.name === 'svc_core').branch, 'feature/payments');
      assert.equal(branchWs.repos.find((r) => r.name === 'svc_web').branch, 'master');
    } finally {
      configStore.config.workspaces = configStore.config.workspaces.filter(
        (w) => w.id !== 'multi-branch-ws'
      );
      await configStore.saveConfig();
      await fsp.rm(tmpBranchRoot, { recursive: true, force: true });
    }
  });

  it('custom workspace branch: creates branch on edited missing repo, leaves untouched repo on master, and deploys matching VERSION per repo', async () => {
    const tmpCustomRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-custom-branch-deploy-'));
    try {
      const repoCore = await createBareAndClonedRepo(tmpCustomRoot, 'svc_core', '', {
        branchName: 'master'
      });
      const repoWeb = await createBareAndClonedRepo(tmpCustomRoot, 'svc_web', '', {
        branchName: 'master'
      });
      const repoUnchanged = await createBareAndClonedRepo(tmpCustomRoot, 'svc_unchanged', '', {
        branchName: 'master'
      });

      // Only svc_core has `feature/payments` initially
      await runGit(repoCore.cloneDir, ['checkout', '-b', 'feature/payments']);
      await fsp.writeFile(path.join(repoCore.cloneDir, 'core.txt'), 'init-core-feature\n', 'utf8');
      await runGit(repoCore.cloneDir, ['add', 'core.txt']);
      await runGit(repoCore.cloneDir, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'init feature/payments in core'
      ]);
      await runGit(repoCore.cloneDir, ['push', '-u', 'origin', 'feature/payments']);
      await runGit(repoCore.cloneDir, ['checkout', 'master']);

      const webMasterShaBefore = (await runGit(repoWeb.cloneDir, ['rev-parse', 'master'])).stdout.trim();

      const customWs = {
        id: 'custom-br-deploy-ws',
        name: 'Custom Branch Deploy App',
        label: 'Custom Branch Deploy App',
        path: repoCore.workRoot,
        branch: 'feature/payments',
        model: 'gemini-4-carbon-high',
        modelLevel: 'high',
        engine: 'agy',
        ciProvider: 'jenkins',
        environmentMode: 'multi',
        jenkinsJobs: ['job-core-staging', 'job-web-staging', 'job-unchanged-staging'],
        prodJenkinsJobs: ['job-core-prod', 'job-web-prod', 'job-unchanged-prod'],
        autoApproveCommits: false,
        repos: [
          {
            name: 'svc_core',
            path: repoCore.cloneDir,
            branch: 'master',
            deployEnabled: true,
            jenkinsJobs: ['job-core-staging'],
            prodJenkinsJobs: ['job-core-prod']
          },
          {
            name: 'svc_web',
            path: repoWeb.cloneDir,
            branch: 'master',
            deployEnabled: true,
            jenkinsJobs: ['job-web-staging'],
            prodJenkinsJobs: ['job-web-prod']
          },
          {
            name: 'svc_unchanged',
            path: repoUnchanged.cloneDir,
            branch: 'master',
            deployEnabled: true,
            jenkinsJobs: ['job-unchanged-staging'],
            prodJenkinsJobs: ['job-unchanged-prod']
          }
        ]
      };
      configStore.config.workspaces.push(customWs);
      await configStore.saveConfig();

      await controller.handleUpdate(makeCallback('cfg:chat:custom-br-deploy-ws'));

      // AI modifies svc_core and svc_web, leaving svc_unchanged clean
      mockTg.clearSent();
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(repoCore.cloneDir, 'core.txt'), 'updated-core\n', 'utf8');
        await fsp.writeFile(path.join(repoWeb.cloneDir, 'README.md'), 'updated-web-for-feature\n', 'utf8');
        return {
          conversationId: 'conv-custom-br-deploy',
          response: 'Updated svc_core and svc_web.'
        };
      };

      await controller.handleUpdate(makeUserMsg('Implement payments change across needed repos'));
      await controller.waitForBackgroundTasks();

      // Untouched repo remained on master, core switched to feature/payments
      assert.equal((await runGit(repoCore.cloneDir, ['branch', '--show-current'])).stdout.trim(), 'feature/payments');
      assert.equal((await runGit(repoUnchanged.cloneDir, ['branch', '--show-current'])).stdout.trim(), 'master');

      const commitPrompt = mockTg.lastSent();
      assert.match(commitPrompt.text, /svc_core.*feature\/payments/);
      assert.match(commitPrompt.text, /svc_web.*feature\/payments.*new branch/);
      const yesBtn = commitPrompt.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data === 'cmt:yes:custom-br-deploy-ws');
      assert.ok(yesBtn);
      assert.equal(yesBtn.text, '✅ Yes (feature/payments)');

      // Confirm commit -> creates feature/payments on svc_web while preserving svc_web master; leaves svc_unchanged without branch
      mockJenkins.triggeredBuilds.length = 0;
      await controller.handleUpdate(makeCallback(yesBtn.callback_data, commitPrompt.message_id));

      assert.equal((await runGit(repoWeb.cloneDir, ['branch', '--show-current'])).stdout.trim(), 'feature/payments');
      assert.equal((await runGit(repoWeb.cloneDir, ['rev-parse', 'master'])).stdout.trim(), webMasterShaBefore);
      assert.ok(
        (await runGit(repoWeb.bareDir, ['branch'])).stdout.includes('feature/payments'),
        'feature/payments must be pushed to svc_web origin'
      );
      assert.ok(
        !(await runGit(repoUnchanged.cloneDir, ['branch', '-a'])).stdout.includes('feature/payments'),
        'feature/payments must NOT be created in untouched svc_unchanged repo'
      );

      // Staging prompt shows Run Matched (both on feature/payments) and Run All (mixes feature/payments + master for svc_unchanged)
      const jnkPrompt = mockTg.lastSent();
      assert.match(jnkPrompt.text, /job-core-staging.*VERSION=<code>feature\/payments<\/code>/);
      assert.match(jnkPrompt.text, /job-web-staging.*VERSION=<code>feature\/payments<\/code>/);

      const runAllBtn = jnkPrompt.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data === 'jnk:all:custom-br-deploy-ws');
      assert.ok(runAllBtn);

      await controller.handleUpdate(makeCallback(runAllBtn.callback_data, jnkPrompt.message_id));
      await controller.waitForBackgroundTasks();

      const stagingByJob = Object.fromEntries(
        mockJenkins.triggeredBuilds
          .filter((t) => t.jobName.endsWith('-staging'))
          .map((t) => [t.jobName, t.version])
      );
      assert.deepEqual(stagingByJob, {
        'job-core-staging': 'feature/payments',
        'job-web-staging': 'feature/payments',
        'job-unchanged-staging': 'master'
      });

      // Working in custom branch (`feature/payments` != master/main) MUST skip Production deploy
      const okPrompt = mockTg.lastSent();
      assert.match(okPrompt.text, /Staging Jenkins Deploy Succeeded!/);
      assert.match(okPrompt.text, /Production deploy skipped \(custom branch: <code>feature\/payments<\/code>\)/);
      const okButtons = okPrompt.reply_markup.inline_keyboard.flat();
      assert.equal(
        okButtons.find((b) => String(b.callback_data || '').startsWith('ok:prod')),
        undefined,
        'Production deploy button must NOT be shown on custom branch'
      );
      const confirmBtn = okButtons.find((b) => b.callback_data === 'ok:yes:custom-br-deploy-ws');
      assert.ok(confirmBtn);

      mockJenkins.triggeredBuilds.length = 0;
      await controller.handleUpdate(makeCallback(confirmBtn.callback_data, okPrompt.message_id));
      await controller.waitForBackgroundTasks();

      assert.equal(
        mockJenkins.triggeredBuilds.length,
        0,
        'No production Jenkins builds may run when working in custom branch'
      );
      assert.match(mockTg.lastSent().text, /Confirmed changes.*skipped production deploy/);
    } finally {
      configStore.config.workspaces = configStore.config.workspaces.filter(
        (w) => w.id !== 'custom-br-deploy-ws'
      );
      await configStore.saveConfig();
      await fsp.rm(tmpCustomRoot, { recursive: true, force: true });
    }
  });

  it('composer child branch dependencies: updates require/require-dev to child dev-<branch>, preserves unrelated/master packages, and skips prod on autoApprove', async () => {
    const tmpComposerRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-composer-branch-'));
    try {
      const repoLibA = await createBareAndClonedRepo(tmpComposerRoot, 'pkg_lib_a', '', {
        branchName: 'master'
      });
      const repoLibB = await createBareAndClonedRepo(tmpComposerRoot, 'pkg_lib_b', '', {
        branchName: 'master'
      });
      const repoApp = await createBareAndClonedRepo(tmpComposerRoot, 'pkg_app', '', {
        branchName: 'master'
      });
      const repoLegacy = await createBareAndClonedRepo(tmpComposerRoot, 'pkg_legacy', '', {
        branchName: 'master'
      });

      const writeAndCommitComposer = async (dir, jsonObj, msg) => {
        await fsp.writeFile(
          path.join(dir, 'composer.json'),
          JSON.stringify(jsonObj, null, 4) + '\n',
          'utf8'
        );
        await runGit(dir, ['add', 'composer.json']);
        await runGit(dir, [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-m',
          msg
        ]);
        await runGit(dir, ['push', 'origin', 'HEAD']);
      };

      await writeAndCommitComposer(repoLibA.cloneDir, { name: 'domonk/lib-a' }, 'add composer lib-a');
      await writeAndCommitComposer(repoLibB.cloneDir, { name: 'domonk/lib-b' }, 'add composer lib-b');
      await writeAndCommitComposer(
        repoApp.cloneDir,
        {
          name: 'domonk/app',
          require: {
            php: '^8.3',
            'domonk/lib-a': 'dev-master',
            'domonk/lib-b': '^1.0'
          }
        },
        'add composer app'
      );
      await writeAndCommitComposer(
        repoLegacy.cloneDir,
        {
          name: 'domonk/legacy',
          require: {
            'domonk/lib-a': '^2.0'
          }
        },
        'add composer legacy'
      );

      // Only lib-a has `feature/payments` initially
      await runGit(repoLibA.cloneDir, ['checkout', '-b', 'feature/payments']);
      await runGit(repoLibA.cloneDir, ['push', '-u', 'origin', 'feature/payments']);
      await runGit(repoLibA.cloneDir, ['checkout', 'master']);

      const composerWs = {
        id: 'composer-branch-ws',
        name: 'Composer Multi App',
        label: 'Composer Multi App',
        path: repoApp.workRoot,
        branch: 'feature/payments',
        model: 'gemini-4-carbon-high',
        modelLevel: 'high',
        engine: 'agy',
        ciProvider: 'jenkins',
        environmentMode: 'multi',
        jenkinsJobs: ['job-composer-app-staging'],
        prodJenkinsJobs: ['job-composer-app-prod'],
        autoApproveCommits: true,
        repos: [
          {
            name: 'pkg_lib_a',
            path: repoLibA.cloneDir,
            branch: 'master',
            deployEnabled: false
          },
          {
            name: 'pkg_lib_b',
            path: repoLibB.cloneDir,
            branch: 'master',
            deployEnabled: false
          },
          {
            name: 'pkg_app',
            path: repoApp.cloneDir,
            branch: 'master',
            deployEnabled: true,
            jenkinsJobs: ['job-composer-app-staging'],
            prodJenkinsJobs: ['job-composer-app-prod']
          },
          {
            name: 'pkg_legacy',
            path: repoLegacy.cloneDir,
            branch: 'master',
            deployEnabled: false
          }
        ]
      };
      configStore.config.workspaces.push(composerWs);
      await configStore.saveConfig();

      await controller.handleUpdate(makeCallback('cfg:chat:composer-branch-ws'));

      let seenPrompt = '';
      nextAgentBehavior = async ({ prompt }) => {
        seenPrompt = prompt;
        // AI edits only README.md in pkg_app (which lacked feature/payments initially)
        await fsp.writeFile(path.join(repoApp.cloneDir, 'README.md'), 'app-change\n', 'utf8');
        return {
          conversationId: 'conv-composer-branch',
          response: 'Updated pkg_app.'
        };
      };

      mockJenkins.triggeredBuilds.length = 0;
      mockJenkins.setNextOutcome('SUCCESS', 'Staging built cleanly!\nFinished: SUCCESS');
      await controller.handleUpdate(makeUserMsg('Update app using new lib-a feature'));
      await controller.waitForBackgroundTasks();

      // Prompt included Composer workspace child branch dependency instruction
      assert.match(seenPrompt, /\[Composer Workspace Branch Dependencies\]:/);
      assert.match(seenPrompt, /domonk\/lib-a.*dev-feature\/payments/);

      // pkg_app moved onto created branch `feature/payments` and updated composer.json automatically
      assert.equal(
        (await runGit(repoApp.cloneDir, ['branch', '--show-current'])).stdout.trim(),
        'feature/payments'
      );
      const updatedAppComposer = JSON.parse(
        await fsp.readFile(path.join(repoApp.cloneDir, 'composer.json'), 'utf8')
      );
      assert.equal(updatedAppComposer.require['domonk/lib-a'], 'dev-feature/payments');
      assert.equal(updatedAppComposer.require['domonk/lib-b'], '^1.0');
      assert.equal(updatedAppComposer.require.php, '^8.3');

      // pkg_legacy (no branch, no edits) stayed on master with untouched composer.json
      assert.equal(
        (await runGit(repoLegacy.cloneDir, ['branch', '--show-current'])).stdout.trim(),
        'master'
      );
      const legacyComposer = JSON.parse(
        await fsp.readFile(path.join(repoLegacy.cloneDir, 'composer.json'), 'utf8')
      );
      assert.equal(legacyComposer.require['domonk/lib-a'], '^2.0');

      // Auto-approve triggered Staging on `feature/payments` and SKIPPED Production!
      assert.deepEqual(
        mockJenkins.triggeredBuilds.map((b) => ({ jobName: b.jobName, version: b.version })),
        [{ jobName: 'job-composer-app-staging', version: 'feature/payments' }]
      );
      assert.match(
        mockTg.lastSent().text,
        /Production deploy skipped \(custom branch: <code>feature\/payments<\/code>\)/
      );
    } finally {
      configStore.config.workspaces = configStore.config.workspaces.filter(
        (w) => w.id !== 'composer-branch-ws'
      );
      await configStore.saveConfig();
      await fsp.rm(tmpComposerRoot, { recursive: true, force: true });
    }
  });

  it('Auto Continue button before Stop Agent auto-commits through queue and auto-triggers Staging Jenkins (multi) and Jenkins (single)', async () => {
    const tmpAutoContRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-autocont-'));
    try {
      const multiRepo = await createBareAndClonedRepo(tmpAutoContRoot, 'ac_multi', '', {
        branchName: 'master'
      });
      const singleRepo = await createBareAndClonedRepo(tmpAutoContRoot, 'ac_single', '', {
        branchName: 'master'
      });

      const multiWs = {
        id: 'autocont-multi-ws',
        name: 'AutoContinue Multi',
        label: 'AutoContinue Multi',
        path: multiRepo.workRoot,
        branch: 'master',
        model: 'gemini-4-carbon-high',
        modelLevel: 'high',
        engine: 'agy',
        ciProvider: 'jenkins',
        environmentMode: 'multi',
        jenkinsJobs: ['job-ac-staging'],
        prodJenkinsJobs: ['job-ac-prod'],
        autoApproveCommits: false,
        repos: [
          {
            name: 'ac_multi',
            path: multiRepo.cloneDir,
            branch: 'master',
            deployEnabled: true,
            jenkinsJobs: ['job-ac-staging'],
            prodJenkinsJobs: ['job-ac-prod']
          }
        ]
      };
      const singleWs = {
        id: 'autocont-single-ws',
        name: 'AutoContinue Single',
        label: 'AutoContinue Single',
        path: singleRepo.workRoot,
        branch: 'master',
        model: 'gemini-4-carbon-high',
        modelLevel: 'high',
        engine: 'agy',
        ciProvider: 'jenkins',
        environmentMode: 'single',
        jenkinsJobs: ['job-ac-single'],
        autoApproveCommits: false,
        repos: [
          {
            name: 'ac_single',
            path: singleRepo.cloneDir,
            branch: 'master',
            deployEnabled: true,
            jenkinsJobs: ['job-ac-single']
          }
        ]
      };
      configStore.config.workspaces.push(multiWs, singleWs);
      await configStore.saveConfig();

      // ── Part 1: Multi-environment with queued message ──
      await controller.handleUpdate(makeCallback('cfg:chat:autocont-multi-ws'));

      let releaseTurn1;
      const turn1Gate = new Promise((res) => {
        releaseTurn1 = res;
      });
      let turnCallCount = 0;

      nextAgentBehavior = async () => {
        turnCallCount += 1;
        if (turnCallCount === 1) {
          await turn1Gate;
          await fsp.writeFile(path.join(multiRepo.cloneDir, 'README.md'), 'step1\n', 'utf8');
          return { conversationId: 'conv-ac-1', response: 'Step 1 done.' };
        }
        if (turnCallCount === 2) {
          await fsp.writeFile(path.join(multiRepo.cloneDir, 'README.md'), 'step2\n', 'utf8');
          return { conversationId: 'conv-ac-1', response: 'Step 2 done.' };
        }
        await fsp.writeFile(path.join(multiRepo.cloneDir, 'README.md'), 'step3\n', 'utf8');
        return { conversationId: 'conv-ac-1', response: 'Step 3 done.' };
      };

      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Task 1'));
      await new Promise((r) => setTimeout(r, 40));

      const workingMsg1 = mockTg.sentMessages.find((m) => /Antigravity working/.test(m.text));
      assert.ok(workingMsg1);
      assert.deepEqual(
        workingMsg1.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
        [['agent:autocont:autocont-multi-ws'], ['agent:stop:autocont-multi-ws']]
      );

      // Queue Task 2 and Task 3 while Task 1 is running
      await controller.handleUpdate(makeUserMsg('Task 2 queued'));
      const qPromptMsg2 = mockTg.lastSent();
      const qBtn2 = qPromptMsg2.reply_markup.inline_keyboard
        .flat()
        .find((b) => String(b.callback_data || '').startsWith('agent:queue:autocont-multi-ws:'));
      assert.ok(qBtn2);
      await controller.handleUpdate(makeCallback(qBtn2.callback_data, qPromptMsg2.message_id));
      const queuedCard2 = mockTg.lastSentOrEdited();
      assert.match(queuedCard2.text, /Message queued \(#1\)/);
      assert.deepEqual(
        queuedCard2.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
        [
          ['agent:autocont:autocont-multi-ws'],
          [queuedCard2.reply_markup.inline_keyboard[1][0].callback_data]
        ]
      );
      assert.equal(queuedCard2.reply_markup.inline_keyboard[0][0].text, '⚡ Auto Continue');
      assert.equal(queuedCard2.reply_markup.inline_keyboard[1][0].text, '🗑 Remove from Queue');

      await controller.handleUpdate(makeUserMsg('Task 3 queued'));
      const qPromptMsg3 = mockTg.lastSent();
      const qBtn3 = qPromptMsg3.reply_markup.inline_keyboard
        .flat()
        .find((b) => String(b.callback_data || '').startsWith('agent:queue:autocont-multi-ws:'));
      assert.ok(qBtn3);
      await controller.handleUpdate(makeCallback(qBtn3.callback_data, qPromptMsg3.message_id));
      const queuedCard3 = mockTg.lastSentOrEdited();
      assert.match(queuedCard3.text, /Message queued \(#2\)/);
      assert.equal(configStore.getWorkspaceState('autocont-multi-ws').messageQueue.length, 2);

      // Tap Auto Continue directly on the queued message (#1) card -> syncs ALL cards to ON
      await controller.handleUpdate(
        makeCallback('agent:autocont:autocont-multi-ws', queuedCard2.message_id)
      );
      assert.equal(configStore.getWorkspaceState('autocont-multi-ws').autoContinue, true);
      const updatedWorkingMarkup = mockTg.clearedMarkupMessages.find(
        (m) => m.message_id === workingMsg1.message_id && m.reply_markup?.inline_keyboard?.length > 0
      );
      const updatedQueuedMarkup = mockTg.clearedMarkupMessages.find(
        (m) => m.message_id === queuedCard2.message_id && m.reply_markup?.inline_keyboard?.length > 0
      );
      const updatedQueuedMarkup3 = mockTg.clearedMarkupMessages.find(
        (m) => m.message_id === queuedCard3.message_id && m.reply_markup?.inline_keyboard?.length > 0
      );
      assert.ok(updatedWorkingMarkup);
      assert.ok(updatedQueuedMarkup);
      assert.ok(updatedQueuedMarkup3);
      assert.match(updatedWorkingMarkup.reply_markup.inline_keyboard[0][0].text, /Auto Continue: ON/);
      assert.match(updatedQueuedMarkup.reply_markup.inline_keyboard[0][0].text, /Auto Continue: ON/);
      assert.match(updatedQueuedMarkup3.reply_markup.inline_keyboard[0][0].text, /Auto Continue: ON/);

      mockJenkins.triggeredBuilds.length = 0;
      mockJenkins.setNextOutcome('SUCCESS', 'Staging OK!\nFinished: SUCCESS');
      releaseTurn1();
      await controller.waitForBackgroundTasks();

      // Both queued runs executed, and each queued status card showed Auto Continue before Stop Agent
      const queuedWorkingMsgs = mockTg.sentMessages.filter((m) => /Queued Request \(#/.test(m.text));
      assert.equal(queuedWorkingMsgs.length, 2);
      for (const qwm of queuedWorkingMsgs) {
        assert.deepEqual(
          qwm.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
          [['agent:autocont:autocont-multi-ws'], ['agent:stop:autocont-multi-ws']]
        );
      }

      // After last queued task finished & committed, automatically ran Staging Jenkins (NOT Production)
      assert.equal(turnCallCount, 3);
      assert.deepEqual(
        mockJenkins.triggeredBuilds.map((b) => b.jobName),
        ['job-ac-staging']
      );
      assert.equal(configStore.getWorkspaceState('autocont-multi-ws').phase, 'AWAITING_OK_OR_REVERT');
      assert.equal(configStore.getWorkspaceState('autocont-multi-ws').autoContinue, false);

      // Clean up multi workspace back to IDLE
      await controller.handleUpdate(makeCallback('ok:yes:autocont-multi-ws'));
      assert.equal(configStore.getWorkspaceState('autocont-multi-ws').phase, 'IDLE');

      // ── Part 2: Single-environment without queued messages ──
      await controller.handleUpdate(makeCallback('cfg:chat:autocont-single-ws'));
      let releaseSingleTurn;
      const singleGate = new Promise((res) => {
        releaseSingleTurn = res;
      });
      nextAgentBehavior = async () => {
        await singleGate;
        await fsp.writeFile(path.join(singleRepo.cloneDir, 'README.md'), 'single-ac\n', 'utf8');
        return { conversationId: 'conv-ac-single', response: 'Single step done.' };
      };

      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('Single env task'));
      await new Promise((r) => setTimeout(r, 40));

      const singleWorking = mockTg.sentMessages.find((m) => /Antigravity working/.test(m.text));
      assert.ok(singleWorking);
      await controller.handleUpdate(
        makeCallback('agent:autocont:autocont-single-ws', singleWorking.message_id)
      );

      mockJenkins.triggeredBuilds.length = 0;
      mockJenkins.setNextOutcome('SUCCESS', 'Single Jenkins OK!\nFinished: SUCCESS');
      releaseSingleTurn();
      await controller.waitForBackgroundTasks();

      assert.deepEqual(
        mockJenkins.triggeredBuilds.map((b) => b.jobName),
        ['job-ac-single']
      );
      assert.equal(configStore.getWorkspaceState('autocont-single-ws').phase, 'AWAITING_OK_OR_REVERT');
      await controller.handleUpdate(makeCallback('ok:yes:autocont-single-ws'));
    } finally {
      configStore.config.workspaces = configStore.config.workspaces.filter(
        (w) => w.id !== 'autocont-multi-ws' && w.id !== 'autocont-single-ws'
      );
      await configStore.saveConfig();
      await fsp.rm(tmpAutoContRoot, { recursive: true, force: true });
    }
  });

  it('tolerates extended transient post-reboot Telegram getMe failures (>5 attempts) and ignores stale recycled bot.pid', async () => {
    const tmpBootRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-reboot-startup-'));
    const dataDir = path.join(tmpBootRoot, 'data');
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    try {
      await fsp.mkdir(dataDir, { recursive: true });
      // Stale bot.pid pointing at a live unrelated non-bot PID (parent shell / launchd / test process)
      const unrelatedPid = process.ppid > 1 ? process.ppid : process.pid;
      await fsp.writeFile(
        path.join(dataDir, 'bot.pid'),
        JSON.stringify({ pid: unrelatedPid, mode: 'background', startedAt: new Date(0).toISOString() }),
        'utf8'
      );
      const lock = await acquireSingleInstanceLock(dataDir, { replaceExisting: true });
      try {
        // Parent process must still be alive (never SIGTERM'd as a recycled bot.pid)
        assert.doesNotThrow(() => process.kill(unrelatedPid, 0));
      } finally {
        lock.release();
      }

      // Spin up a local mock HTTP Telegram API that returns 502 Bad Gateway 7 times before succeeding
      let getMeCalls = 0;
      const srv = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.includes('/getMe')) {
          getMeCalls += 1;
          if (getMeCalls <= 7) {
            res.statusCode = 502;
            res.end(JSON.stringify({ ok: false, error_code: 502, description: 'Network starting' }));
            return;
          }
          res.end(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'reboot_test_bot' } }));
          return;
        }
        if (req.url.includes('/getUpdates')) {
          setTimeout(() => {
            res.end(JSON.stringify({ ok: true, result: [] }));
          }, 50);
          return;
        }
        res.end(JSON.stringify({ ok: true, result: true }));
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;

      try {
        const cfgStore = new ConfigStore(dataDir);
        await cfgStore.init({ seedWorkspaces: [] });
        cfgStore.config.telegramBotToken = '999999:REBOOT_TEST';
        cfgStore.config.telegramApiBaseUrl = `http://127.0.0.1:${port}`;
        await cfgStore.saveConfig();

        const runner = await startBotRunner({
          dataDir,
          sessionPassword: 'reboot-pass',
          pollTimeoutSec: 1,
          maxStartupConnectAttempts: 10,
          startupRetryDelayMs: 10,
          logger: { log: () => {}, warn: () => {}, error: () => {} }
        });
        assert.equal(runner.botInfo.username, 'reboot_test_bot');
        assert.equal(getMeCalls, 8);
        await runner.stop();
      } finally {
        await new Promise((r) => srv.close(r));
      }
    } finally {
      if (prevToken === undefined) {
        delete process.env.TELEGRAM_BOT_TOKEN;
      } else {
        process.env.TELEGRAM_BOT_TOKEN = prevToken;
      }
      await fsp.rm(tmpBootRoot, { recursive: true, force: true });
    }
  });

  it('recovers stuck RUNNING_PROD_JENKINS / RUNNING_JENKINS states after reboot across finished, failed, building, and offline Jenkins scenarios', async () => {
    const tmpRecRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mac-jenkins-reboot-rec-'));
    const dataDir = path.join(tmpRecRoot, 'data');
    try {
      await fsp.mkdir(dataDir, { recursive: true });

      // 1) Standalone ConfigStore.init() never leaves RUNNING_PROD_JENKINS or runningJenkins stuck
      {
        const sStore = new ConfigStore(dataDir);
        await sStore.init({
          seedWorkspaces: [
            {
              id: 'prod-ws',
              name: 'prod-ws',
              label: 'moniqs.ch',
              path: tmpRecRoot,
              environmentMode: 'multi',
              prodUrl: 'https://moniqs.ch',
              prodJenkinsJobs: ['CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND']
            },
            {
              id: 'stg-ws',
              name: 'stg-ws',
              label: 'Staging WS',
              path: tmpRecRoot,
              jenkinsJobs: ['job-stg']
            },
            {
              id: 'rev-ws',
              name: 'rev-ws',
              label: 'Revert WS',
              path: tmpRecRoot,
              jenkinsJobs: ['job-rev']
            }
          ]
        });

        const stProd = sStore.getWorkspaceState('prod-ws');
        stProd.phase = 'RUNNING_PROD_JENKINS';
        stProd.runningJenkins = {
          type: 'prod',
          phase: 'RUNNING_PROD_JENKINS',
          deployTargets: [{ jenkinsJob: 'CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND', branch: 'master' }],
          chatId: 1001,
          startedAt: new Date(Date.now() - 60_000).toISOString()
        };
        stProd.activeTurn = { id: 'turn-prod-1', prompt: 'Deploy site', commits: [] };

        const stStg = sStore.getWorkspaceState('stg-ws');
        stStg.phase = 'RUNNING_JENKINS';
        stStg.runningJenkins = {
          type: 'staging',
          phase: 'RUNNING_JENKINS',
          deployTargets: [{ jenkinsJob: 'job-stg', branch: 'master' }],
          chatId: 1001
        };

        const stRev = sStore.getWorkspaceState('rev-ws');
        stRev.phase = 'RUNNING_REVERT_JENKINS';
        stRev.runningJenkins = {
          type: 'revert',
          phase: 'RUNNING_REVERT_JENKINS',
          isAfterRevert: true,
          deployTargets: [{ jenkinsJob: 'job-rev', branch: 'master' }],
          chatId: 1001
        };
        await sStore.saveState();

        const sStoreReload = new ConfigStore(dataDir);
        await sStoreReload.init({ preserveUnlockedSessions: true });
        assert.equal(sStoreReload.getWorkspaceState('prod-ws').phase, 'AWAITING_OK_OR_REVERT');
        assert.equal(sStoreReload.getWorkspaceState('prod-ws').runningJenkins, null);
        assert.equal(sStoreReload.getWorkspaceState('prod-ws').lastError, null);
        assert.ok(sStoreReload.getWorkspaceState('prod-ws').interruptedJenkins);
        assert.equal(sStoreReload.getWorkspaceState('stg-ws').phase, 'AWAITING_JENKINS_CHOICE');
        assert.equal(sStoreReload.getWorkspaceState('stg-ws').runningJenkins, null);
        assert.equal(sStoreReload.getWorkspaceState('rev-ws').phase, 'AWAITING_REVERT_JENKINS_CHOICE');
        assert.equal(sStoreReload.getWorkspaceState('rev-ws').runningJenkins, null);
      }

      // Spin up local mock Telegram + controllable mock Jenkins servers
      const sentTgMessages = [];
      const tgSrv = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {}
        res.setHeader('Content-Type', 'application/json');
        if (req.url.includes('/getMe')) {
          res.end(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'rec_bot' } }));
          return;
        }
        if (req.url.includes('/getUpdates')) {
          setTimeout(() => res.end(JSON.stringify({ ok: true, result: [] })), 40);
          return;
        }
        if (req.url.includes('/sendMessage')) {
          const msg = { message_id: sentTgMessages.length + 1, ...body };
          sentTgMessages.push(msg);
          res.end(JSON.stringify({ ok: true, result: msg }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: true }));
      });
      await new Promise((r) => tgSrv.listen(0, '127.0.0.1', r));
      const tgPort = tgSrv.address().port;

      let jenkinsBuildState = {
        mode: 'finished_success', // 'finished_success' | 'finished_failure' | 'building_then_success' | 'offline'
        buildingPolls: 0,
        timestamp: Date.now()
      };
      const jSrv = http.createServer((req, res) => {
        if (jenkinsBuildState.mode === 'offline') {
          res.statusCode = 503;
          res.end('Service Unavailable');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url, `http://${req.headers.host}`);
        if (url.pathname === '/job/CUSTOMER-SERVERS/job/moniqs/job/moniqs.ch-FRONTEND/api/json') {
          const isBuilding = jenkinsBuildState.mode === 'building_then_success';
          res.end(
            JSON.stringify({
              builds: [
                {
                  number: 42,
                  url: `${jenkinsBaseUrl}/job/CUSTOMER-SERVERS/job/moniqs/job/moniqs.ch-FRONTEND/42/`,
                  timestamp: jenkinsBuildState.timestamp,
                  building: isBuilding,
                  result: isBuilding
                    ? null
                    : jenkinsBuildState.mode === 'finished_failure'
                      ? 'FAILURE'
                      : 'SUCCESS'
                }
              ]
            })
          );
          return;
        }
        if (url.pathname === '/job/CUSTOMER-SERVERS/job/moniqs/job/moniqs.ch-FRONTEND/42/api/json') {
          if (jenkinsBuildState.mode === 'building_then_success') {
            jenkinsBuildState.buildingPolls += 1;
            const stillBuilding = jenkinsBuildState.buildingPolls < 2;
            res.end(
              JSON.stringify({
                number: 42,
                building: stillBuilding,
                result: stillBuilding ? null : 'SUCCESS',
                duration: 1500
              })
            );
            return;
          }
          const result = jenkinsBuildState.mode === 'finished_failure' ? 'FAILURE' : 'SUCCESS';
          res.end(JSON.stringify({ number: 42, building: false, result, duration: 1500 }));
          return;
        }
        if (url.pathname === '/job/CUSTOMER-SERVERS/job/moniqs/job/moniqs.ch-FRONTEND/42/consoleText') {
          res.setHeader('Content-Type', 'text/plain');
          res.end(
            jenkinsBuildState.mode === 'finished_failure'
              ? 'npm run build failed: exit code 1\nBuild FAILED'
              : 'Deployed frontend\nFinished: SUCCESS'
          );
          return;
        }
        res.statusCode = 404;
        res.end('Not found');
      });
      await new Promise((r) => jSrv.listen(0, '127.0.0.1', r));
      const jenkinsBaseUrl = `http://127.0.0.1:${jSrv.address().port}`;

      try {
        const seedBootData = async ({ withQueuedMsg = false, trackedBuildUrl = '' } = {}) => {
          sentTgMessages.length = 0;
          const store = new ConfigStore(dataDir);
          await store.init({ preserveUnlockedSessions: true });
          store.config.telegramBotToken = '999999:REC_TEST';
          store.config.telegramApiBaseUrl = `http://127.0.0.1:${tgPort}`;
          store.config.jenkins = {
            baseUrl: jenkinsBaseUrl,
            username: 'admin',
            apiToken: 'tok',
            pollIntervalMs: 20,
            buildTimeoutMs: 5000
          };
          store.config.workspaces = [
            {
              id: 'moniqs',
              name: 'moniqs',
              label: 'moniqs.ch',
              path: tmpRecRoot,
              ciProvider: 'jenkins',
              environmentMode: 'multi',
              jenkinsJobs: ['CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND-stg'],
              prodUrl: 'https://moniqs.ch',
              prodJenkinsJobs: ['CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND']
            }
          ];
          await store.saveConfig();
          store.state.workspaces = {
            moniqs: {
              phase: 'RUNNING_PROD_JENKINS',
              runningJenkins: {
                type: 'prod',
                phase: 'RUNNING_PROD_JENKINS',
                deployTargets: [
                  { jenkinsJob: 'CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND', branch: 'master' }
                ],
                ...(trackedBuildUrl
                  ? {
                      trackedBuilds: {
                        'CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND': {
                          jobName: 'CUSTOMER-SERVERS/moniqs/moniqs.ch-FRONTEND',
                          branch: 'master',
                          buildNumber: 42,
                          buildUrl: trackedBuildUrl
                        }
                      }
                    }
                  : {}),
                chatId: 777,
                startedAt: new Date(Date.now() - 10_000).toISOString()
              },
              activeTurn: {
                id: 'turn-moniqs-1',
                createdAt: new Date().toISOString(),
                prompt: 'Update legal page',
                commits: [],
                builds: [{ jobName: 'stg', buildNumber: 10, result: 'SUCCESS' }]
              },
              messageQueue: withQueuedMsg
                ? [
                    {
                      id: 'q-after-prod',
                      queueNumber: 1,
                      text: 'Run queued follow-up after reboot',
                      user: '@alice',
                      photos: [],
                      chatId: 777,
                      userMessageId: 501,
                      queueMessageId: 502,
                      queuedAt: new Date().toISOString()
                    }
                  ]
                : [],
              accumulatedCommits: [],
              pendingDeltas: [],
              pendingPhotos: [],
              messages: [],
              history: []
            }
          };
          store.unlockUser(777, new Date(), '@alice');
          await store.saveState();
        };

        // Case A: Prod Jenkins ALREADY finished SUCCESS before reboot -> recovers to IDLE & starts queued message
        jenkinsBuildState = { mode: 'finished_success', buildingPolls: 0, timestamp: Date.now() };
        await seedBootData({ withQueuedMsg: true });
        const queuedRan = [];
        const runnerA = await startBotRunner({
          dataDir,
          sessionPassword: 'p1',
          preserveUnlockedSessions: true,
          pollTimeoutSec: 1,
          maxStartupConnectAttempts: 3,
          startupRetryDelayMs: 5,
          agentRunner: (opts) => ({
            promise: (async () => {
              queuedRan.push(opts.prompt);
              return { conversationId: 'conv-after-rec', response: 'Done follow-up' };
            })(),
            abort: () => {}
          }),
          logger: { log: () => {}, warn: () => {}, error: () => {} }
        });
        try {
          await runnerA.controller.waitForBackgroundTasks();
          const stA = runnerA.configStore.getWorkspaceState('moniqs');
          assert.equal(stA.phase, 'IDLE');
          assert.equal(stA.runningJenkins, null);
          assert.equal(stA.interruptedJenkins, null);
          assert.equal(stA.history[0]?.outcome, 'CONFIRMED_PROD_DEPLOYED');
          assert.ok(
            sentTgMessages.some((m) => /Production Jenkins Deploy Succeeded/i.test(m.text)),
            'Expected Telegram confirmation when already-finished prod Jenkins recovered'
          );
          assert.deepEqual(queuedRan, ['Run queued follow-up after reboot']);
        } finally {
          await runnerA.stop();
        }

        // Case B: Prod Jenkins finished FAILURE before reboot -> recovers to AWAITING_OK_OR_REVERT with Retry/Skip/Revert
        jenkinsBuildState = { mode: 'finished_failure', buildingPolls: 0, timestamp: Date.now() };
        await seedBootData({ withQueuedMsg: true });
        const runnerB = await startBotRunner({
          dataDir,
          sessionPassword: 'p2',
          preserveUnlockedSessions: true,
          pollTimeoutSec: 1,
          maxStartupConnectAttempts: 3,
          startupRetryDelayMs: 5,
          logger: { log: () => {}, warn: () => {}, error: () => {} }
        });
        try {
          const stB = runnerB.configStore.getWorkspaceState('moniqs');
          assert.equal(stB.phase, 'AWAITING_OK_OR_REVERT');
          assert.equal(stB.runningJenkins, null);
          assert.equal(stB.messageQueue.length, 1, 'Queued message waits when prod failed');
          assert.ok(
            sentTgMessages.some((m) => /Production Jenkins Build Failed/i.test(m.text)),
            'Expected prod Jenkins failure prompt after reboot'
          );
        } finally {
          await runnerB.stop();
        }

        // Case C: Jenkins server offline/unreachable on boot -> never stuck in RUNNING_PROD_JENKINS; shows Prod choice prompt
        jenkinsBuildState = { mode: 'offline', buildingPolls: 0, timestamp: Date.now() };
        await seedBootData({ withQueuedMsg: false });
        const runnerC = await startBotRunner({
          dataDir,
          sessionPassword: 'p3',
          preserveUnlockedSessions: true,
          pollTimeoutSec: 1,
          maxStartupConnectAttempts: 3,
          startupRetryDelayMs: 5,
          logger: { log: () => {}, warn: () => {}, error: () => {} }
        });
        try {
          const stC = runnerC.configStore.getWorkspaceState('moniqs');
          assert.equal(stC.phase, 'AWAITING_OK_OR_REVERT');
          assert.equal(stC.runningJenkins, null);
          assert.equal(stC.lastError, null);
          assert.ok(
            sentTgMessages.some((m) =>
              m.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data === 'ok:prod:moniqs')
            ),
            'Expected interactive Prod deploy / Skip / Revert buttons when Jenkins unreachable on boot'
          );
        } finally {
          await runnerC.stop();
        }

        // Case D: Prod Jenkins still BUILDING at boot -> resumes polling & finalizes cleanly once done
        jenkinsBuildState = { mode: 'building_then_success', buildingPolls: 0, timestamp: Date.now() };
        await seedBootData({
          trackedBuildUrl: `${jenkinsBaseUrl}/job/CUSTOMER-SERVERS/job/moniqs/job/moniqs.ch-FRONTEND/42/`
        });
        const runnerD = await startBotRunner({
          dataDir,
          sessionPassword: 'p4',
          preserveUnlockedSessions: true,
          pollTimeoutSec: 1,
          maxStartupConnectAttempts: 3,
          startupRetryDelayMs: 5,
          logger: { log: () => {}, warn: () => {}, error: () => {} }
        });
        try {
          await runnerD.controller.waitForBackgroundTasks();
          const stD = runnerD.configStore.getWorkspaceState('moniqs');
          assert.equal(stD.phase, 'IDLE');
          assert.equal(stD.runningJenkins, null);
          assert.ok(
            sentTgMessages.some((m) => /Production Jenkins Deploy Succeeded/i.test(m.text)),
            'Expected completion notice after resumed polling finished'
          );
        } finally {
          await runnerD.stop();
        }
      } finally {
        tgSrv.closeAllConnections?.();
        jSrv.closeAllConnections?.();
        await new Promise((r) => tgSrv.close(r));
        await new Promise((r) => jSrv.close(r));
      }
    } finally {
      await fsp.rm(tmpRecRoot, { recursive: true, force: true });
    }
  });

  it('places #workspace_slug hashtag on same line after workspace name and falls back cleanly on all workspace messages', async () => {
    assert.equal(formatWorkspaceHashtag({ id: 'moniqs-ch' }), '#moniqs_ch');
    assert.equal(formatWorkspaceHashtag({ id: 'mac-os' }), '#mac_os');
    assert.equal(formatWorkspaceHashtag({ id: 'payments' }), '#payments');
    assert.equal(
      appendWorkspaceHashtag('Hello world', { id: 'moniqs-ch' }),
      'Hello world\n\n#moniqs_ch'
    );
    assert.equal(
      appendWorkspaceHashtag('Hello world\n\n#moniqs_ch', { id: 'moniqs-ch' }),
      'Hello world\n\n#moniqs_ch'
    );
    assert.equal(
      appendWorkspaceHashtag(
        '🤖 Antigravity working…\n\n<b>MAC OS</b>\n\n⚙️ <code>tool: edit_file</code>',
        { id: 'mac-os', label: 'MAC OS' }
      ),
      '🤖 Antigravity working…\n\n<b>MAC OS</b> #mac_os\n\n⚙️ <code>tool: edit_file</code>'
    );
    assert.equal(
      appendWorkspaceHashtag(
        '🤖 Antigravity working…\n\n<b>MAC OS</b> #mac_os\n\n⚙️ <code>tool: edit_file</code>',
        { id: 'mac-os', label: 'MAC OS' }
      ),
      '🤖 Antigravity working…\n\n<b>MAC OS</b> #mac_os\n\n⚙️ <code>tool: edit_file</code>'
    );
    assert.equal(
      appendWorkspaceHashtag(
        '🗂 <b>Workspace Selected</b>\n\n<b>moniqs.ch</b>\n<code>/Users/test</code>',
        { id: 'moniqs-ch', label: 'moniqs.ch' }
      ),
      '🗂 <b>Workspace Selected</b>\n\n<b>moniqs.ch</b> #moniqs_ch\n<code>/Users/test</code>'
    );

    const paymentsWs = configStore.config.workspaces.find((w) => w.id === 'payments');
    assert.ok(paymentsWs);
    const prevId = paymentsWs.id;
    paymentsWs.id = 'moniqs-ch';
    const prevState = configStore.state.workspaces['payments'];
    if (prevState) {
      configStore.state.workspaces['moniqs-ch'] = prevState;
    }
    const userSess = configStore.getUserSession(USER_ID);
    const prevSel = userSess.selectedWorkspaceId;
    userSess.selectedWorkspaceId = 'moniqs-ch';
    const moniqsSt = configStore.getWorkspaceState('moniqs-ch');
    moniqsSt.phase = 'IDLE';
    await configStore.saveConfig();
    await configStore.saveState();

    try {
      await controller.handleUpdate(makeUserMsg('/ides'));
      const expectedWorkspaceTags = configStore.config.workspaces
        .map((w) => formatWorkspaceHashtag(w))
        .filter(Boolean)
        .join(' ');
      assert.ok(expectedWorkspaceTags.includes('#moniqs_ch'));
      assert.match(
        mockTg.lastSent().text,
        new RegExp(
          `🟣 <i>Waiting for your Yes\\/No<\\/i>\\n\\n<b>TAGS<\\/b>\\n${expectedWorkspaceTags.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
        )
      );

      // Selecting workspace, New Chat, Same Chat, Settings, and History must include #moniqs_ch on the workspace name line
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ide:sel:moniqs-ch'));
      assert.match(
        mockTg.lastSent().text,
        /🗂 <b>Workspace Selected<\/b>\n\n<b>Payments Platform<\/b> #moniqs_ch\n/
      );

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('chat:new:moniqs-ch'));
      assert.match(
        mockTg.lastSent().text,
        /🆕 <b>New Chat<\/b>\n\n<b>Payments Platform<\/b> #moniqs_ch\n/
      );

      mockTg.clearSent();
      mockTg.editedMessages.length = 0;
      await controller.handleUpdate(makeCallback('cfg:ws:moniqs-ch'));
      const projSettingsOut = mockTg.lastSent() || mockTg.editedMessages[mockTg.editedMessages.length - 1];
      assert.match(
        projSettingsOut.text,
        /⚙️ <b>Settings<\/b>\n\n<b>Payments Platform<\/b> #moniqs_ch\n/
      );

      let releaseTurn;
      const turnStarted = new Promise((res) => {
        nextAgentBehavior = async (opts) => {
          opts.onStepEvent?.({ stepType: 'tool', toolName: 'edit_file', state: 'ACTIVE' });
          res();
          await new Promise((r) => {
            releaseTurn = r;
          });
          await fsp.writeFile(
            path.join(coreRepo.cloneDir, 'src', 'hashtag-check.js'),
            'export const tagged = true;\n',
            'utf8'
          );
          return { conversationId: 'conv-hashtag-1', response: 'Done.' };
        };
      });

      mockTg.clearSent();
      mockTg.editedMessages.length = 0;

      const firstRunPromise = controller.handleUpdate(makeUserMsg('Test workspace hashtag'));
      await turnStarted;
      await new Promise((r) => setTimeout(r, 30));

      // Working status message places #moniqs_ch right after <b>Payments Platform</b> on the same line
      assert.ok(
        mockTg.sentMessages.some(
          (m) =>
            /🤖 Antigravity working…/.test(m.text) &&
            /<b>Payments Platform<\/b> #moniqs_ch(?:\n|$)/.test(m.text) &&
            !m.text.endsWith('\n\n#moniqs_ch')
        ),
        'Expected working status message to place #moniqs_ch inline after workspace name'
      );

      // Sending a message while working -> running notice + queue prompt + queued confirmation put #moniqs_ch inline on workspace name line
      await controller.handleUpdate(makeUserMsg('Queued follow-up'));
      const queuePrompt = mockTg.lastSent();
      assert.match(
        queuePrompt.text,
        /<b>Payments Platform<\/b> #moniqs_ch/,
        `Expected queue prompt to place #moniqs_ch after workspace name, got: ${queuePrompt.text}`
      );
      await controller.handleUpdate(
        makeCallback(`agent:queue:moniqs-ch:${queuePrompt.reply_markup.inline_keyboard[0][0].callback_data.split(':').pop()}`, queuePrompt.message_id)
      );
      assert.ok(
        mockTg.editedMessages.some(
          (e) =>
            /Message queued/.test(e.text) &&
            /for Payments Platform<\/b>\n/.test(e.text) &&
            e.text.endsWith('\n\n#moniqs_ch')
        ),
        'Expected queued confirmation message edit to place #moniqs_ch at end of message after an empty row'
      );

      // Finish first turn -> Agent response + Commit prompt include #moniqs_ch on header line with workspace name
      releaseTurn();
      await firstRunPromise;
      await controller.waitForBackgroundTasks();

      assert.ok(
        mockTg.sentMessages.some(
          (m) =>
            /Agent Response/.test(m.text) &&
            /<b>Payments Platform — Agent Response<\/b> #moniqs_ch/.test(m.text)
        ),
        'Expected Agent Response to place #moniqs_ch on workspace title line'
      );
      assert.ok(
        mockTg.sentMessages.some(
          (m) =>
            /Changes made in/.test(m.text) &&
            /<b>Changes made in Payments Platform<\/b> #moniqs_ch/.test(m.text)
        ),
        'Expected commit prompt to place #moniqs_ch on workspace title line'
      );

      // Commit -> auto-runs queued turn #2 next -> finishes without changes -> Jenkins prompt -> Jenkins deploy -> Is it okay -> Confirmed
      nextAgentBehavior = async () => ({
        conversationId: 'conv-hashtag-1',
        response: 'No further edits.'
      });

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cmt:yes:moniqs-ch'));
      await controller.waitForBackgroundTasks();

      assert.ok(
        mockTg.sentMessages.some(
          (m) => /Committed &amp; pushed/.test(m.text) && m.text.endsWith('\n\n#moniqs_ch')
        ),
        'Expected commit summary message to end with \\n\\n#moniqs_ch'
      );
      assert.ok(
        mockTg.sentMessages.some(
          (m) => /Run Jenkins deploy\?/.test(m.text) && m.text.endsWith('\n\n#moniqs_ch')
        ),
        'Expected Jenkins deploy prompt to end with \\n\\n#moniqs_ch'
      );

      const runPromptMsg = mockTg.sentMessages.find((m) => /Run Jenkins deploy\?/.test(m.text));
      assert.ok(runPromptMsg, 'Expected Run Jenkins deploy? prompt message');

      mockJenkins.setNextOutcome('SUCCESS', 'Finished: SUCCESS\n');
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('jnk:yes:moniqs-ch', runPromptMsg.message_id));
      await controller.waitForBackgroundTasks();

      assert.ok(
        mockTg.editedMessages.some(
          (m) =>
            Number(m.message_id) === Number(runPromptMsg.message_id) &&
            /Triggered .*Jenkins deploy/.test(m.text) &&
            /<b>Payments Platform<\/b> #moniqs_ch\n/.test(m.text)
        ),
        'Expected Jenkins confirmation click to edit the same Run Jenkins prompt message with #moniqs_ch on workspace name line'
      );
      assert.ok(
        !mockTg.sentMessages.some((m) => /Triggered .*Jenkins deploy/.test(m.text)),
        'Expected no duplicate Triggered Jenkins deploy message when edited in place'
      );
      assert.ok(
        mockTg.sentMessages.some(
          (m) => /Jenkins Deploy Succeeded!/.test(m.text) && /Is it okay\?/.test(m.text) && m.text.endsWith('\n\n#moniqs_ch')
        ),
        'Expected Jenkins succeeded / Is it okay message to end with \\n\\n#moniqs_ch'
      );

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ok:yes:moniqs-ch'));
      assert.match(
        mockTg.lastSent().text,
        /✅ Confirmed changes in <b>Payments Platform<\/b>\.\n\nReady for your next message!\n\n#moniqs_ch$/,
        'Expected confirmed completion message to place #moniqs_ch at end after 1 empty line'
      );
    } finally {
      paymentsWs.id = prevId;
      delete configStore.state.workspaces['moniqs-ch'];
      userSess.selectedWorkspaceId = prevSel;
      await configStore.saveConfig();
      await configStore.saveState();
      await fsp.rm(path.join(coreRepo.cloneDir, 'src', 'hashtag-check.js'), { force: true });
    }
  });

  it('deploys strictly as single-environment with zero production deploy when environmentMode is single even if prod config remains', async () => {
    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    assert.ok(ws);
    const gateRepo = ws.repos.find((r) => r.name === 'payments_gate');
    assert.ok(gateRepo);

    const prevEnvMode = ws.environmentMode;
    const prevProdJobs = [...(ws.prodJenkinsJobs || [])];
    const prevProdLiveUrl = ws.prodLiveUrl;
    const prevRepoProdJob = gateRepo.prodJenkinsJob;
    const prevRepoProdJobs = [...(gateRepo.prodJenkinsJobs || [])];
    const prevRepoProdUrl = gateRepo.prodLiveUrl;
    const prevRepoProdCmd = gateRepo.prodCommand;
    const prevAutoApprove = ws.autoApproveCommits;

    const prodMarker = path.join(gateRepo.path, 'single_mode_no_prod.marker');
    await fsp.rm(prodMarker, { force: true });

    try {
      // Leave full production settings populated in config while explicitly selecting 'single'
      ws.environmentMode = 'single';
      ws.autoApproveCommits = false;
      ws.prodLiveUrl = 'https://payments-prod.example.com';
      ws.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];
      gateRepo.prodJenkinsJob = 'HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE';
      gateRepo.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];
      gateRepo.prodLiveUrl = 'https://payments-prod.example.com';
      gateRepo.prodCommand = `echo "should-not-run" > "${prodMarker}"`;
      await configStore.saveConfig();

      // Reloading config must preserve explicit 'single' environmentMode (never flip back to 'multi')
      const reloadedStore = new ConfigStore(configStore.dataDir);
      await reloadedStore.init({ seedWorkspaces: [] });
      const reloadedWs = reloadedStore.config.workspaces.find((w) => w.id === 'payments');
      assert.equal(reloadedWs.environmentMode, 'single');
      assert.equal(controller.hasWorkspaceProdDeploy(reloadedWs), false);
      assert.deepEqual(controller.getWorkspaceProdJenkinsJobs(reloadedWs), []);

      // Workspace Selected card must render strictly as Single (Live URL + Jenkins, no Staging/Prod URL or Prod CLI)
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ide:sel:payments'));
      const selectedCard = mockTg.lastSent();
      assert.match(selectedCard.text, /🌐 Live:\n - https:\/\/payments\.example\.com/);
      assert.doesNotMatch(selectedCard.text, /Staging URL:|Production URL:|🏁 Prod|should-not-run/);
      await controller.handleUpdate(makeCallback('chat:new:payments'));

      // Run a full turn -> commit -> single Jenkins deploy -> Is it okay (no prod deploy option!)
      nextAgentBehavior = async () => {
        await fsp.writeFile(
          path.join(coreRepo.cloneDir, 'single-override-check.js'),
          'export const singleOnly = true;\n',
          'utf8'
        );
        return { conversationId: 'conv-single-override', response: 'Updated single mode file.' };
      };

      await controller.handleUpdate(makeUserMsg('Deploy change in single mode'));
      await controller.waitForBackgroundTasks();
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));
      assert.match(mockTg.lastSent().text, /Run Jenkins deploy\?/);
      assert.doesNotMatch(mockTg.lastSent().text, /Run Staging Jenkins deploy\?/);

      mockJenkins.triggeredBuilds.length = 0;
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('jnk:yes:payments'));
      await controller.waitForBackgroundTasks();

      assert.equal(mockJenkins.triggeredBuilds.length, 1);
      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

      const okPrompt = mockTg.lastSent();
      assert.match(okPrompt.text, /✅ <b>Jenkins Deploy Succeeded!<\/b>/);
      assert.match(okPrompt.text, /🌐 Live:\n - https:\/\/payments\.example\.com/);
      assert.doesNotMatch(okPrompt.text, /Staging Jenkins Deploy Succeeded|Prod deploy:|Staging URL/);

      const buttons = okPrompt.reply_markup.inline_keyboard.flat();
      assert.ok(buttons.some((b) => b.callback_data === 'ok:yes:payments' && /Yes \(Confirm\)/.test(b.text)));
      assert.ok(!buttons.some((b) => b.callback_data.startsWith('ok:prod')));

      // Even if a stale ok:prod callback arrives, single mode confirms without running prod jobs or prodCommand
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('ok:prod:payments'));
      assert.equal(mockJenkins.triggeredBuilds.length, 1);
      assert.equal(fs.existsSync(prodMarker), false);
      assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
      assert.match(
        mockTg.lastSent().text,
        /Confirmed changes in <b>Payments Platform<\/b>\.\n\nReady for your next message!\n\n#payments$/
      );
      assert.doesNotMatch(mockTg.lastSent().text, /skipped production deploy/);
    } finally {
      ws.environmentMode = prevEnvMode;
      ws.autoApproveCommits = prevAutoApprove;
      ws.prodJenkinsJobs = prevProdJobs;
      ws.prodLiveUrl = prevProdLiveUrl;
      gateRepo.prodJenkinsJob = prevRepoProdJob;
      gateRepo.prodJenkinsJobs = prevRepoProdJobs;
      gateRepo.prodLiveUrl = prevRepoProdUrl;
      gateRepo.prodCommand = prevRepoProdCmd;
      await configStore.saveConfig();
      await fsp.rm(prodMarker, { force: true });
      await fsp.rm(path.join(coreRepo.cloneDir, 'single-override-check.js'), { force: true });
    }
  });

  it('shows AI Jenkins autofix status and progress instead of stale queued skipping header after Fix Error on a queued turn', async () => {
    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));

    let resolveFirstRun = null;
    nextAgentBehavior = async () =>
      new Promise((resolve) => {
        resolveFirstRun = resolve;
      });

    // 1) Start first message (blocks in agent)
    await controller.handleUpdate(makeUserMsg('First slow task in payments'));
    await new Promise((r) => setTimeout(r, 20));

    // 2) Queue second message while first is running
    const queuedPrompt = '1. Pp download receipt dont work!';
    await controller.handleUpdate(makeUserMsg(queuedPrompt));
    const qGate = mockTg.lastSent();
    const qBtn = qGate.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith('agent:queue:payments:'));
    assert.ok(qBtn, 'Expected queue button while first run is active');
    await controller.handleUpdate(makeCallback(qBtn.callback_data, qGate.message_id));

    // 3) Finish first run -> Commit -> Yes auto-skips Jenkins and executes queued turn (#1) with queueInfo
    nextAgentBehavior = async () => {
      await fsp.writeFile(path.join(coreRepo.cloneDir, 'queued-step-2.txt'), 'broken\n', 'utf8');
      return { conversationId: 'conv-fix-queue-1', response: 'Queued task finished.' };
    };
    await fsp.writeFile(path.join(coreRepo.cloneDir, 'queued-step-1.txt'), 'v1\n', 'utf8');
    resolveFirstRun({ conversationId: 'conv-fix-queue-1', response: 'First finished.' });
    await controller.waitForBackgroundTasks();

    // Commit first run's changes -> Yes -> executes queued message (#1)
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    await controller.waitForBackgroundTasks();

    // Commit queued turn & trigger Jenkins which fails
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    mockJenkins.setNextOutcome('FAILURE', 'ERROR: ReceiptController compile error on line 42\nFinished: FAILURE');
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();

    const failMsg = mockTg.lastSent();
    assert.match(failMsg.text, /Jenkins Build Failed/);
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_OK_OR_REVERT');

    // 4) Click Fix Error -> must show Jenkins AI autofix status & tool progress, NEVER stale Skipping Jenkins / Queued Request
    let releaseFixRun = null;
    let resolveFixStarted = null;
    const fixStartedPromise = new Promise((resolve) => {
      resolveFixStarted = resolve;
    });
    nextAgentBehavior = async (opts) => {
      opts.onStepEvent?.({ stepType: 'tool', toolName: 'read_file', state: 'ACTIVE' });
      resolveFixStarted?.();
      return new Promise((resolve) => {
        releaseFixRun = resolve;
      });
    };

    try {
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('fix:err:payments', failMsg.message_id));
      await fixStartedPromise;
      await new Promise((r) => setTimeout(r, 20));

      const allFixTexts = [
        ...mockTg.sentMessages.map((m) => m.text),
        ...mockTg.editedMessages.map((m) => m.text)
      ];
      assert.ok(allFixTexts.length >= 2, 'Expected initial status and tool progress edit during Fix Error');
      for (const msgText of allFixTexts) {
        assert.match(msgText, /Fixing Jenkins build error with AI/);
        assert.doesNotMatch(msgText, /Skipping Jenkins deploy/);
        assert.doesNotMatch(msgText, /Queued Request/);
        assert.doesNotMatch(msgText, /Pp download receipt/);
      }
      const editedFixMsg = mockTg.editedMessages.find((m) => /read_file/.test(m.text));
      assert.ok(editedFixMsg, 'Expected tool progress edit to show Fixing Jenkins build error with AI');
    } finally {
      await fsp.writeFile(path.join(coreRepo.cloneDir, 'queued-step-2.txt'), 'fixed\n', 'utf8');
      releaseFixRun?.({ conversationId: 'conv-fix-queue-1', response: 'Fixed build error.' });
      await controller.waitForBackgroundTasks();
    }

    mockJenkins.setNextOutcome('SUCCESS', 'Build succeeded!\nFinished: SUCCESS');
    await controller.handleUpdate(makeCallback('jnk:yes:payments'));
    await controller.waitForBackgroundTasks();
    await controller.handleUpdate(makeCallback('ok:yes:payments'));

    await fsp.rm(path.join(coreRepo.cloneDir, 'queued-step-1.txt'), { force: true });
    await fsp.rm(path.join(coreRepo.cloneDir, 'queued-step-2.txt'), { force: true });
  });

  it('formats Project Settings header with Settings + workspace hashtag and toggles Multi/Single deploy mode via button', async () => {
    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    assert.ok(ws);
    const prevMode = ws.environmentMode;
    const prevProdJobs = [...(ws.prodJenkinsJobs || [])];

    try {
      ws.environmentMode = 'multi';
      ws.prodJenkinsJobs = ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE'];
      await configStore.saveConfig();

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:ws:payments'));
      const firstMsg = mockTg.lastSentOrEdited();
      assert.match(
        firstMsg.text,
        /^⚙️ <b>Settings<\/b>\n\n<b>Payments Platform<\/b> #payments\n\n• <b>AI Engine:<\/b>/
      );
      assert.match(firstMsg.text, /• <b>Deploy Mode:<\/b> <code>Multi<\/code>/);
      const firstEnvBtn = firstMsg.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data === 'cfg:env:payments');
      assert.equal(firstEnvBtn?.text, '🔀 Multi');

      // Click toggle -> switches workspace to single and updates button & card immediately
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:env:payments', firstMsg.message_id));
      const singleMsg = mockTg.lastSentOrEdited();
      assert.equal(ws.environmentMode, 'single');
      assert.match(singleMsg.text, /• <b>Deploy Mode:<\/b> <code>Single<\/code>/);
      const singleEnvBtn = singleMsg.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data === 'cfg:env:payments');
      assert.equal(singleEnvBtn?.text, '🔀 Single');

      // Click toggle again -> switches back to multi and keeps configured prodJenkinsJobs intact
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:env:payments', singleMsg.message_id));
      const backMultiMsg = mockTg.lastSentOrEdited();
      assert.equal(ws.environmentMode, 'multi');
      assert.deepEqual(ws.prodJenkinsJobs, ['HOSTEGATOR/PAYMENT-BOOK/payment-book.com-GATE']);
      assert.match(backMultiMsg.text, /• <b>Deploy Mode:<\/b> <code>Multi<\/code>/);
    } finally {
      ws.environmentMode = prevMode;
      ws.prodJenkinsJobs = prevProdJobs;
      await configStore.saveConfig();
    }
  });

  it('does not repeat Build failed twice when jobName is empty and focuses only on latest parallel Jenkins job when concurrent build supersedes earlier run', async () => {
    const paymentsWs = configStore.config.workspaces.find((w) => w.id === 'payments');
    assert.ok(paymentsWs);

    // 1) sendJenkinsFailurePrompt without jobName must NOT repeat "Jenkins Build Failed Build failed"
    mockTg.clearSent();
    await controller.sendJenkinsFailurePrompt(CHAT_ID, paymentsWs, {
      jobName: '',
      result: 'ERROR',
      errorLog: 'Agent retry failed'
    });
    const noJobFailMsg = mockTg.lastSent();
    assert.match(noJobFailMsg.text, /^❌ <b>Jenkins Build Failed<\/b>\n\n<b>Error Log<\/b>/);
    assert.doesNotMatch(noJobFailMsg.text, /Jenkins Build Failed<\/b>\s*Build failed/i);

    // 2) Parallel same-job Jenkins runs (disableConcurrentBuilds): Build #1 is stopped with NOT_BUILT when Build #2 starts
    const st = configStore.getWorkspaceState('payments');
    st.phase = 'IDLE';
    st.messageQueue = [];
    st.activeTurn = null;
    st.deployingTurn = null;
    st.accumulatedCommits = [];
    st.runningJenkins = null;
    await configStore.saveState();

    await controller.handleUpdate(makeCallback('ide:sel:payments'));
    await controller.handleUpdate(makeCallback('chat:new:payments'));

    nextAgentBehavior = async () => {
      await fsp.writeFile(path.join(coreRepo.cloneDir, 'src', 'parallel-jnk-1.js'), 'export const a = 1;\n', 'utf8');
      return { conversationId: 'conv-par-jnk-1', response: 'First change done.' };
    };
    await controller.handleUpdate(makeUserMsg('First change triggering Jenkins'));
    await controller.waitForBackgroundTasks();
    await controller.handleUpdate(makeCallback('cmt:yes:payments'));
    assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_JENKINS_CHOICE');

    // Trigger Build #1 and hold it in BUILDING while parallel Turn #2 triggers Build #2 on the SAME job
    let firstBuildRec = null;
    let secondBuildStarted = null;
    const secondBuildStartedPromise = new Promise((res) => {
      secondBuildStarted = res;
    });
    let releaseFirstBuild = null;
    const firstBuildTriggered = new Promise((res) => {
      releaseFirstBuild = res;
    });

    mockJenkins.triggeredBuilds.length = 0;
    mockJenkins.setOnBuildTriggered((rec) => {
      if (!firstBuildRec) {
        firstBuildRec = rec;
        rec.holdBuilding = true;
        releaseFirstBuild();
      } else {
        // Jenkins disableConcurrentBuilds aborts Build #1 as NOT_BUILT when Build #2 starts; Build #2 fails with REAL error
        firstBuildRec.result = 'NOT_BUILT';
        firstBuildRec.consoleText = `Superseded by #${rec.buildNumber}\nFinished: NOT_BUILT`;
        firstBuildRec.holdBuilding = false;
        rec.result = 'FAILURE';
        rec.consoleText = `ERROR: Real compile failure in build #${rec.buildNumber}\nFinished: FAILURE`;
        rec.holdBuilding = false;
        secondBuildStarted();
      }
    });

    try {
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('jnk:yes:payments'));
      await firstBuildTriggered;
      assert.equal(configStore.getWorkspaceState('payments').phase, 'RUNNING_JENKINS');

      // While Build #1 is running, run a second turn in parallel, commit, and trigger Build #2 on the SAME job
      nextAgentBehavior = async () => {
        await fsp.writeFile(path.join(coreRepo.cloneDir, 'src', 'parallel-jnk-2.js'), 'export const b = ;\n', 'utf8');
        return { conversationId: 'conv-par-jnk-1', response: 'Second change done.' };
      };
      await controller.handleUpdate(makeUserMsg('Second parallel change'));
      const parallelPrompt = mockTg.lastSent();
      const startParallelBtn = parallelPrompt.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.callback_data.startsWith('agent:queue:payments:'));
      assert.ok(startParallelBtn);
      await controller.handleUpdate(makeCallback(startParallelBtn.callback_data, parallelPrompt.message_id));
      await controller.waitForBackgroundTasks();

      assert.equal(configStore.getWorkspaceState('payments').phase, 'AWAITING_COMMIT_CHOICE');
      await controller.handleUpdate(makeCallback('cmt:yes:payments'));

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('jnk:yes:payments'));
      await secondBuildStartedPromise;
      await controller.waitForBackgroundTasks();

      // Only ONE Jenkins failure prompt must be sent — for Build #2's REAL error, NOT Build #1's NOT_BUILT stop!
      const failPrompts = mockTg.sentMessages.filter((m) => /Jenkins Build Failed/.test(m.text));
      assert.equal(failPrompts.length, 1, 'Expected only the latest parallel build failure to be reported');
      assert.match(failPrompts[0].text, new RegExp(`#${mockJenkins.triggeredBuilds[1].buildNumber}`));
      assert.match(failPrompts[0].text, /ERROR: Real compile failure in build #/);
      assert.doesNotMatch(failPrompts[0].text, /Superseded by #/);
      assert.doesNotMatch(failPrompts[0].text, /NOT_BUILT/);

      // Clicking Fix Error must receive Build #2's real error log (not Build #1's NOT_BUILT)
      let fixPromptReceived = '';
      nextAgentBehavior = async (opts) => {
        fixPromptReceived = opts.prompt || '';
        await fsp.writeFile(path.join(coreRepo.cloneDir, 'src', 'parallel-jnk-2.js'), 'export const b = 2;\n', 'utf8');
        return { conversationId: 'conv-par-jnk-1', response: 'Fixed build #2 error.' };
      };

      mockJenkins.setOnBuildTriggered(null);
      await controller.handleUpdate(makeCallback('fix:err:payments', failPrompts[0].message_id));
      await controller.waitForBackgroundTasks();

      assert.match(fixPromptReceived, /ERROR: Real compile failure in build #/);
      assert.doesNotMatch(fixPromptReceived, /Superseded by #/);

      mockJenkins.setNextOutcome('SUCCESS', 'Build succeeded cleanly!\nFinished: SUCCESS');
      await controller.handleUpdate(makeCallback('jnk:yes:payments'));
      await controller.waitForBackgroundTasks();
      await controller.handleUpdate(makeCallback('ok:yes:payments'));
      assert.equal(configStore.getWorkspaceState('payments').phase, 'IDLE');
    } finally {
      mockJenkins.setOnBuildTriggered(null);
      await fsp.rm(path.join(coreRepo.cloneDir, 'src', 'parallel-jnk-1.js'), { force: true });
      await fsp.rm(path.join(coreRepo.cloneDir, 'src', 'parallel-jnk-2.js'), { force: true });
    }
  });

  it('packs inline keyboards into 2 columns everywhere buttons fit (including Single/Multi + Back) and isolates long buttons onto full-width rows', async () => {
    const ws = configStore.config.workspaces.find((w) => w.id === 'payments');
    const prevEngine = ws.engine;
    const prevModel = ws.model;
    const prevLevel = ws.modelLevel;
    const prevEnvMode = ws.environmentMode;
    const prevOpenAiKey = configStore.config.openaiApiKey;
    const prevGetConfiguredEngines = controller.getConfiguredEngines;
    const prevAgyUsageProvider = controller.agyUsageSummaryProvider;
    const prevWorkspaces = [...configStore.config.workspaces];

    try {
      ws.environmentMode = 'single';
      ws.engine = 'direct-api';
      configStore.config.openaiApiKey = 'sk-test-key-pack';
      await configStore.saveConfig();

      // 1. Project Settings places Single/Multi and Back on the same 2-column row
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:ws:payments'));
      const projMsg = mockTg.lastSentOrEdited();
      assert.deepEqual(
        projMsg.reply_markup.inline_keyboard.map((row) => row.map((b) => b.text)),
        [
          ['🧠 AI Model', '📜 Message History'],
          ['🌿 Branch', '💬 Go to Chat'],
          ['🔀 Single', '« Back']
        ]
      );

      // 2. Non-AGY Model Select (entered from Project Settings -> Engine -> Model Select) pairs Change Engine + Back on 1 row
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('cfg:mdl:payments', projMsg.message_id));
      const engFromProjMsg = mockTg.lastSentOrEdited();
      await controller.handleUpdate(makeCallback('eng:payments:direct-api', engFromProjMsg.message_id));
      const directModelMsg = mockTg.lastSentOrEdited();
      const modelLastRow = directModelMsg.reply_markup.inline_keyboard.at(-1);
      assert.deepEqual(
        modelLastRow.map((b) => b.callback_data),
        ['eng:menu:payments', 'cfg:ws:payments']
      );

      // 3. Engine Select (entered from Project Settings) puts long AGY usage label full-width and packs short engines + Back into 2-column rows
      controller.agyUsageSummaryProvider = () => '(5h: 63%/2H|W: 34%/4d)';
      controller.getConfiguredEngines = () => [
        { id: 'agy', label: 'AGY CLI' },
        { id: 'aider', label: 'Aider CLI' },
        { id: 'codex', label: 'OpenAI Codex' },
        { id: 'cloudcode', label: 'Google Cloud Code' },
        { id: 'direct-api', label: 'Direct API' }
      ];

      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('eng:menu:payments', directModelMsg.message_id));
      const engMsg = mockTg.lastSentOrEdited();
      assert.deepEqual(
        engMsg.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
        [
          ['eng:payments:agy'],
          ['eng:payments:aider', 'eng:payments:codex'],
          ['eng:payments:cloudcode', 'eng:payments:direct-api'],
          ['cfg:ws:payments']
        ]
      );

      // When only 3 short engines follow AGY, the 3rd pairs cleanly with Back on the same 2-column row
      controller.getConfiguredEngines = () => [
        { id: 'agy', label: 'AGY CLI' },
        { id: 'aider', label: 'Aider CLI' },
        { id: 'codex', label: 'OpenAI Codex' },
        { id: 'direct-api', label: 'Direct API' }
      ];
      mockTg.clearSent();
      await controller.handleUpdate(makeCallback('eng:menu:payments', directModelMsg.message_id));
      const oddEngMsg = mockTg.lastSentOrEdited();
      assert.deepEqual(
        oddEngMsg.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
        [
          ['eng:payments:agy'],
          ['eng:payments:aider', 'eng:payments:codex'],
          ['eng:payments:direct-api', 'cfg:ws:payments']
        ]
      );

      // 4. Settings workspace list puts an overly long label on its own full-width row and pairs an odd short workspace with Back
      configStore.config.workspaces = [
        ...prevWorkspaces.filter((w) => w.id === 'payments' || w.id === 'portal'),
        {
          id: 'verylong',
          label: 'Enterprise Mega Long Project',
          path: ws.path,
          repos: []
        },
        {
          id: 'mini',
          label: 'Mini App',
          path: ws.path,
          repos: []
        }
      ];
      mockTg.clearSent();
      await controller.handleUpdate(makeUserMsg('/settings'));
      const cfgListMsg = mockTg.lastSent();
      assert.deepEqual(
        cfgListMsg.reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)),
        [
          ['cfg:ws:payments', 'cfg:ws:portal'],
          ['cfg:ws:verylong'],
          ['cfg:ws:mini', 'ide:menu']
        ]
      );
    } finally {
      configStore.config.workspaces = prevWorkspaces;
      ws.engine = prevEngine;
      ws.model = prevModel;
      ws.modelLevel = prevLevel;
      ws.environmentMode = prevEnvMode;
      configStore.config.openaiApiKey = prevOpenAiKey;
      controller.getConfiguredEngines = prevGetConfiguredEngines;
      controller.agyUsageSummaryProvider = prevAgyUsageProvider;
      await configStore.saveConfig();
    }
  });
});
