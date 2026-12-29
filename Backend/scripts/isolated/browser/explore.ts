/**
 * ORG 12.1H: exploration pass. Signs in as each role, opens the organization screens and writes what
 * they contain (headings, tabs, buttons, inputs) to .isolated/explore.json, with a screenshot each in
 * .isolated/explore/. Used to write the scenarios against the real controls; not evidence by itself.
 */
import fs from 'fs';
import path from 'path';
import { STATE_DIR, WEB_URL } from '../config';
import { SEED, launch, newSession, outline, settle, signIn } from './harness';

const pages: Array<[string, string, string]> = (process.argv[2] ? JSON.parse(process.argv[2]) : [
    ['admin', 'overview', '/companyadmin/pages/settings?tab=org-overview'],
    ['admin', 'chart', '/companyadmin/pages/settings?tab=org-chart'],
    ['admin', 'departments', '/companyadmin/pages/settings?tab=departments'],
    ['admin', 'delegations', '/companyadmin/pages/settings?tab=delegations'],
    ['admin', 'approvals', '/companyadmin/pages/settings?tab=approval-workflows'],
    ['admin', 'permissions', '/companyadmin/pages/settings?tab=permissions'],
    ['admin', 'teams', '/companyadmin/pages/teams'],
    ['admin', 'manage-access', '/companyadmin/pages/manage-access'],
    ['feMember', 'profile', '/main/profile'],
    ['feMember', 'home', '/main/memberdashboard'],
    ['bAdmin', 'b-settings', '/companyadmin/pages/settings?tab=departments'],
]) as any;

(async () => {
    const seed = SEED();
    const browser = await launch();
    const out: Record<string, unknown> = {};
    fs.mkdirSync(path.join(STATE_DIR, 'explore'), { recursive: true });
    const sessions = new Map<string, any>();
    for (const [who, name, url] of pages) {
        let s = sessions.get(who);
        if (!s) { s = await newSession(browser); await signIn(s, seed.people[who].email, seed.password); sessions.set(who, s); }
        s.reset();
        await s.page.goto(`${WEB_URL}${url}`, { waitUntil: 'domcontentloaded' });
        await settle(s.page, 2500);
        out[`${who}:${name}`] = { ...(await outline(s.page)), console: [...s.console], api: s.api.map((c: any) => `${c.method} ${c.path} ${c.status}`) };
        await s.page.screenshot({ path: path.join(STATE_DIR, 'explore', `${who}-${name}.png`), fullPage: false });
        console.log(`explored ${who}:${name}`);
    }
    fs.writeFileSync(path.join(STATE_DIR, 'explore.json'), JSON.stringify(out, null, 1));
    await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
