import { get, run, all } from './db.ts';
import { uid, nowIso, forbidden } from './util.ts';

export type Role = 'guest' | 'member' | 'admin' | 'owner';
export type Ctx = { user: { id: string; name: string; email: string; color: string }; orgId: string; role: Role; sid: string };

const RANK: Record<Role, number> = { guest: 0, member: 1, admin: 2, owner: 3 };

export function parseCookies(h?: string) {
  const out: Record<string, string> = {};
  for (const p of (h || '').split(';')) { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
  return out;
}

export function sessionFromCookie(cookie?: string): Ctx | null {
  const sid = parseCookies(cookie).sid;
  if (!sid) return null;
  const row = get(
    `SELECT s.id AS sid, s.org_id, u.id, u.name, u.email, u.color, m.role FROM sessions s
     JOIN users u ON u.id = s.user_id JOIN memberships m ON m.user_id = u.id AND m.org_id = s.org_id WHERE s.id = ?`, sid
  );
  return row ? { sid: row.sid, orgId: row.org_id, role: row.role, user: { id: row.id, name: row.name, email: row.email, color: row.color } } : null;
}

export function createSession(userId: string) {
  const m = get('SELECT org_id FROM memberships WHERE user_id = ? ORDER BY role = ? DESC LIMIT 1', userId, 'owner');
  if (!m) return null;
  const sid = uid() + uid().replace(/-/g, '');
  run('INSERT INTO sessions (id, user_id, org_id, created_at) VALUES (?, ?, ?, ?)', sid, userId, m.org_id, nowIso());
  return sid;
}

export const cookieFor = (sid: string) => `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 14}`;
export const clearCookie = 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';

/**
 * RBAC: org role × project role.
 *  read     guest+
 *  write    member+ (tasks, chat, comments, docs, meetings)
 *  approve  admin/owner always; otherwise the proposal's approver or the project lead
 *  admin    admin/owner (reset demo, settings)
 */
export function can(ctx: Ctx, action: 'read' | 'write' | 'approve' | 'admin', resource?: any): boolean {
  const r = RANK[ctx.role] ?? -1;
  if (action === 'read') return r >= 0;
  if (action === 'write') return r >= RANK.member;
  if (action === 'admin') return r >= RANK.admin;
  if (action === 'approve') {
    if (r >= RANK.admin) return true;
    if (r < RANK.member || !resource) return false;
    const lead = get('SELECT lead_id FROM projects WHERE id = ? AND org_id = ?', resource.project_id, ctx.orgId)?.lead_id;
    return resource.approver_id === ctx.user.id || lead === ctx.user.id;
  }
  return false;
}
export function must(ctx: Ctx, action: Parameters<typeof can>[1], resource?: any) {
  if (!can(ctx, action, resource)) throw forbidden(`Your role (${ctx.role}) can't ${action} this`);
}

export const devUsers = () =>
  all(`SELECT u.id, u.name, u.email, u.color, m.role, o.name AS org, t.name AS team, m.title FROM users u
       JOIN memberships m ON m.user_id = u.id JOIN orgs o ON o.id = m.org_id LEFT JOIN teams t ON t.id = m.team_id ORDER BY o.name, m.role = 'owner' DESC, u.name`);
