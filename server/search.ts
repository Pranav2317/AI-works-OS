import { all, run } from './db.ts';
import { tokens, nowIso } from './util.ts';

/**
 * Workspace search: hybrid keyword (BM25) + vector (cosine) ranking merged
 * with reciprocal-rank fusion, one in-memory index per org, persisted as
 * search_chunks rows. Vectors are local hashed embeddings (no API needed);
 * swap embed() for a hosted embedding model if you want.
 */

const DIM = 256;

function fnv(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export function embed(toks: string[]): Float32Array {
  const v = new Float32Array(DIM);
  const add = (t: string, w: number) => { const h = fnv(t); v[h % DIM] += (h >>> 16) & 1 ? w : -w; };
  toks.forEach((t, i) => { add(t, 1); if (t.length > 4) add(t.slice(0, 4), 0.35); if (i) add(toks[i - 1] + '_' + t, 0.5); });
  let n = 0; for (let i = 0; i < DIM; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1; for (let i = 0; i < DIM; i++) v[i] /= n;
  return v;
}
export function cosine(a: Float32Array, b: Float32Array) { let s = 0; for (let i = 0; i < DIM; i++) s += a[i] * b[i]; return s; }

type Doc = { id: string; project_id: string; source_type: string; source_id: string; title: string; text: string; link: string; tf: Map<string, number>; len: number; vec: Float32Array; alive: boolean };
type Index = { docs: Doc[]; byId: Map<string, number>; postings: Map<string, number[]>; totalLen: number; live: number };

const indexes = new Map<string, Index>();
const newIndex = (): Index => ({ docs: [], byId: new Map(), postings: new Map(), totalLen: 0, live: 0 });

function addToIndex(ix: Index, row: { id: string; project_id: string; source_type: string; source_id: string; title: string; text: string; link: string }) {
  const old = ix.byId.get(row.id);
  if (old !== undefined && ix.docs[old].alive) { ix.docs[old].alive = false; ix.totalLen -= ix.docs[old].len; ix.live--; }
  const toks = tokens(`${row.title} ${row.title} ${row.text}`);
  const tf = new Map<string, number>();
  for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
  const slot = ix.docs.length;
  ix.docs.push({ ...row, tf, len: toks.length, vec: embed(toks), alive: true });
  ix.byId.set(row.id, slot);
  ix.totalLen += toks.length; ix.live++;
  for (const t of tf.keys()) { let p = ix.postings.get(t); if (!p) ix.postings.set(t, (p = [])); p.push(slot); }
}

function ensure(orgId: string): Index {
  let ix = indexes.get(orgId);
  if (!ix) {
    ix = newIndex();
    for (const r of all('SELECT * FROM search_chunks WHERE org_id = ?', orgId)) addToIndex(ix, r);
    indexes.set(orgId, ix);
  }
  return ix;
}

export function resetSearch() { indexes.clear(); }

export function upsertChunk(orgId: string, c: { project_id: string; source_type: string; source_id: string; title: string; text: string; link: string }) {
  const id = `${c.source_type}:${c.source_id}`;
  run(
    `INSERT INTO search_chunks (id, org_id, project_id, source_type, source_id, title, text, link, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, text = excluded.text, link = excluded.link, updated_at = excluded.updated_at`,
    id, orgId, c.project_id, c.source_type, c.source_id, c.title, c.text, c.link, nowIso()
  );
  if (indexes.has(orgId)) addToIndex(indexes.get(orgId)!, { id, ...c });
}

/** Bulk build for benchmarks: rows must already be in search_chunks. */
export function rebuild(orgId: string) { indexes.delete(orgId); return ensure(orgId).live; }

export type Hit = { id: string; source_type: string; source_id: string; project_id: string; title: string; snippet: string; link: string; score: number };

export function search(orgId: string, q: string, limit = 10): Hit[] {
  const ix = ensure(orgId);
  const qt = [...new Set(tokens(q))];
  if (!qt.length || !ix.live) return [];
  const N = ix.live, avg = ix.totalLen / N, k1 = 1.2, b = 0.75;

  // BM25
  const bm = new Map<number, number>();
  for (const t of qt) {
    const p = ix.postings.get(t); if (!p) continue;
    const live = p.filter((s) => ix.docs[s].alive);
    const idf = Math.log(1 + (N - live.length + 0.5) / (live.length + 0.5));
    for (const s of live) {
      const d = ix.docs[s]; const f = d.tf.get(t)!;
      bm.set(s, (bm.get(s) || 0) + idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg))));
    }
  }
  const kw = [...bm.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50).map((e) => e[0]);

  // Vector: brute-force cosine, keep top 50.
  const qv = embed(tokens(q));
  const top: [number, number][] = [];
  for (let s = 0; s < ix.docs.length; s++) {
    const d = ix.docs[s]; if (!d.alive) continue;
    const c = cosine(qv, d.vec);
    if (top.length < 50) { top.push([s, c]); if (top.length === 50) top.sort((a, b) => b[1] - a[1]); }
    else if (c > top[49][1]) { top[49] = [s, c]; top.sort((a, b) => b[1] - a[1]); }
  }
  const vec = top.sort((a, b) => b[1] - a[1]).filter((e) => e[1] > 0.12).map((e) => e[0]);

  // Reciprocal-rank fusion
  const rrf = new Map<number, number>();
  kw.forEach((s, i) => rrf.set(s, (rrf.get(s) || 0) + 1 / (60 + i)));
  vec.forEach((s, i) => rrf.set(s, (rrf.get(s) || 0) + 1 / (60 + i)));
  return [...rrf.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([s, score]) => {
    const d = ix.docs[s];
    return { id: d.id, source_type: d.source_type, source_id: d.source_id, project_id: d.project_id, title: d.title, snippet: snippet(d.text, qt), link: d.link, score: +score.toFixed(4) };
  });
}

/** Nearest items by vector only (used for duplicate detection and task matching). */
export function similar(orgId: string, text: string, filter: (h: { source_type: string; project_id: string; source_id: string }) => boolean, limit = 5) {
  const ix = ensure(orgId);
  const qv = embed(tokens(text));
  const res: { source_id: string; title: string; sim: number }[] = [];
  for (const d of ix.docs) if (d.alive && filter(d)) res.push({ source_id: d.source_id, title: d.title, sim: cosine(qv, d.vec) });
  return res.sort((a, b) => b.sim - a.sim).slice(0, limit);
}

function snippet(text: string, qt: string[]) {
  const s = text.replace(/\s+/g, ' ').trim();
  const low = s.toLowerCase();
  let at = -1;
  for (const t of qt) { const i = low.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const from = Math.max(0, at - 60);
  return (from > 0 ? '…' : '') + s.slice(from, from + 180) + (s.length > from + 180 ? '…' : '');
}
