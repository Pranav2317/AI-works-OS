import { all, get, run, tx, scoped } from './db.ts';
import { emit, type Actor } from './events.ts';
import { uid, nowIso, bad, HttpError, json } from './util.ts';

/** All writes live here. Each one emits its event inside the caller's transaction. */

export const STATUSES = ['todo', 'in_progress', 'blocked', 'done'] as const;
export type Status = (typeof STATUSES)[number];

export type NewTask = {
  title: string; description?: string; team_id: string; assignee_id?: string | null; estimate_days?: number;
  start_date?: string | null; due_date?: string | null; status?: Status;
};

export function userName(id: string | null | undefined) {
  return id ? get<{ name: string }>('SELECT name FROM users WHERE id = ?', id)?.name ?? 'Unknown' : null;
}

function assertMember(orgId: string, userId: string | null | undefined) {
  if (!userId) return;
  if (!get('SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ?', orgId, userId)) throw bad('Assignee is not a member of this workspace');
}

export function createTask(orgId: string, projectId: string, data: NewTask, actor: Actor) {
  return tx(() => {
    const project = scoped('projects', projectId, orgId);
    scoped('teams', data.team_id, orgId);
    assertMember(orgId, data.assignee_id);
    const title = (data.title || '').trim();
    if (!title) throw bad('Title is required');
    const seq = project.task_seq + 1;
    run('UPDATE projects SET task_seq = ? WHERE id = ?', seq, projectId);
    const id = uid();
    const pos = get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?', projectId)!.n;
    run(
      `INSERT INTO tasks (id, org_id, project_id, team_id, key, title, description, assignee_id, status, estimate_days, progress, start_date, due_date, version, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?)`,
      id, orgId, projectId, data.team_id, `${project.key}-${seq}`, title.slice(0, 140), data.description || '', data.assignee_id || null,
      data.status || 'todo', Math.max(0.5, Number(data.estimate_days) || 1), data.start_date || null, data.due_date || null, pos, nowIso()
    );
    const task = scoped('tasks', id, orgId);
    emit(orgId, projectId, 'task.created', 'task', id, actor, { after: task });
    return task;
  });
}

const EDITABLE = ['title', 'description', 'assignee_id', 'estimate_days', 'progress', 'start_date', 'due_date', 'team_id'];

export function updateTask(orgId: string, taskId: string, patch: Record<string, any>, actor: Actor, expectedVersion?: number) {
  return tx(() => {
    const before = scoped('tasks', taskId, orgId);
    if (expectedVersion !== undefined && expectedVersion !== before.version) throw new HttpError(409, 'Task changed since you loaded it. Refresh and try again.');
    const fields = Object.keys(patch).filter((k) => EDITABLE.includes(k));
    if ('assignee_id' in patch) assertMember(orgId, patch.assignee_id);
    if ('team_id' in patch) scoped('teams', patch.team_id, orgId);
    if (!fields.length) return before;
    run(`UPDATE tasks SET ${fields.map((f) => `${f} = ?`).join(', ')}, version = version + 1 WHERE id = ? AND org_id = ?`, ...fields.map((f) => patch[f]), taskId, orgId);
    const after = scoped('tasks', taskId, orgId);
    emit(orgId, before.project_id, 'task.updated', 'task', taskId, actor, { before, after, fields });
    return after;
  });
}

export function setStatus(orgId: string, taskId: string, status: Status, actor: Actor, reason?: string | null) {
  if (!STATUSES.includes(status)) throw bad('Invalid status');
  return tx(() => {
    const before = scoped('tasks', taskId, orgId);
    if (before.status === status) return before;
    const now = nowIso();
    run(
      `UPDATE tasks SET status = ?, blocked_since = ?, blocked_reason = ?, completed_at = ?, progress = ?, version = version + 1 WHERE id = ?`,
      status, status === 'blocked' ? now : null, status === 'blocked' ? reason ?? null : null, status === 'done' ? now : null,
      status === 'done' ? 1 : before.status === 'done' ? 0 : before.progress, taskId
    );
    // Leaving "blocked" closes any open risk signal on the task.
    if (before.status === 'blocked' && status !== 'blocked') {
      for (const s of all('SELECT id FROM risk_signals WHERE task_id = ? AND status = ?', taskId, 'open')) {
        run('UPDATE risk_signals SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?', 'resolved', now, actor.id, s.id);
        emit(orgId, before.project_id, 'signal.resolved', 'signal', s.id, actor, { task_id: taskId });
      }
    }
    const after = scoped('tasks', taskId, orgId);
    emit(orgId, before.project_id, 'task.status_changed', 'task', taskId, actor, { from: before.status, to: status, reason: reason ?? null, before, after });
    return after;
  });
}

