import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeHealth, scheduleNew, type HTask } from '../server/health.ts';
import { addDays } from '../server/util.ts';

const T = '2026-12-08';
const task = (id: string, title: string, est: number, dueIn: number, extra: Partial<HTask> = {}): HTask =>
  ({ id, title, status: 'todo', estimate_days: est, start_date: T, due_date: addDays(T, dueIn), ...extra });

// The slide's launch plan: Auth → Payments → App integration → Mobile onboarding, plus 3 independent tasks.
const plan = () => ({
  today: T, targetDate: addDays(T, 9),
  tasks: [
    task('ac', 'Acceptance criteria', 3, 3), task('mo', 'Mobile onboarding', 2, 8), task('au', 'Auth service', 2, 2),
    task('pa', 'Payments API', 2, 4), task('ap', 'App integration', 2, 6), task('lp', 'Landing page', 6, 6), task('lc', 'Launch creatives', 8, 8),
  ],
  deps: [['pa', 'au'], ['ap', 'pa'], ['mo', 'ap']] as [string, string][],
});

test('plan on schedule: On track, 100%, Auth is the critical path', () => {
  const h = computeHealth(plan());
  assert.equal(h.status, 'On track');
  assert.equal(h.onTrackPct, 100);
  assert.deepEqual(h.criticalPath, ['au', 'pa', 'ap', 'mo']);
  assert.equal(h.brief, 'Auth is the critical path this week.');
  assert.equal(h.projectSlack, 1);
});

test('Auth blocked +2 days: At risk, 68%, pushes 3 dependent tasks (the slide)', () => {
  const p = plan();
  p.tasks.find((t) => t.id === 'au')!.status = 'blocked';
  const h = computeHealth({ ...p, delays: { au: 2 } });
  assert.equal(h.status, 'At risk');
  assert.equal(h.onTrackPct, 68); // (3+6+8) / (3+2+2+2+2+6+8) = 17/25
  assert.equal(h.headline, 'Auth delay pushes 3 dependent tasks.');
  assert.deepEqual(h.topBlocker!.ids.sort(), ['ap', 'mo', 'pa']);
  assert.deepEqual(h.atRiskIds.sort(), ['ap', 'au', 'mo', 'pa']);
  assert.equal(h.tasks.mo.finish, addDays(T, 10));
});

test('a long slip goes Off track', () => {
  const p = plan();
  p.tasks.find((t) => t.id === 'au')!.status = 'blocked';
  assert.equal(computeHealth({ ...p, delays: { au: 6 } }).status, 'Off track');
});

test('done tasks drop out of remaining work', () => {
  const p = plan();
  for (const t of p.tasks) if (t.id !== 'lc') { t.status = 'done'; t.completed_at = `${T}T10:00:00.000Z`; }
  const h = computeHealth(p);
  assert.equal(h.openCount, 1);
  assert.equal(h.onTrackPct, 100);
  assert.equal(h.focusTaskId, 'lc');
});

test('cycles do not hang the engine', () => {
  const h = computeHealth({ today: T, tasks: [task('a', 'A', 1, 5), task('b', 'B', 1, 5)], deps: [['a', 'b'], ['b', 'a']] });
  assert.equal(h.openCount, 2);
});

test('empty project', () => {
  assert.equal(computeHealth({ today: T, tasks: [], deps: [] }).status, 'No plan');
});

test('scheduleNew lays out dates from estimates and dependencies', () => {
  const s = scheduleNew(T, [{ ref: 'a', estimate_days: 2, depends_on: [] }, { ref: 'b', estimate_days: 3, depends_on: ['a'] }]);
  assert.deepEqual(s.b, { start: addDays(T, 2), due: addDays(T, 5) });
});

test('5,000-task project recomputes in well under a second', () => {
  const tasks: HTask[] = []; const deps: [string, string][] = [];
  for (let i = 0; i < 5000; i++) { tasks.push(task('t' + i, 'Task ' + i, 1 + (i % 3), 30 + (i % 50))); if (i % 10) deps.push(['t' + i, 't' + (i - 1)]); }
  const t0 = performance.now();
  computeHealth({ today: T, targetDate: addDays(T, 60), tasks, deps });
  assert.ok(performance.now() - t0 < 1000);
});
