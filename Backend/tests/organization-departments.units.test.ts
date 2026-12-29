/**
 * ORG 1: department logic without a database (rollout parsing, validation, cycles, hierarchy,
 * capabilities, legacy compatibility, preflight helpers).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { parseOrganizationFoundation, isOrganizationFoundationEnabled, setOrganizationFoundationForTests } from '../src/modules/organization/organization-rollout';
import { DepartmentValidationService as V } from '../src/modules/organization/department-validation.service';
import { OrganizationHierarchyService as H } from '../src/modules/organization/organization-hierarchy.service';
import { DEPARTMENT_CAPABILITY_STATUS, departmentCapabilities, NO_DEPARTMENT_CAPABILITIES } from '../src/modules/organization/department-capabilities';
import { DEPARTMENT_CAPABILITY_KEYS } from '../src/modules/organization/department.types';
import { DepartmentCompatibilityService as C } from '../src/modules/organization/department-compatibility.service';
import { departmentCycles, duplicateNameGroups } from '../src/modules/organization/organization-preflight';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);

describe('organization-foundation rollout', () => {
    it('is off by default and for anything unknown', () => {
        expect(parseOrganizationFoundation(undefined, undefined).mode).toBe('off');
        expect(parseOrganizationFoundation('', A).mode).toBe('off');
        const typo = parseOrganizationFoundation('enabled', A);
        expect(typo).toMatchObject({ mode: 'off', invalidMode: true });
    });
    it('reads pilot companies and ignores invalid ids', () => {
        const parsed = parseOrganizationFoundation(' PILOT ', `${A}| not-an-id ,${B.toUpperCase()}`);
        expect(parsed.mode).toBe('pilot');
        expect([...parsed.companies].sort()).toEqual([A, B]);
        expect(parsed.ignoredIds).toBe(1);
    });
    it('opens only listed companies in pilot, all in on, none in off', () => {
        const before = setOrganizationFoundationForTests('pilot', [A]);
        try {
            expect(isOrganizationFoundationEnabled(A)).toBe(true);
            expect(isOrganizationFoundationEnabled(B)).toBe(false);
            expect(isOrganizationFoundationEnabled(undefined)).toBe(false);
            setOrganizationFoundationForTests('on');
            expect(isOrganizationFoundationEnabled(B)).toBe(true);
            setOrganizationFoundationForTests('off', [A]);
            expect(isOrganizationFoundationEnabled(A)).toBe(false);
        } finally {
            setOrganizationFoundationForTests(before.mode, before.companies);
        }
    });
});

describe('department names and codes', () => {
    it('normalizes names consistently (spacing, case, width)', () => {
        expect(V.validateName('  Human   Resources ')).toEqual({ name: 'Human Resources', normalizedName: 'human resources' });
        expect(V.normalizeName('ＥＮＧＩＮＥＥＲＩＮＧ').normalizedName).toBe('engineering');
    });
    it('refuses empty, short, long and markup names', () => {
        for (const bad of ['', ' ', 'A', 'x'.repeat(101), '<script>', 'Ops\u0000']) {
            expect(() => V.validateName(bad), JSON.stringify(bad)).toThrow();
        }
    });
    it('upper-cases codes, allows none, refuses invalid ones', () => {
        expect(V.validateCode(' eng-01 ')).toEqual({ code: 'ENG-01', normalizedCode: 'ENG-01' });
        expect(V.validateCode('')).toEqual({ code: null, normalizedCode: null });
        expect(V.validateCode(null)).toEqual({ code: null, normalizedCode: null });
        for (const bad of ['E', 'a b', 'x'.repeat(21), '-ENG', 'ÉNG']) expect(() => V.validateCode(bad), bad).toThrow();
    });
    it('knows the initial organizational positions only', () => {
        expect(['HEAD', 'ASSISTANT_HEAD', 'MEMBER', 'head'].every((p) => V.isKnownPosition(p))).toBe(true);
        expect(V.isKnownPosition('CEO')).toBe(false);
    });
});

describe('hierarchy cycles', () => {
    const links = [
        { id: 'root', parentId: null }, { id: 'a', parentId: 'root' }, { id: 'b', parentId: 'a' }, { id: 'c', parentId: 'b' },
    ];
    it('detects self-parent and descendant-parent moves', () => {
        expect(V.wouldCreateCycle(links, 'a', 'a')).toBe(true);
        expect(V.wouldCreateCycle(links, 'a', 'c')).toBe(true);
        expect(V.wouldCreateCycle(links, 'c', 'root')).toBe(false);
        expect(V.wouldCreateCycle(links, null, 'c')).toBe(false);
    });
    it('finds stored cycles without looping', () => {
        const bad = [{ id: 'x', parentId: 'y' }, { id: 'y', parentId: 'x' }, { id: 'z', parentId: 'x' }, { id: 's', parentId: 's' }];
        expect([...V.findCycles(bad)].sort()).toEqual(['s', 'x', 'y']);
        expect(departmentCycles(bad.map((l) => ({ _id: l.id, parentDepartmentId: l.parentId }))).sort()).toEqual(['s', 'x', 'y']);
    });
});

describe('hierarchy build', () => {
    const node = (id: string, parent: string | null, sortOrder = 0) => ({ id, name: id.toUpperCase(), code: null, status: 'ACTIVE' as const, parentDepartmentId: parent, sortOrder });
    it('nests children, orders by sortOrder then name, reports depth', () => {
        const { roots, maxDepth } = H.build([node('eng', null, 1), node('fe', 'eng', 2), node('be', 'eng', 1), node('hr', null, 0), node('web', 'fe')]);
        expect(roots.map((r) => r.id)).toEqual(['hr', 'eng']);
        expect(roots[1].children.map((c) => c.id)).toEqual(['be', 'fe']);
        expect(roots[1].children[1].children[0]).toMatchObject({ id: 'web', depth: 2 });
        expect(maxDepth).toBe(2);
        expect(roots[0].counts).toBeNull();
    });
    it('turns orphans, hidden parents and cycles into roots instead of failing', () => {
        const { roots } = H.build([node('x', 'y'), node('y', 'x'), node('orphan', 'missing'), node('ok', null)]);
        expect(roots.map((r) => r.id).sort()).toEqual(['ok', 'orphan', 'x', 'y']);
        expect(roots.every((r) => r.children.length === 0)).toBe(true);
    });
    it('adds counts when given, zero for departments without any', () => {
        const counts = new Map([['eng', { activeMembers: 3, teams: 1, subdepartments: 0 }]]);
        const { roots } = H.build([node('eng', null), node('hr', null)], counts);
        expect(roots.find((r) => r.id === 'eng')!.counts).toEqual({ activeMembers: 3, teams: 1, subdepartments: 0 });
        expect(roots.find((r) => r.id === 'hr')!.counts).toEqual({ activeMembers: 0, teams: 0, subdepartments: 0 });
    });
    it('builds a path root-first and stops on cycles', () => {
        const byId = new Map([['a', { id: 'a', parentDepartmentId: null }], ['b', { id: 'b', parentDepartmentId: 'a' }], ['c', { id: 'c', parentDepartmentId: 'b' }]]);
        expect(H.pathTo('c', byId).map((p) => p.id)).toEqual(['a', 'b']);
        const loop = new Map([['a', { id: 'a', parentDepartmentId: 'b' }], ['b', { id: 'b', parentDepartmentId: 'a' }]]);
        expect(H.pathTo('a', loop).map((p) => p.id)).toEqual(['b']);
    });
});

describe('department capabilities', () => {
    it('lists every requested key once; view (ORG 1) and management (ORG 2) keys are implemented', () => {
        expect(new Set(DEPARTMENT_CAPABILITY_KEYS).size).toBe(11);
        const active = Object.entries(DEPARTMENT_CAPABILITY_STATUS).filter(([, v]) => v.status === 'ACTIVE').map(([k]) => k).sort();
        // ORG 3 adds DEPARTMENT_ASSIGN_HEAD; ORG 4 adds DEPARTMENT_MANAGE_TEAMS.
        expect(active).toEqual(['DEPARTMENT_ARCHIVE', 'DEPARTMENT_ASSIGN_HEAD', 'DEPARTMENT_CREATE', 'DEPARTMENT_MANAGE_TEAMS', 'DEPARTMENT_RESTORE', 'DEPARTMENT_UPDATE', 'DEPARTMENT_VIEW', 'DEPARTMENT_VIEW_HIERARCHY']);
    });
    it('can never report an unimplemented capability as allowed', () => {
        const all = Object.fromEntries(DEPARTMENT_CAPABILITY_KEYS.map((k) => [k, true]));
        const result = departmentCapabilities(all);
        expect(result.DEPARTMENT_VIEW).toBe(true);
        expect(result.DEPARTMENT_CREATE).toBe(true); // ORG 2
        expect(result.DEPARTMENT_ASSIGN_HEAD).toBe(true); // ORG 3
        expect(result.DEPARTMENT_MANAGE_TEAMS).toBe(true); // ORG 4
        for (const key of ['DEPARTMENT_MANAGE_MEMBERS', 'DEPARTMENT_MANAGE_PERMISSIONS', 'DEPARTMENT_TRANSFER_MEMBERS'] as const) {
            expect(result[key]).toBe(false); // later phases: still never true
        }
        expect(departmentCapabilities({}).DEPARTMENT_CREATE).toBe(false);
        expect(departmentCapabilities({}).DEPARTMENT_ASSIGN_HEAD).toBe(false);
        expect(Object.values(NO_DEPARTMENT_CAPABILITIES).every((v) => v === false)).toBe(true);
    });
});

describe('legacy compatibility', () => {
    it('describes how a team refers to a department today', () => {
        expect(C.describeTeam({ _id: 't1', departmentId: A })).toMatchObject({ state: 'LEGACY_ONLY', legacyDesignationId: A, departmentId: null });
        expect(C.describeTeam({ _id: 't2', departmentName: 'Ops' })).toMatchObject({ state: 'LEGACY_ONLY', legacyDepartmentName: 'Ops' });
        expect(C.describeTeam({ _id: 't3', departmentId: A, organizationDepartmentId: B })).toMatchObject({ state: 'LINKED', departmentId: B, legacyDesignationId: A });
        expect(C.describeTeam({ _id: 't4' }).state).toBe('UNASSIGNED');
    });
    it('groups department-like names that differ only by case and spacing', () => {
        const groups = duplicateNameGroups([{ _id: 1, name: 'Engineering' }, { _id: 2, name: ' engineering ' }, { _id: 3, name: 'HR' }, { _id: 4, name: 'Human  Resources' }, { _id: 5, name: 'human resources' }]);
        expect(groups.map((g) => g.sort())).toEqual([['1', '2'], ['4', '5']]);
    });
});
