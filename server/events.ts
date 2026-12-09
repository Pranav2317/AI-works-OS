import { all, get, run, kvGet, kvSet } from './db.ts';
import { uid, nowIso } from './util.ts';

/**
 * Event graph = transactional outbox.
 * Every write calls emit() inside the same transaction as the write, so an
 * event exists if and only if the change committed. Consumers (indexer,
 * health engine, chat-risk agent, notifier, realtime broadcaster) read the
 * log in order, and are idempotent per (event_id, consumer). The events
 * table is also the append-only audit trail.
 */

export type ActorType = 'user' | 'agent' | 'integration' | 'system';
export type Actor = {
  type: ActorType;
  id: string;
  name?: string;
  onBehalfOf?: string | null;
  proposalId?: string | null;
  decidedBy?: string | null;
};

export type Ev = {
  seq: number; id: string; org_id: string; project_id: string | null; type: string; entity_type: string; entity_id: string;
  actor_type: ActorType; actor_id: string; actor_name: string | null; on_behalf_of: string | null; proposal_id: string | null;
  decided_by: string | null; payload: any; created_at: string;
};

export function emit(orgId: string, projectId: string | null, type: string, entityType: string, entityId: string, actor: Actor, payload: any = {}) {
  const id = uid();
  run(
    `INSERT INTO events (id, org_id, project_id, type, entity_type, entity_id, actor_type, actor_id, actor_name, on_behalf_of, proposal_id, decided_by, payload, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, orgId, projectId, type, entityType, entityId, actor.type, actor.id, actor.name ?? null, actor.onBehalfOf ?? null,
    actor.proposalId ?? null, actor.decidedBy ?? null, JSON.stringify(payload), nowIso()
  );
  scheduleDrain();
  return id;
}

type Consumer = { name: string; handle: (ev: Ev) => void | Promise<void> };
const consumers: Consumer[] = [];
export function registerConsumer(c: Consumer) {
  if (!consumers.find((x) => x.name === c.name)) consumers.push(c);
}

let draining: Promise<void> | null = null;
let again = false;
let auto = true;
export function setAutoDrain(v: boolean) { auto = v; }

function scheduleDrain() {
  if (auto) setImmediate(() => { drain().catch((e) => console.error('[events] drain failed', e)); });
}

export function drain(): Promise<void> {
  if (draining) { again = true; return draining; }
  draining = (async () => {
    for (;;) {
      const cursor = Number(kvGet('event_cursor') || 0);
      const evs = all<Ev>('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT 200', cursor);
      if (!evs.length) break;
      for (const ev of evs) {
        ev.payload = JSON.parse((ev.payload as any) || '{}');
        for (const c of consumers) {
          if (get('SELECT 1 FROM event_consumers WHERE event_id = ? AND consumer = ?', ev.id, c.name)) continue;
          let error: string | null = null;
          try { await c.handle(ev); } catch (e: any) {
            error = String(e?.stack || e);
            console.error(`[consumer:${c.name}] ${ev.type}`, e);
          }
          run('INSERT OR IGNORE INTO event_consumers (event_id, consumer, error) VALUES (?, ?, ?)', ev.id, c.name, error);
        }
        kvSet('event_cursor', String(ev.seq));
      }
    }
  })().finally(() => {
    draining = null;
    if (again) { again = false; scheduleDrain(); }
  });
  return draining;
}

/** Wait until every committed event has been processed by every consumer. */
export async function settle() {
  for (let i = 0; i < 50; i++) {
    await drain();
    const cursor = Number(kvGet('event_cursor') || 0);
    if (!get('SELECT 1 FROM events WHERE seq > ?', cursor) && !draining) return;
  }
}

export function resetCursor() { kvSet('event_cursor', String(get<{ m: number }>('SELECT COALESCE(MAX(seq),0) AS m FROM events')!.m)); }
