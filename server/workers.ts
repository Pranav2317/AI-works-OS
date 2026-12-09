import { all, get } from './db.ts';
import { registerConsumer, type Ev } from './events.ts';
import { upsertChunk } from './search.ts';
import { recomputeHealth, riskFromMessage, checkDuplicate } from './ai/agents.ts';
import { notify, userName } from './domain.ts';
import { broadcast, sendToUser } from './realtime.ts';
import { today, addDays } from './util.ts';

/** Event consumers, in order. Each is idempotent per event. */

function indexTask(orgId: string, taskId: string) {
  const t = get('SELECT t.*, tm.name AS team FROM tasks t LEFT JOIN teams tm ON tm.id = t.team_id WHERE t.id = ? AND t.org_id = ?', taskId, orgId);
  if (!t) return;
  const comments = all('SELECT body FROM comments WHERE task_id = ? ORDER BY created_at', taskId).map((c) => c.body).join('\n');
  upsertChunk(orgId, {
    project_id: t.project_id, source_type: 'task', source_id: t.id, title: `${t.key} ${t.title}`,
    text: [t.description, `Team ${t.team}. Status ${t.status}.`, t.blocked_reason, comments].filter(Boolean).join('\n'),
    link: `#/p/${t.project_id}?task=${t.id}`,
  });
}

export function registerWorkers() {
  registerConsumer({
    name: 'indexer',
    handle(ev: Ev) {
      if (ev.entity_type === 'task' && /^(task|comment)\./.test(ev.type)) indexTask(ev.org_id, ev.entity_id);
      if (ev.type === 'message.created') {
        const m = get('SELECT * FROM messages WHERE id = ?', ev.entity_id);
        if (m) upsertChunk(ev.org_id, { project_id: m.project_id, source_type: 'message', source_id: m.id, title: `Message from ${m.author_name}`, text: m.body, link: `#/p/${m.project_id}?msg=${m.id}` });
      }
      if (ev.type === 'doc.created' || ev.type === 'doc.updated') {
        const d = get('SELECT * FROM docs WHERE id = ?', ev.entity_id);
        if (d) upsertChunk(ev.org_id, { project_id: d.project_id, source_type: 'doc', source_id: d.id, title: d.title, text: d.body, link: `#/p/${d.project_id}/docs?doc=${d.id}` });
      }
      if (ev.type === 'meeting.created') {
        const m = get('SELECT * FROM meetings WHERE id = ?', ev.entity_id);
        if (m) upsertChunk(ev.org_id, { project_id: m.project_id, source_type: 'meeting', source_id: m.id, title: m.title, text: m.transcript, link: `#/p/${m.project_id}/meetings?m=${m.id}` });
      }
    },
  });

  registerConsumer({
    name: 'health',
    async handle(ev: Ev) {
      if (!ev.project_id || !/^(task|dependency|signal|project)\.|^proposal\.applied$/.test(ev.type)) return;
      const r = await recomputeHealth(ev.org_id, ev.project_id);
      if (r.changed) broadcast(ev.org_id, ev.project_id, { type: 'health' });
    },
  });

  registerConsumer({
    name: 'chat-risk',
    async handle(ev: Ev) { if (ev.type === 'message.created') await riskFromMessage(ev); },
  });

  registerConsumer({ name: 'duplicates', handle: checkDuplicate });

  registerConsumer({
    name: 'notifier',
    handle(ev: Ev) {
      const send = (userId: string | null, kind: string, text: string, link: string, key: string) => {
        if (!userId || userId === ev.actor_id) return;
        notify(ev.org_id, userId, kind, text, link, key);
        sendToUser(ev.org_id, userId, { type: 'notification' });
      };
      if (ev.type === 'task.status_changed' && ev.payload.to === 'blocked') {
        const t = ev.payload.after;
        const lead = get('SELECT lead_id FROM projects WHERE id = ?', t.project_id)?.lead_id;
        const text = `${t.key} ${t.title} is blocked${t.blocked_reason ? `: “${t.blocked_reason}”` : ''}`;
        for (const u of new Set([t.assignee_id, lead])) send(u, 'blocked', text, `#/p/${t.project_id}?task=${t.id}`, `blocked:${t.id}:${ev.id}`);
      }
      if (ev.type === 'proposal.created') {
        const p = get('SELECT * FROM proposals WHERE id = ?', ev.entity_id);
        if (p?.status === 'pending' && p.approver_id) send(p.approver_id, 'approval', `Approval needed: ${p.title}`, `#/proposals?id=${p.id}`, `approval:${p.id}`);
      }
      if (ev.type === 'task.created' && ev.actor_type === 'agent' && ev.payload.after?.assignee_id) {
        const t = ev.payload.after;
        send(t.assignee_id, 'assigned', `You were assigned ${t.key} ${t.title}`, `#/p/${t.project_id}?task=${t.id}`, `assigned:${t.id}`);
      }
    },
  });

  registerConsumer({
    name: 'realtime',
    handle(ev: Ev) {
      if (ev.project_id) broadcast(ev.org_id, ev.project_id, { type: 'changed', event: ev.type, entity: ev.entity_type, id: ev.entity_id });
    },
  });
}

/** Deadline engine: reminders for open tasks due today or tomorrow (deduped per due date). */
export function deadlineTick() {
  const limit = addDays(today(), 1);
  for (const t of all("SELECT * FROM tasks WHERE status != 'done' AND due_date IS NOT NULL AND due_date <= ? AND assignee_id IS NOT NULL", limit)) {
    const when = t.due_date < today() ? 'is overdue' : t.due_date === today() ? 'is due today' : 'is due tomorrow';
    notify(t.org_id, t.assignee_id, 'deadline', `${t.key} ${t.title} ${when} (${t.due_date})`, `#/p/${t.project_id}?task=${t.id}`, `due:${t.id}:${t.due_date}`);
  }
}
export { userName };
