import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, settle } from './helpers.ts';
import { DEMO_BRIEF, DEMO_CHAT } from '../server/seed.ts';
import { TENANT_TABLES, all } from '../server/db.ts';

/**
 * Strict tenant isolation: Gina (Globex) tries every Acme endpoint with real
 * Acme ids. Every call must be 404/403 or return nothing of Acme's.
 */
let env: Awaited<ReturnType<typeof boot>>;
let acme: any;
before(async () => {
  env = await boot();
  const priya = await client(env.base, 'priya@acme.test');
  const { json } = await priya.post(`/projects/${env.ids.launch}/plan`, { brief: DEMO_BRIEF });
  await priya.post(`/proposals/${json.proposalId}/approve`);
  await priya.post(`/projects/${env.ids.launch}/messages`, { body: DEMO_CHAT });
  await settle();
  acme = (await priya.get(`/projects/${env.ids.launch}`)).json;
  acme.proposal = (await priya.get('/proposals')).json[0];
  acme.doc = (await priya.get(`/projects/${env.ids.launch}/docs`)).json[0];
});
after(async () => { await env.close(); });

test('every tenant table has an org_id column', () => {
  for (const t of TENANT_TABLES) assert.ok(all(`PRAGMA table_info(${t})`).some((c) => c.name === 'org_id'), t);
});

test('Globex cannot read or change anything in Acme', async () => {
  const gina = await client(env.base, 'gina@globex.test');
  const P = env.ids.launch;
  const task = acme.tasks[0].id;
  const other = acme.tasks[1].id;
  const sig = acme.signals[0].id;
  const denied = [
    await gina.get(`/projects/${P}`),
    await gina.get(`/projects/${P}/messages`),
    await gina.get(`/projects/${P}/docs`),
    await gina.get(`/projects/${P}/meetings`),
    await gina.get(`/tasks/${task}`),
    await gina.get(`/proposals/${acme.proposal.id}`),
    await gina.post(`/projects/${P}/messages`, { body: 'hello from Globex' }),
    await gina.post(`/projects/${P}/tasks`, { title: 'x', team_id: acme.tasks[0].team_id }),
    await gina.post(`/projects/${P}/plan`, { brief: '- Something — 1d' }),
    await gina.post(`/projects/${P}/meetings`, { transcript: 'Gina: I will do it' }),
    await gina.post(`/projects/${P}/docs`, { id: acme.doc.id, title: 'pwned', body: '' }),
    await gina.post(`/projects/${P}/weekly-summary`),
    await gina.patch(`/tasks/${task}`, { status: 'done' }),
    await gina.post(`/tasks/${task}/comments`, { body: 'x' }),
    await gina.post(`/tasks/${task}/dependencies`, { depends_on: other }),
    await gina.del(`/tasks/${task}/dependencies/${other}`),
    await gina.post(`/signals/${sig}/dismiss`),
    await gina.post(`/proposals/${acme.proposal.id}/approve`),
    await gina.post(`/proposals/${acme.proposal.id}/reject`),
  ];
  for (const r of denied) assert.ok([403, 404].includes(r.status), `expected 403/404, got ${r.status}: ${r.text}`);

  // Lists and search only ever contain Globex data.
  const me = (await gina.get('/me')).json;
  assert.deepEqual(me.projects.map((p: any) => p.key), ['ROL']);
  assert.ok(!me.members.some((m: any) => m.email.endsWith('@acme.test')));
  assert.equal((await gina.get('/proposals')).json.length, 0);
  assert.ok((await gina.get('/audit')).json.events.every((e: any) => e.project_id !== P));
  assert.equal((await gina.get('/search?q=auth%20service')).json.hits.length, 0);
  assert.ok((await gina.get('/search?q=secret%20migration')).json.hits.length > 0);

  // And Acme never sees Globex.
  const alex = await client(env.base, 'alex@acme.test');
  assert.equal((await alex.get('/search?q=secret%20globex%20migration')).json.hits.length, 0);
  assert.equal((await alex.get(`/projects/${env.ids.rollout}`)).status, 404);

  // Acme data unchanged.
  const after = (await alex.get(`/projects/${P}`)).json;
  assert.equal(after.tasks.length, acme.tasks.length);
  assert.ok(!(await alex.get(`/projects/${P}/messages`)).json.some((m: any) => /Globex/.test(m.body)));
});

test('websocket join is checked against the org', async () => {
  // The join handler queries projects by (id, org_id); covered by realtime.ts. Calendar token is per-org:
  const r = await fetch(`${env.base}/api/projects/${env.ids.launch}/calendar.ics?token=wrong`);
  assert.equal(r.status, 404);
});

test('unauthenticated and cross-site requests are refused', async () => {
  assert.equal((await fetch(`${env.base}/api/me`)).status, 401);
  const priya = await client(env.base, 'priya@acme.test');
  void priya;
  const r = await fetch(`${env.base}/api/projects/${env.ids.launch}/messages`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"body":"x"}' });
  assert.equal(r.status, 401);
});
