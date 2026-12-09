import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { openDb, get } from './db.ts';
import { createHandler } from './app.ts';
import { attachRealtime } from './realtime.ts';
import { registerWorkers, deadlineTick } from './workers.ts';
import { drain } from './events.ts';
import { resetDemo } from './seed.ts';
import { aiInfo } from './ai/agents.ts';

// Minimal .env loader (no dependency).
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const dbPath = process.env.DB_PATH || fileURLToPath(new URL('../data/workos.db', import.meta.url));
openDb(dbPath);
registerWorkers();
if (!get('SELECT 1 FROM orgs LIMIT 1')) { console.log('First run: seeding demo workspace…'); resetDemo(); }
drain();
setInterval(deadlineTick, 60_000).unref();
deadlineTick();

const port = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7) || process.env.PORT || 3000);
const server = createServer(createHandler());
attachRealtime(server);
server.listen(port, () => {
  const ai = aiInfo();
  console.log(`\n  AI Work OS running →  http://localhost:${port}\n`);
  console.log(`  AI engine: ${ai.provider} (${ai.model})   DB: ${dbPath}\n`);
});
