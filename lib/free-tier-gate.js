'use strict';
/**
 * FREE-TIER GATE. allow_paid=false until Sean writes `paid <loop>`
 * (recorded as env SEAN_PAID_LOOP=<loop>). OpenRouter :free ids are free.
 * 429 / insufficient_quota → exhausted_until next UTC midnight.
 * Does not invent keys. Does not call models.
 */

// Only providers with a free route. Together was here until 2026-11-08: it answers 402 and needs credit.
//
// A NAME HERE MUST ALSO EXIST IN `PROVIDERS` (ConstitutionalAgentV4.js), or the direct path
// cannot reach it: providerSlots() drops any key with no PROVIDERS entry. `zai` was listed on
// 2026-12-22 without one, reverted the same day (#143), and is listed again here now that it
// HAS one — baseUrl, envKey and model copied from repid-engine's adapter, which is where its
// 1,754 successful calls in the preceding 14 days actually went, all via the engine proxy.
//
// A name being listed and keyed is still not enough for it to be CALLED: detectProviders()
// drops any provider whose envKey is unset. That is why allFreeExhausted() now takes the
// offered roster — see its comment. Listing an unkeyed name is no longer able to wedge it.
const FREE_TRY_ORDER = ['groq', 'cerebras', 'zai', 'openrouter', 'nvidia'];

/** @type {Map<string, Date>} */
const exhaustedUntil = new Map();

/**
 * COST MODE, decided where a request is dispatched.
 *   COST_MODE unset        the behaviour before this existed: paid when SEAN_PAID_LOOP / ALLOW_PAID says so.
 *   COST_MODE=PAID_CAPPED  paid only with that approval AND an unexpired PAID_APPROVAL_EXPIRES (ISO time)
 *                          AND a positive PAID_MAX_CALLS not yet used up. Either missing: denied.
 *   any other value        FREE_ONLY: nothing paid, whatever else is set (a typo never enables spend).
 * PAID_APPROVAL_EXPIRES and PAID_MAX_CALLS are enforced in every mode once set.
 * ponytail: the call count is per process, not per fleet; a fleet-wide cap needs a shared counter (DB or Redis).
 */
let paidCalls = 0;
function notePaidCall() { paidCalls += 1; }
function paidCallsUsed() { return paidCalls; }
function resetPaidCalls() { paidCalls = 0; }

function paidDecision(env, now) {
  env = env || process.env;
  const n = now || new Date();
  const mode = String(env.COST_MODE || '').trim().toUpperCase();
  if (mode && mode !== 'PAID_CAPPED') return { allow: false, reason: 'free_only' };
  const v = String(env.SEAN_PAID_LOOP || env.ALLOW_PAID || '').trim().toLowerCase();
  if (!v || v === 'false' || v === '0' || v === 'hold' || v === 'no') return { allow: false, reason: 'no_approval' };
  const expRaw = String(env.PAID_APPROVAL_EXPIRES || '').trim();
  const capRaw = String(env.PAID_MAX_CALLS || '').trim();
  if (mode === 'PAID_CAPPED' && (!expRaw || !capRaw)) return { allow: false, reason: 'approval_has_no_expiry_or_cap' };
  if (expRaw) {
    const exp = new Date(expRaw);
    if (Number.isNaN(exp.getTime())) return { allow: false, reason: 'approval_expiry_unreadable' };
    if (n >= exp) return { allow: false, reason: 'approval_expired' };
  }
  if (capRaw) {
    const cap = Number(capRaw);
    if (!Number.isInteger(cap) || cap <= 0) return { allow: false, reason: 'cap_unreadable' };
    if (paidCalls >= cap) return { allow: false, reason: 'cap_reached' };
  }
  return { allow: true, reason: 'approved' };
}

function allowPaid(env, now) {
  return paidDecision(env, now).allow;
}

/**
 * DATA SHARING is its own permission, separate from spend. DATA_SHARE_PROVIDERS unset: every provider may be
 * sent the prompt (the behaviour before this existed). Set (comma list): only those providers, free or paid.
 * A paid approval never widens it, and being on the list never makes a paid provider free.
 */
function dataShareAllowed(provider, env) {
  env = env || process.env;
  const raw = String(env.DATA_SHARE_PROVIDERS || '').trim().toLowerCase();
  if (!raw) return true;
  return raw.split(',').map((s) => s.trim()).filter(Boolean).includes(isOpenRouterSlot(provider) ? 'openrouter' : provider);
}

/** True when a sharing list is set. A hop that picks its own vendor (the gateway pool, the engine proxy) cannot be
 * held to the list, so it must not run while this is true; the direct providers, which are filtered, serve instead. */
