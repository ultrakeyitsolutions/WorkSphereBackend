/**
 * ORG 5: organization permission resolution, pure functions (no database).
 *
 * Written in ORG 5 and NOT executed yet: the implementation-first workflow runs every test in
 * ORG 12. Expectations follow docs/ORGANIZATION_PERMISSIONS.md.
 */
import { describe, expect, it } from 'vitest';
import {
    buildPaths,
    covers,
    departmentChain,
    finalHold,
    holdForResource,
    holdGeneral,
    parentLayersOf,
    resolveLayers,
    resolveOrg,
    resolvePath,
} from '../src/modules/organization/permissions/org-permission-resolver';
import type { OrgPath, PolicyRule, PolicySet, ResolvedPolicy, ResourceOrgContext, ResourceScope } from '../src/modules/organization/permissions/org-permission.types';
import { targetKeyOf } from '../src/modules/organization/permissions/org-permission.types';
import { normalizeRules, diffRules } from '../src/modules/organization/permissions/org-permission-policy.service';
import { unsupportedRules, ORG_EDITABLE_PERMISSIONS, ORG_INTEGRATIONS, isOrgCapability, resolveOptionsFor } from '../src/modules/organization/permissions/org-permission-catalogue';

const P = 'PROJECT_UPDATE';
const policy = (key: string, rules: PolicyRule[], revision = 1): ResolvedPolicy => ({
    id: key, key, revision, rules: new Map(rules.map((r) => [r.permission, r])),
    ref: { targetType: 'COMPANY', targetId: null, position: null, contextType: null },
});
const setOf = (...policies: ResolvedPolicy[]): PolicySet => ({ companyId: 'c', companyRevision: 1, byKey: new Map(policies.map((p) => [p.key, p])) });
const allow = (scope: ResourceScope | null = null, permission = P): PolicyRule => ({ permission, state: 'ALLOW', scope });
const deny = (permission = P): PolicyRule => ({ permission, state: 'DENY', scope: null });

// Engineering (eng) > Platform (plat); Marketing (mkt). Teams: frontend (eng), mobile (plat), backend (eng).
const deptPath = (chain: string[], position: OrgPath['position'] = 'MEMBER'): OrgPath => ({ kind: 'DEPARTMENT', departmentChain: chain, teamId: null, position });
const teamPath = (teamId: string, chain: string[], position: OrgPath['position'] = 'MEMBER'): OrgPath => ({ kind: 'TEAM', departmentChain: chain, teamId, position });
const ctx = (over: Partial<ResourceOrgContext> = {}): ResourceOrgContext => ({
    resourceId: 'p1', teamIds: new Set(), departmentIds: new Set(), departmentAncestry: new Map(), own: false, assigned: false, confidential: false, ...over,
});
const inTeam = (teamId: string, chain: string[], over: Partial<ResourceOrgContext> = {}) =>
    ctx({ teamIds: new Set([teamId]), departmentIds: new Set([chain[chain.length - 1]]), departmentAncestry: new Map([[chain[chain.length - 1], chain]]), ...over });

