import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { all, get, run, scoped } from './db.ts';
import { HttpError, bad, notFound, json, today, nowIso } from './util.ts';
import { sessionFromCookie, createSession, cookieFor, clearCookie, must, can, devUsers, type Ctx } from './auth.ts';
import * as dom from './domain.ts';
import { loadProposal, applyProposal, rejectProposal, createProposal } from './proposals.ts';
import { planFromBrief, extractMeeting, weeklySummary, healthFor, recomputeHealth, aiInfo } from './ai/agents.ts';
import { search } from './search.ts';
import { settle, emit } from './events.ts';
import { resetDemo, DEMO_BRIEF, DEMO_TRANSCRIPT, DEMO_CHAT } from './seed.ts';
import type { Actor } from './events.ts';

type Req = { method: string; path: string; query: URLSearchParams; params: string[]; body: any; raw: string; headers: IncomingMessage['headers']; ctx: Ctx | null };
type Res = { status?: number; body?: any; headers?: Record<string, string>; text?: string; type?: string };
const R = (x: Res) => ({ __res: true, ...x });
type Handler = (r: Req) => Res | any | Promise<Res | any>;

const routes: { method: string; re: RegExp; auth: boolean; h: Handler }[] = [];
const route = (method: string, path: string, h: Handler, auth = true) =>
  routes.push({ method, re: new RegExp('^' + path.replace(/:[a-z]+/gi, '([^/]+)') + '$'), auth, h });

const me = (r: Req) => r.ctx!;
const actor = (r: Req): Actor => ({ type: 'user', id: me(r).user.id, name: me(r).user.name });
const P = (r: Req, i = 0) => r.params[i];

// ───────────────────────── Auth ─────────────────────────
const devLogin = () => process.env.DEV_LOGIN !== 'false';
route('GET', '/api/config', () => ({ devLogin: devLogin(), github: !!process.env.GITHUB_CLIENT_ID, ai: aiInfo() }), false);
route('GET', '/api/dev-users', () => (devLogin() ? devUsers() : []), false);
route('POST', '/api/login', (r) => {
  if (!devLogin()) throw new HttpError(403, 'Demo sign-in is disabled');
  const u = get('SELECT id FROM users WHERE email = ?', String(r.body?.email || '').toLowerCase());
  const sid = u && createSession(u.id);
  if (!sid) throw new HttpError(401, 'Unknown user');
  return R({ body: { ok: true }, headers: { 'set-cookie': cookieFor(sid) } });
}, false);
route('POST', '/api/logout', (r) => {
  if (r.ctx) run('DELETE FROM sessions WHERE id = ?', r.ctx.sid);
  return R({ body: { ok: true }, headers: { 'set-cookie': clearCookie } });
}, false);

// GitHub OAuth sign-in (optional; needs GITHUB_CLIENT_ID/SECRET). Matches users by verified email.
route('GET', '/auth/github', () => {
  if (!process.env.GITHUB_CLIENT_ID) throw notFound();
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', process.env.GITHUB_CLIENT_ID);
  u.searchParams.set('scope', 'read:user user:email');
  return R({ status: 302, headers: { location: u.toString() } });
}, false);
route('GET', '/auth/github/callback', async (r) => {
  const tok: any = await (await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code: r.query.get('code') }),
  })).json();
  if (!tok.access_token) throw new HttpError(401, 'GitHub sign-in failed');
  const emails: any[] = await (await fetch('https://api.github.com/user/emails', { headers: { authorization: `Bearer ${tok.access_token}`, 'user-agent': 'ai-work-os' } })).json();
  const verified = emails.filter((e) => e.verified).map((e) => String(e.email).toLowerCase());
  const u = verified.map((e) => get('SELECT id FROM users WHERE email = ?', e)).find(Boolean);
  if (!u) throw new HttpError(403, 'No workspace member with that GitHub email');
  return R({ status: 302, headers: { location: '/', 'set-cookie': cookieFor(createSession(u.id)!) } });
}, false);

