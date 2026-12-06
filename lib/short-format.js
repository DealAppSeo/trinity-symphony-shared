'use strict';
/**
 * A conductor task that asks for a short reply is judged on that reply's SHAPE, not on its length.
 *
 * WHY THIS EXISTS (2026-12-04, E:\dev\reports\2026-12-04\T12_OPEN_MODEL_PLAN.md). The substance gate's 200-character
 * floor (HAL_MIN_SUBSTANCE_CHARS) rejected correct short replies: 441 of 620 shadow_rejects in 7 days were
 * output_too_short, and 173 of the 210 too-short conductor checks held a valid "VERDICT: PASS" or "VERDICT: FAIL"
 * line (median 125 characters). The conductor's A/B planner is asked for ONE JSON object (a 67-character reply is
 * a whole answer). So the reject rate measured the gate, not the model. Known-answer tasks already work this way
 * (decision_json_v1, ConstitutionalAgentV4.validateSubstance).
 *
 * The shape is declared by the task, never guessed from the reply: only rows the conductor wrote
 * (metadata.conductor === true, E:\dev\ops\loop\conductor-loop.mjs) and only these two kinds:
 *   metadata.check_of set -> verdict_line_v1: the reply has a line "VERDICT: PASS" or "VERDICT: FAIL"
 *   metadata.ab set       -> json_object_v1:  the reply holds one parseable JSON object
 * Every other task is judged exactly as before.
 *
 * SUBSTANCE_SHORT_FORMAT (default off): only the value "on" turns it on; anything else is byte-for-byte the old
 * behaviour. Pure: no I/O.
 */

const asObject = (m) => {
  if (m && typeof m === 'object') return m;
  if (typeof m !== 'string') return {};
  try { const o = JSON.parse(m); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
};

const shortFormatOn = (env = process.env) => String(env.SUBSTANCE_SHORT_FORMAT || '').trim().toLowerCase() === 'on';

/** The short reply shape this task declares, or null (flag off, not a conductor task, or another kind). */
function shortFormatOf(task, env = process.env) {
  if (!shortFormatOn(env) || !task) return null;
  const m = asObject(task.metadata);
  if (m.conductor !== true) return null;
  if (m.check_of !== undefined && m.check_of !== null) return 'verdict_line_v1';
  if (m.ab) return 'json_object_v1';
  return null;
}

/** { ok, format, reason? } for a reply in a declared short shape. */
function checkShortFormat(format, output) {
  const text = String(output || '');
  if (format === 'verdict_line_v1') {
    return /VERDICT:\s*(PASS|FAIL)\b/i.test(text)
      ? { ok: true, format }
      : { ok: false, format, reason: 'answer_format_invalid: no VERDICT line' };
  }
  if (format === 'json_object_v1') {
    const m = text.match(/\{[\s\S]*\}/);
    let o = null;
    try { o = m ? JSON.parse(m[0]) : null; } catch { o = null; }
    return o && typeof o === 'object' && !Array.isArray(o)
      ? { ok: true, format }
      : { ok: false, format, reason: 'answer_format_invalid: no JSON object' };
  }
  return { ok: false, format, reason: `answer_format_invalid: unknown format ${format}` };
}

const FORMATS = ['verdict_line_v1', 'json_object_v1'];

module.exports = { shortFormatOf, checkShortFormat, shortFormatOn, FORMATS };