describe('ORG 5 resolver: one path', () => {
    it('no policies: NONE (existing behaviour preserved)', () => {
        const r = resolvePath(setOf(), deptPath(['eng']), P, 'COMPANY');
        expect(r.state).toBe('NONE');
    });

    it('INHERIT follows the parent decision', () => {
        const set = setOf(policy('COMPANY', [allow('DEPARTMENT')]), policy('DEPARTMENT:eng', [{ permission: P, state: 'INHERIT', scope: null }]));
        const r = resolvePath(set, deptPath(['eng']), P, 'COMPANY');
        expect(r.state).toBe('ALLOW');
        expect(r.scope).toBe('DEPARTMENT');
    });

    it('a parent DENY cannot be overridden by a child ALLOW', () => {
        const set = setOf(policy('DEPARTMENT:eng', [deny()]), policy('DEPARTMENT:plat', [allow('COMPANY')]), policy('POSITION:DEPARTMENT:plat:HEAD', [allow('COMPANY')]));
        const r = resolvePath(set, deptPath(['eng', 'plat'], 'HEAD'), P, 'COMPANY');
        expect(r.state).toBe('DENY');
        expect(r.origin?.targetKey).toBe('DEPARTMENT:eng');
    });

    it('a child narrows the scope but never widens it', () => {
        const narrow = setOf(policy('COMPANY', [allow('COMPANY')]), policy('DEPARTMENT:eng', [allow('TEAM')]));
        expect(resolvePath(narrow, deptPath(['eng']), P, 'COMPANY').scope).toBe('TEAM');
        const widen = setOf(policy('COMPANY', [allow('TEAM')]), policy('DEPARTMENT:eng', [allow('COMPANY')]));
        expect(resolvePath(widen, deptPath(['eng']), P, 'COMPANY').scope).toBe('TEAM');
    });

    it('an ALLOW scope wider than the permission supports is limited to the widest supported', () => {
        const set = setOf(policy('COMPANY', [allow('COMPANY', 'PROJECT_CREATE')]));
        expect(resolvePath(set, null, 'PROJECT_CREATE', 'COMPANY').scope).toBe('COMPANY');
        const limited = setOf(policy('COMPANY', [allow('COMPANY', 'TASK_CREATE')]));
        expect(resolvePath(limited, null, 'TASK_CREATE', 'ASSIGNED').scope).toBe('ASSIGNED');
    });

    it('evaluates position policies in context order (company → department chain → team)', () => {
        const set = setOf(
            policy('POSITION:COMPANY:-:TEAM_LEAD', [allow('COMPANY')]),
            policy('POSITION:DEPARTMENT:eng:TEAM_LEAD', [allow('DEPARTMENT')]),
            policy('POSITION:TEAM:frontend:TEAM_LEAD', [allow('TEAM')]),
        );
        const r = resolvePath(set, teamPath('frontend', ['eng'], 'TEAM_LEAD'), P, 'COMPANY');
        expect(r.trail.map((s) => s.targetKey)).toEqual(['POSITION:COMPANY:-:TEAM_LEAD', 'POSITION:DEPARTMENT:eng:TEAM_LEAD', 'POSITION:TEAM:frontend:TEAM_LEAD']);
        expect(r.scope).toBe('TEAM');
    });

    it('a position policy applies only to holders of that position', () => {
        const set = setOf(policy('POSITION:TEAM:frontend:TEAM_LEAD', [allow('TEAM')]));
        expect(resolvePath(set, teamPath('frontend', ['eng'], 'MEMBER'), P, 'COMPANY').state).toBe('NONE');
    });
});

