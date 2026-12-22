'use strict';
/**
 * FREE-TIER GATE — allow_paid=false until Sean writes `paid <loop>`.
 * OpenRouter :free ids are free. Paid models are skipped unless allowPaid.
 * Run: node tests/free-tier-gate.test.js
 */
const assert = require('node:assert/strict');
const {
  allowPaid,
  isOpenRouterFreeModel,
  isQuotaExhaustedError,
  nextUtcMidnight,
  orderProviders,
  markExhausted,
  resetExhaustion,
  allFreeExhausted,
  FREE_TRY_ORDER,
  isFreeSlot,
} = require('../lib/free-tier-gate');

resetExhaustion();

assert.equal(allowPaid({}), false);
assert.equal(allowPaid({ SEAN_PAID_LOOP: '' }), false);
assert.equal(allowPaid({ SEAN_PAID_LOOP: 'hold' }), false);
assert.equal(allowPaid({ SEAN_PAID_LOOP: 'loop3' }), true);

assert.equal(isOpenRouterFreeModel('deepseek/deepseek-chat'), false);
assert.equal(isOpenRouterFreeModel('meta-llama/llama-3.3-70b-instruct:free'), true);

assert.equal(isQuotaExhaustedError('429 Too Many Requests'), true);
assert.equal(isQuotaExhaustedError('insufficient_quota'), true);
assert.equal(isQuotaExhaustedError('timeout'), false);

const midnight = nextUtcMidnight(new Date(Date.UTC(2026, 8, 10, 15, 0, 0)));
assert.equal(midnight.toISOString(), '2026-09-11T00:00:00.000Z');

assert.deepEqual([...FREE_TRY_ORDER], ['groq', 'cerebras', 'zai', 'openrouter', 'nvidia']);

// `zai` is listed again now that the agent has a real PROVIDERS entry for it (added in the
// same change). It was listed without one on 2026-12-22 and reverted the same day in #143,
// because a listed name with no route can never be offered or marked. That class of mistake
// can no longer wedge the gate — allFreeExhausted() asks only about the offered roster — but
// the route still has to exist for the direct path to use it, which is what this pins.
assert.equal(isFreeSlot({ provider: 'zai', model: 'glm-4.5-flash' }, false), true);