// ───────────────────────── Workspace ─────────────────────────
route('GET', '/api/me', (r) => {
  const c = me(r);
  const org = get('SELECT id, slug, name, settings, inbound_token FROM orgs WHERE id = ?', c.orgId);
  return {
    user: c.user, role: c.role, org: { id: org.id, slug: org.slug, name: org.name, settings: json(org.settings, {}), inbound_token: can(c, 'admin') ? org.inbound_token : undefined },
    projects: all('SELECT id, key, name, target_date FROM projects WHERE org_id = ? ORDER BY created_at', c.orgId),
    members: all('SELECT u.id, u.name, u.email, u.color, m.role, m.team_id, m.title FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.name', c.orgId),
    teams: all('SELECT id, name FROM teams WHERE org_id = ? ORDER BY position', c.orgId),
    pendingProposals: get("SELECT COUNT(*) AS n FROM proposals WHERE org_id = ? AND status = 'pending'", c.orgId).n,
    unread: get('SELECT COUNT(*) AS n FROM notifications WHERE org_id = ? AND user_id = ? AND read_at IS NULL', c.orgId, c.user.id).n,
    ai: aiInfo(), demo: { brief: DEMO_BRIEF, transcript: DEMO_TRANSCRIPT, chat: DEMO_CHAT },
  };
});

route('GET', '/api/projects/:id', async (r) => {
  const c = me(r);
  const project = scoped('projects', P(r), c.orgId);
  const { result } = healthFor(c.orgId, project.id);
  let snap = get('SELECT * FROM health_snapshots WHERE org_id = ? AND project_id = ? ORDER BY computed_at DESC, rowid DESC LIMIT 1', c.orgId, project.id);
  if (!snap) snap = (await recomputeHealth(c.orgId, project.id)).snapshot;
  return {
    project,
    tasks: dom.projectTasks(c.orgId, project.id),
    deps: dom.projectDeps(c.orgId, project.id),
    signals: dom.openSignals(c.orgId, project.id),
    links: all('SELECT l.* FROM external_links l JOIN tasks t ON t.id = l.task_id WHERE l.org_id = ? AND t.project_id = ?', c.orgId, project.id),
    health: result, brief: snap?.brief ?? result.brief, briefSource: snap?.brief_source ?? 'template',
    proposals: all("SELECT id, kind, title, status, approver_id, created_at FROM proposals WHERE org_id = ? AND project_id = ? AND status = 'pending' ORDER BY created_at DESC", c.orgId, project.id),
    today: today(),
  };
});
route('PATCH', '/api/projects/:id', (r) => {
  must(me(r), 'admin');
  const p = scoped('projects', P(r), me(r).orgId);
  if (r.body.target_date) {
    run('UPDATE projects SET target_date = ? WHERE id = ?', r.body.target_date, p.id);
    emit(p.org_id, p.id, 'project.updated', 'project', p.id, actor(r), { target_date: r.body.target_date });
  }
  return { ok: true };
});

