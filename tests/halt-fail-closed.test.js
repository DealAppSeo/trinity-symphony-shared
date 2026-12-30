// node tests/halt-fail-closed.test.js
//
// "I could not read the emergency halt" must stop work, and a halt pulled while a task is running
// must stop that task. The attacks below all succeeded before this change:
//   - a slow, dropped or erroring read let an agent whose last read was "running" claim new work;
//   - deleting the singleton row (or the column) read as "not halted";
//   - a halt set mid-task was not looked at until the next loop, so the tool call, the artifact, the
//     verdict and the finished-task write all still went out.
// Offline: the database is a stub, and no request leaves the process.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const PG_PATH = require.resolve('../lib/direct-pg');
require.cache[PG_PATH] = new Module(PG_PATH, null);
Object.assign(require.cache[PG_PATH], {
  filename: PG_PATH, path: path.dirname(PG_PATH), loaded: true,
  exports: { getPgPool: () => { throw new Error('no pg in this test'); }, pgQuery: async () => [], pgPing: async () => ({ ok: true }), closePgPool: async () => {} },
});

const halt = require('../lib/emergency-halt');
const A = require('../lib/ConstitutionalAgentV4');

const RUNNING = async () => [{ emergency_halt: false }];
const HALTED = async () => [{ emergency_halt: true }];
const DOWN = async () => { throw new Error('pooler unreachable'); };

let read = RUNNING;
function use(fn) { read = fn; halt.bustHaltCache(); }
function fresh(fn) {
  halt.__resetForTests();
  read = fn;
  halt.__setQueryImplForTests((...a) => read(...a));
  delete process.env.EMERGENCY_HALT_MODE;
}

const ORIG_FETCH = global.fetch;
const ORIG = { log: console.log, warn: console.warn, error: console.error };
let warnings = [];
let passed = 0;
let failed = 0;
async function test(name, fn) {
  warnings = [];
  console.log = () => {};
  console.warn = (...a) => warnings.push(a.join(' '));
  console.error = () => {};
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  Object.assign(console, ORIG);
  global.fetch = ORIG_FETCH;
  if (err) { failed++; console.log(`  FAIL ${name}: ${String(err.message).split('\n')[0]}`); } else { passed++; console.log(`  ok   ${name}`); }
}

/** The real task paths on a recording database. */
function agent() {
  const writes = [];
  const from = (table) => {
    const w = { table, where: {} };
    const chain = {
      update: (row) => { w.op = 'update'; w.row = row; writes.push(w); return chain; },
      insert: (row) => { w.op = 'insert'; w.row = row; writes.push(w); return chain; },
      select: () => chain,
      eq: (c, v) => { w.where[c] = v; return chain; },
      single: async () => ({ data: { id: 1 }, error: null }),
      maybeSingle: async () => ({ data: { id: 1, task_id: 7, content: 'x'.repeat(300) }, error: null }),
      then: (ok) => ok({ data: [{ id: 7 }], error: null }),
    };
    return chain;
  };
  const a = Object.assign(Object.create(A.prototype), {
    name: 'trinity-test',
    availableProviders: ['groq'],
    sessionMetrics: { tasksCompleted: 0, tasksFailed: 0, llmCalls: 0 },
    claimHistory: new Map(),
    wisdom: { squad: 'ALPHA', primaryVirtue: 'truth' },
    supabase: { from },
    claimTask: async () => true,
    log: async () => {},
    trackProviderPerformance: async () => {},
    evaluateResult: async () => ({ score: 80 }),
    validateSubstance: async () => ({ ok: true }),
    _postSubstanceGateEvent: async () => ({ recorded: false }),
    updateReputation: async () => {},
    spawnNextStep: async () => { writes.push({ table: 'spawn', op: 'spawn' }); },
  });
  return { a, writes };
}
const TASK = { id: 7, title: 'write a note', description: 'a short note please', success_criteria: 'exists', task_type: 'analysis', metadata: {} };
const LONG = `# Note\n${'word '.repeat(100)}`;
const reply = (message) => ({ ok: true, status: 200, headers: new Headers(), text: async () => '', json: async () => ({ choices: [{ message }] }) });
const wantsToSave = {
  role: 'assistant', content: null,
  tool_calls: [{ id: 't1', type: 'function', function: { name: 'save_artifact', arguments: JSON.stringify({ title: 't', content: LONG, type: 'report' }) } }],
};
const saved = (writes) => writes.filter((w) => w.table === 'trinity_artifacts');
const finished = (writes) => writes.filter((w) => w.table === 'trinity_tasks' && w.row && w.row.status === 'done');
const released = (writes) => writes.filter((w) => w.table === 'trinity_tasks' && w.row && w.row.status === 'pending');
const failedRows = (writes) => writes.filter((w) => w.table === 'trinity_tasks' && w.row && w.row.status === 'failed');

