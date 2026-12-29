/** Simple switches: "closest setting wins", pure functions (no database). */
import { describe, expect, it } from 'vitest';
import { closestKeys, finalHold, holdForResource, holdGeneral, parentLayersOf, resolveLayers, resolveOrg } from '../src/modules/organization/permissions/org-permission-resolver';
import { resolveOptionsFor } from '../src/modules/organization/permissions/org-permission-catalogue';
import { groupModuleSet, groupModuleState } from '../src/modules/companyadmin/module-access/module-group-access';
import type { OrgPath, PolicyRule, PolicySet, ResolvedPolicy, ResourceOrgContext } from '../src/modules/organization/permissions/org-permission.types';

const C = 'PROJECT_CREATE';
const policy = (key: string, state: 'ALLOW' | 'DENY', permission = C, scope: PolicyRule['scope'] = null): ResolvedPolicy => ({
    id: key, key, revision: 1, rules: new Map([[permission, { permission, state, scope }]]), ref: { targetType: 'COMPANY', targetId: null, position: null, contextType: null },
});
const setOf = (policies: ResolvedPolicy[], closest = true): PolicySet => ({ companyId: 'c', companyRevision: 1, byKey: new Map(policies.map((p) => [p.key, p])), closest });
const dept = (chain: string[], position: OrgPath['position'] = 'MEMBER'): OrgPath => ({ kind: 'DEPARTMENT', departmentChain: chain, teamId: null, position });
const team = (teamId: string, chain: string[], more: Partial<OrgPath> = {}): OrgPath => ({ kind: 'TEAM', departmentChain: chain, teamId, position: 'MEMBER', ...more });
const decide = (policies: ResolvedPolicy[], paths: OrgPath[], permission = C, closest = true) => resolveOrg(setOf(policies, closest), paths, permission, 'COMPANY', resolveOptionsFor(permission));
const hold = (policies: ResolvedPolicy[], paths: OrgPath[], permission = C, closest = true) => holdGeneral(decide(policies, paths, permission, closest));
const inTech = [dept(['tech']), team('full', ['tech'])];

