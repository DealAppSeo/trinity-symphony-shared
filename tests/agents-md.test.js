'use strict';
/**
 * AGENTS.md injection (AGENTS_MD_MODE = off | ab | all).
 *  1. off (default, unset, empty, unknown): no system text, no metadata key. withLessons returns the lessons result unchanged.
 *  2. ab: only listed agents get it; name forms trinity-hdm / hdm / HDM are one agent; unlisted record 'without'.
 *  3. all: every agent gets it; metadata carries the sha256 prefix of the text as sent.
 *  4. AGENTS.md is short, and both V4 call sites go through withLessons (wiring, so the module cannot be bypassed).
 *  5. a missing or oversize file fails loud and records 'without', never 'with'.
 *
 * Run: node tests/agents-md.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const M = require('../lib/agents-md');

const warn = console.warn; const err = console.error;
let warned = 0; console.warn = () => { warned++; }; console.error = () => {};
const text = fs.readFileSync(M.FILE, 'utf8').replace(/\r\n/g, '\n').trim();
const sha = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);

// 1. off
for (const v of [undefined, '', 'off', 'bogus']) {
  M._resetForTest();
  const r = M.forAgent('trinity-hdm', { AGENTS_MD_MODE: v, AGENTS_MD_AGENTS: 'hdm' });
  assert.deepEqual(r, { system: null, meta: {} }, `mode ${v} is off`);
}
warned = 0; M._resetForTest(); M.forAgent('x', { AGENTS_MD_MODE: 'bogus' }); M.forAgent('x', { AGENTS_MD_MODE: 'bogus' });
assert.equal(warned, 1, 'an unknown mode is logged once');
const lessons = { system: 'L', meta: { lessons_arm: 'with' } };
assert.deepEqual(M.withLessons('trinity-hdm', lessons, {}), lessons, 'off: lessons pass through unchanged');
assert.deepEqual(M.withLessons('trinity-hdm', { system: null, meta: {} }, {}), { system: null, meta: {} });

// 2. ab
M._resetForTest();
const ab = { AGENTS_MD_MODE: 'ab', AGENTS_MD_AGENTS: 'hdm, trinity-sophia' };
for (const n of ['trinity-hdm', 'hdm', 'HDM', 'trinity-sophia']) {
  assert.deepEqual(M.forAgent(n, ab), { system: text, meta: { agents_md_arm: 'with', agents_md_sha256_prefix: sha } }, n);
}
assert.deepEqual(M.forAgent('trinity-gcm', ab), { system: null, meta: { agents_md_arm: 'without' } });

// 3. all, and combined with lessons: AGENTS.md first
const all = { AGENTS_MD_MODE: 'all' };
const w = M.withLessons('trinity-gcm', lessons, all);
assert.equal(w.system, `${text}\n\nL`);
assert.deepEqual(w.meta, { agents_md_arm: 'with', agents_md_sha256_prefix: sha, lessons_arm: 'with' });

// 4. size and wiring
assert.ok(Buffer.byteLength(text) <= M.MAX_BYTES, 'AGENTS.md within the byte cap');
const v4 = fs.readFileSync(require.resolve('../lib/ConstitutionalAgentV4'), 'utf8');
assert.equal(v4.split('agentsMd.withLessons(this.name, t12Lessons.forAgent(this.name))').length - 1, 2, 'both call sites wired');
assert.ok(!/(^|[^.\w])t12Lessons\.forAgent\(this\.name\)/m.test(v4.replace(/agentsMd\.withLessons\(this\.name, t12Lessons\.forAgent\(this\.name\)\)/g, '')), 'no unwrapped call');

// 5. unusable file: loud, and 'without'
const real = fs.readFileSync; const stat = fs.statSync;
fs.statSync = () => { throw new Error('ENOENT'); };
M._resetForTest();
assert.deepEqual(M.forAgent('trinity-hdm', all), { system: null, meta: { agents_md_arm: 'without' } });
fs.statSync = stat;
fs.readFileSync = (p, ...a) => (p === M.FILE ? 'x'.repeat(M.MAX_BYTES + 1) : real(p, ...a));
M._resetForTest();
assert.deepEqual(M.forAgent('trinity-hdm', all), { system: null, meta: { agents_md_arm: 'without' } });
fs.readFileSync = real;

console.warn = warn; console.error = err;
console.log('agents-md: ok');
