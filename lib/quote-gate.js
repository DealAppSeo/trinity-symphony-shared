'use strict';
/**
 * Judge a conductor QUOTING job by its quotes, not by whether the answer repeats the task's own words.
 *
 * WHY THIS EXISTS. validateSubstance() passes an answer when 30% of the words in success_criteria appear in it. A job
 * that asks for exact quotes of a supplied text can pass that with invented quotes, or with the task's own sentence in
 * quotation marks. The check that matches the job is: is each quote really in the source, in order, ignoring case,
 * punctuation and markup. Lesson "quotes-not-word-overlap"; checker ported (read only, logic verbatim)
 * from learnloop 0.0.2, commit ac67262: src/quotes.mjs (RULE_VERSION quotes/3) and src/answer-gate.mjs. Nothing from 0.0.1. No model calls, no I/O, no dependencies.
 *
 * SUBSTANCE_GATE_QUOTES (default off):
 *   off (unset, or any value but exactly "shadow") — byte-for-byte today's behaviour. "on" is NOT a value: it is off.
 *   shadow — for a quoting job only, metadata.quote_gate = { verdict, rule, scope, completeness, quotes, exact, bad, short, reason? } is saved with
 *            the result. The task's status, score and every other field are exactly what they are with the switch off.
 *
 * A QUOTING JOB is a row the conductor wrote (metadata.conductor === true, conductor-loop.mjs) that is neither a check of
 * another answer (check_of) nor an A/B plan (ab), and whose INSTRUCTIONS ask for exact quotes. The instructions are the
 * description with the supplied source block removed, so a source that happens to say "quote it exactly" does not count.
 * The SOURCE is the text between "<<<TEXT" and "TEXT>>>" that conductor-loop.mjs puts in the description; no block, no
 * source, and the verdict is NOT_CHECKED, never a pass.
 *
 * Verdicts: VERIFIED (every quote is real), FAILED, NOT_CHECKED (no quotes, no source, a few quotes need a person, or
 * the gate itself errored).
 *
 * LIMITATION: QUOTES ONLY. Every record says scope 'quotes only' and completeness 'NOT_CHECKED'. VERIFIED means "the quotes
 * it contains are in the source" and nothing more: an answer whose quotes are all real can still be wrong, incomplete,
 * off-topic or useless (learnloop's known limit, pinned by a test), and a good answer can carry few or no quotes. Nothing
 * may read VERIFIED as "the answer is correct", and nothing reads any verdict to set a status.
 * A throw, or a missing source, is recorded as NOT_CHECKED and the task carries on.
 */

const RULE = 'quotes/3';
const SCOPE = 'quotes only', COMPLETENESS = 'NOT_CHECKED'; // what a verdict covers, and what it never checks
const SENSITIVE = /^(not|no|never|none|cannot|without|only|must|may|should|shall|all|any|unless|except|\d.*)$/u;

/** 'off' | 'shadow'. Anything but exactly shadow (any case, padded) is off. */
function quoteGateMode(env = process.env) {
  return String(env.SUBSTANCE_GATE_QUOTES || '').trim().toLowerCase() === 'shadow' ? 'shadow' : 'off';
}