describe('closest setting wins', () => {
    it('department Off reaches its teams and members; nothing set says nothing', () => {
        expect(hold([policy('DEPARTMENT:tech', 'DENY')], inTech)).toBe('NOT_HELD');
        expect(hold([policy('DEPARTMENT:tech', 'DENY')], [dept(['hr'])])).toBe('NONE');
        expect(hold([], inTech)).toBe('NONE');
    });

    it('a team On inside an Off department, and a team Off inside an On department', () => {
        expect(hold([policy('DEPARTMENT:tech', 'DENY'), policy('TEAM:full', 'ALLOW')], inTech)).toBe('HELD');
        expect(hold([policy('DEPARTMENT:tech', 'ALLOW'), policy('TEAM:full', 'DENY')], inTech)).toBe('NOT_HELD');
    });

    it('a department On inside an Off company, and a sub-department over its parent', () => {
        expect(hold([policy('COMPANY', 'DENY'), policy('DEPARTMENT:tech', 'ALLOW')], inTech)).toBe('HELD');
        expect(hold([policy('DEPARTMENT:tech', 'DENY'), policy('DEPARTMENT:web', 'ALLOW')], [dept(['tech']), dept(['tech', 'web'])])).toBe('HELD');
    });

    it('two teams that disagree: Off wins, in any order', () => {
        const rules = [policy('TEAM:full', 'ALLOW'), policy('TEAM:qa', 'DENY')];
        expect(hold(rules, [team('full', ['tech']), team('qa', ['tech'])])).toBe('NOT_HELD');
        expect(hold(rules, [team('qa', ['tech']), team('full', ['tech'])])).toBe('NOT_HELD');
    });

    it('a team Off stands even when another team of the person follows an On department', () => {
        expect(hold([policy('DEPARTMENT:tech', 'ALLOW'), policy('TEAM:qa', 'DENY')], [...inTech, team('qa', ['tech'])])).toBe('NOT_HELD');
    });

    it('an unrelated department that is Off still counts', () => {
        expect(hold([policy('DEPARTMENT:hr', 'DENY'), policy('TEAM:full', 'ALLOW')], [...inTech, dept(['hr'])])).toBe('NOT_HELD');
    });

    it('a position rule is closer than its own unit', () => {
        const rules = [policy('DEPARTMENT:tech', 'DENY'), policy('POSITION:DEPARTMENT:tech:HEAD', 'ALLOW')];
        expect(hold(rules, [dept(['tech'], 'HEAD'), team('full', ['tech'])])).toBe('HELD');
        expect(hold(rules, [dept(['tech'])])).toBe('NOT_HELD');
        expect(closestKeys(team('full', ['tech'])).slice(-2)).toEqual(['TEAM:full', 'POSITION:TEAM:full:MEMBER']);
    });

    it('delegated access can add but never takes away', () => {
        const delegated = team('qa', ['ops'], { delegation: { id: 'd', permissions: [C], scope: 'TEAM', sourceUserId: 'u' } });
        expect(hold([policy('TEAM:qa', 'DENY')], [...inTech, delegated])).toBe('NONE');
        expect(hold([policy('TEAM:qa', 'ALLOW')], [...inTech, delegated])).toBe('HELD');
    });

    it('a suspended department membership gives no department On', () => {
        expect(hold([policy('DEPARTMENT:tech', 'ALLOW')], [team('full', ['tech'], { departmentAccess: false })])).toBe('NONE');
    });

    it('the person\u2019s own setting wins both ways; revoke first', () => {
        expect(finalHold({ org: 'NOT_HELD', legacy: true, revoked: false, isClient: false, individual: true })).toBe(true);
        expect(finalHold({ org: 'HELD', legacy: true, revoked: true, isClient: false, individual: true })).toBe(false);
    });

    it('without the switches a wider Deny still wins', () => {
        expect(hold([policy('DEPARTMENT:tech', 'DENY'), policy('TEAM:full', 'ALLOW')], inTech, C, false)).toBe('NOT_HELD');
    });

    it('organization capabilities keep the old rule (a wider Deny always wins)', () => {
        const T = 'ORG_TRANSFER_BETWEEN_TEAMS';
        expect(hold([policy('DEPARTMENT:tech', 'DENY', T), policy('TEAM:full', 'ALLOW', T, 'TEAM')], inTech, T)).toBe('NOT_HELD');
    });

    it('the editor shows what a team follows: the closest level above it', () => {
        const set = setOf([policy('COMPANY', 'ALLOW'), policy('DEPARTMENT:tech', 'DENY'), policy('POSITION:DEPARTMENT:tech:MEMBER', 'ALLOW')]);
        const r = resolveLayers(parentLayersOf(set, team('full', ['tech']), 'TEAM:full', true), C, 'COMPANY', true);
        expect(r.state).toBe('DENY');
        expect(r.origin?.targetKey).toBe('DEPARTMENT:tech');
    });
});

describe('record permissions', () => {
    const P = 'PROJECT_UPDATE';
    const ctx = (over: Partial<ResourceOrgContext> = {}): ResourceOrgContext => ({
        resourceId: 'p', teamIds: new Set(), departmentIds: new Set(), departmentAncestry: new Map(), own: false, assigned: false, confidential: false, ...over,
    });
    it('Off refuses every project, On never opens the whole company', () => {
        expect(holdForResource(decide([policy('TEAM:full', 'DENY', P)], inTech, P), ctx({ own: true }))).toBe('NOT_HELD');
        const on = decide([policy('TEAM:full', 'ALLOW', P)], inTech, P);
        expect(holdForResource(on, ctx())).toBe('HELD');
        expect(on.grants.every((g) => g.scope === 'TEAM')).toBe(true);
    });
});

describe('page switches of groups', () => {
    const a = 'a'.repeat(24); const b = 'b'.repeat(24);
    const set = groupModuleSet('c', [{ targetKey: `DEPARTMENT:${a}`, overrides: { chat: 'DENY', manager: 'ALLOW' } }, { targetKey: `TEAM:${b}`, overrides: new Map([['chat', 'ALLOW']]) as any }]);
    it('follow the same rule and name the group that decided', () => {
        expect(groupModuleState(set, [dept([a])], 'chat')).toEqual({ state: 'DENY', from: `DEPARTMENT:${a}` });
        expect(groupModuleState(set, [dept([a]), team(b, [a])], 'chat')).toEqual({ state: 'ALLOW', from: `TEAM:${b}` });
        expect(groupModuleState(set, [dept([a])], 'tasks').state).toBe('NONE');
        expect(groupModuleState(set, [dept([a])], 'manager').state).toBe('NONE');
    });
});
