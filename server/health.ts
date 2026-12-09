import { dayNum, fromDayNum, localDayNum } from './util.ts';

/**
 * Health engine: deterministic. Every number on the project header comes
 * from here (status, % on track, impacted tasks, critical path). AI only
 * puts words around these facts and is validated against them.
 */

export type HTask = {
  id: string;
  key?: string;
  title: string;
  status: 'todo' | 'in_progress' | 'blocked' | 'done';
  estimate_days: number;
  progress?: number;
  start_date?: string | null;
  due_date?: string | null;
  completed_at?: string | null;
};
export type HInput = {
  today: string;
  targetDate?: string | null;
  tasks: HTask[];
  deps: [taskId: string, dependsOn: string][];
  /** Expected extra days for blocked tasks, from open risk signals. */
  delays?: Record<string, number>;
  thresholds?: { offTrackDays: number };
};
export type HTaskOut = { finish: string; finishDay: number; atRisk: boolean; slack: number | null; delay: number; remaining: number };
export type HResult = {
  status: 'On track' | 'At risk' | 'Off track' | 'No plan';
  onTrackPct: number;
  projectFinish: string | null;
  targetDate: string | null;
  projectSlack: number | null;
  tasks: Record<string, HTaskOut>;
  criticalPath: string[];
  focusTaskId: string | null;
  atRiskIds: string[];
  impacts: { taskId: string; count: number; ids: string[] }[];
  topBlocker: { taskId: string; count: number; ids: string[] } | null;
  openCount: number;
  headline: string;
  brief: string;
};

const DEFAULT_BLOCK_DELAY = 1;

/** "Auth service" → "Auth", "Payments API" → "Payments". */
export function shortName(title: string) {
  const s = title.replace(/\s+(service|api|task|work|screens?|flow|page)$/i, '').trim();
  return s || title;
}

function schedule(input: HInput, overrideDelay?: { taskId: string; delay: number }) {
  const today = dayNum(input.today);
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const deps = new Map<string, string[]>();
  for (const [a, b] of input.deps) {
    if (!byId.has(a) || !byId.has(b) || a === b) continue;
    if (!deps.has(a)) deps.set(a, []);
    deps.get(a)!.push(b);
  }
  const out: Record<string, HTaskOut & { startDay: number; boundBy: string | null }> = {};
  const visiting = new Set<string>();

  const visit = (id: string): number => {
    if (out[id]) return out[id].finishDay;
    const t = byId.get(id)!;
    if (visiting.has(id)) return today; // cycle guard: ignore back edge
    visiting.add(id);
    const progress = Math.min(1, Math.max(0, t.progress ?? 0));
    const remaining = t.status === 'done' ? 0 : Math.max(0, (t.estimate_days || 0) * (1 - progress));
    let delay = 0;
    if (t.status === 'blocked') delay = input.delays?.[id] ?? DEFAULT_BLOCK_DELAY;
    if (overrideDelay && overrideDelay.taskId === id) delay = overrideDelay.delay;

    let startDay = Math.max(today, t.start_date ? dayNum(t.start_date) : today);
    let boundBy: string | null = null;
    for (const d of deps.get(id) || []) {
      const f = visit(d);
      if (f > startDay || (f === startDay && boundBy === null && f > today)) { startDay = f; boundBy = d; }
    }
    let finishDay: number;
    if (t.status === 'done') finishDay = t.completed_at ? localDayNum(t.completed_at) : today;
    else finishDay = startDay + remaining + delay;
    finishDay = Math.ceil(finishDay - 1e-9);
    const due = t.due_date ? dayNum(t.due_date) : null;
    const atRisk = t.status !== 'done' && due !== null && finishDay > due;
    out[id] = { finish: fromDayNum(finishDay), finishDay, atRisk, slack: due === null ? null : due - finishDay, delay, remaining, startDay, boundBy };
    visiting.delete(id);
    return finishDay;
  };
  for (const t of input.tasks) visit(t.id);
  return { out, deps };
}

