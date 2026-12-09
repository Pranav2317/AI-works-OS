import { D, run, tx } from './db.ts';
import { uid, nowIso, today, addDays } from './util.ts';
import { resetSearch } from './search.ts';
import { resetCursor } from './events.ts';
import { postMessage, saveDoc, createTask } from './domain.ts';

export const DEMO_BRIEF = `Launch v2 brief (rough notes from Monday's call)

Goal: new checkout + mobile app live for the launch. Target date is fixed.

Product
- Acceptance criteria — checkout edge cases, refunds, 3d
- Mobile onboarding — 3 screens, needs App integration, 2d

Engineering
- Auth service — SSO + session tokens, 2d
- Payments API — after Auth service, 2d
- App integration — wire the app to Payments API, needs Payments API, 2d

Marketing
- Landing page — hero, pricing, FAQ, 6d
- Launch creatives — socials + email, 8d`;

export const DEMO_TRANSCRIPT = `Priya: Quick sync on launch v2. We decided to keep Apple Pay out of v2.
Rahul: Auth is close. I'll finish the session refresh flow by Wednesday.
Meera: I'll draft the pricing FAQ for the landing page.
Priya: Sarthak, can you add load tests for the payments API?
Sarthak: Sure. Also agreed: we'll go with Stripe test mode for the demo.`;

export const DEMO_CHAT = 'heads up — auth service is going to slip, probably 2 more days';

const WIPE = ['orgs', 'users', 'memberships', 'sessions', 'workspaces', 'teams', 'projects', 'tasks', 'task_deps', 'comments', 'messages', 'docs', 'meetings',
  'meeting_items', 'risk_signals', 'health_snapshots', 'proposals', 'events', 'event_consumers', 'notifications', 'search_chunks', 'external_links', 'kv'];

function user(email: string, name: string, color: string) {
  const id = uid();
  run('INSERT INTO users (id, email, name, color) VALUES (?, ?, ?, ?)', id, email, name, color);
  return id;
}

/**
 * Demo data. Acme = the slide's company (Launch project, empty board, brief ready).
 * Globex = a second tenant used to prove isolation.
 */
export function resetDemo() {
  tx(() => {
    for (const t of WIPE) D().exec(`DELETE FROM ${t}`);
    try { D().exec("DELETE FROM sqlite_sequence WHERE name = 'events'"); } catch { /* table may not exist yet */ }
  });
  resetSearch();
  resetCursor();

  const ids: Record<string, string> = {};
  tx(() => {
    // ── Acme ──
    const acme = (ids.acme = uid());
    run('INSERT INTO orgs (id, slug, name, settings, inbound_token) VALUES (?, ?, ?, ?, ?)', acme, 'acme', 'Acme Inc.',
      JSON.stringify({ auto_apply: true, auto_apply_threshold: 0.75, off_track_days: 3 }), 'acme-inbound-' + uid().slice(0, 8));
    const ws = uid();
    run('INSERT INTO workspaces (id, org_id, name) VALUES (?, ?, ?)', ws, acme, 'Acme HQ');
    const team = (name: string, pos: number) => { const id = uid(); run('INSERT INTO teams (id, org_id, workspace_id, name, position) VALUES (?, ?, ?, ?, ?)', id, acme, ws, name, pos); return id; };
    const product = team('Product', 0), eng = team('Engineering', 1), mkt = team('Marketing', 2);

    const people: [string, string, string, string, string | null, string][] = [
      ['alex@acme.test', 'Alex Morgan', '#111318', 'owner', null, 'Head of Product (workspace owner)'],
      ['priya@acme.test', 'Priya Shah', '#7b55e7', 'admin', product, 'Product lead · Launch lead'],
      ['rahul@acme.test', 'Rahul Verma', '#2f63ff', 'member', eng, 'Backend engineer'],
      ['sarthak@acme.test', 'Sarthak Jain', '#137d77', 'member', eng, 'Full-stack engineer'],
      ['meera@acme.test', 'Meera Iyer', '#ef6b3a', 'member', mkt, 'Marketing manager'],
      ['guest@acme.test', 'Gus Guest', '#888888', 'guest', null, 'Contractor (read-only)'],
    ];
    for (const [email, name, color, role, teamId, title] of people) {
      const id = user(email, name, color);
      ids[email] = id;
      run('INSERT INTO memberships (org_id, user_id, role, team_id, title) VALUES (?, ?, ?, ?, ?)', acme, id, role, teamId, title);
    }
    const launch = (ids.launch = uid());
    run('INSERT INTO projects (id, org_id, workspace_id, key, name, target_date, lead_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      launch, acme, ws, 'LCH', 'Launch', addDays(today(), 9), ids['priya@acme.test'], nowIso());

    // ── Globex (second tenant) ──
    const globex = (ids.globex = uid());
    run('INSERT INTO orgs (id, slug, name, settings, inbound_token) VALUES (?, ?, ?, ?, ?)', globex, 'globex', 'Globex Corp', '{}', 'globex-inbound-' + uid().slice(0, 8));
    const gws = uid();
    run('INSERT INTO workspaces (id, org_id, name) VALUES (?, ?, ?)', gws, globex, 'Globex');
    const gteam = uid();
    run('INSERT INTO teams (id, org_id, workspace_id, name, position) VALUES (?, ?, ?, ?, ?)', gteam, globex, gws, 'Engineering', 0);
    ids.globexTeam = gteam;
    const gina = (ids['gina@globex.test'] = user('gina@globex.test', 'Gina Park', '#c6513c'));
    run('INSERT INTO memberships (org_id, user_id, role, team_id, title) VALUES (?, ?, ?, ?, ?)', globex, gina, 'owner', gteam, 'CTO');
    const rollout = (ids.rollout = uid());
    run('INSERT INTO projects (id, org_id, workspace_id, key, name, target_date, lead_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      rollout, globex, gws, 'ROL', 'Rollout', addDays(today(), 14), gina, nowIso());
  });

  const sys = { type: 'system' as const, id: 'seed', name: 'Seed' };
  const as = (email: string) => ({ type: 'user' as const, id: ids[email] });
  saveDoc(ids.acme, ids.launch, null, 'Launch v2 brief', DEMO_BRIEF, as('priya@acme.test'), 'brief');
  postMessage(ids.acme, ids.launch, 'Kicking off Launch v2 planning today. Brief is in Docs.', as('priya@acme.test'));
  postMessage(ids.acme, ids.launch, 'Landing page copy draft is in progress 👍', as('meera@acme.test'));
  createTask(ids.globex, ids.rollout, { title: 'Secret Globex migration', description: 'Only Globex should ever see this.', team_id: ids.globexTeam, assignee_id: ids['gina@globex.test'], estimate_days: 3, start_date: today(), due_date: addDays(today(), 3) }, sys);
  createTask(ids.globex, ids.rollout, { title: 'Globex billing cutover', team_id: ids.globexTeam, estimate_days: 2, start_date: today(), due_date: addDays(today(), 5) }, sys);
  return ids;
}
