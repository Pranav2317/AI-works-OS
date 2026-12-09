import { all, get, run, tx, scoped } from './db.ts';
import { emit, type Actor } from './events.ts';
import { uid, nowIso, bad, today, json } from './util.ts';
import { createTask, updateTask, setStatus, addDependency, removeDependency, addComment, notify, linkExternal, openSignal, STATUSES } from './domain.ts';
import { scheduleNew } from './health.ts';
import { createHash } from 'node:crypto';

/**
 * Approval boundary. Agents never write directly: they produce a proposal
 * of typed operations. Code validates every op against the tenant, the
 * project and the requesting user's permissions; a human (or an explicit
 * workspace policy for low-risk ops) approves; then code applies the ops,
 * each one audited with proposal id, agent, on-behalf-of and decider.
 * There is deliberately no delete / permission / external-send op.
 */

export type Op =
  | { op: 'create_task'; ref: string; title: string; description?: string; team: string; assignee_id?: string | null; estimate_days: number; depends_on?: string[] }
  | { op: 'update_task'; task_id: string; patch: Record<string, any> }
  | { op: 'set_status'; task_id: string; status: string; reason?: string | null }
  | { op: 'assign'; task_id: string; assignee_id: string }
  | { op: 'add_dependency'; task_id: string; depends_on: string }
  | { op: 'remove_dependency'; task_id: string; depends_on: string }
  | { op: 'create_comment'; task_id: string; body: string }
  | { op: 'create_notification'; user_id: string; text: string }
  | { op: 'link_external'; task_id: string; provider: string; external_id: string; url: string; title: string; state: string }
  | { op: 'open_signal'; task_id: string; kind: string; delay_days: number; source_type: string; source_id: string; quote: string; confidence: number };

export const OP_TYPES = ['create_task', 'update_task', 'set_status', 'assign', 'add_dependency', 'remove_dependency', 'create_comment', 'create_notification', 'link_external', 'open_signal'];

/** Validate ops for a project. Returns human-readable errors (empty = valid). */
export function validateOps(orgId: string, projectId: string, ops: Op[]): string[] {
  const errs: string[] = [];
  const taskIds = new Set(all('SELECT id FROM tasks WHERE org_id = ? AND project_id = ?', orgId, projectId).map((r) => r.id));
  const teams = new Map(all('SELECT id, name FROM teams WHERE org_id = ?', orgId).map((r) => [r.name.toLowerCase(), r.id]));
  const members = new Set(all('SELECT user_id FROM memberships WHERE org_id = ?', orgId).map((r) => r.user_id));
  const refs = new Set(ops.filter((o) => o.op === 'create_task').map((o: any) => o.ref));
  const task = (id: string, i: number) => { if (!taskIds.has(id) && !refs.has(id)) errs.push(`op ${i + 1}: unknown task`); };

  ops.forEach((o: any, i) => {
    if (!OP_TYPES.includes(o?.op)) { errs.push(`op ${i + 1}: operation "${o?.op}" is not allowed`); return; }
    if (o.task_id) task(o.task_id, i);
    if (o.depends_on && typeof o.depends_on === 'string') task(o.depends_on, i);
    if (o.op === 'create_task') {
      if (!o.title?.trim()) errs.push(`op ${i + 1}: task needs a title`);
      if (!teams.has(String(o.team).toLowerCase())) errs.push(`op ${i + 1}: unknown team "${o.team}"`);
      if (!(o.estimate_days > 0 && o.estimate_days <= 60)) errs.push(`op ${i + 1}: estimate must be 0–60 days`);
      for (const d of o.depends_on || []) if (!refs.has(d) && !taskIds.has(d)) errs.push(`op ${i + 1}: depends on unknown "${d}"`);
    }
    if ((o.op === 'assign' || o.op === 'create_task') && o.assignee_id && !members.has(o.assignee_id)) errs.push(`op ${i + 1}: assignee is not a member`);
    if (o.op === 'set_status' && !STATUSES.includes(o.status)) errs.push(`op ${i + 1}: bad status`);
    if (o.op === 'create_notification' && !members.has(o.user_id)) errs.push(`op ${i + 1}: user is not a member`);
    if (o.op === 'open_signal' && !(o.delay_days >= 0 && o.delay_days <= 60)) errs.push(`op ${i + 1}: delay out of range`);
  });

  // Cycle check over the combined graph (existing + proposed).
  const edges = new Map<string, string[]>();
  const addE = (a: string, b: string) => { if (!edges.has(a)) edges.set(a, []); edges.get(a)!.push(b); };
  for (const r of all('SELECT d.task_id, d.depends_on FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE d.org_id = ? AND t.project_id = ?', orgId, projectId)) addE(r.task_id, r.depends_on);
  for (const o of ops as any[]) {
    if (o.op === 'create_task') for (const d of o.depends_on || []) addE(o.ref, d);
    if (o.op === 'add_dependency') addE(o.task_id, o.depends_on);
  }
  const state = new Map<string, number>();
  const dfs = (n: string): boolean => {
    if (state.get(n) === 1) return true; if (state.get(n) === 2) return false;
    state.set(n, 1);
    for (const m of edges.get(n) || []) if (dfs(m)) return true;
    state.set(n, 2); return false;
  };
  for (const n of edges.keys()) if (dfs(n)) { errs.push('proposal would create a dependency cycle'); break; }
  return errs;
}

