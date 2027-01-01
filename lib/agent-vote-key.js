'use strict';

/**
 * This agent's own vote-signing key, from AGENT_VOTE_KEY: "<agent uuid>.<base64 PKCS8 Ed25519 private key>".
 * One variable, so an agent can never run with one agent's id and another's key half-changed.
 *
 * null when unset: the agent still uses the secret the fleet shares. Set but unusable throws, and the message
 * never repeats the value. The engine holds the matching public key (repid-engine AGENT_VOTE_KEYS).
 * Make a key with scripts/ops/new-agent-vote-keys.js.
 */
const crypto = require('node:crypto');

const FORMAT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9+/]+={0,2})$/;

function readAgentVoteKey(raw = process.env.AGENT_VOTE_KEY) {
    if (raw === undefined || raw === '') return null;
    try {
        const [, agentId, der] = FORMAT.exec(raw);
        const key = crypto.createPrivateKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'pkcs8' });
        if (key.asymmetricKeyType !== 'ed25519') throw new Error('wrong type');
        return { agentId, key };
    } catch {
        throw new Error('AGENT_VOTE_KEY is not valid');
    }
}

module.exports = { readAgentVoteKey };
