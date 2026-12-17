'use strict';
/**
 * AGENTS.md for T12: a short rulebook (repo-root AGENTS.md) sent as a system message before each task.
 * Default off, and off sends exactly what was sent before. Same shape as lib/t12-lessons.js.
 *
 * AGENTS_MD_MODE    off (default; unset, empty or unknown = off, an unknown value is logged once)
 *                   | ab  (only agents named in AGENTS_MD_AGENTS get it)
 *                   | all (every agent does)
 * AGENTS_MD_AGENTS  comma-separated agent names: trinity-hdm, hdm and HDM all name the same agent.
 *
 * forAgent(name) -> { system, meta }. system is the file's text or null. meta goes into the task's
 * result metadata: {} when off (nothing new is written), else { agents_md_arm: 'with',
 * agents_md_sha256_prefix } or { agents_md_arm: 'without' }.
 * The file is read once per process and re-read only if its sha256 changes (checked by mtime).
 * combine(...parts) joins system parts that are present; null when none are.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(__dirname, '..', 'AGENTS.md');
const MAX_BYTES = 4096; // sent on every task, and free models have small windows
let cache;             // undefined until first read; null if the file cannot be used
let cacheMtime = 0;
let warnedUnknown = false;

function mode(env) {
  const v = String(env.AGENTS_MD_MODE || '').trim().toLowerCase();
  if (v === 'ab' || v === 'all') return v;
  if (v && v !== 'off' && !warnedUnknown) {
    warnedUnknown = true;
    console.warn(`[AGENTS_MD] AGENTS_MD_MODE="${env.AGENTS_MD_MODE}" is not off|ab|all; treated as off (nothing sent, nothing recorded)`);
  }
  return 'off';
}

function read() {
  try {
    const mtime = fs.statSync(FILE).mtimeMs;
    if (cache !== undefined && mtime === cacheMtime) return cache;
    cacheMtime = mtime;
    const text = fs.readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n').trim();
    if (!text) throw new Error('file is empty');
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(`file is over ${MAX_BYTES} bytes`);
    cache = { text, sha: crypto.createHash('sha256').update(text).digest('hex').slice(0, 12) };
  } catch (e) {
    // Fail loud, record the truth: a task that got no rules says 'without', never 'with'.
    cache = null;
    console.error(`[AGENTS_MD] cannot use ${FILE} (${e.message}); nothing sent, tasks record agents_md_arm 'without'`);
  }
  return cache;
}

const norm = (n) => {
  const s = String(n || '').trim().toLowerCase();
  return s && !s.startsWith('trinity-') ? `trinity-${s}` : s;
};

function forAgent(name, env = process.env) {
  const m = mode(env);
  if (m === 'off') return { system: null, meta: {} };
  const listed = String(env.AGENTS_MD_AGENTS || '').split(',').map(norm).filter(Boolean);
  const a = m === 'all' || listed.includes(norm(name)) ? read() : null;
  return a
    ? { system: a.text, meta: { agents_md_arm: 'with', agents_md_sha256_prefix: a.sha } }
    : { system: null, meta: { agents_md_arm: 'without' } };
}

const combine = (...parts) => parts.filter(Boolean).join('\n\n') || null;

// Wraps the lessons result so callers keep using one `{ system, meta }`. Off: identical to `lessons`.
function withLessons(name, lessons, env = process.env) {
  const a = forAgent(name, env);
  return { system: combine(a.system, lessons.system), meta: { ...a.meta, ...lessons.meta } };
}

function _resetForTest() { cache = undefined; cacheMtime = 0; warnedUnknown = false; }

module.exports = { forAgent, combine, withLessons, _resetForTest, FILE, MAX_BYTES };