function wouldCycle(taskId: string, dependsOn: string) {
  // Adding "taskId depends on dependsOn" creates a cycle if dependsOn already (transitively) depends on taskId.
  const stack = [dependsOn]; const seen = new Set<string>();
  while (stack.length) {
    const x = stack.pop()!;
    if (x === taskId) return true;
    if (seen.has(x)) continue; seen.add(x);
    for (const r of all('SELECT depends_on FROM task_deps WHERE task_id = ?', x)) stack.push(r.depends_on);
  }
  return false;
}

export function addDependency(orgId: string, taskId: string, dependsOn: string, actor: Actor) {
  return tx(() => {
    const a = scoped('tasks', taskId, orgId); const b = scoped('tasks', dependsOn, orgId);
    if (a.project_id !== b.project_id) throw bad('Dependencies must be in the same project');
    if (taskId === dependsOn || wouldCycle(taskId, dependsOn)) throw bad(`That would create a dependency cycle (${a.key} ↔ ${b.key})`);
    const r = run('INSERT OR IGNORE INTO task_deps (org_id, task_id, depends_on) VALUES (?, ?, ?)', orgId, taskId, dependsOn);
    if (r.changes) emit(orgId, a.project_id, 'dependency.added', 'task', taskId, actor, { task: a.key, depends_on: b.key, depends_on_id: dependsOn });
  });
}

export function removeDependency(orgId: string, taskId: string, dependsOn: string, actor: Actor) {
  return tx(() => {
    const a = scoped('tasks', taskId, orgId); const b = scoped('tasks', dependsOn, orgId);
    const r = run('DELETE FROM task_deps WHERE org_id = ? AND task_id = ? AND depends_on = ?', orgId, taskId, dependsOn);
    if (r.changes) emit(orgId, a.project_id, 'dependency.removed', 'task', taskId, actor, { task: a.key, depends_on: b.key, depends_on_id: dependsOn });
  });
}

