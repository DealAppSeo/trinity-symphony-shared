/**
 * TRINITY MCP SERVER (V4 UNIFIED)
 * 
 * Uses shared ConstitutionalAgentV4 core.
 */

require('dotenv').config();

const rawName = process.env.AGENT_NAME;
const agentName = rawName || 'trinity-orch';

// Shared daily spending limit. Before the agent loads, so nothing can hold on to the unwrapped fetch. Off unless SPEND_GUARD=on.
require('./lib/spend-guard').installSpendGuard({ service: 'T12 agents', agent: agentName });
const ConstitutionalAgent = require('./lib/ConstitutionalAgentV4');

console.log(`[BOOT] 🚀 AGENT_NAME: ${agentName} (Source: ${rawName ? 'Environment' : 'Default/Fallback'})`);

const agent = new ConstitutionalAgent({
  name: agentName
});

agent.start();
