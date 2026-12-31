'use strict';
/**
 * MODEL DIVERSITY (2026-11-01: 9 of 10 T12 tasks ran on groq's openai/gpt-oss-20b, because every
 * agent asked groq first. Per-agent comparisons and peer checks were one model checking itself).
 *  - FREE_ROTATE_BY_AGENT=on: each agent starts its free providers at its roster index, so the 12
 *    agents spread evenly (4/4/4 over three providers). Off by default: nothing changes until set.
 *  - Gateway answers record the provider LiteLLM routed to (x-litellm-model-api-base), not just 'auto'.
 * The REAL gate, callLLM and callProvider run here; only fetch is faked.
 * Run: node tests/model-rotation.test.js
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const PG_PATH = require.resolve('../lib/direct-pg');
require.cache[PG_PATH] = new Module(PG_PATH, null);
Object.assign(require.cache[PG_PATH], {
  filename: PG_PATH, path: path.dirname(PG_PATH), loaded: true,
  exports: { getPgPool: () => { throw new Error('no pg'); }, pgQuery: async () => [], pgPing: async () => ({ ok: true }), closePgPool: async () => {} },
});

const ORIG = { log: console.log, warn: console.warn, error: console.error, env: { ...process.env }, fetch: global.fetch };
const A = require('../lib/ConstitutionalAgentV4');
require('../lib/emergency-halt').__setQueryImplForTests(async () => [{ emergency_halt: false }]);
const gate = require('../lib/free-tier-gate');

const ROSTER = ['trinity-orch', 'trinity-w3c', 'trinity-shofet', 'trinity-torch', 'trinity-veritas', 'trinity-gcm',
  'trinity-chesed', 'trinity-mel', 'trinity-apm', 'trinity-sophia', 'trinity-nexus', 'trinity-hdm'];
const SLOTS = [{ provider: 'nvidia', model: 'm' }, { provider: 'groq', model: 'm' }, { provider: 'openrouter', model: 'x/y:free' }];
const ON = { FREE_ROTATE_BY_AGENT: 'on' };
const names = (list) => list.map((p) => p.provider);

function agent(name, providers) {
  return Object.assign(Object.create(A.prototype), {
    name, availableProviders: [...providers], sessionMetrics: { llmCalls: 0 },
    supabase: { from: () => ({ insert: () => ({ select: () => ({ single: async () => ({ data: { id: 1 }, error: null }) }) }) }) },
  });
}
const ok = (model, headers = {}) => ({
  ok: true, status: 200, text: async () => '',
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => ({ model, choices: [{ message: { role: 'assistant', content: 'done' } }] }),
});

async function run() {
  let passed = 0;
  const test = async (name, fn) => {
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    process.env = { ...ORIG.env, GROQ_API_KEY: 'test-not-a-key', NVIDIA_API_KEY: 'test-not-a-key', OPENROUTER_API_KEY: 'test-not-a-key', OPENROUTER_MODEL: 'x/y:free' };
    for (const k of ['LLM_GATEWAY_FIRST', 'LITELLM_URL', 'LITELLM_MASTER_KEY', 'ENGINE_LLM_PROXY', 'SEAN_PAID_LOOP', 'ALLOW_PAID', 'FREE_ROTATE_BY_AGENT', 'JUDGE_MODEL_FIRST', 'REPID_API_URL', 'ENGINE_URL', 'REPID_API_KEY']) delete process.env[k];
    gate.resetExhaustion();
    try { await fn(); ORIG.log(`  ok ${name}`); passed++; }
    catch (e) { ORIG.log(`  FAIL ${name}: ${e.message}`); process.exitCode = 1; }
    finally { console.log = ORIG.log; console.warn = ORIG.warn; console.error = ORIG.error; process.env = { ...ORIG.env }; global.fetch = ORIG.fetch; }
  };

  // ── the gate ──
  await test('off (the default): every agent keeps the fixed order, groq first', async () => {
    for (let i = 0; i < 12; i++) assert.deepEqual(names(gate.orderProviders([...SLOTS], { rotateBy: i, env: {} })), ['groq', 'openrouter', 'nvidia']);
  });

  await test('on: the 12 roster positions spread first choices 4/4/4, and failover keeps the cycle', async () => {
    const first = {};
    for (let i = 0; i < 12; i++) {
      const order = names(gate.orderProviders([...SLOTS], { rotateBy: i, env: ON }));
      first[order[0]] = (first[order[0]] || 0) + 1;
      assert.equal(new Set(order).size, 3, 'every provider is still in the failover list');
    }
    assert.deepEqual(first, { groq: 4, openrouter: 4, nvidia: 4 });
    assert.deepEqual(names(gate.orderProviders([...SLOTS], { rotateBy: 1, env: ON })), ['openrouter', 'nvidia', 'groq']);
  });

  await test('on: paid slots (only when allowed) stay last; a non-free openrouter is not rotated in', async () => {
    const withPaid = [...SLOTS, { provider: 'openai', model: 'gpt' }];
    assert.deepEqual(names(gate.orderProviders(withPaid, { rotateBy: 2, env: ON, allowPaid: true })), ['nvidia', 'groq', 'openrouter', 'openai']);
    const paidOR = [{ provider: 'groq' }, { provider: 'openrouter', model: 'deepseek/deepseek-chat' }, { provider: 'nvidia' }];
    assert.deepEqual(names(gate.orderProviders(paidOR, { rotateBy: 1, env: ON })), ['nvidia', 'groq'], 'not free: still excluded');
    assert.deepEqual(names(gate.orderProviders(paidOR, { rotateBy: 1, env: ON, allowPaid: true })), ['nvidia', 'groq', 'openrouter'], 'paid: after the free ones');
  });

  await test('on, but no usable offset or fewer than two free providers: unchanged', async () => {
    for (const by of [undefined, -1, 1.5, '1']) assert.deepEqual(names(gate.orderProviders([...SLOTS], { rotateBy: by, env: ON })), ['groq', 'openrouter', 'nvidia']);
    assert.deepEqual(names(gate.orderProviders([{ provider: 'groq' }], { rotateBy: 5, env: ON })), ['groq']);
    gate.markExhausted('groq');
    assert.deepEqual(names(gate.orderProviders([...SLOTS], { rotateBy: 1, env: ON })), ['nvidia', 'openrouter'], 'an exhausted provider is still skipped');
  });

  // ── the agent ──
  await test('roster index: the 12 agents are 0..11 in AGENT_WISDOM order; an unknown name gets a stable number', async () => {
    assert.deepEqual(ROSTER.map((n) => agent(n, []).__proto__._rotationIndex.call(agent(n, []))), [...Array(12).keys()]);
    const x = agent('trinity-new', [])._rotationIndex();
    assert.ok(Number.isInteger(x) && x >= 0);
    assert.equal(agent('trinity-new', [])._rotationIndex(), x);
  });

  await test('real callLLM: with rotation on, orch asks groq, w3c openrouter, shofet nvidia first; off, all ask groq', async () => {
    const firstHost = async (name) => {
      const hosts = [];
      global.fetch = async (u) => { hosts.push(new URL(u).host); return ok('m'); };
      await agent(name, ['groq', 'openrouter', 'nvidia']).callLLM('q');
      return hosts[0];
    };
    const off = []; // one at a time: firstHost replaces the global fetch
    for (const n of ['trinity-orch', 'trinity-w3c', 'trinity-shofet']) off.push(await firstHost(n));
    assert.deepEqual(off, ['api.groq.com', 'api.groq.com', 'api.groq.com']);
    process.env.FREE_ROTATE_BY_AGENT = 'on';
    const on = [];
    for (const n of ['trinity-orch', 'trinity-w3c', 'trinity-shofet']) on.push(await firstHost(n));
    assert.deepEqual(on, ['api.groq.com', 'openrouter.ai', 'integrate.api.nvidia.com']);
  });

  await test("gateway: the model records the provider LiteLLM routed to (auto@host); no header keeps 'auto'", async () => {
    Object.assign(process.env, { LLM_GATEWAY_FIRST: 'true', LITELLM_URL: 'http://gw.test', LITELLM_MASTER_KEY: 'test-not-a-key' });
    global.fetch = async () => ok('auto', { 'x-litellm-model-api-base': 'https://integrate.api.nvidia.com/v1' });
    assert.equal((await agent('trinity-orch', ['groq']).callLLM('q')).model, 'auto@integrate.api.nvidia.com');
    global.fetch = async () => ok('auto');
    assert.equal((await agent('trinity-orch', ['groq']).callLLM('q')).model, 'auto');
    global.fetch = async () => ok('auto', { 'x-litellm-model-api-base': 'not a url' });
    assert.equal((await agent('trinity-orch', ['groq']).callLLM('q')).model, 'auto', 'a malformed header keeps the alias');
  });

  await test('control: a direct provider ignores the gateway header', async () => {
    global.fetch = async () => ok('openai/gpt-oss-20b', { 'x-litellm-model-api-base': 'https://elsewhere.test/v1' });
    assert.equal((await agent('trinity-orch', ['groq']).callLLM('q')).model, 'openai/gpt-oss-20b');
  });

  // ── JUDGE_MODEL_FIRST: a known-answer judgment asks the named model first (2026-12-01: gpt-oss vetoed
  // ~25% of statements that should pass; Nemotron 0.92-0.96 on those) ──
  const NEMO = [{ provider: 'groq', model: 'openai/gpt-oss-20b' }, { provider: 'openrouter', model: 'nvidia/nemotron-3-ultra:free' },
    { provider: 'nvidia', model: 'nvidia/nemotron-3-ultra-550b-a55b' }, { provider: 'cerebras', model: 'gpt-oss-120b' }];
  await test('gate: preferModel moves matching free slots first, in order; empty or no match changes nothing; paid never jumps', async () => {
    assert.deepEqual(names(gate.orderProviders([...NEMO], { preferModel: 'Nemotron ', env: {} })), ['openrouter', 'nvidia', 'groq', 'cerebras']);
    assert.deepEqual(names(gate.orderProviders([...NEMO], { rotateBy: 1, env: ON, preferModel: 'nemotron' })), ['openrouter', 'nvidia', 'cerebras', 'groq'], 'after rotation, the rest keep the rotated order');
    for (const p of [undefined, '', '  ', 'no-such-model']) assert.deepEqual(names(gate.orderProviders([...NEMO], { preferModel: p, env: {} })), ['groq', 'cerebras', 'openrouter', 'nvidia']);
    const paid = [{ provider: 'groq', model: 'g' }, { provider: 'openai', model: 'nemotron-lookalike' }];
    assert.deepEqual(names(gate.orderProviders(paid, { preferModel: 'nemotron', allowPaid: true, env: {} })), ['groq', 'openai']);
  });

  await test('real callLLM: JUDGE_MODEL_FIRST sends a judgment to Nemotron first, skipping the gateway; other calls and unset are unchanged', async () => {
    const firstHost = async (opts) => {
      const hosts = [];
      global.fetch = async (u) => { hosts.push(new URL(u).host); return ok('m'); };
      await agent('trinity-orch', ['groq', 'openrouter', 'nvidia']).callLLM('q', opts);
      return hosts[0];
    };
    assert.equal(await firstHost({ tools: false, judge: true }), 'api.groq.com', 'unset: off');
    process.env.JUDGE_MODEL_FIRST = 'nemotron';
    assert.equal(await firstHost({ tools: false, judge: true }), 'integrate.api.nvidia.com');
    assert.equal(await firstHost({}), 'api.groq.com', 'not a judgment: unchanged');
    Object.assign(process.env, { LLM_GATEWAY_FIRST: 'true', LITELLM_URL: 'http://gw.test', LITELLM_MASTER_KEY: 'test-not-a-key' });
    assert.equal(await firstHost({ tools: false, judge: true }), 'integrate.api.nvidia.com', 'gateway skipped for a judgment');
    assert.equal(await firstHost({}), 'gw.test', 'gateway still first for everything else');
  });

  await test('JUDGE_MODEL_FIRST failover: when Nemotron fails, the judgment moves on to the next provider (Codex on #133)', async () => {
    process.env.JUDGE_MODEL_FIRST = 'nemotron';
    const hosts = [];
    global.fetch = async (u) => {
      const h = new URL(u).host; hosts.push(h);
      return h === 'integrate.api.nvidia.com' ? { ok: false, status: 500, text: async () => 'down', headers: { get: () => null }, json: async () => ({}) } : ok('m');
    };
    const r = await agent('trinity-orch', ['groq', 'openrouter', 'nvidia']).callLLM('q', { tools: false, judge: true });
    assert.equal(r.output, 'done');
    assert.deepEqual(hosts, ['integrate.api.nvidia.com', 'api.groq.com'], hosts.join());
  });

  await test('JUDGE_MODEL_FIRST with no eligible matching model: the judgment goes exactly as without it (Codex on #133)', async () => {
    const firstHost = async (providers, opts) => {
      const hosts = [];
      global.fetch = async (u) => { hosts.push(new URL(u).host); return ok('m'); };
      await agent('trinity-orch', providers).callLLM('q', opts);
      return hosts[0];
    };
    process.env.JUDGE_MODEL_FIRST = 'nemotron';
    Object.assign(process.env, { LLM_GATEWAY_FIRST: 'true', LITELLM_URL: 'http://gw.test', LITELLM_MASTER_KEY: 'test-not-a-key' });
    assert.equal(await firstHost(['groq'], { tools: false, judge: true }), 'gw.test', 'no Nemotron key: gateway, as before');
    gate.markExhausted('nvidia'); gate.markExhausted('openrouter');
    assert.equal(await firstHost(['groq', 'openrouter', 'nvidia'], { tools: false, judge: true }), 'gw.test', 'Nemotron out of quota: gateway, as before');
    assert.equal(gate.preferredAvailable([{ provider: 'openai', model: 'nemotron-lookalike' }], 'nemotron', { allowPaid: true, env: {} }), false, 'a paid slot never counts');
  });

  await test('engine proxy: a judgment with an eligible Nemotron skips it; any other call still goes to it first', async () => {
    Object.assign(process.env, { SEAN_PAID_LOOP: 'loop3', ENGINE_LLM_PROXY: 'true', REPID_API_URL: 'https://engine.invalid', REPID_API_KEY: 'test-not-a-key', JUDGE_MODEL_FIRST: 'nemotron' });
    const firstHost = async (opts) => {
      const hosts = [];
      global.fetch = async (u) => { hosts.push(new URL(u).host); return ok('m'); };
      await agent('trinity-orch', ['groq', 'openrouter', 'nvidia']).callLLM('q', opts).catch(() => {});
      return hosts[0];
    };
    assert.equal(await firstHost({}), 'engine.invalid', 'control: the proxy is live in this setup');
    assert.equal(await firstHost({ tools: false, judge: true }), 'integrate.api.nvidia.com');
  });

  // ── Model fence: a conductor check must not answer on the maker's family (2026-12-07 18:09 UTC: 4 of 5 checks
  // answered on gpt-oss, the maker's family, and were discarded). The task's metadata.avoid_models reaches callLLM as
  // options.avoidModels (known-answer-paths.test.js). ──
  await test('gate: avoidModels drops matching slots and slots with no model name; a missing or malformed fence changes nothing', async () => {
    const slots = () => [...NEMO, { provider: 'deepseek', model: '' }];
    assert.deepEqual(names(gate.orderProviders(slots(), { avoidModels: ['GPT-OSS ', 'openai'], env: {}, allowPaid: true })), ['openrouter', 'nvidia']);
    assert.deepEqual(names(gate.orderProviders(slots(), { avoidModels: ['nemotron', 'nvidia'], env: {} })), ['groq', 'cerebras']);
    for (const bad of [undefined, null, 'gpt-oss', [], [7, null, 'x', ' ', 'y'.repeat(41)]]) {
      assert.deepEqual(names(gate.orderProviders([...NEMO], { avoidModels: bad, env: {} })), ['groq', 'cerebras', 'openrouter', 'nvidia'], String(bad));
    }
    // the direct OpenAI slot serves gpt-4o, which names neither gpt-oss nor openai: the provider key fences it (Codex on #136)
    const OAI = [{ provider: 'openai', model: 'gpt-4o' }, ...NEMO];
    assert.deepEqual(names(gate.orderProviders(OAI, { avoidModels: ['gpt-oss', 'openai'], env: {}, allowPaid: true })), ['openrouter', 'nvidia']);
    assert.ok(names(gate.orderProviders(OAI, { avoidModels: ['nemotron', 'nvidia'], env: {}, allowPaid: true })).includes('openai'), 'control: an nvidia fence leaves openai open');
    assert.deepEqual(gate.normAvoid([' GPT-OSS ', 'openai', 7, 'x', ...'abcdefghijkl'.split('').map((c) => c + c)]).length, 10, 'at most 10');
  });

  await test('real callLLM: a fenced call skips the gateway and goes only to a provider outside the fence; unfenced is unchanged', async () => {
    const hostsFor = async (opts) => {
      const hosts = [];
      global.fetch = async (u) => { hosts.push(new URL(u).host); return ok('m'); };
      await agent('trinity-orch', ['groq', 'openrouter', 'nvidia']).callLLM('q', opts);
      return hosts;
    };
    Object.assign(process.env, { LLM_GATEWAY_FIRST: 'true', LITELLM_URL: 'http://gw.test', LITELLM_MASTER_KEY: 'test-not-a-key' });
    assert.deepEqual(await hostsFor({}), ['gw.test'], 'control: the gateway answers an ordinary call');
    assert.deepEqual(await hostsFor({ avoidModels: ['gpt-oss', 'openai'] }), ['openrouter.ai'], 'groq (openai/gpt-oss-20b) is fenced off; gateway skipped');
    assert.deepEqual(await hostsFor({ avoidModels: ['x/y', 'gpt-oss'] }), ['integrate.api.nvidia.com']);
  });

  await test('fenced failover stays inside the fence: when the allowed provider fails, the call fails rather than reach the maker\'s family', async () => {
    const hosts = [];
    global.fetch = async (u) => { const h = new URL(u).host; hosts.push(h); return h === 'api.groq.com' ? ok('openai/gpt-oss-20b') : { ok: false, status: 500, text: async () => 'down', headers: { get: () => null }, json: async () => ({}) }; };
    await assert.rejects(agent('trinity-orch', ['groq', 'nvidia']).callLLM('q', { avoidModels: ['gpt-oss'] }), /All LLMs failed/);
    assert.deepEqual(hosts, ['integrate.api.nvidia.com']);
    hosts.length = 0;
    await assert.rejects(agent('trinity-orch', ['groq']).callLLM('q', { avoidModels: ['gpt-oss'] }), /MODEL_FENCE: no eligible provider outside gpt-oss/);
    assert.deepEqual(hosts, [], 'nothing outside the fence: no call at all');
  });

  await test('engine proxy: a fenced call skips it too (it picks its own vendor)', async () => {
    Object.assign(process.env, { SEAN_PAID_LOOP: 'loop3', ENGINE_LLM_PROXY: 'true', REPID_API_URL: 'https://engine.invalid', REPID_API_KEY: 'test-not-a-key' });
    const firstHost = async (opts) => {
      const hosts = [];
      global.fetch = async (u) => { hosts.push(new URL(u).host); return ok('m'); };
      await agent('trinity-orch', ['groq', 'openrouter', 'nvidia']).callLLM('q', opts).catch(() => {});
      return hosts[0];
    };
    assert.equal(await firstHost({}), 'engine.invalid', 'control: the proxy is live in this setup');
    assert.equal(await firstHost({ avoidModels: ['gpt-oss', 'x/y'] }), 'integrate.api.nvidia.com');
  });

  ORIG.log(`model-rotation.test.js: ${passed}/17 passed`);
}

run().catch((e) => { console.log = ORIG.log; ORIG.log(e); process.exit(1); });
