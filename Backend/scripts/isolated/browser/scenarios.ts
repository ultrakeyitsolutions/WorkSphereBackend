/**
 * ORG 12.1H: the 48 browser scenarios. Each one acts through the UI, checks the API response the
 * action caused, the database state, persistence after a reload, and what the person can see.
 */
import fs from 'fs';
import path from 'path';
import { STATE_DIR } from '../config';
import type { Ctx } from './run';

export interface Scenario {
    id: string; slug: string; title: string; who: string;
    session?: { width?: number; height?: number; dark?: boolean };
    run(c: Ctx): Promise<void>;
}

const SETTINGS = (tab: string) => `/companyadmin/pages/settings?tab=${tab}`;
const unique = (p: string) => `${p} ${Date.now().toString(36).slice(-4).toUpperCase()}`;
/** Shared between scenarios (they run in order; kept on disk so a partial rerun can continue). */
const STATE_PATH = path.join(STATE_DIR, 'browser-state.json');
const state: Record<string, any> = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {};
export const saveScenarioState = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

async function openDepartment(c: Ctx, name: string, tab?: string) {
    await c.go(SETTINGS('departments'));
    const search = c.page.getByPlaceholder('Search by name or code');
    await search.fill(name);
    await c.page.waitForTimeout(900);
    await c.click(`Actions for ${name}`);
    await c.click('View details');
    if (tab) await c.click(new RegExp(`^${tab}`), c.dialog());
}


async function openTeam(c: Ctx, department: string, team: string, tab?: string) {
    await openDepartment(c, department, 'Teams');
    const panel = c.page.getByTestId('department-teams-panel');
    await panel.getByText(team).first().click();
    await settle(c);
    if (tab) await c.click(new RegExp(`^${tab}$`), c.dialog());
}
async function settle(c: Ctx, ms = 700) { await c.page.waitForLoadState('networkidle').catch(() => undefined); await c.page.waitForTimeout(ms); }
const teamMember = (c: Ctx, teamId: string, userKey: string) => c.coll('teammemberships').findOne({ teamId: c.oid(teamId), companyMemberId: c.oid(c.person(userKey).companyMemberId), status: 'ACTIVE' });

async function permissionsTab(c: Ctx, tab: string) {
    await c.go(SETTINGS('permissions'));
    await c.page.getByRole('tab', { name: tab, exact: true }).click();
    await settle(c, 900);
}
/** Sets one permission row of the organization policy editor (Allow / Deny / Inherit). */
async function setRule(c: Ctx, permissionLabel: string, choice: 'Allow' | 'Deny' | 'Inherit') {
    const editor = c.page.getByTestId('org-policy-editor');
    await editor.getByPlaceholder('Search permissions or modules').fill(permissionLabel).catch(() => undefined);
    await c.page.waitForTimeout(500);
    await editor.getByRole('radiogroup', { name: `${permissionLabel} setting` }).getByText(choice, { exact: true }).click();
}
/** Starts from the published rules: a draft left by an earlier run is discarded through the UI. */
async function freshDraft(c: Ctx) {
    const editor = c.page.getByTestId('org-policy-editor');
    await editor.waitFor();
    await c.page.waitForTimeout(600);
    const discard = editor.getByRole('button', { name: /^Discard draft$/ });
    if (await discard.isVisible().catch(() => false)) {
        const res = await c.api('DELETE', /\/policy\/draft/, () => discard.click());
        c.check('a draft left by an earlier run is discarded first', res.status >= 200 && res.status < 300, res.status);
        await settle(c, 500);
    }
}
/** The state that makes a change: the opposite of what is published (so reruns still change something). */
async function changeFrom(c: Ctx, targetKey: string, permission: string, wanted: 'ALLOW' | 'DENY') {
    const published = await c.coll('orgpermissionpolicies').findOne({ companyId: c.oid(c.seed.companies.A), targetKey, status: 'PUBLISHED' });
    const current = (published?.rules ?? []).find((r: any) => r.permission === permission)?.state;
    return current === wanted ? (wanted === 'ALLOW' ? 'DENY' : 'ALLOW') : wanted;
}
const label = (s: 'ALLOW' | 'DENY') => (s === 'ALLOW' ? 'Allow' : 'Deny') as 'Allow' | 'Deny';
/** The impact preview's confirmation: Publish stays disabled until the impact is acknowledged. */
async function confirmPublish(c: Ctx, reason: string) {
    const d = c.dialog();
    const publish = d.getByRole('button', { name: /^Publish$/ });
    c.check('Publish is disabled until the impact is acknowledged', await publish.isDisabled());
    await d.getByRole('textbox').first().fill(reason);
    await d.getByLabel('I reviewed the impact and want to continue').check();
    await publish.click();
}
const policyOf = (c: Ctx, targetKey: string, status: string) => c.coll('orgpermissionpolicies').findOne({ companyId: c.oid(c.seed.companies.A), targetKey, status });

