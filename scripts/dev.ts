import { spawn } from 'node:child_process';

// Dev mode: API with --watch on :3000 and Vite with hot reload on :5173.
const procs = [
  spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--watch', 'server/index.ts'], { stdio: 'inherit' }),
  spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vite'], { stdio: 'inherit', shell: process.platform === 'win32' }),
];
const stop = () => { procs.forEach((p) => p.kill()); process.exit(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
console.log('\n  Dev: open http://localhost:5173 (API on :3000)\n');
