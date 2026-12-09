import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.ts';
import { resetDemo } from '../server/seed.ts';
import { registerWorkers } from '../server/workers.ts';
import { settle } from '../server/events.ts';

// Resets the demo workspace (stop the server first, or use "Reset demo" in the app).
openDb(process.env.DB_PATH || fileURLToPath(new URL('../data/workos.db', import.meta.url)));
registerWorkers();
resetDemo();
await settle();
console.log('Demo workspace reset. Start the app with: npm start');
