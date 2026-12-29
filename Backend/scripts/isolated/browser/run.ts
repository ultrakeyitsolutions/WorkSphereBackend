/**
 * ORG 12.1H: browser verification of the organization features against the isolated environment
 * (npm run isolated:start first). Real sign-ins, real clicks and form entries, the API responses they
 * cause, the database state afterwards (read directly from the local replica set), a reload to prove
 * persistence, console and page errors, and one screenshot per scenario.
 *
 *   npm run isolated:browser                 every scenario, in order
 *   npm run isolated:browser -- --only=04,05 some scenarios (state from earlier ones may be needed)
 *
 * Results: <verification>/browser-results.json and <verification>/screenshots/NN-name.png.
 * Scenarios change the synthetic data; re-seed (isolated:stop, isolated:start) before a full rerun.
 */
import fs from 'fs';
import path from 'path';
import { MongoClient, ObjectId, Db } from 'mongodb';
import type { Browser, Page, Locator, Response } from 'playwright-core';
import { API_URL, PASSWORD, STATE_FILE, WEB_URL } from '../config';
import { SEED, Session, launch, newSession, settle, signIn } from './harness';
import { SCENARIOS, saveScenarioState } from './scenarios';

export const OUT_DIR = process.env.ORG_VERIFICATION_DIR ?? 'D:/Office Work/org12.1-verification';
const SHOTS = path.join(OUT_DIR, 'screenshots');

export interface Check { label: string; ok: boolean; detail?: string }
export interface Result {
    id: string; title: string; who: string; status: 'PASS' | 'FAIL'; checks: Check[]; error?: string;
    url?: string; api: { method: string; path: string; status: number }[]; consoleErrors: string[]; pageErrors: string[]; screenshot?: string; ms: number;
}

/** Console messages that are not about the feature under test (recorded, reported separately). */
export const KNOWN_NOISE: RegExp[] = [
    /Download the React DevTools/i,
];

export class Ctx {
    checks: Check[] = [];
    constructor(public runner: Runner, public s: Session, public who: string) {}
    get page(): Page { return this.s.page; }
    get seed(): any { return this.runner.seed; }
    get db(): Db { return this.runner.db; }
    person(key: string) { return this.seed.people[key]; }
    oid(id: string) { return new ObjectId(id); }

    check(label: string, ok: boolean, detail?: unknown) {
        this.checks.push({ label, ok: !!ok, ...(detail === undefined ? {} : { detail: typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400) }) });
        return !!ok;
    }
    async go(p: string) {
        await this.page.goto(`${WEB_URL}${p}`, { waitUntil: 'domcontentloaded' });
        await settle(this.page, 1200);
    }
    async reload() {
        await this.page.reload({ waitUntil: 'domcontentloaded' });
        await settle(this.page, 1500);
    }
    /** A button, tab, link, menu item or option by accessible name, within `scope` (default page). */
    target(name: string | RegExp, scope?: Locator | Page): Locator {
        const root = scope ?? this.page;
        return root.getByRole('button', { name }).or(root.getByRole('tab', { name })).or(root.getByRole('link', { name }))
            .or(root.getByRole('menuitem', { name })).or(root.getByRole('option', { name })).or(root.getByRole('radio', { name }));
    }
    async click(name: string | RegExp, scope?: Locator | Page) {
        const loc = this.target(name, scope);
        await loc.first().waitFor({ state: 'visible', timeout: 20_000 });
        await loc.first().click();
        await settle(this.page, 500);
    }
    /** The open dialog (the last visible one). */
    dialog(): Locator { return this.page.getByRole('dialog').last(); }
    async see(text: string | RegExp, scope?: Locator | Page, timeout = 20_000) {
        const loc = (scope ?? this.page).getByText(text).first();
        try { await loc.waitFor({ state: 'visible', timeout }); return true; } catch { return false; }
    }
    /** Runs `action` and returns the first API response matching method and path. */
    async api(method: string | RegExp, pathRe: RegExp, action: () => Promise<unknown>, timeout = 45_000): Promise<{ status: number; body: any }> {
        const wait = this.page.waitForResponse((r: Response) => (typeof method === 'string' ? r.request().method() === method : method.test(r.request().method())) && r.url().startsWith(API_URL) && pathRe.test(r.url().slice(API_URL.length).split('?')[0]), { timeout });
        wait.catch(() => undefined); // an action that throws must not leave this rejection unhandled
        await action();
        const res = await wait;
        const body = await res.json().catch(() => null);
        await settle(this.page, 600);
        return { status: res.status(), body };
    }
    /** Direct API call as a synthetic person (for setup and cross-checks, never instead of the UI). */
    async apiAs(key: string, method: string, p: string, body?: object) { return this.runner.apiAs(key, method, p, body); }
    coll(name: string) { return this.db.collection(name); }
}

export class Runner {
    seed = SEED();
    db!: Db;
    client!: MongoClient;
    browser!: Browser;
    sessions = new Map<string, Session>();
    tokens = new Map<string, string>();
    results: Result[] = [];

