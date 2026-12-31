'use strict';
/**
 * CONTRACT LOOP: one run at a time, with a limit made for a whole task (2026-12-26).
 *
 * trinity-mel is the one agent on the contract loop. In December 2026 it filed 358 help requests that said
 * "Timeout after 30000ms: processTaskContract(...)". 30 s is the limit for ONE model call, but it was put around
 * the whole task, and the free 550B model alone takes about 29-38 s at the median. withTimeout is a Promise.race,
 * so nothing was stopped: 309 of the 358 finished their task right after asking for help. And the loop moved on
 * while the old run was alive, so the next task's _beginTask made the old run lose its artifact (task 448956).
 *
 * The REAL runLoop, processTaskContract, callLLM and callProvider run here. The clock, fetch and the database are fakes.
 * Run: node tests/contract-run-limit.test.js
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { mock } = require('node:test');

const PG_PATH = require.resolve('../lib/direct-pg');
require.cache[PG_PATH] = new Module(PG_PATH, null);
Object.assign(require.cache[PG_PATH], {
  filename: PG_PATH, path: path.dirname(PG_PATH), loaded: true,
  exports: { getPgPool: () => { throw new Error('no pg'); }, pgQuery: async () => [], pgPing: async () => ({ ok: true }), closePgPool: async () => {} },
});

const ORIG = { log: console.log, warn: console.warn, error: console.error, env: { ...process.env }, fetch: global.fetch };
const A = require('../lib/ConstitutionalAgentV4');
// The emergency-halt flag reads as "running" here; an unreadable flag would park every path under test.
require('../lib/emergency-halt').__setQueryImplForTests(async () => [{ emergency_halt: false }]);
const freeTier = require('../lib/free-tier-gate');

const ANSWER = '# Report\nVirtue: truth. ' + 'The README names the install command and the test command. '.repeat(8);
const say = (content) => ({ role: 'assistant', content });
const save = (content) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'save_artifact', arguments: JSON.stringify({ title: 'Report', type: 'report', content }) } }] });
const task = (id) => ({ id, title: `Report ${id}`, description: 'Write a report about the README.', success_criteria: 'A report.', task_type: 'analysis', metadata: {} });

/** The database: every write in order, and trinity_artifacts rows kept with their task_id. */
function fakeDb() {
  const writes = [];
  const artifacts = new Map();
  let next = 900;
  const from = (table) => ({
    update: (row) => { let id; const c = { eq: (k, v) => { if (k === 'id') { id = v; writes.push({ table, id, row }); } return c; }, select: async () => ({ data: [{ id }], error: null }), then: (r) => r({ data: null, error: null }) }; return c; },
    select: () => ({ eq: (_c, id) => ({ maybeSingle: async () => ({ data: artifacts.get(id) || null, error: null }) }) }),
    insert: (row) => {
      writes.push({ table, row });
      return {
        select: () => ({ single: async () => { const id = next++; if (table === 'trinity_artifacts') artifacts.set(id, { id, task_id: row.task_id, content: row.content }); return { data: { id }, error: null }; } }),
        then: (r) => r({ data: null, error: null }),
      };
    },
  });
  return {
    from, writes,
    asks: () => writes.filter((w) => w.table === 'trinity_hitl_requests').map((w) => `${w.row.task_id} ${w.row.reason}`),
    statuses: (id) => writes.filter((w) => w.table === 'trinity_tasks' && w.id === id && w.row.status).map((w) => w.row.status),
  };
}

/** One fake model request: resolves after `ms`, or never (ms = null). It stops when the caller's signal does, as fetch does. */
function request(live, ms, message, init) {
  live.count++;
  return new Promise((resolve, reject) => {
    const end = (fn, v) => { live.count--; fn(v); };
    if (init.signal) {
      if (init.signal.aborted) return end(reject, init.signal.reason);
      init.signal.addEventListener('abort', () => end(reject, init.signal.reason), { once: true });
    }
    if (ms !== null) setTimeout(() => end(resolve, { ok: true, status: 200, headers: new Map(), text: async () => '', json: async () => ({ model: 'm', choices: [{ message }] }) }), ms);
  });
}

/** Runs the real contract loop over `tasks` for `ms` of fake time. `turns[id]` lists that task's model replies: [ms, message]. */
async function runLoop(tasks, turns, ms, providers = ['nvidia']) {
  const db = fakeDb();
  const live = { count: 0, atClaim: [] };
  const inits = [];
  const queue = [...tasks];
  const t0 = Date.now();
  global.fetch = (_url, init) => {
    inits.push(init);
    const id = tasks.find((t) => JSON.parse(init.body).messages.some((m) => String(m.content).includes(`TASK: Report ${t.id}`))).id;
    const [wait, message] = turns[id].shift() || [0, say(ANSWER)];
    return request(live, wait, message, init);
  };
  const a = Object.assign(Object.create(A.prototype), {
    name: 'trinity-canary', isSurvivor: false, loopCount: 0,
    availableProviders: [...providers], claimHistory: new Map(), reputationScore: 50,
    sessionMetrics: { tasksCompleted: 0, tasksFailed: 0, llmCalls: 0 },
    wisdom: { squad: 'ALPHA', primaryVirtue: 'truth' }, supabase: db,
    isWorkEnabled: async () => true, freeTokensPaused: () => false, heartbeat: async () => {}, reportIdleIfDue: async () => {}, respawnEvergreensIfDue: async () => {},
    getNextTask: async () => { const t = queue.shift(); if (t) live.atClaim.push(live.count); return t || null; },
    claimTask: async () => true, log: async () => {}, spawnNextStep: async () => {}, updateReputation: async () => {}, trackProviderPerformance: async () => {},
    _postSubstanceGateEvent: async () => ({ recorded: true, gateEventId: 'g', fastResult: null }),
  });
  a.runLoop(); // never returns; the fake clock is what stops it
  for (let gone = 0; gone <= ms; gone += 500) { mock.timers.tick(500); for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); }
  return { db, a, live, inits, elapsed: Date.now() - t0 };
}

