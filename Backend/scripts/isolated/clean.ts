/**
 * ORG 12.1A: remove the disposable resources of the isolated environment: Backend/.isolated (state,
 * logs, recorded outbox) and the mongodb-memory-server temporary folders it created. Refuses while
 * the environment is running. Never touches screenshots or reports.
 */
import fs from 'fs';
import { STATE_DIR, STATE_FILE } from './config';

const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

if (fs.existsSync(STATE_FILE)) {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (alive(state.orchestratorPid)) {
        console.error('[isolated] the environment is running; run npm run isolated:stop first.');
        process.exit(1);
    }
}
if (fs.existsSync(STATE_DIR)) {
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    console.log(`[isolated] removed ${STATE_DIR}`);
} else {
    console.log('[isolated] nothing to clean.');
}
