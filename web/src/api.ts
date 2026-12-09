import { useEffect, useRef, useState, useCallback } from 'react';

export async function api<T = any>(path: string, opts: { method?: string; body?: any } = {}): Promise<T> {
  const r = await fetch('/api' + path, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers: opts.body !== undefined || (opts.method && opts.method !== 'GET') ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : opts.method && opts.method !== 'GET' ? '{}' : undefined,
    credentials: 'same-origin',
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.error || r.statusText);
  return j as T;
}

/** Load data and refetch on demand. */
export function useLoad<T>(fn: () => Promise<T>, deps: any[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const reload = useCallback(() => {
    const n = ++seq.current;
    return fn().then((d) => { if (n === seq.current) { setData(d); setError(null); } }).catch((e) => n === seq.current && setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { data, error, reload, setData };
}

/** One WebSocket per tab: join a project room, get "changed"/"health"/"presence"/"notification" pushes. */
type Listener = (m: any) => void;
let ws: WebSocket | null = null;
let room: string | null = null;
const listeners = new Set<Listener>();
let retry = 0;

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { retry = 0; if (room) ws!.send(JSON.stringify({ type: 'join', projectId: room })); listeners.forEach((l) => l({ type: 'connected' })); };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); listeners.forEach((l) => l(m)); };
  ws.onclose = () => { listeners.forEach((l) => l({ type: 'disconnected' })); setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++)); };
}

export function useSocket(projectId: string | null, onMessage: Listener) {
  const ref = useRef(onMessage);
  ref.current = onMessage;
  useEffect(() => {
    if (!ws) connect();
    const l: Listener = (m) => ref.current(m);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  useEffect(() => {
    if (!projectId) return;
    room = projectId;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'join', projectId }));
  }, [projectId]);
}

export const initials = (name = '') => name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
export const timeAgo = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
};
export const fmtDate = (d?: string | null) => (d ? new Date(d + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—');
