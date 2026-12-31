'use strict';
/**
 * SUBSTANCE_GATE_QUOTES (off | shadow): judge a conductor QUOTING job by its quotes, not by word overlap.
 * off (unset, unknown, even "on") = today's behaviour exactly. shadow = same status as today, plus metadata.quote_gate
 * holding the answerGate verdict (VERIFIED / FAILED / NOT_CHECKED). Synthetic text only.
 * Run: node tests/quote-gate.test.js
 */
const assert = require('node:assert/strict');
const { quoteGateMode, isQuotingJob, sourceOf, quoteGateVerdict, answerGate } = require('../lib/quote-gate');
const A = require('../lib/ConstitutionalAgentV4');
// The emergency-halt flag reads as "running" here; an unreadable flag would park every path under test.
require('../lib/emergency-halt').__setQueryImplForTests(async () => [{ emergency_halt: false }]);
const ORIG = { log: console.log, warn: console.warn, error: console.error, env: { ...process.env } };

// A synthetic source and the description the conductor writes around it (E:\dev\ops\loop\conductor-loop.mjs).
const SOURCE = 'The harbour office opens at nine each morning. Visitors must sign the book before they enter the yard. ' +
  'No boat may leave the dock without a written permit from the harbour master. Fees are paid in cash at the gate, ' +
  'and a receipt is given for every payment. The yard closes at dusk, and the gate is locked by the night keeper.';
const DONE_WHEN = 'List the rules for visitors and boats, quoting the harbour text exactly, with the rule about permits.';
const RULES = '\nRules: use only the text supplied here. Quote it exactly. If something is not in the text, write NOT IN TEXT. Do not invent. Take no action.';
const describe = (prompt, text = SOURCE) => [prompt, text ? `\nSOURCE: harbour-notes\n<<<TEXT\n${text}\nTEXT>>>` : '', `\nDONE WHEN: ${DONE_WHEN}`, RULES].join('\n');
const quoting = (id, over = {}) => ({
  id, title: 'Conductor: harbour rules (harbour-notes)', description: describe('Summarise the rules in the text.'), success_criteria: DONE_WHEN,
  task_type: 'analysis', metadata: { conductor: true, case_id: `conductor:t${id}`, packet: 'harbour', target: 'harbour-notes', read_only: true, repid: 'shadow-only' }, ...over,
});

const GOOD = 'Visitors: "Visitors must sign the book before they enter the yard." Boats: "No boat may leave the dock without a written permit ' +
  'from the harbour master." Fees: "Fees are paid in cash at the gate" and a receipt follows. These are the harbour rules for visitors and boats, ' +
  'including the rule about permits, quoted exactly from the harbour text above.';
const FABRICATED = 'Visitors: "Visitors may enter the yard at any hour without signing anything." Boats: "Every boat needs a permit from the mayor ' +
  'before it can leave." These are the harbour rules for visitors and boats, including the rule about permits, quoted exactly from the harbour text above.';
const REPEAT_TASK = 'The rules for visitors and boats, quoting the harbour text exactly, with the rule about permits: "List the rules for visitors ' +
  'and boats, quoting the harbour text exactly, with the rule about permits." That is all the harbour text says about visitors, boats and permits.';

// ── the same stand-in database as tests/declared-not-checked.test.js ──
function fakeDb() {
  const updates = []; const artifacts = new Map(); let next = 900;
  const supabase = {
    from: (table) => ({
      update: (row) => { let id; const chain = { eq: (c, v) => { if (c === 'id') { id = v; updates.push({ table, id, row }); } return chain; }, select: async () => ({ data: [{ id }], error: null }), then: (r) => r({ data: null, error: null }) }; return chain; },
      select: () => ({ eq: (_c, id) => ({ maybeSingle: async () => ({ data: artifacts.get(id) || null, error: null }) }) }),
      insert: (row) => ({ select: () => ({ single: async () => { const id = next++; if (table === 'trinity_artifacts') artifacts.set(id, { id, task_id: row.task_id, content: row.content }); return { data: { id }, error: null }; } }) }),
    }),
  };
  return { supabase, updates };
}
function agent(output, { saves = false } = {}) {
  const db = fakeDb();
  const a = Object.assign(Object.create(A.prototype), {
    name: 'trinity-canary', claimHistory: new Map(), sessionMetrics: { tasksCompleted: 0, tasksFailed: 0, llmCalls: 0 },
    wisdom: { squad: 'ALPHA', primaryVirtue: 'truth' }, supabase: db.supabase,
  });
  Object.assign(a, {
    claimTask: async () => true, log: async () => {}, trackProviderPerformance: async () => {}, spawnNextStep: async () => {}, updateReputation: async () => {},
    insertHitlRequest: async () => {}, _postSubstanceGateEvent: async () => ({ recorded: true, gateEventId: 'gate-1', fastResult: null }),
    callLLM: async () => { if (saves) await a.saveArtifact(a.currentTaskId, output, 'document', 'answer'); return { output, provider: 'groq', model: 'openai/gpt-oss-20b' }; },
  });
  return { a, db };
}
const lastWrite = (db, id) => db.updates.filter((u) => u.table === 'trinity_tasks' && u.id === id && u.row.status).map((u) => u.row).at(-1);
// A write with its clock removed, so two runs can be compared for "identical".
const stable = (w) => JSON.parse(JSON.stringify(w, (k, v) => (k === 'completed_at' ? undefined : v)));

