/**
 * ORG 12.1H: browser harness for the isolated environment (playwright-core driving a local
 * Chromium). Every request that does not go to 127.0.0.1/localhost is aborted and recorded; console
 * errors, page errors and API calls (method, path, status) are recorded per scenario.
 */
import fs from 'fs';
import path from 'path';
import { chromium, Browser, BrowserContext, Page, Response } from 'playwright-core';
import { API_URL, STATE_DIR, WEB_URL } from '../config';

export const SEED = () => JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'seed.json'), 'utf8'));

export function chromiumPath(): string | undefined {
    const candidates = [
        process.env.ISOLATED_CHROMIUM,
        path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright', 'chromium-1248', 'chrome-win64', 'chrome.exe'),
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    ].filter(Boolean) as string[];
    return candidates.find((p) => fs.existsSync(p));
}

export interface ApiCall { method: string; path: string; status: number; ms: number }
export interface Session {
    context: BrowserContext;
    page: Page;
    console: string[];
    pageErrors: string[];
    api: ApiCall[];
    blocked: string[];
    reset(): void;
}

const LOCAL = /^(https?|wss?):\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i;

export async function launch(): Promise<Browser> {
    const executablePath = chromiumPath();
    if (!executablePath) throw new Error('No local Chromium or Edge found (set ISOLATED_CHROMIUM)');
    return chromium.launch({ executablePath, headless: true, args: ['--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-features=Translate,OptimizationHints,MediaRouter'] });
}

export async function newSession(browser: Browser, opts: { width?: number; height?: number; dark?: boolean } = {}): Promise<Session> {
    const context = await browser.newContext({
        viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 }, colorScheme: opts.dark ? 'dark' : 'light', locale: 'en-IN', timezoneId: 'Asia/Kolkata',
    });
    const s: Session = {
        context, page: await context.newPage(), console: [], pageErrors: [], api: [], blocked: [],
        reset() { this.console.length = 0; this.pageErrors.length = 0; this.api.length = 0; },
    };
    await context.route('**/*', (route) => {
        const url = route.request().url();
        if (LOCAL.test(url) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
        s.blocked.push(url.split('?')[0]);
        return route.abort('blockedbyclient');
    });
    s.page.on('console', (m) => { if (m.type() === 'error') s.console.push(m.text().slice(0, 300)); });
    s.page.on('pageerror', (e) => s.pageErrors.push(String(e?.message ?? e).slice(0, 300)));
    const started = new Map<string, number>();
    s.page.on('request', (r) => { if (r.url().startsWith(API_URL)) started.set(r.url() + r.method(), Date.now()); });
    s.page.on('response', (r: Response) => {
        const url = r.url();
        if (!url.startsWith(API_URL)) return;
        const t = started.get(url + r.request().method());
        s.api.push({ method: r.request().method(), path: url.slice(API_URL.length).split('?')[0], status: r.status(), ms: t ? Date.now() - t : -1 });
    });
    return s;
}

/** Signs in through the real login form. */
export async function signIn(s: Session, email: string, password: string) {
    const { page } = s;
    await page.goto(`${WEB_URL}/auth/login`, { waitUntil: 'domcontentloaded' });
    const emailBox = page.locator('input[type="email"], input[name="email"], input[autocomplete="email"], input[autocomplete="username"]').first();
    await emailBox.waitFor({ timeout: 120_000 });
    // Wait for hydration: values typed before React attaches are discarded.
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => undefined);
    await page.waitForTimeout(1500);
    await emailBox.fill(email);
    const pw = page.locator('input[type="password"]').first();
    await pw.fill(password);
    const [res] = await Promise.all([
        page.waitForResponse((r) => /\/auth\/login$/.test(r.url().split('?')[0]) && r.request().method() === 'POST', { timeout: 60_000 }),
        page.getByRole('button', { name: /^Sign in/ }).last().click(),
    ]);
    if (res.status() !== 200) throw new Error(`sign-in of ${email} answered ${res.status()}`);
    // The app refreshes the session right after sign-in (and on every full page load). The backend
    // rotates the refresh token, so leaving the page while that call is in flight would make the next
    // refresh reuse a spent token and revoke the session (reported in 09-REMAINING-ISSUES). Wait for it.
    const refreshed = page.waitForResponse((r) => /\/auth\/refresh$/.test(r.url().split('?')[0]), { timeout: 15_000 }).catch(() => null);
    await page.waitForURL((u) => !u.pathname.startsWith('/auth/login'), { timeout: 120_000 });
    await refreshed;
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => undefined);
}

export async function settle(page: Page, ms = 400) {
    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(ms);
}

/** What is on the page: headings, buttons, tabs, links, inputs (for exploration and evidence). */
export async function outline(page: Page) {
    // A string, not a function: the TypeScript runner would add helpers the page does not have.
    return page.evaluate(`(() => {
        const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const text = (e) => ((e.innerText || e.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 80));
        const pick = (sel) => [...document.querySelectorAll(sel)].filter(visible).map(text).filter(Boolean);
        return {
            url: location.pathname + location.search,
            headings: pick('h1,h2,h3').slice(0, 30),
            tabs: pick('[role="tab"]').slice(0, 40),
            buttons: [...new Set(pick('button'))].slice(0, 80),
            inputs: [...document.querySelectorAll('input,select,textarea')].filter(visible).map((e) => e.tagName.toLowerCase() + '[' + (e.getAttribute('type') || '') + '] ' + (e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('name') || '')).slice(0, 40),
            dialogs: pick('[role="dialog"] h2, [role="dialog"] h3'),
        };
    })()`) as Promise<{ url: string; headings: string[]; tabs: string[]; buttons: string[]; inputs: string[]; dialogs: string[] }>;
}
