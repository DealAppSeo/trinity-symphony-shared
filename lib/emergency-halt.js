/**
 * GLOBAL EMERGENCY HALT — the agent-side half of SPRINT_BACKLOG L0 gate 0.4.
 *
 * WHY THIS EXISTS SEPARATELY FROM `agent-controls.js` (checked first — they are
 * NOT the same lever, and this does not replace it):
 *   `agent-controls.js` reads `agent_controls.enabled` PER AGENT. It is the
 *   right tool for "idle mel while I look at something". It is the wrong tool
 *   for an emergency, for two measured reasons:
 *     1. `agent_controls` currently holds THREE rows — mel, sophia, veritas
 *        [sql:2026-07-27] — and `readEnabledFromDb` returns TRUE when no row
 *        exists. Nine of the twelve production agents therefore cannot be
 *        stopped by that lever at all until someone INSERTs a row first, which
 *        is not something an operator discovers mid-incident.
 *     2. Even fully populated it is twelve flips, not one, and it says nothing
 *        about the non-agent producers in this repo (the seeding loop).
 *   This module is the orthogonal axis: ONE boolean, EVERY acting loop. The two
 *   compose — either can park an agent — and neither reads the other's storage.
 *
 * WHAT: `trinity_system_config.emergency_halt` (singleton row id=1) — the SAME
 * column the repid-engine kill switch reads, so one flip stops the engine's
 * workers, the engine's mutating HTTP surface, AND the twelve Railway agents.
 * The column already exists in production [sql:2026-07-27]; this ships NO DDL.
 *
 * ── WHICH LOOPS ARE COVERED — ENUMERATED, NOT IMPLIED ────────────────────────
 * The engine's first version of this switch claimed "worker tick loops park"
 * and reached 3 of 14. The scope below was produced by grepping every
 * `while (true)` and `setInterval(` in this repo (excluding node_modules and
 * tests) and classifying each one, and `tests/emergency-halt-coverage.test.js`
 * pins it against the filesystem so a NEW loop added later fails CI until it is
 * covered or explicitly exempted here.
 *
 * COVERED (call `shouldParkForHalt()` before doing any work):
 *   - lib/ConstitutionalAgentV4.js  `runLoop()`        — the 12 Railway agents
 *   - lib/ConstitutionalAgentV4.js  `runLoopLegacy()`  — ditto (11 of 12 run this)
 *   - constitutional-agent-base.js  main `while (true)` claim loop
 *   - constitutional-agent-base.js  `runSelfDiagnostic()`  (it can trigger a
 *     HEALING CASCADE and writes a genome report — that is the machine acting)
 *   - constitutional-agent-base.js  `askEternalQuestions()`
 *   - trinity-worker.js             `startSeedingLoop()` — a PRODUCER: it shells
 *     out to seed evergreen tasks when agents look idle. A kill switch that does
 *     not stop the thing that CREATES work is not a kill switch.
 *
 * DELIBERATELY EXEMPT, each for a stated reason (NOT an oversight):
 *   - the `heartbeat()` setIntervals (ConstitutionalAgentV4, base)
 *     — observability. A halt must stop the machine ACTING, not stop it
 *     REPORTING; the operator needs /health and last_ping to watch the fleet
 *     come to rest. Same call the engine made for `providers/health.ts`.
 *   - mutual-wake.js — `fetch(agent.url + '/health')` only; enumerated for
 *     writes and there are none. Read-only liveness pings.
 *
 * NOT WIRED BECAUSE THEY DO NOT RUN — evidence, not assumption:
 *   - trinity.hdm.js       — calls `pollAndExecute` which is defined ZERO times
 *                            in the file (9 lines total); it would throw at boot.
 *   - trinity-{apm,orch,sophia,hdm,...}.js — one-line shims that spawn
 *                            `scripts/run-agent.js`, which does not exist.
 *   - w3c.index.js         — a full standalone agent loop, referenced by no file
 *                            and no deploy config in this repo.
 *   The live entry point is `server.js` (`npm start`) -> ConstitutionalAgentV4.
 *   If any of these is ever revived it must be gated; the coverage test will
 *   say so, because it classifies by filename and these are listed as dead.
 *
 * With the flag readable and false, every caller works normally.
 *
 * MODE: EMERGENCY_HALT_MODE = enforce (DEFAULT) | shadow | off
 *   enforce — flag true actually parks callers. Default ON PURPOSE: a kill
 *             switch that ALSO needs an env var set is not a kill switch, it is
 *             two levers, and the second one needs a redeploy of 12 services.
 *   shadow  — read + log what WOULD park, change nothing.
 *   off     — skip the check entirely, no DB read (escape hatch if this module
 *             itself misbehaves).
 * The parser FAILS CLOSED — the inverse of every other mode parser in the
 * ecosystem, deliberately. Only `off` and `shadow` weaken the switch
 * (case-insensitive, surrounding whitespace ignored, matching
 * `toControlName`'s trim because a Railway field with a trailing space is a typo
 * in the fingers, not the intent). `of`, `false`, `0`, `disabled`, garbage — all
 * resolve to `enforce` and warn once. Other flags guard features that do damage
 * when ON; this one guards the lever that STOPS damage. You cannot typo the kill
 * switch into being disabled.
 *
 * FAILURE SEMANTICS (the part that matters):
 *   - ONLY a successful read of an explicit FALSE lets a caller act. A read that errors, times
 *     out, or finds no row, no column, or a value that is not a boolean means the halt state is
 *     UNKNOWN, and unknown parks (source=error_closed / unreadable), logged as
 *     "HALT STATE UNKNOWN" so nobody mistakes a pooler blip for an operator's halt.
 *   - The last known "running" is never reused once its cache window has passed.
 *   - A read error can never LIFT a halt ("sticky"). Only a successful FALSE resumes.
 * WHAT THIS REPLACED (2026-12-30): a failed read used to fail OPEN, and a missing row or column
 * read as "not halted". So a slow database, or deleting one row, let the fleet keep working through
 * a halt. The cost of closing it is small:
 * the claim uses the same database connection, so an agent that cannot read the flag mostly could
 * not claim either; it parks and tries again on its next tick.
 * EXPAND FIRST: the column and row must exist before this code runs (they do in production). In a new
 * environment, create them first or set EMERGENCY_HALT_MODE=off there.
 *
 * MID-TASK: `assertNotHalted()` reads the flag again and throws EmergencyHaltError. The agent calls
 * it before each model request, tool call, artifact save, verdict post, finished-task write and spawn.
 *
 * NOTHING IS CACHED: a remembered "running" let work go on for up to 5 s after a halt. And answers can
 * arrive out of order, so a "running" answer counts only if its read started after the last read that
 * saw a halt.
 *
 * NO REDIS ON PURPOSE. `agent-controls.js` caches through Upstash; this does
 * not. The switch has to work when infrastructure is misbehaving, and every
 * extra hop is another place a stale `false` can survive. Cost of that choice,
 * stated: one small bounded query per agent per loop, plus one before each action.
 *
 * LEVERS: EMERGENCY_HALT_MODE
 *       · EMERGENCY_HALT_TIMEOUT_MS (default 2000 — hard ceiling on how long
 *         this check may block a tick; an overrun is treated as a failed read)
 *
 * OPERATOR RUNBOOK — one statement each way, from the Supabase SQL editor:
 *
 *   -- PULL THE SWITCH
 *   UPDATE trinity_system_config
 *      SET emergency_halt = true, emergency_halt_reason = '<why>',
 *          emergency_halt_at = now(), emergency_halt_by = '<who>'
 *    WHERE id = 1;
 *
 *   -- RESUME
 *   UPDATE trinity_system_config
 *      SET emergency_halt = false, emergency_halt_at = now(), emergency_halt_by = '<who>'
 *    WHERE id = 1;
 *
 * Takes effect at the agent's next action. An idle agent sees it at its next
 * loop (it sleeps 30 s between iterations). A request already sent is not undone.
 */
