import { all, get, run, scoped } from '../db.ts';
import { uid, nowIso, today, bad, json } from '../util.ts';
import { computeHealth, shortName, type HResult } from '../health.ts';
import { createProposal, applyProposal, type Op } from '../proposals.ts';
import { postMessage, projectTasks, projectDeps, openSignals, orgSettings, userName } from '../domain.ts';
import { emit, type Ev } from '../events.ts';
import { embed, cosine } from '../search.ts';
import { tokens } from '../util.ts';
import { llmJson, modelName, provider } from './llm.ts';
import { decomposeLocal, classifyLocal, extractMeetingLocal, scoreTasks, type PlanItem, type Classification } from './local.ts';
import { createHash } from 'node:crypto';

/** Nearest existing task by title (duplicate-work detection). */
function nearestTask(orgId: string, projectId: string, text: string, excludeId?: string) {
  const q = embed(tokens(text));
  let best: { id: string; key: string; title: string; sim: number } | null = null;
  for (const t of projectTasks(orgId, projectId)) {
    if (t.id === excludeId) continue;
    const sim = cosine(q, embed(tokens(t.title)));
    if (!best || sim > best.sim) best = { id: t.id, key: t.key, title: t.title, sim };
  }
  return best;
}

const BOT = { type: 'agent' as const, id: 'workos-agent', name: 'Work OS' };
const PROMPT_VERSION = 'v1';

// ───────────────────────── Health snapshots + brief ─────────────────────────

export function healthFor(orgId: string, projectId: string): { result: HResult; tasks: any[] } {
  const project = scoped('projects', projectId, orgId);
  const tasks = projectTasks(orgId, projectId);
  const delays: Record<string, number> = {};
  for (const s of openSignals(orgId, projectId)) delays[s.task_id] = Math.max(delays[s.task_id] || 0, s.delay_days || 0);
  const settings = orgSettings(orgId);
  const result = computeHealth({
    today: today(), targetDate: project.target_date, tasks,
    deps: projectDeps(orgId, projectId).map((d) => [d.task_id, d.depends_on]), delays,
    thresholds: { offTrackDays: settings.off_track_days ?? 3 },
  });
  return { result, tasks };
}

const numbersIn = (s: string) => (s.match(/\d+(?:\.\d+)?/g) || []).map(Number);

async function writeBrief(facts: any, fallback: string): Promise<{ text: string; source: string }> {
  const out = await llmJson(
    'You write the one-line "AI brief" on a project dashboard. Use ONLY the facts provided. At most 14 words. Name the critical-path task in short form. Never invent numbers or dates.',
    `Facts: ${JSON.stringify(facts)}\nReturn {"brief": "..."}`
  );
  const text = typeof out?.brief === 'string' ? out.brief.trim().replace(/^["“]|["”]$/g, '') : '';
  const allowed = new Set(numbersIn(JSON.stringify(facts)));
  if (text && text.length <= 120 && numbersIn(text).every((n) => allowed.has(n))) return { text, source: modelName() };
  return { text: fallback, source: 'template' };
}

export async function recomputeHealth(orgId: string, projectId: string) {
  const { result, tasks } = healthFor(orgId, projectId);
  const title = (id: string | null) => tasks.find((t) => t.id === id)?.title ?? null;
  const facts = {
    status: result.status, on_track_pct: result.onTrackPct, headline: result.headline,
    critical_path: result.criticalPath.map(title), focus_task: title(result.focusTaskId),
    at_risk: result.atRiskIds.map(title), top_blocker: result.topBlocker ? { task: title(result.topBlocker.taskId), pushes: result.topBlocker.count } : null,
  };
  const hash = createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 16);
  const last = get('SELECT * FROM health_snapshots WHERE org_id = ? AND project_id = ? ORDER BY computed_at DESC, rowid DESC LIMIT 1', orgId, projectId);
  if (last && last.facts_hash === hash) return { changed: false, snapshot: last };
  const brief = await writeBrief(facts, result.brief);
  const id = uid();
  run('INSERT INTO health_snapshots (id, org_id, project_id, computed_at, facts_hash, data, brief, brief_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id, orgId, projectId, nowIso(), hash, JSON.stringify(result), brief.text, brief.source);
  return { changed: true, snapshot: get('SELECT * FROM health_snapshots WHERE id = ?', id) };
}