// Tasks
route('POST', '/api/projects/:id/tasks', (r) => {
  must(me(r), 'write');
  return dom.createTask(me(r).orgId, P(r), { ...r.body, start_date: r.body.start_date || today() }, actor(r));
});
route('PATCH', '/api/tasks/:id', (r) => {
  must(me(r), 'write');
  const { status, reason, version, ...patch } = r.body || {};
  const orgId = me(r).orgId;
  let t = scoped('tasks', P(r), orgId);
  if (Object.keys(patch).length) t = dom.updateTask(orgId, t.id, patch, actor(r), version);
  if (status && status !== t.status) t = dom.setStatus(orgId, t.id, status, actor(r), reason);
  return t;
});
route('POST', '/api/tasks/:id/dependencies', (r) => { must(me(r), 'write'); dom.addDependency(me(r).orgId, P(r), r.body.depends_on, actor(r)); return { ok: true }; });
route('DELETE', '/api/tasks/:id/dependencies/:dep', (r) => { must(me(r), 'write'); dom.removeDependency(me(r).orgId, P(r), P(r, 1), actor(r)); return { ok: true }; });
route('GET', '/api/tasks/:id', (r) => {
  const orgId = me(r).orgId;
  const t = scoped('tasks', P(r), orgId);
  return {
    task: t,
    comments: all('SELECT c.*, u.name AS author_name, u.color FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.task_id = ? AND c.org_id = ? ORDER BY c.created_at', t.id, orgId),
    signals: all('SELECT * FROM risk_signals WHERE task_id = ? AND org_id = ? ORDER BY created_at DESC', t.id, orgId),
    links: all('SELECT * FROM external_links WHERE task_id = ? AND org_id = ?', t.id, orgId),
    history: all('SELECT seq, type, actor_type, actor_id, actor_name, proposal_id, decided_by, created_at, payload FROM events WHERE org_id = ? AND entity_id = ? ORDER BY seq DESC LIMIT 30', orgId, t.id)
      .map((e) => ({ ...e, payload: undefined, summary: summarize(e) })),
  };
});
route('POST', '/api/tasks/:id/comments', (r) => { must(me(r), 'write'); return { id: dom.addComment(me(r).orgId, P(r), r.body.body, actor(r)) }; });
route('POST', '/api/signals/:id/dismiss', (r) => { must(me(r), 'write'); dom.dismissSignal(me(r).orgId, P(r), actor(r)); return { ok: true }; });

// Chat
route('GET', '/api/projects/:id/messages', (r) => {
  scoped('projects', P(r), me(r).orgId);
  return all('SELECT * FROM (SELECT m.*, m.rowid AS rid, u.color FROM messages m LEFT JOIN users u ON u.id = m.author_id WHERE m.org_id = ? AND m.project_id = ? ORDER BY m.created_at DESC, m.rowid DESC LIMIT 200) ORDER BY created_at, rid', me(r).orgId, P(r))
    .map((m) => ({ ...m, meta: json(m.meta) }));
});
route('POST', '/api/projects/:id/messages', (r) => { must(me(r), 'write'); return { id: dom.postMessage(me(r).orgId, P(r), r.body.body, actor(r)) }; });

// Docs
route('GET', '/api/projects/:id/docs', (r) => { scoped('projects', P(r), me(r).orgId); return all('SELECT d.*, u.name AS updated_by_name FROM docs d LEFT JOIN users u ON u.id = d.updated_by WHERE d.org_id = ? AND d.project_id = ? ORDER BY d.updated_at DESC', me(r).orgId, P(r)); });
route('POST', '/api/projects/:id/docs', (r) => { must(me(r), 'write'); return { id: dom.saveDoc(me(r).orgId, P(r), r.body.id || null, String(r.body.title || 'Untitled'), String(r.body.body || ''), actor(r)) }; });

// AI: plan, meetings, weekly summary
route('POST', '/api/projects/:id/plan', async (r) => { must(me(r), 'write'); return { proposalId: await planFromBrief(me(r).orgId, P(r), r.body.brief, me(r).user.id) }; });
route('GET', '/api/projects/:id/meetings', (r) => {
  const orgId = me(r).orgId; scoped('projects', P(r), orgId);
  return all('SELECT * FROM meetings WHERE org_id = ? AND project_id = ? ORDER BY created_at DESC', orgId, P(r)).map((m) => ({
    ...m, items: all('SELECT i.*, u.name AS owner_name FROM meeting_items i LEFT JOIN users u ON u.id = i.owner_id WHERE i.meeting_id = ? AND i.org_id = ?', m.id, orgId),
  }));
});
route('POST', '/api/projects/:id/meetings', async (r) => { must(me(r), 'write'); return extractMeeting(me(r).orgId, P(r), r.body.title, r.body.transcript, me(r).user.id); });
route('POST', '/api/projects/:id/weekly-summary', async (r) => { must(me(r), 'write'); return { text: await weeklySummary(me(r).orgId, P(r), me(r).user.id) }; });

