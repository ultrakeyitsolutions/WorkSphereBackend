/**
 * ORG 7E: multi-context permission resolution, pure functions (no database).
 *
 * Written in ORG 7 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { describe, expect, it } from 'vitest';
import { buildPaths, covers, holdForResource, holdGeneral, resolveOrg, resolvePath } from '../src/modules/organization/permissions/org-permission-resolver';
import type { OrgPath, PolicyRule, PolicySet, ResolvedPolicy, ResourceOrgContext, ResourceScope } from '../src/modules/organization/permissions/org-permission.types';
import { resolveOptionsFor } from '../src/modules/organization/permissions/org-permission-catalogue';

const P = 'PROJECT_UPDATE';
const policy = (key: string, rules: PolicyRule[], revision = 1): ResolvedPolicy => ({
    id: key, key, revision, rules: new Map(rules.map((r) => [r.permission, r])),
    ref: { targetType: 'COMPANY', targetId: null, position: null, contextType: null },
});
const setOf = (...policies: ResolvedPolicy[]): PolicySet => ({ companyId: 'c', companyRevision: 1, byKey: new Map(policies.map((p) => [p.key, p])) });
const allow = (scope: ResourceScope | null = null, permission = P): PolicyRule => ({ permission, state: 'ALLOW', scope });
const deny = (permission = P): PolicyRule => ({ permission, state: 'DENY', scope: null });
const deptPath = (chain: string[], membership: OrgPath['membership'], position: OrgPath['position'] = 'MEMBER'): OrgPath => ({ kind: 'DEPARTMENT', departmentChain: chain, teamId: null, position, membership });
const teamPath = (teamId: string, chain: string[], over: Partial<OrgPath> = {}): OrgPath => ({ kind: 'TEAM', departmentChain: chain, teamId, position: 'MEMBER', ...over });
const ctx = (over: Partial<ResourceOrgContext> = {}): ResourceOrgContext => ({
    resourceId: 'p1', teamIds: new Set(), departmentIds: new Set(), departmentAncestry: new Map(), own: false, assigned: false, confidential: false, ...over,
});
const inDept = (chain: string[], over: Partial<ResourceOrgContext> = {}) =>
    ctx({ departmentIds: new Set([chain[chain.length - 1]]), departmentAncestry: new Map([[chain[chain.length - 1], chain]]), ...over });
const RESOURCE = { resourceScoped: true };

describe('ORG 7E: department isolation', () => {
    it('a grant from one department reaches only that department\'s records', () => {
        const set = setOf(policy('DEPARTMENT:eng', [allow('DEPARTMENT')]));
        const decision = resolveOrg(set, [deptPath(['eng'], 'PRIMARY'), deptPath(['mkt'], 'SECONDARY')], P, 'COMPANY', RESOURCE);
        expect(holdForResource(decision, inDept(['eng']))).toBe('HELD');
        expect(holdForResource(decision, inDept(['mkt']))).not.toBe('HELD');
    });

    it('the primary department does not override a secondary department\'s DENY for that department', () => {
        const set = setOf(policy('DEPARTMENT:eng', [allow('DEPARTMENT')]), policy('DEPARTMENT:mkt', [deny()]));
        const decision = resolveOrg(set, [deptPath(['eng'], 'PRIMARY'), deptPath(['mkt'], 'SECONDARY')], P, 'COMPANY', RESOURCE);
        expect(holdForResource(decision, inDept(['mkt']))).toBe('NOT_HELD');
    });

    it('a parent DENY still applies through a secondary membership (scope ceilings and denies kept)', () => {
        const set = setOf(policy('DEPARTMENT:eng', [deny()]), policy('DEPARTMENT:plat', [allow('DEPARTMENT')]));
        expect(resolvePath(set, deptPath(['eng', 'plat'], 'SECONDARY'), P, 'COMPANY', RESOURCE).state).toBe('DENY');
    });
});

describe('ORG 7E: a secondary grant never becomes company-wide', () => {
    it('caps a department-level COMPANY scope at department and descendants for record permissions', () => {
        const set = setOf(policy('DEPARTMENT:mkt', [allow('COMPANY')]));
        const r = resolvePath(set, deptPath(['mkt'], 'SECONDARY'), P, 'COMPANY', RESOURCE);
        expect(r.state).toBe('ALLOW');
        expect(r.scope).toBe('DEPARTMENT_AND_DESCENDANTS');
    });

    it('keeps the same grant company-wide through the primary membership', () => {
        const set = setOf(policy('DEPARTMENT:eng', [allow('COMPANY')]));
        expect(resolvePath(set, deptPath(['eng'], 'PRIMARY'), P, 'COMPANY', RESOURCE).scope).toBe('COMPANY');
    });

    it('does not cap the company policy (it is not a secondary department\'s grant)', () => {
        const set = setOf(policy('COMPANY', [allow('COMPANY')]));
        expect(resolvePath(set, deptPath(['mkt'], 'SECONDARY'), P, 'COMPANY', RESOURCE).scope).toBe('COMPANY');
    });

    it('applies only to record-scoped permissions', () => {
        expect(resolveOptionsFor('PROJECT_UPDATE').resourceScoped).toBe(true);
        expect(resolveOptionsFor('PROJECT_CREATE').resourceScoped).toBe(false);
        expect(resolveOptionsFor('ORG_TRANSFER_WITHIN_DEPARTMENT').resourceScoped).toBe(false);
    });
});

describe('ORG 7E: suspended and ended memberships grant nothing through teams', () => {
    const tree = new Map([['eng', { id: 'eng', parentId: null, status: 'ACTIVE' }]]);
    const base = { userId: 'u1', teams: [{ id: 't1', leadId: null, memberIds: ['u1'], departmentId: 'eng' }], teamPositions: new Map<string, string>(), tree } as any;

    it('marks a team path without department access while the department membership is suspended', () => {
        const paths = buildPaths({ ...base, departmentMemberships: [], suspendedDepartmentIds: new Set(['eng']) });
        expect(paths).toHaveLength(1);
        expect(paths[0].departmentAccess).toBe(false);
    });

    it('marks it when the membership ended after the person joined the team', () => {
        const paths = buildPaths({ ...base, departmentMemberships: [], endedDepartments: new Map([['eng', new Date('2026-06-01')]]), teamStartDates: new Map([['t1', new Date('2026-01-01')]]) });
        expect(paths[0].departmentAccess).toBe(false);
    });

    it('keeps department access when the person joined the team after the membership ended (a new, deliberate placement)', () => {
        const paths = buildPaths({ ...base, departmentMemberships: [], endedDepartments: new Map([['eng', new Date('2026-01-01')]]), teamStartDates: new Map([['t1', new Date('2026-06-01')]]) });
        expect(paths[0].departmentAccess).toBeUndefined();
    });

    it('keeps department access for people never in the team\'s department (legacy team members)', () => {
        expect(buildPaths({ ...base, departmentMemberships: [] })[0].departmentAccess).toBeUndefined();
    });

    it('ignores department ALLOW layers on such a path but keeps department DENY layers', () => {
        const allowSet = setOf(policy('DEPARTMENT:eng', [allow('DEPARTMENT')]));
        expect(resolvePath(allowSet, teamPath('t1', ['eng'], { departmentAccess: false }), P, 'COMPANY', RESOURCE).state).toBe('NONE');
        const denySet = setOf(policy('DEPARTMENT:eng', [deny()]));
        expect(resolvePath(denySet, teamPath('t1', ['eng'], { departmentAccess: false }), P, 'COMPANY', RESOURCE).state).toBe('DENY');
    });

    it('a team grant on such a path covers the team only, never the department', () => {
        const grant = { scope: 'DEPARTMENT' as ResourceScope, path: teamPath('t1', ['eng'], { departmentAccess: false }) };
        expect(covers(grant, ctx({ teamIds: new Set(['t1']) }))).toBe(true);
        expect(covers(grant, inDept(['eng']))).toBe(false);
    });

    it('sets primary / secondary on department paths', () => {
        const paths = buildPaths({ ...base, teams: [], departmentMemberships: [{ departmentId: 'eng', position: 'MEMBER', isPrimary: true }] });
        expect(paths[0].membership).toBe('PRIMARY');
    });
});

describe('ORG 7E: deterministic general answers', () => {
    it('a grant through any department makes a general (non-record) permission held; a team-only DENY does not block it', () => {
        const set = setOf(policy('DEPARTMENT:eng', [allow(null, 'PROJECT_CREATE')]), policy('TEAM:t9', [deny('PROJECT_CREATE')]));
        const decision = resolveOrg(set, [deptPath(['eng'], 'SECONDARY'), teamPath('t9', [])], 'PROJECT_CREATE', 'COMPANY');
        expect(holdGeneral(decision)).toBe('HELD');
    });

    it('records without a department are reached only by company-wide grants or direct ownership', () => {
        const set = setOf(policy('DEPARTMENT:eng', [allow('DEPARTMENT')]));
        const decision = resolveOrg(set, [deptPath(['eng'], 'PRIMARY')], P, 'COMPANY', RESOURCE);
        expect(holdForResource(decision, ctx())).not.toBe('HELD');
        expect(holdForResource(decision, ctx({ own: true }))).toBe('HELD');
    });
});
