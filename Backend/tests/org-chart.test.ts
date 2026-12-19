import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';

// ── Chainable query mock: .select().populate().sort().lean() all resolve to `data` ──
const chain = (data: unknown) => {
    const q: any = {};
    for (const m of ['select', 'populate', 'sort']) q[m] = vi.fn(() => q);
    q.lean = vi.fn(() => Promise.resolve(data));
    return q;
};

const db = vi.hoisted(() => ({
    company: null as any,
    members: [] as any[],
    teams: [] as any[],
    assignments: [] as any[],
    openTasks: 0,
}));

vi.mock('../src/modules/super-admin/companies/company.model', () => ({
    Company: { findById: vi.fn(() => chain(db.company)) },
}));
vi.mock('../src/modules/companyadmin/invitations/company-member.model', () => {
    const CompanyMember = { find: vi.fn(() => chain(db.members)) };
    return { CompanyMember, default: CompanyMember };
});
vi.mock('../src/modules/companyadmin/invitations/roles/company-role.model', () => ({}));
vi.mock('../src/modules/companyadmin/invitations/designation/designation.model', () => ({}));
vi.mock('../src/modules/teams/team.model', () => ({ Team: { find: vi.fn(() => chain(db.teams)) } }));
vi.mock('../src/modules/users/user.model', () => ({ User: { findById: vi.fn(() => chain(null)) } }));
vi.mock('../src/modules/tasks/task.model', () => ({ Task: { countDocuments: vi.fn(() => Promise.resolve(db.openTasks)) } }));
vi.mock('../src/modules/manager/models/manager-assignment.model', () => ({
    ManagerAssignment: { find: vi.fn(() => chain(db.assignments)) },
}));

import { OrgChartService } from '../src/modules/org-chart/org-chart.service';

const companyId = new Types.ObjectId().toString();
const id = () => new Types.ObjectId();

function person(name: string, opts: { memberType?: string; status?: string; userStatus?: string; deleted?: boolean } = {}) {
    const _id = id();
    db.members.push({
        userId: { _id, name, email: `${name.toLowerCase()}@x.test`, phoneNumber: null, avatar: null, status: opts.userStatus ?? 'ACTIVE', isActive: true, isDeleted: !!opts.deleted },
        roleId: { name: 'Engineer' },
        designationId: { name: 'Developer' },
        memberType: opts.memberType ?? 'EMPLOYEE',
        status: opts.status ?? 'ACTIVE',
    });
    return _id;
}

function team(name: string, managers: Types.ObjectId[], lead: Types.ObjectId | null, members: Types.ObjectId[]) {
    const _id = id();
    // Mirror the team service: the lead is copied into managerIds.
    db.teams.push({ _id, name, code: null, leadId: lead, managerIds: lead ? [...managers, lead] : managers, memberIds: members });
    return _id;
}

let adminId: Types.ObjectId;
beforeEach(() => {
    db.members = [];
    db.teams = [];
    db.assignments = [];
    db.openTasks = 0;
    adminId = person('Admin');
    db.company = { _id: companyId, name: 'Acme', logoUrl: null, adminId };
});

