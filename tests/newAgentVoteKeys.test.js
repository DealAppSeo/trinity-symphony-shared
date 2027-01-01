'use strict';

/**
 * scripts/ops/new-agent-vote-keys.js: makes each agent's own key and never shows a private one.
 * Run: node tests/newAgentVoteKeys.test.js
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { run } = require('../scripts/ops/new-agent-vote-keys');
const { readAgentVoteKey } = require('../lib/agent-vote-key');

const MEL = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
const APM = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000002';

function harness(status = () => 0) {
  const calls = [];
  const out = [];
  return {
    calls, out,
    deps: { exec: (args, input) => { calls.push({ args, input }); return status(calls.length); }, print: (l) => out.push(l) },
  };
}
let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok ${name}`); passed++; } catch (e) { console.log(`  FAIL ${name}: ${e.message}`); process.exitCode = 1; }
}
const registryIn = (out) => JSON.parse(out.find((l) => l.startsWith('{')));

test('each agent gets a different key that the agent can read and the printed public key matches', () => {
  const h = harness();
  assert.equal(run([`trinity-mel=${MEL}`, `trinity-apm=${APM}`, '--apply'], h.deps), 0);
  const registry = registryIn(h.out);
  assert.deepEqual(Object.keys(registry), [MEL, APM]);
  assert.notEqual(registry[MEL], registry[APM]);
  h.calls.forEach(({ input }, i) => {
    const own = readAgentVoteKey(input);
    assert.equal(own.agentId, [MEL, APM][i]);
    const pub = crypto.createPublicKey({ key: Buffer.from(registry[own.agentId], 'base64'), format: 'der', type: 'spki' });
    assert.equal(crypto.verify(null, Buffer.from('x'), pub, crypto.sign(null, Buffer.from('x'), own.key)), true);
  });
});

test('the private key goes to Railway on standard input: never printed, never an argument', () => {
  const h = harness();
  run([`trinity-mel=${MEL}`, '--apply'], h.deps);
  const secret = h.calls[0].input.split('.')[1];
  assert.ok(secret.length > 40);
  assert.ok(!h.out.join('\n').includes(secret));
  assert.ok(!h.calls[0].args.join(' ').includes(secret));
  assert.ok(h.calls[0].args.includes('--stdin') && h.calls[0].args.includes('--skip-deploys'));
  assert.ok(h.calls[0].args.includes('trinity-mel'));
});

test('without --apply nothing is sent and no key is printed', () => {
  const h = harness();
  assert.equal(run([`trinity-mel=${MEL}`], h.deps), 0);
  assert.equal(h.calls.length, 0);
  assert.ok(!h.out.some((l) => l.startsWith('{')));
});

test('a failure stops, and prints only the keys that were stored', () => {
  const h = harness((n) => (n === 2 ? 1 : 0));
  assert.equal(run([`trinity-mel=${MEL}`, `trinity-apm=${APM}`, '--apply'], h.deps), 1);
  assert.deepEqual(Object.keys(registryIn(h.out)), [MEL]);
});

test('a bad or repeated agent is refused before anything is sent', () => {
  for (const args of [[], ['trinity-mel'], ['trinity-mel=nope'], [`mel & calc=${MEL}`], [`trinity-mel=${MEL}`, `trinity-apm=${MEL}`], [`trinity-mel=${MEL}`, `trinity-mel=${APM}`], [`trinity-mel=${MEL}`, '--aply']]) {
    const h = harness();
    assert.equal(run([...args, '--apply'], h.deps), 2, args.join(' '));
    assert.equal(h.calls.length, 0);
  }
});

console.log(`\n${passed} passed`);
