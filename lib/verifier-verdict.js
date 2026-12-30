'use strict';

/**
 * The one way a reviewer's reply becomes a verdict: the LAST line is "[VERDICT] verified|disputed|timeout"
 * and nothing else, and no other line gives a different verdict. Anything else is not checked. The parser
 * used to take the first marker anywhere, so a marker quoted from the claim beat the reviewer's own.
 */

const LINE = /^[\s*_`>#-]*\[VERDICT\][\s*_`:]*(verified|disputed|timeout)[\s*_`.]*$/i;
const MARKER = /\[VERDICT\][\s*_`:]*([a-z]+)?/gi;

/** @returns {{verdict: 'verified'|'disputed'|'timeout'|null, reason: string|null}} never throws */
function parseVerdict(output) {
  const text = (typeof output === 'string' ? output : '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const last = text.split('\n').pop() || '';
  const m = last.match(LINE);
  if (!m) return { verdict: null, reason: 'the reply does not end with a verdict line' };
  const verdict = m[1].toLowerCase();
  const named = [...text.matchAll(MARKER)].map((x) => (x[1] || '').toLowerCase());
  if (named.some((v) => v !== verdict)) return { verdict: null, reason: 'the reply holds conflicting verdict markers' };
  return { verdict, reason: null };
}

module.exports = { parseVerdict };