function dataShareRestricted(env) {
  env = env || process.env;
  return !!String(env.DATA_SHARE_PROVIDERS || '').trim();
}

/** `openrouter`, and one more for each model in OPENROUTER_BACKUP_MODEL: several models on one account. */
const OPENROUTER_SLOTS = ['openrouter', 'openrouter2', 'openrouter3', 'openrouter4', 'openrouter5'];
function isOpenRouterSlot(provider) {
  return OPENROUTER_SLOTS.includes(provider);
}

/** OPENROUTER_BACKUP_MODEL as a list: up to four different ":free" models. Anything else is left out, because it would be billed. */
function backupModels(env) {
  env = env || process.env;
  const names = String(env.OPENROUTER_BACKUP_MODEL || '').split(',').map((s) => s.trim());
  return [...new Set(names.filter(isOpenRouterFreeModel))].slice(0, OPENROUTER_SLOTS.length - 1);
}

function isOpenRouterFreeModel(model) {
  return typeof model === 'string' && model.endsWith(':free');
}

function isQuotaExhaustedError(message) {
  const m = String(message || '').toLowerCase();
  return (
    /\b429\b/.test(m) ||
    m.includes('insufficient_quota') ||
    /rate.?limit/.test(m) ||
    /credits? (depleted|exhausted)/.test(m)
  );
}

function nextUtcMidnight(now) {
  const n = now || new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 0, 0, 0));
}

// A per-minute limit clears in a minute. Until 2026-11-18 it was marked "exhausted until UTC midnight" like a
// spent day: 11 of 12 agents sat paused while the same model answered with daily requests to spare.
const MINUTE_COOLDOWN_MS = 90 * 1000;

/**
 * How long to stand off after a quota error. A message naming a DAILY window or spent credit: next UTC
 * midnight. A message naming a per-MINUTE window, or a retry of seconds ("try again in 7.5s"): 90 seconds.
 * So does OpenRouter's "free-models-per-min" and a busy host behind it ("temporarily rate-limited upstream").
 * Anything else, or no message: next UTC midnight, the behaviour before this function existed.
 */
function exhaustionUntil(message, now) {
  const n = now || new Date();
  const m = String(message || '').toLowerCase();
  if (/per day|\(tpd\)|\(rpd\)|daily|insufficient_quota|credits? (depleted|exhausted)/.test(m)) return nextUtcMidnight(n);
  if (/per[- ]min|\(tpm\)|\(rpm\)|temporarily rate-limited upstream|try again in \d+(\.\d+)?\s*(ms|s\b|sec)/.test(m)) return new Date(n.getTime() + MINUTE_COOLDOWN_MS);
  return nextUtcMidnight(n);
}

/** message is the provider's error text; without it this is the old "until midnight". Never shortens a longer stand-off. */
function markExhausted(provider, now, message) {
  const until = exhaustionUntil(message, now || new Date());
  // OpenRouter counts its free requests per account, so a spent day there spends all of its slots.
  const spentDay = isOpenRouterSlot(provider) && /free-models-per-day/i.test(String(message || ''));
  for (const p of spentDay ? OPENROUTER_SLOTS : [provider]) {
    const prev = exhaustedUntil.get(p);
    if (!prev || until > prev) exhaustedUntil.set(p, until);
  }
}

/** When this provider may be tried again, or null if it is not marked. */
function exhaustedUntilOf(provider) {
  return exhaustedUntil.get(provider) || null;
}

function resetExhaustion() {
  exhaustedUntil.clear();
}

function isExhausted(provider, now) {
  const until = exhaustedUntil.get(provider);
  if (!until) return false;
  return (now || new Date()) < until;
}

/**
 * "Is every free route spent?" — asked ONLY of the routes this agent can actually take.
 *
 * `offered` is the provider keys currently offerable (providerSlots(availableProviders)
 * .map(p => p.provider)). Omit it and the answer is over the whole list, which is the
 * old behaviour and is kept for callers that have no roster.
 *
 * WHY IT TAKES `offered`. A provider is marked exhausted only by a quota error from a
 * real call, and detectProviders() drops any provider whose envKey is unset — so an
 * unkeyed name in FREE_TRY_ORDER is never offered, never called, never marked, and
 * made this function permanently false. That is not hypothetical: `openrouter` and
 * `nvidia` are listed here and made ZERO calls in the 14 days to 2026-12-22, so on
 * every service missing those two keys this has been stuck false the whole time. That
 * is the root of the 2026-12-19/20 incident, where 119 tasks were recorded
 * "Failure 3/3: All LLMs failed" on a branch that called no provider at all.
 *
 * An empty intersection returns FALSE, not true: "nothing free is configured" is not
 * "everything free is spent", and the caller's NO_ELIGIBLE_PROVIDER names that state
 * properly. Both outcomes only choose an error string — FREE_EXHAUSTED has exactly two
 * consumers and both merely throw, so nothing here escalates to a paid provider.
 */
