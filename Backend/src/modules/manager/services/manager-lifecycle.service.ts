/**
 * One place for a manager's lifecycle (PR 6C): invite, promote, demote, suspend, restore,
 * permissions and assignments. Every entry point (Members → change role, Company Admin →
 * Managers, invitations) goes through here, so they all behave the same.
 *
 * - Promotion never opens the Manager Workspace: only `workspaceAccess: true`, chosen by a
 *   Company Admin, grants it.
 * - Promotion and demotion change memberType, the permission record, assignments and the
 *   audit entry in one transaction: a failure leaves nothing half-done.
 * - Rule manager-identity (enforce): a promotion without chosen permissions gets the view-only
 *   baseline, keeps an existing suspension, and clears a workspace grant left over from before;
 *   a demotion removes the workspace grant. Off keeps today's behaviour; shadow logs the difference.
 */
import mongoose, { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { ManagerAssignment } from '../models/manager-assignment.model';
import { ManagerPermission } from '../models/manager-permission.model';
import { ManagerAssignmentAudit } from '../models/manager-audit.model';
import { Team } from '../../teams/team.model';
import { User } from '../../users/user.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { Project } from '../../companyadmin/projects/project.model';
import { CompanyModuleAccess } from '../../companyadmin/module-access/module-access.model';
import {
    ManagerAssignmentType,
    ManagerAccessLevel,
    ManagerAuditAction,
    DEFAULT_MANAGER_PERMISSIONS,
    ALL_MANAGER_PERMISSION_KEYS,
} from '../constants/manager.constants';
import { getRuleMode, noteRuleDifference } from '../../access-control/access-rules';
import { MANAGER_BASELINE_PERMISSIONS, MANAGER_IDENTITY_RULE } from '../../access-control/manager-identity';

export interface PromoteOptions {
    /** Legacy: one team the new manager leads (PRIMARY_TEAM, sets the team's lead). */
    initialTeamId?: string;
    /** Manager permissions; unknown keys are dropped. Missing or empty: default (off) or baseline (enforce). */
    permissions?: string[];
    /** Grant the Manager Workspace. Never implied. */
    workspaceAccess?: boolean;
    /** Scope, each as its own assignment at `accessLevel`. Teams are ADDITIONAL_TEAM: the lead does not change. */
    teamIds?: string[];
    projectIds?: string[];
    employeeIds?: string[];
    accessLevel?: ManagerAccessLevel;
    /** For LIMITED: the write permissions the assignments allow. */
    assignmentPermissions?: string[];
    /** Members → change role also sets the account's system role, as it always has. */
    updateAccountRole?: boolean;
    reason?: string;
}

const MANAGER_KEYS = new Set<string>(ALL_MANAGER_PERMISSION_KEYS);
const oid = (id: string) => new Types.ObjectId(id);
const validIds = (ids: unknown): string[] =>
    [...new Set((Array.isArray(ids) ? ids : []).map(String).filter((id) => Types.ObjectId.isValid(id)))];
const ALLOW = new Set(['ALLOW', 'ENABLED', 'TRUE', '1']);

export class ManagerLifecycleService {
    /** Whether a per-member 'manager' grant is stored (by user id or membership id). */
    static async hasWorkspaceGrant(companyId: string, userId: string): Promise<boolean> {
        const [record, member]: any[] = await Promise.all([
            CompanyModuleAccess.findOne({ companyId: oid(companyId) }, 'employeeOverrides', { lean: true }),
            CompanyMember.findOne({ companyId: oid(companyId), userId: oid(userId) }, '_id', { lean: true }),
        ]);
        const ids = new Set([userId, member ? String(member._id) : '']);
        const entry = (record?.employeeOverrides || []).find((e: any) => ids.has(String(e.employeeId)));
        const overrides = entry?.overrides instanceof Map ? Object.fromEntries(entry.overrides) : entry?.overrides || {};
        const value = overrides.manager;
        return typeof value === 'boolean' ? value : ALLOW.has(String(value ?? '').toUpperCase());
    }

    /** Grants or removes the Manager Workspace (the module override), through Module Access. */
    static async setWorkspaceAccess(companyId: string, userId: string, actorId: string, allowed: boolean): Promise<void> {
        const { ModuleAccessService } = await import('../../companyadmin/module-access/module-access.service.js');
        await ModuleAccessService.updateEmployeeModuleAccess(companyId, userId, { overrides: { manager: allowed ? 'ALLOW' : 'INHERIT' } as any }, actorId);
    }

    /**
     * Promote a member of this company to Manager.
     * @returns the manager's details plus what was applied around them.
     */
    static async promote(companyIdStr: string, userIdStr: string, actorIdStr: string, options: PromoteOptions = {}) {
        if (!Types.ObjectId.isValid(userIdStr)) throw AppError.badRequest('Invalid employee ID');
        const companyId = oid(companyIdStr);
        const userId = oid(userIdStr);
        const actorId = oid(actorIdStr);
        const mode = getRuleMode(MANAGER_IDENTITY_RULE);

        const member = await CompanyMember.findOne({ companyId, userId, status: 'ACTIVE' }).lean();
        if (!member) throw AppError.notFound('Active employee member not found in this company');

        // Validate every requested resource before writing anything.
        const teamIds = validIds(options.teamIds);
        const projectIds = validIds(options.projectIds);
        const employeeIds = validIds(options.employeeIds).filter((id) => id !== userIdStr);
        const [teams, projects, employees, initialTeam] = await Promise.all([
            teamIds.length ? Team.find({ _id: { $in: teamIds.map(oid) }, companyId, isArchived: false }, '_id', { lean: true }) : [],
            projectIds.length ? Project.find({ _id: { $in: projectIds.map(oid) }, companyId, deletedAt: null }, '_id', { lean: true }) : [],
            employeeIds.length ? CompanyMember.find({ companyId, userId: { $in: employeeIds.map(oid) }, status: 'ACTIVE' }, 'userId', { lean: true }) : [],
            options.initialTeamId && Types.ObjectId.isValid(options.initialTeamId)
                ? Team.findOne({ _id: options.initialTeamId, companyId, isArchived: false }, '_id', { lean: true })
                : null,
        ]);
        if (teams.length !== teamIds.length || projects.length !== projectIds.length || employees.length !== employeeIds.length) {
            throw AppError.badRequest('Some selected teams, projects or employees are not in this organization');
        }
        const accessLevel = Object.values(ManagerAccessLevel).includes(options.accessLevel as ManagerAccessLevel)
            ? (options.accessLevel as ManagerAccessLevel)
            : ManagerAccessLevel.FULL;
        const chosen = Array.isArray(options.permissions) ? options.permissions.map(String).filter((p) => MANAGER_KEYS.has(p)) : [];
        const permissions = chosen.length > 0 ? chosen : mode === 'enforce' ? [...MANAGER_BASELINE_PERMISSIONS] : [...DEFAULT_MANAGER_PERMISSIONS];
        if (chosen.length === 0 && mode === 'shadow') {
            noteRuleDifference(MANAGER_IDENTITY_RULE, { reason: 'PROMOTED_WITH_DEFAULT_PERMISSIONS', userId: userIdStr, companyId: companyIdStr });
        }
        const assignmentPermissions = Array.isArray(options.assignmentPermissions)
            ? options.assignmentPermissions.map(String).filter((p) => MANAGER_KEYS.has(p))
            : [];

        const session = await mongoose.startSession();
        const previousMemberType = String(member.memberType);
        let createdAssignments = 0;
        try {
            session.startTransaction();

            await CompanyMember.updateOne({ _id: member._id }, { $set: { memberType: 'MANAGER' } }, { session });
            if (options.updateAccountRole) await this.setAccountRole(userId, 'MANAGER', session);

            const existing = await ManagerPermission.findOne({ companyId, managerId: userId }).session(session);
            if (!existing) {
                await ManagerPermission.create([{
                    companyId, managerId: userId, permissions, restrictions: [], isSuspended: false, grantedBy: actorId, updatedBy: actorId,
                }], { session });
            } else {
                existing.permissions = permissions;
                // Promotion does not restore a suspension in enforce: that needs Reinstate.
                if (mode !== 'enforce') existing.isSuspended = false;
                existing.updatedBy = actorId;
                await existing.save({ session });
            }

            const now = new Date();
            const assignment = (type: ManagerAssignmentType, target: Record<string, Types.ObjectId>, level: ManagerAccessLevel) => ({
                companyId, managerId: userId, assignmentType: type, teamId: null, employeeId: null, projectId: null, departmentId: null,
                ...target,
                accessLevel: level,
                permissions: level === ManagerAccessLevel.LIMITED ? assignmentPermissions : [],
                isActive: true, startDate: now, assignedBy: actorId,
            });
            const active = await ManagerAssignment.find({ companyId, managerId: userId, isActive: true }, 'assignmentType teamId projectId employeeId', { session, lean: true });
            const has = (type: string, field: 'teamId' | 'projectId' | 'employeeId', id: string) =>
                active.some((a: any) => a.assignmentType === type && String(a[field]) === id);
            const rows: any[] = [];
            if (initialTeam && !has(ManagerAssignmentType.PRIMARY_TEAM, 'teamId', String(initialTeam._id))) {
                rows.push(assignment(ManagerAssignmentType.PRIMARY_TEAM, { teamId: initialTeam._id as Types.ObjectId }, ManagerAccessLevel.FULL));
            }
            for (const t of teams) if (!has(ManagerAssignmentType.ADDITIONAL_TEAM, 'teamId', String(t._id))) rows.push(assignment(ManagerAssignmentType.ADDITIONAL_TEAM, { teamId: t._id as Types.ObjectId }, accessLevel));
            for (const p of projects) if (!has(ManagerAssignmentType.PROJECT_SPECIFIC, 'projectId', String(p._id))) rows.push(assignment(ManagerAssignmentType.PROJECT_SPECIFIC, { projectId: p._id as Types.ObjectId }, accessLevel));
            for (const e of employees) if (!has(ManagerAssignmentType.INDIVIDUAL_EMPLOYEE, 'employeeId', String((e as any).userId))) rows.push(assignment(ManagerAssignmentType.INDIVIDUAL_EMPLOYEE, { employeeId: (e as any).userId }, accessLevel));
            if (rows.length) await ManagerAssignment.insertMany(rows, { session });
            createdAssignments = rows.length;
            if (initialTeam) await Team.updateOne({ _id: initialTeam._id, companyId }, { $set: { leadId: userId } }, { session });

            await ManagerAssignmentAudit.create([{
                companyId,
                managerId: userId,
                action: ManagerAuditAction.PROMOTED_TO_MANAGER,
                previousState: { memberType: previousMemberType },
                newState: {
                    memberType: 'MANAGER',
                    initialTeamId: initialTeam ? String(initialTeam._id) : null,
                    permissions,
                    workspaceAccessRequested: options.workspaceAccess === true,
                    accessLevel,
                    assignmentsCreated: createdAssignments,
                },
                actorId,
                reason: options.reason || 'Employee promoted to Manager by administrator',
                affectedResources: { teamIds: teams.map((t) => String(t._id)), projectIds: projects.map((p) => String(p._id)), employeeIds },
            }], { session });

            await session.commitTransaction();
        } catch (error) {
            if (session.inTransaction()) await session.abortTransaction();
            throw error;
        } finally {
            await session.endSession();
        }

        // The workspace: only an explicit choice grants it. A grant left from an earlier time
        // as a manager does not come back on its own (enforce removes it; shadow reports it).
        let workspaceAccess = false;
        if (options.workspaceAccess === true) {
            await this.setWorkspaceAccess(companyIdStr, userIdStr, actorIdStr, true);
            workspaceAccess = true;
        } else if (mode !== 'off' && (await this.hasWorkspaceGrant(companyIdStr, userIdStr))) {
            if (mode === 'enforce') {
                await this.setWorkspaceAccess(companyIdStr, userIdStr, actorIdStr, false);
            } else {
                noteRuleDifference(MANAGER_IDENTITY_RULE, { reason: 'STALE_WORKSPACE_GRANT_ON_PROMOTION', userId: userIdStr, companyId: companyIdStr });
                workspaceAccess = true;
            }
        } else if (mode === 'off') {
            workspaceAccess = await this.hasWorkspaceGrant(companyIdStr, userIdStr);
        }

        await this.refresh(companyIdStr, userIdStr, 'SCOPE_CHANGED');
        const { ManagerAssignmentService } = await import('./manager-assignment.service.js');
        const details = await ManagerAssignmentService.getManagerDetails(companyIdStr, userIdStr);
        return { ...details, workspaceAccess, assignmentsCreated: createdAssignments, previousMemberType };
    }

    /**
     * Demote a manager to employee. Assignments end (history kept), manager permissions are
     * cleared, the audit entry is written; team-lead and project relationships are kept.
     */
    static async demote(companyIdStr: string, userIdStr: string, actorIdStr: string, reason?: string, options: { updateAccountRole?: boolean } = {}) {
        if (!Types.ObjectId.isValid(userIdStr)) throw AppError.badRequest('Invalid manager ID');
        const companyId = oid(companyIdStr);
        const userId = oid(userIdStr);
        const actorId = oid(actorIdStr);

        const session = await mongoose.startSession();
        let deactivated = 0;
        let previousMemberType: string | null = null;
        try {
            session.startTransaction();
            const member: any = await CompanyMember.findOne({ companyId, userId }).session(session);
            if (member) {
                previousMemberType = String(member.memberType);
                member.memberType = 'EMPLOYEE';
                await member.save({ session });
            }
            if (options.updateAccountRole) await this.setAccountRole(userId, 'EMPLOYEE', session);

            const result = await ManagerAssignment.updateMany(
                { companyId, managerId: userId, isActive: true },
                { $set: { isActive: false, revokedAt: new Date(), revokedBy: actorId, revocationReason: reason || 'Demoted from manager role' } },
                { session }
            );
            deactivated = result.modifiedCount || 0;

            await ManagerPermission.updateOne(
                { companyId, managerId: userId },
                { $set: { permissions: [], restrictions: [], isSuspended: false, updatedBy: actorId } },
                { session }
            );

            await ManagerAssignmentAudit.create([{
                companyId,
                managerId: userId,
                action: ManagerAuditAction.DEMOTED_FROM_MANAGER,
                previousState: { memberType: previousMemberType ?? 'MANAGER', deactivatedAssignmentsCount: deactivated },
                newState: { memberType: 'EMPLOYEE', workspaceAccessRemoved: true },
                actorId,
                reason: reason || 'Manager privileges revoked by administrator',
            }], { session });

            await session.commitTransaction();
        } catch (error) {
            if (session.inTransaction()) await session.abortTransaction();
            throw error;
        } finally {
            await session.endSession();
        }

        // The workspace closes with the role, in every mode: otherwise the Manager link stays in
        // the menu of someone who is no longer a manager.
        if (await this.hasWorkspaceGrant(companyIdStr, userIdStr)) {
            await this.setWorkspaceAccess(companyIdStr, userIdStr, actorIdStr, false);
        }

        await this.refresh(companyIdStr, userIdStr, 'DEMOTE', reason || 'Manager privileges revoked');
        return {
            success: true,
            deactivatedAssignments: deactivated,
            message: 'Manager successfully demoted to regular employee. Personal data and history preserved.',
        };
    }

    /**
     * An invitation accepted as Manager (inside the invitation's transaction). Enforce: the
     * permission record starts at the view-only baseline, so nothing sensitive comes by default.
     * Off and shadow: no record, as today (the default set applies).
     */
    /**
     * Someone invited as Manager has joined (inside the joining transaction).
     *
     * With a manager setup chosen at invitation (PR 7), in every mode: the chosen permissions
     * (view-only baseline when none were chosen), and the chosen teams, projects and employees
     * still valid now, at the chosen level. The workspace is returned for the caller to grant
     * after the transaction (`grantWorkspace`), only when the admin ticked it.
     * Without a setup: as in PR 6 (view-only baseline in enforce; nothing otherwise).
     */
    static async onInvitedManagerJoined(
        companyId: Types.ObjectId | string,
        userId: Types.ObjectId | string,
        invitedBy: unknown,
        session?: mongoose.ClientSession,
        setup?: {
            workspaceAccess?: boolean; permissions?: string[]; teamIds?: unknown[]; projectIds?: unknown[]; employeeIds?: unknown[];
            accessLevel?: string; assignmentPermissions?: string[];
        } | null
    ): Promise<{ grantWorkspace: boolean }> {
        const actor = invitedBy && Types.ObjectId.isValid(String(invitedBy)) ? oid(String(invitedBy)) : oid(String(userId));
        const filter = { companyId: oid(String(companyId)), managerId: oid(String(userId)) };

        if (!setup) {
            if (getRuleMode(MANAGER_IDENTITY_RULE) !== 'enforce') return { grantWorkspace: false };
            const exists = await ManagerPermission.exists(filter).session(session ?? null);
            if (exists) return { grantWorkspace: false };
            await ManagerPermission.create([{ ...filter, permissions: [...MANAGER_BASELINE_PERMISSIONS], restrictions: [], isSuspended: false, grantedBy: actor, updatedBy: actor }], { session });
            await ManagerAssignmentAudit.create([{
                ...filter, action: ManagerAuditAction.PERMISSIONS_UPDATED, newState: { permissions: MANAGER_BASELINE_PERMISSIONS, source: 'INVITATION' },
                actorId: actor, reason: 'Invited as Manager: view-only baseline',
            }], { session });
            return { grantWorkspace: false };
        }

        const chosen = (setup.permissions || []).map(String).filter((p) => MANAGER_KEYS.has(p));
        const permissions = chosen.length > 0 ? chosen : [...MANAGER_BASELINE_PERMISSIONS];
        const level = Object.values(ManagerAccessLevel).includes(setup.accessLevel as ManagerAccessLevel)
            ? (setup.accessLevel as ManagerAccessLevel) : ManagerAccessLevel.READ_ONLY;
        const limited = level === ManagerAccessLevel.LIMITED
            ? (setup.assignmentPermissions || []).map(String).filter((p) => MANAGER_KEYS.has(p)) : [];

        // Resources may have changed since the invitation: keep those still valid, report the rest.
        const ids = (list?: unknown[]) => validIds(list);
        const cId = filter.companyId;
        const [teams, projects, employees] = await Promise.all([
            ids(setup.teamIds).length ? Team.find({ _id: { $in: ids(setup.teamIds).map(oid) }, companyId: cId, isArchived: false }, '_id', { session, lean: true }) : [],
            ids(setup.projectIds).length ? Project.find({ _id: { $in: ids(setup.projectIds).map(oid) }, companyId: cId, deletedAt: null }, '_id', { session, lean: true }) : [],
            ids(setup.employeeIds).length
                ? CompanyMember.find({ companyId: cId, userId: { $in: ids(setup.employeeIds).filter((id) => id !== String(userId)).map(oid) }, status: 'ACTIVE' }, 'userId', { session, lean: true })
                : [],
        ]);
        const requested = ids(setup.teamIds).length + ids(setup.projectIds).length + ids(setup.employeeIds).length;

        const existing = await ManagerPermission.findOne(filter).session(session ?? null);
        if (existing) {
            existing.permissions = permissions;
            existing.updatedBy = actor;
            await existing.save({ session });
        } else {
            await ManagerPermission.create([{ ...filter, permissions, restrictions: [], isSuspended: false, grantedBy: actor, updatedBy: actor }], { session });
        }
        const now = new Date();
        const row = (type: ManagerAssignmentType, target: Record<string, unknown>) => ({
            ...filter, assignmentType: type, teamId: null, employeeId: null, projectId: null, departmentId: null, ...target,
            accessLevel: level, permissions: limited, isActive: true, startDate: now, assignedBy: actor,
        });
        const rows = [
            ...(teams as any[]).map((t) => row(ManagerAssignmentType.ADDITIONAL_TEAM, { teamId: t._id })),
            ...(projects as any[]).map((p) => row(ManagerAssignmentType.PROJECT_SPECIFIC, { projectId: p._id })),
            ...(employees as any[]).map((e) => row(ManagerAssignmentType.INDIVIDUAL_EMPLOYEE, { employeeId: e.userId })),
        ];
        if (rows.length) await ManagerAssignment.insertMany(rows, { session });
        await ManagerAssignmentAudit.create([{
            ...filter,
            action: ManagerAuditAction.PERMISSIONS_UPDATED,
            newState: {
                source: 'INVITATION', permissions, accessLevel: level, assignmentsCreated: rows.length,
                assignmentsNoLongerValid: requested - rows.length, workspaceAccessRequested: setup.workspaceAccess === true,
            },
            actorId: actor,
            reason: 'Invited as Manager: setup chosen at invitation',
        }], { session });
        return { grantWorkspace: setup.workspaceAccess === true };
    }

    // The remaining steps already have one implementation each; they are reached through here.
    static async suspend(companyId: string, managerId: string, actorId: string, reason: string) {
        const { ManagerAssignmentService } = await import('./manager-assignment.service.js');
        return ManagerAssignmentService.suspendManager(companyId, managerId, actorId, reason);
    }

    static async reinstate(companyId: string, managerId: string, actorId: string) {
        const { ManagerAssignmentService } = await import('./manager-assignment.service.js');
        return ManagerAssignmentService.reinstateManager(companyId, managerId, actorId);
    }

    static async updatePermissions(companyId: string, managerId: string, actorId: string, permissions: string[], restrictions: string[] = []) {
        const { ManagerAssignmentService } = await import('./manager-assignment.service.js');
        return ManagerAssignmentService.updatePermissions(companyId, managerId, actorId, permissions, restrictions);
    }

    private static async setAccountRole(userId: Types.ObjectId, target: 'MANAGER' | 'EMPLOYEE', session: mongoose.ClientSession) {
        const { Role } = await import('../../roles/role.model.js');
        let role: any = await Role.findOne({ name: target }).session(session);
        if (!role && target === 'EMPLOYEE') role = await Role.findOne({ name: 'User' }).session(session);
        if (role) await User.updateOne({ _id: userId }, { $set: { role: role._id } }, { session });
    }

    /** Scope caches on every worker, the person's sockets and their open screens. */
    private static async refresh(companyId: string, userId: string, action: 'SCOPE_CHANGED' | 'DEMOTE', reason?: string) {
        try {
            const { FeatureRevocationService } = await import('../../companyadmin/settings/feature-revocation.service.js');
            await FeatureRevocationService.revokeManagerAccess(companyId, userId, action, undefined, undefined, reason);
        } catch {
            const { TeamAccessService } = await import('./team-access.service.js');
            await TeamAccessService.invalidateScopeCache(companyId, userId, { broadcast: false }).catch(() => {});
        }
    }
}

export default ManagerLifecycleService;
