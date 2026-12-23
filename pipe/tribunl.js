'use strict';

/*
 * Tribunl Verdict pipe for Bitbucket Pipelines (staging, not published).
 *
 * Port of the Tribunl GitHub Action v1.1.0 releasable logic via the
 * GitLab staging component. Plain Node 20, standard library only,
 * global fetch, no dependencies.
 *
 * Flow: read a brief (the checklist the work is judged by) and a
 * deliverable from pipe variables, submit to the Tribunl bridge as a
 * JSON-RPC SendMessage call, poll the task to a terminal state, write
 * a Release Signal receipt JSON plus a small env file into the clone
 * directory, and exit with the gate result.
 *
 * Pay on Complete (spec v0.1,
 * https://thetribunl.com/standard/pay-on-complete-0.1/): releasable
 * is true only on a signed complete verdict that is final: immediate
 * finality chosen up front, a recorded appeal waiver, or the 48 hour
 * appeal window passed. Reject, pending, pending-finality, payment
 * required, judge error, poll timeout, unknown or malformed verdict,
 * unsigned verdict, HTTP error, and validation failure all hold with
 * releasable false.
 *
 * Gate modes:
 * - fail-closed (default): the pipe exits 0 only on a final signed
 *   complete. Every other outcome exits nonzero, so the pipeline
 *   stops and a later deploy or release step does not run.
 * - advisory: the pipe always exits 0 and never marks releasable,
 *   even on a final signed complete. It reports the verdict only.
 *   Use it to observe verdicts before gating on them. Nothing may
 *   release payment, merge, or deploy on an advisory result.
 *
 * The pipe returns a verdict signal only. It takes no payment,
 * release, merge, or deploy action. Tribunl never holds job funds
 * and charges the same flat fee on complete or reject; the caller's
 * own later step is the rail code and must dedupe on the
 * idempotency key in the receipt.
 *
 * Idempotency: the derived key is stable across reruns of the same
 * agreement, checklist, brief, deliverable, and commit. Submit is
 * not claimed to be server-idempotent, so a plain rerun could create
 * (and charge for) a second verdict. To finalize after the appeal
 * window without re-judging, restore the receipt artifact from the
 * first run and pass it as PRIOR_RECEIPT_FILE: the recorded receipt
 * is verified against the current task state (fail closed if it
 * cannot be verified), finality stays pinned to the value chosen
 * before judging, and no new submit happens. A PRIOR_RECEIPT_FILE
 * that is set but unreadable holds and fails instead of submitting,
 * so a broken artifact restore cannot double-charge.
 *
 * The API key comes from a secured Bitbucket variable. This script
 * never prints it and redacts it from every log line and error. The
 * deliverable is never logged either; only sizes and verdict
 * metadata reach the log.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CAPS = { brief: 8000, deliverable: 40000, total: 120000 };
const DEFAULT_BASE_URL = 'https://a2a.thetribunl.com';
const VERDICTS_URL = 'https://thetribunl.com/verdicts';
const TERMINAL_STATES = new Set([
  'completed',
  'failed',
  'canceled',
  'cancelled',
  'input-required',
  'auth-required',
]);
const SPEC_VERSION = '0.1';
const APPEAL_WINDOW_MS = 48 * 60 * 60 * 1000;
const FINALITIES = new Set(['appeal-window', 'immediate']);
const MODES = new Set(['fail-closed', 'advisory']);
// House checklist names by job type, mirroring the GitHub Action,
// the GitLab staging component, and the SDKs. CHECKLIST_ID accepts
// either a house checklist name (core-code) or a job type (code).
const HOUSE_CHECKLISTS = {
  research: 'core-research',
  code: 'core-code',
  data: 'core-data',
  retail: 'retail',
  b2b: 'b2b',
  core: 'core-research',
};
const JOB_TYPE_BY_CHECKLIST = {
  'core-research': 'research',
  'core-code': 'code',
  'core-data': 'data',
  retail: 'retail',
  b2b: 'b2b',
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Pipe variables arrive as environment variables with the exact names
// declared in pipe.yml. No prefix mapping: what the user sets in
// bitbucket-pipelines.yml is what this script reads.
function getVar(env, name) {
  const value = env[name];
  return value === undefined || value === null ? '' : String(value).trim();
}

function parseBool(value, fallback) {
  if (value === '' || value === undefined || value === null) return fallback;
  const v = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function parseNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function truncateToCap(text, cap, label) {
  const str = String(text == null ? '' : text);
  if (str.length <= cap) return { text: str, truncated: false, originalLength: str.length };
  const note =
    `\n\n[${label} truncated by the Tribunl pipe: ` +
    `${str.length} characters submitted as the first part only, ` +
    `cut to fit the ${cap} character cap. ` +
    `The judge did not see the omitted tail.]`;
  const room = Math.max(0, cap - note.length);
  return { text: str.slice(0, room) + note, truncated: true, originalLength: str.length };
}

function normalizeState(raw) {
  if (!raw) return '';
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/^task_state_/, '')
    .replace(/_/g, '-');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function strOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

// Resolve CHECKLIST_ID / JOB_TYPE / RUBRIC into the job type sent to
// the bridge and the checklist label recorded on the receipt. A
// custom RUBRIC (text or JSON) is passed through as the checklist;
// there is no server rubric-id lookup in this staging pack, so an
// unknown CHECKLIST_ID is a validation error, not a guess.
function resolveChecklist({ checklistId, jobType, rubric }) {
  if (rubric) {
    return { jobType: jobType || 'code', checklistId: checklistId || 'custom-rubric' };
  }
  if (checklistId) {
    const id = checklistId.toLowerCase();
    if (JOB_TYPE_BY_CHECKLIST[id]) return { jobType: JOB_TYPE_BY_CHECKLIST[id], checklistId: id };
    if (HOUSE_CHECKLISTS[id]) return { jobType: id, checklistId: HOUSE_CHECKLISTS[id] };
    return null;
  }
  const type = (jobType || 'code').toLowerCase();
  if (!HOUSE_CHECKLISTS[type]) return null;
  return { jobType: type, checklistId: HOUSE_CHECKLISTS[type] };
}

// Dedupe key for the agreement. Stable across reruns of the same
// agreement, checklist, brief, deliverable, and commit, so a
// downstream release step can dedupe on it and a pipeline rerun
// cannot pay twice. This key is recorded on the receipt for the
// caller; submit is not claimed to be server-idempotent.
function deriveIdempotencyKey({ agreementId, checklistId, briefHash, deliverableHash, commit }) {
  return (
    'tribunl-bitbucket-' +
    sha256Hex(
      [agreementId || '', checklistId || '', briefHash || '', deliverableHash || '', commit || '']
        .join('\n')
    )
  );
}

// Pay on Complete state from a verdict, per spec v0.1 sections 6 and 7.
// releasable is true only for a signed complete that is final. Every
// other outcome holds. This function never throws.
function computeReleaseState({ verdict, leaf, signer, finality, appealWaived, appealDeadline, nowMs }) {
  const held = (reason) => ({ state: 'held', reason, releasable: false });
  if (verdict === 'reject') return held('reject');
  if (verdict !== 'complete') return held('unknown-verdict');
  if (!leaf || !signer) return held('unsigned-verdict');
  if (finality === 'immediate' || appealWaived) {
    return { state: 'released', reason: null, releasable: true };
  }
  const deadlineMs = appealDeadline ? Date.parse(appealDeadline) : Number.NaN;
  if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
    return { state: 'released', reason: null, releasable: true };
  }
  return { state: 'pending-finality', reason: 'appeal-window', releasable: false };
}

// Advisory mode never marks releasable. A result that would have
// released is reported as held with reason advisory-mode, keeping
// the verdict visible while making the signal unusable for release.
function applyMode(computed, mode) {
  if (mode !== 'advisory' || !computed.releasable) return computed;
  return { state: 'held', reason: 'advisory-mode', releasable: false };
}

// Release Signal receipt (spec v0.1 schema). Unknown upstream fields
// are null, never invented. The API key never appears here.
function buildReceipt(fields) {
  return {
    specVersion: SPEC_VERSION,
    agreementId: fields.agreementId || fields.idempotencyKey || null,
    idempotencyKey: fields.idempotencyKey || null,
    rail: fields.rail || 'bitbucket-pipelines',
    railJobId: fields.railJobId || null,
    buyer: null,
    seller: null,
    verdictId: fields.taskId || null,
    taskId: fields.taskId || null,
    jobId:
      fields.jobId !== null && fields.jobId !== undefined && Number.isFinite(Number(fields.jobId))
        ? Number(fields.jobId)
        : null,
    verdict:
      fields.verdict === 'complete' || fields.verdict === 'reject' ? fields.verdict : null,
    state: fields.state,
    reason: fields.reason || null,
    mode: fields.mode || 'fail-closed',
    releasable: fields.releasable === true,
    checklistId: fields.checklistId || null,
    checklistHash: fields.checklistHash || null,
    briefHash: fields.briefHash || null,
    deliverableHash: fields.deliverableHash || null,
    evidenceRef: fields.receiptUrl || fields.leaf || null,
    leaf: fields.leaf || null,
    receiptUrl: fields.receiptUrl || null,
    signer: fields.signer || null,
    judgedAt: fields.judgedAt || null,
    appealDeadline: fields.appealDeadline || null,
    finality: fields.finality || null,
    releaseState: fields.state,
    jobValueUsd: fields.jobValueUsd === undefined ? null : fields.jobValueUsd,
    failedChecks: (fields.failedChecks || []).map((c) => ({
      id: String((c && c.id) || 'check'),
      result: String((c && c.result) || 'fail'),
      detail: String((c && (c.detail || c.reason)) || ''),
    })),
  };
}

// Env file values must be single-line. Strip anything that could
// break the file or smuggle a second variable into a later step
// that sources it.
function envValue(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function renderEnvFile(outputs) {
  return (
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${envValue(value)}`)
      .join('\n') + '\n'
  );
}

// ---------------------------------------------------------------------------
// Verdict parsing (same artifact shapes as the GitHub Action)
// ---------------------------------------------------------------------------

function artifactParts(artifact) {
  if (!artifact || typeof artifact !== 'object') return [];
  if (Array.isArray(artifact.parts)) return artifact.parts;
  const parts = [];
  if (typeof artifact.text === 'string') parts.push({ text: artifact.text });
  if (artifact.data && typeof artifact.data === 'object') parts.push({ data: artifact.data });
  return parts;
}

function parseVerdictTask(task) {
  const artifacts = task && Array.isArray(task.artifacts) ? task.artifacts : [];
  let summary = '';
  let data = null;
  for (const artifact of artifacts) {
    const name = String((artifact && artifact.name) || '');
    for (const part of artifactParts(artifact)) {
      if (name === 'tribunl-verdict-text' && typeof part.text === 'string') {
        summary = part.text;
      }
      if (name === 'tribunl-verdict-data' && part.data && typeof part.data === 'object') {
        data = part.data;
      }
    }
  }
  if (!data) {
    for (const artifact of artifacts) {
      for (const part of artifactParts(artifact)) {
        if (part.data && typeof part.data === 'object' && part.data.verdict) data = part.data;
      }
    }
  }
  if (!summary) {
    for (const artifact of artifacts) {
      for (const part of artifactParts(artifact)) {
        if (typeof part.text === 'string' && part.text.trim()) {
          summary = part.text;
          break;
        }
      }
      if (summary) break;
    }
  }
  const bundle = (data && data.evidenceBundle) || {};
  const checks = Array.isArray(bundle.checks) ? bundle.checks : [];
  const failedChecks = checks.filter(
    (c) => String((c && c.result) || '').toLowerCase() !== 'pass'
  );
  const leaf =
    data && data.leaf !== undefined && data.leaf !== null
      ? typeof data.leaf === 'string'
        ? data.leaf
        : JSON.stringify(data.leaf)
      : '';
  return {
    verdict: data && data.verdict ? String(data.verdict).toLowerCase() : '',
    summary: summary || '',
    leaf,
    rubricVersion: data && data.rubricVersion ? String(data.rubricVersion) : '',
    receiptUrl: data && data.receiptUrl ? String(data.receiptUrl) : '',
    jobId: bundle.jobId ? String(bundle.jobId) : '',
    signer:
      strOrNull(data && data.tvfSigner) ||
      strOrNull(bundle.tvfSigner) ||
      strOrNull(bundle.evaluator) ||
      '',
    judgedAt: strOrNull(bundle.judgedAt) || '',
    appealDeadline: strOrNull(data && data.appealDeadline) || '',
    checklistHash:
      strOrNull(data && data.checklistHash) ||
      strOrNull(data && data.rubricHash) ||
      strOrNull(bundle.checklistHash) ||
      '',
    checks,
    failedChecks,
    passedCount: checks.length - failedChecks.length,
    data,
  };
}

function taskState(task) {
  if (!task || typeof task !== 'object') return '';
  const raw =
    (task.status && task.status.state) ||
    task.state ||
    (typeof task.status === 'string' ? task.status : '') ||
    '';
  return normalizeState(raw);
}

function taskMessage(task) {
  if (!task || typeof task !== 'object') return '';
  const status = task.status || {};
  const candidates = [
    status.message && status.message.parts
      ? status.message.parts.map((p) => p && p.text).filter(Boolean).join(' ')
      : '',
    typeof status.message === 'string' ? status.message : '',
    task.message || '',
    task.error && (task.error.message || String(task.error)),
  ];
  return candidates.filter(Boolean).join(' ').trim();
}

function findCheckoutUrl(task) {
  const seen = new Set();
  const queue = [task];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        if (/checkout|payment/i.test(key) && /^https?:\/\//.test(value)) return value;
      } else if (value && typeof value === 'object') {
        queue.push(value);
      }
    }
  }
  const text = JSON.stringify(task || {});
  const match = text.match(/https?:\/\/[^\s"'\\]+(?:checkout|pay)[^\s"'\\]*/i);
  return match ? match[0] : '';
}

