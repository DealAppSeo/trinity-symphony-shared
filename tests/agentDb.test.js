'use strict';

/**
 * An agent with its own database identity (lib/agent-db.js): what leaves the process, against a stand-in API.
 * What the database then allows is tested in repid-engine, tests/fleet-agent-logins.test.ts.
 *
 * Run: node tests/agentDb.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { run: makeTokens } = require('../scripts/ops/new-agent-db-tokens');

const PAIR = require('node:crypto').generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KEY = { ...PAIR.privateKey.export({ format: 'jwk' }), kid: 'synthetic-test-key', alg: 'ES256' };
const ORIG = { ...process.env };
const SHARED = ['DATABASE_URL', 'SUPABASE_DB_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_KEY'];

function tokenFor(name, opts = {}) {
  let token; const out = [];
  assert.equal(makeTokens([name, '--apply'], { key: KEY, print: (l) => out.push(l), exec: (_a, v) => { token = v; return 0; }, ...opts }), 0);
  return { token, out };
}

(async () => {
  const seen = [];
  let answer = () => [200, []];
  const api = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const r = { method: req.method, url: decodeURIComponent(req.url.replace('/rest/v1', '')), auth: req.headers.authorization, apikey: req.headers.apikey, body: raw ? JSON.parse(raw) : null };
      seen.push(r);
      const [status, body] = answer(r);
      res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
    });
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));

  const { token } = tokenFor('trinity-mel');
  const agentDb = require('../lib/agent-db');
  const { pgQuery, pgPing, getPgPool } = require('../lib/direct-pg');
  const A = require('../lib/ConstitutionalAgentV4');

  let passed = 0;
  const test = async (name, fn) => {
    process.env = { ...ORIG, SUPABASE_URL: `http://127.0.0.1:${api.address().port}`, AGENT_DB_APIKEY: 'publishable', AGENT_DB_TOKEN: token };
    SHARED.forEach((k) => delete process.env[k]);
    seen.length = 0; answer = () => [200, []];
    await fn(); passed += 1; console.log(`ok - ${name}`);
  };
  const last = () => seen.at(-1);

  await test('every request carries this agent\'s token and no other credential', async () => {
    await pgQuery('SELECT secret FROM anything', [], { label: 'emergency-halt-read' });
    await agentDb.get().client.from('trinity_tasks').select('id').eq('id', 1);
    for (const r of seen) assert.deepEqual([r.auth, r.apikey], [`Bearer ${token}`, 'publishable']);
    assert.equal(seen.length, 2);
    assert.ok(!JSON.stringify(seen).includes('SELECT'), 'no SQL leaves the process');
  });

  await test('every labelled statement in lib/ has a function, and any other is refused unsent', async () => {
    const labels = new Set();
    for (const f of fs.readdirSync(path.join(__dirname, '../lib')).filter((n) => n.endsWith('.js') && n !== 'agent-db.js')) {
      const src = fs.readFileSync(path.join(__dirname, '../lib', f), 'utf8');
      const calls = src.match(/\bpgQuery\(|\bq\(HALT_SQL/g) || [];
      const found = [...src.matchAll(/label: '([^']+)'/g)].map((m) => m[1]);
      if (calls.length) found.forEach((l) => labels.add(l));
    }
    // Written by the single fleet_heartbeat call instead.
    ['heartbeat:trinity_agent_registry', 'heartbeat:agent_heartbeat', 'heartbeat:trinity_heartbeat'].forEach((l) => assert.ok(labels.delete(l), l));
    assert.ok(labels.size >= 9, `only ${labels.size} labels found`);
    for (const label of labels) {
      await pgQuery('x', [1, null, null, null, null, null, null, null, null], { label }).catch((e) => { throw new Error(`${label}: ${e.message}`); });
    }
    seen.length = 0;
    await assert.rejects(pgQuery('DROP TABLE x', [], { label: 'other' }), /no function for "other"/);
    await assert.rejects(pgQuery('DROP TABLE x', [], { label: 'constructor' }), /no function/);
    await assert.rejects(pgQuery('DROP TABLE x'), /no function/);
    assert.throws(() => getPgPool(), /no SQL login/);
    assert.equal(seen.length, 0);
  });

  await test('the claim sends the agent\'s filters, not its name or the halt override', async () => {
    answer = () => [200, [{ id: 7, title: 't' }]];
    assert.deepEqual(await pgQuery(A.CLAIM_SQL, A.buildClaimParams('trinity-orch', 'now', [3], ['review']), { label: 'getNextTask(atomic-claim)' }), [{ id: 7, title: 't' }]);
    assert.deepEqual([last().url, last().body], ['/rpc/fleet_claim_task', { p_skip: [3], p_types: ['review'], p_max_claims: 12 }]);
  });

  await test('task updates report whether the agent still held the task', async () => {
    const db = agentDb.get().client;
    answer = () => [200, true];
    assert.deepEqual(await db.from('trinity_tasks').update({ status: 'done' }).eq('id', 5).eq('claimed_by', 'trinity-mel').select('id'), { data: [{ id: 5 }], error: null });
    assert.deepEqual([last().url, last().body], ['/rpc/fleet_update_task', { p_id: 5, p_patch: { status: 'done' }, p_if_status: null }]);
    answer = () => [200, false];
    assert.deepEqual(await db.from('trinity_tasks').update({ status: 'done' }).eq('id', 5).select('id'), { data: [], error: null });
    answer = () => [403, { code: '42501', message: 'agent credential refused' }];
    const refused = await db.from('trinity_tasks').update({ status: 'done' }).eq('id', 5).select('id');
    assert.equal(refused.data, null); assert.match(refused.error.message, /credential refused/);
  });

  await test('a repeating slot, a new task and an artifact map to their functions', async () => {
    const db = agentDb.get().client;
    answer = () => [200, true];
    assert.deepEqual(await db.from('trinity_tasks').update({ last_spawned_at: 'x' }).eq('id', 5).eq('is_evergreen', true).is('last_spawned_at', null).select('id').maybeSingle(), { data: { id: 5 }, error: null });
    assert.deepEqual(last().body, { p_id: 5, p_last: null });
    answer = () => [200, 41];
    assert.deepEqual(await db.from('trinity_tasks').insert({ title: 'n' }).select('id').single(), { data: { id: 41 }, error: null });
    assert.deepEqual(await db.from('trinity_artifacts').insert({ content: 'c' }).select('id').single(), { data: { id: 41 }, error: null });
    assert.deepEqual(seen.slice(-2).map((r) => r.url), ['/rpc/fleet_create_task', '/rpc/fleet_save_artifact']);
  });

  await test('a write with no function is refused without being sent', async () => {
    const db = agentDb.get().client;
    for (const q of [db.from('repid_agents').update({ current_repid: 1 }).eq('id', 1), db.from('trinity_agent_registry').update({ reputation_score: 1 }).eq('agent_name', 'x'),
      db.from('trinity_tasks').delete().eq('id', 1), db.from('trinity_tasks').update({ status: 'done' }), db.from('trinity_tasks').insert([{}]),
      db.from('trinity_tasks').update({ status: 'done' }).eq('id', 1).eq('assigned_to', 'x')]) assert.equal((await q).error.code, '42501');
    assert.equal(seen.length, 0);
  });

  await test('an unreadable halt flag still reads as unreadable', async () => {
    answer = () => [503, { message: 'down' }];
    await assert.rejects(pgQuery('x', [], { label: 'emergency-halt-read' }), /down/);
    assert.equal((await pgPing()).ok, false);
  });

  await test('boot refuses another agent\'s, a damaged or an expired token, and never prints it', () => {
    agentDb.assertOwnToken('trinity-mel');
    assert.throws(() => agentDb.assertOwnToken('trinity-orch'), (e) => /not trinity-orch's token/.test(e.message) && !e.message.includes(token));
    process.env.AGENT_DB_TOKEN = tokenFor('trinity-mel', { now: Date.now() - 400 * 86_400_000 }).token;
    assert.throws(() => agentDb.assertOwnToken('trinity-mel'), /expired/);
    process.env.AGENT_DB_TOKEN = 'junk';
    assert.throws(() => agentDb.assertOwnToken('trinity-mel'), /not trinity-mel's token/);
    delete process.env.AGENT_DB_APIKEY;
    assert.throws(() => agentDb.get(), /AGENT_DB_APIKEY/);
  });

  await test('boot names any shared credential still in reach, without its value', () => {
    assert.equal(agentDb.bootLines('trinity-mel').length, 1);
    process.env.DATABASE_URL = 'postgres://hidden-value';
    const lines = agentDb.bootLines('trinity-mel').join('\n');
    assert.match(lines, /WARNING.*DATABASE_URL/); assert.ok(!lines.includes('hidden-value') && !lines.includes(token));
  });

  await test('without a token nothing changes', async () => {
    delete process.env.AGENT_DB_TOKEN;
    await assert.rejects(pgQuery('SELECT 1', [], { label: 'pgPing', retries: 1 }), /DATABASE_URL/);
    assert.equal(seen.length, 0);
  });

  await test('the token script stores each token on its own service and prints none', () => {
    const sent = []; const out = [];
    const print = (l) => out.push(l);
    assert.equal(makeTokens(['trinity-mel', 'trinity-apm'], { key: KEY, print, exec: () => assert.fail('must not run') }), 0);
    assert.equal(makeTokens(['trinity-mel', 'trinity-apm', '--days', '30', '--apply'], { key: KEY, print, exec: (a, v) => { sent.push([a[5], v]); return 0; } }), 0);
    assert.deepEqual(sent.map((s) => s[0]), ['trinity-mel', 'trinity-apm']);
    for (const [name, value] of sent) {
      const [head, body, sig] = value.split('.');
      const c = JSON.parse(Buffer.from(body, 'base64url'));
      assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), { alg: 'ES256', kid: KEY.kid, typ: 'JWT' });
      assert.ok(require('node:crypto').verify('sha256', Buffer.from(`${head}.${body}`), { key: PAIR.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
      assert.equal(c.role, `fleet_${name.replace('-', '_')}`); assert.equal(c.exp - c.iat, 30 * 86_400);
      assert.ok(out.join('\n').includes(`credential_id = '${c.jti}', enabled = true WHERE agent_name = '${name}'`));
      assert.ok(!out.join('\n').includes(value));
    }
    for (const bad of [[], ['mel'], ['trinity-mel', 'trinity-mel'], ['trinity-mel;rm'], ['trinity-mel', '--days', '0']]) assert.equal(makeTokens([...bad, '--apply'], { key: KEY, print, exec: () => assert.fail('must not run') }), 2);
    for (const key of [null, 'an old shared secret', { ...KEY, d: undefined }, { ...KEY, kid: '' }, { ...KEY, crv: 'P-384' }]) assert.equal(makeTokens(['trinity-mel', '--apply'], { key, print, exec: () => assert.fail('must not run') }), 2);
    assert.ok(!out.join('\n').includes(KEY.d));
    assert.equal(makeTokens(['trinity-mel', 'trinity-apm', '--apply'], { key: KEY, print, exec: (a) => (a[5] === 'trinity-apm' ? 1 : 0) }), 1);
  });

  api.close();
  console.log(`${passed} passed`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
