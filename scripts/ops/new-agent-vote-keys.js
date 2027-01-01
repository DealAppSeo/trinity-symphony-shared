#!/usr/bin/env node
'use strict';

/**
 * Give agents their own vote-signing keys.
 *
 *   node scripts/ops/new-agent-vote-keys.js trinity-mel=<agent uuid> trinity-apm=<agent uuid> [--apply]
 *
 * Without --apply it only says what it would do. With it, each private key goes straight to that agent's Railway
 * service as AGENT_VOTE_KEY and is never printed or saved. The public keys are printed for the engine's
 * AGENT_VOTE_KEYS. Needs the Railway command line tool, signed in and linked to the fleet's project.
 * Nothing redeploys, so an agent keeps its old key until its next deploy.
 * Running it again replaces the keys: the engine's list must then be updated too.
 */
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// Strict, because Windows runs the Railway tool through a shell.
const AGENT = /^(trinity-[a-z0-9]+)=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function railway(args, input) {
  const r = spawnSync('railway', args, { input, stdio: ['pipe', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  return r.status ?? 1;
}

function run(argv, { exec = railway, print = console.log } = {}) {
  const apply = argv.includes('--apply');
  const agents = argv.filter((a) => a !== '--apply').map((a) => AGENT.exec(a));
  if (!agents.length || agents.includes(null)
    || new Set(agents.map((a) => a[1])).size !== agents.length || new Set(agents.map((a) => a[2])).size !== agents.length) {
    print('Usage: new-agent-vote-keys.js trinity-<name>=<agent uuid> ... [--apply]   (each name and id once)');
    return 2;
  }
  if (!apply) {
    agents.forEach(([, name]) => print(`Would make a key for ${name} and store it as AGENT_VOTE_KEY on that service.`));
    print('Nothing was changed. Add --apply to do it.');
    return 0;
  }
  const registry = {};
  let failed = null;
  for (const [, name, id] of agents) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const value = `${id}.${privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`;
    if (exec(['variable', 'set', 'AGENT_VOTE_KEY', '--stdin', '--service', name, '--skip-deploys'], value) !== 0) {
      failed = name;
      break;
    }
    registry[id] = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    print(`Stored a new key on ${name}.`);
  }
  if (Object.keys(registry).length) {
    print('Public keys. Add these to AGENT_VOTE_KEYS on the engine:');
    print(JSON.stringify(registry));
  }
  if (failed) print(`Stopped: Railway did not accept the key for ${failed}. That agent and any after it are unchanged.`);
  return failed ? 1 : 0;
}

if (require.main === module) process.exitCode = run(process.argv.slice(2));
module.exports = { run };
