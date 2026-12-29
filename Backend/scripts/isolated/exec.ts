/**
 * ORG 12.1B: run a backend maintenance script against the running isolated environment, never
 * against the developer's .env: the same environment and preload as the isolated backend (local
 * MongoDB replica set, no outside connections, .env never read).
 *
 *   npm run isolated:exec -- src/scripts/notification-index-preflight.ts
 *   npm run isolated:exec -- src/scripts/ensure-indexes.ts
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import { BACKEND_DIR, PRELOAD, STATE_FILE, backendEnv } from './config';

const [script, ...args] = process.argv.slice(2);
if (!script) { console.error('usage: npm run isolated:exec -- <script.ts> [args]'); process.exit(64); }
if (!fs.existsSync(STATE_FILE)) { console.error('[isolated] not running (npm run isolated:start)'); process.exit(1); }
const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
if (!state.ready || !/^mongodb:\/\/127\.0\.0\.1:/.test(state.mongoUri)) { console.error('[isolated] refusing: environment not ready or database not local'); process.exit(1); }

const result = spawnSync(process.execPath, ['--require', PRELOAD, '--import', 'tsx', script, ...args], {
    cwd: BACKEND_DIR, stdio: 'inherit', env: { ...backendEnv(state.mongoUri, state.secrets), ISOLATED_ROLE: 'exec' },
});
process.exit(result.status ?? 1);
