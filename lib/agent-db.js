'use strict';

/**
 * This agent's own database identity (repid-engine migrations/2027-01-01_fleet_agent_logins_DRAFT.sql).
 *
 * Off unless AGENT_DB_TOKEN is set. Then nothing in this process uses the owner's database login or the
 * service key: reads go to the database API with this agent's token, and each write becomes a call to one
 * fleet_* function. The database, not this file, decides what the agent may do. A write with no matching
 * function is refused here, never sent another way.
 *
 *   AGENT_DB_TOKEN    signed token naming this agent's role
 *   AGENT_DB_APIKEY   the project's publishable key, which the API gateway asks for
 *   SUPABASE_URL
 *
 * from() copies the small part of supabase-js that the agent code uses for writes, so its call sites stay as
 * they are in both modes.
 */
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

const enabled = () => Boolean(process.env.AGENT_DB_TOKEN);

let cached = null;
function get() {
  const token = process.env.AGENT_DB_TOKEN;
  if (!cached || cached.token !== token) cached = { token, db: open() };
  return cached.db;
}

/** The role a token names. Read for the boot check only; the database is what verifies the token. */
function claims(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) || {}; } catch { return {}; }
}

/** Throws unless the token is this agent's. Never repeats the token. */
function assertOwnToken(agentName) {
  const { role, jti, exp } = claims(process.env.AGENT_DB_TOKEN);
  const want = `fleet_${agentName.replace(/-/g, '_')}`;
  if (role !== want || !jti) throw new Error(`[agent-db] AGENT_DB_TOKEN is not ${agentName}'s token (fail closed; no fallback to the shared login).`);
  if (exp && exp * 1000 <= Date.now()) throw new Error(`[agent-db] ${agentName}'s AGENT_DB_TOKEN has expired (fail closed; no fallback to the shared login).`);
}

/** What the boot log says: how long the token lasts, and any shared credential still in reach. */
function bootLines(agentName) {
  const { exp } = claims(process.env.AGENT_DB_TOKEN);
  const days = exp ? Math.floor((exp * 1000 - Date.now()) / 86_400_000) : null;
  const shared = ['DATABASE_URL', 'SUPABASE_DB_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_KEY'].filter((k) => process.env[k]);
  return [
    `[agent-db] ${agentName} uses its own database identity${days === null ? '' : `; its token lasts ${days} more days`}.`,
    ...(shared.length ? [`[agent-db] WARNING: ${agentName} still holds shared credentials it no longer uses: ${shared.join(', ')}. Remove them, or anyone who takes over this agent can still use them.`] : []),
  ];
}