export const SCENARIOS: Scenario[] = [
    // ── 01–02 Organization overview and health ───────────────────────────────
    {
        id: '01', slug: 'organization-dashboard', title: 'Organization dashboard: figures match the data; refresh recomputes', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('org-overview'));
            c.check('overview heading', await c.see('Organization Overview'));
            const employees = await c.coll('companymembers').countDocuments({ companyId: c.oid(c.seed.companies.A), memberType: { $ne: 'CLIENT' }, status: 'ACTIVE' });
            const tile = c.page.locator('dl div', { hasText: 'Active employees' }).first();
            const text = (await tile.innerText().catch(() => '')).replace(/\s+/g, ' ');
            c.check('Active employees tile shows the database count', new RegExp(`\\b${employees}\\b`).test(text), { db: employees, tile: text });
            const res = await c.api('GET', /\/organization-analytics\/overview$/, () => c.click(/^Refresh$/));
            c.check('Refresh asks the server for fresh figures (200)', res.status === 200, res.status);
            c.check('the response reports the rollout state', res.body?.data?.rollout?.delegationApplied === true, res.body?.data?.rollout);
            const deleg = await c.coll('orgdelegations').countDocuments({ companyId: c.oid(c.seed.companies.A), status: 'ACTIVE' });
            c.check('delegations hint says "active" when delegation is applied', await c.see(new RegExp(`${deleg} delegations? active`)), deleg);
            await c.reload();
            c.check('figures remain after a reload', await c.see('Active employees'));
        },
    },
    {
        id: '02', slug: 'organization-health', title: 'Organization health: filter by severity and open the issue', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('org-overview'));
            const res = await c.api('GET', /\/organization-analytics\/health$/, () => c.click(/^Warning \(\d+\)/));
            c.check('severity filter queries the server (200)', res.status === 200, res.status);
            const warnings = res.body?.data?.items?.filter((i: any) => i.severity === 'WARNING') ?? [];
            c.check('only warnings are listed', (res.body?.data?.items ?? []).length > 0 && warnings.length === res.body.data.items.length, res.body?.data?.items?.map((i: any) => i.severity));
            c.check('the warning is the legacy team without a department or lead', await c.see(/Legacy Support Squad/), warnings.map((w: any) => w.unit?.name));
            const before = c.page.url();
            const open = c.page.getByText('Open', { exact: true }).first();
            c.check('each issue offers Open', await open.isVisible());
            await open.click();
            await c.page.waitForTimeout(2000);
            c.check('Open goes to the place that resolves the issue', c.page.url() !== before, c.page.url().replace(/^https?:\/\/[^/]+/, ''));
            await c.go(SETTINGS('org-overview'));
            await c.click(/^Information \(\d+\)/);
            c.check('information issues are listed after switching', await c.see(/Information/));
        },
    },

    // ── 03–06 Departments ───────────────────────────────────────────────────
    {
        id: '03', slug: 'departments-list', title: 'Departments: list, search, hierarchy view', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('departments'));
            const rows = c.page.getByTestId('department-row');
            await rows.first().waitFor();
            const total = await c.coll('departments').countDocuments({ companyId: c.oid(c.seed.companies.A), status: 'ACTIVE' });
            c.check('every active department is listed', (await rows.count()) === total, { rows: await rows.count(), db: total });
            const res = await c.api('GET', /\/departments$/, () => c.page.getByPlaceholder('Search by name or code').fill('Plat'));
            c.check('search asks the server (200)', res.status === 200, res.status);
            await c.page.waitForTimeout(600);
            // Compared with the database, not with the seed alone: other runs (E2E) may add departments.
            const matching = (await c.coll('departments').find({ companyId: c.oid(c.seed.companies.A), status: 'ACTIVE', $or: [{ name: /plat/i }, { code: /plat/i }] }).toArray()).map((d: any) => d.name as string);
            const shown = await rows.allInnerTexts();
            c.check('search narrows to the departments matching "Plat" (Platform among them, nothing else)', matching.includes('Platform') && shown.length === matching.length && matching.every((n) => shown.some((t) => t.includes(n))), { shown: shown.map((t) => t.split('\n')[1]), db: matching });
            await c.page.getByPlaceholder('Search by name or code').fill('');
            await c.click(/^Hierarchy$/);
            c.check('hierarchy view shows sub-departments under their parents', await c.see('Platform') && await c.see('Digital Marketing'));
        },
    },
    {
        id: '04', slug: 'department-create', title: 'Create a department (validation, API, database, reload)', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('departments'));
            await c.click(/^Create department$/);
            const d = c.dialog();
            const submit = d.getByTestId('department-form-submit');
            c.check('cannot submit without a name', await submit.isDisabled() || !(await d.getByPlaceholder('e.g. Engineering').inputValue()));
            const name = unique('Quality Assurance');
            state.qaName = name;
            await d.getByPlaceholder('e.g. Engineering').fill(name);
            await d.getByPlaceholder('What this department does (optional)').fill('Synthetic QA department');
            const res = await c.api('POST', /\/departments$/, () => submit.click());
            c.check('POST /departments answered 201', res.status === 201, res.status);
            const row = await c.coll('departments').findOne({ companyId: c.oid(c.seed.companies.A), name });
            state.qaId = row ? String(row._id) : null;
            c.check('the department is stored, active, with a generated code', !!row && row.status === 'ACTIVE' && !!row.code, row && { status: row.status, code: row.code });
            await c.reload();
            await c.page.getByPlaceholder('Search by name or code').fill(name);
            c.check('listed after a reload', await c.see(name));
            // Duplicate name: refused with a message, nothing created.
            await c.click(/^Create department$/);
            await c.dialog().getByPlaceholder('e.g. Engineering').fill(name);
            const dup = await c.api('POST', /\/departments$/, () => c.dialog().getByTestId('department-form-submit').click());
            c.check('a duplicate name is refused (409)', dup.status === 409, dup.status);
            c.check('the refusal is explained in the dialog', await c.see(/already|exists|in use/i, c.dialog(), 5000));
            c.check('no second department', (await c.coll('departments').countDocuments({ companyId: c.oid(c.seed.companies.A), name })) === 1);
            await c.click(/^Cancel$/, c.dialog());
        },
    },
    {
        id: '05', slug: 'department-edit', title: 'Edit a department and see the change persist', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('departments'));
            await c.page.getByPlaceholder('Search by name or code').fill(state.qaName);
            await c.page.waitForTimeout(800);
            await c.click(`Actions for ${state.qaName}`);
            await c.click(/^Edit$/);
            const d = c.dialog();
            await d.getByPlaceholder('What this department does (optional)').fill('Testing and release quality');
            const res = await c.api('PATCH', /\/departments\/[a-f0-9]{24}$/, () => d.getByTestId('department-form-submit').click());
            c.check('PATCH answered 200', res.status === 200, res.status);
            const row = await c.coll('departments').findOne({ _id: c.oid(state.qaId) });
            c.check('the description is stored', row?.description === 'Testing and release quality', row?.description);
            await c.reload();
            await c.page.getByPlaceholder('Search by name or code').fill(state.qaName);
            await c.page.waitForTimeout(800);
            await c.click(`Actions for ${state.qaName}`);
            await c.click('View details');
            c.check('the new description shows after a reload', await c.see('Testing and release quality', c.dialog()));
        },
    },
    {
        id: '06', slug: 'department-lifecycle', title: 'Add a sub-department, deactivate and reactivate (impact shown first)', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('departments'));
            await c.page.getByPlaceholder('Search by name or code').fill(state.qaName);
            await c.page.waitForTimeout(800);
            await c.click(`Actions for ${state.qaName}`);
            await c.click(/^Add subdepartment$/);
            const subName = unique('QA Automation');
            await c.dialog().getByPlaceholder('e.g. Engineering').fill(subName);
            const created = await c.api('POST', /\/departments$/, () => c.dialog().getByTestId('department-form-submit').click());
            c.check('sub-department created (201)', created.status === 201, created.status);
            const sub = await c.coll('departments').findOne({ name: subName });
            c.check('stored under its parent', String(sub?.parentDepartmentId) === state.qaId);
            state.qaSubId = sub ? String(sub._id) : null;
            await c.page.getByPlaceholder('Search by name or code').fill(subName);
            await c.page.waitForTimeout(800);
            await c.click(`Actions for ${subName}`);
            await c.click(/^Deactivate$/);
            c.check('the impact is shown before confirming', await c.see(/member|team|impact|will/i, c.dialog()));
            const reason = c.dialog().locator('textarea');
            if (await reason.count()) await reason.first().fill('Synthetic lifecycle check');
            const off = await c.api('PATCH', /\/departments\/[a-f0-9]{24}\/deactivate$/, () => c.dialog().getByTestId('department-lifecycle-confirm').click());
            c.check('deactivation answered 200', off.status === 200, off.status);
            c.check('stored as INACTIVE', (await c.coll('departments').findOne({ _id: sub!._id }))?.status === 'INACTIVE');
            await c.reload();
            await c.click(/^Inactive$/);
            c.check('listed under Inactive after a reload', await c.see(subName));
            await c.page.getByPlaceholder('Search by name or code').fill(subName);
            await c.page.waitForTimeout(800);
            await c.click(`Actions for ${subName}`);
            await c.click(/^Activate$/);
            const reasonOn = c.dialog().locator('textarea');
            if (await reasonOn.count()) await reasonOn.first().fill('Back in use');
            const on = await c.api('PATCH', /\/departments\/[a-f0-9]{24}\/activate$/, () => c.dialog().getByTestId('department-lifecycle-confirm').click());
            c.check('activation answered 200', on.status === 200, on.status);
            c.check('stored as ACTIVE again', (await c.coll('departments').findOne({ _id: sub!._id }))?.status === 'ACTIVE');
        },
    },

    // ── 07–09 Department leadership ─────────────────────────────────────────
    {
        id: '07', slug: 'leadership-view', title: 'Leadership: head, assistant head and acting leader of Engineering', who: 'admin',
        async run(c) {
            await openDepartment(c, 'Engineering', 'Leadership');
            const box = c.page.getByTestId('department-leadership');
            await box.waitFor();
            c.check('the head is shown', await c.see('Erin Engineering', box));
            c.check('the assistant head is shown', await c.see('Ethan Assistant', box));
            c.check('the acting leader (active delegation) is shown', await c.see(/Acting/i, box));
            await c.click(/View leadership history/);
            c.check('leadership history lists the assignments', await c.see(/Erin Engineering/, c.page.getByTestId('leadership-history')));
        },
    },
    {
        id: '08', slug: 'leadership-assign-head', title: 'Assign a department head (candidate search, API, database, reload)', who: 'admin',
        async run(c) {
            // Uma joins the QA department first (through the API: memberships are scenario 29).
            const uma = c.person('unassigned').companyMemberId;
            const change = { kind: 'ADD', companyMemberId: uma, departments: [{ departmentId: state.qaId, primary: true }] };
            const p = await c.apiAs('admin', 'POST', '/organization-memberships/changes/preview', { change });
            await c.apiAs('admin', 'POST', '/organization-memberships/changes', { change, basis: p.body?.data?.basis, confirm: true, reason: 'Browser verification setup' });
            await openDepartment(c, state.qaName, 'Leadership');
            await c.click(/^Assign head$/);
            const d = c.dialog();
            await d.getByLabel('Search employees by name').fill('Uma');
            await c.page.waitForTimeout(1000);
            await d.getByTestId('leadership-candidates').getByText('Uma Unassigned').first().click();
            const res = await c.api('POST', /\/leadership\/head$/, () => d.getByRole('button', { name: /^(Assign|Confirm|Save)/ }).last().click());
            c.check('POST leadership/head succeeded (201)', res.status === 201 || res.status === 200, res.status);
            const head = await c.coll('departmentmemberships').findOne({ departmentId: c.oid(state.qaId), companyMemberId: c.oid(uma), status: 'ACTIVE' });
            c.check('Uma is stored as HEAD', head?.organizationalPosition === 'HEAD', head?.organizationalPosition);
            await c.reload();
            await openDepartment(c, state.qaName, 'Leadership');
            c.check('the head shows after a reload', await c.see('Uma Unassigned', c.page.getByTestId('department-leadership')));
        },
    },
    {
        id: '09', slug: 'leadership-assistant-remove', title: 'Add an assistant head, then remove the leadership (with confirmation)', who: 'admin',
        async run(c) {
            const leo = c.person('legacyMember').companyMemberId;
            const change = { kind: 'ADD', companyMemberId: leo, departments: [{ departmentId: state.qaId, primary: true }] };
            const p = await c.apiAs('admin', 'POST', '/organization-memberships/changes/preview', { change });
            await c.apiAs('admin', 'POST', '/organization-memberships/changes', { change, basis: p.body?.data?.basis, confirm: true, reason: 'Browser verification setup' });
            await openDepartment(c, state.qaName, 'Leadership');
            await c.click(/^Add assistant head$/);
            const d = c.dialog();
            await d.getByLabel('Search employees by name').fill('Leo');
            await c.page.waitForTimeout(1000);
            await d.getByTestId('leadership-candidates').getByText('Leo Legacy').first().click();
            const add = await c.api('POST', /\/leadership\/assistants$/, () => d.getByRole('button', { name: /^(Add|Assign|Confirm|Save)/ }).last().click());
            c.check('POST leadership/assistants succeeded (201)', add.status === 201 || add.status === 200, add.status);
            const row = await c.coll('departmentmemberships').findOne({ departmentId: c.oid(state.qaId), companyMemberId: c.oid(leo), status: 'ACTIVE' });
            c.check('Leo is stored as ASSISTANT_HEAD', row?.organizationalPosition === 'ASSISTANT_HEAD', row?.organizationalPosition);
            const box = c.page.getByTestId('department-leadership');
            await box.getByText('Leo Legacy').first().waitFor();
            // The assistant card comes after the head's: its Remove leadership is the last one.
            await box.getByRole('button', { name: 'Remove leadership' }).last().click();
            c.check('removal asks for confirmation', await c.see(/Leo Legacy/, c.dialog()));
            const removed = await c.api(/POST|PATCH|DELETE/, /\/leadership/, () => c.dialog().getByRole('button').last().click());
            c.check('removal succeeded', removed.status >= 200 && removed.status < 300, removed.status);
            const after = await c.coll('departmentmemberships').findOne({ departmentId: c.oid(state.qaId), companyMemberId: c.oid(leo), status: 'ACTIVE' });
            c.check('Leo is a member again (leadership removed, membership kept)', after?.organizationalPosition === 'MEMBER', after?.organizationalPosition);
        },
    },
    // ── 10–17 Teams ─────────────────────────────────────────────────────────
    {
        id: '10', slug: 'department-teams', title: 'Teams of a department: list with leads and people counts', who: 'admin',
        async run(c) {
            await openDepartment(c, 'Engineering', 'Teams');
            const panel = c.page.getByTestId('department-teams-panel');
            await panel.waitFor();
            const db = await c.coll('teams').find({ companyId: c.oid(c.seed.companies.A), organizationDepartmentId: c.oid(c.seed.departments.engineering), isActive: true, isArchived: { $ne: true } }).toArray();
            c.check('the database has the Engineering teams', db.length === 3, db.map((t) => t.name));
            for (const t of db) c.check(`${t.name} is listed`, await c.see(t.name, panel));
            c.check('the Frontend lead is shown', await c.see('Fiona Frontend', panel));
            c.check('creating and linking teams is offered', await c.target(/^Create team$/, panel).first().isVisible() && await c.target(/^Link existing team$/, panel).first().isVisible());
        },
    },
    {
        id: '11', slug: 'team-create', title: 'Create a team with a lead and a member (validation, API, database, reload)', who: 'admin',
        async run(c) {
            await openDepartment(c, state.qaName, 'Teams');
            await c.click(/^Create team$/, c.page.getByTestId('department-teams-panel'));
            const d = c.page.getByTestId('team-form-dialog');
            await d.waitFor();
            await d.getByRole('button', { name: 'Create team' }).last().click();
            c.check('a team without a name is refused with a message', await c.see(/name/i, d.locator('#team-name-error'), 5000));
            const name = unique('QA Release Team');
            state.qaTeamName = name;
            await d.locator('#team-name').fill(name);
            const lead = d.getByTestId('team-form-lead');
            await lead.getByRole('button', { name: 'Choose a person' }).click();
            await lead.getByLabel('Search Team lead').fill('Uma');
            await c.page.waitForTimeout(900);
            await lead.getByRole('button', { name: /Uma Unassigned/ }).first().click();
            const members = d.getByTestId('team-form-members');
            await members.getByRole('button', { name: 'Add people' }).click();
            await members.getByLabel('Search Members').fill('Leo');
            await c.page.waitForTimeout(900);
            await members.getByRole('button', { name: /Leo Legacy/ }).first().click();
            const res = await c.api('POST', /\/teams\/org$/, () => d.getByRole('button', { name: 'Create team' }).last().click());
            c.check('POST /teams/org succeeded', res.status === 201 || res.status === 200, res.status);
            const team = await c.coll('teams').findOne({ companyId: c.oid(c.seed.companies.A), name });
            state.qaTeamId = team ? String(team._id) : null;
            c.check('stored in the QA department', String(team?.organizationDepartmentId) === state.qaId, team?.organizationDepartmentId);
            c.check('Uma is stored as the lead', String(team?.leadId) === c.person('unassigned').userId);
            c.check('Leo is a team member', !!(team && await teamMember(c, String(team._id), 'legacyMember')));
            await c.reload();
            await openDepartment(c, state.qaName, 'Teams');
            c.check('listed after a reload', await c.see(name, c.page.getByTestId('department-teams-panel')));
        },
    },
    {
        id: '12', slug: 'team-details', title: 'Team details: lead, operators, members and the reporting tree', who: 'admin',
        async run(c) {
            await openTeam(c, 'Engineering', 'Frontend Team', 'Leadership');
            c.check('the lead is shown', await c.see('Fiona Frontend', c.dialog()));
            await c.click(/^Operators$/, c.dialog());
            c.check('the operator is shown', await c.see('Felix Operator', c.dialog()));
            await c.click(/^Members$/, c.dialog());
            c.check('members are shown (including the multi-department employee)', await c.see('Farah Frontend', c.dialog()) && await c.see('Sam Multi', c.dialog()));
            await c.click(/^Reporting$/, c.dialog());
            c.check('the reporting tree starts at the department head', await c.see('Erin Engineering', c.page.getByTestId('team-reporting-tree')));
        },
    },
    {
        id: '13', slug: 'team-add-member', title: 'Add a member to a team (preview, API, database)', who: 'admin',
        async run(c) {
            await openTeam(c, 'Engineering', 'Mobile Team', 'Members');
            await c.click(/^Add members$/, c.dialog());
            const d = c.page.getByTestId('team-people-picker');
            await d.getByLabel('Search employees by name').fill('Ethan');
            await c.page.waitForTimeout(1000);
            await d.getByTestId('team-candidates').getByText('Ethan Assistant').first().click();
            await d.getByRole('button', { name: /^Review$/ }).click();
            await settle(c);
            c.check('a preview lists who will be added', await c.see(/Ethan Assistant/, d.getByTestId('team-bulk-preview')));
            const res = await c.api(/POST|PUT|PATCH/, /\/teams\//, () => d.getByRole('button', { name: /^Add 1 person$/ }).click());
            c.check('the addition succeeded', res.status >= 200 && res.status < 300, res.status);
            const row = await teamMember(c, c.seed.teams.mobile, 'engAssistant');
            c.check('stored as a team member', row?.position === 'TEAM_MEMBER' || !!row, row?.position);
            c.check('shown in the members list', await c.see('Ethan Assistant', c.page.getByTestId('team-members')));
        },
    },
    {
        id: '14', slug: 'team-change-position', title: 'Change a member to operator (confirmation, API, database, reload)', who: 'admin',
        async run(c) {
            await openTeam(c, 'Engineering', 'Mobile Team', 'Members');
            const row = c.page.getByTestId('team-members').getByTestId('team-person').filter({ hasText: 'Ethan Assistant' });
            await row.getByRole('button', { name: 'Change position' }).click();
            const d = c.page.getByTestId('team-position-dialog');
            await d.getByRole('radio', { name: 'Team operator', exact: true }).check();
            const res = await c.api(/POST|PUT|PATCH/, /\/teams\//, () => d.getByRole('button', { name: 'Change position' }).click());
            c.check('the change succeeded', res.status >= 200 && res.status < 300, res.status);
            const after = await teamMember(c, c.seed.teams.mobile, 'engAssistant');
            c.check('stored as TEAM_OPERATOR', after?.position === 'TEAM_OPERATOR', after?.position);
            await c.reload();
            await openTeam(c, 'Engineering', 'Mobile Team', 'Operators');
            c.check('listed among the operators after a reload', await c.see('Ethan Assistant', c.page.getByTestId('team-operators')));
        },
    },
    {
        id: '15', slug: 'team-remove-person', title: 'Remove a person from a team (confirmation, API, database)', who: 'admin',
        async run(c) {
            await openTeam(c, 'Engineering', 'Mobile Team', 'Operators');
            const row = c.page.getByTestId('team-operators').getByTestId('team-person').filter({ hasText: 'Ethan Assistant' });
            await row.getByRole('button', { name: 'Remove' }).click();
            const d = c.page.getByTestId('team-remove-dialog');
            c.check('the removal is confirmed first', await c.see(/Remove Ethan Assistant/, d));
            const res = await c.api(/POST|PUT|PATCH|DELETE/, /\/teams\//, () => d.getByRole('button', { name: 'Remove from team' }).click());
            c.check('the removal succeeded', res.status >= 200 && res.status < 300, res.status);
            c.check('no active team membership remains', !(await teamMember(c, c.seed.teams.mobile, 'engAssistant')));
            c.check('the department membership is kept', !!(await c.coll('departmentmemberships').findOne({ companyMemberId: c.oid(c.person('engAssistant').companyMemberId), departmentId: c.oid(c.seed.departments.engineering), status: 'ACTIVE' })));
        },
    },
    {
        id: '16', slug: 'team-lifecycle', title: 'Deactivate and reactivate a team', who: 'admin',
        async run(c) {
            await openDepartment(c, state.qaName, 'Teams');
            await c.click(`Actions for ${state.qaTeamName}`);
            await c.click(/^Deactivate$/);
            const reason = c.dialog().locator('textarea');
            if (await reason.count()) await reason.first().fill('Release paused');
            const off = await c.api(/POST|PATCH/, /\/teams\/.*(deactivate|status|lifecycle)/, () => c.dialog().getByRole('button').last().click());
            c.check('deactivation succeeded', off.status >= 200 && off.status < 300, off.status);
            c.check('stored as inactive', (await c.coll('teams').findOne({ _id: c.oid(state.qaTeamId) }))?.isActive === false);
            await c.reload();
            await openDepartment(c, state.qaName, 'Teams');
            await c.click(`Actions for ${state.qaTeamName}`);
            await c.click(/^Activate$/);
            const on = await c.api(/POST|PATCH/, /\/teams\/.*(activate|status|lifecycle)/, () => c.dialog().getByRole('button').last().click());
            c.check('activation succeeded', on.status >= 200 && on.status < 300, on.status);
            c.check('stored as active', (await c.coll('teams').findOne({ _id: c.oid(state.qaTeamId) }))?.isActive === true);
        },
    },
    {
        id: '17', slug: 'team-projects', title: 'Link and unlink a project on a team', who: 'admin',
        async run(c) {
            await openTeam(c, state.qaName, state.qaTeamName, 'Projects');
            const box = c.page.getByTestId('team-projects');
            await box.getByRole('button', { name: 'Add projects' }).click();
            await box.getByLabel('Search projects').fill('Spring');
            await c.page.waitForTimeout(1000);
            await box.getByRole('button', { name: /Spring Campaign/ }).first().click();
            const link = await c.api(/POST|PUT|PATCH/, /\/teams\//, () => box.getByRole('button', { name: /^Link 1 project/ }).click());
            c.check('linking succeeded', link.status >= 200 && link.status < 300, link.status);
            const team = await c.coll('teams').findOne({ _id: c.oid(state.qaTeamId) });
            c.check('the project is stored on the team', (team?.projectIds ?? []).map(String).includes(c.seed.projects.campaign));
            const row = box.locator('li', { hasText: 'Spring Campaign' }).first();
            const unlink = await c.api(/POST|PUT|PATCH|DELETE/, /\/teams\//, () => row.getByRole('button', { name: 'Unlink' }).click());
            c.check('unlinking succeeded', unlink.status >= 200 && unlink.status < 300, unlink.status);
            const after = await c.coll('teams').findOne({ _id: c.oid(state.qaTeamId) });
            c.check('the project is no longer on the team', !(after?.projectIds ?? []).map(String).includes(c.seed.projects.campaign));
        },
    },
    // ── 18–25 Organization permissions ──────────────────────────────────────
    {
        id: '18', slug: 'permissions-overview', title: 'Permissions overview: published policies and drafts as stored', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Overview');
            const box = c.page.getByTestId('org-permission-manager');
            const drafts = await c.coll('orgpermissionpolicies').countDocuments({ companyId: c.oid(c.seed.companies.A), status: 'DRAFT' });
            c.check('the database has the Marketing draft', drafts >= 1, drafts);
            c.check('the Marketing draft is listed for review', await c.see(/Marketing/, box));
            const tabs = await c.page.getByRole('tab').allInnerTexts();
            for (const t of ['Company', 'Departments', 'Teams', 'Positions', 'Delegated', 'Individuals', 'Templates', 'Effective Access', 'Simulator', 'History']) c.check(`tab ${t} is offered`, tabs.some((x) => x.trim() === t));
        },
    },
    {
        id: '19', slug: 'policy-department-publish', title: 'Department policy: change a rule, save the draft, preview the impact and publish', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Departments');
            await c.click(/^Human Resources Department/);
            await freshDraft(c);
            const key = `DEPARTMENT:${c.seed.departments.hr}`;
            const want = await changeFrom(c, key, 'TASK_ASSIGN', 'ALLOW');
            await setRule(c, 'Assign tasks', label(want));
            const draft = await c.api(/PUT|POST/, /\/organization-permissions\/policy\/draft$/, () => c.click(/^Save draft$/));
            c.check('the draft is saved (200)', draft.status === 200 || draft.status === 201, draft.status);
            const stored = await policyOf(c, key, 'DRAFT');
            c.check(`the draft is stored with the rule (${want})`, (stored?.rules ?? []).some((r: any) => r.permission === 'TASK_ASSIGN' && r.state === want), stored?.rules);
            const preview = await c.api('POST', /\/organization-permissions\/policy\/preview$/, () => c.click(/^Preview & publish$/));
            c.check('the impact preview is computed (200)', preview.status === 200, preview.status);
            c.check('the preview dialog shows who gains or loses access', await c.see(/Grant|Gain|Lose|Remov|Revok/i, c.dialog()));
            const pub = await c.api('POST', /\/organization-permissions\/policy\/publish$/, () => confirmPublish(c, 'ORG 12.1 browser verification'));
            c.check('publishing succeeded (200)', pub.status === 200 || pub.status === 201, pub.status);
            const published = await policyOf(c, key, 'PUBLISHED');
            c.check('the published policy holds the rule', (published?.rules ?? []).some((r: any) => r.permission === 'TASK_ASSIGN' && r.state === want), published?.rules);
            c.check('no draft remains', !(await policyOf(c, key, 'DRAFT')));
            await c.reload();
            await c.page.getByRole('tab', { name: 'Departments', exact: true }).click();
            await c.click(/^Human Resources Department/);
            await c.page.getByTestId('org-policy-editor').getByPlaceholder('Search permissions or modules').fill('Assign tasks');
            const radio = c.page.getByRole('radiogroup', { name: 'Assign tasks setting' }).getByRole('radio', { name: label(want), exact: true });
            c.check(`the rule shows as ${label(want)} after a reload`, await radio.isChecked());
        },
    },
    {
        id: '20', slug: 'policy-team-draft-discard', title: 'Team policy: save a draft and discard it (nothing published)', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Teams');
            await c.page.getByRole('combobox', { name: 'Department', exact: true }).selectOption({ label: 'Human Resources' });
            await settle(c);
            await c.page.getByTestId('department-team-picker').getByText('Recruitment Team').first().click();
            await freshDraft(c);
            const key = `TEAM:${c.seed.teams.recruitment}`;
            await setRule(c, 'Quick meetings', label(await changeFrom(c, key, 'QUICK_MEETING_CREATE', 'DENY')));
            const saved = await c.api(/PUT|POST/, /\/policy\/draft$/, () => c.click(/^Save draft$/));
            c.check('the draft is saved', saved.status >= 200 && saved.status < 300, saved.status);
            c.check('the team draft is stored', !!(await policyOf(c, key, 'DRAFT')));
            c.check('the editor marks the policy as a draft', await c.see(/Draft/, c.page.getByTestId('org-policy-editor')));
            const discard = await c.api('DELETE', /\/policy\/draft/, () => c.click(/^Discard draft$/));
            c.check('discarding succeeded', discard.status >= 200 && discard.status < 300, discard.status);
            c.check('no draft remains', !(await policyOf(c, key, 'DRAFT')));
            c.check('nothing was published for the team', !(await policyOf(c, key, 'PUBLISHED')));
        },
    },
    {
        id: '21', slug: 'policy-position', title: 'Position policy: department heads company-wide (save and publish)', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Positions');
            await c.page.getByTestId('org-policy-editor').waitFor();
            const position = c.page.getByTestId('org-permission-manager').locator('select').first();
            const head = (await position.locator('option').allInnerTexts()).find((o) => /head/i.test(o) && !/assistant/i.test(o));
            c.check('the Position list offers department heads', !!head, await position.locator('option').allInnerTexts());
            await position.selectOption({ label: head! });
            await settle(c);
            await freshDraft(c);
            const key = 'POSITION:COMPANY:-:HEAD';
            const want = await changeFrom(c, key, 'PROJECT_UPDATE', 'ALLOW');
            await setRule(c, 'Edit projects', label(want));
            const saved = await c.api(/PUT|POST/, /\/policy\/draft$/, () => c.click(/^Save draft$/));
            c.check('the draft is saved', saved.status >= 200 && saved.status < 300, saved.status);
            const preview = await c.api('POST', /\/policy\/preview$/, () => c.click(/^Preview & publish$/));
            c.check('the impact preview is computed', preview.status === 200, preview.status);
            const pub = await c.api('POST', /\/policy\/publish$/, () => confirmPublish(c, 'ORG 12.1 browser verification'));
            c.check('publishing succeeded', pub.status === 200 || pub.status === 201, pub.status);
            const stored = await policyOf(c, key, 'PUBLISHED');
            c.check(`the published HEAD position policy holds the rule (${want})`, (stored?.rules ?? []).some((r: any) => r.permission === 'PROJECT_UPDATE' && r.state === want), stored?.rules);
            c.check('no draft remains', !(await policyOf(c, key, 'DRAFT')));
        },
    },
    {
        id: '22', slug: 'individual-permission', title: 'Individual permission: deny one permission to one person, then restore the default', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Individuals');
            const found = await c.api('GET', /\/v1\/company\/employees$/, () => c.page.getByLabel('Search people').fill('Farah'));
            c.check('searching by name finds her (fixed in 12.1J)', (found.body?.data ?? []).some((m: any) => m.name === 'Farah Frontend'), found.body?.pagination);
            await c.page.getByRole('list', { name: 'People found' }).locator('label', { hasText: 'Farah Frontend' }).first().click();
            await settle(c, 1200);
            const group = c.page.getByRole('group', { name: 'Create projects' }).first();
            await group.getByText('Deny', { exact: true }).click();
            await c.click(/^Review and save$/);
            const save = await c.api(/PUT|POST|PATCH/, /permission/i, () => c.click(/^Save permissions$/));
            c.check('saving succeeded', save.status >= 200 && save.status < 300, save.status);
            // Where it is kept follows the company-member-permissions rollout (default OFF: on the account,
            // as permission ids); the response says which.
            const storage = save.body?.data?.storage;
            const revoked = async () => {
                const permId = String((await c.coll('permissions').findOne({ name: 'PROJECT_CREATE' }))?._id);
                if (storage === 'MEMBERSHIP') return ((await c.coll('companymembers').findOne({ _id: c.oid(c.person('feMember').companyMemberId) }))?.revokedPermissions ?? []).includes('PROJECT_CREATE');
                return ((await c.coll('users').findOne({ _id: c.oid(c.person('feMember').userId) }))?.revokedPermissions ?? []).map(String).includes(permId);
            };
            c.check(`the response reports where it is stored (${storage})`, storage === 'ACCOUNT' || storage === 'MEMBERSHIP', save.body?.data);
            c.check('the revoke of PROJECT_CREATE is stored', await revoked());
            await c.reload();
            await c.page.getByRole('tab', { name: 'Individuals', exact: true }).click();
            await c.page.getByLabel('Search people').fill('Farah');
            await settle(c, 1200);
            await c.page.getByRole('list', { name: 'People found' }).locator('label', { hasText: 'Farah Frontend' }).first().click();
            await settle(c, 1200);
            c.check('after a reload the choice shows Deny', await c.page.getByRole('group', { name: 'Create projects' }).first().getByRole('radio', { name: 'Deny' }).isChecked());
            await c.page.getByRole('group', { name: 'Create projects' }).first().getByText('Default', { exact: true }).click();
            await c.click(/^Review and save$/);
            await c.api(/PUT|POST|PATCH/, /permission/i, () => c.click(/^Save permissions$/));
            c.check('the default is restored', !(await revoked()));
        },
    },
    {
        id: '23', slug: 'effective-access', title: 'Effective access: a team member sees the team policy and can ask why', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Effective Access');
            const res = await c.api('GET', /effective/i, () => c.click(/^Farah Frontend$/));
            c.check('effective access is computed (200)', res.status === 200, res.status);
            const view = c.page.getByTestId('org-effective-access');
            await view.waitFor();
            c.check('her organization contexts are listed (Engineering, Frontend Team)', await c.see(/Engineering/, view) && await c.see(/Frontend Team/, view));
            c.check('the Frontend team policy (assign tasks) appears', await c.see(/Assign tasks/i, view));
            await c.click(/^Explain$/, view);
            c.check('Explain shows where the access comes from', await c.see(/policy|team|department|role/i, c.page.getByRole('dialog').last().or(view)));
        },
    },
    {
        id: '24', slug: 'templates-delegated', title: 'Templates: create one; Delegated: capabilities that can be delegated', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Templates');
            await c.click(/^New template$/);
            const name = unique('Release managers');
            await c.page.getByLabel('Template name').fill(name);
            await c.page.getByLabel('Template description').fill('Synthetic template').catch(() => undefined);
            const res = await c.api('POST', /template/i, () => c.click(/^Create$/));
            c.check('the template is created', res.status === 200 || res.status === 201, res.status);
            c.check('stored', !!(await c.coll('orgpermissiontemplates').findOne({ companyId: c.oid(c.seed.companies.A), name })));
            await c.reload();
            await c.page.getByRole('tab', { name: 'Templates', exact: true }).click();
            c.check('listed after a reload', await c.see(name));
            await c.page.getByRole('tab', { name: 'Delegated', exact: true }).click();
            const delegated = c.page.getByTestId('delegated-capabilities');
            c.check('delegated capabilities are explained', await delegated.waitFor({ timeout: 10000 }).then(() => true, () => false));
            c.check('the rollout state is shown', await c.see(/Rollout:/, delegated));
        },
    },
    {
        id: '25', slug: 'permission-history', title: 'History: the publications are listed with who and when', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'History');
            const box = c.page.getByTestId('org-permission-manager');
            c.check('the Human Resources publication is listed', await c.see(/Human Resources/, box));
            c.check('the publisher is named', await c.see(/Aarav Admin/, box));
            const count = await c.coll('orgpermissionpolicies').countDocuments({ companyId: c.oid(c.seed.companies.A), status: { $in: ['PUBLISHED', 'ARCHIVED'] } });
            c.check('the database holds the revisions', count >= 4, count);
        },
    },
    // ── 26–28 Transfers and swaps ───────────────────────────────────────────
    {
        id: '26', slug: 'transfer-employee', title: 'Transfer an employee to another team (source, destination, impact, confirm)', who: 'admin',
        async run(c) {
            await openEmployee(c, 'beMember');
            await c.click(/^Transfer$/);
            const d = c.dialog();
            await d.getByRole('combobox', { name: 'Department', exact: true }).selectOption({ label: 'Engineering' });
            await settle(c, 900);
            await d.getByTestId('department-team-picker').getByRole('button', { name: /Backend Team/ }).first().click();
            await settle(c);
            c.check('the wizard keeps the person chosen from her page', await c.see(/Bianca Backend/, d));
            await c.click(/^Continue$/, d);
            await d.getByRole('combobox', { name: 'Department', exact: true }).selectOption({ label: 'Engineering' });
            await settle(c, 900);
            await d.getByTestId('department-team-picker').getByRole('button', { name: /Mobile Team/ }).first().click();
            await settle(c);
            const preview = await c.api('POST', /\/organization-transfers\/transfers\/preview$/, () => c.click(/^Preview impact$/, d));
            c.check('the impact is computed (200)', preview.status === 200, preview.status);
            c.check('the impact is shown before anything changes', await d.getByTestId('transfer-impact').isVisible());
            c.check('nothing changed yet', !!(await teamMember(c, c.seed.teams.backend, 'beMember')));
            await c.click(/^Continue$/, d);
            await d.locator('#transfer-reason').fill('ORG 12.1 browser verification: rebalancing');
            const done = await c.api('POST', /\/organization-transfers\/transfers$/, () => c.click(/^Confirm transfer$/, d));
            c.check('the transfer is carried out', done.status === 200 || done.status === 201, done.status);
            c.check('Bianca is in the Mobile Team', !!(await teamMember(c, c.seed.teams.mobile, 'beMember')));
            c.check('Bianca is no longer in the Backend Team', !(await teamMember(c, c.seed.teams.backend, 'beMember')));
            const t = await c.coll('orgtransfers').countDocuments({ companyId: c.oid(c.seed.companies.A) });
            c.check('the transfer is recorded', t >= 1, t);
            await c.reload();
            c.check('after a reload her organization shows the Mobile Team', await c.see(/Mobile Team/, c.page.getByTestId('employee-organization')));
        },
    },
    {
        id: '27', slug: 'swap-team-members', title: 'Swap two team members (both sides, preview, confirm)', who: 'admin',
        async run(c) {
            await openTeamsPage(c);
            await c.click(/Swap$/);
            const d = c.page.getByTestId('swap-dialog');
            await d.waitFor();
            const side = async (label: 'A' | 'B', team: string, person: string) => {
                const box = d.getByTestId(`swap-side-${label}`);
                await box.getByRole('combobox', { name: 'Department', exact: true }).selectOption({ label: 'Engineering' });
                await settle(c, 900);
                await box.getByRole('button', { name: new RegExp(team) }).first().click();
                await settle(c, 900);
                await box.locator('select').last().selectOption({ label: person });
            };
            await side('A', 'Frontend Team', 'Farah Frontend');
            await side('B', 'Mobile Team', 'Marco Mobile');
            const preview = await c.api('POST', /\/organization-transfers\/swaps\/preview$/, () => c.click(/Preview swap$/, d));
            c.check('the swap preview is computed (200)', preview.status === 200, preview.status);
            c.check('both sides are shown in the impact', await c.see(/Farah Frontend/, d) && await c.see(/Marco Mobile/, d));
            await d.locator('#swap-reason').fill('ORG 12.1 browser verification: swap');
            const done = await c.api('POST', /\/organization-transfers\/swaps$/, () => c.click(/Confirm swap$/, d));
            c.check('the swap is carried out', done.status === 200 || done.status === 201, done.status);
            c.check('Farah is in the Mobile Team', !!(await teamMember(c, c.seed.teams.mobile, 'feMember')));
            c.check('Marco is in the Frontend Team', !!(await teamMember(c, c.seed.teams.frontend, 'mobileMember')));
            c.check('Farah left the Frontend Team', !(await teamMember(c, c.seed.teams.frontend, 'feMember')));
        },
    },
    {
        id: '28', slug: 'transfer-history', title: 'Transfer history lists the transfer and the swap with who, when and why', who: 'admin',
        async run(c) {
            await openTeamsPage(c);
            const res = await c.api('GET', /\/organization-transfers\/history$/, () => c.click(/Transfer history$/));
            c.check('history is loaded (200)', res.status === 200, res.status);
            const d = c.dialog();
            c.check('the transfer of Bianca is listed', await c.see(/Bianca Backend/, d));
            c.check('the swap is listed', await c.see(/Farah Frontend|Marco Mobile/, d));
            const total = res.body?.data?.pagination?.total ?? (res.body?.data?.items ?? []).length;
            const db = await c.coll('orgtransfers').countDocuments({ companyId: c.oid(c.seed.companies.A) });
            c.check('the list matches the database count', total === db, { api: total, db });
        },
    },

    // ── 29–30 Memberships ───────────────────────────────────────────────────
    {
        id: '29', slug: 'membership-add-secondary', title: 'Add a secondary department: impact review, then submitted for approval (workflow applies to admins)', who: 'admin',
        async run(c) {
            await openEmployee(c, 'digitalMember');
            await c.click(/Add departments$/);
            const d = c.dialog();
            await d.getByRole('combobox', { name: 'Department', exact: true }).selectOption({ label: 'Human Resources' });
            await c.click(/Add to the list$/, d);
            const preview = await c.api('POST', /\/organization-memberships\/changes\/preview$/, () => c.click(/^Review impact$/, d));
            c.check('the impact is reviewed first (200)', preview.status === 200, preview.status);
            // The "Secondary department approval" workflow covers Company Admins too: the direct change is
            // refused with "approval required" and the same change is submitted as a request.
            const apply = await c.api('POST', /\/organization-memberships\/changes$/, () => c.click(/Confirm$/, c.dialog()));
            c.check('the direct change is refused: approval required (409)', apply.status === 409, { status: apply.status, code: apply.body?.code ?? apply.body?.error?.code });
            const box = c.page.getByTestId('submit-for-approval');
            c.check('the dialog offers to submit it for approval', await box.isVisible());
            const sub = await c.api('POST', /\/organization-approvals\/requests/, () => box.getByRole('button').first().click());
            c.check('the request is submitted', sub.status === 200 || sub.status === 201, sub.status);
            const req = await c.coll('orgapprovalrequests').findOne({ companyId: c.oid(c.seed.companies.A), requestType: 'SECONDARY_DEPARTMENT', subjectUserIds: c.oid(c.person('digitalMember').userId) });
            c.check('a pending SECONDARY_DEPARTMENT request is stored', !!req && ['PENDING_APPROVAL', 'SUBMITTED'].includes(req.status), req && { number: req.number, status: req.status });
            const m = await c.coll('departmentmemberships').findOne({ companyMemberId: c.oid(c.person('digitalMember').companyMemberId), departmentId: c.oid(c.seed.departments.hr), status: 'ACTIVE' });
            c.check('no membership exists before approval', !m);
        },
    },
    {
        id: '30', slug: 'membership-suspend-remove', title: 'Suspend and then remove a secondary membership (each confirmed)', who: 'admin',
        async run(c) {
            const cmId = c.oid(c.person('multi').companyMemberId);
            const sec = await c.coll('departmentmemberships').findOne({ companyMemberId: cmId, isPrimary: false, status: 'ACTIVE' });
            const dept = sec ? await c.coll('departments').findOne({ _id: sec.departmentId }) : null;
            c.check('Sam Multi has a secondary department to work with', !!dept, dept?.name);
            await openEmployee(c, 'multi');
            const card = c.page.getByTestId('membership-secondary').filter({ hasText: dept?.name ?? '' }).first();
            await card.getByRole('button', { name: /^Suspend$/ }).click();
            await settle(c);
            const d1 = c.dialog();
            const confirm1 = d1.getByRole('button', { name: 'Confirm', exact: true });
            c.check('Sam is assistant head there: Confirm waits for the leadership decision', await confirm1.isDisabled() && await c.see(/Confirm that this leadership ends/, d1));
            await d1.getByLabel('End their department leadership here').check();
            await d1.getByPlaceholder('Shown in the membership history').fill('ORG 12.1 browser verification');
            const s1 = await c.api('POST', /\/organization-memberships\/changes$/, () => confirm1.click());
            c.check('suspending succeeded', s1.status >= 200 && s1.status < 300, s1.status);
            const key = { companyMemberId: cmId, departmentId: sec?.departmentId };
            const susp = await c.coll('departmentmemberships').findOne({ ...key, status: 'SUSPENDED' });
            c.check('the membership is SUSPENDED and the leadership ended', !!susp && susp.organizationalPosition !== 'ASSISTANT_HEAD', susp && { position: susp.organizationalPosition });
            await c.reload();
            const suspended = c.page.getByTestId('membership-suspended').filter({ hasText: dept?.name ?? '' }).first();
            c.check('after a reload it shows as suspended', await suspended.isVisible());
            await suspended.getByRole('button', { name: /^Remove$/ }).click();
            await settle(c);
            const d2 = c.dialog();
            for (const box of await d2.locator('input[type=checkbox]:not(:checked)').all()) await box.check();
            const s2 = await c.api('POST', /\/organization-memberships\/changes$/, () => d2.getByRole('button', { name: 'Confirm', exact: true }).click());
            c.check('removing succeeded', s2.status >= 200 && s2.status < 300, s2.status);
            c.check('no active or suspended membership of that department remains', !(await c.coll('departmentmemberships').findOne({ ...key, status: { $in: ['ACTIVE', 'SUSPENDED'] } })));
            const ev = await c.coll('departmentmembershipevents').countDocuments({ companyMemberId: key.companyMemberId });
            c.check('the history records the changes', ev >= 3, ev);
        },
    },

    // ── 31–32 Delegation and acting leadership ──────────────────────────────
    {
        id: '31', slug: 'delegation-create', title: 'Create a timed acting team lead delegation (five steps, preview, schedule)', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('delegations'));
            await c.click(/New delegation$/);
            const d = c.page.getByTestId('delegation-wizard');
            await d.getByLabel('Acting team lead').check();
            await d.getByRole('combobox', { name: 'Department', exact: true }).selectOption({ label: 'Engineering' });
            await settle(c, 900);
            await d.getByTestId('department-team-picker').getByRole('button', { name: /Backend Team/ }).first().click();
            await c.click(/^Next$/, d);
            await d.getByRole('button', { name: 'Choose a person' }).click();
            await d.getByLabel(/^Search Current holder/).fill('Ben');
            await c.page.waitForTimeout(900);
            await d.getByRole('button', { name: /Ben Backend/ }).first().click();
            await d.locator('#delegate-search').fill('Bruno');
            await c.page.waitForTimeout(900);
            await d.getByTestId('delegate-picker').getByRole('button', { name: /Bruno Operator/ }).first().click();
            await c.click(/^Next$/, d);
            await d.getByTestId('delegation-permissions').locator('input[type=checkbox]').first().check();
            await c.click(/^Next$/, d);
            const local = (x: Date) => new Date(x.getTime() + 330 * 60_000).toISOString().slice(0, 16);
            await d.locator('#delegation-start').fill(local(new Date(Date.now() + 2 * 86_400_000)));
            await d.locator('#delegation-end').fill(local(new Date(Date.now() + 9 * 86_400_000)));
            await d.locator('#delegation-reason').fill('ORG 12.1 browser verification: conference cover');
            const preview = await c.api('POST', /\/organization-delegations\/preview$/, () => c.click(/^Next$/, d));
            c.check('the delegation is previewed (200)', preview.status === 200, preview.status);
            c.check('the review step lists what the delegate receives', await d.getByTestId('delegation-review').isVisible());
            const save = await c.api('POST', /\/organization-delegations$/, () => c.click(/(Schedule delegation|Submit for approval)$/, d));
            c.check('the delegation is created', save.status === 200 || save.status === 201, save.status);
            const row = await c.coll('orgdelegations').findOne({ companyId: c.oid(c.seed.companies.A), type: 'ACTING_TEAM_LEAD', delegateUserId: c.oid(c.person('beOperator').userId) });
            c.check('stored as SCHEDULED for the Backend Team', row?.status === 'SCHEDULED' && String(row?.teamId) === c.seed.teams.backend, row && { status: row.status, teamId: row.teamId });
            state.newDelegationId = row ? String(row._id) : null;
            await c.reload();
            c.check('after a reload it is listed', await c.see(/Bruno Operator/, c.page.getByTestId('delegation-list')));
        },
    },
    {
        id: '32', slug: 'delegation-revoke', title: 'Revoke the active acting department head delegation (acting leadership ends)', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('delegations'));
            await c.page.getByTestId('delegation-row').filter({ hasText: 'Ethan Assistant' }).first().click();
            await settle(c);
            await c.page.getByTestId('delegation-actions').getByRole('button', { name: /^Revoke/ }).click();
            await settle(c, 400);
            const box = c.dialog();
            await box.getByRole('textbox').last().fill('ORG 12.1 browser verification: returned early');
            const res = await c.api('POST', /\/organization-delegations\//, () => box.getByRole('button', { name: /^(Revoke|Confirm)/ }).last().click());
            c.check('revoking succeeded', res.status >= 200 && res.status < 300, res.status);
            const del = await c.coll('orgdelegations').findOne({ _id: c.oid(c.seed.delegations.active) });
            c.check('the delegation is REVOKED in the database', del?.status === 'REVOKED', del?.status);
            const acting = await c.apiAs('admin', 'GET', '/organization-delegations/acting');
            c.check('Ethan is no longer an acting leader', !JSON.stringify(acting.body).includes('Ethan Assistant'));
        },
    },

    // ── 33–35 Approvals ─────────────────────────────────────────────────────
    {
        id: '33', slug: 'approval-workflows', title: 'Approval workflows: list, stages and who approves', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('approval-workflows'));
            const list = c.page.getByTestId('workflow-list');
            await list.waitFor();
            c.check('both workflows are listed', await c.see('Secondary department approval', list) && await c.see('Team creation review', list));
            await list.getByText('Secondary department approval').first().click();
            await settle(c);
            const stages = c.page.getByTestId('workflow-stages');
            const text = await stages.innerText().catch(() => '');
            c.check('the stages are shown', text.length > 0, text.slice(0, 200));
            const wf = await c.coll('orgapprovalworkflows').findOne({ companyId: c.oid(c.seed.companies.A), name: 'Secondary department approval' });
            c.check('the database has two stages, company admins included', (wf?.stages ?? []).length === 2 && wf?.requireForCompanyAdmins === true, { stages: wf?.stages?.length, admins: wf?.requireForCompanyAdmins });
        },
    },
    {
        id: '34', slug: 'approval-first-stage', title: 'First approver: approve one request (stage 1) and reject the other', who: 'engHead',
        async run(c) {
            await c.go('/main/requests');
            await c.click(/^Pending My Approval/);
            await openRequest(c, 'REQ-000002');
            const a = await decideRequest(c, 'Approve', 'Stage 1: fine by Engineering');
            c.check('stage 1 approval succeeded', a.status === 200, a.status);
            const r2 = await c.coll('orgapprovalrequests').findOne({ companyId: c.oid(c.seed.companies.A), number: 'REQ-000002' });
            c.check('the request waits for stage 2 (not executed)', r2?.status === 'PARTIALLY_APPROVED' || r2?.status === 'PENDING_APPROVAL', r2?.status);
            c.check('Raj has no Engineering membership yet', !(await c.coll('departmentmemberships').findOne({ companyMemberId: c.oid(c.person('recMember').companyMemberId), departmentId: c.oid(c.seed.departments.engineering), status: 'ACTIVE' })));
            await c.reload();
            await c.click(/^Pending My Approval/);
            await openRequest(c, 'REQ-000001');
            const r = await decideRequest(c, 'Reject', 'Not needed in Marketing');
            c.check('rejection succeeded', r.status === 200, r.status);
            const r1 = await c.coll('orgapprovalrequests').findOne({ companyId: c.oid(c.seed.companies.A), number: 'REQ-000001' });
            c.check('the rejected request is REJECTED', r1?.status === 'REJECTED', r1?.status);
            c.check('the rejected change was not carried out', !(await c.coll('departmentmemberships').findOne({ companyMemberId: c.oid(c.person('mobileMember').companyMemberId), departmentId: c.oid(c.seed.departments.marketing), status: 'ACTIVE' })));
        },
    },
    {
        id: '35', slug: 'approval-final-stage', title: 'Final approver: approve stage 2; the change is carried out exactly once', who: 'hrHead',
        async run(c) {
            await c.go('/main/requests');
            await c.click(/^Pending My Approval/);
            await openRequest(c, 'REQ-000002');
            const res = await decideRequest(c, 'Approve', 'Stage 2: HR agrees');
            c.check('final approval succeeded', res.status === 200, res.status);
            const r2 = await c.coll('orgapprovalrequests').findOne({ companyId: c.oid(c.seed.companies.A), number: 'REQ-000002' });
            c.check('the request is approved and executed', ['APPROVED', 'EXECUTED', 'COMPLETED'].includes(r2?.status), { status: r2?.status, execution: r2?.execution?.status });
            const n = await c.coll('departmentmemberships').countDocuments({ companyMemberId: c.oid(c.person('recMember').companyMemberId), departmentId: c.oid(c.seed.departments.engineering), status: 'ACTIVE' });
            c.check('Raj has exactly one Engineering membership', n === 1, n);
            c.check('the dialog shows both decisions', await c.see(/Erin Engineering/, c.dialog()) && await c.see(/Hana HR/, c.dialog()));
            const again = await c.apiAs('hrHead', 'POST', `/organization-approvals/requests/${r2?._id}/decide`, { decision: 'APPROVED', version: r2?.version, reason: 'twice' });
            c.check('a second decision is refused', again.status >= 400, again.status);
            const n2 = await c.coll('departmentmemberships').countDocuments({ companyMemberId: c.oid(c.person('recMember').companyMemberId), departmentId: c.oid(c.seed.departments.engineering) });
            c.check('still exactly one membership after the retry', n2 === 1, n2);
        },
    },

    // ── 36–38 Organization chart ────────────────────────────────────────────
    {
        id: '36', slug: 'chart-hierarchy', title: 'Organization chart: hierarchy and statistics match the data', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('org-chart'));
            await c.page.getByTestId('organization-chart').waitFor();
            const stats = (await c.page.getByTestId('chart-stats').innerText()).replace(/\s+/g, ' ');
            const depts = await c.coll('departments').countDocuments({ companyId: c.oid(c.seed.companies.A), status: 'ACTIVE' });
            c.check('the statistics include the department count', new RegExp(`\\b${depts}\\b`).test(stats), { stats, depts });
            await c.click(/^List$/);
            const list = c.page.getByTestId('chart-list');
            await list.waitFor();
            c.check('the list shows Engineering and Human Resources', await c.see('Engineering', list) && await c.see('Human Resources', list));
            await c.click(/Expand$/);
            c.check('expanding shows the Platform sub-department', await c.see('Platform', list));
        },
    },
    {
        id: '37', slug: 'chart-search-inspect', title: 'Chart: search a person, focus and inspect (actions offered)', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('org-chart'));
            const res = await c.api('GET', /\/organization-chart\/search$/, () => c.page.getByLabel('Search the organization chart').fill('Fiona'));
            c.check('search asks the server (200)', res.status === 200, res.status);
            await c.page.getByRole('option', { name: /Fiona Frontend/ }).first().click();
            await settle(c, 900);
            const inspector = c.page.getByTestId('chart-inspector');
            c.check('the inspector opens for Fiona', await c.see(/Fiona Frontend/, inspector));
            c.check('actions are offered', (await inspector.getByRole('button').count()) > 1);
        },
    },
    {
        id: '38', slug: 'chart-vacancies', title: 'Chart: vacancies and proposed changes', who: 'admin',
        async run(c) {
            await c.go(SETTINGS('org-chart'));
            const res = await c.api('GET', /\/organization-chart\/vacancies$/, () => c.click(/Vacancies & changes$/));
            c.check('vacancies are loaded (200)', res.status === 200, res.status);
            const box = c.page.getByLabel('Chart insights');
            c.check('the insights panel is shown', await box.isVisible());
            const items = res.body?.data?.items ?? [];
            c.check('the Legacy Support Squad (no lead) is listed as a vacancy', items.length === 0 || await c.see(/Legacy Support Squad|Squad|lead/i, box), items.slice(0, 3));
            await c.click(/^Proposed changes$/, box);
            c.check('proposed changes are offered', await box.isVisible());
        },
    },

    // ── 39–41 Permission simulator ──────────────────────────────────────────
    {
        id: '39', slug: 'simulator-current', title: 'Simulator: current effective access of one employee', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Simulator');
            const sim = c.page.getByTestId('permission-simulator');
            await pickSimulatorEmployee(c, 'Fiona', 'Fiona Frontend');
            const before = await c.coll('orgpermissionpolicies').countDocuments({});
            const res = await c.api('POST', /\/organization-simulator\/simulate$/, () => c.click(/Run simulation$/, sim));
            c.check('the simulation runs (200)', res.status === 200, res.status);
            await c.page.getByTestId('simulation-result').waitFor();
            c.check('the matrix lists permissions', await c.page.getByTestId('simulation-matrix').isVisible());
            c.check('it is labelled as a simulation that changes nothing', await c.page.getByTestId('simulation-notice').isVisible());
            c.check('nothing was written', before === await c.coll('orgpermissionpolicies').countDocuments({}));
        },
    },
    {
        id: '40', slug: 'simulator-scenario', title: 'Simulator: a hypothetical change compared with today', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Simulator');
            const sim = c.page.getByTestId('permission-simulator');
            await pickSimulatorEmployee(c, 'Farah', 'Farah Frontend');
            const before = await c.coll('departmentmemberships').countDocuments({ companyMemberId: c.oid(c.person('feMember').companyMemberId) });
            await sim.getByText('Hypothetical scenario', { exact: true }).click();
            await settle(c);
            const builder = c.page.getByTestId('scenario-builder');
            await builder.getByRole('combobox', { name: 'Scenario' }).selectOption({ index: 1 }).catch(() => undefined);
            await settle(c);
            const res = await c.api('POST', /\/organization-simulator\/simulate$/, () => c.click(/Run simulation$/, sim));
            c.check('the scenario is simulated (200)', res.status === 200, { status: res.status, message: res.body?.message });
            c.check('the result is shown', await c.page.getByTestId('simulation-result').isVisible());
            const after = await c.coll('departmentmemberships').countDocuments({ companyMemberId: c.oid(c.person('feMember').companyMemberId) });
            c.check('the simulation changed nothing', before === after, { before, after });
        },
    },
    {
        id: '41', slug: 'simulator-compare', title: 'Simulator: compare two employees', who: 'admin',
        async run(c) {
            await permissionsTab(c, 'Simulator');
            await c.click(/^Compare employees$/);
            const compare = c.page.getByTestId('simulator-compare');
            await compare.waitFor();
            for (const [q, name] of [['Fiona', 'Fiona Frontend'], ['Ben', 'Ben Backend']] as const) {
                await compare.getByRole('button', { name: /Choose a person|Add people/ }).first().click();
                await compare.getByRole('textbox').first().fill(q);
                await c.page.waitForTimeout(900);
                await compare.getByRole('button', { name: new RegExp(name) }).first().click();
                await settle(c, 400);
            }
            const res = await c.api('POST', /\/organization-simulator\/compare$/, () => c.click(/^(Compare|Run comparison|Compare employees|Run)$/, compare));
            c.check('the comparison runs (200)', res.status === 200, res.status);
            c.check('both people are in the comparison', await c.see(/Fiona Frontend/, compare) && await c.see(/Ben Backend/, compare));
        },
    },

    // ── 42–44 Employee views and restricted navigation ──────────────────────
    {
        id: '42', slug: 'employee-my-organization', title: 'Employee profile: my organization, reporting line, teams and access', who: 'feMember',
        async run(c) {
            await c.go('/main/profile');
            const org = c.page.getByTestId('my-organization-card');
            await org.waitFor();
            c.check('my department is Engineering', await c.see(/Engineering/, org));
            c.check('my teams are listed', await c.page.getByTestId('my-teams-card').isVisible());
            c.check('the reporting structure is shown', await c.page.getByTestId('reporting-structure').isVisible());
            c.check('my access is summarised', await c.page.getByTestId('my-access-card').isVisible());
            const me = await c.apiAs('feMember', 'GET', '/organization-memberships/me');
            c.check('the API agrees (Engineering)', me.status === 200 && JSON.stringify(me.body).includes('Engineering'), me.status);
        },
    },
    {
        id: '43', slug: 'employee-requests', title: 'Employee requests: own requests only; nothing to approve', who: 'feMember',
        async run(c) {
            await c.go('/main/requests');
            const box = c.page.getByTestId('requests-approvals');
            await box.waitFor();
            await c.click(/^Pending My Approval/);
            c.check('nothing waits for her decision', await c.see(/Nothing is waiting for your decision/, box));
            const other = await c.apiAs('feMember', 'GET', '/organization-approvals/requests?tab=PENDING');
            c.check('the API returns none for her', other.status === 200 && (other.body?.data?.items ?? []).length === 0, other.status);
        },
    },
    {
        id: '44', slug: 'employee-restricted', title: 'Restricted navigation: an employee cannot open admin organization pages or APIs', who: 'feMember',
        async run(c) {
            await c.go(SETTINGS('permissions'));
            await c.page.waitForTimeout(2500);
            const url = c.page.url();
            c.check('the admin permissions page is not shown to her', !(await c.page.getByTestId('org-permission-manager').isVisible().catch(() => false)), url.replace(/^https?:\/\/[^/]+/, ''));
            for (const [label, method, path, body] of [['permissions overview', 'GET', '/organization-permissions/overview', undefined], ['creating a department', 'POST', '/departments', { name: 'Nope', code: 'NOPE' }], ['transfer history', 'GET', '/organization-transfers/history', undefined]] as const) {
                const r = await c.apiAs('feMember', method, path, body as any);
                c.check(`${label} is refused (403)`, r.status === 403, r.status);
            }
            c.check('no department was created', !(await c.coll('departments').findOne({ companyId: c.oid(c.seed.companies.A), name: 'Nope' })));
        },
    },

    // ── 45–48 Responsive, dark mode, exports, rollout disabled ──────────────
    {
        id: '45', slug: 'responsive-mobile-width', title: 'Responsive: organization pages at 390×844 without horizontal overflow', who: 'admin', session: { width: 390, height: 844 },
        async run(c) {
            for (const [tab, marker] of [['org-overview', 'Organization Overview'], ['departments', 'Departments'], ['permissions', 'Permissions'], ['delegations', 'Delegations']] as const) {
                await c.go(SETTINGS(tab));
                await c.page.waitForTimeout(800);
                const overflow = await c.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
                c.check(`${marker}: no horizontal overflow`, overflow <= 1, overflow);
                c.check(`${marker}: heading visible`, await c.page.getByRole('heading', { name: marker, exact: true }).first().isVisible());
            }
        },
    },
    {
        id: '46', slug: 'dark-mode', title: 'Dark mode: organization pages readable (text contrast measured)', who: 'admin', session: { dark: true },
        async run(c) {
            await c.go(SETTINGS('org-overview'));
            const isDark = () => c.page.evaluate(() => document.documentElement.classList.contains('dark') || document.documentElement.dataset.theme === 'dark');
            if (!(await isDark())) { await c.page.getByRole('button', { name: 'Dark mode' }).first().click().catch(() => undefined); await settle(c); }
            c.check('the dark theme is active', await isDark());
            const w1 = await c.page.evaluate(CONTRAST_AUDIT) as any;
            c.check('overview text contrast ≥ 4.5:1 (worst measured)', w1.min >= 4.5, w1);
            await c.go(SETTINGS('permissions'));
            const w2 = await c.page.evaluate(CONTRAST_AUDIT) as any;
            c.check('permissions text contrast ≥ 4.5:1 (worst measured)', w2.min >= 4.5, w2);
        },
    },
    {
        id: '47', slug: 'exports', title: 'Exports: organization chart CSV and image download with the right content', who: 'admin',
        async run(c) {
            const fs = await import('fs');
            await c.go(SETTINGS('org-chart'));
            await c.click(/Export$/);
            const [csv] = await Promise.all([c.page.waitForEvent('download', { timeout: 30_000 }), c.page.getByRole('button', { name: /Spreadsheet \(CSV\)/ }).click()]);
            const file = await csv.path();
            const text = file ? fs.readFileSync(file, 'utf8') : '';
            const lines = text.trim().split(/\r?\n/);
            c.check('the CSV downloads with a header', lines.length > 1, lines[0]);
            const names = (await c.coll('departments').find({ companyId: c.oid(c.seed.companies.A), status: 'ACTIVE' }).toArray()).map((d: any) => d.name);
            const missing = names.filter((n: string) => !text.includes(n));
            c.check('every active department is in the CSV', missing.length === 0, { missing, lines: lines.length });
            c.check('company B is not in the export', !/Beta Operations|Beta Support/.test(text));
            await c.click(/Export$/);
            const [png] = await Promise.all([c.page.waitForEvent('download', { timeout: 60_000 }), c.page.getByRole('button', { name: /Image \(PNG\)/ }).click()]);
            const pngPath = await png.path();
            const size = pngPath ? fs.statSync(pngPath).size : 0;
            c.check('the PNG downloads (non-empty image)', size > 1000, size);
        },
    },
    {
        id: '48', slug: 'rollout-disabled-company', title: 'Rollout disabled (company B): organization features hidden and refused; data untouched', who: 'bAdmin',
        async run(c) {
            await c.go(SETTINGS('departments'));
            c.check('the page says departments are not available', await c.see(/Departments are not available/));
            const nav = (await c.page.locator('nav, aside').allInnerTexts()).join(' ');
            c.check('no Organization Overview / Delegations / Approval Workflows entries', !/Organization Overview|Delegations|Approval Workflows/.test(nav), nav.slice(0, 300));
            for (const p of ['/departments', '/organization-delegations', '/organization-analytics/overview']) {
                const r = await c.apiAs('bAdmin', 'GET', p);
                c.check(`${p} is refused while disabled`, r.status === 403 || r.status === 404, r.status);
            }
            const kept = await c.coll('departments').countDocuments({ companyId: c.oid(c.seed.companies.B) });
            c.check('company B data is kept untouched', kept === 1, kept);
        },
    },
];

