/**
 * ORG 11A: hypothetical organizational paths (pure, no database). The overlay never mutates the
 * real paths, produces exactly the OrgPath shape authorization uses, and follows the real services'
 * semantics (memberships, team paths, department-derived access, head not carried on transfer).
 * Also the request validation (strict, ids, bounded) and the scenario catalogue.
 *
 * Written in ORG 11 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { describe, expect, it } from 'vitest';
import {
    applyOrganizationChanges,
    OverlayError,
    outgoingLeaderPaths,
    positionsOf,
    withoutDelegation,
    type OverlayFacts,
} from '../src/modules/organization/simulator/simulator.overlay';
import { compareSchema, impactSchema, simulateSchema } from '../src/modules/organization/simulator/simulator.validator';
import { SCENARIOS } from '../src/modules/organization/simulator/simulator.service';
import type { OrgPath } from '../src/modules/organization/permissions/org-permission.types';
import type { SimulationChange } from '../src/modules/organization/simulator/simulator.types';

const ROOT = 'a'.repeat(24);
const CHILD = 'b'.repeat(24);
const OTHER = 'c'.repeat(24);
const ARCHIVED = 'd'.repeat(24);
const T1 = 'e'.repeat(24);
const T2 = 'f'.repeat(24);
const T_NO_DEPT = '1'.repeat(24);
const MEMBER_ID = '2'.repeat(24);

const facts: OverlayFacts = {
    tree: new Map([
        [ROOT, { id: ROOT, parentId: null, status: 'ACTIVE' }],
        [CHILD, { id: CHILD, parentId: ROOT, status: 'ACTIVE' }],
        [OTHER, { id: OTHER, parentId: null, status: 'ACTIVE' }],
        [ARCHIVED, { id: ARCHIVED, parentId: null, status: 'ARCHIVED' }],
    ]),
    teamDepartment: new Map<string, string | null>([[T1, CHILD], [T2, OTHER], [T_NO_DEPT, null]]),
};

const primaryChild: OrgPath = { kind: 'DEPARTMENT', departmentChain: [ROOT, CHILD], teamId: null, position: 'MEMBER', membership: 'PRIMARY' } as OrgPath;
const secondaryOther: OrgPath = { kind: 'DEPARTMENT', departmentChain: [OTHER], teamId: null, position: 'MEMBER', membership: 'SECONDARY' } as OrgPath;
const memberOfT1: OrgPath = { kind: 'TEAM', departmentChain: [ROOT, CHILD], teamId: T1, position: 'MEMBER' } as OrgPath;
const delegated: OrgPath = { kind: 'DEPARTMENT', departmentChain: [OTHER], teamId: null, position: 'HEAD', delegation: { id: '9'.repeat(24), type: 'ACTING_DEPARTMENT_HEAD', permissions: ['PROJECT_EDIT'], resourceScope: 'DEPARTMENT', sourceUserId: '8'.repeat(24) } } as unknown as OrgPath;
const REAL = [primaryChild, secondaryOther, memberOfT1];

const run = (changes: SimulationChange[], real: OrgPath[] = REAL) => applyOrganizationChanges(real, changes, facts);
const dept = (paths: OrgPath[], id: string) => paths.find((p) => p.kind === 'DEPARTMENT' && p.departmentChain[p.departmentChain.length - 1] === id && !p.delegation);
const team = (paths: OrgPath[], id: string) => paths.find((p) => p.kind === 'TEAM' && p.teamId === id && !p.delegation);

describe('ORG 11 simulation overlay: isolation', () => {
    it('never mutates the real paths (simulation isolation)', () => {
        const snapshot = JSON.stringify(REAL);
        run([
            { kind: 'CHANGE_POSITION', unit: { kind: 'DEPARTMENT', id: CHILD }, position: 'HEAD' },
            { kind: 'REMOVE_MEMBERSHIP', departmentId: OTHER },
            { kind: 'TEAM_TRANSFER', teamId: T1, toDepartmentId: OTHER },
        ]);
        expect(JSON.stringify(REAL)).toBe(snapshot);
    });

    it('returns the real paths unchanged when there are no organizational changes', () => {
        const out = run([{ kind: 'INDIVIDUAL', grant: [], revoke: [], clear: [] }]);
        expect(out.paths).toEqual(REAL);
        expect(out.notes).toEqual([]);
    });
});

describe('ORG 11 simulation overlay: positions and memberships', () => {
    it('changes a department position in place', () => {
        const out = run([{ kind: 'CHANGE_POSITION', unit: { kind: 'DEPARTMENT', id: CHILD }, position: 'HEAD' }]);
        expect(dept(out.paths, CHILD)?.position).toBe('HEAD');
        expect(dept(out.paths, CHILD)?.membership).toBe('PRIMARY');
    });

    it('promotes a team member to operator and to team lead', () => {
        expect(team(run([{ kind: 'CHANGE_POSITION', unit: { kind: 'TEAM', id: T1 }, position: 'TEAM_OPERATOR' }]).paths, T1)?.position).toBe('TEAM_OPERATOR');
        expect(team(run([{ kind: 'CHANGE_POSITION', unit: { kind: 'TEAM', id: T1 }, position: 'TEAM_LEAD' }]).paths, T1)?.position).toBe('TEAM_LEAD');
    });

    it('assigning a position in a department the person is not in adds a secondary membership and says so', () => {
        const out = run([{ kind: 'CHANGE_POSITION', unit: { kind: 'DEPARTMENT', id: ROOT }, position: 'HEAD' }]);
        expect(dept(out.paths, ROOT)).toMatchObject({ position: 'HEAD', membership: 'SECONDARY', departmentChain: [ROOT] });
        expect(out.notes.map((n) => n.code)).toContain('ADDED_MEMBERSHIP');
    });

    it('refuses positions that do not exist in the unit', () => {
        expect(() => run([{ kind: 'CHANGE_POSITION', unit: { kind: 'DEPARTMENT', id: CHILD }, position: 'TEAM_LEAD' }])).toThrow(OverlayError);
        expect(() => run([{ kind: 'CHANGE_POSITION', unit: { kind: 'TEAM', id: T1 }, position: 'HEAD' }])).toThrow(OverlayError);
    });

    it('adds a secondary membership with the full department chain (multiple memberships)', () => {
        const out = run([{ kind: 'ADD_MEMBERSHIP', departmentId: ROOT, primary: false }]);
        expect(dept(out.paths, ROOT)).toMatchObject({ membership: 'SECONDARY', position: 'MEMBER' });
        expect(dept(out.paths, CHILD)?.membership).toBe('PRIMARY');
    });

    it('a new primary demotes the previous primary to secondary', () => {
        const out = run([{ kind: 'ADD_MEMBERSHIP', departmentId: ROOT, primary: true }]);
        expect(dept(out.paths, ROOT)?.membership).toBe('PRIMARY');
        expect(dept(out.paths, CHILD)?.membership).toBe('SECONDARY');
    });

    it('refuses an inactive department (or an inactive parent)', () => {
        expect(() => run([{ kind: 'ADD_MEMBERSHIP', departmentId: ARCHIVED, primary: false }])).toThrow(/not active/);
    });

    it('removing or suspending a membership removes its path and the department-derived access of teams there', () => {
        for (const kind of ['REMOVE_MEMBERSHIP', 'SUSPEND_MEMBERSHIP'] as const) {
            const out = run([{ kind, departmentId: CHILD }]);
            expect(dept(out.paths, CHILD)).toBeUndefined();
            expect(team(out.paths, T1)?.departmentAccess).toBe(false);
            expect(out.notes.map((n) => n.code)).toContain('PRIMARY_REMOVED');
        }
    });

    it('notes removing a membership the person does not have', () => {
        expect(run([{ kind: 'REMOVE_MEMBERSHIP', departmentId: ROOT }]).notes.map((n) => n.code)).toContain('NOT_A_MEMBER');
    });

    it('changes the primary department, keeping or ending the previous primary', () => {
        const keep = run([{ kind: 'CHANGE_PRIMARY', departmentId: OTHER, previousPrimary: 'KEEP_AS_SECONDARY' }]);
        expect(dept(keep.paths, OTHER)?.membership).toBe('PRIMARY');
        expect(dept(keep.paths, CHILD)?.membership).toBe('SECONDARY');
        const end = run([{ kind: 'CHANGE_PRIMARY', departmentId: OTHER, previousPrimary: 'END' }]);
        expect(dept(end.paths, OTHER)?.membership).toBe('PRIMARY');
        expect(dept(end.paths, CHILD)).toBeUndefined();
    });
});

describe('ORG 11 simulation overlay: transfers and teams', () => {
    it('a department transfer moves the membership and keeps primary status', () => {
        const out = run([{ kind: 'DEPARTMENT_TRANSFER', fromDepartmentId: CHILD, toDepartmentId: ROOT }]);
        expect(dept(out.paths, CHILD)).toBeUndefined();
        expect(dept(out.paths, ROOT)).toMatchObject({ membership: 'PRIMARY', position: 'MEMBER' });
    });

    it('a head is not carried to another department unless a position is given', () => {
        const head = { ...primaryChild, position: 'HEAD' } as OrgPath;
        const out = run([{ kind: 'DEPARTMENT_TRANSFER', fromDepartmentId: CHILD, toDepartmentId: OTHER }], [head]);
        expect(dept(out.paths, OTHER)?.position).toBe('MEMBER');
        expect(out.notes.map((n) => n.code)).toContain('HEAD_NOT_CARRIED');
        const kept = run([{ kind: 'DEPARTMENT_TRANSFER', fromDepartmentId: CHILD, toDepartmentId: OTHER, position: 'HEAD' }], [head]);
        expect(dept(kept.paths, OTHER)?.position).toBe('HEAD');
    });

    it('moving a team re-measures the team path from the new department', () => {
        const out = run([{ kind: 'TEAM_TRANSFER', teamId: T1, toDepartmentId: OTHER }]);
        expect(team(out.paths, T1)?.departmentChain).toEqual([OTHER]);
    });

    it('joining and leaving teams (team transfer of the person)', () => {
        const joined = run([{ kind: 'JOIN_TEAM', teamId: T2, position: 'TEAM_LEAD' }]);
        expect(team(joined.paths, T2)).toMatchObject({ departmentChain: [OTHER], position: 'TEAM_LEAD' });
        const left = run([{ kind: 'LEAVE_TEAM', teamId: T1 }]);
        expect(team(left.paths, T1)).toBeUndefined();
        const noDept = run([{ kind: 'JOIN_TEAM', teamId: T_NO_DEPT, position: 'MEMBER' }]);
        expect(team(noDept.paths, T_NO_DEPT)?.departmentChain).toEqual([]);
    });

    it('refuses a team that is not active', () => {
        expect(() => run([{ kind: 'JOIN_TEAM', teamId: '7'.repeat(24), position: 'MEMBER' }])).toThrow(/not active/);
    });

    it('applies combined changes in order', () => {
        const out = run([
            { kind: 'DEPARTMENT_TRANSFER', fromDepartmentId: CHILD, toDepartmentId: OTHER },
            { kind: 'CHANGE_POSITION', unit: { kind: 'DEPARTMENT', id: OTHER }, position: 'ASSISTANT_HEAD' },
            { kind: 'LEAVE_TEAM', teamId: T1 },
        ]);
        expect(dept(out.paths, OTHER)).toMatchObject({ position: 'ASSISTANT_HEAD' });
        expect(team(out.paths, T1)).toBeUndefined();
    });

    it('never touches delegated paths', () => {
        const out = run([{ kind: 'REMOVE_MEMBERSHIP', departmentId: OTHER }], [...REAL, delegated]);
        expect(out.paths).toContainEqual(delegated);
    });
});

describe('ORG 11 leadership replacement and delegation expiry', () => {
    it('the outgoing leader loses only the replaced position', () => {
        const head = { ...primaryChild, position: 'HEAD' } as OrgPath;
        const lead = { ...memberOfT1, position: 'TEAM_LEAD' } as OrgPath;
        expect(outgoingLeaderPaths([head, lead], { kind: 'DEPARTMENT', id: CHILD })).toEqual([{ ...head, position: 'MEMBER' }, lead]);
        expect(outgoingLeaderPaths([head, lead], { kind: 'TEAM', id: T1 })).toEqual([head, { ...lead, position: 'MEMBER' }]);
    });

    it('an ended delegation removes only its delegated paths', () => {
        expect(withoutDelegation([...REAL, delegated], '9'.repeat(24))).toEqual(REAL);
        expect(withoutDelegation([...REAL, delegated], '0'.repeat(24))).toHaveLength(4);
    });

    it('describes positions without internal names', () => {
        expect(positionsOf([primaryChild, delegated])).toEqual([
            { kind: 'DEPARTMENT', unitId: CHILD, position: 'MEMBER', membership: 'PRIMARY', delegated: false },
            { kind: 'DEPARTMENT', unitId: OTHER, position: 'HEAD', membership: null, delegated: true },
        ]);
    });
});

describe('ORG 11 request validation', () => {
    it('accepts every scenario change kind and refuses unknown fields', () => {
        const ok = simulateSchema.safeParse({
            companyMemberId: MEMBER_ID, mode: 'HYPOTHETICAL',
            changes: [
                { kind: 'CHANGE_POSITION', unit: { kind: 'TEAM', id: T1 }, position: 'TEAM_LEAD' },
                { kind: 'POLICY', target: { targetType: 'DEPARTMENT', targetId: CHILD }, useDraft: true },
                { kind: 'REPLACE_LEADER', unit: { kind: 'DEPARTMENT', id: CHILD }, position: 'HEAD' },
                { kind: 'DELEGATION', sourceCompanyMemberId: MEMBER_ID, type: 'ACTING_TEAM_LEAD', teamId: T1, permissions: ['PROJECT_EDIT'] },
            ],
            at: new Date().toISOString(),
        });
        expect(ok.success).toBe(true);
        expect(simulateSchema.safeParse({ companyMemberId: MEMBER_ID, mode: 'ENFORCED', changes: [], apply: true }).success).toBe(false);
        expect(simulateSchema.safeParse({ companyMemberId: 'x', mode: 'ENFORCED' }).success).toBe(false);
        expect(simulateSchema.safeParse({ companyMemberId: MEMBER_ID, mode: 'LIVE' }).success).toBe(false);
    });

    it('bounds combined changes and requires rules or a draft for policies', () => {
        const many = Array.from({ length: 21 }, () => ({ kind: 'LEAVE_TEAM', teamId: T1 }));
        expect(simulateSchema.safeParse({ companyMemberId: MEMBER_ID, mode: 'HYPOTHETICAL', changes: many }).success).toBe(false);
        expect(simulateSchema.safeParse({ companyMemberId: MEMBER_ID, mode: 'PROPOSED_POLICY', changes: [{ kind: 'POLICY', target: { targetType: 'COMPANY' } }] }).success).toBe(false);
    });

    it('refuses a mismatched leadership replacement and a project with a task', () => {
        expect(simulateSchema.safeParse({ companyMemberId: MEMBER_ID, mode: 'HYPOTHETICAL', changes: [{ kind: 'REPLACE_LEADER', unit: { kind: 'TEAM', id: T1 }, position: 'HEAD' }] }).success).toBe(false);
        expect(simulateSchema.safeParse({ companyMemberId: MEMBER_ID, mode: 'ENFORCED', resource: { projectId: T1, taskId: T2 } }).success).toBe(false);
    });

    it('compares two different employees only', () => {
        expect(compareSchema.safeParse({ companyMemberIds: [MEMBER_ID, T1] }).success).toBe(true);
        expect(compareSchema.safeParse({ companyMemberIds: [MEMBER_ID, MEMBER_ID] }).success).toBe(false);
    });

    it('bulk impact requires a population (except policy targets) and only bulk-capable changes', () => {
        expect(impactSchema.safeParse({ population: {}, change: { kind: 'CHANGE_POSITION', unit: { kind: 'TEAM', id: T1 }, position: 'TEAM_LEAD' } }).success).toBe(false);
        expect(impactSchema.safeParse({ population: { policyTarget: true }, change: { kind: 'POLICY', target: { targetType: 'COMPANY' }, useDraft: true } }).success).toBe(true);
        expect(impactSchema.safeParse({ population: { teamId: T1 }, change: { kind: 'INDIVIDUAL', grant: ['PROJECT_EDIT'], revoke: [], clear: [] } }).success).toBe(false);
        expect(impactSchema.safeParse({ population: { teamId: T1 }, change: { kind: 'LEAVE_TEAM', teamId: T1 }, limit: 101 }).success).toBe(false);
    });
});

describe('ORG 11 scenario catalogue', () => {
    it('lists the 23 scenarios with a support status', () => {
        expect(SCENARIOS).toHaveLength(23);
        expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(23);
        for (const s of SCENARIOS) expect(['SUPPORTED', 'PARTIAL', 'UNSUPPORTED']).toContain(s.supported);
    });
});