function allFreeExhausted(now, offered) {
  const n = now || new Date();
  const names = Array.isArray(offered)
    ? FREE_TRY_ORDER.filter((p) => offered.includes(p))
    : FREE_TRY_ORDER;
  if (names.length === 0) return false;
  return names.every((p) => isExhausted(p, n));
}

function isFreeSlot(p, allowPaidFlag) {
  if (allowPaidFlag) return true;
  if (isOpenRouterSlot(p.provider)) return isOpenRouterFreeModel(p.model || '');
  if (FREE_TRY_ORDER.includes(p.provider)) return true;
  return false;
}

/** FREE_ROTATE_BY_AGENT=on spreads the fleet across its free providers (default off). */
function rotationOn(env) {
  return String((env || process.env).FREE_ROTATE_BY_AGENT || '').trim().toLowerCase() === 'on';
}

/**
 * opts.rotateBy (an agent's roster index): with rotation on, the free providers start at that
 * offset, so agent 0 asks the first free provider first, agent 1 the second, and so on. Without
 * it every agent asked groq first: 9 of 10 T12 tasks ran on one model (2026-11-01). Failover
 * order after the first stays the same cycle; paid slots (only when allowed) stay last.
 */
function orderProviders(candidates, opts) {
  const allow = !!(opts && opts.allowPaid);
  const now = (opts && opts.now) || new Date();
  const eligible = candidates.filter((p) => isFreeSlot(p, allow) && !isExhausted(p.provider, now) && dataShareAllowed(p.provider, opts && opts.env));
  const rank = (name) => {
    const i = FREE_TRY_ORDER.indexOf(name);
    return i === -1 ? 100 : i;
  };
  const sorted = eligible.sort((a, b) => rank(a.provider) - rank(b.provider));
  return askLast(avoidModels(preferModel(rotate(sorted, opts), opts && opts.preferModel), opts && opts.avoidModels), opts && opts.env);
}

/**
 * ASK_LAST_PROVIDERS (comma list, e.g. "groq,cerebras"; empty = no change): asked only after every other provider, in
 * the order given. Runs after the rotation, so no agent starts on them. Why: cerebras bills per token, but it sat second
 * in FREE_TRY_ORDER and first for the agents the rotation put there; and groq's free 100 requests a day per model are
 * shared with repid-engine's fact checks, which use them up.
 */
function askLast(list, env) {
  const last = String((env || process.env).ASK_LAST_PROVIDERS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!last.length) return list;
  return list.filter((p) => !last.includes(p.provider)).concat(last.flatMap((n) => list.filter((p) => p.provider === n)));
}

/**
 * RETRY_MISSING_AFTER_MIN (minutes, 5 to 1440; empty = the old behaviour): how long to leave a provider alone after a
 * 404 or 410, instead of dropping it until the agent restarts. Why: NVIDIA's Nemotron answered 404 from 2026-12-23, on
 * its own route and on OpenRouter's, and the agents asked neither again until a deploy on 2026-12-31.
 */
function retryMissingMs(env) {
  const n = Number(String((env || process.env).RETRY_MISSING_AFTER_MIN || '').trim());
  return Number.isFinite(n) && n >= 5 && n <= 1440 ? n * 60 * 1000 : 0;
}

/** Leave this provider alone for `ms`. Never shortens a longer stand-off. */
function standOff(provider, ms, now) {
  const until = new Date((now || new Date()).getTime() + ms);
  const prev = exhaustedUntil.get(provider);
  if (!prev || until > prev) exhaustedUntil.set(provider, until);
}

/**
 * Explain an EMPTY orderProviders() result, for the caller's error message.
 *
 * WHY. allFreeExhausted() asks only whether every name in FREE_TRY_ORDER is marked
 * exhausted, and a provider is marked only when a real call to it returns a quota
 * error. A provider that is never OFFERED can therefore never be marked, so
 * allFreeExhausted() can be false while the eligible pool is empty — and callLLM
 * then fell through to `All LLMs failed`, a message that says every provider was
 * tried and failed, thrown before the try loop, having called nothing.
 * On 2026-12-19/20 that wrote 119 tasks as "Failure 3/3: All LLMs failed" while
 * cerebras returned 72 successes in the same window. Reporting NOT_CHECKED as
 * FAILED is the one outcome this codebase refuses.
 *
 * Names each reason a candidate was dropped, so the next occurrence diagnoses
 * itself. The avoidModels fence keeps its own MODEL_FENCE error upstream.
 */
