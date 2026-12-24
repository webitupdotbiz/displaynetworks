import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const compile = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'server'], {
  stdio: 'inherit',
});
if (compile.error) throw compile.error;
if (compile.status !== 0) process.exit(compile.status ?? 1);

const directory = await mkdtemp(join(tmpdir(), 'displaynetworks-e2e-'));
const server = spawn(process.execPath, ['dist/server/app.js'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'e2e',
    PORT: '4311',
    LOWDB_PATH: join(directory, 'database.jsonl'),
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.kill(signal));
}

server.on('error', error => console.error('E2E server failed to start:', error));
server.on('close', async (code, signal) => {
  await rm(directory, { recursive: true, force: true });
  process.exitCode = signal ? 0 : (code ?? 1);
});