describe('ORG 5 resolver: several team contexts', () => {
    // Employee A: Lead in Frontend, Operator in Mobile, Member in Backend.
    const paths = [teamPath('frontend', ['eng'], 'TEAM_LEAD'), teamPath('mobile', ['eng', 'plat'], 'TEAM_OPERATOR'), teamPath('backend', ['eng'], 'MEMBER')];
    const set = setOf(
        policy('POSITION:COMPANY:-:TEAM_LEAD', [allow('TEAM')]),
        policy('POSITION:COMPANY:-:MEMBER', [deny()]),
    );
    const decision = resolveOrg(set, paths, P, 'COMPANY');

    it('Frontend leadership reaches Frontend records', () => {
        expect(holdForResource(decision, inTeam('frontend', ['eng']))).toBe('HELD');
    });

    it('Frontend leadership never reaches Backend records; the Backend member denial applies there', () => {
        expect(holdForResource(decision, inTeam('backend', ['eng']))).toBe('NOT_HELD');
    });

    it('a denial belonging to an unrelated team does not affect other teams', () => {
        // The MEMBER denial (company-context position policy) is relevant to the backend path's team only.
        expect(holdForResource(decision, inTeam('frontend', ['eng']))).toBe('HELD');
    });

    it('a record linked to two teams with a relevant DENY on one is refused (most restrictive)', () => {
        const both = ctx({ teamIds: new Set(['frontend', 'backend']), departmentIds: new Set(['eng']), departmentAncestry: new Map([['eng', ['eng']]]) });
        expect(holdForResource(decision, both)).toBe('NOT_HELD');
    });

    it('general check: held when any path allows', () => {
        expect(holdGeneral(decision)).toBe('HELD');
    });

    it('general check: team-only denials never refuse', () => {
        const onlyDeny = resolveOrg(setOf(policy('TEAM:backend', [deny()])), paths, P, 'COMPANY');
        expect(holdGeneral(onlyDeny)).toBe('NONE');
        expect(holdForResource(onlyDeny, inTeam('frontend', ['eng']))).toBe('NONE');
        expect(holdForResource(onlyDeny, inTeam('backend', ['eng']))).toBe('NOT_HELD');
    });

    describe('permissions without a record: a team rule applies to its members', () => {
        const C = 'PROJECT_CREATE';
        const decide = (policies: ResolvedPolicy[], who: OrgPath[]) => holdGeneral(resolveOrg(setOf(...policies), who, C, 'COMPANY', resolveOptionsFor(C)));
        const inBoth = [deptPath(['eng']), teamPath('backend', ['eng'])];
        it('department and team ALLOW reach every member; a team DENY refuses them', () => {
            expect(decide([policy('DEPARTMENT:eng', [allow(null, C)])], [teamPath('backend', ['eng'])])).toBe('HELD');
            expect(decide([policy('TEAM:backend', [allow(null, C)])], inBoth)).toBe('HELD');
            expect(decide([policy('TEAM:backend', [deny(C)])], inBoth)).toBe('NOT_HELD');
            expect(decide([policy('TEAM:backend', [deny(C)])], [teamPath('frontend', ['eng'])])).toBe('NONE');
        });
        it('a team DENY stands against the company or department ALLOW, through any path', () => {
            for (const key of ['COMPANY', 'DEPARTMENT:eng']) {
                expect(decide([policy(key, [allow(null, C)]), policy('TEAM:backend', [deny(C)])], [...inBoth, teamPath('frontend', ['eng'])])).toBe('NOT_HELD');
            }
        });
        it('a separate ALLOW of another team or department still counts', () => {
            const denied = policy('TEAM:backend', [deny(C)]);
            expect(decide([denied, policy('TEAM:frontend', [allow(null, C)])], [...inBoth, teamPath('frontend', ['eng'])])).toBe('HELD');
            expect(decide([denied, policy('DEPARTMENT:mkt', [allow(null, C)])], [...inBoth, deptPath(['mkt'])])).toBe('HELD');
        });
        it('a department DENY cannot be undone by its team', () => {
            expect(decide([policy('DEPARTMENT:eng', [deny(C)]), policy('TEAM:backend', [allow(null, C)])], inBoth)).toBe('NOT_HELD');
        });
    });

    it('general check: a department denial refuses', () => {
        const d = resolveOrg(setOf(policy('DEPARTMENT:eng', [deny()])), [deptPath(['eng'])], P, 'COMPANY');
        expect(holdGeneral(d)).toBe('NOT_HELD');
    });

    it('a department denial applies to records of that department and below only', () => {
        const d = resolveOrg(setOf(policy('DEPARTMENT:plat', [deny()]), policy('COMPANY', [allow('COMPANY')])), [teamPath('mobile', ['eng', 'plat']), teamPath('frontend', ['eng'])], P, 'COMPANY');
        expect(holdForResource(d, inTeam('mobile', ['eng', 'plat']))).toBe('NOT_HELD');
        expect(holdForResource(d, inTeam('frontend', ['eng']))).toBe('HELD');
    });
});

describe('ORG 5 resolver: scope coverage', () => {
    const grant = (scope: ResourceScope, path: OrgPath | null = teamPath('frontend', ['eng'])) => ({ scope, path });
    it('OWN and ASSIGNED', () => {
        expect(covers(grant('OWN'), ctx({ own: true }))).toBe(true);
        expect(covers(grant('OWN'), ctx({ assigned: true }))).toBe(false);
        expect(covers(grant('ASSIGNED'), ctx({ assigned: true }))).toBe(true);
    });
    it('TEAM, DEPARTMENT, DEPARTMENT_AND_DESCENDANTS, COMPANY', () => {
        expect(covers(grant('TEAM'), inTeam('frontend', ['eng']))).toBe(true);
        expect(covers(grant('TEAM'), inTeam('backend', ['eng']))).toBe(false);
        expect(covers(grant('DEPARTMENT'), inTeam('backend', ['eng']))).toBe(true);
        expect(covers(grant('DEPARTMENT'), inTeam('mobile', ['eng', 'plat']))).toBe(false);
        expect(covers(grant('DEPARTMENT_AND_DESCENDANTS'), inTeam('mobile', ['eng', 'plat']))).toBe(true);
        expect(covers(grant('DEPARTMENT_AND_DESCENDANTS'), inTeam('ads', ['mkt']))).toBe(false);
        expect(covers(grant('COMPANY'), inTeam('ads', ['mkt']))).toBe(true);
    });
    it('a confidential record is reached only through OWN / ASSIGNED', () => {
        expect(covers(grant('COMPANY'), inTeam('frontend', ['eng'], { confidential: true }))).toBe(false);
        expect(covers(grant('COMPANY'), inTeam('frontend', ['eng'], { confidential: true, assigned: true }))).toBe(true);
    });
    it('a grant that exists but does not reach the record is NOT_HELD (the scope limits it)', () => {
        const d = resolveOrg(setOf(policy('COMPANY', [allow('OWN')])), [deptPath(['eng'])], P, 'COMPANY');
        expect(holdForResource(d, inTeam('frontend', ['eng']))).toBe('NOT_HELD');
        expect(holdForResource(d, inTeam('frontend', ['eng'], { own: true }))).toBe('HELD');
    });
});

