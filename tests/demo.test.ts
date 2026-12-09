import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { boot, client, settle } from './helpers.ts';
import { DEMO_BRIEF, DEMO_CHAT, DEMO_TRANSCRIPT } from '../server/seed.ts';
import { classifyLocal } from '../server/ai/local.ts';

let env: Awaited<ReturnType<typeof boot>>;
const teamIds: Record<string, string> = {};
before(async () => {
  env = await boot();
  const me = (await (await client(env.base, 'alex@acme.test')).get('/me')).json;
  for (const t of me.teams) teamIds[t.name] = t.id;
});
after(async () => { await env.close(); });

test('the deck demo, end to end over HTTP', async () => {
  const priya = await client(env.base, 'priya@acme.test');
  const rahul = await client(env.base, 'rahul@acme.test');
  const pid = env.ids.launch;

  // 1. Messy brief → plan proposal (nothing created yet)
  const plan = await priya.post(`/projects/${pid}/plan`, { brief: DEMO_BRIEF });
  assert.equal(plan.status, 200);
  assert.equal((await priya.get(`/projects/${pid}`)).json.tasks.length, 0);
  const prop = (await priya.get(`/proposals/${plan.json.proposalId}`)).json;
  assert.equal(prop.ops.length, 7);

  // A plain member who is not the approver cannot approve it.
  assert.equal((await rahul.post(`/proposals/${prop.id}/approve`)).status, 403);

  // 2. Priya (project lead) approves → board appears, On track.
  assert.equal((await priya.post(`/proposals/${prop.id}/approve`)).status, 200);
  await settle();
  let p = (await priya.get(`/projects/${pid}`)).json;
  const titles = (team: string) => p.tasks.filter((t: any) => t.team_id === teamIds[team]).map((t: any) => t.title);
  assert.deepEqual(titles('Product'), ['Acceptance criteria', 'Mobile onboarding']);
  assert.deepEqual(titles('Engineering'), ['Auth service', 'Payments API', 'App integration']);
  assert.deepEqual(titles('Marketing'), ['Landing page', 'Launch creatives']);
  assert.equal(p.health.status, 'On track');
  assert.equal(p.brief, 'Auth is the critical path this week.');

  // 3. Rahul says it in chat. Nobody touches a task.
  await rahul.post(`/projects/${pid}/messages`, { body: DEMO_CHAT });
  await settle();
  p = (await priya.get(`/projects/${pid}`)).json;
  const auth = p.tasks.find((t: any) => t.title === 'Auth service');
  assert.equal(auth.status, 'blocked');
  assert.equal(p.signals.find((s: any) => s.task_id === auth.id).delay_days, 2);
  assert.equal(p.health.status, 'At risk');
  assert.equal(p.health.headline, 'Auth delay pushes 3 dependent tasks.');
  assert.equal(p.health.onTrackPct, 68);
  assert.equal(p.brief, 'Auth is the critical path this week.');

  const msgs = (await priya.get(`/projects/${pid}/messages`)).json;
  assert.match(msgs.at(-1).body, /Flagged LCH-\d Auth service as blocked \(\+2 days\) from Rahul Verma's message/);

  // 4. Audit: every agent change is linked to a proposal with a decider.
  const audit = (await priya.get('/audit?actor=agent')).json;
  const changes = audit.events.filter((e: any) => !['proposal.created', 'message.created', 'comment.created'].includes(e.type));
  assert.ok(changes.length >= 10);
  assert.ok(changes.every((e: any) => e.proposal_id && e.decided_by));
  assert.equal(audit.agentEventsTraceable, audit.agentEvents);

  // 5. "Not a blocker" undoes it.
  const sig = p.signals[0];
  assert.equal((await rahul.post(`/signals/${sig.id}/dismiss`)).status, 200);
  await settle();
  p = (await priya.get(`/projects/${pid}`)).json;
  assert.equal(p.health.status, 'On track');
  assert.equal(p.health.onTrackPct, 100);

  // 6. "unblocked" message resolves a real block.
  await rahul.post(`/projects/${pid}/messages`, { body: 'auth service is blocked, waiting on the SSO vendor' });
  await settle();
  assert.equal((await priya.get(`/projects/${pid}`)).json.tasks.find((t: any) => t.id === auth.id).status, 'blocked');
  await rahul.post(`/projects/${pid}/messages`, { body: 'auth service is unblocked now' });
  await settle();
  assert.equal((await priya.get(`/projects/${pid}`)).json.tasks.find((t: any) => t.id === auth.id).status, 'in_progress');
});


test('meeting transcript → decisions + action-item proposal', async () => {
  const alex = await client(env.base, 'alex@acme.test');
  const r = await alex.post(`/projects/${env.ids.launch}/meetings`, { title: 'Sync', transcript: DEMO_TRANSCRIPT });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.decisions.map((d: any) => d.text), ['Keep Apple Pay out of v2', "We'll go with Stripe test mode for the demo"]);
  assert.deepEqual(r.json.actions.map((a: any) => a.text), ['Finish the session refresh flow', 'Draft the pricing FAQ for the landing page', 'Add load tests for the payments API']);
  assert.ok(r.json.proposalId);
});