'use strict';

const { pgQuery } = require('./direct-pg');

const TIMEOUT_MS = Number(process.env.EMERGENCY_HALT_TIMEOUT_MS || 2000);

const HALT_SQL = 'SELECT emergency_halt FROM trinity_system_config WHERE id = 1';

/** Injection seam for tests — production always uses direct-pg's pgQuery. */
let queryImpl = null;

/** null = never successfully read. true/false = last SUCCESSFUL read (sticky). */
let lastKnownHalt = null;
/** Order in which reads STARTED: this read's place, and that of the latest-started read that saw a halt. */
let readsStarted = 0;
let haltSeenAt = 0;
let warnedUnknownMode = false;

/**
 * Fail-closed mode parser. ONLY exact `off`/`shadow` (case/whitespace
 * insensitive) weaken the switch; everything else is `enforce`.
 * @param {unknown} raw
 * @returns {'off'|'shadow'|'enforce'}
 */
function parseHaltMode(raw) {
  if (typeof raw !== 'string') return 'enforce';
  const v = raw.trim().toLowerCase();
  if (v === 'off') return 'off';
  if (v === 'shadow') return 'shadow';
  if (v !== '' && v !== 'enforce' && !warnedUnknownMode) {
    warnedUnknownMode = true;
    console.warn(
      `[emergency-halt] EMERGENCY_HALT_MODE="${raw}" is not off|shadow|enforce — ` +
        'resolving to ENFORCE (this parser fails closed on purpose).'
    );
  }
  return 'enforce';
}

function currentMode() {
  return parseHaltMode(process.env.EMERGENCY_HALT_MODE);
}

/**
 * Is this value an operator's halt? Boolean true and the string 'true' (pg returns a boolean, but a
 * JSON/REST path could hand back a string). Anything that is neither this nor isRunning() is unknown.
 */
