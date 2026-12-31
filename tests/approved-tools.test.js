'use strict';
/**
 * No agent gains a tool without someone approving it by name.
 *
 * Reads the tools from the request the agent really sends to a model, with the toolbelt on, and compares
 * them with APPROVED. A tool that writes, pays, runs commands or changes settings must not be added here
 * until one-use approvals cover it (standing rule in the security plan).
 *
 * It also calls an unapproved name, so a branch added to the tool loop without a schema is not a way round.
 *
 * Run: node tests/approved-tools.test.js
 */
process.env.SWARM_TOOLBELT = 'on';
delete process.env.SWARM_TOOLBELT_HOSTS;

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const Module = require('node:module');

const PG_PATH = require.resolve('../lib/direct-pg');
require.cache[PG_PATH] = new Module(PG_PATH, null);
Object.assign(require.cache[PG_PATH], {
  filename: PG_PATH, path: path.dirname(PG_PATH), loaded: true,
  exports: { getPgPool: () => { throw new Error('no pg in this test'); }, pgQuery: async () => [], pgPing: async () => ({ ok: true }), closePgPool: async () => {} },
});
// The emergency-halt flag reads as "running" here; an unreadable flag would park every path under test.
require('../lib/emergency-halt').__setQueryImplForTests(async () => [{ emergency_halt: false }]);
const A = require('../lib/ConstitutionalAgentV4');
const toolbelt = require('../lib/swarm-toolbelt');

/** name -> the arguments it takes. A new argument is a new ability, so it needs approval too. */
const APPROVED = {
  save_artifact: ['content', 'title', 'type'],
  http_get: ['url'],
  read_engine_stats: [],
  report_unmeasurable: ['what', 'why'],
};
const APPROVED_HOSTS = ['api.hyperdag.org', 'base-sepolia.blockscout.com', 'hyperdag.org',
  'repid-engine-production.up.railway.app', 'sepolia.basescan.org', 'trustshell.dev'];
const UNAPPROVED = ['run_sql', 'exec', 'shell', 'pay', 'send_payment', 'set_config', 'http_post', 'write_file'];

(async () => {
  process.env.GROQ_API_KEY = 'synthetic';
  const requests = [];
  global.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const message = requests.length === 1
      ? { role: 'assistant', content: null, tool_calls: UNAPPROVED.map((name) => ({ id: crypto.randomUUID(), type: 'function', function: { name, arguments: '{}' } })) }
      : { role: 'assistant', content: 'done' };
    return { ok: true, status: 200, text: async () => '', json: async () => ({ choices: [{ message }] }) };
  };
  const agent = Object.assign(Object.create(A.prototype), { name: 'trinity-canary', availableProviders: ['groq'], sessionMetrics: { llmCalls: 0 }, currentTaskId: 1 });
  await agent.callLLM([{ role: 'user', content: 'hi' }]);

  const offered = Object.fromEntries(requests[0].tools.map((t) => [t.function.name, Object.keys(t.function.parameters.properties || {}).sort()]));
  assert.deepEqual(offered, APPROVED, 'the tools offered to the model are not the approved ones');
  assert.deepEqual([...toolbelt.ALLOWED_HOSTS].sort(), APPROVED_HOSTS, 'the hosts http_get can reach are not the approved ones');

  const answers = requests[1].messages.filter((m) => m.role === 'tool');
  assert.equal(answers.length, UNAPPROVED.length);
  for (const a of answers) assert.match(a.content, /is not a tool available to you/);
  console.log('approved-tools: ok');
})().catch((e) => { console.error(e); process.exit(1); });
