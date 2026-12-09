/**
 * Slide metrics: "100k+ workspace objects indexed" and "<1s semantic search".
 * Seeds 100,000 objects (tasks, messages, docs, meetings) into a throwaway
 * in-memory workspace, builds the hybrid index, then times 300 queries.
 *   npm run bench            (N=100000)
 *   npm run bench -- 250000
 */
import { openDb, run, D } from '../server/db.ts';
import { rebuild, search } from '../server/search.ts';

const N = Number(process.argv[2] || 100_000);
openDb(':memory:');
const words = 'auth service payments api checkout mobile onboarding landing page pricing faq refunds session tokens sso latency deploy migration database index cache queue worker retry webhook invoice billing dashboard analytics report launch campaign social email creative copy design review security audit roles permissions search vector embedding meeting decision action deadline blocker risk estimate sprint backlog'.split(' ');
const pick = (i: number, n: number) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 13 + (i >> k)) % words.length]).join(' ');
const types = ['task', 'message', 'doc', 'meeting'];

console.log(`Seeding ${N.toLocaleString()} objects…`);
let t0 = performance.now();
D().exec('BEGIN');
for (let i = 0; i < N; i++) {
  const type = types[i % 4];
  run('INSERT INTO search_chunks (id, org_id, project_id, source_type, source_id, title, text, link, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    `${type}:${i}`, 'bench', 'p' + (i % 20), type, String(i), `${type} ${i} ${pick(i, 3)}`, pick(i + 1, type === 'message' ? 14 : 40), '#', '');
}
D().exec('COMMIT');
console.log(`  seeded in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

t0 = performance.now();
const live = rebuild('bench');
console.log(`Indexed ${live.toLocaleString()} objects (BM25 + 256-d vectors) in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

const queries = ['who is blocked on auth', 'payments webhook retry', 'pricing faq landing page', 'session tokens sso', 'launch campaign email creative', 'database migration risk', 'refunds checkout edge cases', 'meeting decision deadline'];
const times: number[] = [];
for (let i = 0; i < 300; i++) {
  const s = performance.now();
  search('bench', queries[i % queries.length] + (i % 3 ? '' : ' ' + words[i % words.length]), 10);
  times.push(performance.now() - s);
}
times.sort((a, b) => a - b);
const p = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))].toFixed(1);
console.log(`Search over ${live.toLocaleString()} objects, 300 queries: p50 ${p(0.5)} ms · p95 ${p(0.95)} ms · p99 ${p(0.99)} ms`);
console.log(Number(p(0.95)) < 1000 ? '✔ p95 under 1 s target' : '✖ p95 above 1 s target');
