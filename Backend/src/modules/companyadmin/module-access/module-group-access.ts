/**
 * Page switches of departments and teams, decided with the same "closest setting wins" resolver as
 * the permission switches (org-permission-resolver.ts). Pure: no query.
 */
import { resolveOrg } from '../../organization/permissions/org-permission-resolver';
import type { OrgPath, PolicyRule, PolicySet, PolicyTargetRef, ResolvedPolicy } from '../../organization/permissions/org-permission.types';
import type { IGroupModuleOverride, OverrideState } from './module-access.types';

const entriesOf = (overrides: IGroupModuleOverride['overrides']): Array<[string, OverrideState]> =>
    overrides instanceof Map ? [...overrides.entries()] : Object.entries(overrides || {});

export function groupModuleSet(companyId: string, groups: IGroupModuleOverride[]): PolicySet {
    const byKey = new Map<string, ResolvedPolicy>();
    for (const group of groups) {
        const [kind, id] = group.targetKey.split(':');
        const rules = new Map<string, PolicyRule>();
        for (const [key, state] of entriesOf(group.overrides)) {
            if (key === 'manager') continue; // only ever given per person
            if (state === 'ALLOW' || state === 'DENY') rules.set(key, { permission: key, state, scope: null });
        }
        const ref: PolicyTargetRef = { targetType: kind as 'DEPARTMENT' | 'TEAM', targetId: id, position: null, contextType: null };
        byKey.set(group.targetKey, { id: group.targetKey, key: group.targetKey, ref, revision: 0, rules });
    }
    return { companyId, companyRevision: 0, byKey, closest: true };
}

/** What a person's groups say about one page, and which group decided. */
export function groupModuleState(set: PolicySet, paths: OrgPath[], moduleKey: string): { state: 'ALLOW' | 'DENY' | 'NONE'; from: string | null } {
    const decision = resolveOrg(set, paths, moduleKey, 'COMPANY', { general: true });
    return { state: decision.state, from: decision.state === 'NONE' ? null : decision.trail.find((r) => r.origin)?.origin?.targetKey ?? null };
}