export function addComment(orgId: string, taskId: string, body: string, actor: Actor) {
  return tx(() => {
    const t = scoped('tasks', taskId, orgId);
    if (!body?.trim()) throw bad('Comment is empty');
    const id = uid();
    run('INSERT INTO comments (id, org_id, task_id, author_id, author_type, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, orgId, taskId, actor.id, actor.type, body.trim().slice(0, 4000), nowIso());
    emit(orgId, t.project_id, 'comment.created', 'task', taskId, actor, { comment_id: id, body: body.trim().slice(0, 300) });
    return id;
  });
}

export function postMessage(orgId: string, projectId: string, body: string, actor: Actor, source = 'chat', meta: any = null) {
  return tx(() => {
    scoped('projects', projectId, orgId);
    if (!body?.trim()) throw bad('Message is empty');
    const id = uid();
    run(
      'INSERT INTO messages (id, org_id, project_id, author_id, author_type, author_name, body, source, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, orgId, projectId, actor.id, actor.type, actor.name ?? userName(actor.id), body.trim().slice(0, 4000), source, meta ? JSON.stringify(meta) : null, nowIso()
    );
    emit(orgId, projectId, 'message.created', 'message', id, actor, { body: body.trim().slice(0, 500), source });
    return id;
  });
}

export function openSignal(orgId: string, s: { task_id: string; kind: string; delay_days: number; source_type: string; source_id: string; quote: string; confidence: number; prev_status?: string }, actor: Actor) {
  return tx(() => {
    const t = scoped('tasks', s.task_id, orgId);
    // One open signal per task: newer information replaces older.
    for (const o of all('SELECT id FROM risk_signals WHERE task_id = ? AND status = ?', s.task_id, 'open')) {
      run('UPDATE risk_signals SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?', 'superseded', nowIso(), actor.id, o.id);
    }
    const id = uid();
    run(
      `INSERT INTO risk_signals (id, org_id, project_id, task_id, kind, delay_days, source_type, source_id, quote, confidence, status, prev_status, proposal_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      id, orgId, t.project_id, s.task_id, s.kind, s.delay_days, s.source_type, s.source_id, s.quote, s.confidence, s.prev_status ?? null, actor.proposalId ?? null, nowIso()
    );
    emit(orgId, t.project_id, 'signal.opened', 'signal', id, actor, { task_id: s.task_id, task: t.key, kind: s.kind, delay_days: s.delay_days, quote: s.quote });
    return id;
  });
}

/** "Not a blocker": dismiss the signal and put the task back where it was. */
export function dismissSignal(orgId: string, signalId: string, actor: Actor) {
  return tx(() => {
    const s = scoped('risk_signals', signalId, orgId);
    if (s.status !== 'open') throw bad('Signal is not open');
    run('UPDATE risk_signals SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?', 'dismissed', nowIso(), actor.id, signalId);
    emit(orgId, s.project_id, 'signal.dismissed', 'signal', signalId, actor, { task_id: s.task_id });
    const t = scoped('tasks', s.task_id, orgId);
    if (t.status === 'blocked') setStatus(orgId, s.task_id, (s.prev_status as Status) || 'in_progress', actor, null);
  });
}

export function notify(orgId: string, userId: string, kind: string, text: string, link: string, dedupe: string) {
  run(
    'INSERT OR IGNORE INTO notifications (id, org_id, user_id, kind, text, link, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    uid(), orgId, userId, kind, text, link, dedupe, nowIso()
  );
}

export function linkExternal(orgId: string, taskId: string, l: { provider: string; external_id: string; url: string; title: string; state: string }, actor: Actor) {
  return tx(() => {
    const t = scoped('tasks', taskId, orgId);
    run(
      `INSERT INTO external_links (id, org_id, task_id, provider, external_id, url, title, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, external_id, task_id) DO UPDATE SET state = excluded.state, title = excluded.title, url = excluded.url`,
      uid(), orgId, taskId, l.provider, l.external_id, l.url, l.title, l.state
    );
    emit(orgId, t.project_id, 'link.upserted', 'task', taskId, actor, l);
  });
}

export function saveDoc(orgId: string, projectId: string, docId: string | null, title: string, body: string, actor: Actor, kind = 'doc') {
  return tx(() => {
    scoped('projects', projectId, orgId);
    if (docId) {
      const d = scoped('docs', docId, orgId);
      run('UPDATE docs SET title = ?, body = ?, updated_by = ?, updated_at = ?, version = version + 1 WHERE id = ?', title, body, actor.id, nowIso(), docId);
      emit(orgId, d.project_id, 'doc.updated', 'doc', docId, actor, { title });
      return docId;
    }
    const id = uid();
    run('INSERT INTO docs (id, org_id, project_id, title, body, kind, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, orgId, projectId, title, body, kind, actor.id, nowIso());
    emit(orgId, projectId, 'doc.created', 'doc', id, actor, { title });
    return id;
  });
}

export const projectTasks = (orgId: string, projectId: string) =>
  all('SELECT * FROM tasks WHERE org_id = ? AND project_id = ? ORDER BY position', orgId, projectId);
export const projectDeps = (orgId: string, projectId: string) =>
  all<{ task_id: string; depends_on: string }>(
    'SELECT d.task_id, d.depends_on FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE d.org_id = ? AND t.project_id = ?', orgId, projectId
  );
export const openSignals = (orgId: string, projectId: string) =>
  all('SELECT * FROM risk_signals WHERE org_id = ? AND project_id = ? AND status = ?', orgId, projectId, 'open');
export const orgSettings = (orgId: string) => json(get<{ settings: string }>('SELECT settings FROM orgs WHERE id = ?', orgId)?.settings, {});
