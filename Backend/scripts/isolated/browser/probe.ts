/**
 * ORG 12.1H: exploration helper for writing scenarios. Signs in as a synthetic person, opens a page,
 * performs the given steps and prints what is on screen (and any dialog), with a screenshot.
 *
 *   tsx scripts/isolated/browser/probe.ts <personKey> <path> [step ...]
 *   step: "click:<text>" (button, tab, link or text), "fill:<label or placeholder>=<value>", "wait:<ms>",
 *         "press:<key>", "select:<label>=<option>"
 */
import fs from 'fs';
import path from 'path';
import { STATE_DIR, WEB_URL } from '../config';
import { PASSWORD } from '../config';
import { SEED, launch, newSession, outline, settle, signIn } from './harness';

async function main() {
    const [who, target, ...steps] = process.argv.slice(2);
    const seed = SEED();
    const person = seed.people[who];
    if (!person) throw new Error(`unknown person ${who}`);
    const browser = await launch();
    const s = await newSession(browser);
    try {
        await signIn(s, person.email, PASSWORD);
        await s.page.goto(`${WEB_URL}${target}`, { waitUntil: 'domcontentloaded' });
        await settle(s.page, 1500);
        for (const step of steps) {
            const [kind, ...rest] = step.split(':');
            const arg = rest.join(':');
            const p = s.page;
            if (kind === 'click') {
                const exact = arg.startsWith('=');
                const name = exact ? arg.slice(1) : arg;
                const loc = p.getByRole('button', { name, exact }).or(p.getByRole('tab', { name, exact })).or(p.getByRole('link', { name, exact })).or(p.getByRole('menuitem', { name, exact }));
                if (await loc.count()) await loc.first().click();
                else await p.getByText(name, { exact }).first().click();
            } else if (kind === 'tab') {
                await p.getByRole('tab', { name: arg, exact: true }).first().click();
            } else if (kind === 'fill') {
                const [label, value] = arg.split('=');
                const loc = p.getByLabel(label).or(p.getByPlaceholder(label));
                await loc.first().fill(value);
            } else if (kind === 'select') {
                const [label, value] = arg.split('=');
                await p.getByLabel(label).first().selectOption({ label: value });
            } else if (kind === 'press') await p.keyboard.press(arg);
            else if (kind === 'wait') await p.waitForTimeout(Number(arg));
            await settle(p, 700);
        }
        const o = await outline(s.page);
        const dialog = await s.page.evaluate(`(() => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]')].map((d) => (d.innerText || '').replace(/\\s+/g, ' ').slice(0, 2500)))()`);
        const labels = await s.page.evaluate(`(() => [...document.querySelectorAll('label')].map((l) => (l.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 60)).filter(Boolean).slice(0, 60))()`);
        const testIds = await s.page.evaluate(`(() => [...new Set([...document.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid')))].slice(0, 120))()`);
        const dir = path.join(STATE_DIR, 'probe');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${who}-${Date.now()}.png`);
        await s.page.screenshot({ path: file, fullPage: false });
        const brief = process.env.PROBE_FULL ? o : { url: o.url, headings: o.headings.filter((h) => !['Notifications', 'Settings'].includes(h)), tabs: o.tabs.filter((t) => !['All', 'Unread', 'Read'].includes(t)), inputs: o.inputs };
        console.log(JSON.stringify({ ...brief, dialog, labels, testIds, api: s.api.filter((a) => a.status >= 400 || a.method !== 'GET').slice(-20), console: s.console.slice(-8), screenshot: file }, null, 1));
    } finally {
        await browser.close();
    }
}

main().catch((e) => { console.error(e?.message ?? e); process.exit(1); });
