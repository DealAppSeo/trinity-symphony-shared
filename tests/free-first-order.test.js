'use strict';
/**
 * FREE FIRST (2026-12-31). Every setting here is off until it is set, and off means the old behaviour:
 *   ASK_LAST_PROVIDERS, RETRY_MISSING_AFTER_MIN, OPENROUTER_BACKUP_MODEL, OPENROUTER_KEEP_FREE, LLM_GATEWAY_POOL,
 *   and a task's metadata.private.
 * The REAL callLLM/callProvider run here; only fetch is faked. Run: node tests/free-first-order.test.js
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

const SETTINGS = ['ASK_LAST_PROVIDERS', 'RETRY_MISSING_AFTER_MIN', 'OPENROUTER_KEEP_FREE', 'LLM_GATEWAY_POOL', 'LLM_GATEWAY_FIRST',
  'FREE_ROTATE_BY_AGENT', 'ENGINE_LLM_PROXY', 'SEAN_PAID_LOOP', 'ALLOW_PAID', 'DATA_SHARE_PROVIDERS', 'COST_MODE', 'JUDGE_MODEL_FIRST', 'NVIDIA_MODEL', 'CEREBRAS_MODEL', 'ZAI_MODEL'];
for (const k of SETTINGS) delete process.env[k];
process.env.OPENROUTER_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free';
process.env.OPENROUTER_BACKUP_MODEL = 'z-ai/glm-5.3:free, google/gemma-4-31b-it:free, paid/model'; // read when the agent file loads
for (const k of ['GROQ', 'CEREBRAS', 'OPENROUTER', 'NVIDIA']) process.env[`${k}_API_KEY`] = 'test-not-a-key';

const A = require('../lib/ConstitutionalAgentV4');
require('../lib/emergency-halt').__setQueryImplForTests(async () => [{ emergency_halt: false }]);
const gate = require('../lib/free-tier-gate');
const allowance = require('../lib/openrouter-allowance');
const { gatewayHop } = require('../lib/llm-gateway');

const ENV = { ...process.env };
const NEMOTRON = 'nvidia/nemotron-3-ultra-550b-a55b';
const slots = () => [
  { provider: 'groq', model: 'openai/gpt-oss-20b' }, { provider: 'cerebras', model: 'gpt-oss-120b' },
  { provider: 'openrouter', model: `${NEMOTRON}:free` }, { provider: 'nvidia', model: NEMOTRON },
];
const order = (env, by, list = slots()) => gate.orderProviders(list, { env, rotateBy: by }).map((p) => p.provider).join(',');

/** What the fake network answers: `down` maps a model to an HTTP status; `left` is OpenRouter's count for today. */
let asked, bodies, down, left, keyReads;
global.fetch = async (url, init) => {
  if (String(url).endsWith('/api/v1/key')) {
    keyReads += 1;
    return left === null ? { ok: false, status: 500 } : { ok: true, status: 200, json: async () => ({ data: { free_model_daily_requests: { used: 1000 - left, limit: 1000, remaining: left } } }) };
  }
  const body = JSON.parse(init.body);
  asked.push(`${new URL(url).host}|${body.model}`); bodies.push(body);
  const d = down[body.model];
  if (d) return { ok: false, status: d.status, text: async () => d.text || 'no', json: async () => ({}) };
  return { ok: true, status: 200, text: async () => '', json: async () => ({ model: body.model, choices: [{ message: { role: 'assistant', content: 'done' } }] }) };
};
const ALL = ['groq', 'cerebras', 'openrouter', 'nvidia', 'openrouter2'];
const agent = (providers = ALL) => Object.assign(Object.create(A.prototype), { name: 'trinity-test', availableProviders: [...providers], sessionMetrics: { llmCalls: 0 } });
const hosts = () => asked.map((a) => a.split('|')[0]);