// ---------------------------------------------------------------------------
// Tribunl bridge client: create (SendMessage) and get (poll) a verdict
// ---------------------------------------------------------------------------

function createTribunlClient({ fetchFn, baseUrl, apiKey }) {
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const headers = {
    'Content-Type': 'application/json',
    'X-API-Key': apiKey,
  };

  async function readJson(res, what) {
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const detail =
        (body && body.error && (body.error.message || JSON.stringify(body.error))) ||
        (body && body.message) ||
        `HTTP ${res.status}`;
      const err = new Error(`${what} failed: ${detail}`);
      err.code = 'http-error';
      err.status = res.status;
      throw err;
    }
    if (body === null) {
      const err = new Error(`${what} returned a malformed (non-JSON) response.`);
      err.code = 'malformed';
      throw err;
    }
    if (body && body.error) {
      throw new Error(`${what} failed: ${body.error.message || JSON.stringify(body.error)}`);
    }
    return body;
  }

  return {
    async submit({ brief, deliverable, jobType, jobValueUsd, rubric }) {
      const messageId = crypto.randomUUID();
      const data = { brief, deliverable, sources: [], jobType, jobValueUsd };
      if (rubric !== undefined && rubric !== null && rubric !== '') data.rubric = rubric;
      const payload = {
        jsonrpc: '2.0',
        id: messageId,
        method: 'SendMessage',
        params: {
          message: {
            messageId,
            role: 'ROLE_USER',
            parts: [{ text: brief }, { data }],
          },
        },
      };
      const res = await fetchFn(`${root}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const body = await readJson(res, 'Tribunl submit');
      const task =
        (body && body.result && (body.result.task || body.result)) || (body && body.task) || null;
      const taskId = task && (task.id || task.taskId);
      if (!taskId) {
        const err = new Error('Tribunl submit returned no task id.');
        err.code = 'malformed';
        throw err;
      }
      return { taskId: String(taskId), task };
    },

    async pollOnce(taskId) {
      const res = await fetchFn(`${root}/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers,
      });
      const body = await readJson(res, 'Tribunl poll');
      return (
        (body && body.result && (body.result.task || body.result)) || (body && body.task) || body
      );
    },
  };
}

