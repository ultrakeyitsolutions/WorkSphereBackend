/**
 * ORG 8D: which of the holder's organizational paths a delegation lends to the delegate (pure, no
 * database): per type, only delegable selected permissions, never the source's individually revoked
 * ones, team delegations always team-scoped, and nothing when the source no longer holds the position.
 *
 * Written in ORG 8 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { describe, expect, it } from 'vitest';
import { delegatedPathsOf, selectSourcePaths, type DelegationFacts } from '../src/modules/organization/delegations/delegation-paths';
import { DELEGABLE_PERMISSIONS } from '../src/modules/organization/permissions/org-permission-catalogue';
import { PROTECTED_AUTHORITY } from '../src/modules/organization/delegations/delegation.types';
import type { OrgPath } from '../src/modules/organization/permissions/org-permission.types';

const D_ROOT = 'a'.repeat(24);
const D_CHILD = 'b'.repeat(24);
const T1 = 'c'.repeat(24);
const T2 = 'd'.repeat(24);

const headOfChild: OrgPath = { kind: 'DEPARTMENT', departmentChain: [D_ROOT, D_CHILD], teamId: null, position: 'HEAD' } as OrgPath;
const assistantOfRoot: OrgPath = { kind: 'DEPARTMENT', departmentChain: [D_ROOT], teamId: null, position: 'ASSISTANT_HEAD' } as OrgPath;
const leadOfT1: OrgPath = { kind: 'TEAM', departmentChain: [D_ROOT, D_CHILD], teamId: T1, position: 'TEAM_LEAD' } as OrgPath;
const operatorOfT2: OrgPath = { kind: 'TEAM', departmentChain: [D_ROOT], teamId: T2, position: 'TEAM_OPERATOR' } as OrgPath;
const ALL = [headOfChild, assistantOfRoot, leadOfT1, operatorOfT2];

const facts = (over: Partial<DelegationFacts>): DelegationFacts => ({
    id: 'e'.repeat(24), type: 'SELECTED_PERMISSIONS', departmentId: null, teamId: null,
    permissions: DELEGABLE_PERMISSIONS.slice(0, 3), resourceScope: 'DEPARTMENT', sourceUserId: 'f'.repeat(24), ...over,
});

describe('ORG 8 delegated paths', () => {
    it('selects only the position the acting type names, in the named unit', () => {
        expect(selectSourcePaths(ALL, { type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD, teamId: null })).toEqual([headOfChild]);
        expect(selectSourcePaths(ALL, { type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_ROOT, teamId: null })).toEqual([]);
        expect(selectSourcePaths(ALL, { type: 'ACTING_ASSISTANT_HEAD', departmentId: D_ROOT, teamId: null })).toEqual([assistantOfRoot]);
        expect(selectSourcePaths(ALL, { type: 'ACTING_TEAM_LEAD', departmentId: null, teamId: T1 })).toEqual([leadOfT1]);
        expect(selectSourcePaths(ALL, { type: 'ACTING_TEAM_LEAD', departmentId: null, teamId: T2 })).toEqual([]);
        expect(selectSourcePaths(ALL, { type: 'ACTING_TEAM_OPERATOR', departmentId: null, teamId: T2 })).toEqual([operatorOfT2]);
    });

    it('selected permissions use the team, or every path inside the department', () => {
        expect(selectSourcePaths(ALL, { type: 'SELECTED_PERMISSIONS', departmentId: null, teamId: T1 })).toEqual([leadOfT1]);
        expect(selectSourcePaths(ALL, { type: 'SELECTED_PERMISSIONS', departmentId: D_CHILD, teamId: null })).toEqual([headOfChild, leadOfT1]);
        expect(selectSourcePaths(ALL, { type: 'SELECTED_PERMISSIONS', departmentId: null, teamId: null })).toEqual([]);
    });

    it('lends nothing once the source no longer holds the position (ended, suspended, inactive unit)', () => {
        expect(delegatedPathsOf([], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD }))).toEqual([]);
        expect(delegatedPathsOf([assistantOfRoot], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_ROOT }))).toEqual([]);
    });

    it('answers only for delegable selected permissions, without the source\'s individually revoked ones', () => {
        const [keep, revoked, extra] = DELEGABLE_PERMISSIONS;
        const protectedKey = PROTECTED_AUTHORITY[0] as string;
        const out = delegatedPathsOf([headOfChild], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD, permissions: [keep, revoked, extra, protectedKey, 'ORG_REQUEST_TRANSFER', keep] }), [revoked]);
        expect(out).toHaveLength(1);
        expect(out[0].delegation?.permissions.sort()).toEqual([keep, extra].sort());
        expect(out[0].delegation?.permissions).not.toContain(protectedKey);
        expect(out[0].delegation?.sourceUserId).toBe('f'.repeat(24));
    });

    it('lends nothing when no delegable permission remains', () => {
        expect(delegatedPathsOf([headOfChild], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD, permissions: [PROTECTED_AUTHORITY[0] as string] }))).toEqual([]);
        expect(delegatedPathsOf([headOfChild], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD, permissions: [] }))).toEqual([]);
    });

    it('team delegations are always team-scoped; department scope follows the delegation', () => {
        const team = delegatedPathsOf([leadOfT1], facts({ type: 'ACTING_TEAM_LEAD', teamId: T1, resourceScope: 'DEPARTMENT_AND_DESCENDANTS' }));
        expect(team[0].delegation?.scope).toBe('TEAM');
        const dept = delegatedPathsOf([headOfChild], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD, resourceScope: 'DEPARTMENT_AND_DESCENDANTS' }));
        expect(dept[0].delegation?.scope).toBe('DEPARTMENT_AND_DESCENDANTS');
    });

    it('never lends delegated paths again (input paths are permanent only, output is marked)', () => {
        const out = delegatedPathsOf([headOfChild], facts({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: D_CHILD }));
        expect(out.every((p) => Boolean(p.delegation))).toBe(true);
        // The original path object is not mutated.
        expect((headOfChild as any).delegation).toBeUndefined();
    });

    it('protected authority and request capabilities are not delegable', () => {
        for (const key of PROTECTED_AUTHORITY) expect(DELEGABLE_PERMISSIONS).not.toContain(key);
        expect(DELEGABLE_PERMISSIONS.some((k) => k.startsWith('ORG_REQUEST_'))).toBe(false);
    });
});