// ───────────────────────── Plan from brief ─────────────────────────

function validPlan(x: any, teamNames: string[]): PlanItem[] | null {
  if (!Array.isArray(x?.tasks) || !x.tasks.length || x.tasks.length > 60) return null;
  const refs = new Set<string>();
  const items: PlanItem[] = [];
  for (const [i, t] of x.tasks.entries()) {
    const team = teamNames.find((n) => n.toLowerCase() === String(t.team || '').toLowerCase());
    const est = Number(t.estimate_days);
    if (!t.title || !team || !(est > 0 && est <= 60)) return null;
    const ref = String(t.ref || `t${i + 1}`);
    if (refs.has(ref)) return null;
    refs.add(ref);
    items.push({ ref, title: String(t.title).slice(0, 120), description: String(t.description || ''), team, estimate_days: est, depends_on: (t.depends_on || []).map(String), assignee_name: t.assignee_name } as any);
  }
  for (const it of items) it.depends_on = it.depends_on.filter((d) => refs.has(d) && d !== it.ref);
  return items;
}

export async function planFromBrief(orgId: string, projectId: string, brief: string, userId: string) {
  if (!brief?.trim()) throw bad('Paste a brief first');
  const project = scoped('projects', projectId, orgId);
  const teams = all('SELECT id, name FROM teams WHERE org_id = ? ORDER BY position', orgId);
  const teamNames = teams.map((t) => t.name);
  const members = all('SELECT u.id, u.name, m.team_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.name', orgId);

  let items: PlanItem[] | null = null;
  let rationale = '';
  const out = await llmJson(
    `You turn a messy product launch brief into a project plan. Teams: ${teamNames.join(', ')}. Members: ${members.map((m) => `${m.name} (${teams.find((t) => t.id === m.team_id)?.name ?? 'no team'})`).join(', ')}.
Return {"tasks":[{"ref":"t1","title":"short title","description":"","team":"<one of the teams>","estimate_days":number,"depends_on":["t?"],"assignee_name":"optional"}],"rationale":"one sentence"}.
Keep titles short (2–4 words). Only add dependencies that the brief implies. Use estimates from the brief when given.`,
    brief
  );
  if (out) { items = validPlan(out, teamNames); rationale = String(out.rationale || ''); }
  const usedModel = items ? modelName() : 'local-rules-v1';
  if (!items) ({ items, rationale } = decomposeLocal(brief, teamNames));
  if (!items.length) throw bad('No work items found. Use one bullet per task (e.g. "- Auth service — SSO, 2d").');

  // Owners: named in the brief/LLM if valid, else round-robin within the team.
  const rr = new Map<string, number>();
  const ops: Op[] = items.map((it: any) => {
    const team = teams.find((t) => t.name === it.team)!;
    const pool = members.filter((m) => m.team_id === team.id);
    let assignee = it.assignee_name ? pool.find((m) => m.name.toLowerCase().startsWith(String(it.assignee_name).toLowerCase().split(' ')[0])) : null;
    if (!assignee && pool.length) { const n = rr.get(team.id) || 0; assignee = pool[n % pool.length]; rr.set(team.id, n + 1); }
    return { op: 'create_task', ref: it.ref, title: it.title, description: it.description, team: it.team, assignee_id: assignee?.id ?? null, estimate_days: it.estimate_days, depends_on: it.depends_on };
  });

  // Duplicate work warnings against existing tasks.
  const warnings: string[] = [];
  for (const o of ops as any[]) {
    const s = nearestTask(orgId, projectId, o.title);
    if (s && s.sim >= 0.8) warnings.push(`"${o.title}" looks like existing task "${s.title}" (similarity ${s.sim.toFixed(2)})`);
  }

  const id = createProposal(orgId, {
    project_id: projectId, kind: 'plan', title: `Plan for ${project.name}: ${ops.length} tasks`, ops, warnings, rationale,
    sources: [{ type: 'brief', excerpt: brief.slice(0, 400) }], agent: 'plan-agent', requested_by: userId, approver_id: project.lead_id,
    model: usedModel, prompt_version: PROMPT_VERSION, input: brief,
  });
  return id;
}

