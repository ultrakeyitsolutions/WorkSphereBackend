/**
 * Browser check of organization chat against the isolated environment (npm run isolated:start first):
 * two people writing to each other live, a team channel, a group, the Company Admin settings and the
 * Super Admin page, with console and page errors and a screenshot of each screen.
 *
 *   npx tsx scripts/isolated/browser/chat.ts <folder for screenshots>
 */
import fs from 'fs';
import path from 'path';
import { MongoClient, ObjectId } from 'mongodb';
import type { Page } from 'playwright-core';
import { API_URL, PASSWORD, STATE_FILE, WEB_URL } from '../config';
import { SEED, launch, newSession, settle, signIn, type Session } from './harness';

const out = process.argv[2] ?? path.join(path.dirname(STATE_FILE), 'chat');
let failed = 0;
const check = (label: string, ok: unknown, detail?: unknown) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === undefined ? '' : `  ${JSON.stringify(detail).slice(0, 400)}`}`);
};
const sees = (page: Page, text: string | RegExp, timeout = 15_000) => page.getByText(text).filter({ visible: true }).first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);
const shot = (s: Session, name: string) => s.page.screenshot({ path: path.join(out, `${name}.png`) });
const write = async (page: Page, text: string) => {
    await page.getByPlaceholder('Write a message...').fill(text);
    await page.getByTitle('Send message').click();
};
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).first();

async function step(name: string, sessions: Session[], work: () => Promise<void>) {
    console.log(`\n${name}`);
    try { await work(); } catch (e) {
        check(name, false, String((e as Error).message));
        for (const [i, s] of sessions.entries()) await shot(s, `error-${name.replace(/\W+/g, '-')}-${i}`).catch(() => undefined);
    }
}

async function main() {
    fs.mkdirSync(out, { recursive: true });
    const seed = SEED();
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const mongo = await new MongoClient(state.mongoUri, { directConnection: true }).connect();
    const db = mongo.db();
    // The seed has no platform account: add one with the shared synthetic password.
    const role = await db.collection('roles').findOne({ name: 'SUPER_ADMIN' });
    const someone = await db.collection('users').findOne({ _id: new ObjectId(seed.people.feMember.userId) });
    const { _id, companyId, ...rest } = someone!;
    await db.collection('users').deleteOne({ email: 'owner@platform.isolated.local' });
    await db.collection('users').insertOne({ ...rest, name: 'Olive Owner', email: 'owner@platform.isolated.local', role: role!._id });

    // Every run starts without chats and with the default settings.
    for (const name of ['conversations', 'conversationparticipants', 'conversationreads', 'conversationevents', 'messages']) await db.collection(name).deleteMany({});
    await db.collection('companysettings').updateMany({}, { $unset: { communication: '' } });

    const browser = await launch();
    try {
        const open = async (email: string, size = {}) => { const s = await newSession(browser, size); await signIn(s, email, PASSWORD); return s; };
        const [farah, fiona, head, admin, owner] = await Promise.all([seed.people.feMember.email, seed.people.feLead.email, seed.people.engHead.email, seed.people.admin.email, 'owner@platform.isolated.local'].map((email) => open(email)));
        for (const s of [farah, fiona]) { s.reset(); await s.page.goto(`${WEB_URL}/main/chat`, { waitUntil: 'domcontentloaded' }); await settle(s.page, 1500); }
        const both = [farah, fiona];

        await step('Direct message', both, async () => {
            check('empty list explains itself', await sees(farah.page, 'No conversations yet.'));
            await button(farah.page, 'New Chat').click();
            const dialog = farah.page.getByRole('dialog');
            check('shows a colleague', await sees(farah.page, 'Fiona Frontend'));
            check('hides unrelated people', !(await dialog.getByText('Hana HR').count()));
            await shot(farah, '1-new-chat');
            await dialog.getByRole('button', { name: /Fiona Frontend/ }).click();
            await farah.page.getByPlaceholder('Write a message...').waitFor();
            await write(farah.page, 'Hello Fiona');
            check('sender sees it', await sees(farah.page, 'Hello Fiona'));
            check('arrives live in the list of the other', await sees(fiona.page, 'Hello Fiona'));
            check('counts as unread', await sees(fiona.page, '1 new'));
            await button(fiona.page, /Farah Frontend/).click();
            check('unread is cleared', await fiona.page.getByText('1 new').waitFor({ state: 'hidden', timeout: 5000 }).then(() => true, () => false));
            check('sender sees it was read', await farah.page.getByTitle('Read', { exact: true }).first().waitFor({ timeout: 10_000 }).then(() => true, () => false));
            await fiona.page.getByPlaceholder('Write a message...').pressSequentially('Hi', { delay: 60 });
            check('typing shows', await sees(farah.page, /yping\.\.\./, 5000));
            await fiona.page.getByTitle('Send message').click();
            check('answer arrives', await farah.page.locator('[id^="msg-"]').filter({ hasText: 'Hi' }).first().waitFor({ timeout: 10_000 }).then(() => true, () => false));
            await shot(farah, '2-direct');
        });

        await step('Team channel', both, async () => {
            await button(farah.page, 'New Chat').click();
            const dialog = farah.page.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Team', exact: true }).click();
            check('own team only', await sees(farah.page, 'Frontend Team') && !(await dialog.getByText('Backend Team').count()));
            await dialog.getByRole('button', { name: /Frontend Team/ }).click();
            check('header has the member count', await sees(farah.page, /Team, \d+ members/));
            await write(farah.page, 'Standup in five');
            check('own list shows it too', await sees(farah.page, 'You: Standup in five', 5000));
            check('arrives in the list of the lead', await sees(fiona.page, /Standup in five/));
            await button(fiona.page, /Frontend Team/).click();
            check('shows who wrote it', await fiona.page.locator('[id^="msg-"]').filter({ hasText: 'Farah Frontend' }).first().waitFor({ timeout: 10_000 }).then(() => true, () => false));
            check('sender sees how many read it', await farah.page.getByTitle('Read by 1').first().waitFor({ timeout: 10_000 }).then(() => true, () => false));
            await farah.page.getByLabel('Conversation info').first().click();
            check('info lists the operator', await sees(farah.page, 'Felix Operator'));
            await shot(farah, '3-team-info');
            await farah.page.getByLabel('Close info').click();
            await farah.page.getByRole('button', { name: 'Search messages' }).click();
            await farah.page.getByRole('searchbox', { name: 'Search messages' }).fill('standup');
            check('message search finds it', await farah.page.locator('header li').filter({ hasText: 'Standup in five' }).first().waitFor({ timeout: 10_000 }).then(() => true, () => false));
            await farah.page.getByLabel('Close search').click();
        });

        await step('Group', both, async () => {
            await button(farah.page, 'New Chat').click();
            const dialog = farah.page.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Group', exact: true }).click();
            await dialog.getByLabel('Group name').fill('Launch crew');
            await dialog.getByRole('checkbox', { name: /Fiona Frontend/ }).click();
            await dialog.getByRole('checkbox', { name: /Felix Operator/ }).click();
            await shot(farah, '4-new-group');
            await dialog.getByRole('button', { name: /Create group with 3 members/ }).click();
            check('appears for the added member', await sees(fiona.page, 'Launch crew'));
            await button(fiona.page, /Launch crew/).click();
            await farah.page.getByLabel('Conversation info').first().click();
            await sees(farah.page, 'Felix Operator');
            await farah.page.locator('aside li').filter({ hasText: 'Fiona Frontend' }).getByRole('button', { name: 'Remove', exact: true }).click();
            await farah.page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
            check('removed person is told and the chat closes', await sees(fiona.page, 'This conversation is no longer available to you.'));
            await button(farah.page, 'Show member history').click();
            check('history says so', await sees(farah.page, 'Farah Frontend removed Fiona Frontend'));
            await shot(farah, '5-group-info');
        });

        await step('Department head', [head, farah], async () => {
            await head.page.goto(`${WEB_URL}/main/chat`, { waitUntil: 'domcontentloaded' });
            await settle(head.page, 800);
            await button(head.page, 'New Chat').click();
            const dialog = head.page.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Department', exact: true }).click();
            check('own department only', await sees(head.page, 'Engineering') && !(await dialog.getByText('Human Resources').count()));
            await shot(head, '10-departments');
            await dialog.getByRole('button', { name: /^Engineering/ }).first().click();
            check('department channel opens', await sees(head.page, /Department, \d+ members/));
            await write(head.page, 'Release is Friday');
            check('own list shows it too', await sees(head.page, 'You: Release is Friday', 5000));
            check('reaches a department member', await sees(farah.page, /Release is Friday/));
        });

        await step('Project chats', [farah], async () => {
            await button(farah.page, 'New Chat').click();
            await farah.page.getByRole('dialog').getByRole('button', { name: 'Project', exact: true }).click();
            check('own project is offered', await sees(farah.page, 'Customer Portal'));
            await shot(farah, '11-projects');
            await farah.page.getByRole('dialog').getByRole('button', { name: /Customer Portal/ }).click();
            check('project channel opens', await sees(farah.page, /Project, \d+ members/));
            await write(farah.page, 'Portal is live');
            check('own list shows it', await sees(farah.page, 'You: Portal is live', 5000));
        });

        await step('Reload, notification link and small screen', both, async () => {
            const team = await db.collection('conversations').findOne({ type: 'TEAM' });
            await fiona.page.goto(`${WEB_URL}/chat?conversationId=${team!._id}`, { waitUntil: 'domcontentloaded' });
            await settle(fiona.page, 2500);
            check('the link opens the conversation', fiona.page.url().includes('/main/chat') && await sees(fiona.page, /Team, \d+ members/), fiona.page.url());
            await fiona.page.setViewportSize({ width: 390, height: 800 });
            await settle(fiona.page, 500);
            await shot(fiona, '6-mobile');
            check('no sideways scrolling', await fiona.page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
        });
        for (const [name, s] of [['Farah', farah], ['Fiona', fiona]] as const) {
            check(`${name}: no page errors`, s.pageErrors.length === 0, s.pageErrors);
            check(`${name}: no failed requests`, s.api.every((a) => a.status < 400), s.api.filter((a) => a.status >= 400));
            check(`${name}: no console errors`, s.console.length === 0, [...new Set(s.console)]);
        }

        await step('Company Admin settings', [admin], async () => {
            admin.reset();
            await admin.page.goto(`${WEB_URL}/companyadmin/pages/settings?tab=chat`, { waitUntil: 'domcontentloaded' });
            check('settings load', await sees(admin.page, 'Who can message whom'));
            check('groups listed', await sees(admin.page, 'Launch crew'));
            await admin.page.getByRole('radio', { name: 'Everyone' }).first().click();
            check('saved', await sees(admin.page, 'Saved'));
            await shot(admin, '7-admin-settings');
            const saved = await db.collection('companysettings').findOne({ companyId: new ObjectId(seed.companies.A) });
            check('stored', saved?.communication?.directMessages === 'EVERYONE', saved?.communication);
            await admin.page.goto(`${WEB_URL}/companyadmin/pages/chat`, { waitUntil: 'domcontentloaded' });
            check('oversees the team channel', await sees(admin.page, 'Frontend Team'));
            check('does not see private chats', !(await admin.page.getByText('Launch crew').count()));
            check('no page errors', admin.pageErrors.length === 0, admin.pageErrors);
        });

        await step('Super Admin', [owner], async () => {
            owner.reset();
            await owner.page.goto(`${WEB_URL}/superadmin/pages/communication`, { waitUntil: 'domcontentloaded' });
            check('overview loads', await sees(owner.page, 'Add-ons in plans', 40_000));
            await settle(owner.page, 800);
            await shot(owner, '8-super-admin');
            await owner.page.getByRole('button', { name: 'Open', exact: true }).first().click();
            check('company opens', await owner.page.getByRole('switch', { name: 'Managed by the platform' }).waitFor({ timeout: 20_000 }).then(() => true));
            check('chat add-ons shown', await sees(owner.page, 'Group Chats'));
            check('no message text', !(await owner.page.getByText('Standup in five').count()));
            await owner.page.getByRole('switch', { name: 'Managed by the platform' }).click();
            check('locked', await sees(owner.page, 'Chat settings saved'));
            await settle(owner.page, 500);
            await shot(owner, '9-super-admin-company');
            check('no page errors', owner.pageErrors.length === 0, owner.pageErrors);
            await admin.page.goto(`${WEB_URL}/companyadmin/pages/settings?tab=chat`, { waitUntil: 'domcontentloaded' });
            await sees(admin.page, 'Who can message whom');
            check('company admin cannot change locked settings', await admin.page.getByRole('switch', { name: 'Team channels' }).isDisabled());
            await shot(admin, '12-admin-locked');
        });
    } finally {
        await browser.close();
        await mongo.close();
    }
    console.log(`\n${failed ? `${failed} checks failed` : 'All checks passed'} (API ${API_URL}, screenshots in ${out})`);
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
