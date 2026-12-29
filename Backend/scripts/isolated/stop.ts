/**
 * ORG 12.1A: stop the isolated environment started by `npm run isolated:start`.
 * Stops only the processes recorded in Backend/.isolated/state.json (the orchestrator and its own
 * children); nothing else is touched.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { STATE_DIR, STATE_FILE } from './config';

const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

async function main() {
    if (!fs.existsSync(STATE_FILE)) { console.log('[isolated] nothing is running (no state file).'); return; }
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (alive(state.orchestratorPid)) {
        fs.writeFileSync(path.join(STATE_DIR, 'stop.request'), String(Date.now()));
        const deadline = Date.now() + 20_000;
        while (alive(state.orchestratorPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    }
    // Anything left of what we started (recorded pids only).
    for (const pid of [...Object.values(state.children ?? {}), state.orchestratorPid] as number[]) {
        if (!alive(pid)) continue;
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(pid, 'SIGTERM');
    }
    fs.rmSync(STATE_FILE, { force: true });
    console.log('[isolated] stopped.');
}

main().catch((e) => { console.error(e); process.exit(1); });