const roster = [
  { provider: 'openai', model: 'gpt-4o' },
  { provider: 'openrouter', model: 'deepseek/deepseek-chat' },
  { provider: 'openrouter', model: 'meta-llama/llama-3.3-70b-instruct:free' },
  { provider: 'groq', model: 'llama-3.3-70b-versatile' },
  { provider: 'together', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' },
  { provider: 'cerebras', model: 'llama3.1-70b' },
];

const freeOnly = orderProviders(roster, { allowPaid: false, now: new Date() });
assert.deepEqual(
  freeOnly.map((p) => p.provider + ':' + (p.model.endsWith(':free') ? 'free' : p.provider)),
  ['groq:groq', 'cerebras:cerebras', 'openrouter:free'],
);
// Free-only must not reach any metered or unpriced endpoint, whatever keys are present.
for (const paid of ['together', 'deepseek', 'deepinfra', 'fireworks', 'openai', 'anthropic', 'grok', 'gemini']) {
  assert.equal(isFreeSlot({ provider: paid, model: 'any' }, false), false, paid + ' is not a free slot');
}
assert.ok(!freeOnly.some((p) => p.provider === 'openai'));
assert.ok(!freeOnly.some((p) => p.model === 'deepseek/deepseek-chat'));

markExhausted('groq', new Date(Date.UTC(2026, 8, 10, 12, 0, 0)));
const afterExhaust = orderProviders(roster, {
  allowPaid: false,
  now: new Date(Date.UTC(2026, 8, 10, 15, 0, 0)),
});
assert.ok(!afterExhaust.some((p) => p.provider === 'groq'));

const stillOut = orderProviders(roster, {
  allowPaid: false,
  now: new Date(Date.UTC(2026, 8, 10, 23, 59, 0)),
});
assert.ok(!stillOut.some((p) => p.provider === 'groq'));

const afterReset = orderProviders(roster, {
  allowPaid: false,
  now: new Date(Date.UTC(2026, 8, 11, 0, 0, 1)),
});
assert.ok(afterReset.some((p) => p.provider === 'groq'));

// Iterate the list rather than naming its members: allFreeExhausted() means "every
// FREE_TRY_ORDER name", so hardcoding them makes this assertion fail the moment a
// provider is added (as it did when zai was added on 2026-12-22). That coupling is
// the point — the list is load-bearing for allFreeExhausted, not just for ordering.
resetExhaustion();
for (const p of FREE_TRY_ORDER) markExhausted(p, new Date());
assert.equal(allFreeExhausted(new Date()), true);

console.log('free-tier-gate.test.js: PASS');

// ── a per-minute limit is 90 seconds, not the rest of the day (2026-11-18) ────
{
  const g = require('../lib/free-tier-gate');
  const T = new Date(Date.UTC(2026, 10, 19, 3, 0, 0));
  const MID = '2026-11-20T00:00:00.000Z';
  const minute = '429 Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` on tokens per minute (TPM): Limit 8000, Used 7900. Please try again in 7.5s.';
  const day = '429 Rate limit reached for model `openai/gpt-oss-20b` on tokens per day (TPD): Limit 200000. Please try again in 7m12.5s.';
  assert.equal(g.exhaustionUntil(minute, T).getTime(), T.getTime() + g.MINUTE_COOLDOWN_MS);
  assert.equal(g.exhaustionUntil(day, T).toISOString(), MID, 'a daily limit still waits for midnight');
  assert.equal(g.exhaustionUntil('insufficient_quota', T).toISOString(), MID);
  assert.equal(g.exhaustionUntil('429 Too Many Requests', T).toISOString(), MID, 'an unnamed 429 keeps the old behaviour');
  assert.equal(g.exhaustionUntil(undefined, T).toISOString(), MID, 'no message keeps the old behaviour');
  g.resetExhaustion();
  g.markExhausted('groq', T, minute);
  assert.equal(g.isExhausted('groq', T), true);
  assert.equal(g.isExhausted('groq', new Date(T.getTime() + g.MINUTE_COOLDOWN_MS + 1)), false, 'back after the cooldown');
  g.markExhausted('groq', T, day);
  g.markExhausted('groq', T, minute);
  assert.equal(g.exhaustedUntilOf('groq').toISOString(), MID, 'a minute limit never shortens a daily one');
  g.resetExhaustion();
  console.log('free-tier-gate.test.js: minute-vs-day PASS');
}

// ── REGRESSION: an empty pool is NOT "All LLMs failed" (2026-12-19/20) ────────────
// 119 tasks were written "Failure 3/3: All LLMs failed" while cerebras returned 72
// successes in the same 13-hour window. Cause: only an OFFERED provider can be marked
// exhausted, so FREE_TRY_ORDER names that are never offered keep allFreeExhausted()
// false forever, and callLLM fell through to a message claiming every provider was
// tried — on a branch that runs before the try loop and calls nothing.
{
  const g = require('../lib/free-tier-gate');
  g.resetExhaustion();
  const offered = [
    { provider: 'groq', model: 'llama-3.3-70b-versatile' },
    { provider: 'cerebras', model: 'llama3.1-70b' },
  ];
  g.markExhausted('groq', new Date());
  g.markExhausted('cerebras', new Date());

  assert.deepEqual(
    g.orderProviders(offered, { allowPaid: false }), [],
    'every offered provider exhausted -> empty pool',
  );
  assert.equal(
    g.allFreeExhausted(new Date()), false,
    'never-offered providers keep allFreeExhausted false: this is the trap the message hid',
  );

  const why = g.noEligibleReason(offered, { allowPaid: false });
  assert.match(why, /offered=2/);
  assert.match(why, /exhausted=\[groq,cerebras\]/);
  assert.match(why, /never_offered=\[zai,openrouter,nvidia\]/);

  // THE TRAP, CLOSED. Asked about the whole list, this stays false forever, because
  // zai/openrouter/nvidia were never offered and so can never be marked — that is why
  // 119 tasks on 2026-12-19/20 fell through to a message claiming every provider failed.
  assert.equal(g.allFreeExhausted(new Date()), false, 'whole-list question: still wedged');
  // Asked about the roster this agent can actually take, it answers correctly.
  assert.equal(
    g.allFreeExhausted(new Date(), offered.map((p) => p.provider)), true,
    'offered-roster question: groq and cerebras really are spent',
  );
  // A roster with an unspent route is not exhausted.
  assert.equal(
    g.allFreeExhausted(new Date(), ['groq', 'cerebras', 'zai']), false,
    'zai offered and unmarked -> not exhausted',
  );
  // No free route configured at all is NOT "all spent": it must fall through to
  // NO_ELIGIBLE_PROVIDER, which names that state, rather than claiming exhaustion.
  assert.equal(g.allFreeExhausted(new Date(), []), false, 'empty roster is not exhaustion');
  assert.equal(g.allFreeExhausted(new Date(), ['openai']), false, 'no free name offered');
  assert.match(why, /allow_paid=false/);

  // A paid-only candidate is reported as not_free_tier, never folded into exhausted:
  // "we would not call it" and "we called it until it ran out" are different outcomes.
  g.resetExhaustion();
  const paid = g.noEligibleReason([{ provider: 'openai', model: 'gpt-4o' }], { allowPaid: false });
  assert.match(paid, /not_free_tier=\[openai\]/);
  assert.match(paid, /exhausted=\[\]/);

  g.resetExhaustion();
  console.log('free-tier-gate.test.js: empty-pool-reason PASS');
}