// ───────────────────────── Chat → risk ─────────────────────────

async function classify(text: string, tasks: any[]): Promise<Classification> {
  const out = await llmJson(
    `Classify a team chat message for project risk. Tasks: ${tasks.map((t) => `${t.id} = ${t.key} "${t.title}"`).join('; ')}.
Return {"kind":"delay|blocker|resolved|none","task_id":"<id or null>","delay_days":number,"confidence":0..1}. "delay_days" = extra days of slip stated or implied (default 1 for blockers).`,
    text
  );
  if (out && ['delay', 'blocker', 'resolved', 'none'].includes(out.kind) && (out.task_id === null || tasks.some((t) => t.id === out.task_id))) {
    const c = Number(out.confidence);
    return {
      kind: out.kind, task_id: out.task_id, delay_days: Math.max(0, Math.min(60, Number(out.delay_days) || (out.kind === 'resolved' ? 0 : 1))),
      confidence: c >= 0 && c <= 1 ? c : 0.5, candidates: scoreTasks(text, tasks).slice(0, 3), reason: modelName(),
    };
  }
  return classifyLocal(text, tasks);
}

export async function riskFromMessage(ev: Ev) {
  if (ev.actor_type === 'agent') return;
  const msg = get('SELECT * FROM messages WHERE id = ? AND org_id = ?', ev.entity_id, ev.org_id);
  if (!msg) return;
  const tasks = projectTasks(ev.org_id, msg.project_id).filter((t) => t.status !== 'done');
  if (!tasks.length) return;
  const cls = await classify(msg.body, tasks);
  if (cls.kind === 'none' || !cls.task_id) return;
  const task = tasks.find((t) => t.id === cls.task_id)!;
  const project = scoped('projects', msg.project_id, ev.org_id);
  const author = msg.author_name || 'someone';
  const settings = orgSettings(ev.org_id);
  const threshold = settings.auto_apply_threshold ?? 0.75;
  const autoOn = settings.auto_apply !== false;

  let ops: Op[];
  let title: string;
  if (cls.kind === 'resolved') {
    if (task.status !== 'blocked') return;
    ops = [{ op: 'set_status', task_id: task.id, status: 'in_progress', reason: null }];
    title = `Unblock ${task.key} ${task.title}`;
  } else {
    const open = get('SELECT * FROM risk_signals WHERE task_id = ? AND status = ?', task.id, 'open');
    if (task.status === 'blocked' && open && open.delay_days === cls.delay_days) return; // nothing new
    const quote = msg.body.length > 160 ? msg.body.slice(0, 157) + '…' : msg.body;
    ops = [
      { op: 'set_status', task_id: task.id, status: 'blocked', reason: quote },
      { op: 'open_signal', task_id: task.id, kind: cls.kind, delay_days: cls.delay_days, source_type: 'message', source_id: msg.id, quote, confidence: cls.confidence },
    ];
    title = `Mark ${task.key} ${task.title} blocked (+${cls.delay_days}d)`;
  }

  const pid = createProposal(ev.org_id, {
    project_id: msg.project_id, kind: cls.kind === 'resolved' ? 'unblock' : 'blocker', title, ops, rationale: cls.reason,
    sources: [{ type: 'message', id: msg.id, author, excerpt: msg.body.slice(0, 300) }], agent: 'risk-agent', requested_by: msg.author_id,
    approver_id: task.assignee_id || project.lead_id, model: cls.reason === modelName() ? modelName() : 'local-rules-v1', prompt_version: PROMPT_VERSION, input: msg.body,
  });

  if (autoOn && cls.confidence >= threshold) {
    applyProposal(ev.org_id, pid, `policy:auto-apply≥${threshold}`);
    const { result } = healthFor(ev.org_id, msg.project_id);
    const text = cls.kind === 'resolved'
      ? `Marked ${task.key} ${task.title} as unblocked from ${author}'s message. Launch health: ${result.status}.`
      : `Flagged ${task.key} ${task.title} as blocked (+${cls.delay_days} day${cls.delay_days === 1 ? '' : 's'}) from ${author}'s message. Launch health: ${result.status}. ${result.headline}`;
    postMessage(ev.org_id, msg.project_id, text, BOT, 'agent', { proposal_id: pid, kind: 'auto-applied', confidence: cls.confidence });
  } else {
    const who = userName(task.assignee_id || project.lead_id) || 'the project lead';
    postMessage(ev.org_id, msg.project_id,
      `Possible ${cls.kind} on ${task.key} ${task.title}${cls.kind !== 'resolved' ? ` (+${cls.delay_days}d)` : ''}, confidence ${Math.round(cls.confidence * 100)}%. Waiting for ${who} to approve.`,
      BOT, 'agent', { proposal_id: pid, kind: 'needs-approval', confidence: cls.confidence });
  }
}