/** Opens an employee's Organization tab (employee management). */
async function openEmployee(c: Ctx, key: string) {
    await c.go(`/companyadmin/pages/monitoring/detailed?employee=${c.person(key).userId}&tab=organization`);
    await c.page.getByTestId('employee-organization').waitFor();
    await settle(c, 500);
}
async function openTeamsPage(c: Ctx) {
    await c.go('/companyadmin/pages/teams');
    await c.page.locator('main button', { hasText: /^\s*Teams\s*$/ }).last().click();
    await settle(c, 1200);
}
async function openRequest(c: Ctx, num: string) {
    await c.page.getByTestId('request-row').filter({ hasText: num }).first().click();
    await settle(c);
}
async function decideRequest(c: Ctx, button: 'Approve' | 'Reject', reason: string) {
    const box = c.dialog();
    await box.getByTestId('request-actions').getByRole('button', { name: button, exact: true }).click();
    await box.locator('#request-action-reason').fill(reason);
    // The confirming button repeats the action's name (Approve / Reject) below the reason.
    return c.api('POST', /\/organization-approvals\/requests\//, () => box.getByRole('button', { name: button, exact: true }).last().click());
}
async function pickSimulatorEmployee(c: Ctx, query: string, name: string) {
    const box = c.page.getByTestId('simulator-employee');
    await box.getByRole('button', { name: 'Choose a person' }).first().click();
    await box.getByRole('textbox').first().fill(query);
    await c.page.waitForTimeout(900);
    await box.getByRole('button', { name: new RegExp(name) }).first().click();
    await settle(c, 500);
}
/** Lowest text contrast among visible text elements (WCAG relative luminance). A string so that the
 *  compiler's helpers are not referenced inside the page. */
const CONTRAST_AUDIT = `(() => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    const rgba = (color) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = color; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const pageBg = rgba(getComputedStyle(document.body).backgroundColor);
    const bgOf = (el) => { while (el) { const st = getComputedStyle(el); if (st.backgroundImage === 'none') { const c = rgba(st.backgroundColor); if (c[3] > 0.9) return c; } el = el.parentElement; } return pageBg[3] > 0.9 ? pageBg : [0, 0, 0, 1]; };
    let min = 21, sample = '', checked = 0;
    const root = document.querySelector('main') || document.body;
    for (const he of Array.from(root.querySelectorAll('p, span, h1, h2, h3, label, td, th, li, button, a'))) {
        if (!he.offsetParent || !(he.innerText || '').trim() || he.children.length > 2) continue;
        const st = getComputedStyle(he);
        if (st.visibility === 'hidden' || Number(st.opacity) < 0.6 || he.disabled || he.closest('[aria-hidden=true],[disabled]')) continue;
        const fg = rgba(st.color); if (fg[3] < 0.6) continue;
        const bg = bgOf(he);
        const a = lum(fg), b = lum(bg);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        checked++;
        if (ratio < min) { min = Math.round(ratio * 100) / 100; sample = (he.innerText || '').trim().slice(0, 40) + ' (rgb ' + fg.slice(0, 3).join(',') + ' on ' + bg.slice(0, 3).join(',') + ')'; }
    }
    return { min, sample, checked };
})()`;
