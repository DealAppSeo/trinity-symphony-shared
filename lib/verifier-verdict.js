'use strict';

/**
 * The one way a reviewer's reply becomes a verdict: its LAST line is exactly "[VERDICT] verified",
 * "[VERDICT] disputed" or "[VERDICT] timeout" (any letter case), and the reply holds no other marker.
 * A marker that is quoted, formatted, repeated, or inside an unclosed code or <think> block could be
 * the claim's words rather than the reviewer's, so it is not checked. A verdict is the reviewer's
 * opinion; parsing one does not make it true.
 */

const LINE = /^\[VERDICT\] (verified|disputed|timeout)$/i;

/** @returns {{verdict: 'verified'|'disputed'|'timeout'|null, reason: string|null}} never throws */
function parseVerdict(output) {
  const no = (reason) => ({ verdict: null, reason });
  const text = (typeof output === 'string' ? output : '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/<think>/i.test(text)) return no('the reply ends inside a <think> block');
  const lines = text.split(/\r?\n/);
  const m = lines[lines.length - 1].match(LINE);
  if (!m) return no('the reply does not end with a plain verdict line');
  if (text.match(/\[\s*VERDICT\s*\]/gi).length > 1) return no('the reply holds more than one verdict marker');
  for (const fence of ['```', '~~~']) {
    if (lines.filter((l) => l.trimStart().startsWith(fence)).length % 2) return no('the verdict line is inside an unclosed code block');
  }
  return { verdict: m[1].toLowerCase(), reason: null };
}

module.exports = { parseVerdict };