// Proposals (approval boundary)
route('GET', '/api/proposals', (r) => {
  const orgId = me(r).orgId;
  const status = r.query.get('status');
  const rows = status
    ? all('SELECT id FROM proposals WHERE org_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100', orgId, status)
    : all('SELECT id FROM proposals WHERE org_id = ? ORDER BY created_at DESC LIMIT 100', orgId);
  return rows.map((x) => ({ ...loadProposal(orgId, x.id), canApprove: can(me(r), 'approve', get('SELECT * FROM proposals WHERE id = ?', x.id)) }));
});
route('GET', '/api/proposals/:id', (r) => ({ ...loadProposal(me(r).orgId, P(r)), canApprove: can(me(r), 'approve', scoped('proposals', P(r), me(r).orgId)) }));
route('POST', '/api/proposals/:id/approve', (r) => {
  const p = scoped('proposals', P(r), me(r).orgId);
  must(me(r), 'approve', p);
  return applyProposal(me(r).orgId, p.id, me(r).user.id, Array.isArray(r.body?.selected) ? r.body.selected.map(Number) : undefined);
});
route('POST', '/api/proposals/:id/reject', (r) => {
  const p = scoped('proposals', P(r), me(r).orgId);
  must(me(r), 'approve', p);
  rejectProposal(me(r).orgId, p.id, me(r).user.id);
  return { ok: true };
});

// Search, audit, notifications
route('GET', '/api/search', (r) => {
  const t0 = performance.now();
  const hits = search(me(r).orgId, r.query.get('q') || '', 12);
  return { hits, ms: +(performance.now() - t0).toFixed(1) };
});

function summarize(e: any) {
  const p = typeof e.payload === 'string' ? json(e.payload, {}) : e.payload || {};
  switch (e.type) {
    case 'task.created': return `created ${p.after?.key} “${p.after?.title}”`;
    case 'task.updated': return `edited ${p.after?.key} (${(p.fields || []).join(', ')})`;
    case 'task.status_changed': return `moved ${p.after?.key} ${p.from} → ${p.to}${p.reason ? ` (“${p.reason}”)` : ''}`;
    case 'dependency.added': return `${p.task} now depends on ${p.depends_on}`;
    case 'dependency.removed': return `${p.task} no longer depends on ${p.depends_on}`;
    case 'signal.opened': return `opened ${p.kind} signal on ${p.task} (+${p.delay_days}d): “${p.quote}”`;
    case 'signal.dismissed': return 'dismissed a risk signal (not a blocker)';
    case 'signal.resolved': return 'resolved a risk signal';
    case 'message.created': return `posted: “${String(p.body || '').slice(0, 80)}”`;
    case 'comment.created': return `commented: “${String(p.body || 'duplicate check').slice(0, 80)}”`;
    case 'proposal.created': return `proposed “${p.title}” (${p.ops} ops)`;
    case 'proposal.applied': return `approved & applied ${p.applied}/${p.of} ops`;
    case 'proposal.rejected': return 'rejected a proposal';
    case 'link.upserted': return `linked ${p.provider} ${p.title} (${p.state})`;
    case 'meeting.created': return `added meeting “${p.title}” (${p.decisions} decisions, ${p.actions} actions)`;
    case 'doc.created': case 'doc.updated': return `${e.type === 'doc.created' ? 'created' : 'edited'} doc “${p.title}”`;
    default: return e.type;
  }
}
route('GET', '/api/audit', (r) => {
  const orgId = me(r).orgId;
  const type = r.query.get('actor');
  const rows = type
    ? all('SELECT * FROM events WHERE org_id = ? AND actor_type = ? ORDER BY seq DESC LIMIT 300', orgId, type)
    : all('SELECT * FROM events WHERE org_id = ? ORDER BY seq DESC LIMIT 300', orgId);
  const names = new Map(all('SELECT u.id, u.name FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.org_id = ?', orgId).map((u) => [u.id, u.name]));
  const total = get('SELECT COUNT(*) AS n FROM events WHERE org_id = ? AND actor_type = ?', orgId, 'agent').n;
  const linked = get("SELECT COUNT(*) AS n FROM events WHERE org_id = ? AND actor_type = 'agent' AND (proposal_id IS NOT NULL OR type = 'proposal.created' OR type = 'message.created' OR type = 'comment.created')", orgId).n;
  return {
    agentEvents: total, agentEventsTraceable: linked,
    events: rows.map((e) => ({
      seq: e.seq, at: e.created_at, type: e.type, actor_type: e.actor_type,
      actor: e.actor_type === 'user' ? names.get(e.actor_id) ?? e.actor_id : e.actor_name || e.actor_id,
      on_behalf_of: names.get(e.on_behalf_of) ?? e.on_behalf_of, decided_by: names.get(e.decided_by) ?? e.decided_by,
      proposal_id: e.proposal_id, project_id: e.project_id, summary: summarize(e),
    })),
  };
});
route('GET', '/api/notifications', (r) => all('SELECT * FROM notifications WHERE org_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50', me(r).orgId, me(r).user.id));
route('POST', '/api/notifications/read', (r) => { run('UPDATE notifications SET read_at = ? WHERE org_id = ? AND user_id = ? AND read_at IS NULL', nowIso(), me(r).orgId, me(r).user.id); return { ok: true }; });

