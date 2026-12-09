/**
 * Runs the deck's demo end to end against a fresh in-memory workspace and
 * prints what the dashboard shows at each step. No server or browser needed.
 *   npm run demo
 */
process.env.LLM_PROVIDER ||= 'local';
import { openDb, get, all } from '../server/db.ts';
import { registerWorkers } from '../server/workers.ts';
import { settle } from '../server/events.ts';
import { resetDemo, DEMO_BRIEF, DEMO_CHAT } from '../server/seed.ts';
import { planFromBrief, healthFor, recomputeHealth } from '../server/ai/agents.ts';
import { applyProposal } from '../server/proposals.ts';
import { postMessage } from '../server/domain.ts';

openDb(':memory:');
registerWorkers();
const ids = resetDemo();
await settle();
const org = ids.acme, project = ids.launch;

async function show(step: string) {
  await settle();
  const { result, tasks } = healthFor(org, project);
  const brief = (await recomputeHealth(org, project)).snapshot.brief;
  console.log(`\n━━ ${step}`);
  console.log(`  LAUNCH HEALTH        ${result.status}  ·  ${result.headline}`);
  console.log(`  AI BRIEF · ON TRACK  ${result.onTrackPct}%  ·  “${brief}”`);
  for (const team of all('SELECT * FROM teams WHERE org_id = ? ORDER BY position', org)) {
    const list = tasks.filter((t) => t.team_id === team.id).map((t) => {
      const sig = get("SELECT delay_days FROM risk_signals WHERE task_id = ? AND status = 'open'", t.id);
      return `${t.title}${t.status === 'blocked' ? ` [BLOCKED · ${sig?.delay_days ?? 1} days]` : ''}${result.tasks[t.id]?.atRisk ? ' (at risk)' : ''}`;
    });
    console.log(`  ${team.name.padEnd(12)} ${list.join(' | ') || '—'}`);
  }
}

console.log('AI Work OS: deck demo (Project 02)');
await show('0. Empty Launch project');

const priya = ids['priya@acme.test'];
const pid = await planFromBrief(org, project, DEMO_BRIEF, priya);
const p = get('SELECT title, model FROM proposals WHERE id = ?', pid);
console.log(`\n  Plan agent → proposal “${p.title}” (model: ${p.model}), waiting for approval…`);
applyProposal(org, pid, priya);
await show('1. Brief → plan approved by Priya');

const rahul = ids['rahul@acme.test'];
postMessage(org, project, DEMO_CHAT, { type: 'user', id: rahul, name: 'Rahul Verma' });
console.log(`\n  Rahul in chat: “${DEMO_CHAT}”`);
await show('2. No one touched a task');

const bot = all("SELECT body FROM messages WHERE project_id = ? AND author_type = 'agent'", project).map((m) => m.body);
console.log(`\n  Work OS in chat: ${bot.at(-1)}`);
const agentOps = all("SELECT type, proposal_id, decided_by, on_behalf_of FROM events WHERE org_id = ? AND actor_type = 'agent' AND proposal_id IS NOT NULL", org);
console.log(`\n  Audit: ${agentOps.length} agent operations, all linked to a proposal: ${agentOps.every((e) => e.proposal_id) ? 'yes' : 'NO'}`);
const nameOf = (id: string) => get('SELECT name FROM users WHERE id = ?', id)?.name ?? id;
console.log(`         decided by: ${[...new Set(agentOps.map((e) => e.decided_by))].map(nameOf).join(', ')}`);
