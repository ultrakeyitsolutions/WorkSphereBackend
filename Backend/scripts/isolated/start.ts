/**
 * ORG 12.1A: start the isolated local environment.
 *
 *   npm run isolated:start            MongoDB (in memory) + Redis adapter + backend + Next.js, seeded
 *   npm run isolated:start -- --no-web     without Next.js
 *   npm run isolated:start -- --no-seed    without the synthetic dataset
 *
 * Runs in the foreground and keeps the disposable services alive until `npm run isolated:stop`
 * (or Ctrl+C). Everything listens on 127.0.0.1; every process runs with scripts/isolated/preload.cjs,
 * which refuses outside configuration and outside connections. State (process ids, ports, the
 * synthetic sign-in details) is written to Backend/.isolated/state.json.
 */
import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { BACKEND_DIR, BACKEND_URL, PORTS, PRELOAD, STATE_DIR, STATE_FILE, WEB_DIR, WEB_URL, backendEnv, newSecrets, webEnv } from './config';
import { LocalRedis } from './local-redis';

const args = process.argv.slice(2);
const withWeb = !args.includes('--no-web');
const withSeed = !args.includes('--no-seed');

const log = (m: string) => console.log(`[isolated] ${m}`);

async function waitFor(url: string, timeoutMs: number, child?: ChildProcess) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child && child.exitCode !== null) throw new Error(`${url}: the process exited with ${child.exitCode}`);
        try {
            const res = await fetch(url);
            if (res.status < 500) return;
        } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`${url} did not answer within ${timeoutMs / 1000}s`);
}

function pipeTo(child: ChildProcess, file: string) {
    const out = fs.createWriteStream(file, { flags: 'a' });
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
}

async function main() {
    if (fs.existsSync(STATE_FILE)) {
        const prev = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
        if (alive(prev.orchestratorPid)) throw new Error(`An isolated environment is already running (pid ${prev.orchestratorPid}). Run npm run isolated:stop first.`);
    }
    fs.mkdirSync(STATE_DIR, { recursive: true });
    for (const f of ['outbox.jsonl', 'blocked.jsonl', 'backend.log', 'web.log', 'seed.log', 'seed.json']) fs.rmSync(path.join(STATE_DIR, f), { force: true });

    log('starting MongoDB (in memory, replica set, 127.0.0.1) …');
    const { MongoMemoryReplSet } = await import('mongodb-memory-server-core');
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ ip: '127.0.0.1', port: PORTS.mongo }] });
    const mongoUri = mongo.getUri('worksphere_isolated');
    if (!/^mongodb:\/\/127\.0\.0\.1:/.test(mongoUri)) throw new Error(`Unexpected MongoDB address ${mongoUri}`);

    log(`starting the Redis adapter on 127.0.0.1:${PORTS.redis} …`);
    const redis = new LocalRedis();
    await redis.listen(PORTS.redis);

    const secrets = newSecrets();
    const env = backendEnv(mongoUri, secrets);
    const children: ChildProcess[] = [];
    const state: Record<string, unknown> = {
        startedAt: new Date().toISOString(), orchestratorPid: process.pid, mongoUri, ports: PORTS, backendUrl: BACKEND_URL, webUrl: withWeb ? WEB_URL : null,
        secrets, children: {} as Record<string, number>,
    };
    const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    save();

    let stopping = false;
    const shutdown = async (code = 0) => {
        if (stopping) return;
        stopping = true;
        log('stopping …');
        for (const c of children) if (c.pid && c.exitCode === null) {
            if (process.platform === 'win32') spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
            else c.kill('SIGTERM');
        }
        await new Promise((r) => setTimeout(r, 1500));
        await redis.close();
        await mongo.stop();
        fs.rmSync(STATE_FILE, { force: true });
        log('stopped; the in-memory database is gone.');
        process.exit(code);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    // `npm run isolated:stop` asks through this file (signals are unreliable on Windows).
    const stopFile = path.join(STATE_DIR, 'stop.request');
    fs.rmSync(stopFile, { force: true });
    setInterval(() => { if (fs.existsSync(stopFile)) { fs.rmSync(stopFile, { force: true }); void shutdown(); } }, 1000).unref();

    try {
        // The seed runs in its own process with the same isolated configuration and preload, so this
        // orchestrator never loads application modules.
        const runSeed = (phase: 'base' | 'organization') => new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, ['--require', PRELOAD, '--import', 'tsx', 'scripts/isolated/seed.ts', phase], {
                cwd: BACKEND_DIR, env: { ...env, ISOLATED_ROLE: `seed-${phase}` }, stdio: ['ignore', 'pipe', 'pipe'],
            });
            pipeTo(child, path.join(STATE_DIR, 'seed.log'));
            child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed ${phase} exited with ${code} (see .isolated/seed.log)`))));
        });
        if (withSeed) {
            log('seeding the synthetic base data …');
            await runSeed('base');
        }

        log(`starting the backend on ${BACKEND_URL} …`);
        const backend = spawn(process.execPath, ['--require', PRELOAD, '--import', 'tsx', 'src/server.ts'], {
            cwd: BACKEND_DIR, env: { ...env, ISOLATED_ROLE: 'backend' }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.push(backend);
        pipeTo(backend, path.join(STATE_DIR, 'backend.log'));
        (state.children as any).backend = backend.pid;
        save();
        await waitFor(`${BACKEND_URL}/health`, 180_000, backend);
        log('backend ready');

        if (withSeed) {
            log('seeding the organization through the API …');
            await runSeed('organization');
        }

        if (withWeb) {
            log(`starting Next.js on ${WEB_URL} (dev server) …`);
            const nextBin = path.join(WEB_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
            // Next rewrites next-env.d.ts and adds its build directory to tsconfig.json (at start-up
            // and again when it compiles a page later); keep the developer's copies as they were:
            // restored whenever they change while the environment runs, and on shutdown.
            const kept = ['next-env.d.ts', 'tsconfig.json'].map((name) => {
                const file = path.join(WEB_DIR, name);
                return { name, file, before: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
            });
            const restoreNextEnv = () => {
                for (const k of kept) {
                    if (k.before !== null && fs.existsSync(k.file) && fs.readFileSync(k.file, 'utf8') !== k.before) {
                        fs.writeFileSync(k.file, k.before);
                        log(`restored ${k.name}`);
                    }
                }
            };
            const web = spawn(process.execPath, [nextBin, 'dev', '--port', String(PORTS.web), '--hostname', '127.0.0.1'], {
                cwd: WEB_DIR, env: webEnv(), stdio: ['ignore', 'pipe', 'pipe'],
            });
            children.push(web);
            pipeTo(web, path.join(STATE_DIR, 'web.log'));
            (state.children as any).web = web.pid;
            save();
            await waitFor(`${WEB_URL}/auth/login`, 300_000, web);
            restoreNextEnv();
            for (const k of kept) fs.watchFile(k.file, { interval: 2000 }, () => restoreNextEnv());
            process.once('exit', () => { for (const k of kept) fs.unwatchFile(k.file); restoreNextEnv(); });
            log('web ready');
        }
        (state as any).ready = true;
        save();
        log(`READY — backend ${BACKEND_URL}, web ${withWeb ? WEB_URL : '(not started)'}; logs and state in ${STATE_DIR}`);
        for (const c of children) c.on('exit', (code) => { if (!stopping) { log(`a child process exited (${code}); stopping`); void shutdown(1); } });
    } catch (error: any) {
        console.error(`[isolated] start failed: ${error?.message ?? error}`);
        await shutdown(1);
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