async function run() {
  let passed = 0;
  const test = async (name, fn) => {
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    process.env = { ...ORIG.env, ESCALATION_CONTRACT: 'true', NVIDIA_API_KEY: 'test-not-a-key', GROQ_API_KEY: 'test-not-a-key' };
    for (const k of ['LLM_GATEWAY_FIRST', 'ENGINE_LLM_PROXY', 'SEAN_PAID_LOOP', 'ALLOW_PAID', 'HAL_SUBSTANCE_GATE_ENABLED', 'ARTIFACT_GUARD_HARDENED', 'REPID_API_URL', 'ENGINE_URL', 'EMERGENCY_HALT']) delete process.env[k];
    freeTier.resetExhaustion();
    mock.timers.enable({ apis: ['setTimeout'] });
    try { await fn(); ORIG.log(`  ok ${name}`); passed++; }
    catch (e) { ORIG.log(`  FAIL ${name}: ${e.message}`); process.exitCode = 1; }
    finally { mock.timers.reset(); console.log = ORIG.log; console.warn = ORIG.warn; console.error = ORIG.error; process.env = { ...ORIG.env }; global.fetch = ORIG.fetch; }
  };

  await test('a slow answer (45 s) finishes its task and asks nobody for help', async () => {
    const { db } = await runLoop([task(1)], { 1: [[45_000, say(ANSWER)]] }, 60_000);
    assert.deepEqual(db.asks(), []);
    assert.deepEqual(db.statuses(1), ['done']);
  });

  await test('the next task is not claimed while the last one is still running, so neither loses its artifact', async () => {
    const { db, live } = await runLoop([task(1), task(2)], { 1: [[50_000, save(ANSWER)], [40_000, say('Saved.' + ANSWER)]], 2: [[5_000, say(ANSWER)]] }, 200_000);
    assert.deepEqual(live.atClaim, [0, 0], 'model requests still open when each task was claimed');
    assert.deepEqual(db.asks(), []);
    assert.deepEqual([db.statuses(1), db.statuses(2)], [['done'], ['done']]);
  });

  await test('a request that never answers is stopped at the limit: one help request, nothing left running, and the loop goes on', async () => {
    const { db, live } = await runLoop([task(1), task(2)], { 1: [[null, null]], 2: [[2_000, say(ANSWER)]] }, 460_000);
    assert.deepEqual(db.asks(), ['1 CONFUSED: Timeout after 360000ms: processTaskContract(1)']);
    assert.deepEqual(live.atClaim, [0, 0]);
    assert.equal(live.count, 0, 'the hung request was cancelled');
    assert.deepEqual([db.statuses(1), db.statuses(2)], [['failed'], ['done']]);
  });

  await test('at the limit no other provider is started for the same task', async () => {
    const { inits, db } = await runLoop([task(1)], { 1: [[null, null]] }, 400_000, ['groq', 'nvidia']);
    assert.equal(inits.length, 1);
    assert.equal(db.asks().length, 1);
  });

  await test('a run that saved its artifact and then hangs completes from the artifact, with no help request', async () => {
    const { db } = await runLoop([task(1)], { 1: [[10_000, save(ANSWER)], [null, null]] }, 400_000);
    assert.deepEqual(db.asks(), []);
    assert.deepEqual(db.statuses(1), ['done']);
  });

  await test('the engine proxy hop is cancelled by the same signal, and sends none when there is none', async () => {
    Object.assign(process.env, { ENGINE_URL: 'https://engine.invalid', REPID_API_KEY: 'test-not-a-key' });
    const { callEngineComplete } = require('../lib/engine-llm-proxy');
    const seen = [];
    global.fetch = async (_u, i) => { seen.push(i.signal); return { ok: true, status: 200, text: async () => '{"answer":"x"}' }; };
    const { signal } = new AbortController();
    await callEngineComplete({ agentName: 'a', prompt: 'q', signal });
    await callEngineComplete({ agentName: 'a', prompt: 'q', signal: null });
    assert.deepEqual(seen, [signal, undefined]);
  });

  await test('control: a call outside a contract run (the other 11 agents) sends the same request as before, with no signal', async () => {
    let init;
    global.fetch = async (_u, i) => { init = i; return { ok: true, status: 200, json: async () => ({ choices: [{ message: say('x') }] }) }; };
    await Object.assign(Object.create(A.prototype), { name: 'trinity-orch', availableProviders: ['nvidia'], sessionMetrics: { llmCalls: 0 }, supabase: fakeDb() }).callLLM('q');
    assert.deepEqual(Object.keys(init).sort(), ['body', 'headers', 'method']);
  });

  ORIG.log(`contract-run-limit.test.js: ${passed} passed`);
  process.exit(process.exitCode || 0); // the loops under test never return
}
run();