(async () => {
  process.env.GROQ_API_KEY = 'test';
  console.log('1. an unreadable halt parks the agent');

  for (const [name, fn] of [
    ['the database errors', DOWN],
    ['the row is gone', async () => []],
    ['the column is gone', async () => { throw Object.assign(new Error('x'), { code: '42703' }); }],
    ['the table is gone', async () => { throw Object.assign(new Error('x'), { code: '42P01' }); }],
    ['the value is NULL', async () => [{ emergency_halt: null }]],
    ['the value is not a boolean', async () => [{ emergency_halt: 'maybe' }]],
  ]) {
    await test(`never read, ${name}`, async () => {
      fresh(fn);
      assert.equal(await halt.shouldParkForHalt('t'), true);
    });
    await test(`last read said running, then ${name}`, async () => {
      fresh(RUNNING);
      assert.equal(await halt.shouldParkForHalt('t'), false, 'control: a running fleet must run');
      use(fn);
      assert.equal(await halt.shouldParkForHalt('t'), true);
    });
  }

  await test('a read that never returns parks within its time limit', async () => {
    fresh(() => new Promise(() => {}));
    const t0 = Date.now();
    assert.equal(await halt.shouldParkForHalt('t'), true);
    assert.ok(Date.now() - t0 < halt.TIMEOUT_MS + 1500);
  });

  await test('one good read resumes work', async () => {
    fresh(DOWN);
    assert.equal(await halt.shouldParkForHalt('t'), true);
    use(RUNNING);
    assert.equal(await halt.shouldParkForHalt('t'), false);
  });

  await test('an unknown state is logged as unknown, not as an operator halt', async () => {
    fresh(DOWN);
    await halt.shouldParkForHalt('t');
    assert.ok(warnings.some((w) => /HALT STATE UNKNOWN/.test(w)), warnings.join(' | '));
    assert.ok(!warnings.some((w) => /EMERGENCY HALT ACTIVE/.test(w)), warnings.join(' | '));
  });

  console.log('2. a halt pulled mid-task stops that task');

  for (const [method, label] of [['processTask', 'legacy path'], ['processTaskContract', 'contract path']]) {
    for (const [state, fn] of [['halt set', HALTED], ['halt unreadable', DOWN]]) {
      await test(`${label}, ${state} while the model is answering: its save is refused and the task is released`, async () => {
        fresh(RUNNING);
        const { a, writes } = agent();
        a._beginTask(TASK);
        let calls = 0;
        global.fetch = async () => { calls++; use(fn); return reply(calls === 1 ? wantsToSave : { content: LONG }); };
        const err = await a[method](TASK).then(() => null, (e) => e);
        assert.equal(saved(writes).length, 0, 'an artifact was written during the halt');
        assert.equal(finished(writes).length, 0, 'the task was marked done during the halt');
        assert.equal(failedRows(writes).length, 0, 'a halt is not a failure of the task');
        assert.equal(calls, 1, 'the model was called again after the halt');
        if (method === 'processTask') {
          assert.equal(released(writes).length, 1, 'the task must go back to the queue');
          assert.equal(a.claimHistory.get(TASK.id) || 0, 0, 'a halt must not count towards the retry limit');
        } else {
          assert.equal(err && err.name, 'EmergencyHaltError', 'runLoop releases it on this error');
        }
      });

      await test(`${label}, ${state} after a plain text answer: nothing is saved or finished`, async () => {
        fresh(RUNNING);
        const { a, writes } = agent();
        a._beginTask(TASK);
        global.fetch = async () => { use(fn); return reply({ content: LONG }); };
        await a[method](TASK).catch(() => {});
        assert.equal(saved(writes).length + finished(writes).length, 0);
        assert.equal(writes.filter((w) => w.op === 'spawn').length, 0, 'a follow-up task was spawned');
      });
    }

    await test(`${label}, control: with no halt the same task saves and finishes`, async () => {
      fresh(RUNNING);
      const { a, writes } = agent();
      a._beginTask(TASK);
      let calls = 0;
      global.fetch = async () => reply(++calls === 1 ? wantsToSave : { content: LONG });
      await a[method](TASK);
      assert.equal(saved(writes).length, 1);
      assert.equal(finished(writes).length, 1);
    });
  }

  await test('halted after the result was written: no follow-up is spawned, and the finished task is not put back in the queue', async () => {
    fresh(RUNNING);
    const { a, writes } = agent();
    a._beginTask(TASK);
    a.spawnNextStep = A.prototype.spawnNextStep;
    a._finishIfOwned = async (...args) => { const r = await A.prototype._finishIfOwned.apply(a, args); use(HALTED); return r; };
    global.fetch = async () => reply({ content: LONG });
    await a.processTask(TASK);
    assert.equal(finished(writes).length, 1);
    assert.equal(writes.filter((w) => w.table === 'trinity_tasks' && w.op === 'insert').length, 0);
    for (const w of released(writes)) {
      assert.deepEqual(w.where, { id: TASK.id, claimed_by: a.name, status: 'doing' }, 'the release must only match a task still in progress');
    }
  });

  await test('a verdict is not posted while halted', async () => {
    fresh(HALTED);
    const { a } = agent();
    let sent = 0;
    global.fetch = async () => { sent++; return { ok: true, status: 200, json: async () => ({}) }; };
    Object.assign(process.env, { PEER_VERIFY_HMAC_SECRET: 'x', REPID_API_KEY: 'x' });
    await assert.rejects(a._postPeerVerdict(1, 'verified'), { name: 'EmergencyHaltError' });
    assert.equal(sent, 0);
  });

  await test('a peer_verify ballot stopped by a halt is released, not failed', async () => {
    fresh(RUNNING);
    const { a, writes } = agent();
    a.processPeerVerifyTask = async () => { use(HALTED); await a._postPeerVerdict(1, 'verified'); };
    await a.processTask({ ...TASK, task_type: 'peer_verify', metadata: { peer_verification_queue_id: 1 } });
    assert.equal(failedRows(writes).length, 0);
    assert.equal(released(writes).length, 1);
  });

  await test('EMERGENCY_HALT_MODE=off still switches the check off (operator escape hatch)', async () => {
    fresh(DOWN);
    process.env.EMERGENCY_HALT_MODE = 'off';
    assert.equal(await halt.shouldParkForHalt('t'), false);
    delete process.env.EMERGENCY_HALT_MODE;
  });

  console.log(`\nhalt-fail-closed.test.js: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
