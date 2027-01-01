'use strict';
/**
 * ONE COUNT OF OPENROUTER'S FREE REQUESTS, shared by everything on the account.
 *
 * Free models share one daily allowance (50 requests, or 1,000 once 10 credits were ever bought) across every model, key
 * and app on the account, and it resets at 00:00 UTC. OpenRouter keeps that count itself and reports it at
 * GET /api/v1/key as free_model_daily_requests { used, limit, remaining }
 * (https://openrouter.ai/docs/api_reference/limits). So nothing here counts requests or writes to a database: the agents,
 * repid-engine's fact checks and the A/B loop all read the same number.
 *
 * OPENROUTER_KEEP_FREE=N (unset or 0 = off: no request is made and nothing is held back): this agent stops asking
 * OpenRouter once N or fewer requests are left today, and goes on to its next provider. The last N are for the fact checks.
 *
 * Unknown is not "spent". When the count can't be read, the agent goes on asking: a request past the allowance is refused
 * with a 429, never billed, because only ":free" models run on this slot.
 */
const URL_KEY = 'https://openrouter.ai/api/v1/key';
const FRESH_MS = 2 * 60 * 1000;
const TIMEOUT_MS = 3000;

let last = { remaining: null, readAt: 0, triedAt: 0 };
let inflight = null;

function keep(env) {
  const n = Number(String((env || process.env).OPENROUTER_KEEP_FREE || '').trim());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Read the count when the last try is over two minutes old. Never throws and never waits longer than 3 seconds. */
async function refresh(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now();
  if (!keep(env) || !env.OPENROUTER_API_KEY || now - last.triedAt < FRESH_MS) return;
  if (inflight) return inflight;
  last.triedAt = now;
  inflight = (async () => {
    try {
      const res = await (opts.fetch || fetch)(URL_KEY, {
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const r = ((body && body.data) || body || {}).free_model_daily_requests;
      if (!r || !Number.isFinite(r.remaining)) throw new Error('no free_model_daily_requests in the answer');
      last = { remaining: r.remaining, readAt: now, triedAt: now };
    } catch (e) {
      console.warn(`[OPENROUTER] today's free count could not be read (${(e && e.message) || e}). Nothing is held back.`);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** True when this agent should leave what is left of today's free requests to the others. */
function held(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now();
  const n = keep(env);
  if (!n || last.remaining === null) return false;
  // Yesterday's count says nothing about today, and neither does one more than 15 minutes old.
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  if (day(now) !== day(last.readAt) || now - last.readAt > 15 * 60 * 1000) return false;
  return last.remaining <= n;
}

function reset() { last = { remaining: null, readAt: 0, triedAt: 0 }; inflight = null; }

module.exports = { refresh, held, keep, reset };