async function run() {
  let passed = 0;
  const test = async (name, fn) => {
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    process.env = { ...ORIG.env };
    delete process.env.HAL_SUBSTANCE_GATE_ENABLED; delete process.env.SUBSTANCE_GATE_QUOTES; delete process.env.SUBSTANCE_SHORT_FORMAT;
    try { await fn(); ORIG.log(`  ok ${name}`); passed++; }
    catch (e) { ORIG.log(`  FAIL ${name}: ${e.message}`); process.exitCode = 1; }
    finally { console.log = ORIG.log; console.warn = ORIG.warn; console.error = ORIG.error; process.env = { ...ORIG.env }; }
  };

  // ── the switch ──
  await test('the mode: only shadow (any case, padded) is shadow; unset, empty, on, true, enforce, junk are off', async () => {
    assert.equal(quoteGateMode({}), 'off');
    assert.equal(quoteGateMode({ SUBSTANCE_GATE_QUOTES: '' }), 'off');
    for (const v of ['on', 'true', '1', 'enforce', 'shadows', 'off', 'junk']) assert.equal(quoteGateMode({ SUBSTANCE_GATE_QUOTES: v }), 'off', v);
    assert.equal(quoteGateMode({ SUBSTANCE_GATE_QUOTES: 'shadow' }), 'shadow');
    assert.equal(quoteGateMode({ SUBSTANCE_GATE_QUOTES: ' Shadow ' }), 'shadow');
  });

  // ── which jobs count ──
  await test('a quoting job: a conductor row whose instructions ask for exact quotes', async () => {
    assert.equal(isQuotingJob(quoting(1)), true);
    assert.equal(isQuotingJob({ ...quoting(2), metadata: JSON.stringify(quoting(2).metadata) }), true, 'metadata stored as a JSON string');
    assert.equal(isQuotingJob({ ...quoting(3), description: describe('Give me the exact quotes that support each rule.').replace(RULES, '') }), true, 'exact quotes, in the prompt');
  });
  await test('not a quoting job: not a conductor row, a check of another answer, no exact-quote instruction, a quote instruction only inside the source', async () => {
    assert.equal(isQuotingJob({ ...quoting(4), metadata: { case_id: 'x' } }), false, 'not conductor');
    assert.equal(isQuotingJob({ ...quoting(5), metadata: { conductor: 'true' } }), false, 'conductor must be true, not a string');
    assert.equal(isQuotingJob({ ...quoting(6), metadata: { ...quoting(6).metadata, check_of: 440001 } }), false, 'a conductor CHECK of another answer');
    assert.equal(isQuotingJob({ ...quoting(7), metadata: { ...quoting(7).metadata, ab: { name: 'x' } } }), false, 'an A/B plan');
    assert.equal(isQuotingJob({ ...quoting(8), description: describe('Summarise the text.').replace(RULES, '').replace('quoting the harbour text exactly', 'in your own words') }), false, 'no instruction');
    assert.equal(isQuotingJob({ ...quoting(9), description: describe('Summarise the text.', 'The sign said: quote it exactly, then stop.').replace(RULES, '').replace('quoting the harbour text exactly', 'briefly') }), false, 'the phrase only inside the source');
    assert.equal(isQuotingJob(null), false);
    assert.equal(isQuotingJob({}), false);
  });
  await test('the source is the TEXT block, and nothing else', async () => {
    assert.equal(sourceOf(quoting(10)), SOURCE);
    assert.equal(sourceOf({ ...quoting(11), description: describe('x', '') }), null, 'no block');
    assert.equal(sourceOf({ description: 42 }), null);
    assert.equal(sourceOf(null), null);
  });

  // ── the verdict itself ──
  await test('verdicts: real quotes VERIFIED, invented quotes FAILED, no source NOT_CHECKED, never throws', async () => {
    assert.equal(quoteGateVerdict(GOOD, quoting(12)).verdict, 'VERIFIED');
    const bad = quoteGateVerdict(FABRICATED, quoting(13));
    assert.equal(bad.verdict, 'FAILED'); assert.match(bad.reason, /quotes do not match the source/);
    const none = quoteGateVerdict(GOOD, { ...quoting(14), description: describe('x', '') });
    assert.equal(none.verdict, 'NOT_CHECKED'); assert.match(none.reason, /no source text/);
    assert.equal(quoteGateVerdict(GOOD.replace(/"/g, ''), quoting(15)).verdict, 'NOT_CHECKED', 'no quotes at all is not a pass');
    assert.equal(quoteGateVerdict(undefined, quoting(16)).verdict, 'FAILED');
    assert.deepEqual(quoteGateVerdict(GOOD, { get description() { throw new Error('boom'); }, metadata: quoting(17).metadata }), { verdict: 'NOT_CHECKED', rule: 'quotes/3', scope: 'quotes only', completeness: 'NOT_CHECKED', quotes: 0, exact: 0, bad: 0, short: 0, reason: 'gate error: boom' });
    // The word-overlap rule cannot tell these apart; the quote rule can: repeating the task's own words is not a quote of the source.
    assert.equal(quoteGateVerdict(REPEAT_TASK, quoting(18)).verdict, 'FAILED');
  });
  await test('VERIFIED covers the quotes only: real quotes with a wrong conclusion are still VERIFIED, and carry scope quotes only', async () => {
    const wrong = 'Visitors: "Visitors must sign the book before they enter the yard." Conclusion: visitors never need to sign anything and boats need no permit.';
    const r = quoteGateVerdict(wrong, quoting(20));
    assert.equal(r.verdict, 'VERIFIED'); assert.equal(r.scope, 'quotes only'); assert.equal(r.completeness, 'NOT_CHECKED');
  });
  await test('the saved record is small, has no answer text, and says quotes only / completeness NOT_CHECKED', async () => {
    const r = quoteGateVerdict(GOOD, quoting(19));
    assert.deepEqual(Object.keys(r).sort(), ['bad', 'completeness', 'exact', 'quotes', 'rule', 'scope', 'short', 'verdict'].sort());
    assert.equal(r.quotes, 3); assert.equal(r.exact, 3); assert.equal(r.bad, 0); assert.equal(r.short, 0); assert.match(r.rule, /^quotes\//);
    assert.equal(r.scope, 'quotes only'); assert.equal(r.completeness, 'NOT_CHECKED');
  });
  await test('every verdict kind carries scope and completeness; a missing source is NOT_CHECKED even for an empty answer; a throw is NOT_CHECKED', async () => {
    for (const r of [quoteGateVerdict(GOOD, quoting(21)), quoteGateVerdict(FABRICATED, quoting(22)), quoteGateVerdict('', quoting(23)),
      quoteGateVerdict(GOOD, { ...quoting(24), description: describe('x', '') }), quoteGateVerdict(GOOD, null),
      quoteGateVerdict(GOOD, { get description() { throw new Error('boom'); }, metadata: quoting(25).metadata })]) {
      assert.equal(r.scope, 'quotes only'); assert.equal(r.completeness, 'NOT_CHECKED');
    }
    assert.deepEqual([quoteGateVerdict('', { ...quoting(26), description: describe('x', '') }).verdict, quoteGateVerdict('', quoting(27)).verdict], ['NOT_CHECKED', 'FAILED']);
    assert.equal(quoteGateVerdict(GOOD, null).verdict, 'NOT_CHECKED');
  });

  // ── brought over from learnloop 0.0.2 test/all.test.mjs (Lane B's regressions and the known limit), same strings ──
  const D = ' Contact the desk for additional details.';
  await test('learnloop regression: a short false quote cannot hide beside a real one', async () => {
    for (const q of ['Returns cost money.', 'Tickets are final.']) assert.equal(answerGate(`"${q}" "Contact the desk for additional details."`, 'Returns are free. Tickets are refundable.' + D).verdict, 'NOT_CHECKED');
  });
  await test('learnloop regression: short, two-line and HTML-formatted real quotes are recognised', async () => {
    assert.equal(answerGate('"Access is free."', 'Access is free.').verdict, 'VERIFIED');
    assert.equal(answerGate('"All parcels arrive\nwithin seven working days."', 'All parcels arrive within seven working days.').verdict, 'VERIFIED');
    assert.equal(answerGate('"The library opens every Monday morning."', '<p>The library <b>opens</b> every Monday morning.</p>').verdict, 'VERIFIED');
  });
  await test('learnloop known limit: a real quote in a useless answer still passes the quote check, and says completeness was not checked', async () => {
    const r = answerGate('The ferry leaves after the evening bell. "Contact the desk for additional details."', 'The library opens on Monday.' + D);
    assert.equal(r.verdict, 'VERIFIED'); assert.equal(r.completeness, 'NOT_CHECKED'); assert.equal(r.scope, 'quotes only');
    // ...and through the saved record, on a conductor job: real quote, nothing else checked.
    const rec = quoteGateVerdict('The ferry leaves after the evening bell. "Contact the desk for additional details."', quoting(28, { description: describe('x', 'The library opens on Monday.' + D) }));
    assert.deepEqual([rec.verdict, rec.scope, rec.completeness], ['VERIFIED', 'quotes only', 'NOT_CHECKED']);
  });

  // ── both real paths, each mode ──
  for (const [path, go, saves] of [
    ['legacy', async (a, t) => a.processTask(t), false],
    ['contract', async (a, t) => { a._beginTask(t); await a.processTaskContract(t); }, true],
  ]) {
    const write = async (output, id, env = {}, over = {}) => {
      process.env = { ...ORIG.env, ...env };
      delete process.env.HAL_SUBSTANCE_GATE_ENABLED;
      if (!('SUBSTANCE_GATE_QUOTES' in env)) delete process.env.SUBSTANCE_GATE_QUOTES;
      const { a, db } = agent(output, { saves });
      await go(a, quoting(id, over));
      return lastWrite(db, id);
    };

    await test(`${path}, off: unset, unknown and "on" all write exactly what unset writes, with no quote_gate`, async () => {
      for (const out of [GOOD, FABRICATED]) {
        const base = await write(out, 100);
        assert.ok(base, 'the task was written');
        assert.equal(base.metadata.quote_gate, undefined);
        for (const v of ['off', 'on', 'true', 'enforce', 'junk', '']) {
          const w = await write(out, 100, { SUBSTANCE_GATE_QUOTES: v });
          assert.deepEqual(stable(w), stable(base), `value "${v}"`);
        }
      }
    });
    await test(`${path}: today's word-overlap gate passes invented quotes and a repeated task sentence (the failure this switch measures)`, async () => {
      for (const out of [GOOD, FABRICATED, REPEAT_TASK]) assert.equal((await write(out, 106)).status, 'done');
    });
    await test(`${path}, shadow: the status and every other field are what off writes; only metadata.quote_gate is added`, async () => {
      for (const [out, verdict] of [[GOOD, 'VERIFIED'], [FABRICATED, 'FAILED'], [REPEAT_TASK, 'FAILED']]) {
        const base = await write(out, 101);
        const w = await write(out, 101, { SUBSTANCE_GATE_QUOTES: 'shadow' });
        assert.equal(w.metadata.quote_gate.verdict, verdict, out.slice(0, 30));
        assert.equal(w.status, base.status, 'status is unchanged');
        const { quote_gate, ...rest } = w.metadata;
        assert.deepEqual(stable({ ...w, metadata: rest }), stable(base));
      }
    });
    await test(`${path}, shadow: a non-quoting task is untouched (no quote_gate), a quoting job with no source says NOT_CHECKED`, async () => {
      const plain = await write(GOOD, 102, { SUBSTANCE_GATE_QUOTES: 'shadow' }, { metadata: { case_id: 'x' } });
      assert.equal(plain.metadata.quote_gate, undefined);
      const check = await write(GOOD, 103, { SUBSTANCE_GATE_QUOTES: 'shadow' }, { metadata: { conductor: true, check_of: 440001 } });
      assert.equal(check.metadata.quote_gate, undefined);
      const nosrc = await write(GOOD, 104, { SUBSTANCE_GATE_QUOTES: 'shadow' }, { description: describe('x', '') });
      assert.equal(nosrc.metadata.quote_gate.verdict, 'NOT_CHECKED');
    });
    await test(`${path}, shadow with the gate ENFORCED: still the same status as off`, async () => {
      const env = { HAL_SUBSTANCE_GATE_ENABLED: 'true' };
      process.env = { ...ORIG.env, ...env };
      for (const out of [GOOD, FABRICATED]) {
        const off = agent(out, { saves }); process.env.SUBSTANCE_GATE_QUOTES = ''; await go(off.a, quoting(105));
        const sh = agent(out, { saves }); process.env.SUBSTANCE_GATE_QUOTES = 'shadow'; await go(sh.a, quoting(105));
        assert.deepEqual(sh.db.updates.map((u) => u.row.status), off.db.updates.map((u) => u.row.status));
      }
    });
  }

  ORIG.log(`\nquote-gate: ${passed} passed${process.exitCode ? ', SOME FAILED' : ''}`);
}

run();
