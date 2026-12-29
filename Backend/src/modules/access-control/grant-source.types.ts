/**
 * Where a permission can come from (PR 8G): the extension point for hierarchical inheritance.
 *
 * Only sources with business logic that exists today are registered as implemented:
 *
 *   COMPANY         company feature toggles and the subscription (they switch whole modules)
 *   ROLE            permissions of the company role (Role.permissions), plus the default-on set
 *   MEMBER          an admin's grant or revoke for this person in this company
 *                   (CompanyMember.granted/revokedPermissions, PR 9; the account-level
 *                   User.granted/revokedPermissions until the membership is migrated)
 *   MANAGER         the ManagerPermission record (permissions minus restrictions)
 *   TEAM            relationships through a team (Team.leadId / memberIds / managerIds) and
 *                   manager assignments on a team (ManagerAssignment, access level)
 *   PROJECT         relationships to a project (creator, in charge, member, client) and
 *                   manager assignments on a project
 *
 *   DEPARTMENT      ORG 5: published organization policies of a department (and position
 *                   policies set in it), inherited down the department chain
 *                   (organization/permissions, rule organization-permissions).
 *   SUB_DEPARTMENT  as DEPARTMENT (a subdepartment is a Department with a parent).
 *
 * Nothing here stores grants or reads the database.
 */
import type { AccessScope } from './access.types';

export const PERMISSION_SOURCE_TYPES = [
    'COMPANY',
    'ROLE',
    'MEMBER',
    'MANAGER',
    'TEAM',
    'PROJECT',
    'DEPARTMENT',
    'SUB_DEPARTMENT',
] as const;
export type PermissionSourceType = (typeof PERMISSION_SOURCE_TYPES)[number];

export type GrantEffect = 'ALLOW' | 'DENY';

/** One statement "this subject has / has not this permission, here, because of that". */
export interface PermissionSource {
    sourceType: PermissionSourceType;
    /** Who the statement is about: USER, ROLE, TEAM, PROJECT, DEPARTMENT… */
    subjectType: 'USER' | 'ROLE' | 'COMPANY' | 'TEAM' | 'PROJECT' | 'DEPARTMENT' | 'SUB_DEPARTMENT';
    subjectId: string | null;
    companyId: string;
    permissionKey: string;
    effect: GrantEffect;
    scope: AccessScope;
    resourceType?: string;
    resourceId?: string;
    /** Only where the stored record has dates (ManagerAssignment.startDate / endDate). */
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    /** The record it comes from: collection and id, never its contents. */
    sourceRef?: { collection: string; id?: string };
}

/** Descriptor of a grant source for the registry and documentation. */
export interface GrantSource {
    type: PermissionSourceType;
    /** Has business logic and storage today. */
    implemented: boolean;
    /** Where it is stored. */
    storage: string[];
    /** The service that reads it. */
    readBy: string[];
    /** Order of precedence (lower applies first); see precedence below. */
    precedence: number;
    note: string;
}

/**
 * Registered sources. Precedence (existing behaviour, documented in
 * docs/ACCESS_CONTROL_BASELINE.md "Permission precedence"):
 *   1. COMPANY: a module switched off by the plan or the company refuses before any grant.
 *   2. ROLE + defaults, then MEMBER grants added, then MEMBER revokes removed (revokes win).
 *   3. MANAGER record: permissions minus restrictions; suspension refuses everything.
 *   4. TEAM / PROJECT: relationships and assignment levels limit where a permission applies
 *      (an assignment on the resource itself wins; two on one resource: the narrower).
 */