route('POST', '/api/demo/reset', async (r) => {
  must(me(r), 'admin');
  await settle();
  resetDemo();
  await settle();
  return { reset: true };
});

// ───────────────────────── Integrations ─────────────────────────
const orgBySlug = (slug: string) => { const o = get('SELECT * FROM orgs WHERE slug = ?', slug); if (!o) throw notFound(); return o; };

// GitHub webhook: verifies X-Hub-Signature-256, links PRs to tasks by key (e.g. "LCH-3"), proposes "done" on merge.
route('POST', '/api/integrations/github/:org', async (r) => {
  const org = orgBySlug(P(r));
  const secret = process.env.GITHUB_WEBHOOK_SECRET || 'dev-github-secret';
  const sig = String(r.headers['x-hub-signature-256'] || '');
  const expected = 'sha256=' + createHmac('sha256', secret).update(r.raw).digest('hex');
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new HttpError(401, 'Bad signature');
  if (r.headers['x-github-event'] !== 'pull_request') return { ignored: true };
  const pr = r.body.pull_request;
  const keys = [...new Set(`${pr.title} ${pr.head?.ref || ''} ${pr.body || ''}`.toUpperCase().match(/\b[A-Z]{2,6}-\d+\b/g) || [])];
  const gh: Actor = { type: 'integration', id: 'github', name: 'GitHub' };
  const state = pr.merged ? 'merged' : pr.state;
  const touched: string[] = [];
  for (const key of keys) {
    const t = get('SELECT * FROM tasks WHERE org_id = ? AND key = ?', org.id, key);
    if (!t) continue;
    dom.linkExternal(org.id, t.id, { provider: 'github', external_id: String(pr.number), url: pr.html_url, title: `PR #${pr.number} ${pr.title}`, state }, gh);
    touched.push(key);
    if (pr.merged && t.status !== 'done') {
      createProposal(org.id, {
        project_id: t.project_id, kind: 'github', title: `${t.key} ${t.title}: PR #${pr.number} merged → mark done?`,
        ops: [{ op: 'set_status', task_id: t.id, status: 'done', reason: null }], rationale: `PR #${pr.number} “${pr.title}” was merged.`,
        sources: [{ type: 'github', url: pr.html_url }], agent: 'github-agent', requested_by: null, approver_id: t.assignee_id, model: 'rules', prompt_version: 'v1', input: r.raw,
      });
    }
  }
  return { linked: touched };
}, false);

// Inbound email → project chat (then the same chat → risk pipeline). Token-protected.
route('POST', '/api/integrations/email/:org', (r) => {
  const org = orgBySlug(P(r));
  if (r.query.get('token') !== org.inbound_token) throw new HttpError(401, 'Bad token');
  const project = get('SELECT * FROM projects WHERE org_id = ? AND key = ?', org.id, String(r.body.project || '').toUpperCase());
  if (!project) throw bad('Unknown project key');
  const from = String(r.body.from || '').toLowerCase();
  const u = get('SELECT u.id, u.name FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = ? WHERE u.email = ?', org.id, from);
  const body = `${r.body.subject ? r.body.subject + ' — ' : ''}${r.body.text || ''}`;
  const id = dom.postMessage(org.id, project.id, body, u ? { type: 'user', id: u.id, name: u.name } : { type: 'integration', id: 'email', name: from || 'email' }, 'email');
  return { id };
}, false);

