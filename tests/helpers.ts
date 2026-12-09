import { createServer, type Server } from 'node:http';
import { openDb } from '../server/db.ts';
import { createHandler } from '../server/app.ts';
import { registerWorkers } from '../server/workers.ts';
import { settle } from '../server/events.ts';
import { resetDemo } from '../server/seed.ts';

process.env.LLM_PROVIDER = 'local';
process.env.DEV_LOGIN = 'true';

/** Fresh in-memory workspace + a real HTTP server on a random port. */
export async function boot() {
  openDb(':memory:');
  registerWorkers();
  const ids = resetDemo();
  await settle();
  const server: Server = createServer(createHandler());
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://localhost:${(server.address() as any).port}`;
  return { ids, base, close: () => new Promise((r) => server.close(r)) };
}

/** A signed-in API client for one user. */
export async function client(base: string, email: string) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: any) => {
    const res = await fetch(base + '/api' + path, {
      method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: any) => call('POST', p, b),
    patch: (p: string, b?: any) => call('PATCH', p, b),
    del: (p: string) => call('DELETE', p),
  };
}

export { settle };