function isHaltTruthy(v) {
  return v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
}

/** The only value that lets work go on: an explicit false (or the string 'false'). */
function isRunning(v) {
  return v === false || (typeof v === 'string' && v.trim().toLowerCase() === 'false');
}

/** Bound the read. `pgQuery` races its own timeout, but this check must never
 *  be able to wedge the loop it protects, so the ceiling is enforced here too.
 *  The timer is NOT unref'd: it lives <= TIMEOUT_MS, and an unref'd timer can
 *  let a short-lived process exit mid-await instead of parking. */
function withHardTimeout(promise, ms, label) {
  let handle = null;
  const timer = new Promise((_, reject) => {
    handle = setTimeout(() => {
      const e = new Error(`Timeout after ${ms}ms: ${label}`);
      e.name = 'TimeoutError';
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timer]).finally(() => {
    if (handle) clearTimeout(handle);
  });
}

/**
 * Read the global halt flag. Never cached. Never throws.
 * @returns {Promise<{halted: boolean, source: string}>}
 */
async function readHalt() {
  const place = ++readsStarted;
  const q = queryImpl || pgQuery;
  try {
    const rows = await withHardTimeout(
      q(HALT_SQL, [], { retries: 1, timeoutMs: TIMEOUT_MS, label: 'emergency-halt-read' }),
      TIMEOUT_MS,
      'emergency-halt-read'
    );
    const value = Array.isArray(rows) && rows.length ? rows[0].emergency_halt : undefined;
    if (!isHaltTruthy(value) && !isRunning(value)) {
      const e = new Error('trinity_system_config.emergency_halt has no readable value (row missing, or not true/false)');
      e.unreadable = true;
      throw e;
    }
    if (isHaltTruthy(value)) {
      haltSeenAt = Math.max(haltSeenAt, place);
      lastKnownHalt = true;
      return { halted: true, source: 'db' };
    }
    if (place < haltSeenAt) return { halted: true, source: 'overtaken' }; // a newer read saw a halt
    lastKnownHalt = false;
    return { halted: false, source: 'db' };
  } catch (err) {
    const why = (err && err.message) || err;
    if (lastKnownHalt === true) {
      console.warn(`[emergency-halt] read failed (${why}) — HALT STAYS IN PLACE (sticky).`);
      return { halted: true, source: 'error_sticky' };
    }
    console.warn(`[emergency-halt] read failed (${why}) — HALT STATE UNKNOWN, failing closed (parking).`);
    return { halted: true, source: err && err.unreadable ? 'unreadable' : 'error_closed' };
  }
}

/** True when a park means "we could not tell", not "an operator pulled the switch". */
const isUnknown = (source) => source === 'error_closed' || source === 'unreadable';

/**
 * THE call site helper. `true` => the caller must park (claim nothing, spawn
 * nothing, act on nothing) and try again on its next tick.
 * @param {string} [who] label for the log line (agent name / loop name)
 * @returns {Promise<boolean>}
 */
async function shouldParkForHalt(who = 'agent') {
  const mode = currentMode();
  if (mode === 'off') return false;

  const { halted, source } = await readHalt();
  if (!halted) return false;

  if (mode === 'shadow') {
    console.warn(`[emergency-halt] SHADOW: ${who} WOULD park (source=${source}); continuing.`);
    return false;
  }
  console.warn(isUnknown(source)
    ? `[emergency-halt] 🛑 HALT STATE UNKNOWN — ${who} is parking until the flag can be read (source=${source}).`
    : `[emergency-halt] 🛑 EMERGENCY HALT ACTIVE — ${who} is parking (source=${source}).`);
  return true;
}

class EmergencyHaltError extends Error {
  constructor(who) {
    super(`EMERGENCY_HALT: ${who} stopped before acting (the halt is set, or its state could not be read)`);
    this.name = 'EmergencyHaltError';
  }
}

/**
 * Mid-task check: throws instead of returning, so a caller cannot forget to look at the answer.
 * Follows EMERGENCY_HALT_MODE like the loops.
 * @param {string} who agent and step, for the log line
 */
async function assertNotHalted(who) {
  if (await shouldParkForHalt(who)) throw new EmergencyHaltError(who);
}

/** Test seam — never called in production paths. */
function __setQueryImplForTests(fn) {
  queryImpl = fn;
}

/** Test seam — resets every module-level bit of state. */
function __resetForTests() {
  queryImpl = null;
  lastKnownHalt = null;
  readsStarted = 0;
  haltSeenAt = 0;
  warnedUnknownMode = false;
}

module.exports = {
  parseHaltMode,
  isHaltTruthy,
  readHalt,
  shouldParkForHalt,
  assertNotHalted,
  EmergencyHaltError,
  currentMode,
  TIMEOUT_MS,
  __setQueryImplForTests,
  __resetForTests,
};