// ───────────────────────── Meetings ─────────────────────────

export async function extractMeeting(orgId: string, projectId: string, titleIn: string, transcript: string, userId: string) {
  if (!transcript?.trim()) throw bad('Paste a transcript');
  scoped('projects', projectId, orgId);
  const members = all('SELECT u.id, u.name, m.team_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ?', orgId);
  const teams = all('SELECT id, name FROM teams WHERE org_id = ? ORDER BY position', orgId);

  let res: ReturnType<typeof extractMeetingLocal> | null = null;
  const out = await llmJson(
    `Extract decisions and action items from a meeting transcript. Members: ${members.map((m) => `${m.id} = ${m.name}`).join('; ')}.
Return {"decisions":[{"text":"","speaker":""}],"actions":[{"text":"imperative task title","owner_id":"<member id or null>","speaker":""}]}. Only include what was actually said.`,
    transcript
  );
  if (out && Array.isArray(out.decisions) && Array.isArray(out.actions)) {
    res = {
      decisions: out.decisions.filter((d: any) => d?.text).map((d: any) => ({ text: String(d.text), speaker: String(d.speaker || '') })),
      actions: out.actions.filter((a: any) => a?.text).map((a: any) => ({ text: String(a.text).slice(0, 120), owner_id: members.some((m) => m.id === a.owner_id) ? a.owner_id : null, speaker: String(a.speaker || '') })),
    };
  }
  const usedModel = res ? modelName() : 'local-rules-v1';
  if (!res) res = extractMeetingLocal(transcript, members);

  const meetingId = uid();
  const title = titleIn?.trim() || `Meeting ${today()}`;
  run('INSERT INTO meetings (id, org_id, project_id, title, transcript, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', meetingId, orgId, projectId, title, transcript, userId, nowIso());
  for (const d of res.decisions) run('INSERT INTO meeting_items (id, org_id, meeting_id, kind, text, speaker) VALUES (?, ?, ?, ?, ?, ?)', uid(), orgId, meetingId, 'decision', d.text, d.speaker);
  for (const a of res.actions) run('INSERT INTO meeting_items (id, org_id, meeting_id, kind, text, owner_id, speaker) VALUES (?, ?, ?, ?, ?, ?, ?)', uid(), orgId, meetingId, 'action', a.text, a.owner_id, a.speaker);
  emit(orgId, projectId, 'meeting.created', 'meeting', meetingId, { type: 'user', id: userId }, { title, decisions: res.decisions.length, actions: res.actions.length });

  let proposalId: string | null = null;
  if (res.actions.length) {
    const warnings: string[] = [];
    const ops: Op[] = res.actions.map((a, i) => {
      const owner = members.find((m) => m.id === a.owner_id);
      const team = teams.find((t) => t.id === owner?.team_id) ?? teams[0];
      const dup = nearestTask(orgId, projectId, a.text);
      if (dup && dup.sim >= 0.8) warnings.push(`"${a.text}" may duplicate "${dup.title}"`);
      return { op: 'create_task', ref: `m${i + 1}`, title: a.text, description: `From meeting "${title}" (${a.speaker})`, team: team.name, assignee_id: a.owner_id, estimate_days: 1, depends_on: [] };
    });
    proposalId = createProposal(orgId, {
      project_id: projectId, kind: 'meeting-actions', title: `${ops.length} action items from "${title}"`, ops, warnings,
      rationale: `${res.decisions.length} decisions and ${res.actions.length} action items extracted.`, sources: [{ type: 'meeting', id: meetingId }],
      agent: 'meeting-agent', requested_by: userId, approver_id: userId, model: usedModel, prompt_version: PROMPT_VERSION, input: transcript,
    });
    run('UPDATE meetings SET proposal_id = ? WHERE id = ?', proposalId, meetingId);
  }
  return { meetingId, proposalId, ...res };
}