test('search finds tasks, chat and docs', async () => {
  const alex = await client(env.base, 'alex@acme.test');
  const r = (await alex.get('/search?q=' + encodeURIComponent('sso session tokens'))).json;
  assert.ok(r.hits.some((h: any) => h.source_type === 'task' && /Auth service/.test(h.title)));
  assert.ok(r.ms < 1000);
});

test('duplicate work detection comments on near-identical tasks', async () => {
  const alex = await client(env.base, 'alex@acme.test');
  const me = (await alex.get('/me')).json;
  const eng = me.teams.find((t: any) => t.name === 'Engineering').id;
  const t = (await alex.post(`/projects/${env.ids.launch}/tasks`, { title: 'Payments API', description: 'payments api', team_id: eng })).json;
  await settle();
  const d = (await alex.get(`/tasks/${t.id}`)).json;
  assert.ok(d.comments.some((c: any) => c.author_type === 'agent' && /Possible duplicate of LCH-\d "Payments API"/.test(c.body)));
});

test('dependency cycles are rejected', async () => {
  const alex = await client(env.base, 'alex@acme.test');
  const p = (await alex.get(`/projects/${env.ids.launch}`)).json;
  const pay = p.tasks.find((t: any) => t.title === 'Payments API');
  const auth = p.tasks.find((t: any) => t.title === 'Auth service');
  const r = await alex.post(`/tasks/${auth.id}/dependencies`, { depends_on: pay.id });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /cycle/);
});

test('guests are read-only', async () => {
  const gus = await client(env.base, 'guest@acme.test');
  assert.equal((await gus.get(`/projects/${env.ids.launch}`)).status, 200);
  assert.equal((await gus.post(`/projects/${env.ids.launch}/messages`, { body: 'hi' })).status, 403);
});

test('GitHub webhook: signature checked, PR linked to task, merge proposes done', async () => {
  const body = JSON.stringify({ action: 'closed', pull_request: { number: 42, title: 'LCH-4: payments idempotency', state: 'closed', merged: true, html_url: 'https://github.com/acme/app/pull/42', head: { ref: 'lch-4-payments' } } });
  const send = (sig: string) => fetch(`${env.base}/api/integrations/github/acme`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': sig }, body });
  assert.equal((await send('sha256=' + '0'.repeat(64))).status, 401);
  const ok = await send('sha256=' + createHmac('sha256', 'dev-github-secret').update(body).digest('hex'));
  assert.deepEqual((await ok.json()).linked, ['LCH-4']);
  const alex = await client(env.base, 'alex@acme.test');
  const props = (await alex.get('/proposals?status=pending')).json;
  assert.ok(props.some((p: any) => p.kind === 'github' && /PR #42 merged/.test(p.title)));
});

test('local classifier: negation, ambiguity, unknown task', () => {
  const tasks = [{ id: 'a', key: 'LCH-1', title: 'Auth service' }, { id: 'b', key: 'LCH-2', title: 'Payments API' }];
  assert.equal(classifyLocal("auth service won't slip, we're fine", tasks).kind, 'none');
  assert.equal(classifyLocal('the database is down', tasks).task_id, null);
  const c = classifyLocal('LCH-2 is going to be 3 days late', tasks);
  assert.equal(c.task_id, 'b'); assert.equal(c.delay_days, 3); assert.ok(c.confidence >= 0.75);
  assert.equal(classifyLocal('payments slipping a week', tasks).delay_days, 7);
});