describe('ORG 5 resolver: final answer', () => {
    it('individual DENY wins over an organization grant', () => {
        expect(finalHold({ org: 'HELD', legacy: true, revoked: true, isClient: false })).toBe(false);
    });
    it('organization DENY wins over role and individual ALLOW', () => {
        expect(finalHold({ org: 'NOT_HELD', legacy: true, revoked: false, isClient: false })).toBe(false);
    });
    it('missing organization policy keeps the existing answer', () => {
        expect(finalHold({ org: 'NONE', legacy: true, revoked: false, isClient: false })).toBe(true);
        expect(finalHold({ org: 'NONE', legacy: false, revoked: false, isClient: false })).toBe(false);
    });
    it('organization grants enable an action the role lacks', () => {
        expect(finalHold({ org: 'HELD', legacy: false, revoked: false, isClient: false })).toBe(true);
    });
    it('clients never receive organization grants', () => {
        expect(finalHold({ org: 'HELD', legacy: false, revoked: false, isClient: true })).toBe(false);
    });
});

describe('ORG 5 paths', () => {
    const tree = new Map([
        ['eng', { id: 'eng', parentId: null, status: 'ACTIVE' }],
        ['plat', { id: 'plat', parentId: 'eng', status: 'ACTIVE' }],
        ['old', { id: 'old', parentId: 'eng', status: 'INACTIVE' }],
        ['loopA', { id: 'loopA', parentId: 'loopB', status: 'ACTIVE' }],
        ['loopB', { id: 'loopB', parentId: 'loopA', status: 'ACTIVE' }],
    ]);
    it('chains root first; inactive links and cycles give no chain', () => {
        expect(departmentChain('plat', tree)).toEqual(['eng', 'plat']);
        expect(departmentChain('old', tree)).toBeNull();
        expect(departmentChain('loopA', tree)).toBeNull();
        expect(departmentChain('missing', tree)).toBeNull();
    });
    it('builds department and team paths with positions; inactive organization relationships give nothing', () => {
        const paths = buildPaths({
            userId: 'u',
            departmentMemberships: [{ departmentId: 'plat', position: 'HEAD' }, { departmentId: 'old', position: 'HEAD' }],
            teams: [
                { id: 't1', leadId: 'u', memberIds: [], departmentId: 'eng' },
                { id: 't2', leadId: 'x', memberIds: ['u'], departmentId: 'plat' },
                { id: 't3', leadId: 'x', memberIds: ['u'], departmentId: 'old' },
                { id: 't4', leadId: 'x', memberIds: ['u'], departmentId: null },
            ],
            teamPositions: new Map([['t2', 'TEAM_OPERATOR']]),
            tree,
        });
        expect(paths).toEqual([
            // ORG 7E: department paths carry the membership kind (null when the primary flag is unknown).
            { kind: 'DEPARTMENT', departmentChain: ['eng', 'plat'], teamId: null, position: 'HEAD', membership: null },
            { kind: 'TEAM', departmentChain: ['eng'], teamId: 't1', position: 'TEAM_LEAD' },
            { kind: 'TEAM', departmentChain: ['eng', 'plat'], teamId: 't2', position: 'TEAM_OPERATOR' },
            { kind: 'TEAM', departmentChain: [], teamId: 't4', position: 'MEMBER' },
        ]);
    });
    it('an operator record for someone no longer in Team.memberIds gives no operator position', () => {
        const paths = buildPaths({ userId: 'u', departmentMemberships: [], teams: [{ id: 't', leadId: 'x', memberIds: [], departmentId: null }], teamPositions: new Map([['t', 'TEAM_OPERATOR']]), tree });
        expect(paths).toEqual([]);
    });
});