// Calendar feed (ICS) of task due dates + target date. Subscribe from Google Calendar with the token URL.
route('GET', '/api/projects/:id/calendar.ics', (r) => {
  const project = get('SELECT p.*, o.inbound_token FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = ?', P(r));
  if (!project || r.query.get('token') !== project.inbound_token) throw notFound();
  const d = (s: string) => s.replace(/-/g, '');
  const ev = (uidv: string, date: string, summary: string) =>
    `BEGIN:VEVENT\r\nUID:${uidv}@ai-work-os\r\nDTSTAMP:${nowIso().replace(/[-:]/g, '').slice(0, 15)}Z\r\nDTSTART;VALUE=DATE:${d(date)}\r\nSUMMARY:${summary.replace(/[,;]/g, ' ')}\r\nEND:VEVENT\r\n`;
  let out = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//AI Work OS//EN\r\nX-WR-CALNAME:${project.name}\r\n`;
  if (project.target_date) out += ev(`target-${project.id}`, project.target_date, `🎯 ${project.name} target date`);
  for (const t of all('SELECT * FROM tasks WHERE project_id = ? AND due_date IS NOT NULL', project.id)) out += ev(t.id, t.due_date, `${t.key} ${t.title} due`);
  return R({ text: out + 'END:VCALENDAR\r\n', type: 'text/calendar; charset=utf-8' });
}, false);

// ───────────────────────── HTTP plumbing ─────────────────────────
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

function serveStatic(path: string, res: ServerResponse) {
  if (!existsSync(DIST)) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<h1>Frontend not built</h1><p>Run <code>npm run build</code> (or <code>npm run setup</code>), then restart.</p>');
  }
  let file = normalize(join(DIST, decodeURIComponent(path)));
  if (!file.startsWith(normalize(DIST)) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': file.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable' });
  res.end(readFileSync(file));
}

export function createHandler() {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://x');
    const method = req.method || 'GET';
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/auth/')) return serveStatic(url.pathname, res);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) { size += c.length; if (size > 2_000_000) throw new HttpError(413, 'Body too large'); chunks.push(c as Buffer); }
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = {};
      if (raw && String(req.headers['content-type'] || '').includes('json')) { try { body = JSON.parse(raw); } catch { throw bad('Invalid JSON'); } }
      for (const rt of routes) {
        if (rt.method !== method) continue;
        const m = url.pathname.match(rt.re);
        if (!m) continue;
        const ctx = sessionFromCookie(req.headers.cookie);
        if (rt.auth && !ctx) throw new HttpError(401, 'Sign in first');
        // CSRF: state-changing calls from the browser must be same-origin JSON.
        if (rt.auth && method !== 'GET' && !String(req.headers['content-type'] || '').includes('json')) throw new HttpError(415, 'JSON required');
        const out = await rt.h({ method, path: url.pathname, query: url.searchParams, params: m.slice(1).map(decodeURIComponent), body, raw, headers: req.headers, ctx });
        const isRes = !!out?.__res;
        const r: Res = isRes ? out : { body: out };
        if (r.status === 302) { res.writeHead(302, r.headers); return res.end(); }
        if (r.text !== undefined) { res.writeHead(r.status || 200, { 'content-type': r.type || 'text/plain', ...r.headers }); return res.end(r.text); }
        res.writeHead(r.status || 200, { 'content-type': 'application/json', ...(r.headers || {}) });
        return res.end(JSON.stringify(r.body ?? { ok: true }));
      }
      throw notFound();
    } catch (e: any) {
      const status = e?.status || 500;
      if (status >= 500) console.error(e);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: status >= 500 ? 'Internal error' : e.message }));
    }
  };
}