// ───────────────────────── Duplicate work detection ─────────────────────────

export function checkDuplicate(ev: Ev) {
  if (ev.type !== 'task.created' || ev.actor_type === 'agent') return;
  const t = get('SELECT * FROM tasks WHERE id = ?', ev.entity_id);
  if (!t) return;
  const s = nearestTask(ev.org_id, t.project_id, t.title, t.id);
  if (!s || s.sim < 0.8) return;
  const other = s;
  const id = uid();
  run('INSERT INTO comments (id, org_id, task_id, author_id, author_type, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, ev.org_id, t.id, BOT.id, 'agent', `Possible duplicate of ${other.key} "${other.title}" (similarity ${s.sim.toFixed(2)}). Dismiss if they're different.`, nowIso());
  emit(ev.org_id, t.project_id, 'comment.created', 'task', t.id, BOT, { comment_id: id, duplicate_of: s.id });
}

// ───────────────────────── Weekly summary ─────────────────────────

export async function weeklySummary(orgId: string, projectId: string, userId: string) {
  const project = scoped('projects', projectId, orgId);
  const { result, tasks } = healthFor(orgId, projectId);
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const evs = all('SELECT type, entity_id, payload FROM events WHERE org_id = ? AND project_id = ? AND created_at >= ?', orgId, projectId, since);
  const name = (id: string) => tasks.find((t) => t.id === id)?.title ?? '?';
  const done = tasks.filter((t) => t.status === 'done' && t.completed_at >= since).map((t) => t.title);
  const blocked = tasks.filter((t) => t.status === 'blocked').map((t) => t.title);
  const facts = {
    project: project.name, status: result.status, on_track_pct: result.onTrackPct, headline: result.headline,
    completed_this_week: done, blocked_now: blocked, at_risk: result.atRiskIds.map(name),
    critical_path: result.criticalPath.map(name), messages: evs.filter((e) => e.type === 'message.created').length,
    agent_actions: evs.filter((e) => e.type === 'proposal.applied').length, projected_finish: result.projectFinish, target: project.target_date,
  };
  const fallback = [
    `Weekly health summary · ${project.name}`,
    `Status: ${result.status} (${result.onTrackPct}% of remaining work on track). ${result.headline}`,
    `Completed this week: ${done.length ? done.join(', ') : 'nothing yet'}.`,
    `Blocked now: ${blocked.length ? blocked.join(', ') : 'none'}.`,
    `Critical path: ${facts.critical_path.join(' → ') || '—'}. Projected finish ${result.projectFinish ?? '—'} vs target ${project.target_date ?? '—'}.`,
    `Activity: ${facts.messages} messages, ${facts.agent_actions} approved agent changes.`,
  ].join('\n');
  const out = await llmJson('Write a short weekly project health summary (max 6 lines, plain text) using ONLY these facts. No new numbers.', JSON.stringify(facts));
  const allowed = new Set(numbersIn(JSON.stringify(facts)));
  const text = typeof out?.summary === 'string' && numbersIn(out.summary).every((n) => allowed.has(n)) ? out.summary : fallback;
  postMessage(orgId, projectId, text, { ...BOT, onBehalfOf: userId }, 'agent', { kind: 'weekly-summary' });
  return text;
}

export const aiInfo = () => ({ provider: provider(), model: modelName() });
export { json };
