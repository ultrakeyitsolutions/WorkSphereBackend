/**
 * ORG 8D: which of the source holder's current organizational paths a delegation lends to the
 * delegate. Pure (no query, no clock): OrgPermissionEngine calls it per request, the preview
 * calls it for the impact, so both agree.
 *
 *   ACTING_DEPARTMENT_HEAD   the source's DEPARTMENT path in that department, position HEAD
 *   ACTING_ASSISTANT_HEAD    ... position ASSISTANT_HEAD
 *   ACTING_TEAM_LEAD         the source's TEAM path in that team, position TEAM_LEAD
 *   ACTING_TEAM_OPERATOR     ... position TEAM_OPERATOR
 *   SELECTED_PERMISSIONS     the source's paths in that team, or in that department (and below)
 *
 * Source paths come from permanent relationships only (OrgPermissionEngine.paths never includes
 * delegated paths), so a delegate can never pass temporary authority on: no chains. When the
 * source no longer holds the position (ended, suspended, inactive unit), nothing is selected and
 * the delegated authority stops on the next authorization decision.
 */
import { DELEGABLE_PERMISSIONS } from '../permissions/org-permission-catalogue';
import type { OrgPath, ResourceScope } from '../permissions/org-permission.types';
import type { DelegationType } from './delegation.types';

export interface DelegationFacts {
    id: string;
    type: DelegationType;
    departmentId: string | null;
    teamId: string | null;
    permissions: string[];
    resourceScope: ResourceScope;
    sourceUserId: string;
}

const leafOf = (p: OrgPath) => p.departmentChain[p.departmentChain.length - 1] ?? null;

export function selectSourcePaths(sourcePaths: OrgPath[], d: Pick<DelegationFacts, 'type' | 'departmentId' | 'teamId'>): OrgPath[] {
    switch (d.type) {
        case 'ACTING_DEPARTMENT_HEAD':
            return sourcePaths.filter((p) => p.kind === 'DEPARTMENT' && !!d.departmentId && leafOf(p) === d.departmentId && p.position === 'HEAD');
        case 'ACTING_ASSISTANT_HEAD':
            return sourcePaths.filter((p) => p.kind === 'DEPARTMENT' && !!d.departmentId && leafOf(p) === d.departmentId && p.position === 'ASSISTANT_HEAD');
        case 'ACTING_TEAM_LEAD':
            return sourcePaths.filter((p) => p.kind === 'TEAM' && !!d.teamId && p.teamId === d.teamId && p.position === 'TEAM_LEAD');
        case 'ACTING_TEAM_OPERATOR':
            return sourcePaths.filter((p) => p.kind === 'TEAM' && !!d.teamId && p.teamId === d.teamId && p.position === 'TEAM_OPERATOR');
        case 'SELECTED_PERMISSIONS':
            if (d.teamId) return sourcePaths.filter((p) => p.teamId === d.teamId);
            if (d.departmentId) return sourcePaths.filter((p) => p.departmentChain.includes(d.departmentId!));
            return [];
        default:
            return [];
    }
}

/**
 * The delegated paths of one delegation: selected source paths marked with the delegation,
 * answering only for delegable selected permissions the source has not had individually revoked.
 */
export function delegatedPathsOf(sourcePaths: OrgPath[], d: DelegationFacts, sourceRevoked: string[] = []): OrgPath[] {
    const revoked = new Set(sourceRevoked);
    const permissions = [...new Set(d.permissions)].filter((p) => DELEGABLE_PERMISSIONS.includes(p) && !revoked.has(p));
    if (!permissions.length) return [];
    const scope: ResourceScope = d.teamId ? 'TEAM' : d.resourceScope;
    return selectSourcePaths(sourcePaths, d).map((path) => ({
        ...path,
        delegation: { id: d.id, permissions, scope, sourceUserId: d.sourceUserId },
    }));
}