export const GRANT_SOURCES: readonly GrantSource[] = [
    { type: 'COMPANY', implemented: true, precedence: 1, storage: ['CompanySettings.features', 'Subscription → Plan features', 'CompanyModuleAccess.globalSettings'], readBy: ['FeatureAccessService', 'EntitlementService', 'ModuleAccessService'], note: 'Switches modules and features for everyone in the company.' },
    { type: 'ROLE', implemented: true, precedence: 2, storage: ['Role.permissions', 'DEFAULT_ON_MEMBER_PERMISSION_NAMES'], readBy: ['computeEffectivePermissions', 'CompanyActorService.withRole'], note: 'The company role (rule company-role narrows the account role per company).' },
    { type: 'MEMBER', implemented: true, precedence: 3, storage: ['CompanyMember.grantedPermissions', 'CompanyMember.revokedPermissions', 'User.grantedPermissions (until migrated)', 'User.revokedPermissions (until migrated)', 'CompanyModuleAccess.employeeOverrides'], readBy: ['CompanyActorService.withRole', 'computeEffectivePermissions', 'ModuleAccessService'], note: 'Per membership since PR 9 (rule company-member-permissions); the account lists apply under the compatibility policy until a membership is migrated. Revokes win over grants and the role.' },
    { type: 'MANAGER', implemented: true, precedence: 4, storage: ['ManagerPermission.permissions', 'ManagerPermission.restrictions', 'ManagerPermission.isSuspended'], readBy: ['TeamAccessService.resolveScope', 'ManagerPermissionGate'], note: 'Only for manager identity (CompanyMember.memberType MANAGER).' },
    { type: 'TEAM', implemented: true, precedence: 5, storage: ['Team.leadId / memberIds / managerIds / projectIds', 'ManagerAssignment (team)'], readBy: ['TeamAccessService.resolveScope', 'ProjectAccessService.relationsFor'], note: 'A relationship, not a role. ORG 5: team and team-position policies (OrgPermissionPolicy) under rule organization-permissions.' },
    { type: 'PROJECT', implemented: true, precedence: 5, storage: ['Project.createdById', 'ProjectInCharge', 'ProjectTeamMember', 'ProjectClient', 'ProjectSettings', 'ManagerAssignment (project)'], readBy: ['ProjectAccessService.relationsFor', 'TaskAccessService'], note: 'Relationships decide project and task writes (rules project-write, task-write).' },
    { type: 'DEPARTMENT', implemented: true, precedence: 5, storage: ['OrgPermissionPolicy (PUBLISHED, DEPARTMENT and POSITION targets)', 'DepartmentMembership'], readBy: ['OrgPermissionEngine'], note: 'ORG 5: organization policies, applied only while rule organization-permissions is enforced for the company (shadow: compared). ManagerAssignment.departmentId still refers to a Designation (legacy).' },
    { type: 'SUB_DEPARTMENT', implemented: true, precedence: 5, storage: ['OrgPermissionPolicy (PUBLISHED, DEPARTMENT targets of child departments)'], readBy: ['OrgPermissionEngine'], note: 'As DEPARTMENT: a Department with parentDepartmentId; inherits its parents and may only narrow them.' },
];

export const isImplementedSource = (type: PermissionSourceType): boolean =>
    GRANT_SOURCES.some((source) => source.type === type && source.implemented);

// ORG 12.1D (D5): the provider registry (registerPermissionSourceProvider / registeredProviders) was
// removed. Nothing registered a provider and the access engine never consulted one: every source above
// is read by its own service (DEPARTMENT / SUB_DEPARTMENT by OrgPermissionEngine). A new source is added
// to GRANT_SOURCES and to the service that reads it, as ORG 5 did for departments.

/**
 * The account-level statements behind a member permission, from data already loaded
 * (computeEffectivePermissions output). No query.
 */
export function memberPermissionSources(input: {
    userId: string;
    companyId: string;
    roleName: string;
    permissionKey: string;
    baseRolePermissions: string[];
    defaultOn: boolean;
    grantedPermissions: string[];
    revokedPermissions: string[];
    /** PR 9: where the grants and revocations were read (CompanyActorService.withRole). */
    storage?: string;
}): PermissionSource[] {
    const company = { kind: 'COMPANY' } as const;
    const onMembership = input.storage === 'MEMBERSHIP';
    const grantRef = onMembership ? 'companymembers.grantedPermissions' : 'users.grantedPermissions';
    const revokeRef = onMembership ? 'companymembers.revokedPermissions' : 'users.revokedPermissions';
    const sources: PermissionSource[] = [];
    if (input.baseRolePermissions.includes(input.permissionKey) || input.defaultOn) {
        sources.push({
            sourceType: 'ROLE', subjectType: 'ROLE', subjectId: input.roleName || null, companyId: input.companyId,
            permissionKey: input.permissionKey, effect: 'ALLOW', scope: company,
            sourceRef: { collection: input.defaultOn && !input.baseRolePermissions.includes(input.permissionKey) ? 'DEFAULT_ON_MEMBER_PERMISSIONS' : 'roles' },
        });
    }
    if (input.grantedPermissions.includes(input.permissionKey)) {
        sources.push({
            sourceType: 'MEMBER', subjectType: 'USER', subjectId: input.userId, companyId: input.companyId,
            permissionKey: input.permissionKey, effect: 'ALLOW', scope: company, sourceRef: { collection: grantRef, id: input.userId },
        });
    }
    if (input.revokedPermissions.includes(input.permissionKey)) {
        sources.push({
            sourceType: 'MEMBER', subjectType: 'USER', subjectId: input.userId, companyId: input.companyId,
            permissionKey: input.permissionKey, effect: 'DENY', scope: company, sourceRef: { collection: revokeRef, id: input.userId },
        });
    }
    return sources;
}

/** Statements behind a manager permission, from a resolved scope. No query. */
export function managerPermissionSources(input: {
    userId: string;
    companyId: string;
    permissionKey: string;
    holds: boolean;
    restricted: boolean;
}): PermissionSource[] {
    const sources: PermissionSource[] = [];
    const ref = { collection: 'managerpermissions' };
    if (input.holds || input.restricted) {
        sources.push({
            sourceType: 'MANAGER', subjectType: 'USER', subjectId: input.userId, companyId: input.companyId,
            permissionKey: input.permissionKey, effect: input.restricted ? 'DENY' : 'ALLOW', scope: { kind: 'MANAGER_SCOPE' }, sourceRef: ref,
        });
    }
    return sources;
}
