#!/usr/bin/env node
'use strict';

/**
 * Give agents their own database tokens.
 *
 *   node scripts/ops/new-agent-db-tokens.js trinity-mel trinity-apm [--days 365] [--apply]
 *
 * Needs AGENT_SIGNING_KEY_FILE, the path to an ES256 private key made with
 * `supabase gen signing-key --algorithm ES256` and imported in the Supabase dashboard (Project Settings, JWT
 * Keys), and the Railway command line tool, signed in and linked to the fleet's project. Keep the key file off
 * every server. Without --apply it only says what it would do. With it, each token goes straight to that
 * agent's Railway service as AGENT_DB_TOKEN and is never printed or saved. The SQL that switches the agents on
 * is printed: run it in the Supabase SQL editor before the agents' next deploy. Nothing redeploys by itself.
 * Running it again replaces the tokens. The old ones stop working as soon as the new SQL runs.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

// Strict, because Windows runs the Railway tool through a shell.
const AGENT = /^trinity-[a-z0-9]+$/;

function railway(args, input) {
  const r = spawnSync('railway', args, { input, stdio: ['pipe', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  return r.status ?? 1;
}

/** The signing key, or null if the file is missing or is not a private ES256 key with an id. */
function readKey(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
const usable = (key) => Boolean(key && key.kty === 'EC' && key.crv === 'P-256' && key.d && key.kid);

function sign(claims, jwk) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg: 'ES256', kid: jwk.kid, typ: 'JWT' })}.${part(claims)}`;
  const { kty, crv, x, y, d } = jwk;
  const key = crypto.createPrivateKey({ key: { kty, crv, x, y, d }, format: 'jwk' });
  return `${body}.${crypto.sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

function run(argv, { exec = railway, print = console.log, key = readKey(process.env.AGENT_SIGNING_KEY_FILE), now = Date.now() } = {}) {
  const args = argv.filter((a) => a !== '--apply');
  const at = args.indexOf('--days');
  const days = at === -1 ? 365 : Number(args.splice(at, 2)[1]);
  if (!args.length || !args.every((a) => AGENT.test(a)) || new Set(args).size !== args.length || !Number.isInteger(days) || days < 1 || days > 730) {
    print('Usage: new-agent-db-tokens.js trinity-<name> ... [--days 1-730] [--apply]   (each name once)');
    return 2;
  }
  if (!argv.includes('--apply')) {
    args.forEach((name) => print(`Would make a ${days}-day token for ${name} and store it as AGENT_DB_TOKEN on that service.`));
    print('Nothing was changed. Add --apply to do it.');
    return 0;
  }
  if (!usable(key)) { print('AGENT_SIGNING_KEY_FILE does not point to an ES256 private key with a kid. Nothing was changed.'); return 2; }
  const sql = [];
  let failed = null;
  const iat = Math.floor(now / 1000);
  for (const name of args) {
    const jti = crypto.randomUUID();
    const token = sign({ role: `fleet_${name.replace(/-/g, '_')}`, jti, iat, exp: iat + days * 86_400 }, key);
    if (exec(['variable', 'set', 'AGENT_DB_TOKEN', '--stdin', '--service', name, '--skip-deploys'], token) !== 0) { failed = name; break; }
    sql.push(`UPDATE public.fleet_agents SET credential_id = '${jti}', enabled = true WHERE agent_name = '${name}';`);
    print(`Stored a new token on ${name}.`);
  }
  if (sql.length) {
    print('Run this in the Supabase SQL editor. It holds no secret:');
    sql.forEach((line) => print(line));
  }
  if (failed) print(`Stopped: Railway did not accept the token for ${failed}. That agent and any after it are unchanged.`);
  return failed ? 1 : 0;
}

if (require.main === module) process.exitCode = run(process.argv.slice(2));
module.exports = { run };
