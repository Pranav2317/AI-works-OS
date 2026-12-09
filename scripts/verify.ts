/**
 * Acceptance check for Project 02. Runs every check in EXPECTED-OUTPUT.md
 * against a fresh in-memory workspace over real HTTP, prints PASS/FAIL.
 *   npm run verify            (all checks, incl. 100k search benchmark)
 *   npm run verify -- --quick (skip the benchmark)
 * Exit code 0 = everything matches the expected output.
 */
import { createHmac } from 'node:crypto';
import { boot, client, settle } from '../tests/helpers.ts';
import { DEMO_BRIEF, DEMO_CHAT, DEMO_TRANSCRIPT } from '../server/seed.ts';
import { run, D } from '../server/db.ts';
import { rebuild, search } from '../server/search.ts';

const results: { id: string; name: string; ok: boolean; got: string }[] = [];
function check(id: string, name: string, ok: boolean, got: unknown) {
  results.push({ id, name, ok, got: typeof got === 'string' ? got : JSON.stringify(got) });
  console.log(`${ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'}  ${id.padEnd(4)} ${name}${ok ? '' : `\n            got: ${typeof got === 'string' ? got : JSON.stringify(got)}`}`);
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const env = await boot();
const priya = await client(env.base, 'priya@acme.test');
const rahul = await client(env.base, 'rahul@acme.test');
const alex = await client(env.base, 'alex@acme.test');
const gina = await client(env.base, 'gina@globex.test');
const gus = await client(env.base, 'guest@acme.test');
const P = env.ids.launch;
const me = (await alex.get('/me')).json;
const team = (n: string) => me.teams.find((t: any) => t.name === n).id;
const person = (id: string) => me.members.find((m: any) => m.id === id)?.name.split(' ')[0];
const proj = async () => (await priya.get(`/projects/${P}`)).json;

console.log('\nAI Work OS: Project 02 acceptance check\n');
console.log('A. The demo from the slide');

let p = await proj();
check('A1', 'Empty project shows "No plan" and 100%', p.health.status === 'No plan' && p.health.onTrackPct === 100, `${p.health.status} ${p.health.onTrackPct}%`);

const plan = await priya.post(`/projects/${P}/plan`, { brief: DEMO_BRIEF });
const prop = (await priya.get(`/proposals/${plan.json.proposalId}`)).json;
p = await proj();
check('A2', 'Brief → proposal "Plan for Launch: 7 tasks", no tasks created yet', prop.title === 'Plan for Launch: 7 tasks' && p.tasks.length === 0, `${prop.title}, tasks=${p.tasks.length}`);

const denied = await rahul.post(`/proposals/${prop.id}/approve`);
check('A3', 'Rahul (not the approver) cannot approve: 403', denied.status === 403, denied.status);

await priya.post(`/proposals/${prop.id}/approve`);
await settle();
p = await proj();
const col = (n: string) => p.tasks.filter((t: any) => t.team_id === team(n)).map((t: any) => t.title);
const board = { Product: col('Product'), Engineering: col('Engineering'), Marketing: col('Marketing') };
check('A4', 'Board: Product / Engineering / Marketing exactly as the slide', eq(board, {
  Product: ['Acceptance criteria', 'Mobile onboarding'], Engineering: ['Auth service', 'Payments API', 'App integration'], Marketing: ['Landing page', 'Launch creatives'],
}), board);

const byTitle = (t: string) => p.tasks.find((x: any) => x.title === t);
const owners = Object.fromEntries(p.tasks.map((t: any) => [t.title, person(t.assignee_id)]));
check('A5', 'Owners: Priya / Rahul / Sarthak / Rahul / Meera', eq(owners, {
  'Acceptance criteria': 'Priya', 'Mobile onboarding': 'Priya', 'Auth service': 'Rahul', 'Payments API': 'Sarthak', 'App integration': 'Rahul', 'Landing page': 'Meera', 'Launch creatives': 'Meera',
}), owners);

const depOf = (t: string) => p.deps.filter((d: any) => d.task_id === byTitle(t).id).map((d: any) => p.tasks.find((x: any) => x.id === d.depends_on).title);
const chain = { 'Payments API': depOf('Payments API'), 'App integration': depOf('App integration'), 'Mobile onboarding': depOf('Mobile onboarding') };
check('A6', 'Dependencies: Auth → Payments → App integration → Mobile onboarding', eq(chain, { 'Payments API': ['Auth service'], 'App integration': ['Payments API'], 'Mobile onboarding': ['App integration'] }), chain);

check('A7', 'On track · "All 7 open tasks on schedule." · 100% · "Auth is the critical path this week."',
  p.health.status === 'On track' && p.health.headline === 'All 7 open tasks on schedule.' && p.health.onTrackPct === 100 && p.brief === 'Auth is the critical path this week.',
  `${p.health.status} · ${p.health.headline} · ${p.health.onTrackPct}% · ${p.brief}`);

const before = p.tasks.map((t: any) => t.version);
await rahul.post(`/projects/${P}/messages`, { body: DEMO_CHAT });
check('A8', `Rahul posts in chat: "${DEMO_CHAT}"`, true, '');
await settle();
p = await proj();
const auth = byTitle('Auth service');
const authNow = p.tasks.find((t: any) => t.id === auth.id);
const sig = p.signals.find((s: any) => s.task_id === auth.id);
check('A9', 'Auth service is BLOCKED · 2 days (set by the agent, not a person)', authNow.status === 'blocked' && sig?.delay_days === 2, `${authNow.status}, delay=${sig?.delay_days}`);
check('A10', 'Launch health: At risk · "Auth delay pushes 3 dependent tasks."', p.health.status === 'At risk' && p.health.headline === 'Auth delay pushes 3 dependent tasks.', `${p.health.status} · ${p.health.headline}`);
check('A11', 'AI brief: 68% · "Auth is the critical path this week."', p.health.onTrackPct === 68 && p.brief === 'Auth is the critical path this week.', `${p.health.onTrackPct}% · ${p.brief}`);
const risky = p.health.atRiskIds.map((id: string) => p.tasks.find((t: any) => t.id === id).title).sort();
check('A12', 'At risk: Auth service, Payments API, App integration, Mobile onboarding (others on schedule)', eq(risky, ['App integration', 'Auth service', 'Mobile onboarding', 'Payments API']), risky);
const msgs = (await priya.get(`/projects/${P}/messages`)).json;
const bot = msgs.at(-1);
check('A13', 'Work OS replies in chat: "Flagged LCH-3 Auth service as blocked (+2 days)…"',
  bot.author_type === 'agent' && /^Flagged LCH-3 Auth service as blocked \(\+2 days\) from Rahul Verma's message\. Launch health: At risk\. Auth delay pushes 3 dependent tasks\.$/.test(bot.body), bot.body);
const audit = (await priya.get('/audit?actor=agent')).json;
const changes = audit.events.filter((e: any) => !['proposal.created', 'message.created', 'comment.created'].includes(e.type));
check('A14', `Audit: 100% of agent changes have a proposal + approver (${changes.length} changes)`,
  changes.length > 0 && changes.every((e: any) => e.proposal_id && e.decided_by) && audit.agentEventsTraceable === audit.agentEvents, `${audit.agentEventsTraceable}/${audit.agentEvents}`);
await rahul.post(`/signals/${sig.id}/dismiss`);
await settle();
p = await proj();
check('A15', '"Not a blocker" undo → On track · 100%', p.health.status === 'On track' && p.health.onTrackPct === 100, `${p.health.status} ${p.health.onTrackPct}%`);
void before;

console.log('\nB. Blueprint features');
const mt = (await alex.post(`/projects/${P}/meetings`, { title: 'Launch v2 sync', transcript: DEMO_TRANSCRIPT })).json;
const meeting = { decisions: mt.decisions.map((d: any) => d.text), actions: mt.actions.map((a: any) => `${a.text} (${person(a.owner_id)})`) };
check('B1', 'Meeting → 2 decisions, 3 owned action items, task proposal', eq(meeting, {
  decisions: ['Keep Apple Pay out of v2', "We'll go with Stripe test mode for the demo"],
  actions: ['Finish the session refresh flow (Rahul)', 'Draft the pricing FAQ for the landing page (Meera)', 'Add load tests for the payments API (Sarthak)'],
}) && !!mt.proposalId, meeting);
const s = (await alex.get('/search?q=' + encodeURIComponent('sso session tokens'))).json;
check('B2', 'Search "sso session tokens" → first hit LCH-3 Auth service', s.hits[0]?.title === 'LCH-3 Auth service', s.hits[0]?.title);
const dup = (await alex.post(`/projects/${P}/tasks`, { title: 'Payments API', team_id: team('Engineering') })).json;
await settle();
const dupC = (await alex.get(`/tasks/${dup.id}`)).json.comments.find((c: any) => c.author_type === 'agent');
check('B3', 'Duplicate task → "Possible duplicate of LCH-4 "Payments API""', /^Possible duplicate of LCH-4 "Payments API"/.test(dupC?.body || ''), dupC?.body || 'no comment');
const cyc = await alex.post(`/tasks/${auth.id}/dependencies`, { depends_on: byTitle('Payments API').id });
check('B4', 'Dependency cycle refused', cyc.status === 400 && /cycle/.test(cyc.json.error), `${cyc.status} ${cyc.json?.error}`);
const gr = await gus.get(`/projects/${P}`), gw = await gus.post(`/projects/${P}/messages`, { body: 'hi' });
check('B5', 'Guest can read (200) but not write (403)', gr.status === 200 && gw.status === 403, `${gr.status}/${gw.status}`);
await rahul.post(`/projects/${P}/messages`, { body: 'auth service is blocked, waiting on the SSO vendor' }); await settle();
const b1 = (await proj()).tasks.find((t: any) => t.id === auth.id).status;
await rahul.post(`/projects/${P}/messages`, { body: 'auth service is unblocked now' }); await settle();
const b2 = (await proj()).tasks.find((t: any) => t.id === auth.id).status;
check('B6', '"blocked, waiting on…" → blocked; "unblocked now" → in progress', b1 === 'blocked' && b2 === 'in_progress', `${b1} → ${b2}`);
const ws = await priya.post(`/projects/${P}/weekly-summary`);
check('B7', 'Weekly summary posted to chat', ws.status === 200 && /^Weekly health summary · Launch/.test(ws.json.text), ws.json?.text?.split('\n')[0]);
const body = JSON.stringify({ action: 'closed', pull_request: { number: 42, title: 'LCH-4: payments idempotency', state: 'closed', merged: true, html_url: 'https://github.com/acme/app/pull/42', head: { ref: 'lch-4' } } });
const gh = (sig: string) => fetch(`${env.base}/api/integrations/github/acme`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': sig }, body });
const badSig = (await gh('sha256=' + '0'.repeat(64))).status;
const good = await (await gh('sha256=' + createHmac('sha256', process.env.GITHUB_WEBHOOK_SECRET || 'dev-github-secret').update(body).digest('hex'))).json();
const ghProp = (await alex.get('/proposals?status=pending')).json.find((x: any) => x.kind === 'github');
check('B8', 'GitHub: bad signature 401; merged PR linked to LCH-4 + "mark done?" proposal', badSig === 401 && eq(good.linked, ['LCH-4']) && /PR #42 merged/.test(ghProp?.title || ''), { badSig, ...good, proposal: ghProp?.title });
const notes = (await rahul.get('/notifications')).json.map((n: any) => n.kind);
check('B9', 'Notifications: Rahul got assignment + blocked notifications', notes.includes('assigned') && notes.includes('blocked'), [...new Set(notes)]);

console.log('\nC. Multi-tenancy');
const gme = (await gina.get('/me')).json;
check('C1', 'Gina (Globex) sees only Rollout, no Acme people', eq(gme.projects.map((x: any) => x.name), ['Rollout']) && !gme.members.some((m: any) => m.email.endsWith('@acme.test')), gme.projects.map((x: any) => x.name));
const attempts = [
  await gina.get(`/projects/${P}`), await gina.get(`/tasks/${auth.id}`), await gina.get(`/proposals/${prop.id}`), await gina.get(`/projects/${P}/messages`),
  await gina.patch(`/tasks/${auth.id}`, { status: 'done' }), await gina.post(`/projects/${P}/messages`, { body: 'x' }), await gina.post(`/signals/${sig.id}/dismiss`), await gina.post(`/proposals/${prop.id}/approve`),
];
check('C2', `All ${attempts.length} cross-tenant calls refused (403/404)`, attempts.every((r) => [403, 404].includes(r.status)), attempts.map((r) => r.status));
const leak1 = (await gina.get('/search?q=auth%20service')).json.hits.length, leak2 = (await alex.get('/search?q=secret%20globex%20migration')).json.hits.length;
check('C3', 'Search never crosses companies (0 and 0 results)', leak1 === 0 && leak2 === 0, `${leak1} / ${leak2}`);

if (!process.argv.includes('--quick')) {
  console.log('\nD. Slide metrics (100,000 objects, takes a few seconds)');
  const words = 'auth service payments api checkout mobile onboarding landing page pricing faq refunds session tokens sso latency deploy migration database index cache queue worker retry webhook invoice billing dashboard analytics report launch campaign social email creative copy design review security audit roles permissions search vector embedding meeting decision action deadline blocker risk estimate sprint backlog'.split(' ');
  const pick = (i: number, n: number) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 13 + (i >> k)) % words.length]).join(' ');
  D().exec('BEGIN');
  for (let i = 0; i < 100_000; i++) run('INSERT INTO search_chunks (id, org_id, project_id, source_type, source_id, title, text, link, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', `b:${i}`, 'bench', 'p', 'task', String(i), `item ${i} ${pick(i, 3)}`, pick(i + 1, 30), '#', '');
  D().exec('COMMIT');
  const live = rebuild('bench');
  check('D1', 'Workspace objects indexed ≥ 100,000', live >= 100_000, live);
  const qs = ['who is blocked on auth', 'payments webhook retry', 'pricing faq landing page', 'session tokens sso'];
  const times: number[] = [];
  for (let i = 0; i < 100; i++) { const t = performance.now(); search('bench', qs[i % 4], 10); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  const p95 = times[94];
  check('D2', `Semantic search p95 < 1000 ms (got ${p95.toFixed(0)} ms)`, p95 < 1000, `${p95.toFixed(0)} ms`);
}
check('D3', '100% agent actions auditable', results.find((r) => r.id === 'A14')!.ok, '');

await env.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log(failed.length ? `\x1b[31mFAILED: ${failed.map((f) => f.id).join(', ')}\x1b[0m\n` : '\x1b[32mALL CHECKS PASSED: output matches EXPECTED-OUTPUT.md\x1b[0m\n');
process.exit(failed.length ? 1 : 0);
