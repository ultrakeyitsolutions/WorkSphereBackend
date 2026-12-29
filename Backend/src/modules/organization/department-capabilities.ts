/**
 * Department capabilities (ORG 1H). Which department operations exist, and therefore which
 * capability can ever be `true`. Every other key is reported `false` until its ORG phase
 * implements the operation; a key is never `true` because a title (Head, Lead) was assigned.
 *
 * These are not catalogue permissions (permission-catalogue.ts): nothing is seeded into the
 * Permission collection, no role receives them and no member can be granted them in ORG 1.
 * They describe what the department endpoints allow, computed from the company role and
 * relationships by DepartmentAccessService. ORG 2: the management keys are true only for
 * Company Admins of the session company; memberships and positions never make them true.
 * ORG 3: DEPARTMENT_ASSIGN_HEAD, the same; being a head or assistant head grants nothing.
 * ORG 4: DEPARTMENT_MANAGE_TEAMS, the same; team operator and member positions grant nothing, and
 * the team lead keeps exactly the legacy Team.leadId behaviour.
 */
import { DEPARTMENT_CAPABILITY_KEYS, DepartmentCapabilities, DepartmentCapabilityKey } from './department.types';

export type DepartmentCapabilityStatus = 'ACTIVE' | 'NOT_IMPLEMENTED';

export const DEPARTMENT_CAPABILITY_STATUS: Record<DepartmentCapabilityKey, { status: DepartmentCapabilityStatus; phase: string; note: string }> = {
    DEPARTMENT_VIEW: { status: 'ACTIVE', phase: 'ORG 1', note: 'GET /departments, /departments/:id, /departments/options (scoped).' },
    DEPARTMENT_VIEW_HIERARCHY: { status: 'ACTIVE', phase: 'ORG 1', note: 'GET /departments/hierarchy (scoped).' },
    DEPARTMENT_CREATE: { status: 'ACTIVE', phase: 'ORG 2', note: 'POST /departments (Company Admins).' },
    DEPARTMENT_UPDATE: { status: 'ACTIVE', phase: 'ORG 2', note: 'PATCH /departments/:id, /activate, /deactivate (Company Admins).' },
    DEPARTMENT_ARCHIVE: { status: 'ACTIVE', phase: 'ORG 2', note: 'DELETE /departments/:id: soft archive, blocked by dependencies (Company Admins).' },
    DEPARTMENT_RESTORE: { status: 'ACTIVE', phase: 'ORG 2', note: 'POST /departments/:id/restore, as INACTIVE (Company Admins).' },
    DEPARTMENT_ASSIGN_HEAD: { status: 'ACTIVE', phase: 'ORG 3', note: '/departments/:id/leadership*: heads and assistant heads (Company Admins). Grants the leader nothing.' },
    DEPARTMENT_MANAGE_MEMBERS: { status: 'NOT_IMPLEMENTED', phase: 'ORG 3+', note: 'Memberships are stored; no management workflow yet.' },
    DEPARTMENT_MANAGE_TEAMS: { status: 'ACTIVE', phase: 'ORG 4', note: '/teams/org*: teams in departments, team lead, operators, members, reporting (Company Admins). Positions grant nothing new.' },
    DEPARTMENT_MANAGE_PERMISSIONS: { status: 'NOT_IMPLEMENTED', phase: 'later', note: 'Department permission inheritance is not enabled.' },
    DEPARTMENT_TRANSFER_MEMBERS: { status: 'NOT_IMPLEMENTED', phase: 'ORG 7', note: 'Transfers between departments come later.' },
};

export const NO_DEPARTMENT_CAPABILITIES: DepartmentCapabilities = Object.freeze(
    Object.fromEntries(DEPARTMENT_CAPABILITY_KEYS.map((key) => [key, false]))
) as DepartmentCapabilities;

/** Capabilities with only implemented ones allowed: an unimplemented key can never come out `true`. */
export function departmentCapabilities(allowed: Partial<Record<DepartmentCapabilityKey, boolean>>): DepartmentCapabilities {
    const result = { ...NO_DEPARTMENT_CAPABILITIES };
    for (const key of DEPARTMENT_CAPABILITY_KEYS) {
        result[key] = Boolean(allowed[key]) && DEPARTMENT_CAPABILITY_STATUS[key].status === 'ACTIVE';
    }
    return result;
}
