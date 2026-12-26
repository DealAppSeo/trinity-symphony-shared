'use strict';
/**
 * Judge a conductor QUOTING job by its quotes, not by whether the answer repeats the task's own words.
 *
 * WHY THIS EXISTS. validateSubstance() passes an answer when 30% of the words in success_criteria appear in it. A job
 * that asks for exact quotes of a supplied text can pass that with invented quotes, or with the task's own sentence in
 * quotation marks. The check that matches the job is: is each quote really in the source, in order, ignoring case,
 * punctuation and markup. Lesson "quotes-not-word-overlap"; checker adapted (read only) from learnloop src/quotes.mjs
 * (RULE_VERSION quotes/2) and src/answer-gate.mjs. No model calls, no I/O, no dependencies.
 *
 * SUBSTANCE_GATE_QUOTES (default off):
 *   off (unset, or any value but exactly "shadow") — byte-for-byte today's behaviour. "on" is NOT a value: it is off.
 *   shadow — for a quoting job only, metadata.quote_gate = { verdict, rule, quotes, exact, bad, reason? } is saved with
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
 * LIMITATION: QUOTE EVIDENCE ONLY, NEVER OVERALL CORRECTNESS. Lane B falsified broad answer acceptance: an answer whose
 * quotes are all real can still be wrong, incomplete, off-topic or misleading, and a good answer can carry few or no
 * quotes. VERIFIED means "the quotes it contains are in the source" and nothing more. Every saved record says so
 * (scope: 'quote_evidence_only'); nothing may read VERIFIED as "the answer is correct", and nothing reads it to set a status.
 */

const RULE = 'quotes/2';
const SCOPE = 'quote_evidence_only'; // what a verdict covers: the quotes, not whether the answer is right

/** 'off' | 'shadow'. Anything but exactly shadow (any case, padded) is off. */
function quoteGateMode(env = process.env) {
  return String(env.SUBSTANCE_GATE_QUOTES || '').trim().toLowerCase() === 'shadow' ? 'shadow' : 'off';
}

// ── the quote checker (words in the source, together and in order) ──
// Blank out markup readers never see, keeping every character position: link targets, HTML codes, escaped newlines.
function mask(text) {
  const blank = (m) => ' '.repeat(m.length);
  return text.replace(/(?<=\])\([^()\s]*\)/gu, blank).replace(/&(?:#x?[0-9a-f]+|[a-z]+);/giu, blank).replace(/\\+[nrt"]/gu, blank);
}
function tokens(raw) {
  const out = [];
  for (const m of mask(raw).matchAll(/[\p{L}\p{N}]+/gu)) out.push({ t: m[0].normalize('NFKC').toLowerCase(), s: m.index, e: m.index + m[0].length });
  return out;
}
// Quotes of at least `minTokens` words, in curly or straight double quotation marks, on one line.
function extractQuotes(answer, minTokens = 4) {
  const found = [];
  for (const m of answer.matchAll(/“([^“”\n]+)”|"((?:\\"|[^"\n])+)"/gu)) {
    const curly = m[1] !== undefined, body = curly ? m[1] : m[2];
    if (tokens(body).length < minTokens) continue;
    // A straight-quote "quote" that starts or ends with a space or a separator is text BETWEEN two quotes.
    if (!curly && /^[\s,.;:|)\]]|[\s|(\[]$/u.test(body)) continue;
    found.push({ body });
  }
  return found;
}
function findExact(q, src, from = 0) {
  outer: for (let i = from; i + q.length <= src.length; i++) {
    for (let j = 0; j < q.length; j++) if (src[i + j].t !== q[j].t) continue outer;
    return i;
  }
  return -1;
}
// Best source window for q by word edit distance, with a free start and end in the source.
function bestSim(q, src) {
  const n = src.length; let prev = new Array(n + 1).fill(0);
  for (let i = 1; i <= q.length; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j - 1] + (q[i - 1].t === src[j - 1].t ? 0 : 1), prev[j] + 1, cur[j - 1] + 1);
    prev = cur;
  }
  return 1 - Math.min(...prev) / q.length;
}
// EXACT: the quote's words are in the source in order. JOINED: real pieces spliced with an ellipsis. ALTERED: close to a
// source passage (>= near). UNSUPPORTED: nothing close.
function classify(body, src, near) {
  const qt = tokens(body);
  if (findExact(qt, src) >= 0) return 'EXACT';
  const parts = body.split(/\s*(?:\[?…\]?|\[?\.{3}\]?)\s*/u).map((p) => p.trim()).filter((p) => tokens(p).length);
  if (parts.length > 1) {
    let from = 0, hit = 0;
    for (const p of parts) { const pt = tokens(p), i = findExact(pt, src, from); if (i < 0) break; hit++; from = i + pt.length; }
    if (hit === parts.length) return 'JOINED';
  }
  return bestSim(qt, src) >= near ? 'ALTERED' : 'UNSUPPORTED';
}
function checkQuotes(answer, source, near = 0.8) {
  if (typeof source !== 'string' || !tokens(source).length) return { verdict: 'NOT_CHECKED', reason: 'no source text', kinds: [] };
  const src = tokens(source);
  const kinds = extractQuotes(answer).map((q) => classify(q.body, src, near));
  if (!kinds.length) return { verdict: 'NOT_CHECKED', reason: 'no quotes found', kinds };
  const bad = kinds.filter((k) => k !== 'EXACT').length;
  return { verdict: bad ? 'FAILED' : 'VERIFIED', reason: bad ? `${bad} of ${kinds.length} quotes do not match the source` : undefined, kinds };
}
// Mostly real quotes with a few that miss: a person or second agent should look (headings and the agent's own words can
// sit in quotation marks). Mostly missing quotes: fail. VERIFIED means the quotes are real, not that the job is complete.
function answerGate(answer, source) {
  if (typeof answer !== 'string' || !tokens(answer).length) return { verdict: 'FAILED', reason: 'empty answer', kinds: [] };
  const r = checkQuotes(answer, source);
  if (r.verdict !== 'FAILED') return r;
  const exact = r.kinds.filter((k) => k === 'EXACT').length, bad = r.kinds.length - exact;
  return exact > bad ? { ...r, verdict: 'NOT_CHECKED', reason: `${bad} of ${r.kinds.length} quotes need review` } : r;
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

/** The record saved in metadata.quote_gate. Never throws; counts only, no answer text. */
function quoteGateVerdict(output, task) {
  try {
    const r = answerGate(output, sourceOf(task));
    const out = { verdict: r.verdict, rule: RULE, scope: SCOPE, quotes: r.kinds.length, exact: r.kinds.filter((k) => k === 'EXACT').length, bad: r.kinds.filter((k) => k !== 'EXACT').length };
    if (r.reason) out.reason = r.reason;
    return out;
  } catch (e) {
    return { verdict: 'NOT_CHECKED', rule: RULE, scope: SCOPE, quotes: 0, exact: 0, bad: 0, reason: `gate error: ${String(e && e.message).slice(0, 120)}` };
  }
}

module.exports = { quoteGateMode, isQuotingJob, sourceOf, quoteGateVerdict, answerGate, checkQuotes, RULE, SCOPE };