async function pollToTerminal({ client, taskId, timeoutSeconds, intervalSeconds, sleepFn, log, nowFn }) {
  const now = nowFn || (() => Date.now());
  const deadline = now() + timeoutSeconds * 1000;
  let lastState = '';
  for (;;) {
    const task = await client.pollOnce(taskId);
    const state = taskState(task);
    if (state && state !== lastState) {
      log(`Tribunl task ${taskId} state: ${state}`);
      lastState = state;
    }
    if (TERMINAL_STATES.has(state)) return { task, state };
    if (now() >= deadline) {
      const err = new Error(
        `Timed out after ${timeoutSeconds}s waiting for Tribunl task ${taskId} ` +
          `(last state: ${lastState || 'unknown'}). Raise POLL_TIMEOUT_SECONDS if judging needs longer.`
      );
      err.code = 'timeout';
      err.lastState = lastState || 'unknown';
      throw err;
    }
    await sleepFn(Math.max(0, intervalSeconds * 1000));
  }
}

// ---------------------------------------------------------------------------
// Main run
// ---------------------------------------------------------------------------

async function run(env, deps = {}) {
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const sleepFn = deps.sleepFn || sleep;
  const rawLog = deps.log || ((line) => console.log(line));
  const readFile = deps.readFile || ((p, enc) => fs.readFileSync(p, enc));
  const writeFile =
    deps.writeFile ||
    ((p, text) => {
      fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
      fs.writeFileSync(p, text);
    });
  const now = deps.now || (() => Date.now());

  const apiKey = getVar(env, 'TRIBUNL_API_KEY');
  // Key masking: the key lives in a secured Bitbucket variable, so
  // Bitbucket masks it in step logs. Belt and braces here: it is
  // never printed, and every log line and error is redacted first.
  const redact = (value) =>
    apiKey ? String(value).split(apiKey).join('***') : String(value);
  const log = (line) => rawLog(redact(line));

  const mode = (getVar(env, 'MODE') || 'fail-closed').toLowerCase();
  const advisory = mode === 'advisory';
  // Gate exit: fail-closed exits nonzero unless the result is a
  // final signed complete (releasable true). Advisory always exits
  // 0 and, via applyMode, never marks releasable.
  const gateExit = (releasable, message) => {
    if (releasable) return 0;
    if (message) log(`${advisory ? 'ADVISORY' : 'ERROR'}: ${message}`);
    return advisory ? 0 : 1;
  };

  const receiptFile = getVar(env, 'RECEIPT_FILE') || 'tribunl-receipt.json';
  const outputFile = getVar(env, 'OUTPUT_FILE') || 'tribunl-output.env';

  // Emit the Pay on Complete signal as an env file plus the receipt
  // JSON, both in the clone directory so the step can declare them
  // as artifacts. releasable is the string "true" only on a signed,
  // final complete in fail-closed mode. If a releasable signal
  // cannot be written to disk, this throws and the outer handler
  // holds and fails: an unwritten release signal must never look
  // like a release.
  let releaseEmitted = false;
  const emitRelease = ({ verdict, state, reason, releasable, receipt, taskId, leaf, receiptUrl, failedChecks }) => {
    const outputs = {
      TRIBUNL_VERDICT: verdict || '',
      TRIBUNL_RELEASABLE: releasable ? 'true' : 'false',
      TRIBUNL_STATE: state,
      TRIBUNL_REASON: reason || '',
      TRIBUNL_MODE: mode,
      TRIBUNL_APPEAL_DEADLINE: (receipt && receipt.appealDeadline) || '',
      TRIBUNL_IDEMPOTENCY_KEY: (receipt && receipt.idempotencyKey) || '',
      TRIBUNL_TASK_ID: taskId || (receipt && receipt.taskId) || '',
      TRIBUNL_LEAF: leaf || (receipt && receipt.leaf) || '',
      TRIBUNL_RECEIPT_URL: receiptUrl || (receipt && receipt.receiptUrl) || '',
      TRIBUNL_FAILED_CHECKS: (failedChecks || []).join(','),
    };
    try {
      writeFile(outputFile, renderEnvFile(outputs));
      if (receipt) writeFile(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
    } catch (err) {
      if (releasable) throw err;
      log(`WARNING: Could not write Tribunl output files: ${err.message}`);
    }
    releaseEmitted = true;
    return outputs;
  };
  const emitHeld = (reason, extra = {}) =>
    emitRelease({
      verdict: extra.verdict || '',
      state: extra.state || 'held',
      reason,
      releasable: false,
      receipt:
        extra.receipt ||
        buildReceipt({ state: extra.state || 'held', reason, mode, ...extra.receiptFields }),
      taskId: extra.taskId,
      leaf: extra.leaf,
      receiptUrl: extra.receiptUrl,
      failedChecks: extra.failedChecks,
    });

  try {
    const commit = env.BITBUCKET_COMMIT || 'unknown';
    const repoSlug = env.BITBUCKET_REPO_SLUG || '';
    const workspace = env.BITBUCKET_WORKSPACE || '';
    const prId = env.BITBUCKET_PR_ID || '';
    const finality = (getVar(env, 'FINALITY') || 'appeal-window').toLowerCase();
    const appealWaived = parseBool(getVar(env, 'APPEAL_WAIVED'), false);
    const debug = parseBool(getVar(env, 'DEBUG'), false);
    if (debug) log(`Tribunl pipe debug: mode=${mode} finality=${finality} commit=${commit}`);

    if (!MODES.has(mode)) {
      emitHeld('validation');
      return gateExit(
        false,
        `Variable MODE must be "fail-closed" or "advisory"; got "${mode}". ` +
          'Fail-closed is the default and the only mode that can mark releasable.'
      );
    }
    if (!FINALITIES.has(finality)) {
      emitHeld('validation');
      return gateExit(
        false,
        `Variable FINALITY must be "appeal-window" or "immediate"; got "${finality}". ` +
          'Immediate releases on complete and a later appeal cannot pull money back, ' +
          'so it is explicit opt-in chosen before judging.'
      );
    }
    if (!apiKey) {
      emitHeld('error');
      return gateExit(
        false,
        'No Tribunl API key. Save one as a secured repository or workspace variable ' +
          'named TRIBUNL_API_KEY and pass it to the pipe as TRIBUNL_API_KEY: $TRIBUNL_API_KEY. ' +
          'Never paste the literal key into bitbucket-pipelines.yml.'
      );
    }
    if (/\s/.test(apiKey)) {
      emitHeld('validation');
      return gateExit(false, 'The Tribunl API key contains whitespace; check the secured variable value.');
    }

    let rubric = getVar(env, 'RUBRIC');
    if (rubric && (rubric.startsWith('{') || rubric.startsWith('['))) {
      try {
        rubric = JSON.parse(rubric);
      } catch {
        emitHeld('validation');
        return gateExit(false, 'Variable RUBRIC looks like JSON but does not parse. Fix it or pass plain text.');
      }
    }
    const resolved = resolveChecklist({
      checklistId: getVar(env, 'CHECKLIST_ID'),
      jobType: getVar(env, 'JOB_TYPE').toLowerCase(),
      rubric,
    });
    if (!resolved) {
      emitHeld('validation');
      return gateExit(
        false,
        'Unknown CHECKLIST_ID or JOB_TYPE. House checklists: core-research, core-code, ' +
          'core-data, retail, b2b. Job types: research, code, data, retail, b2b, core. ' +
          'For a custom checklist, pass RUBRIC as text or JSON instead.'
      );
    }
    const { jobType, checklistId } = resolved;
    const jobValueUsd = parseNumber(getVar(env, 'JOB_VALUE_USD'), 100);
    if ((jobType === 'code' || jobType === 'core') && jobValueUsd < 25) {
      emitHeld('validation');
      return gateExit(false, `JOB_VALUE_USD must be at least 25 for job type ${jobType}; got ${jobValueUsd}.`);
    }

    // Brief: explicit variable, then file, then a generic default.
    // A clear brief makes a better checklist; the default exists so
    // a first run works, not because it judges as well.
    let brief = getVar(env, 'BRIEF');
    const briefFile = getVar(env, 'BRIEF_FILE');
    if (!brief && briefFile) brief = readFile(path.resolve(briefFile), 'utf8');
    if (!brief) {
      brief =
        'Judge the delivered work against the brief. For a code change, check that ' +
        'the change does what it claims, handles edge cases, and does not break ' +
        'existing behavior.';
      log('WARNING: No BRIEF or BRIEF_FILE set; using the generic default brief.');
    }
    const briefCapped = truncateToCap(brief, CAPS.brief, 'Brief');
    brief = briefCapped.text;
    if (briefCapped.truncated) {
      log(`WARNING: Brief truncated from ${briefCapped.originalLength} to ${CAPS.brief} characters.`);
    }

    // Deliverable: explicit file (usually a build artifact from an
    // earlier step), then inline content. There is no diff mode in
    // this staging pack; pass the output to judge as a file.
    let deliverable = '';
    const deliverableFile = getVar(env, 'DELIVERABLE_FILE');
    const deliverableText = getVar(env, 'DELIVERABLE');
    if (deliverableFile) {
      deliverable = readFile(path.resolve(deliverableFile), 'utf8');
    } else if (deliverableText) {
      deliverable = deliverableText;
    } else {
      emitHeld('validation');
      return gateExit(
        false,
        'No deliverable: pass DELIVERABLE_FILE (for example a build artifact from an ' +
          'earlier step) or DELIVERABLE content.'
      );
    }
    const deliverableCapped = truncateToCap(deliverable, CAPS.deliverable, 'Deliverable');
    deliverable = deliverableCapped.text;
    if (deliverableCapped.truncated) {
      log(
        `WARNING: Deliverable truncated from ${deliverableCapped.originalLength} to ${CAPS.deliverable} characters.`
      );
    }
    if (brief.length + deliverable.length > CAPS.total) {
      emitHeld('validation');
      return gateExit(
        false,
        `Brief plus deliverable is ${brief.length + deliverable.length} characters, ` +
          `over the ${CAPS.total} total cap. Shorten the brief or deliverable.`
      );
    }

    // Agreement binding for the receipt. Hashes cover the exact text
    // submitted (after caps), and the idempotency key is stable
    // across reruns unless overridden.
    const agreementId = getVar(env, 'AGREEMENT_ID');
    const briefHash = `sha256:${sha256Hex(brief)}`;
    const deliverableHash = `sha256:${sha256Hex(deliverable)}`;
    const idempotencyKey =
      getVar(env, 'IDEMPOTENCY_KEY') ||
      deriveIdempotencyKey({ agreementId, checklistId, briefHash, deliverableHash, commit });
    const railJobId =
      getVar(env, 'RAIL_JOB_ID') ||
      ([workspace, repoSlug].filter(Boolean).join('/') +
        (prId ? `#${prId}` : '') +
        `@${commit}`);
    const receiptBase = {
      agreementId: agreementId || null,
      idempotencyKey,
      railJobId,
      checklistId,
      checklistHash: rubric
        ? `sha256:${sha256Hex(typeof rubric === 'string' ? rubric : JSON.stringify(rubric))}`
        : null,
      briefHash,
      deliverableHash,
      finality,
      mode,
      jobValueUsd,
    };
    const heldReceipt = (reason, extra = {}) =>
      buildReceipt({ ...receiptBase, state: 'held', reason, releasable: false, ...extra });

    const client = createTribunlClient({
      fetchFn,
      baseUrl: getVar(env, 'BASE_URL') || DEFAULT_BASE_URL,
      apiKey,
    });

    // Idempotency guard / finalization rerun. When a prior receipt
    // is restored from the first run's artifact and it binds this
    // exact agreement (same idempotency key and deliverable hash),
    // reuse it: verify the recorded task, keep finality pinned,
    // emit the updated signal, and never submit (or charge) again.
    const priorReceiptFile = getVar(env, 'PRIOR_RECEIPT_FILE');
    if (priorReceiptFile) {
      let prior = null;
      try {
        prior = JSON.parse(readFile(path.resolve(priorReceiptFile), 'utf8'));
      } catch (err) {
        emitRelease({
          verdict: '',
          state: 'held',
          reason: 'validation',
          releasable: false,
          receipt: heldReceipt('validation'),
        });
        return gateExit(
          false,
          `PRIOR_RECEIPT_FILE ${priorReceiptFile} could not be read or parsed (${err.message}). ` +
            'Holding instead of submitting, so a broken artifact restore cannot ' +
            'create a second verdict and charge again. Fix the restore, or clear ' +
            'PRIOR_RECEIPT_FILE to judge fresh on purpose.'
        );
      }
      if (
        prior &&
        prior.idempotencyKey === idempotencyKey &&
        prior.deliverableHash === deliverableHash &&
        (prior.verdict === 'complete' || prior.verdict === 'reject')
      ) {
        log(
          `Prior receipt found for this agreement (${prior.verdict}); reusing it. ` +
            'No new verdict will be submitted.'
        );
        const pinnedFinality = FINALITIES.has(prior.finality) ? prior.finality : finality;
        if (finality !== pinnedFinality) {
          log(
            `WARNING: FINALITY is "${finality}" but this agreement was judged ` +
              `with "${pinnedFinality}". Finality is chosen before judging and cannot ` +
              'change after the verdict; using the recorded value.'
          );
        }
        let verdictNow = prior.verdict;
        let leafNow = prior.leaf || '';
        let signerNow = prior.signer || '';
        let refreshFailed = false;
        if (verdictNow === 'complete') {
          // Best-effort current-state check before releasing on a
          // recorded receipt. Fail closed if it cannot be verified.
          // Note: an appeal verdict is a separate record; if an appeal
          // was filed, check the receipt URL before releasing.
          if (!prior.taskId) {
            refreshFailed = true;
          } else {
            try {
              const taskNow = await client.pollOnce(prior.taskId);
              const stateNow = taskState(taskNow);
              if (stateNow === 'completed') {
                const parsedNow = parseVerdictTask(taskNow);
                if (parsedNow.verdict) {
                  verdictNow = parsedNow.verdict;
                  leafNow = parsedNow.leaf || leafNow;
                  signerNow = parsedNow.signer || signerNow;
                } else {
                  refreshFailed = true;
                }
              } else if (TERMINAL_STATES.has(stateNow)) {
                refreshFailed = true;
              }
            } catch (err) {
              refreshFailed = true;
              log(`WARNING: Could not verify the recorded verdict before release: ${err.message}`);
            }
          }
        }
        const computed = applyMode(
          refreshFailed
            ? { state: 'held', reason: 'error', releasable: false }
            : computeReleaseState({
                verdict: verdictNow,
                leaf: leafNow,
                signer: signerNow,
                finality: pinnedFinality,
                appealWaived,
                appealDeadline: prior.appealDeadline,
                nowMs: now(),
              }),
          mode
        );
        const updatedReceipt = {
          ...prior,
          verdict: verdictNow === 'complete' || verdictNow === 'reject' ? verdictNow : null,
          state: computed.state,
          releaseState: computed.state,
          reason: computed.reason,
          releasable: computed.releasable,
          mode,
          finality: pinnedFinality,
        };
        emitRelease({
          verdict: verdictNow,
          state: computed.state,
          reason: computed.reason,
          releasable: computed.releasable,
          receipt: updatedReceipt,
          taskId: prior.taskId || '',
          leaf: leafNow,
          receiptUrl: prior.receiptUrl || '',
          failedChecks: (prior.failedChecks || []).map((c) => c.id || 'check'),
        });
        log(
          `Pay on Complete state: ${computed.state}` +
            (computed.reason ? ` (${computed.reason})` : '') +
            `. Releasable: ${computed.releasable ? 'true' : 'false'}.`
        );
        return gateExit(
          computed.releasable,
          `Tribunl verdict for this agreement is ${verdictNow} (from the recorded receipt), ` +
            `state ${computed.state}. Holding.`
        );
      }
      log(
        'WARNING: prior receipt does not bind this agreement (different idempotency ' +
          'key, deliverable, or no verdict); judging fresh. A fresh submit can charge again.'
      );
    }

    let taskId = '';
    let task;
    let state;
    try {
      ({ taskId } = await client.submit({
        brief,
        deliverable,
        jobType,
        jobValueUsd,
        rubric: rubric || undefined,
      }));
      log(`Tribunl task submitted: ${taskId}. Polling for the verdict.`);
      const timeoutSeconds = parseNumber(getVar(env, 'POLL_TIMEOUT_SECONDS'), 600);
      const intervalRaw = getVar(env, 'POLL_INTERVAL_SECONDS');
      const intervalSeconds =
        intervalRaw !== '' && Number.isFinite(Number(intervalRaw)) && Number(intervalRaw) >= 0
          ? Number(intervalRaw)
          : 5;
      ({ task, state } = await pollToTerminal({
        client,
        taskId,
        timeoutSeconds,
        intervalSeconds,
        sleepFn,
        log,
        nowFn: now,
      }));
    } catch (err) {
      // HTTP error, malformed response, judge error, and poll
      // timeout (including a task still pending at the deadline)
      // all hold: releasable false.
      const reason =
        err && err.code === 'timeout'
          ? 'timeout'
          : err && err.code === 'malformed'
            ? 'malformed'
            : err && err.code === 'http-error'
              ? 'http-error'
              : 'error';
      emitRelease({
        verdict: '',
        state: 'held',
        reason,
        releasable: false,
        receipt: heldReceipt(reason, { taskId: taskId || null }),
        taskId,
      });
      return gateExit(false, err && err.message ? err.message : String(err));
    }

    if (state === 'auth-required') {
      const checkoutUrl = findCheckoutUrl(task);
      emitRelease({
        verdict: 'auth-required',
        state: 'held',
        reason: 'payment-required',
        releasable: false,
        receipt: heldReceipt('payment-required', { taskId }),
        taskId,
      });
      return gateExit(
        false,
        'Tribunl needs payment before judging this work (auth-required). ' +
          'CI cannot pay interactively. Set up a free trial, a prepaid balance, or a ' +
          'card on file for the API key, then rerun the pipeline.' +
          (checkoutUrl ? ` Checkout: ${checkoutUrl}` : '')
      );
    }
    if (state === 'input-required') {
      emitRelease({
        verdict: '',
        state: 'held',
        reason: 'error',
        releasable: false,
        receipt: heldReceipt('error', { taskId }),
        taskId,
      });
      return gateExit(
        false,
        `Tribunl task ${taskId} is waiting for more input (input-required), which CI cannot provide. ` +
          `Check the task at ${VERDICTS_URL} and rerun with a fuller brief or deliverable.`
      );
    }
    if (state === 'failed' || state === 'canceled' || state === 'cancelled') {
      const detail = taskMessage(task);
      emitRelease({
        verdict: '',
        state: 'held',
        reason: 'error',
        releasable: false,
        receipt: heldReceipt('error', { taskId }),
        taskId,
      });
      return gateExit(
        false,
        `Tribunl task ${taskId} ended in state ${state}.` + (detail ? ` ${detail}` : '')
      );
    }

    const parsed = parseVerdictTask(task);
    if (!parsed.verdict) {
      emitRelease({
        verdict: '',
        state: 'held',
        reason: 'malformed',
        releasable: false,
        receipt: heldReceipt('malformed', { taskId }),
        taskId,
      });
      return gateExit(
        false,
        `Tribunl task ${taskId} completed but no verdict artifact was found in the response.`
      );
    }
    if (parsed.verdict !== 'complete' && parsed.verdict !== 'reject') {
      emitRelease({
        verdict: parsed.verdict,
        state: 'held',
        reason: 'unknown-verdict',
        releasable: false,
        receipt: heldReceipt('unknown-verdict', { taskId }),
        taskId,
      });
      return gateExit(false, `Tribunl task ${taskId} returned an unknown verdict value.`);
    }

    // Appeal deadline: upstream value when given, else judged-at plus
    // the 48 hour window, else now plus the window. The receipt names
    // the deadline the state was computed against.
    const judgedMs = parsed.judgedAt ? Date.parse(parsed.judgedAt) : Number.NaN;
    const appealDeadline =
      parsed.appealDeadline ||
      new Date((Number.isFinite(judgedMs) ? judgedMs : now()) + APPEAL_WINDOW_MS).toISOString();
    const computed = applyMode(
      computeReleaseState({
        verdict: parsed.verdict,
        leaf: parsed.leaf,
        signer: parsed.signer,
        finality,
        appealWaived,
        appealDeadline,
        nowMs: now(),
      }),
      mode
    );
    const receipt = buildReceipt({
      ...receiptBase,
      taskId,
      jobId: parsed.jobId,
      verdict: parsed.verdict,
      state: computed.state,
      reason: computed.reason,
      releasable: computed.releasable,
      checklistHash: parsed.checklistHash || receiptBase.checklistHash,
      leaf: parsed.leaf || null,
      receiptUrl: parsed.receiptUrl || null,
      signer: parsed.signer || null,
      judgedAt: parsed.judgedAt || null,
      appealDeadline,
      failedChecks: parsed.failedChecks,
    });
    emitRelease({
      verdict: parsed.verdict,
      state: computed.state,
      reason: computed.reason,
      releasable: computed.releasable,
      receipt,
      taskId,
      leaf: parsed.leaf,
      receiptUrl: parsed.receiptUrl,
      failedChecks: parsed.failedChecks.map((c) => c.id || 'check'),
    });
    if (computed.state === 'pending-finality') {
      log(
        `NOTICE: Pay on Complete: complete inside the appeal window. Releasable is false ` +
          `until ${appealDeadline}. Rerun with the receipt artifact restored as ` +
          'PRIOR_RECEIPT_FILE after the deadline, or with APPEAL_WAIVED: "true" and a ' +
          'real waiver, to flip releasable to true without re-judging.'
      );
    } else if (!computed.releasable && parsed.verdict === 'complete') {
      log(
        `WARNING: Pay on Complete: complete verdict held (${computed.reason}). ` +
          'Releasable is false; no payment should release for this work.'
      );
    }
    log(
      `Tribunl verdict: ${parsed.verdict}. Passed ${parsed.passedCount} of ${parsed.checks.length} checks.` +
        (parsed.receiptUrl ? ` Receipt: ${parsed.receiptUrl}` : '')
    );
    return gateExit(
      computed.releasable,
      `Tribunl verdict is ${parsed.verdict}, state ${computed.state}` +
        (computed.reason ? ` (${computed.reason})` : '') +
        '. Holding. See the receipt artifact for the failed checks.'
    );
  } catch (err) {
    if (!releaseEmitted) {
      try {
        emitHeld(err && err.code === 'timeout' ? 'timeout' : 'error');
      } catch {
        // Outputs are best-effort on the error path; the failure
        // stands and absence of outputs means held downstream.
      }
    }
    return gateExit(false, err && err.message ? err.message : String(err));
  }
}

if (require.main === module) {
  run(process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.log(`ERROR: ${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  CAPS,
  DEFAULT_BASE_URL,
  getVar,
  parseBool,
  truncateToCap,
  normalizeState,
  resolveChecklist,
  deriveIdempotencyKey,
  computeReleaseState,
  applyMode,
  buildReceipt,
  renderEnvFile,
  envValue,
  createTribunlClient,
  pollToTerminal,
  parseVerdictTask,
  taskState,
  findCheckoutUrl,
  run,
};