describe('ORG 5 editor helpers', () => {
    it('parent layers stop before the target itself (inherited values, locks)', () => {
        const set = setOf(policy('COMPANY', [allow('COMPANY')]), policy('DEPARTMENT:eng', [deny()]), policy('DEPARTMENT:plat', [allow('TEAM')]));
        const parents = parentLayersOf(set, deptPath(['eng', 'plat']), 'DEPARTMENT:plat');
        expect(parents.map((l) => l.policy.key)).toEqual(['COMPANY', 'DEPARTMENT:eng']);
        expect(resolveLayers(parents, P, 'COMPANY').state).toBe('DENY');
    });
    it('parent layers of a target without a published policy', () => {
        const set = setOf(policy('COMPANY', [allow('COMPANY')]), policy('DEPARTMENT:eng', [allow('DEPARTMENT')]));
        const parents = parentLayersOf(set, teamPath('frontend', ['eng']), 'TEAM:frontend');
        expect(parents.map((l) => l.policy.key)).toEqual(['COMPANY', 'DEPARTMENT:eng']);
        expect(resolveLayers(parents, P, 'COMPANY')).toMatchObject({ state: 'ALLOW', scope: 'DEPARTMENT' });
    });
    it('target keys: department and sub-department share one key space', () => {
        expect(targetKeyOf({ targetType: 'SUB_DEPARTMENT', targetId: 'x', position: null, contextType: null })).toBe('DEPARTMENT:x');
        expect(targetKeyOf({ targetType: 'ORGANIZATION_POSITION', targetId: null, position: 'HEAD', contextType: 'COMPANY' })).toBe('POSITION:COMPANY:-:HEAD');
    });
    it('normalizes rules: INHERIT removed, DENY without scope, stable order', () => {
        expect(normalizeRules([
            { permission: 'TASK_DELETE', state: 'DENY', scope: 'TEAM' },
            { permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'TEAM' },
            { permission: 'TASK_ASSIGN', state: 'INHERIT' },
        ])).toEqual([
            { permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'TEAM' },
            { permission: 'TASK_DELETE', state: 'DENY', scope: null },
        ]);
    });
    it('diffs rule lists by permission', () => {
        expect(diffRules([allow('TEAM')], [allow('DEPARTMENT')])).toHaveLength(1);
        expect(diffRules([allow('TEAM')], [allow('TEAM')])).toHaveLength(0);
    });
    it('refuses unsupported keys and scopes; never activates inactive keys', () => {
        expect(unsupportedRules([{ permission: 'REPORT_READ', state: 'ALLOW', scope: null }])).toEqual([{ permission: 'REPORT_READ', reason: 'NOT_EDITABLE' }]);
        expect(unsupportedRules([{ permission: 'USER_PERMISSIONS_MANAGE', state: 'ALLOW', scope: null }])[0].reason).toBe('NOT_EDITABLE');
        expect(unsupportedRules([{ permission: 'MANAGER_TASKS_CREATE', state: 'ALLOW', scope: null }])[0].reason).toBe('NOT_EDITABLE');
        expect(unsupportedRules([{ permission: 'PROJECT_CREATE', state: 'ALLOW', scope: 'TEAM' }])[0].reason).toBe('SCOPE_NOT_SUPPORTED');
        // ORG 5 session permissions, plus the ORG 6G / ORG 9 organization capabilities (unit-scoped, never
        // session permissions, never COMPANY-wide). Nothing else, and no inactive catalogue key.
        expect([...ORG_EDITABLE_PERMISSIONS].sort()).toEqual([
            'ORG_APPROVE_REQUESTS', 'ORG_MANAGE_OPERATORS', 'ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER', 'ORG_REQUEST_MEMBERSHIP_CHANGE',
            'ORG_REQUEST_TEAM_LEAD_REPLACEMENT', 'ORG_TRANSFER_BETWEEN_TEAMS', 'ORG_TRANSFER_WITHIN_DEPARTMENT',
            'PROJECT_CREATE', 'PROJECT_DELETE', 'PROJECT_UPDATE', 'QUICK_MEETING_CREATE', 'TASK_ASSIGN', 'TASK_CREATE', 'TASK_DELETE', 'TASK_UPDATE',
        ]);
        for (const key of ORG_EDITABLE_PERMISSIONS.filter((k) => k.startsWith('ORG_'))) {
            expect(isOrgCapability(key)).toBe(true);
            expect(ORG_INTEGRATIONS[key].scopes).not.toContain('COMPANY');
        }
    });
});
