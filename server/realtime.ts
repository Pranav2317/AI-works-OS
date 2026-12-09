import type { Server, IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { get } from './db.ts';
import { sessionFromCookie } from './auth.ts';

/**
 * Realtime: one WebSocket per tab, rooms per project. Server-authoritative:
 * clients get "changed" pings (then refetch) and presence lists. Room access
 * is checked against the session's org on join.
 */

type Client = { ws: WebSocket; userId: string; orgId: string; name: string; color: string; projectId: string | null };
const rooms = new Map<string, Set<Client>>();

const roomKey = (orgId: string, projectId: string) => `${orgId}:${projectId}`;

function presence(orgId: string, projectId: string) {
  const seen = new Map<string, { id: string; name: string; color: string }>();
  for (const c of rooms.get(roomKey(orgId, projectId)) || []) seen.set(c.userId, { id: c.userId, name: c.name, color: c.color });
  broadcast(orgId, projectId, { type: 'presence', users: [...seen.values()] });
}

export function broadcast(orgId: string, projectId: string, msg: any) {
  const set = rooms.get(roomKey(orgId, projectId));
  if (!set) return;
  const data = JSON.stringify(msg);
  for (const c of set) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
}

/** Org-wide message (e.g. a new notification) to one user's open tabs. */
export function sendToUser(orgId: string, userId: string, msg: any) {
  const data = JSON.stringify(msg);
  for (const set of rooms.values()) for (const c of set) if (c.orgId === orgId && c.userId === userId && c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
}

export function attachRealtime(server: Server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    if (!req.url?.startsWith('/ws')) return socket.destroy();
    const s = sessionFromCookie(req.headers.cookie);
    if (!s) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c: Client = { ws, userId: s.user.id, orgId: s.orgId, name: s.user.name, color: s.user.color, projectId: null };
      const leave = () => {
        if (!c.projectId) return;
        const k = roomKey(c.orgId, c.projectId);
        rooms.get(k)?.delete(c);
        const pid = c.projectId; c.projectId = null;
        presence(c.orgId, pid);
      };
      ws.on('message', (raw) => {
        let m: any; try { m = JSON.parse(String(raw)); } catch { return; }
        if (m.type === 'join' && typeof m.projectId === 'string') {
          if (!get('SELECT 1 FROM projects WHERE id = ? AND org_id = ?', m.projectId, c.orgId)) return ws.send(JSON.stringify({ type: 'error', error: 'Not found' }));
          leave();
          c.projectId = m.projectId;
          const k = roomKey(c.orgId, m.projectId);
          if (!rooms.has(k)) rooms.set(k, new Set());
          rooms.get(k)!.add(c);
          presence(c.orgId, m.projectId);
        }
        if (m.type === 'ping') ws.send('{"type":"pong"}');
      });
      ws.on('close', leave);
    });
  });
  return wss;
}