function open() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const apikey = process.env.AGENT_DB_APIKEY;
  if (!url || !apikey) throw new Error('[agent-db] AGENT_DB_TOKEN needs SUPABASE_URL and AGENT_DB_APIKEY (fail closed; no fallback to the shared login).');
  const token = process.env.AGENT_DB_TOKEN;
  const api = createClient(url, apikey, { accessToken: async () => token, realtime: { transport: WebSocket } });
  const refuse = (what) => ({ data: null, error: { code: '42501', message: `[agent-db] ${what} is not something an agent may do with its own identity` } });

  const report = (kind) => async ({ values }) => api.rpc('fleet_report', { p_kind: kind, p: values });
  const created = (fn) => async ({ values }) => {
    const { data, error } = await api.rpc(fn, { p: values });
    return { data: error ? null : [{ id: data }], error };
  };
  const WRITES = {
    'trinity_tasks.insert': created('fleet_create_task'),
    'trinity_artifacts.insert': created('fleet_save_artifact'),
    'trinity_agent_logs.insert': report('log'),
    'trinity_hitl_requests.insert': report('ask_person'),
    'escalation_log.insert': report('escalate'),
    async 'trinity_tasks.update'({ values, where }) {
      const { id, status = null, claimed_by: _mine, is_evergreen: repeating, last_spawned_at: last, ...other } = where;
      // claimed_by is not sent: the database only ever changes a task the caller holds.
      if (id === undefined || Object.keys(other).length) return refuse('that task update');
      const { data, error } = repeating
        ? await api.rpc('fleet_take_repeat_slot', { p_id: id, p_last: last ?? null })
        : await api.rpc('fleet_update_task', { p_id: id, p_patch: values, p_if_status: status });
      return { data: error ? null : data ? [{ id }] : [], error };
    },
  };

  function write(table, verb, values) {
    const req = { values, where: {} };
    let rows = false; let shape = null;
    const run = async () => {
      const handler = Array.isArray(values) ? null : WRITES[`${table}.${verb}`];
      const out = handler ? await handler(req) : refuse(`${verb} on ${table}`);
      if (out.error) console.error(`[agent-db] ${verb} ${table} refused: ${out.error.message}`);
      else if (verb === 'update' && out.data.length === 0) console.warn(`[agent-db] ${verb} ${table} ${req.where.id}: not held by this agent, nothing changed`);
      if (out.error || !rows) return { data: null, error: out.error };
      if (!shape) return out;
      const row = out.data[0] ?? null;
      return !row && shape === 'single' ? { data: null, error: { code: 'PGRST116', message: 'no rows' } } : { data: row, error: null };
    };
    const q = {
      eq: (k, v) => { req.where[k] = v; return q; },
      is: (k, v) => { req.where[k] = v; return q; },
      select: () => { rows = true; return q; },
      single: () => { shape = 'single'; return q; },
      maybeSingle: () => { shape = 'maybe'; return q; },
      then: (ok, bad) => run().then(ok, bad),
    };
    return q;
  }

  const client = {
    from: (table) => ({
      select: (...a) => api.from(table).select(...a),
      insert: (v) => write(table, 'insert', v), update: (v) => write(table, 'update', v),
      upsert: (v) => write(table, 'upsert', v), delete: () => write(table, 'delete', {}),
    }),
  };

  const call = (fn, args) => api.rpc(fn, args);
  // The direct SQL statements, by label. The SQL itself is never sent.
  const STATEMENTS = {
    pgPing: () => api.from('trinity_system_config').select('id').eq('id', 1),
    'emergency-halt-read': () => api.from('trinity_system_config').select('emergency_halt').eq('id', 1),
    'agent-controls-read': ([name]) => api.from('agent_controls').select('enabled').eq('agent_name', name),
    'getNextTask(atomic-claim)': ([, , , skip, types, max]) => call('fleet_claim_task', { p_skip: skip, p_types: types, p_max_claims: max }),
    'idle-reasons': ([, , skip, types, max]) => call('fleet_idle_reasons', { p_skip: skip, p_types: types, p_max_claims: max }),
    'claimTask(confirm)': ([id, name]) => api.from('trinity_tasks').select('id').eq('id', id).eq('claimed_by', name).eq('status', 'doing'),
    'runStaleTaskReaper(release)': ([id]) => call('fleet_release_stale_task', { p_id: id }),
    'peer-verify-panel-read': ([id]) => call('fleet_open_review', { p_queue_id: id, p_lease_minutes: 30 }),
    'peer-verify-claim': ([id, minutes]) => call('fleet_open_review', { p_queue_id: id, p_lease_minutes: minutes }),
    'heartbeat:registry_config_on_change': ([, prompt, source, suggested, status, suggestedBy, proof, meta]) => call('fleet_save_settings', {
      p_system_prompt: prompt, p_directive_source: source, p_suggested_prompt: suggested, p_suggestion_status: status,
      p_suggestion_source: suggestedBy, p_repid_proof: proof, p_dbt_metadata: meta === null ? null : JSON.parse(meta) }),
    'tool_call_log.insert': ([, tool, input, hash, repid, confidence, tier, hitl, decision]) => call('fleet_log_tool_call', {
      p_tool: tool, p_input: asJson(input), p_output_hash: hash, p_repid: repid, p_confidence: confidence,
      p_autonomy_tier: tier, p_hitl_required: hitl, p_hitl_decision: decision }),
  };

  async function rowsOf(label, request, timeoutMs = 10_000) {
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`[agent-db] timeout after ${timeoutMs}ms: ${label}`)), timeoutMs); });
    try {
      const { data, error } = await Promise.race([request, late]);
      if (error) throw Object.assign(new Error(`[agent-db] ${label}: ${error.message}`), { code: error.code });
      return data ?? [];
    } finally { clearTimeout(timer); }
  }

  return {
    client,
    async query(params, { label, timeoutMs } = {}) {
      const statement = Object.hasOwn(STATEMENTS, label) ? STATEMENTS[label] : null;
      if (!statement) throw new Error(`[agent-db] no function for "${label}"; an agent with its own identity sends no SQL`);
      return rowsOf(label, statement(params), timeoutMs);
    },
    heartbeat: (args, timeoutMs) => rowsOf('heartbeat', call('fleet_heartbeat', args), timeoutMs),
  };
}

/** tool_input arrives as text that may have been cut short; a cut one is kept as text. */
function asJson(text) {
  try { return JSON.parse(text); } catch { return { truncated: text }; }
}

module.exports = { enabled, get, assertOwnToken, bootLines };