export function computeHealth(input: HInput): HResult {
  const open = input.tasks.filter((t) => t.status !== 'done');
  const base: HResult = {
    status: 'No plan', onTrackPct: 100, projectFinish: null, targetDate: input.targetDate ?? null, projectSlack: null, tasks: {},
    criticalPath: [], focusTaskId: null, atRiskIds: [], impacts: [], topBlocker: null, openCount: open.length,
    headline: 'No plan yet. Paste a brief to generate one.', brief: 'No plan yet.',
  };
  if (!input.tasks.length) return base;

  const { out, deps } = schedule(input);
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const atRiskIds = open.filter((t) => out[t.id].atRisk).map((t) => t.id);

  // % on track: share of remaining work (by estimate) that is not at risk.
  const total = open.reduce((s, t) => s + out[t.id].remaining, 0);
  const ok = open.filter((t) => !out[t.id].atRisk).reduce((s, t) => s + out[t.id].remaining, 0);
  const onTrackPct = total > 0 ? Math.round((100 * ok) / total) : 100;

  // Project finish and slack against the target date.
  const finishDay = Math.max(...input.tasks.map((t) => out[t.id].finishDay));
  const projectSlack = input.targetDate ? dayNum(input.targetDate) - finishDay : null;

  // Critical path: walk back from the latest-finishing open task along binding dependencies.
  const chainLen = (id: string) => { let n = 0; for (let c: string | null = id; c && n < 1000; c = out[c].boundBy) n++; return n; };
  const last = [...open].sort((a, b) => out[b.id].finishDay - out[a.id].finishDay || chainLen(b.id) - chainLen(a.id))[0];
  const criticalPath: string[] = [];
  for (let cur: string | null = last?.id ?? null; cur; cur = out[cur].boundBy) criticalPath.unshift(cur);
  const focusTaskId = criticalPath.find((id) => byId.get(id)!.status !== 'done') ?? null;

  // Downstream impact of each delayed task: descendants that are at risk only because of it.
  const dependents = new Map<string, string[]>();
  for (const [a, list] of deps) for (const b of list) { if (!dependents.has(b)) dependents.set(b, []); dependents.get(b)!.push(a); }
  const descendants = (id: string) => {
    const seen = new Set<string>(); const stack = [...(dependents.get(id) || [])];
    while (stack.length) { const x = stack.pop()!; if (seen.has(x)) continue; seen.add(x); stack.push(...(dependents.get(x) || [])); }
    return [...seen];
  };
  const impacts = open
    .filter((t) => out[t.id].delay > 0)
    .map((t) => {
      const cf = schedule(input, { taskId: t.id, delay: 0 }).out;
      const ids = descendants(t.id).filter((d) => out[d].atRisk && !cf[d].atRisk);
      return { taskId: t.id, count: ids.length, ids };
    })
    .sort((a, b) => b.count - a.count);
  const topBlocker = impacts.find((i) => i.count > 0) ?? null;

  const offTrack = input.thresholds?.offTrackDays ?? 3;
  let status: HResult['status'] = 'On track';
  if (projectSlack !== null && projectSlack < -offTrack) status = 'Off track';
  else if ((projectSlack !== null && projectSlack < 0) || atRiskIds.length) status = 'At risk';

  let headline: string;
  if (!open.length) headline = 'All tasks done.';
  else if (topBlocker) {
    const n = topBlocker.count;
    headline = `${shortName(byId.get(topBlocker.taskId)!.title)} delay pushes ${n} dependent task${n === 1 ? '' : 's'}.`;
  } else if (atRiskIds.length) headline = `${atRiskIds.length} task${atRiskIds.length === 1 ? ' is' : 's are'} behind schedule.`;
  else headline = `All ${open.length} open tasks on schedule.`;

  const brief = focusTaskId ? `${shortName(byId.get(focusTaskId)!.title)} is the critical path this week.` : 'Nothing left on the critical path.';

  return {
    status, onTrackPct, projectFinish: fromDayNum(finishDay), targetDate: input.targetDate ?? null, projectSlack,
    tasks: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { finish: v.finish, finishDay: v.finishDay, atRisk: v.atRisk, slack: v.slack, delay: v.delay, remaining: v.remaining }])),
    criticalPath, focusTaskId, atRiskIds, impacts, topBlocker, openCount: open.length, headline, brief,
  };
}

/** Forward pass used when a plan is approved: start/due dates from estimates and dependencies. */
export function scheduleNew(today: string, items: { ref: string; estimate_days: number; depends_on: string[] }[]) {
  const t0 = dayNum(today);
  const byRef = new Map(items.map((i) => [i.ref, i]));
  const res: Record<string, { start: string; due: string }> = {};
  const fin: Record<string, number> = {};
  const seen = new Set<string>();
  const visit = (ref: string): number => {
    if (fin[ref] !== undefined) return fin[ref];
    if (seen.has(ref)) return t0;
    seen.add(ref);
    const it = byRef.get(ref)!;
    let start = t0;
    for (const d of it.depends_on) if (byRef.has(d)) start = Math.max(start, visit(d));
    const f = Math.ceil(start + Math.max(0.5, it.estimate_days || 1) - 1e-9);
    fin[ref] = f;
    res[ref] = { start: fromDayNum(start), due: fromDayNum(f) };
    return f;
  };
  items.forEach((i) => visit(i.ref));
  return res;
}
