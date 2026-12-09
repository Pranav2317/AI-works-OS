import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Storage: SQLite (built into Node, zero setup).
 * Tenant isolation: every tenant table has org_id, and every query in the
 * app goes through org-scoped helpers (see scoped() and the tenancy tests).
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS orgs (id TEXT PRIMARY KEY, slug TEXT UNIQUE, name TEXT, settings TEXT DEFAULT '{}', inbound_token TEXT);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, color TEXT, github_login TEXT);
CREATE TABLE IF NOT EXISTS memberships (org_id TEXT, user_id TEXT, role TEXT, team_id TEXT, title TEXT, PRIMARY KEY (org_id, user_id));
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT, org_id TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, org_id TEXT, name TEXT);
CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, org_id TEXT, workspace_id TEXT, name TEXT, position INTEGER);
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, org_id TEXT, workspace_id TEXT, key TEXT, name TEXT, target_date TEXT,
  lead_id TEXT, task_seq INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, team_id TEXT, key TEXT, title TEXT, description TEXT,
  assignee_id TEXT, status TEXT, blocked_since TEXT, blocked_reason TEXT, estimate_days REAL, progress REAL DEFAULT 0,
  start_date TEXT, due_date TEXT, completed_at TEXT, version INTEGER DEFAULT 1, position INTEGER, created_at TEXT);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks (org_id, project_id);
CREATE TABLE IF NOT EXISTS task_deps (org_id TEXT, task_id TEXT, depends_on TEXT, PRIMARY KEY (task_id, depends_on));
CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, org_id TEXT, task_id TEXT, author_id TEXT, author_type TEXT, body TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, author_id TEXT, author_type TEXT, author_name TEXT,
  body TEXT, source TEXT, meta TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS messages_project ON messages (org_id, project_id, created_at);
CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, title TEXT, body TEXT, kind TEXT, updated_by TEXT, updated_at TEXT, version INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, title TEXT, transcript TEXT, created_by TEXT, created_at TEXT, proposal_id TEXT);
CREATE TABLE IF NOT EXISTS meeting_items (id TEXT PRIMARY KEY, org_id TEXT, meeting_id TEXT, kind TEXT, text TEXT, owner_id TEXT, speaker TEXT);
CREATE TABLE IF NOT EXISTS risk_signals (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, task_id TEXT, kind TEXT, delay_days REAL,
  source_type TEXT, source_id TEXT, quote TEXT, confidence REAL, status TEXT, prev_status TEXT, proposal_id TEXT,
  created_at TEXT, resolved_at TEXT, resolved_by TEXT);
CREATE TABLE IF NOT EXISTS health_snapshots (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, computed_at TEXT, facts_hash TEXT,
  data TEXT, brief TEXT, brief_source TEXT);
CREATE INDEX IF NOT EXISTS health_project ON health_snapshots (org_id, project_id, computed_at);
CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, kind TEXT, title TEXT, ops TEXT, warnings TEXT,
  rationale TEXT, sources TEXT, status TEXT, agent TEXT, requested_by TEXT, approver_id TEXT, decided_by TEXT, decided_at TEXT,
  model TEXT, prompt_version TEXT, input_hash TEXT, result TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, org_id TEXT, project_id TEXT, type TEXT,
  entity_type TEXT, entity_id TEXT, actor_type TEXT, actor_id TEXT, actor_name TEXT, on_behalf_of TEXT, proposal_id TEXT,
  decided_by TEXT, payload TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS events_org ON events (org_id, seq);
CREATE TABLE IF NOT EXISTS event_consumers (event_id TEXT, consumer TEXT, error TEXT, PRIMARY KEY (event_id, consumer));
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, org_id TEXT, user_id TEXT, kind TEXT, text TEXT, link TEXT,
  dedupe_key TEXT, read_at TEXT, created_at TEXT, UNIQUE (user_id, dedupe_key));
CREATE TABLE IF NOT EXISTS search_chunks (id TEXT PRIMARY KEY, org_id TEXT, project_id TEXT, source_type TEXT, source_id TEXT,
  title TEXT, text TEXT, link TEXT, updated_at TEXT, UNIQUE (source_type, source_id));
CREATE INDEX IF NOT EXISTS chunks_org ON search_chunks (org_id);
CREATE TABLE IF NOT EXISTS external_links (id TEXT PRIMARY KEY, org_id TEXT, task_id TEXT, provider TEXT, external_id TEXT,
  url TEXT, title TEXT, state TEXT, UNIQUE (provider, external_id, task_id));
`;

let db: DatabaseSync | null = null;
const cache = new Map<string, StatementSync>();

export function openDb(file: string) {
  if (db) db.close();
  cache.clear();
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  db.exec(SCHEMA);
  return db;
}

export function D(): DatabaseSync {
  if (!db) throw new Error('Database not opened');
  return db;
}

function stmt(sql: string) {
  let s = cache.get(sql);
  if (!s) { s = D().prepare(sql); cache.set(sql, s); }
  return s;
}
const norm = (p: unknown[]) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)) as any[];

export const all = <T = any>(sql: string, ...p: unknown[]) => stmt(sql).all(...norm(p)) as T[];
export const get = <T = any>(sql: string, ...p: unknown[]) => stmt(sql).get(...norm(p)) as T | undefined;
export const run = (sql: string, ...p: unknown[]) => stmt(sql).run(...norm(p));

let depth = 0;
/** Synchronous transaction; nested calls join the outer one. */
export function tx<T>(fn: () => T): T {
  if (depth > 0) {
    depth++;
    try { return fn(); } finally { depth--; }
  }
  D().exec('BEGIN IMMEDIATE');
  depth = 1;
  try {
    const r = fn();
    D().exec('COMMIT');
    return r;
  } catch (e) {
    D().exec('ROLLBACK');
    throw e;
  } finally {
    depth = 0;
  }
}

export const TENANT_TABLES = [
  'workspaces', 'teams', 'projects', 'tasks', 'task_deps', 'comments', 'messages', 'docs', 'meetings', 'meeting_items',
  'risk_signals', 'health_snapshots', 'proposals', 'events', 'notifications', 'search_chunks', 'external_links', 'memberships',
];

/** Fetch one row of a tenant table by id, only inside the caller's org. 404 otherwise. */
export function scoped<T = any>(table: string, id: string, orgId: string): T {
  if (!TENANT_TABLES.includes(table)) throw new Error(`not a tenant table: ${table}`);
  const row = get<T>(`SELECT * FROM ${table} WHERE id = ? AND org_id = ?`, id, orgId);
  if (!row) {
    const e: any = new Error('Not found');
    e.status = 404;
    throw e;
  }
  return row;
}

export const kvGet = (k: string) => get<{ value: string }>('SELECT value FROM kv WHERE key = ?', k)?.value;
export const kvSet = (k: string, v: string) => run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