(async () => {
  let passed = 0;
  const test = async (name, fn) => {
    for (const k of Object.keys(process.env)) if (!(k in ENV)) delete process.env[k];
    Object.assign(process.env, ENV);
    gate.resetExhaustion(); allowance.reset();
    asked = []; bodies = []; down = {}; left = 1000; keyReads = 0;
    const log = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    let err;
    try { await fn(); } catch (e) { err = e; } finally { Object.assign(console, log); }
    if (err) { console.log(`  FAIL ${name}\n${err.stack}`); process.exitCode = 1; } else { console.log(`  ok ${name}`); passed += 1; }
  };

  await test('nothing set: the order is what it was, and the count is never read', async () => {
    assert.equal(order({}, 0), 'groq,cerebras,openrouter,nvidia');
    assert.equal(order({ FREE_ROTATE_BY_AGENT: 'on' }, 1), 'cerebras,openrouter,nvidia,groq');
    await agent(['groq', 'cerebras']).callLLM('hi');
    assert.deepEqual(hosts(), ['api.groq.com']);
    assert.equal(keyReads, 0);
  });

  await test('ASK_LAST_PROVIDERS: last for every agent, in the order given, and still there', async () => {
    const env = { FREE_ROTATE_BY_AGENT: 'on', ASK_LAST_PROVIDERS: 'groq, cerebras' };
    for (let i = 0; i < 12; i++) assert.ok(order(env, i).endsWith(',groq,cerebras'), `agent ${i}: ${order(env, i)}`);
    assert.notEqual(order(env, 0), order(env, 3)); // the free ones still rotate
    assert.ok(!gate.orderProviders(slots(), { env, avoidModels: ['gpt-'] }).some((p) => ['groq', 'cerebras'].includes(p.provider)));
  });

  await test('the real agent asks Cerebras only when every free model failed', async () => {
    process.env.ASK_LAST_PROVIDERS = 'groq,cerebras';
    await agent().callLLM('hi');
    assert.deepEqual(asked, [`openrouter.ai|${NEMOTRON}:free`]);
    asked = [];
    for (const m of [`${NEMOTRON}:free`, NEMOTRON, 'z-ai/glm-5.3:free', 'openai/gpt-oss-20b']) down[m] = { status: 503 };
    await agent().callLLM('hi');
    assert.deepEqual(hosts(), ['openrouter.ai', 'integrate.api.nvidia.com', 'openrouter.ai', 'api.groq.com', 'api.cerebras.ai']);
  });

  await test('an NVIDIA outage: the second maker answers, and the lost model is asked again after the wait', async () => {
    process.env.ASK_LAST_PROVIDERS = 'groq,cerebras'; process.env.RETRY_MISSING_AFTER_MIN = '60';
    down[NEMOTRON] = down[`${NEMOTRON}:free`] = { status: 404 };
    const a = agent();
    await a.callLLM('hi');
    assert.equal(asked.at(-1), 'openrouter.ai|z-ai/glm-5.3:free');
    assert.deepEqual(bodies.at(-1).reasoning, { effort: 'low' });
    assert.deepEqual(a.availableProviders, ALL); // nobody was dropped until the restart
    asked = []; await a.callLLM('again');
    assert.deepEqual(asked, ['openrouter.ai|z-ai/glm-5.3:free']); // and the missing ones are not asked every time
    const in61 = new Date(Date.now() + 61 * 60000);
    assert.ok(gate.orderProviders(slots(), { env: {}, now: in61 }).some((p) => p.provider === 'nvidia'));
  });

  await test('CONTROL: without the wait, a 404 still drops the provider until a restart', async () => {
    down[`${NEMOTRON}:free`] = { status: 404 };
    const a = agent(['openrouter', 'nvidia']); await a.callLLM('hi');
    assert.deepEqual(a.availableProviders, ['nvidia']);
    for (const v of [undefined, '', 'yes', '0', '4', '1441', '-5']) assert.equal(gate.retryMissingMs({ RETRY_MISSING_AFTER_MIN: v }), 0, String(v));
  });

  await test('OPENROUTER_KEEP_FREE: at the line, both OpenRouter models are left alone; above it, or unknown, they are asked', async () => {
    process.env.OPENROUTER_KEEP_FREE = '350'; process.env.ASK_LAST_PROVIDERS = 'groq,cerebras';
    left = 351; await agent().callLLM('hi'); assert.equal(hosts()[0], 'openrouter.ai');
    await agent().callLLM('hi'); assert.equal(keyReads, 1); // one read covers two minutes
    allowance.reset(); asked = []; left = 350; await agent().callLLM('hi');
    assert.deepEqual(hosts(), ['integrate.api.nvidia.com']);
    allowance.reset(); asked = []; left = null; await agent().callLLM('hi'); assert.equal(hosts()[0], 'openrouter.ai');
  });

  await test("yesterday's count does not hold anyone back today", async () => {
    const env = { OPENROUTER_KEEP_FREE: '350', OPENROUTER_API_KEY: 'k' };
    const t = Date.parse('2026-12-31T23:58:00Z'); left = 10;
    await allowance.refresh({ env, now: t });
    assert.equal(allowance.held({ env, now: t }), true);
    assert.equal(allowance.held({ env, now: t + 3 * 60000 }), false);
  });

  await test('a check that may not use Nemotron: GLM is busy, so the next free maker answers, not Cerebras', async () => {
    process.env.ASK_LAST_PROVIDERS = 'groq,cerebras';
    const all = [...ALL, 'openrouter3'];
    down['z-ai/glm-5.3:free'] = { status: 429, text: 'z-ai/glm-5.3:free is temporarily rate-limited upstream' };
    const r = await agent(all).callLLM('hi', { avoidModels: ['nemotron', 'nvidia'] });
    assert.deepEqual(asked, ['openrouter.ai|z-ai/glm-5.3:free', 'openrouter.ai|google/gemma-4-31b-it:free']);
    assert.equal(r.provider, 'openrouter');
    assert.equal(bodies.at(-1).reasoning, undefined); // only GLM is told to think less
    asked = []; down['google/gemma-4-31b-it:free'] = down['openai/gpt-oss-20b'] = { status: 503 };
    await agent(all).callLLM('hi', { avoidModels: ['nemotron', 'nvidia'] });
    assert.equal(hosts().at(-1), 'api.cerebras.ai'); // still the last resort
  });

  await test('backup models: free ones only, no repeats, at most four; each is covered by the account-wide rules', async () => {
    const of = (v) => gate.backupModels({ OPENROUTER_BACKUP_MODEL: v });
    assert.deepEqual(of('a/x:free, b/y, a/x:free,c/z:free'), ['a/x:free', 'c/z:free']);
    assert.deepEqual(of('1:free,2:free,3:free,4:free,5:free').length, 4);
    for (const v of ['', undefined, 'z-ai/glm-5.3', ',']) assert.deepEqual(of(v), []);
    gate.markExhausted('openrouter3', new Date(), 'HTTP 429: Rate limit exceeded: free-models-per-day');
    for (const s of gate.OPENROUTER_SLOTS) assert.ok(gate.isExhausted(s), s);
    gate.resetExhaustion();
    asked = []; await agent([...ALL, 'openrouter3']).callLLM('hi', { privateText: true });
    assert.deepEqual(hosts(), ['api.groq.com']);
  });

  await test('a spent day stops both OpenRouter models; a busy minute stops one, for 90 seconds', async () => {
    const now = new Date('2026-12-31T10:00:00Z');
    gate.markExhausted('openrouter', now, 'HTTP 429: Rate limit exceeded: free-models-per-day');
    assert.ok(gate.isExhausted('openrouter2', now));
    gate.resetExhaustion();
    gate.markExhausted('openrouter', now, 'HTTP 429: Rate limit exceeded: free-models-per-min.');
    assert.ok(!gate.isExhausted('openrouter2', now));
    assert.ok(!gate.isExhausted('openrouter', new Date(now.getTime() + 91000)));
  });

  await test('a private task never goes to a host that may keep prompts', async () => {
    assert.deepEqual(A.modelFence({ metadata: { private: true } }), { privateText: true });
    assert.deepEqual(A.modelFence({ metadata: { private: "no" } }), {});
    process.env.ASK_LAST_PROVIDERS = 'groq,cerebras'; process.env.LLM_GATEWAY_FIRST = 'true';
    process.env.LITELLM_URL = 'https://gateway.test'; process.env.LITELLM_MASTER_KEY = 'k';
    down['openai/gpt-oss-20b'] = { status: 503 };
    await agent().callLLM('hi', { privateText: true });
    assert.deepEqual(hosts(), ['api.groq.com', 'api.cerebras.ai']);
  });

  await test('the backup must be a free model, and its answers are logged as OpenRouter', async () => {
    assert.ok(!gate.isFreeSlot({ provider: 'openrouter2', model: 'z-ai/glm-5.3' }, false));
    const r = await agent(['openrouter2']).callLLM('hi');
    assert.equal(r.provider, 'openrouter');
    assert.ok(gate.dataShareAllowed('openrouter2', { DATA_SHARE_PROVIDERS: 'openrouter' }));
    assert.ok(!gate.dataShareAllowed('openrouter2', { DATA_SHARE_PROVIDERS: 'groq' }));
  });

  await test('LLM_GATEWAY_POOL names the pool; unset, the pools are what they were', async () => {
    Object.assign(process.env, { LLM_GATEWAY_FIRST: 'true', LITELLM_URL: 'https://gateway.test', LITELLM_MASTER_KEY: 'k' });
    assert.equal(gatewayHop('code').provider.model, 'auto-coder');
    assert.equal(gatewayHop('x').provider.model, 'auto');
    process.env.LLM_GATEWAY_POOL = 'free-nvidia';
    assert.equal(gatewayHop('code').provider.model, 'free-nvidia');
  });

  console.log(`free-first-order: ${passed} passed`);
  process.exit(process.exitCode || 0);
})();