describe('org chart tree', () => {
    it('empty company: only the admin, no managers, nothing unassigned', async () => {
        const chart = await OrgChartService.getTree(companyId, { includeInactive: false });
        expect(chart.company.admin?.name).toBe('Admin');
        expect(chart.managers).toEqual([]);
        expect(chart.unassigned.people).toEqual([]);
        expect(chart.stats).toEqual({ members: 0, managers: 0, teams: 0, unassigned: 0 });
        expect(chart.warnings).toEqual([]);
    });

    it('counts teams and unique members per manager; the lead is not double counted', async () => {
        const rahul = person('Rahul', { memberType: 'MANAGER' });
        const lead = person('Lead');
        const a = person('A');
        const b = person('B');
        const c = person('C');
        team('Sales A', [rahul], lead, [lead, a, b]);
        team('Sales B', [rahul], null, [b, c]); // B in two teams

        const chart = await OrgChartService.getTree(companyId, { includeInactive: false });
        expect(chart.managers).toHaveLength(1);
        const m = chart.managers[0];
        expect(m.person.name).toBe('Rahul');
        expect(m.teamCount).toBe(2);
        expect(m.memberCount).toBe(4); // Lead, A, B, C
        const salesA = m.teams.find((t) => t.name === 'Sales A')!;
        expect(salesA.lead?.name).toBe('Lead');
        expect(salesA.memberCount).toBe(3);
        expect(salesA.members!.map((p) => p.name)).toEqual(['A', 'B']);
        expect(chart.warnings.map((w) => w.type)).toContain('MULTI_TEAM');
    });

    it('people with no team, and teams with no manager, go to Unassigned', async () => {
        const loner = person('Loner');
        const x = person('X');
        team('Orphans', [], null, [x]);
        const chart = await OrgChartService.getTree(companyId, { includeInactive: false });
        expect(chart.unassigned.people.map((p) => p.id)).toEqual([String(loner)]);
        expect(chart.unassigned.teams.map((t) => t.name)).toEqual(['Orphans']);
        expect(chart.stats.unassigned).toBe(1);
        expect(chart.warnings.map((w) => w.type)).toContain('TEAM_WITHOUT_MANAGER');
    });

    it('inactive users are hidden by default and shown with the toggle', async () => {
        const mgr = person('Mgr', { memberType: 'MANAGER' });
        const gone = person('Gone', { status: 'INACTIVE' });
        team('T', [mgr], null, [gone]);
        const hidden = await OrgChartService.getTree(companyId, { includeInactive: false });
        expect(hidden.managers[0].memberCount).toBe(0);
        const shown = await OrgChartService.getTree(companyId, { includeInactive: true });
        expect(shown.managers[0].memberCount).toBe(1);
        expect(shown.managers[0].teams[0].members![0].isActive).toBe(false);
    });

    it('detects reporting loops', async () => {
        const a = person('Ann', { memberType: 'MANAGER' });
        const b = person('Ben', { memberType: 'MANAGER' });
        team('Ann team', [a], null, [b]);
        team('Ben team', [b], null, [a]);
        const chart = await OrgChartService.getTree(companyId, { includeInactive: false });
        const loops = chart.warnings.filter((w) => w.type === 'LOOP');
        expect(loops).toHaveLength(1);
        expect(loops[0].userIds!.sort()).toEqual([String(a), String(b)].sort());
    });

    it('flags removed users still listed in teams and leaves them off the chart', async () => {
        const mgr = person('Mgr', { memberType: 'MANAGER' });
        const ghost = id(); // not a company member
        team('T', [mgr], null, [ghost]);
        const chart = await OrgChartService.getTree(companyId, { includeInactive: true });
        expect(chart.managers[0].memberCount).toBe(0);
        expect(chart.warnings.map((w) => w.type)).toContain('STALE_TEAM_MEMBER');
    });

    it('lazy mode omits member lists; the team endpoint returns them', async () => {
        const mgr = person('Mgr', { memberType: 'MANAGER' });
        const a = person('A');
        const t = team('T', [mgr], null, [a]);
        const chart = await OrgChartService.getTree(companyId, { includeInactive: false, lazy: true });
        expect(chart.lazy).toBe(true);
        expect(chart.managers[0].teams[0].members).toBeNull();
        expect(chart.managers[0].teams[0].memberCount).toBe(1);
        const full = await OrgChartService.getTeam(companyId, String(t), false);
        expect(full.members!.map((p) => p.name)).toEqual(['A']);
    });
});

describe('search and person details', () => {
    it('search returns the path to expand', async () => {
        const mgr = person('Rahul', { memberType: 'MANAGER' });
        const priya = person('Priya');
        const t = team('Sales', [mgr], null, [priya]);
        const [hit] = await OrgChartService.search(companyId, 'pri', false);
        expect(hit.person.name).toBe('Priya');
        expect(hit.tier).toBe('MEMBER');
        expect(hit.path).toEqual({ managerId: String(mgr), teamId: String(t), unassigned: false });
    });

    it('person details include managers, teams and open tasks', async () => {
        const mgr = person('Rahul', { memberType: 'MANAGER' });
        const priya = person('Priya');
        team('Sales', [mgr], priya, [priya]);
        db.openTasks = 7;
        const d = await OrgChartService.getPerson(companyId, String(priya));
        expect(d.tier).toBe('LEAD');
        expect(d.managers.map((p) => p.name)).toEqual(['Rahul']);
        expect(d.teams.map((x) => x.name)).toEqual(['Sales']);
        expect(d.openTasks).toBe(7);
    });
});
