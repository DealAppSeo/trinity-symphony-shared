'use strict';
/**
 * SUBSTANCE_SHORT_FORMAT: a conductor check (one VERDICT line) or A/B plan (one JSON object) is judged on its
 * shape, not the 200-character floor. Runs the REAL validateSubstance with the flag off (old behaviour: the short
 * reply fails output_too_short) and on (it passes), plus every case that must stay unchanged.
 * Run: node tests/short-format.test.js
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

const A = require('../lib/ConstitutionalAgentV4');
const { shortFormatOf, checkShortFormat, isShapedPass } = require('../lib/short-format');
const { buildFastPathResult } = require('../lib/substance-gate-client');

const ctx = { log: async () => {}, supabase: null };
const validate = (output, task) => A.prototype.validateSubstance.call(ctx, output, task);
const check = { task_type: 'analysis', success_criteria: 'FOUND or NOT FOUND per quote, then one VERDICT line.', metadata: { conductor: true, check_of: 440141, case_id: 'conductor:x' } };
const plan = { task_type: 'analysis', success_criteria: 'One JSON object, one key per task id.', metadata: { conductor: true, ab: 'shadow-conductor-v1' } };
const make = { task_type: 'analysis', success_criteria: 'x', metadata: { conductor: true, packet: 'p1' } };
const other = { task_type: 'analysis', success_criteria: 'x', metadata: { check_of: 1 } }; // not written by the conductor
const VERDICT = 'Quote 1: FOUND. Quote 2: FOUND.\nVERDICT: PASS';

(async () => {
  const saved = process.env.SUBSTANCE_SHORT_FORMAT;
  try {
    delete process.env.SUBSTANCE_SHORT_FORMAT;
    assert.match((await validate(VERDICT, check)).reason, /^output_too_short/, 'flag off: unchanged, the short check fails the floor');
    assert.equal(shortFormatOf(check), null);

    process.env.SUBSTANCE_SHORT_FORMAT = 'true';
    assert.equal(shortFormatOf(check), null, 'only "on" turns it on');

    process.env.SUBSTANCE_SHORT_FORMAT = 'on';
    assert.deepEqual(await validate(VERDICT, check), { ok: true, format: 'verdict_line_v1' }, 'flag on: a VERDICT line is the substance');
    assert.deepEqual(await validate('verdict: fail (quote 2 not found)', check), { ok: true, format: 'verdict_line_v1' }, 'any case');
    assert.equal((await validate('Looks fine to me.', check)).reason, 'answer_format_invalid: no VERDICT line');
    assert.deepEqual(await validate('{"p1":"trinity-apm","p2":"trinity-gcm"}', plan), { ok: true, format: 'json_object_v1' });
    assert.equal((await validate('trinity-apm takes p1', plan)).reason, 'answer_format_invalid: no JSON object');
    assert.equal((await validate('[1,2]', plan)).reason, 'answer_format_invalid: no JSON object', 'an array is not a plan');
    assert.match((await validate('NOT IN TEXT', make)).reason, /^output_too_short/, 'a make still needs substance');
    assert.match((await validate(VERDICT, other)).reason, /^output_too_short/, 'only conductor rows declare a shape');
    assert.deepEqual(await validate(VERDICT, { ...check, metadata: JSON.stringify(check.metadata) }), { ok: true, format: 'verdict_line_v1' }, 'metadata as a string');
    assert.match((await validate('VERDICT: PASS [insert quote here]', check)).reason, /^template_placeholder_detected/, 'placeholders still fail first');
    assert.equal(checkShortFormat('nope', 'x').ok, false);
    // Codex on #134: a verdict is a line of its own, and a plan is the whole reply.
    assert.equal(checkShortFormat('verdict_line_v1', 'No VERDICT: PASS was found').ok, false, 'prose that mentions a verdict');
    assert.equal(checkShortFormat('verdict_line_v1', 'Quote 1: FOUND\n> **VERDICT: PASS**').ok, true, 'markdown around the line');
    assert.equal(checkShortFormat('verdict_line_v1', 'VERDICT: PASS was not established').ok, false, 'a sentence that negates it');
    for (const ok of ['VERDICT: FAIL (quote 2 not found)', 'VERDICT: PASS — all quotes found', 'VERDICT: PASS. All found.', '**VERDICT:** FAIL', 'VERDICT: FAIL\r\n'])
      assert.equal(checkShortFormat('verdict_line_v1', ok).ok, true, ok);
    // 2026-12-08: the forms 29 of 172 discarded conductor checks used. Still a line of its own, never prose.
    for (const ok of ['**VERDICT**: FAIL (quote 4 not exact)', 'Quote 1: FOUND\n**Verdict**: PASS – all found', '### VERDICT\n**FAIL** – question 3', '**VERDICT**\nPASS (every quote FOUND)'])
      assert.equal(checkShortFormat('verdict_line_v1', ok).ok, true, ok);
    // Guards on the widening, not fails-before cases: each is refused here and on main, and each is accepted by a looser
    // pattern such as /VERDICT\W*(PASS|FAIL)/im or /verdict[^a-z]{0,12}(is\s+)?\**(PASS|FAIL)/im (Codex on #137).
    for (const no of ['No **VERDICT**: PASS was found', '**VERDICT**: PASS was not established', '### VERDICT\nPASS was not established', 'VERDICT\nPASSED: 3 of 5 quotes', 'The final verdict is **FAIL**.'])
      assert.equal(checkShortFormat('verdict_line_v1', no).ok, false, no);
    assert.equal(checkShortFormat('json_object_v1', 'Plan: {"p1":"a"} thanks').ok, false, 'object inside prose');
    assert.equal(checkShortFormat('json_object_v1', '[{"p1":"a"}]').ok, false, 'object inside an array');
    assert.equal(checkShortFormat('json_object_v1', '```json\n{"p1":"a"}\n```').ok, true, 'a json fence is allowed');
    assert.equal(isShapedPass({ ok: true, format: 'verdict_line_v1' }), true);
    assert.equal(isShapedPass({ ok: false, format: 'verdict_line_v1' }), false, 'a failed shape is not a pass');
    assert.equal(isShapedPass({ ok: true, format: 'decision_json_v1' }), false, 'known-answer has its own exemption');

    // The gate event's "chars" signal follows the declared shape, as it already did for known-answer JSON.
    const evt = buildFastPathResult(VERDICT, { ok: true, format: 'verdict_line_v1' });
    assert.equal(evt.signals.chars.passed, true);
    assert.equal(evt.passed, true);
    assert.equal(buildFastPathResult('short', { ok: false, reason: 'output_too_short: 5/200' }).signals.chars.passed, false, 'no format: length as before');
  } finally {
    if (saved === undefined) delete process.env.SUBSTANCE_SHORT_FORMAT; else process.env.SUBSTANCE_SHORT_FORMAT = saved;
  }
  console.log('short-format.test.js: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