// ── learnloop 0.0.2 src/quotes.mjs, logic verbatim (repairQuotes left out) ──
// Blank out markup that readers never see, keeping every character position: link targets, HTML codes, escaped newlines.
function mask(text) {
  const blank = (m) => ' '.repeat(m.length);
  return text.replace(/<\/?[a-z][^<>\n]*>/giu, blank).replace(/(?<=\])\([^()\s]*\)/gu, blank).replace(/&(?:#x?[0-9a-f]+|[a-z]+);/giu, blank).replace(/\\+[nrt"]/gu, blank);
}
function tokens(raw) {
  const text = mask(raw), out = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) out.push({ t: m[0].normalize('NFKC').toLowerCase(), s: m.index, e: m.index + m[0].length });
  return out;
}
// Quotes of at least `minTokens` words, in curly or straight double quotation marks, on one line or two.
function extractQuotes(raw, minTokens = 2) {
  const found = [], lines = raw.split('\n'), odd = (l) => (l.match(/"/g)?.length ?? 0) % 2 === 1;
  // A straight quote that opens on one line and closes on the next: join the two lines, keeping positions.
  let answer = lines[0]; for (let i = 1, open = odd(lines[0]); i < lines.length; i++) { const join = open && odd(lines[i]); answer += (join ? ' ' : '\n') + lines[i]; open = join ? false : odd(lines[i]); }
  for (const m of answer.matchAll(/“((?:[^“”\n]|\n(?!\s*\n))+)”|"((?:\\"|[^"\n])+)"/gu)) {
    const curly = m[1] !== undefined, body = curly ? m[1] : m[2];
    if (tokens(body).length < minTokens) continue;
    // A straight-quote "quote" that starts or ends with a space or a separator is text BETWEEN two quotes.
    if (!curly && /^[\s,.;:|)\]]|[\s|(\[]$/u.test(body)) continue;
    found.push({ body, start: m.index + 1, end: m.index + 1 + body.length });
  }
  return found;
}
const clean = (s) => mask(s).replace(/[\[\]*`]/gu, '').replace(/\s+/gu, ' ').trim();
function findExact(q, src, from = 0) {
  outer: for (let i = from; i + q.length <= src.length; i++) {
    for (let j = 0; j < q.length; j++) if (src[i + j].t !== q[j].t) continue outer;
    return i;
  }
  return -1;
}
// Best source window for q by word edit distance, with a free start and end in the source.
function bestWindow(q, src) {
  const n = src.length; let prev = new Array(n + 1).fill(0), pst = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= q.length; i++) {
    const cur = [i], cst = [0];
    for (let j = 1; j <= n; j++) {
      const sub = prev[j - 1] + (q[i - 1].t === src[j - 1].t ? 0 : 1), del = prev[j] + 1, ins = cur[j - 1] + 1;
      if (sub <= del && sub <= ins) { cur[j] = sub; cst[j] = pst[j - 1]; }
      else if (del <= ins) { cur[j] = del; cst[j] = pst[j]; } else { cur[j] = ins; cst[j] = cst[j - 1]; }
    }
    prev = cur; pst = cst;
  }
  let b = 0; for (let j = 1; j <= n; j++) if (prev[j] < prev[b]) b = j;
  return { from: pst[b], to: b, sim: 1 - prev[b] / q.length };
}
// Do not let an unmatched first or last word drag in the neighbouring sentence.
function trimEdges(span, inQuote, source) {
  let i = 0, j = span.length; const cut = /[.!?|]|\n\s*\n/u;
  for (let k = 0; k < Math.min(3, span.length - 1) && !inQuote.has(span[k].t); k++) if (cut.test(source.slice(span[k].e, span[k + 1].s))) i = k + 1;
  for (let k = span.length - 1; k > Math.max(i, span.length - 4) && !inQuote.has(span[k].t); k--) if (cut.test(source.slice(span[k - 1].e, span[k].s))) j = k;
  return span.slice(i, j);
}
function checkQuotes(answer, source, { near = 0.8 } = {}) {
  if (typeof source !== 'string' || !tokens(source).length) return { verdict: 'NOT_CHECKED', reason: 'no source text', quotes: [] };
  const src = tokens(source);
  const quotes = extractQuotes(answer).map((q) => {
    const qt = tokens(q.body), at = findExact(qt, src);
    if (at >= 0) return { ...q, kind: 'EXACT' };
    const parts = q.body.split(/\s*(?:\[?…\]?|\[?\.{3}\]?)\s*/u).map((p) => p.trim()).filter((p) => tokens(p).length);
    if (parts.length > 1) {
      let from = 0; const spans = [];
      for (const p of parts) { const pt = tokens(p), i = findExact(pt, src, from); if (i < 0) break; spans.push(clean(source.slice(src[i].s, src[i + pt.length - 1].e))); from = i + pt.length; }
      if (spans.length === parts.length) return { ...q, kind: 'JOINED', fix: spans };
    }
    // Two or three words are too few to call close or altered, so a short miss is reported on its own.
    if (qt.length < 4) return { ...q, kind: 'SHORT_MISS' };
    const w = bestWindow(qt, src);
    if (w.sim >= near && w.to > w.from) {
      const a = new Set(qt.map((x) => x.t)), span = trimEdges(src.slice(w.from, w.to), a, source), b = new Set(span.map((x) => x.t));
      const changed = [...[...a].filter((x) => !b.has(x)), ...[...b].filter((x) => !a.has(x))];
      return { ...q, kind: 'ALTERED', sim: w.sim, fix: [clean(source.slice(span[0].s, span.at(-1).e))], review: changed.some((x) => SENSITIVE.test(x)) };
    }
    return { ...q, kind: 'UNSUPPORTED', sim: w.sim };
  });
  if (!quotes.length) return { verdict: 'NOT_CHECKED', reason: 'no quotes found', quotes };
  const bad = quotes.filter((q) => q.kind !== 'EXACT');
  return { verdict: bad.length ? 'FAILED' : 'VERIFIED', reason: bad.length ? `${bad.length} of ${quotes.length} quotes do not match the source` : undefined, quotes };
}

// ── learnloop 0.0.2 src/answer-gate.mjs, logic verbatim ──
// Judge a quoting job by its quotes, not by whether it repeats the task's own words.
// VERIFIED covers the quotes only. Whether the answer is complete or useful is always NOT_CHECKED here.
const done = (r) => ({ ...r, scope: SCOPE, completeness: COMPLETENESS });
function answerGate(answer, source) {
  if (typeof answer !== 'string' || !tokens(answer).length) return done({ verdict: 'FAILED', reason: 'empty answer' });
  const r = checkQuotes(answer, source);
  if (r.verdict !== 'FAILED') return done(r);
  const n = (k) => r.quotes.filter((q) => q.kind === k).length, exact = n('EXACT'), short = n('SHORT_MISS'), bad = n('ALTERED') + n('JOINED') + n('UNSUPPORTED');
  // Short misses are often labels in quotation marks, so they ask for review and never fail an answer alone.
  if (bad > 0 && bad >= exact) return done(r);
  return done({ ...r, verdict: 'NOT_CHECKED', reason: `${bad + short} of ${r.quotes.length} quotes need review` });
}

// ── which job, which source ──
const asObject = (m) => {
  if (m && typeof m === 'object') return m;
  if (typeof m !== 'string') return {};
  try { const o = JSON.parse(m); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
};
const TEXT_BLOCK = /<<<TEXT\n([\s\S]*?)\nTEXT>>>/;
// "Quote it exactly", "quoting the text exactly", "the exact quotes", "exact words", "verbatim", "word for word".
const ASKS_FOR_EXACT = /\bquot(?:e|es|ed|ing)\b[^.\n]{0,60}\bexact(?:ly)?\b|\bexact(?:ly)?\b[^.\n]{0,30}\bquot(?:e|es|ed|ing|ations?)\b|\bexact\s+(?:words?|wording|text)\b|\bverbatim\b|\bword[- ]for[- ]word\b/i;

/** The supplied source text, or null. */
function sourceOf(task) {
  const d = task && task.description;
  if (typeof d !== 'string') return null;
  const m = TEXT_BLOCK.exec(d);
  return m ? m[1] : null;
}

/** A conductor job (not a check, not an A/B plan) whose instructions ask for exact quotes. */
function isQuotingJob(task) {
  if (!task || typeof task.description !== 'string') return false;
  const m = asObject(task.metadata);
  if (m.conductor !== true) return false;
  if (m.check_of !== undefined && m.check_of !== null) return false;
  if (m.ab) return false;
  return ASKS_FOR_EXACT.test(task.description.replace(TEXT_BLOCK, ''));
}

/**
 * The record saved in metadata.quote_gate. Never throws; counts only, no answer text. A missing source is NOT_CHECKED
 * whatever the answer is, and a throw is NOT_CHECKED too.
 */
function quoteGateVerdict(output, task) {
  const rec = (verdict, reason, qs = []) => {
    const out = { verdict, rule: RULE, scope: SCOPE, completeness: COMPLETENESS, quotes: qs.length, exact: qs.filter((q) => q.kind === 'EXACT').length, bad: qs.filter((q) => q.kind !== 'EXACT' && q.kind !== 'SHORT_MISS').length, short: qs.filter((q) => q.kind === 'SHORT_MISS').length };
    if (reason) out.reason = reason;
    return out;
  };
  try {
    const source = sourceOf(task);
    if (typeof source !== 'string' || !tokens(source).length) return rec('NOT_CHECKED', 'no source text');
    const r = answerGate(output, source);
    return rec(r.verdict, r.reason, r.quotes || []);
  } catch (e) {
    return rec('NOT_CHECKED', `gate error: ${String(e && e.message).slice(0, 120)}`);
  }
}

module.exports = { quoteGateMode, isQuotingJob, sourceOf, quoteGateVerdict, answerGate, checkQuotes, RULE };