function noEligibleReason(candidates, opts) {
  const allow = !!(opts && opts.allowPaid);
  const now = (opts && opts.now) || new Date();
  const env = opts && opts.env;
  const list = Array.isArray(candidates) ? candidates : [];
  const notFree = [];
  const exhausted = [];
  const dataShare = [];
  for (const p of list) {
    if (!isFreeSlot(p, allow)) notFree.push(p.provider);
    else if (isExhausted(p.provider, now)) exhausted.push(p.provider);
    else if (!dataShareAllowed(p.provider, env)) dataShare.push(p.provider);
  }
  const uniq = (a) => [...new Set(a)].join(',');
  return [
    `offered=${list.length}`,
    `exhausted=[${uniq(exhausted)}]`,
    `not_free_tier=[${uniq(notFree)}]`,
    `data_share_restricted=[${uniq(dataShare)}]`,
    `never_offered=[${FREE_TRY_ORDER.filter((p) => !list.some((c) => c.provider === p)).join(',')}]`,
    `allow_paid=${allow}`,
  ].join(' ');
}

/** A task's model fence, cleaned: lower-case substrings of 2-40 characters, at most 10. Anything else = no fence. */
function normAvoid(v) {
  return (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase())
    .filter((x) => x.length >= 2 && x.length <= 40).slice(0, 10);
}

/**
 * opts.avoidModels (a conductor check's task metadata.avoid_models, e.g. ['gpt-', 'openai']): slots whose provider key
 * or model name contains any of them are dropped, and so is a slot whose model is unknown. The provider key counts
 * because a vendor's own slot need not name itself (openai serves gpt-4o; Codex on #136). Empty = no change. Why: a check
 * answered on the maker's model family is not independent; 4 of 5 checks on 2026-12-07 18:09 UTC were discarded for it.
 */
function avoidModels(list, avoid) {
  const a = normAvoid(avoid);
  if (!a.length) return list;
  return list.filter((p) => {
    const m = String(p.model || '').toLowerCase();
    const p0 = String(p.provider || '').toLowerCase();
    return m !== '' && !a.some((x) => m.includes(x) || p0.includes(x));
  });
}

function rotate(sorted, opts) {
  const by = opts && opts.rotateBy;
  if (!rotationOn(opts && opts.env) || !Number.isInteger(by) || by < 0) return sorted;
  const free = sorted.filter((p) => FREE_TRY_ORDER.includes(p.provider) && isFreeSlot(p, false));
  if (free.length < 2) return sorted;
  const k = by % free.length;
  return free.slice(k).concat(free.slice(0, k), sorted.filter((p) => !free.includes(p)));
}

/**
 * opts.preferModel (JUDGE_MODEL_FIRST, e.g. "nemotron"): free slots whose model name contains it
 * move to the front, keeping their order; everything else keeps its order behind them. Empty = no
 * change. Why: on known-answer v2 (2026-11-18..12-02) gpt-oss vetoed ~25% of statements that should
 * pass; Nemotron got 0.92-0.96 on those (TRUST_MESH_BUILD_LOOP 2026-12-01).
 */
function preferModel(list, want) {
  const w = String(want || '').trim().toLowerCase();
  if (!w) return list;
  const hit = (p) => isFreeSlot(p, false) && String(p.model || '').toLowerCase().includes(w);
  return list.filter(hit).concat(list.filter((p) => !hit(p)));
}

/** True when an eligible free slot's model contains `want`. Only then does a judgment skip the gateway and proxy
 *  (Codex on #133: with no such slot, the call must behave exactly as without JUDGE_MODEL_FIRST). */
function preferredAvailable(candidates, want, opts) {
  const w = String(want || '').trim().toLowerCase();
  const first = w && orderProviders(candidates, { ...(opts || {}), preferModel: w })[0];
  return !!first && isFreeSlot(first, false) && String(first.model || '').toLowerCase().includes(w);
}

module.exports = {
  FREE_TRY_ORDER,
  OPENROUTER_SLOTS,
  backupModels,
  isOpenRouterSlot,
  retryMissingMs,
  standOff,
  noEligibleReason,
  allowPaid,
  paidDecision,
  notePaidCall,
  paidCallsUsed,
  resetPaidCalls,
  dataShareAllowed,
  dataShareRestricted,
  isOpenRouterFreeModel,
  isQuotaExhaustedError,
  nextUtcMidnight,
  markExhausted,
  exhaustionUntil,
  exhaustedUntilOf,
  MINUTE_COOLDOWN_MS,
  resetExhaustion,
  isExhausted,
  allFreeExhausted,
  orderProviders,
  normAvoid,
  preferredAvailable,
  rotationOn,
  isFreeSlot,
};
