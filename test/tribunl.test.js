'use strict';

// Mock tests only: fetch is stubbed, no network call is made, nothing
// is submitted to Tribunl, and nothing is spent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  applyMode,
  computeReleaseState,
  deriveIdempotencyKey,
  resolveChecklist,
  run,
} = require('../pipe/tribunl.js');

const COMMIT = 'abc123def456abc123def456abc123def456abcd';
const JUDGED_AT = '2026-12-20T12:00:00.000Z';
const JUDGED_MS = Date.parse(JUDGED_AT);
const SECRET = 'test-secret-key-do-not-log';

function verdictTask(verdict = 'complete', overrides = {}) {
  const bundle = {
    jobId: 9,
    evaluator: '0xsigner',
    judgedAt: JUDGED_AT,
    checks: [
      { id: 'does-the-job', result: verdict === 'complete' ? 'pass' : 'fail', detail: 'x' },
    ],
    ...(overrides.bundle || {}),
  };
  if (overrides.unsigned) delete bundle.evaluator;
  return {
    id: 'task-1',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [
      { name: 'tribunl-verdict-text', parts: [{ text: 'Summary.' }] },
      {
        name: 'tribunl-verdict-data',
        parts: [
          {
            data: {
              verdict,
              leaf: overrides.noLeaf ? '' : 'leaf-xyz',
              rubricVersion: 'code-v3',
              receiptUrl: 'https://thetribunl.com/verdicts/9',
              evidenceBundle: bundle,
            },
          },
        ],
      },
    ],
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function textResponse(text, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

// tribunl(call) answers every bridge call. POST is submit, GET is poll.
function harness({ vars = {}, tribunl, nowMs = JUDGED_MS + 1000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribunl-bitbucket-'));
  let clock = nowMs;
  const env = {
    BITBUCKET_COMMIT: COMMIT,
    BITBUCKET_WORKSPACE: 'acme',
    BITBUCKET_REPO_SLUG: 'widgets',
    TRIBUNL_API_KEY: SECRET,
    BRIEF: 'Retries must stop after three attempts.',
    DELIVERABLE: 'the delivered code',
    POLL_INTERVAL_SECONDS: '0',
    RECEIPT_FILE: path.join(dir, 'tribunl-receipt.json'),
    OUTPUT_FILE: path.join(dir, 'tribunl-output.env'),
    ...vars,
  };
  const calls = [];
  const logs = [];
  const fetchFn = async (url, options = {}) => {
    const call = { url, method: options.method || 'GET', headers: options.headers || {}, body: options.body };
    calls.push(call);
    if (url.startsWith('https://a2a.thetribunl.com')) return tribunl(call);
    throw new Error(`Unexpected fetch: ${call.method} ${url}`);
  };
  const outputs = () => {
    const text = fs.readFileSync(env.OUTPUT_FILE, 'utf8');
    const out = {};
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  };
  return {
    env,
    dir,
    calls,
    logs,
    deps: {
      fetchFn,
      // Sleep advances the injected clock so poll timeouts fire.
      sleepFn: async (ms) => { clock += Math.max(ms, 1000); },
      log: (line) => logs.push(line),
      now: () => clock,
    },
    outputs,
    receipt: () => JSON.parse(fs.readFileSync(env.RECEIPT_FILE, 'utf8')),
    submits: () => calls.filter((c) => c.method === 'POST'),
    assertNoSecretLogged() {
      assert.ok(!logs.join('\n').includes(SECRET), 'api key never in logs');
      for (const file of [env.RECEIPT_FILE, env.OUTPUT_FILE]) {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        assert.ok(!text.includes(SECRET), 'api key never in output files');
      }
    },
  };
}

function bridge(task) {
  return (call) =>
    call.method === 'POST'
      ? jsonResponse({ result: { task: { id: 'task-1', status: { state: 'TASK_STATE_WORKING' } } } })
      : jsonResponse({ result: { task } });
}

test('complete, signed, final: releasable true and gate exits 0', async () => {
  const h = harness({
    vars: { FINALITY: 'immediate' },
    tribunl: bridge(verdictTask('complete')),
  });
  const code = await run(h.env, h.deps);
  assert.equal(code, 0);
  const out = h.outputs();
  assert.equal(out.TRIBUNL_VERDICT, 'complete');
  assert.equal(out.TRIBUNL_RELEASABLE, 'true');
  assert.equal(out.TRIBUNL_STATE, 'released');
  assert.equal(h.receipt().releasable, true);
  assert.equal(h.receipt().rail, 'bitbucket-pipelines');
  assert.equal(h.submits().length, 1);
  assert.equal(h.submits()[0].headers['X-API-Key'], SECRET);
  h.assertNoSecretLogged();
});

test('complete after the appeal window: releasable true, exit 0', async () => {
  const h = harness({
    tribunl: bridge(verdictTask('complete')),
    nowMs: JUDGED_MS + 49 * 60 * 60 * 1000,
  });
  assert.equal(await run(h.env, h.deps), 0);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'true');
});

test('reject: held, releasable false, gate exits nonzero', async () => {
  const h = harness({ tribunl: bridge(verdictTask('reject')) });
  const code = await run(h.env, h.deps);
  assert.equal(code, 1);
  const out = h.outputs();
  assert.equal(out.TRIBUNL_VERDICT, 'reject');
  assert.equal(out.TRIBUNL_RELEASABLE, 'false');
  assert.equal(out.TRIBUNL_STATE, 'held');
  assert.equal(out.TRIBUNL_REASON, 'reject');
  assert.equal(out.TRIBUNL_FAILED_CHECKS, 'does-the-job');
  h.assertNoSecretLogged();
});

test('complete inside appeal window: pending-finality hold, exit nonzero', async () => {
  const h = harness({ tribunl: bridge(verdictTask('complete')) });
  const code = await run(h.env, h.deps);
  assert.equal(code, 1);
  const out = h.outputs();
  assert.equal(out.TRIBUNL_VERDICT, 'complete');
  assert.equal(out.TRIBUNL_RELEASABLE, 'false');
  assert.equal(out.TRIBUNL_STATE, 'pending-finality');
  assert.equal(out.TRIBUNL_REASON, 'appeal-window');
  assert.ok(out.TRIBUNL_APPEAL_DEADLINE);
});

test('pending task at poll timeout: held timeout, exit nonzero', async () => {
  const h = harness({
    vars: { POLL_TIMEOUT_SECONDS: '3' },
    tribunl: bridge({ id: 'task-1', status: { state: 'TASK_STATE_WORKING' } }),
  });
  const code = await run(h.env, h.deps);
  assert.equal(code, 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'timeout');
  assert.equal(h.receipt().state, 'held');
});

test('unsigned complete (no signer): held, exit nonzero', async () => {
  const h = harness({
    vars: { FINALITY: 'immediate' },
    tribunl: bridge(verdictTask('complete', { unsigned: true })),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'unsigned-verdict');
});

test('complete with no leaf: held unsigned, exit nonzero', async () => {
  const h = harness({
    vars: { FINALITY: 'immediate' },
    tribunl: bridge(verdictTask('complete', { noLeaf: true })),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'unsigned-verdict');
});

test('malformed completed task (no verdict artifact): held, exit nonzero', async () => {
  const h = harness({
    tribunl: bridge({ id: 'task-1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [] }),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'malformed');
});

test('unknown verdict value: held, exit nonzero', async () => {
  const h = harness({ tribunl: bridge(verdictTask('maybe')) });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'unknown-verdict');
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
});

test('HTTP error on submit: fail closed, exit nonzero', async () => {
  const h = harness({ tribunl: () => jsonResponse({ error: { message: 'boom' } }, 500) });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.outputs().TRIBUNL_REASON, 'http-error');
  h.assertNoSecretLogged();
});

test('HTTP error on poll: fail closed, exit nonzero', async () => {
  const h = harness({
    tribunl: (call) =>
      call.method === 'POST'
        ? jsonResponse({ result: { task: { id: 'task-1' } } })
        : jsonResponse({ message: 'gateway' }, 502),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'http-error');
});

test('non-JSON response: malformed hold, exit nonzero', async () => {
  const h = harness({ tribunl: () => textResponse('<html>not json</html>') });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'malformed');
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
});

test('auth-required (payment required): held, exit nonzero', async () => {
  const h = harness({
    tribunl: bridge({ id: 'task-1', status: { state: 'TASK_STATE_AUTH_REQUIRED' } }),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'payment-required');
});

test('missing API key: held, exit nonzero, no submit', async () => {
  const h = harness({ vars: { TRIBUNL_API_KEY: '' }, tribunl: bridge(verdictTask()) });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.submits().length, 0);
});

test('missing deliverable: validation hold, exit nonzero, no submit', async () => {
  const h = harness({ vars: { DELIVERABLE: '' }, tribunl: bridge(verdictTask()) });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'validation');
  assert.equal(h.submits().length, 0);
});

test('unknown checklist id: validation hold, no guessing, no submit', async () => {
  const h = harness({ vars: { CHECKLIST_ID: 'made-up-rubric' }, tribunl: bridge(verdictTask()) });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_REASON, 'validation');
  assert.equal(h.submits().length, 0);
});

test('advisory mode: final signed complete still never releasable, exit 0', async () => {
  const h = harness({
    vars: { MODE: 'advisory', FINALITY: 'immediate' },
    tribunl: bridge(verdictTask('complete')),
  });
  assert.equal(await run(h.env, h.deps), 0);
  const out = h.outputs();
  assert.equal(out.TRIBUNL_VERDICT, 'complete');
  assert.equal(out.TRIBUNL_RELEASABLE, 'false');
  assert.equal(out.TRIBUNL_REASON, 'advisory-mode');
  assert.equal(h.receipt().releasable, false);
});

test('advisory mode: reject and HTTP error exit 0, never releasable', async () => {
  const reject = harness({ vars: { MODE: 'advisory' }, tribunl: bridge(verdictTask('reject')) });
  assert.equal(await run(reject.env, reject.deps), 0);
  assert.equal(reject.outputs().TRIBUNL_RELEASABLE, 'false');

  const error = harness({
    vars: { MODE: 'advisory' },
    tribunl: () => jsonResponse({ error: { message: 'boom' } }, 500),
  });
  assert.equal(await run(error.env, error.deps), 0);
  assert.equal(error.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(error.outputs().TRIBUNL_REASON, 'http-error');
});

test('idempotency key derivation is stable and sensitive to every input', () => {
  const base = {
    agreementId: 'agr-1',
    checklistId: 'core-code',
    briefHash: 'sha256:aaa',
    deliverableHash: 'sha256:bbb',
    commit: COMMIT,
  };
  const key = deriveIdempotencyKey(base);
  assert.equal(key, deriveIdempotencyKey({ ...base }));
  assert.ok(key.startsWith('tribunl-bitbucket-'));
  for (const field of Object.keys(base)) {
    assert.notEqual(key, deriveIdempotencyKey({ ...base, [field]: 'changed' }), field);
  }
});

test('same inputs across reruns derive the same receipt key', async () => {
  const vars = { FINALITY: 'immediate', AGREEMENT_ID: 'agr-1' };
  const first = harness({ vars, tribunl: bridge(verdictTask('complete')) });
  const second = harness({ vars, tribunl: bridge(verdictTask('complete')) });
  await run(first.env, first.deps);
  await run(second.env, second.deps);
  assert.equal(first.receipt().idempotencyKey, second.receipt().idempotencyKey);
  assert.equal(first.receipt().agreementId, 'agr-1');
});

test('prior receipt finalizes after the window with no new submit', async () => {
  const first = harness({ tribunl: bridge(verdictTask('complete')) });
  assert.equal(await run(first.env, first.deps), 1);
  assert.equal(first.outputs().TRIBUNL_STATE, 'pending-finality');

  const second = harness({
    vars: { PRIOR_RECEIPT_FILE: first.env.RECEIPT_FILE },
    tribunl: bridge(verdictTask('complete')),
    nowMs: JUDGED_MS + 49 * 60 * 60 * 1000,
  });
  assert.equal(await run(second.env, second.deps), 0);
  assert.equal(second.outputs().TRIBUNL_RELEASABLE, 'true');
  assert.equal(second.submits().length, 0);
});

test('unreadable prior receipt holds instead of submitting', async () => {
  const h = harness({
    vars: { PRIOR_RECEIPT_FILE: '/nonexistent/tribunl-receipt.json' },
    tribunl: bridge(verdictTask('complete')),
  });
  assert.equal(await run(h.env, h.deps), 1);
  assert.equal(h.outputs().TRIBUNL_RELEASABLE, 'false');
  assert.equal(h.submits().length, 0);
});

test('deliverable and brief files are read from the clone directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribunl-bitbucket-files-'));
  const briefFile = path.join(dir, 'brief.md');
  const deliverableFile = path.join(dir, 'output.txt');
  fs.writeFileSync(briefFile, 'The output must list three retries.');
  fs.writeFileSync(deliverableFile, 'retry one, retry two, retry three');
  const h = harness({
    vars: { BRIEF: '', BRIEF_FILE: briefFile, DELIVERABLE: '', DELIVERABLE_FILE: deliverableFile, FINALITY: 'immediate' },
    tribunl: bridge(verdictTask('complete')),
  });
  assert.equal(await run(h.env, h.deps), 0);
  const sent = JSON.parse(h.submits()[0].body);
  const data = sent.params.message.parts[1].data;
  assert.equal(data.brief, 'The output must list three retries.');
  assert.equal(data.deliverable, 'retry one, retry two, retry three');
});

test('checklist resolution maps house names and job types, rejects unknown', () => {
  assert.deepEqual(resolveChecklist({ checklistId: 'core-code' }), {
    jobType: 'code',
    checklistId: 'core-code',
  });
  assert.deepEqual(resolveChecklist({ jobType: 'research' }), {
    jobType: 'research',
    checklistId: 'core-research',
  });
  assert.deepEqual(resolveChecklist({}), { jobType: 'code', checklistId: 'core-code' });
  assert.equal(resolveChecklist({ checklistId: 'nope' }), null);
  assert.equal(
    resolveChecklist({ rubric: 'Check the thing.' }).checklistId,
    'custom-rubric'
  );
});

test('computeReleaseState and applyMode hold every non-final path', () => {
  const base = { leaf: 'l', signer: 's', finality: 'appeal-window', nowMs: JUDGED_MS };
  assert.equal(computeReleaseState({ ...base, verdict: 'complete' }).releasable, false);
  assert.equal(
    computeReleaseState({ ...base, verdict: 'complete', finality: 'immediate' }).releasable,
    true
  );
  assert.equal(
    applyMode({ state: 'released', reason: null, releasable: true }, 'advisory').releasable,
    false
  );
  assert.equal(
    applyMode({ state: 'released', reason: null, releasable: true }, 'fail-closed').releasable,
    true
  );
});
