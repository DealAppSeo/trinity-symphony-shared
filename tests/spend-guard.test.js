'use strict';
/** The agent side of the spending limit, against a stand-in database and stand-in providers. No network.
 *  The limit itself (several agents at once, midnight, approvals) is tested on a real Postgres in trinity-ecosystem,
 *  services/spend-guard/test.mjs. Run: node tests/spend-guard.test.js */
const assert = require('node:assert/strict');
const { createSpendGuard, installSpendGuard, measure, usageOf } = require('../lib/spend-guard');

const ENV = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'k', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_OWNER_CHAT_ID: '7' };
const CEREBRAS = 'https://api.cerebras.ai/v1/chat/completions';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ask = (model = 'gpt-oss-120b', extra = {}) => ({ method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra }) });
const settled = () => new Promise((r) => setTimeout(r, 20));

/** o: what the stand-ins answer. Returns the guard and everything that was sent, in order. */
function world(o = {}) {
  const sent = [];
  const realFetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const what = u.hostname === 'db.example' ? u.pathname.split('/').pop() : u.hostname;
    sent.push({ what, body });
    if (o.fail && o.fail.includes(what)) throw new Error('down');
    if (what === 'spend_guard_prices') return json([{ provider: 'nvidia', model: '*' }, { provider: 'groq', model: '*' }]);
    if (what === 'spend_guard_reserve') return json({ allowed: true, mode: 'enforce', reason: null, texts: [{ day: 'd', key: 'first:mel', body: 'about to spend', ask: null }], ...o.reserve });
    if (what === 'api.telegram.org') return json({ ok: true }, o.telegram || 200);
    if (u.hostname === 'db.example') return new Response(null, { status: 204 });
    return json(o.answer || { usage: { prompt_tokens: 10, completion_tokens: 5 } }, o.status || 200);
  };
  const guard = createSpendGuard({ service: 'T12 agents', agent: 'trinity-mel', realFetch, env: { ...ENV, ...o.env }, log: () => {} });
  return { guard, sent, order: () => sent.map((s) => s.what) };
}

