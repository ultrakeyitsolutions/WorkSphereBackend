/**
 * Who may see which departments (ORG 1G / 1H).
 *
 *   Company Admin (company role, from CompanyActorService.resolve, whatever mode rule
 *   company-role is in: these endpoints are new, so they apply the per-company role from the
 *   start; an admin of another company is only a member here)
 *                 COMPANY scope: every department, the hierarchy and aggregate counts
 *   Employees, managers, team leads
 *                 RELATIONSHIP scope: departments of their own active memberships, plus
 *                 departments linked to teams they lead, manage or belong to, plus, for managers,
 *                 teams in their manager scope (TeamAccessService). No counts.
 *   Clients       nothing (CLIENT_NOT_ELIGIBLE)
 *   No active membership in the company
 *                 nothing (NO_MEMBERSHIP / MEMBERSHIP_NOT_ACTIVE)
 *   Foundation off for the company
 *                 nothing (ORGANIZATION_FOUNDATION_DISABLED)
 *
 * A department outside the caller's scope is reported as not found. No permission is inherited
 * from a department and no position (HEAD…) grants anything. Read once per request
 * (memoizeInRequest) when the request runs in an access context.
 */
import { Types } from 'mongoose';
import { isAdminRoleName } from '../permissions/effective-permissions';
import { CompanyActorService } from '../access-control/actor.service';
import { memoizeInRequest } from '../access-control/access-context';
import { allow, deny } from '../access-control/access-decision';
import type { AccessDecision, AccessRequest } from '../access-control/access.types';
import { DepartmentMembershipService } from './department-membership.service';
import { DepartmentCompatibilityService } from './department-compatibility.service';
import { departmentCapabilities, NO_DEPARTMENT_CAPABILITIES } from './department-capabilities';
import { isOrganizationFoundationEnabled } from './organization-rollout';
import type { DepartmentCapabilities, DepartmentCapabilityKey, DepartmentRestrictionReason, DepartmentViewScope } from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));

/**
 * Engine actions of the ORG 2 management operations and the capability each needs:
 * CREATE create · EDIT edit, move, activate, deactivate · DELETE archive · MANAGE restore ·
 * REVIEW history, dependencies, statistics, members and teams of a department ·
 * ASSIGN (ORG 3) assign, replace, change and remove heads and assistant heads ·
 * STRUCTURE (ORG 4) organization team management (DEPARTMENT_MANAGE_TEAMS).
 */
const MANAGEMENT_ACTIONS: Partial<Record<AccessRequest['action'], DepartmentCapabilityKey>> = {
    CREATE: 'DEPARTMENT_CREATE',
    EDIT: 'DEPARTMENT_UPDATE',
    DELETE: 'DEPARTMENT_ARCHIVE',
    MANAGE: 'DEPARTMENT_RESTORE',
    REVIEW: 'DEPARTMENT_UPDATE',
    ASSIGN: 'DEPARTMENT_ASSIGN_HEAD',
    // ORG 4: organization team management (teams in departments, lead, operators, members, reporting).
    STRUCTURE: 'DEPARTMENT_MANAGE_TEAMS',
};

export interface DepartmentViewer {
    userId: string;
    companyId: string;
    enabled: boolean;
    scope: DepartmentViewScope;
    /** COMPANY: null (all). RELATIONSHIP: the visible ids. NONE: empty. */
    visibleIds: string[] | null;
    /** The caller's CompanyMember id in this company, when they have one. */
    companyMemberId: string | null;
    canViewCounts: boolean;
    capabilities: DepartmentCapabilities;
    restriction: DepartmentRestrictionReason | null;
}

export const DEPARTMENT_RESTRICTION_MESSAGES: Record<DepartmentRestrictionReason, string> = {
    ORGANIZATION_FOUNDATION_DISABLED: 'Departments are not available for your organization yet.',
    CLIENT_NOT_ELIGIBLE: 'Department information is not available to client accounts.',
    NO_MEMBERSHIP: 'You no longer have access to this organization.',
    MEMBERSHIP_NOT_ACTIVE: 'You no longer have access to this organization.',
    NOT_AUTHORIZED: 'You do not have permission to view this.',
};

const none = (userId: string, companyId: string, restriction: DepartmentRestrictionReason, enabled = true): DepartmentViewer => ({
    userId, companyId, enabled, scope: 'NONE', visibleIds: [], companyMemberId: null, canViewCounts: false,
    capabilities: { ...NO_DEPARTMENT_CAPABILITIES }, restriction,
});

export class DepartmentAccessService {
    /** The caller's department scope in a company. */
    static resolveViewer(userId: string, companyId: string): Promise<DepartmentViewer> {
        return memoizeInRequest(`department-viewer:${companyId}:${userId}`, () => this.resolveViewerUncached(userId, companyId));
    }