export function createProposal(orgId: string, p: {
  project_id: string; kind: string; title: string; ops: Op[]; warnings?: string[]; rationale: string; sources?: any[];
  agent: string; requested_by: string | null; approver_id?: string | null; model: string; prompt_version: string; input: string;
}) {
  const errs = validateOps(orgId, p.project_id, p.ops);
  if (errs.length) throw bad(`Agent output rejected by validator: ${errs.join('; ')}`);
  return tx(() => {
    const id = uid();
    run(
      `INSERT INTO proposals (id, org_id, project_id, kind, title, ops, warnings, rationale, sources, status, agent, requested_by, approver_id, model, prompt_version, input_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
      id, orgId, p.project_id, p.kind, p.title, JSON.stringify(p.ops), JSON.stringify(p.warnings || []), p.rationale, JSON.stringify(p.sources || []),
      p.agent, p.requested_by, p.approver_id ?? null, p.model, p.prompt_version, createHash('sha256').update(p.input).digest('hex').slice(0, 16), nowIso()
    );
    emit(orgId, p.project_id, 'proposal.created', 'proposal', id, { type: 'agent', id: p.agent, name: p.agent, onBehalfOf: p.requested_by }, { kind: p.kind, title: p.title, ops: p.ops.length });
    return id;
  });
}

export function loadProposal(orgId: string, id: string) {
  const p = scoped('proposals', id, orgId);
  return { ...p, ops: json(p.ops, []), warnings: json(p.warnings, []), sources: json(p.sources, []), result: json(p.result, null) };
}

/** Apply selected ops (all by default). decidedBy is a user id, or "policy:<name>" for auto-approval. */
export function applyProposal(orgId: string, id: string, decidedBy: string, selected?: number[]) {
  const p = loadProposal(orgId, id);
  if (p.status !== 'pending') throw bad(`Proposal is already ${p.status}`);
  const ops: Op[] = (selected ? p.ops.filter((_: any, i: number) => selected.includes(i)) : p.ops) as Op[];
  // Drop dependencies on refs that were unticked.
  const kept = new Set(ops.filter((o) => o.op === 'create_task').map((o: any) => o.ref));
  const allRefs = new Set(p.ops.filter((o: any) => o.op === 'create_task').map((o: any) => o.ref));
  for (const o of ops as any[]) if (o.op === 'create_task') o.depends_on = (o.depends_on || []).filter((d: string) => kept.has(d) || !allRefs.has(d));
  const errs = validateOps(orgId, p.project_id, ops);
  if (errs.length) throw bad(errs.join('; '));

  const actor: Actor = { type: 'agent', id: p.agent, name: p.agent, onBehalfOf: p.requested_by, proposalId: id, decidedBy };
  return tx(() => {
    const created: Record<string, string> = {};
    const resolve = (x: string) => created[x] || x;
    const teams = new Map(all('SELECT id, name FROM teams WHERE org_id = ?', orgId).map((r) => [r.name.toLowerCase(), r.id]));
    const newTasks = ops.filter((o) => o.op === 'create_task') as Extract<Op, { op: 'create_task' }>[];
    const dates = scheduleNew(today(), newTasks.map((o) => ({ ref: o.ref, estimate_days: o.estimate_days, depends_on: (o.depends_on || []).filter((d) => kept.has(d)) })));
    for (const o of newTasks) {
      const t = createTask(orgId, p.project_id, {
        title: o.title, description: o.description, team_id: teams.get(o.team.toLowerCase())!, assignee_id: o.assignee_id ?? null,
        estimate_days: o.estimate_days, start_date: dates[o.ref]?.start, due_date: dates[o.ref]?.due,
      }, actor);
      created[o.ref] = t.id;
    }
    for (const o of newTasks) for (const d of o.depends_on || []) addDependency(orgId, created[o.ref], resolve(d), actor);
    for (const o of ops as any[]) {
      switch (o.op) {
        case 'update_task': updateTask(orgId, resolve(o.task_id), o.patch, actor); break;
        case 'set_status': setStatus(orgId, resolve(o.task_id), o.status, actor, o.reason); break;
        case 'assign': updateTask(orgId, resolve(o.task_id), { assignee_id: o.assignee_id }, actor); break;
        case 'add_dependency': addDependency(orgId, resolve(o.task_id), resolve(o.depends_on), actor); break;
        case 'remove_dependency': removeDependency(orgId, resolve(o.task_id), resolve(o.depends_on), actor); break;
        case 'create_comment': addComment(orgId, resolve(o.task_id), o.body, actor); break;
        case 'create_notification': notify(orgId, o.user_id, 'agent', o.text, `#/p/${p.project_id}`, `proposal:${id}:${o.user_id}`); break;
        case 'link_external': linkExternal(orgId, resolve(o.task_id), o, actor); break;
        case 'open_signal': {
          const prev = get(`SELECT json_extract(payload, '$.from') AS prev FROM events WHERE entity_id = ? AND type = ? ORDER BY seq DESC LIMIT 1`,resolve(o.task_id), 'task.status_changed')?.prev;
          openSignal(orgId, { ...o, task_id: resolve(o.task_id), prev_status: prev || 'in_progress' }, actor);
          break;
        }
      }
    }
    run('UPDATE proposals SET status = ?, decided_by = ?, decided_at = ?, result = ? WHERE id = ?', 'applied', decidedBy, nowIso(), JSON.stringify({ created, applied: ops.length, of: p.ops.length }), id);
    emit(orgId, p.project_id, 'proposal.applied', 'proposal', id, { type: decidedBy.startsWith('policy:') ? 'system' : 'user', id: decidedBy }, { applied: ops.length, of: p.ops.length, created });
    return { created };
  });
}

export function rejectProposal(orgId: string, id: string, userId: string) {
  return tx(() => {
    const p = scoped('proposals', id, orgId);
    if (p.status !== 'pending') throw bad(`Proposal is already ${p.status}`);
    run('UPDATE proposals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?', 'rejected', userId, nowIso(), id);
    emit(orgId, p.project_id, 'proposal.rejected', 'proposal', id, { type: 'user', id: userId });
  });
}
