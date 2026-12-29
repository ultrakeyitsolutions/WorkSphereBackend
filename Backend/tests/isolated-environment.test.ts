/**
 * ORG 12.1A: the isolated local environment's own safeguards.
 *   - preload.cjs refuses outside configuration and blocks outside connections; payment, push and mail
 *     are answered by local mocks and recorded;
 *   - the in-memory Redis adapter works with the application's real client (ioredis, RESP3 handshake,
 *     pub/sub, locks, transactions).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Redis from 'ioredis';
import { LocalRedis } from '../scripts/isolated/local-redis';

const PRELOAD = path.resolve(__dirname, '../scripts/isolated/preload.cjs');
const run = (env: Record<string, string>, code: string) => spawnSync(process.execPath, ['--require', PRELOAD, '-e', code], {
    env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', timeout: 30_000,
});

describe('ORG 12.1A isolated environment: preload guard', () => {
    it('refuses to start without the isolation flag or with outside configuration', () => {
        expect(run({}, '1').status).toBe(78);
        for (const env of [
            { MONGODB_URI: 'mongodb+srv://u:p@cluster0.example.mongodb.net/db' },
            { REDIS_URL: 'rediss://default:x@redis-123.example-cloud.com:6379' },
            { SENTRY_DSN: 'https://abc@o1.ingest.sentry.io/1' },
            { POSTHOG_API_KEY: 'phc_x' },
            { BETTERSTACK_SOURCE_TOKEN: 'x' },
            { MAIL_DRIVER: 'smtp' },
            { MAIL_PASSWORD: 'x' },
            { APP_URL: 'https://uworksphere.com' },
        ]) {
            const r = run({ ISOLATED_ENVIRONMENT: 'true', ...env }, '1');
            expect(r.status, `${JSON.stringify(env)}: ${r.stderr}`).toBe(78);
            expect(r.stderr).toMatch(/Refusing to start/);
        }
        expect(run({ ISOLATED_ENVIRONMENT: 'true', MONGODB_URI: 'mongodb://127.0.0.1:27517/x', APP_URL: 'http://127.0.0.1:3100' }, '1').status).toBe(0);
    });

    it('blocks outside TCP and fetch, mocks payment, push and mail, never reads .env', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-guard-'));
        const outbox = path.join(dir, 'outbox.jsonl');
        const blocked = path.join(dir, 'blocked.jsonl');
        const r = run({ ISOLATED_ENVIRONMENT: 'true', ISOLATED_OUTBOX: outbox, ISOLATED_BLOCKED_LOG: blocked }, `
            const out = {};
            const net = require('net');
            const s = net.connect(443, 'example.com');
            s.on('error', (e) => { out.tcp = e.message; });
            (async () => {
                try { await fetch('https://example.com/x'); } catch (e) { out.fetch = e.message; }
                out.order = (await (await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', body: JSON.stringify({ amount: 500, currency: 'INR' }) })).json());
                out.push = (await (await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', body: JSON.stringify([{ to: 'ExponentPushToken[x]' }]) })).json());
                out.mail = (await require('nodemailer').createTransport({ host: 'smtp.example.com' }).sendMail({ to: 'a@b.c', subject: 'Hello' })).response;
                out.dotenv = require('dotenv').config().parsed;
                const srv = require('net').createServer().listen(0, () => { out.listen = srv.address().address; srv.close(); console.log(JSON.stringify(out)); });
            })();
        `);
        expect(r.status, r.stderr).toBe(0);
        const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
        expect(out.tcp).toMatch(/blocked/);
        expect(out.fetch).toMatch(/blocked/);
        expect(out.order).toMatchObject({ entity: 'order', amount: 500, status: 'created' });
        expect(out.push.data[0].status).toBe('ok');
        expect(out.mail).toMatch(/recorded/);
        expect(out.dotenv).toEqual({});
        expect(out.listen).toBe('127.0.0.1');
        const recorded = fs.readFileSync(outbox, 'utf8').trim().split('\n').map((l) => JSON.parse(l).channel);
        expect(recorded.sort()).toEqual(['email', 'payment', 'push']);
        const refused = fs.readFileSync(blocked, 'utf8').trim().split('\n').map((l) => JSON.parse(l).kind);
        expect(refused).toEqual(expect.arrayContaining(['tcp', 'fetch']));
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe('ORG 12.1A isolated environment: Redis adapter with ioredis', () => {
    const redis = new LocalRedis();
    const PORT = 6398;
    let client: Redis;
    let sub: Redis;

    beforeAll(async () => {
        await redis.listen(PORT);
        client = new Redis({ host: '127.0.0.1', port: PORT, lazyConnect: true, maxRetriesPerRequest: 1 });
        await client.connect();
        sub = new Redis({ host: '127.0.0.1', port: PORT });
    });
    afterAll(async () => {
        client?.disconnect();
        sub?.disconnect();
        await redis.close();
    });

    it('handshakes (RESP3) and serves strings, expiry, counters, keys and transactions', async () => {
        expect(client.status).toBe('ready');
        expect(await client.set('lock', 'me', 'PX', 1000, 'NX')).toBe('OK');
        expect(await client.set('lock', 'other', 'PX', 1000, 'NX')).toBeNull();
        expect(await client.get('lock')).toBe('me');
        expect(await client.incr('n')).toBe(1);
        expect(await client.exists('lock', 'missing')).toBe(1);
        expect((await client.keys('*')).sort()).toEqual(['lock', 'n']);
        expect(await client.pttl('lock')).toBeGreaterThan(0);
        expect(await client.setex('short', 1, 'x')).toBe('OK');
        await new Promise((r) => setTimeout(r, 1100));
        expect(await client.get('short')).toBeNull();
        expect(await client.multi().set('a', '1').get('a').exec()).toEqual([[null, 'OK'], [null, '1']]);
        expect(await client.del('a', 'n')).toBe(2);
    });

    it('runs the backend\u2019s lock scripts (renew and release only by the owner)', async () => {
        await client.set('jobs', 'owner-1', 'PX', 60_000);
        const renew = "if redis.call('get', KEYS[1]) == ARGV[1] then\n  return redis.call('pexpire', KEYS[1], ARGV[2])\nend\nreturn 0";
        expect(await client.eval(renew, 1, 'jobs', 'owner-1', '5000')).toBe(1);
        expect(await client.eval(renew, 1, 'jobs', 'owner-2', '5000')).toBe(0);
        const release = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
        expect(await client.eval(release, 1, 'jobs', 'owner-2')).toBe(0);
        expect(await client.eval(release, 1, 'jobs', 'owner-1')).toBe(1);
        expect(await client.get('jobs')).toBeNull();
    });

    it('delivers pub/sub messages (cross-worker invalidation)', async () => {
        const got: string[] = [];
        sub.on('message', (channel, message) => got.push(`${channel}:${message}`));
        await sub.subscribe('invalidate');
        expect(await client.publish('invalidate', 'company-a')).toBe(1);
        await new Promise((r) => setTimeout(r, 200));
        expect(got).toEqual(['invalidate:company-a']);
        expect(client.status).toBe('ready');
    });
});