    private static async resolveViewerUncached(userId: string, companyId: string): Promise<DepartmentViewer> {
        if (!isOrganizationFoundationEnabled(companyId)) return none(userId, companyId, 'ORGANIZATION_FOUNDATION_DISABLED', false);

        const actor = await CompanyActorService.resolveById(userId, companyId);
        if (!actor) return none(userId, companyId, 'NO_MEMBERSHIP');
        if (!actor.hasAccess) return none(userId, companyId, actor.reason === 'MEMBERSHIP_NOT_ACTIVE' ? 'MEMBERSHIP_NOT_ACTIVE' : 'NO_MEMBERSHIP');

        const member = await DepartmentMembershipService.resolveCompanyMember(companyId, userId);
        const companyMemberId = member && member.status === 'ACTIVE' ? member.id : null;

        if (isAdminRoleName(actor.role)) {
            return {
                userId, companyId, enabled: true, scope: 'COMPANY', visibleIds: null, companyMemberId, canViewCounts: true,
                capabilities: departmentCapabilities({
                    DEPARTMENT_VIEW: true, DEPARTMENT_VIEW_HIERARCHY: true,
                    // ORG 2: management, for Company Admins of this company only.
                    DEPARTMENT_CREATE: true, DEPARTMENT_UPDATE: true, DEPARTMENT_ARCHIVE: true, DEPARTMENT_RESTORE: true,
                    // ORG 3: leadership assignments, for Company Admins of this company only.
                    DEPARTMENT_ASSIGN_HEAD: true,
                    // ORG 4: organization team management, Company Admins only.
                    DEPARTMENT_MANAGE_TEAMS: true,
                }),
                restriction: null,
            };
        }
        if ((member?.memberType ?? actor.memberType) === 'CLIENT') return none(userId, companyId, 'CLIENT_NOT_ELIGIBLE');

        const uid = toOid(userId);
        const [own, ofTeams, ofScope] = await Promise.all([
            companyMemberId ? DepartmentMembershipService.departmentIdsFor(companyId, companyMemberId) : Promise.resolve([] as string[]),
            DepartmentCompatibilityService.departmentIdsOfTeams(companyId, { $or: [{ leadId: uid }, { managerIds: uid }, { memberIds: uid }] }),
            this.managerScopeDepartmentIds(companyId, userId, actor.role, actor.memberType),
        ]);
        const visibleIds = [...new Set([...own, ...ofTeams, ...ofScope])];
        return {
            userId, companyId, enabled: true, scope: 'RELATIONSHIP', visibleIds, companyMemberId, canViewCounts: false,
            capabilities: departmentCapabilities({ DEPARTMENT_VIEW: true, DEPARTMENT_VIEW_HIERARCHY: true }), restriction: null,
        };
    }

    /** Departments of the teams in a manager's existing scope (manager identity only). */
    private static async managerScopeDepartmentIds(companyId: string, userId: string, role: string, memberType: string | null): Promise<string[]> {
        if (memberType !== 'MANAGER') return [];
        try {
            const { TeamAccessService } = await import('../manager/services/team-access.service.js');
            const scope = await TeamAccessService.resolveScope(companyId, userId, role);
            if (!scope.allTeamIds.length) return [];
            return DepartmentCompatibilityService.departmentIdsOfTeams(companyId, { _id: { $in: scope.allTeamIds } });
        } catch {
            // A scope that cannot be read widens nothing.
            return [];
        }
    }

    /** Whether the viewer may see this department (existence in the company is checked by the caller). */
    static canSee(viewer: DepartmentViewer, departmentId?: string): boolean {
        if (viewer.scope === 'NONE') return false;
        if (!departmentId || viewer.visibleIds === null) return true;
        return viewer.visibleIds.includes(String(departmentId));
    }

    /**
     * Resource policy for the centralized engine (resource-policies.ts, resourceType DEPARTMENT).
     * VIEW without a resourceId: may the caller use the department views at all.
     * VIEW with a resourceId: may the caller see that department.
     */
    static async decide(request: AccessRequest): Promise<AccessDecision> {
        const policy = 'DEPARTMENT';
        const source = 'DepartmentAccessService';
        const managementKey = MANAGEMENT_ACTIONS[request.action];
        if (request.action !== 'VIEW' && !managementKey) return deny('NOT_IMPLEMENTED', { layer: 'RESOURCE', policy, source });
        const viewer = await this.resolveViewer(request.subject.userId, request.subject.companyId);
        if (viewer.restriction === 'ORGANIZATION_FOUNDATION_DISABLED') return deny('FEATURE_ACCESS_DENIED', { layer: 'COMPANY_FEATURE', policy, source, rule: 'organization-foundation' });
        if (viewer.restriction === 'NO_MEMBERSHIP') return deny('NO_MEMBERSHIP', { layer: 'MEMBERSHIP', policy, source });
        if (viewer.restriction === 'MEMBERSHIP_NOT_ACTIVE') return deny('MEMBERSHIP_NOT_ACTIVE', { layer: 'MEMBERSHIP', policy, source });
        if (viewer.restriction === 'CLIENT_NOT_ELIGIBLE') return deny('INSUFFICIENT_ROLE', { layer: 'ROLE', policy, source });
        if (managementKey) {
            // ORG 2: management needs the company-wide (Company Admin) scope and the capability.
            // Memberships, positions and team relationships never grant it.
            if (viewer.scope !== 'COMPANY' || !viewer.capabilities[managementKey]) return deny('INSUFFICIENT_ROLE', { layer: 'ROLE', policy, source });
            return allow({ layer: 'ROLE', policy, source, scope: { kind: 'COMPANY' } });
        }
        if (request.resourceId && !this.canSee(viewer, request.resourceId)) return deny('OUT_OF_SCOPE', { layer: 'RELATIONSHIP', policy, source });
        return viewer.scope === 'COMPANY'
            ? allow({ layer: 'ROLE', policy, source, scope: { kind: 'COMPANY' } })
            : allow({ layer: 'RELATIONSHIP', policy, source, scope: { kind: 'RELATIONSHIP', relationship: 'DEPARTMENT_MEMBERSHIP_OR_TEAM' } });
    }
}

export default DepartmentAccessService;