    async start() {
        const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (!state.ready) throw new Error('The isolated environment is not ready (npm run isolated:start).');
        if (!/^mongodb:\/\/127\.0\.0\.1:/.test(state.mongoUri)) throw new Error('refusing a non-local database');
        this.client = await MongoClient.connect(state.mongoUri);
        this.db = this.client.db();
        this.browser = await launch();
        fs.mkdirSync(SHOTS, { recursive: true });
    }
    async stop() {
        for (const s of this.sessions.values()) await s.context.close().catch(() => undefined);
        await this.browser?.close().catch(() => undefined);
        await this.client?.close().catch(() => undefined);
    }
    async session(who: string, opts: { width?: number; height?: number; dark?: boolean } = {}): Promise<Session> {
        const key = `${who}:${opts.width ?? ''}:${opts.dark ? 'dark' : ''}`;
        let s = this.sessions.get(key);
        if (!s) {
            s = await newSession(this.browser, opts);
            const person = this.seed.people[who];
            if (!person) throw new Error(`unknown person ${who}`);
            await signIn(s, person.email, PASSWORD);
            this.sessions.set(key, s);
        }
        s.reset();
        return s;
    }
    async token(key: string) {
        let t = this.tokens.get(key);
        if (!t) {
            const res = await fetch(`${API_URL}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: this.seed.people[key].email, password: PASSWORD }) });
            const body: any = await res.json();
            if (!res.ok) throw new Error(`login ${key}: ${res.status}`);
            t = body.data.accessToken as string;
            this.tokens.set(key, t);
        }
        return t;
    }
    async apiAs(key: string, method: string, p: string, body?: object) {
        const res = await fetch(`${API_URL}${p.startsWith('/auth') ? '' : '/v1'}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${await this.token(key)}` }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
    }

    async run(only: Set<string> | null) {
        for (const sc of SCENARIOS) {
            if (only && !only.has(sc.id)) continue;
            const started = Date.now();
            const result: Result = { id: sc.id, title: sc.title, who: sc.who, status: 'FAIL', checks: [], api: [], consoleErrors: [], pageErrors: [], ms: 0 };
            let s: Session | null = null;
            try {
                s = await this.session(sc.who, sc.session ?? {});
                const ctx = new Ctx(this, s, sc.who);
                try { await sc.run(ctx); } finally { result.checks = ctx.checks; }
                result.status = result.checks.length > 0 && result.checks.every((c) => c.ok) && s.pageErrors.length === 0 ? 'PASS' : 'FAIL';
                if (s.pageErrors.length) result.checks.push({ label: 'no uncaught page errors', ok: false, detail: s.pageErrors.join(' | ').slice(0, 400) });
            } catch (error: any) {
                result.error = String(error?.message ?? error).split('\n').slice(0, 6).join(' ').slice(0, 800);
            }
            if (s) {
                result.url = s.page.url().replace(WEB_URL, '');
                result.api = s.api.map((a) => ({ method: a.method, path: a.path, status: a.status }));
                result.consoleErrors = s.console.filter((m) => !KNOWN_NOISE.some((r) => r.test(m)));
                result.pageErrors = [...s.pageErrors];
                const file = path.join(SHOTS, `${sc.id}-${sc.slug}.png`);
                await s.page.screenshot({ path: file, fullPage: false }).catch(() => undefined);
                result.screenshot = path.relative(OUT_DIR, file).replace(/\\/g, '/');
            }
            result.ms = Date.now() - started;
            saveScenarioState();
            this.results.push(result);
            const failed = result.checks.filter((c) => !c.ok).map((c) => c.label);
            console.log(`${result.status} ${sc.id} ${sc.title} (${Math.round(result.ms / 1000)}s)${result.error ? ` ERROR ${result.error}` : ''}${failed.length ? ` FAILED: ${failed.join('; ')}` : ''}`);
            this.save();
        }
    }
    save() {
        const file = path.join(OUT_DIR, 'browser-results.json');
        let previous: Result[] = [];
        try { previous = JSON.parse(fs.readFileSync(file, 'utf8')).results ?? []; } catch { /* first run */ }
        const merged = new Map(previous.map((r) => [r.id, r]));
        for (const r of this.results) merged.set(r.id, r);
        const all = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
        fs.writeFileSync(file, JSON.stringify({ generatedAt: new Date().toISOString(), web: WEB_URL, api: API_URL, passed: all.filter((r) => r.status === 'PASS').length, total: all.length, results: all }, null, 2));
    }
}

async function main() {
    const arg = process.argv.find((a) => a.startsWith('--only='));
    const only = arg ? new Set(arg.slice(7).split(',').map((x) => x.trim().padStart(2, '0'))) : null;
    const runner = new Runner();
    await runner.start();
    try { await runner.run(only); } finally { await runner.stop(); }
    const failed = runner.results.filter((r) => r.status !== 'PASS');
    console.log(`\n${runner.results.length - failed.length}/${runner.results.length} scenarios passed this run`);
    process.exit(failed.length ? 1 : 0);
}

if (require.main === module || process.argv[1]?.endsWith('run.ts')) main().catch((e) => { console.error(e); process.exit(2); });