const tests = {
  'off by default: fetch is the same function': () => {
    const before = globalThis.fetch;
    delete process.env.SPEND_GUARD;
    assert.equal(installSpendGuard({ service: 's', agent: 'a' }), false);
    assert.equal(globalThis.fetch, before);
  },
  'a paid call: reserved under the agent\'s name, texted, then sent, then booked at its real size': async () => {
    const w = world();
    const res = await w.guard.fetch(CEREBRAS, ask('gpt-oss-120b', { max_tokens: 100 }));
    assert.equal((await res.json()).usage.prompt_tokens, 10, 'the caller still gets the answer');
    await settled();
    assert.deepEqual(w.order(), ['spend_guard_prices', 'spend_guard_reserve', 'api.telegram.org', 'spend_guard_text_sent', 'api.cerebras.ai', 'spend_guard_settle']);
    const r = w.sent[1].body;
    assert.equal(r.p_agent, 'trinity-mel');
    assert.equal(r.p_provider, 'cerebras');
    assert.equal(r.p_out_tokens, 100);
    assert.equal(r.p_in_tokens, ask('gpt-oss-120b', { max_tokens: 100 }).body.length);
    assert.equal(w.sent[5].body.p_in_tokens, 10);
    assert.equal(w.sent[5].body.p_id, r.p_id);
  },
  'free models never touch the limit': async () => {
    const w = world();
    await w.guard.fetch('https://integrate.api.nvidia.com/v1/chat/completions', ask('nvidia/x'));
    await w.guard.fetch('https://openrouter.ai/api/v1/chat/completions', ask('nvidia/x:free'));
    assert.deepEqual(w.order(), ['spend_guard_prices', 'integrate.api.nvidia.com', 'openrouter.ai']);
  },
  'other sites and plain reads pass untouched': async () => {
    const w = world();
    await w.guard.fetch('https://example.com/x', { method: 'POST', body: '{}' });
    await w.guard.fetch('https://openrouter.ai/api/v1/key');
    assert.deepEqual(w.order(), ['example.com', 'openrouter.ai']);
  },
  'limit used up: not sent, and the question carries Yes and No': async () => {
    const w = world({ reserve: { allowed: false, reason: 'over_limit', texts: [{ day: 'd', key: 'ask:0', body: 'Allow more?', ask: 'abcd1234:ff' }] } });
    await assert.rejects(w.guard.fetch(CEREBRAS, ask()), /SPEND_LIMIT_REACHED/);
    assert.ok(!w.order().includes('api.cerebras.ai'));
    assert.deepEqual(w.sent.find((s) => s.what === 'api.telegram.org').body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['sg:y:abcd1234:ff', 'sg:n:abcd1234:ff']);
  },
  'price unknown: not sent': async () => {
    const w = world({ reserve: { allowed: false, reason: 'price_unknown', texts: [] } });
    await assert.rejects(w.guard.fetch(CEREBRAS, ask('new-model')), /SPEND_PRICE_UNKNOWN/);
    assert.ok(!w.order().includes('api.cerebras.ai'));
  },
  'database down: paid refused, free still works': async () => {
    const w = world({ fail: ['spend_guard_reserve', 'spend_guard_prices'] });
    await assert.rejects(w.guard.fetch(CEREBRAS, ask()), /SPEND_GUARD_UNREACHABLE/);
    await w.guard.fetch('https://openrouter.ai/api/v1/chat/completions', ask('x:free'));
    assert.ok(!w.order().includes('api.cerebras.ai'));
  },
  'text cannot be delivered: not sent, reservation given back': async () => {
    for (const o of [{ telegram: 500 }, { env: { TELEGRAM_BOT_TOKEN: '' } }]) {
      const w = world(o);
      await assert.rejects(w.guard.fetch(CEREBRAS, ask()), /SPEND_TEXT_FAILED/);
      assert.ok(!w.order().includes('api.cerebras.ai'));
      assert.equal(w.order().at(-1), 'spend_guard_release');
    }
  },
  'watch mode: text or database trouble never stops a call': async () => {
    const w = world({ reserve: { mode: 'watch' }, telegram: 500 });
    await w.guard.fetch(CEREBRAS, ask());
    assert.ok(w.order().includes('api.cerebras.ai'));
  },
  'two calls at once share one text, and neither leaves before it': async () => {
    const w = world();
    await Promise.all([w.guard.fetch(CEREBRAS, ask()), w.guard.fetch(CEREBRAS, ask())]);
    const o = w.order();
    assert.equal(o.filter((x) => x === 'api.telegram.org').length, 1);
    assert.ok(o.indexOf('api.telegram.org') < o.indexOf('api.cerebras.ai'));
  },
  'turned away (402, 429): reservation given back. Server error: it stands': async () => {
    for (const [status, last] of [[402, 'spend_guard_release'], [429, 'spend_guard_release'], [503, 'spend_guard_settle']]) {
      const w = world({ status });
      await w.guard.fetch(CEREBRAS, ask()); await settled();
      assert.equal(w.order().at(-1), last, String(status));
      if (status === 503) assert.equal(w.sent.at(-1).body.p_in_tokens, null);
    }
  },
  'cut off mid-call: the reservation stands': async () => {
    const w = world({ fail: ['api.cerebras.ai'] });
    await assert.rejects(w.guard.fetch(CEREBRAS, ask()), /down/); await settled();
    assert.equal(w.order().at(-1), 'api.cerebras.ai');
  },
  'sizes: no limit, several answers and images have no small ceiling': () => {
    assert.equal(measure(CEREBRAS, ask()).outTokens, null);
    assert.equal(measure(CEREBRAS, ask('m', { n: 4, max_tokens: 5 })).tooMany, true);
    assert.equal(measure(CEREBRAS, ask('m', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] })).inTokens, null);
    assert.equal(measure(CEREBRAS, { method: 'POST', body: Buffer.from([1]) }).inTokens, null);
    assert.equal(measure('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=k', { body: '{}' }).model, 'gemini-2.5-flash');
  },
  'usage is read from every shape': () => {
    assert.deepEqual(usageOf({ usage: { cost: 0.02, prompt_tokens: 1, completion_tokens: 2 } }), { usd: 0.02, inTokens: 1, outTokens: 2 });
    assert.deepEqual(usageOf({ usage: { input_tokens: 1, output_tokens: 2 } }), { usd: null, inTokens: 1, outTokens: 2 });
    assert.deepEqual(usageOf({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, thoughtsTokenCount: 3 } }), { usd: null, inTokens: 1, outTokens: 5 });
    assert.deepEqual(usageOf({}), { usd: null, inTokens: null, outTokens: null });
  },
};

(async () => {
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n`, e); process.exitCode = 1; }
  }
})();
