import { FeatureRevocationService } from './settings/feature-revocation.service';
import { Response } from 'express';
import { sendSuccess, sendError } from '../../utils/response';
import { AuthenticatedRequest } from '../auth/auth.types';
import { User } from '../users/user.model';
import { Permission } from '../permissions/permission.model';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { Types } from 'mongoose';
import { getSocketServer } from '../../sockets/socket-server';
import { getRedisClient } from '../../config/redis';
import { applyRule, getRuleMode } from '../access-control/access-rules';
import { randomUUID } from 'crypto';
import {
    applyChanges,
    MembershipPermissionService,
    PermissionChanges,
    PermissionConflictError,
} from '../access-control/membership-permissions.service';
import { MemberPermissionService, MEMBER_PERMISSIONS_RULE } from '../access-control/member-permission.service';
import { MEMBER_EDITABLE_PERMISSIONS, PERMISSION_MODULES, isEffectiveNow, permissionCatalogue } from '../permissions/permission-catalogue';
import { computeEffectivePermissions, isAdminRoleName, withTaskCreateDefault } from '../permissions/effective-permissions';
import { CompanyActorService } from '../access-control/actor.service';
import { UserService } from '../users/user.service';
import { CompanyMember } from './invitations/company-member.model';
import { ModuleAccessService } from './module-access/module-access.service';
import { FeatureAccessService } from './settings/feature-access.service';
import { AccessControlService } from '../access-control/access-control.service';
import { publicMessage } from '../access-control/access-decision';
import { MEMBER_PERMISSIONS } from '../../database/seeds/seed-permissions';
import { SWITCH_ONLY_PERMISSIONS } from '../organization/permissions/org-permission-catalogue';
import { bumpPolicyRevision } from '../access-control/access-context';
import { OrgPermissionEngine } from '../organization/permissions/org-permission-engine';

/**
 * Keys this API accepts (PR 7: from the catalogue). LIVE_MONITORING_READ and USER_REVIEW_READ stay
 * accepted for compatibility, although Module Access is what decides those screens for members.
 * SWITCH_ONLY_PERMISSIONS: one person's On / Off switch for actions checked only by the switches.
 */
export const API_MANAGEABLE_PERMISSIONS = [...MEMBER_EDITABLE_PERMISSIONS, 'LIVE_MONITORING_READ', 'USER_REVIEW_READ', ...SWITCH_ONLY_PERMISSIONS];

export class PermissionsController {
    static async updateBulkPermissions(req: AuthenticatedRequest, res: Response) {
        try {
            const requester = req.user;
            if (!requester || !requester.companyId) {
                return sendError(res, 'User context or company not found', 401);
            }

            const { userIds, changes } = req.body;
            if (!Array.isArray(userIds) || userIds.length === 0) {
                return sendError(res, 'userIds must be a non-empty array', 400);
            }

            if (!changes || typeof changes !== 'object') {
                return sendError(res, 'Invalid changes payload', 400);
            }

            const grants: string[] = Array.isArray(changes.grant) ? changes.grant.map(String) : [];
            const revokes: string[] = Array.isArray(changes.revoke) ? changes.revoke.map(String) : [];
            // PR 7: back to the role default (neither granted nor revoked).
            const resets: string[] = Array.isArray(changes.reset) ? changes.reset.map(String) : [];

            // Ensure no overlap between grants, revokes and resets in the request itself
            const overlap = grants.some(g => revokes.includes(g)) || resets.some(r => grants.includes(r) || revokes.includes(r));
            if (overlap) {
                return sendError(res, 'A permission cannot be both granted and revoked in the same request', 400);
            }

            // Each is also checked below for scope COMPANY_MEMBER and assignableBy COMPANY_ADMIN.
            const ALLOWED_PERMISSIONS = API_MANAGEABLE_PERMISSIONS;

            const finalGrants = [...new Set(grants)];
            const finalRevokes = [...new Set(revokes)];
            const finalResets = [...new Set(resets)];

            const allPermissionNames = [...new Set([...finalGrants, ...finalRevokes, ...finalResets])];

            const isValid = allPermissionNames.every(p => ALLOWED_PERMISSIONS.includes(p));
            if (!isValid) {
                return sendError(res, 'One or more requested permissions are not allowed to be managed via this API', 400);
            }
            
            let permissionDocs: any[] = [];
            if (allPermissionNames.length > 0) {
                permissionDocs = await Permission.find({ name: { $in: allPermissionNames } });
                // A switch newer than the database's last seed: its record is created on first use.
                const found = new Set(permissionDocs.map((d) => String(d.name)));
                const unseeded = MEMBER_PERMISSIONS.filter((p) => SWITCH_ONLY_PERMISSIONS.includes(p.name) && allPermissionNames.includes(p.name) && !found.has(p.name));
                if (unseeded.length > 0) {
                    await Permission.bulkWrite(unseeded.map((p) => ({ updateOne: { filter: { name: p.name }, update: { $setOnInsert: p }, upsert: true } })) as any);
                    permissionDocs = await Permission.find({ name: { $in: allPermissionNames } });
                }
                if (permissionDocs.length !== allPermissionNames.length) {
                    return sendError(res, 'One or more requested permissions do not exist', 400);
                }
            }

            // Boundary check: anyone but a Super Admin may assign only company-member permissions
            // that Company Admins may assign. (The session carries the role as a name; reading
            // `.name` of it skipped this check before PR 7.)
            const userRole = requester.role as any;
            const roleName = String(typeof userRole === 'string' ? userRole : userRole?.name || '').toUpperCase();
            if (roleName !== 'SUPER_ADMIN') {
                for (const doc of permissionDocs) {
                    // Documents seeded before assignableBy existed have none: the scope still decides.
                    const assignable = !Array.isArray(doc.assignableBy) || doc.assignableBy.length === 0 || doc.assignableBy.includes('COMPANY_ADMIN');
                    if ((doc.scope && doc.scope !== 'COMPANY_MEMBER') || !assignable) {
                        return sendError(res, `Forbidden: You are not authorized to assign the permission ${doc.name}`, 403);
                    }
                }
            }

            // Map string names to their resolved ObjectIds
            const nameToIdMap = new Map();
            permissionDocs.forEach(doc => {
                nameToIdMap.set(doc.name, doc._id);
            });

            const grantIds = finalGrants.map(name => String(nameToIdMap.get(name)));
            const revokeIds = finalRevokes.map(name => String(nameToIdMap.get(name)));
            const resetIds = finalResets.map(name => String(nameToIdMap.get(name)));

            const ids = [...new Set(userIds.map(String))];
            if (ids.some((id) => !Types.ObjectId.isValid(id))) {
                return sendError(res, 'One or more users not found', 404);
            }
            const companyId = String(requester.companyId);
            const changeSet = { grant: finalGrants, revoke: finalRevokes, reset: finalResets };
            // PR 9: optional revision per person, as GET /states returned it; a mismatch means
            // someone changed these permissions since the screen loaded them (nothing is saved).
            const expected: Record<string, string> | null =
                req.body.expectedRevisions && typeof req.body.expectedRevisions === 'object' ? req.body.expectedRevisions : null;
            const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 500) || null : null;
            const operationId = randomUUID();

            if (MembershipPermissionService.mode(companyId) === 'enforce') {
                return await PermissionsController.updateMemberships(req, res, { companyId, ids, changeSet, expected, reason, operationId, counts: { grants: grants.length, revokes: revokes.length, resets: resets.length } });
            }

            // Load and verify users
            const targetUsers = await User.find({ _id: { $in: userIds } });
            
            if (targetUsers.length !== new Set(userIds).size) {
                return sendError(res, 'One or more users not found', 404);
            }

            for (const user of targetUsers) {
                if (String(user.companyId) !== String(requester.companyId)) {
                    return sendError(res, 'Forbidden: Cannot modify users from another company', 403);
                }
            }

            // These permissions are stored on the account, so a change applies in every company
            // the person belongs to (company-specific storage: rule company-member-permissions,
            // PR 9). Rule member-permissions: shadow logs it, enforce refuses it for such people.
            const shared = await MemberPermissionService.sharedAcrossCompanies(userIds.map(String));
            if (shared.size > 0 && !applyRule(MEMBER_PERMISSIONS_RULE, false, {
                reason: 'PERMISSIONS_SHARED_ACROSS_COMPANIES', userId: requester.userId, companyId: requester.companyId,
            })) {
                return sendError(
                    res,
                    `${shared.size} of the selected people also belong to another organization. Their permissions apply there too, so they cannot be changed here yet.`,
                    409
                );
            }

            // Previous lists (names) for the audit, and the revision check when one was sent.
            const before = await MembershipPermissionService.statesFor(companyId, ids);
            if (expected) {
                const changed = ids.filter((id) => expected[id] !== undefined && before.get(id)?.revision !== expected[id]);
                if (changed.length > 0) return PermissionsController.conflict(res, changed);
            }

            const updatedUsers = [];

            // Apply updates
            for (const user of targetUsers) {
                // Ensure arrays are initialized
                const currentGranted = (user.grantedPermissions || []).map(id => String(id));
                const currentRevoked = (user.revokedPermissions || []).map(id => String(id));

                const newGrantedSet = new Set(currentGranted);
                const newRevokedSet = new Set(currentRevoked);

                // Apply new grants: add to granted, remove from revoked
                for (const g of grantIds) {
                    newGrantedSet.add(g);
                    newRevokedSet.delete(g);
                }

                // Apply new revokes: add to revoked, remove from granted
                for (const r of revokeIds) {
                    newRevokedSet.add(r);
                    newGrantedSet.delete(r);
                }

                // Back to the role default
                for (const r of resetIds) {
                    newRevokedSet.delete(r);
                    newGrantedSet.delete(r);
                }

                user.grantedPermissions = Array.from(newGrantedSet).map(id => new Types.ObjectId(id)) as any;
                user.revokedPermissions = Array.from(newRevokedSet).map(id => new Types.ObjectId(id)) as any;

                await user.save();
                updatedUsers.push({
                    id: user._id,
                    grantedPermissions: user.grantedPermissions,
                    revokedPermissions: user.revokedPermissions
                });
            }

            // PR 9: the same change on this company's memberships that already hold their own
            // storage, so a later enforce (or a rollback) never disagrees with what was saved here.
            await MembershipPermissionService.mirrorToMigratedMemberships(companyId, ids, changeSet, requester.userId);

            await PermissionsController.afterChange(req, {
                companyId, userIds: ids, changeSet, counts: { grants: grants.length, revokes: revokes.length, resets: resets.length }, changes,
                perMember: ids.map((id) => {
                    const previous = before.get(id)?.account ?? { granted: [], revoked: [] };
                    return { userId: id, membershipId: before.get(id)?.membershipId ?? null, previous, updated: applyChanges(previous, changeSet), version: null };
                }),
                storage: 'ACCOUNT', reason, operationId,
            });

            return sendSuccess(res, 'User access updated successfully', { updatedUsers, storage: 'ACCOUNT', operationId });
        } catch (error: any) {
            // Two admins saving the same account at once: Mongoose refuses the second save
            // (array versioning) instead of losing the first one. Said plainly, as a conflict.
            if (error?.name === 'VersionError') return PermissionsController.conflict(res, Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : []);
            return sendError(res, error.message || 'Failed to update permissions', 500);
        }
    }

    /**
     * PR 9, rule company-member-permissions enforced: the change is written to each person's
     * membership in the admin's company only. Every selected person must be a member of this
     * company with an editable state; all are saved or none.
     */
    private static async updateMemberships(
        req: AuthenticatedRequest,
        res: Response,
        input: {
            companyId: string; ids: string[]; changeSet: PermissionChanges; expected: Record<string, string> | null;
            reason: string | null; operationId: string; counts: { grants: number; revokes: number; resets: number };
        }
    ) {
        const { companyId, ids, changeSet, expected } = input;
        const states = await MembershipPermissionService.statesFor(companyId, ids);
        // Only members of this company: someone of another organization is "not found" here.
        if (states.size !== ids.length) return sendError(res, 'One or more users not found', 404);

        const unavailable = ids.filter((id) => states.get(id)!.editable === 'MEMBERSHIP_UNAVAILABLE');
        if (unavailable.length > 0) {
            return sendError(res, `${unavailable.length} of the selected people are not active members of this organization. Their permissions cannot be changed.`, 409, {
                code: 'MEMBERSHIP_UNAVAILABLE', userIds: unavailable,
            } as any);
        }
        const pending = ids.filter((id) => states.get(id)!.editable === 'PENDING_MIGRATION');
        if (pending.length > 0) {
            return sendError(res, `${pending.length} of the selected people have permissions from before company-specific storage that need review first. Nothing was changed.`, 409, {
                code: 'PERMISSIONS_PENDING_MIGRATION', userIds: pending,
            } as any);
        }
        if (expected) {
            const changed = ids.filter((id) => expected[id] !== undefined && states.get(id)!.revision !== expected[id]);
            if (changed.length > 0) return PermissionsController.conflict(res, changed);
        }

        let written;
        try {
            written = await MembershipPermissionService.writeMemberships(companyId, ids.map((id) => states.get(id)!), changeSet, String(req.user!.userId));
        } catch (error) {
            if (error instanceof PermissionConflictError) return PermissionsController.conflict(res, error.userIds);
            throw error;
        }

        await PermissionsController.afterChange(req, {
            companyId, userIds: ids, changeSet, counts: input.counts, changes: req.body.changes,
            perMember: written.map((w) => ({ userId: w.userId, membershipId: w.membershipId, previous: w.previous, updated: w.updated, version: w.version })),
            storage: 'MEMBERSHIP', reason: input.reason, operationId: input.operationId,
        });

        const after = await MembershipPermissionService.statesFor(companyId, ids);
        return sendSuccess(res, 'User access updated successfully', {
            updatedUsers: written.map((w) => ({
                id: w.userId,
                grantedPermissions: w.updated.granted,
                revokedPermissions: w.updated.revoked,
                permissionVersion: w.version,
                revision: after.get(w.userId)?.revision ?? null,
            })),
            storage: 'MEMBERSHIP',
            operationId: input.operationId,
        });
    }

    private static conflict(res: Response, userIds: string[]) {
        return sendError(res, 'Someone else changed these permissions while you were editing. Reload them and make your change again. Nothing was saved.', 409, {
            code: 'PERMISSIONS_CHANGED', userIds,
        } as any);
    }

    /** Creating tasks is checked wherever organization permissions are enforced (TaskAccessService.createTurnedOff). */
    private static checkedByOrganization(key: string, companyId: unknown): boolean {
        return key === 'TASK_CREATE' && OrgPermissionEngine.mode(companyId) === 'enforce';
    }

    /** Caches, live sessions and audit after a saved change (both storages). */
    private static async afterChange(
        req: AuthenticatedRequest,
        input: {
            companyId: string; userIds: string[]; changeSet: PermissionChanges; changes: unknown;
            counts: { grants: number; revokes: number; resets: number };
            perMember: Array<{ userId: string; membershipId: string | null; previous: { granted: string[]; revoked: string[] }; updated: { granted: string[]; revoked: string[] }; version: number | null }>;
            storage: 'ACCOUNT' | 'MEMBERSHIP'; reason: string | null; operationId: string;
        }
    ) {
        const requester = req.user!;
        const { companyId, userIds, changeSet } = input;
        const finalGrants = changeSet.grant;
        const finalResets = changeSet.reset;
        const finalRevokes = changeSet.revoke;

        // This request changed access: later checks in it must not reuse what was read before.
        bumpPolicyRevision();

        // Grants: drop cached permissions and tell the affected users' apps to refresh
        // (revokes are broadcast by FeatureRevocationService below).
        if (finalGrants.length > 0 || finalResets.length > 0) {
            try {
                const redis = getRedisClient();
                if (redis) {
                    await redis.del(...userIds.map((u: string) => `worksphere:cache:permissions:${u}`)).catch(() => {});
                }
            } catch {}
            try {
                const io = getSocketServer();
                if (io) {
                    userIds.forEach((uId: string) => {
                        io.to(`user:${uId}`).emit('user:permissions_updated', {
                            companyId,
                            userId: uId,
                            grantedPermissions: finalGrants,
                            resetPermissions: finalResets,
                            timestamp: Date.now(),
                        });
                    });
                }
            } catch (emitErr: any) {
                console.warn('[PermissionsController] Grant broadcast error:', emitErr?.message);
            }
        }

        if (finalRevokes.length > 0) {
            try {
                await FeatureRevocationService.revokeEmployeePermissions(companyId, userIds, finalRevokes);
            } catch (revErr: any) {
                console.warn('[PermissionsController] Revocation broadcast error:', revErr?.message);
            }
        }

        await AuditLogService.log({
            action: AuditAction.USER_PERMISSIONS_UPDATED,
            actorId: requester.userId as any,
            targetUserId: null,
            companyId: companyId as any,
            success: true,
            description: `Bulk updated permissions for ${userIds.length} user(s). Granted: ${input.counts.grants}, Revoked: ${input.counts.revokes}, Reset: ${input.counts.resets}`,
            metadata: {
                targetUserIds: userIds,
                changes: input.changes,
                operationId: input.operationId,
                storage: input.storage,
                reason: input.reason,
            },
            req
        });
        // PR 9: one entry per person, with the lists before and after (keys only).
        for (const member of input.perMember) {
            await AuditLogService.log({
                action: AuditAction.USER_PERMISSIONS_UPDATED,
                actorId: requester.userId as any,
                targetUserId: member.userId as any,
                companyId: companyId as any,
                success: true,
                description: 'Member permissions updated',
                metadata: {
                    operationId: input.operationId,
                    storage: input.storage,
                    membershipId: member.membershipId,
                    previousGranted: member.previous.granted,
                    previousRevoked: member.previous.revoked,
                    updatedGranted: member.updated.granted,
                    updatedRevoked: member.updated.revoked,
                    permissionVersion: member.version,
                    reason: input.reason,
                },
                req
            });
        }
    }

    /**
     * GET /company/users/permissions/states?userIds=a,b (PR 9): for each member of this company
     * (at most 100), where their permissions are stored, the grants and revocations that apply
     * here, whether they can be edited now and why not, and the revision to send back with a
     * change. Nothing about other organizations is returned beyond "also belongs to one".
     */
    static async getPermissionStates(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = String(req.user?.companyId || '');
            if (!companyId) return sendError(res, 'User context or company not found', 401);
            const ids = String(req.query.userIds || '').split(',').map((id) => id.trim()).filter((id) => Types.ObjectId.isValid(id));
            if (ids.length > 100) return sendError(res, 'At most 100 people at a time', 400);
            const sharedRefused = MembershipPermissionService.mode(companyId) !== 'enforce' && getRuleMode(MEMBER_PERMISSIONS_RULE) === 'enforce';
            const states = await MembershipPermissionService.statesFor(companyId, ids, { sharedRefused });
            return sendSuccess(res, 'Permission states', {
                companyId,
                mode: MembershipPermissionService.mode(companyId),
                states: [...states.values()].map((state) => MembershipPermissionService.publicState(state)),
            });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to load permission states', 500);
        }
    }

    /**
     * GET /company/users/permissions/shared?userIds=a,b (PR 7): which of these members of this
     * company also belong to another organization (their permissions are stored on the
     * account, so a change would apply there too until PR 9). At most 100 ids; ids that are
     * not members of this company are ignored.
     */
    static async getSharedMembers(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = String(req.user?.companyId || '');
            if (!companyId) return sendError(res, 'User context or company not found', 401);
            const ids = String(req.query.userIds || '').split(',').map((id) => id.trim()).filter((id) => Types.ObjectId.isValid(id));
            if (ids.length > 100) return sendError(res, 'At most 100 people at a time', 400);
            if (ids.length === 0) return sendSuccess(res, 'Shared members', { shared: [] });
            const members = await CompanyMember.find(
                { companyId: new Types.ObjectId(companyId), userId: { $in: ids.map((id) => new Types.ObjectId(id)) } },
                'userId',
                { lean: true }
            );
            const shared = await MemberPermissionService.sharedAcrossCompanies(members.map((m: any) => String(m.userId)));
            return sendSuccess(res, 'Shared members', { shared: [...shared] });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to check members', 500);
        }
    }

    /**
     * GET /company/users/permissions/catalogue (PR 7): every company permission, what it does,
     * where it is checked, whether it is editable per member and whether it has an effect now.
     */
    static async getCatalogue(req: AuthenticatedRequest, res: Response) {
        const { permissions, rules } = permissionCatalogue();
        return sendSuccess(res, 'Permission catalogue', {
            permissions: permissions.map((p) => ({ ...p, effectiveNow: isEffectiveNow(p, rules) || PermissionsController.checkedByOrganization(p.key, req.user?.companyId) })),
            modules: PERMISSION_MODULES,
            memberEditable: API_MANAGEABLE_PERMISSIONS.filter((k) => MEMBER_EDITABLE_PERMISSIONS.includes(k)),
            rules,
        });
    }

    /**
     * GET /company/users/permissions/:userId (PR 7): one member's configured permissions next to
     * what they can actually use, and why not. Read only; nothing is computed that is not stored.
     */
    static async getMemberPermissions(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = String(req.user?.companyId || '');
            const userId = String(req.params.userId || '');
            if (!companyId) return sendError(res, 'User context or company not found', 401);
            if (!Types.ObjectId.isValid(userId)) return sendError(res, 'Invalid user id', 400);
            const membership: any = await CompanyMember.findOne(
                { companyId: new Types.ObjectId(companyId), userId: new Types.ObjectId(userId) },
                'memberType status',
                { lean: true }
            );
            if (!membership) return sendError(res, 'Member not found in this organization', 404);

            const account: any = await UserService.findById(userId);
            if (!account) return sendError(res, 'Member not found in this organization', 404);
            const actor = await CompanyActorService.resolveById(userId, companyId);
            // The grants and revocations of THIS company (PR 9, rule company-member-permissions).
            const subject = await CompanyActorService.withRole(account, actor?.role || '', companyId);
            const computed = computeEffectivePermissions(subject);
            const isAdmin = isAdminRoleName(actor?.role);
            const isClient = String(membership.memberType).toUpperCase() === 'CLIENT';

            const [modules, shared, quickMeetings, liveMonitoring, states] = await Promise.all([
                ModuleAccessService.getEffectiveMemberModuleAccess(companyId, userId).catch(() => null),
                MemberPermissionService.sharedAcrossCompanies([userId]),
                FeatureAccessService.checkAccess(companyId, 'enableQuickMeetings').catch(() => null),
                FeatureAccessService.checkAccess(companyId, 'enableLiveMonitoring').catch(() => null),
                MembershipPermissionService.statesFor(companyId, [userId], {
                    sharedRefused: MembershipPermissionService.mode(companyId) !== 'enforce' && getRuleMode(MEMBER_PERMISSIONS_RULE) === 'enforce',
                }),
            ]);
            const state = states.get(userId);
            // What applies now: department, team and position policies included, as the endpoints decide.
            const applied = new Set((await OrgPermissionEngine.adjustEffective(companyId, userId, withTaskCreateDefault(computed, isClient))).effectivePermissions);
            const { permissions: catalogue, rules } = permissionCatalogue();
            const MODULE_OF: Record<string, string> = {
                Projects: 'projects', Tasks: 'tasks', Meetings: 'meetings', Monitoring: 'live-monitoring', Reviews: 'user-reviews',
            };
            const FEATURE_OF: Record<string, any> = { QUICK_MEETING_CREATE: quickMeetings, LIVE_MONITORING_READ: liveMonitoring };

            const items = catalogue
                .filter((p) => p.kind === 'MEMBER' && (p.memberEditable || p.status === 'MODULE_CONTROLLED'))
                .map((p) => {
                    const configured = computed.grantedPermissions.includes(p.key) ? 'ALLOW'
                        : computed.revokedPermissions.includes(p.key) ? 'DENY' : 'DEFAULT';
                    const roleDefault = isAdmin || computed.baseRolePermissions.includes(p.key) || !!p.defaultOn || (p.key === 'TASK_CREATE' && !isClient);
                    const holds = applied.has(p.key);
                    // Why the member cannot use it even when configured (first reason only).
                    let blockedBy: string | null = null;
                    const moduleKey = MODULE_OF[p.module];
                    const feature = FEATURE_OF[p.key];
                    if (feature && feature.allowed === false) {
                        blockedBy = feature.reason === 'PLAN_UPGRADE_REQUIRED' ? 'PLAN' : 'FEATURE_DISABLED';
                    } else if (moduleKey && modules && (modules.effectiveModules as any)?.[moduleKey] === false) {
                        const why = String((modules.denialReasons as any)?.[moduleKey] || '');
                        blockedBy = why === 'PLAN_NOT_INCLUDED' ? 'PLAN' : why === 'FEATURE_DISABLED_BY_COMPANY' ? 'FEATURE_DISABLED' : 'MODULE_ACCESS';
                    } else if (!isEffectiveNow(p, rules) && !PermissionsController.checkedByOrganization(p.key, companyId) && p.status !== 'MODULE_CONTROLLED') {
                        blockedBy = 'NOT_ENFORCED';
                    }
                    // Clients use project and task permissions only when granted explicitly (rules project-write, task-write).
                    const explicitOnly = isClient && (p.module === 'Projects' || p.module === 'Tasks');
                    const allowed = isAdmin || (holds && (!explicitOnly || configured === 'ALLOW'));
                    return {
                        key: p.key,
                        configured,
                        roleDefault,
                        // What the permission alone says (before modules and features):
                        holds: isAdmin || holds,
                        // Whether it lets them now; null when the setting has no effect of its own
                        // (module-controlled) or no effect yet (its rule is not enforced: the
                        // operation's previous checks decide).
                        effective: p.status === 'MODULE_CONTROLLED' || blockedBy === 'NOT_ENFORCED' ? null : blockedBy ? false : allowed,
                        blockedBy,
                        clientNeedsExplicitGrant: explicitOnly && configured !== 'ALLOW' ? true : undefined,
                    };
                });

            return sendSuccess(res, 'Member permissions', {
                userId,
                name: account.name,
                email: account.email,
                role: actor?.role || null,
                memberType: membership.memberType,
                status: membership.status,
                isAdmin,
                sharedAcrossCompanies: shared.has(userId),
                // PR 9: where these permissions are stored and whether they can be changed now.
                permissionStorage: state ? MembershipPermissionService.publicState(state) : null,
                permissions: items,
                rules,
            });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to load member permissions', 500);
        }
    }

    /**
     * GET /company/users/permissions/:userId/explain (PR 8I): why a member of this company can or
     * cannot do something, layer by layer (plan, company feature, module, manager identity,
     * permission and its sources, assignment level, relationship). Company Admins only (route:
     * USER_PERMISSIONS_MANAGE); the member must belong to this company, and resources are looked up
     * in this company only, so nothing of another organization can be named or revealed.
     * Read only. The basis for a future permission simulator.
     */
    static async explainMemberAccess(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = String(req.user?.companyId || '');
            const userId = String(req.params.userId || '');
            if (!companyId) return sendError(res, 'User context or company not found', 401);
            if (!Types.ObjectId.isValid(userId)) return sendError(res, 'Invalid user id', 400);
            const membership = await CompanyMember.exists({ companyId: new Types.ObjectId(companyId), userId: new Types.ObjectId(userId) });
            if (!membership) return sendError(res, 'Member not found in this organization', 404);

            const resourceType = String(req.query.resourceType || '').toUpperCase();
            const action = String(req.query.action || '').toUpperCase();
            const { RESOURCE_POLICIES } = await import('../access-control/resource-policies.js');
            const policy = (RESOURCE_POLICIES as any)[resourceType];
            if (!policy) return sendError(res, 'Unknown resource type', 400);
            if (!policy.actions.includes(action)) return sendError(res, 'This action cannot be explained for this resource type yet', 400);
            const permission = req.query.permission ? String(req.query.permission) : undefined;
            const resourceId = req.query.resourceId ? String(req.query.resourceId) : undefined;
            if (resourceId && !Types.ObjectId.isValid(resourceId)) return sendError(res, 'Invalid resource id', 400);

            const decision = await AccessControlService.explainAccess(companyId, userId, {
                resourceType, action, permission, resourceId, module: req.query.module ? String(req.query.module) : undefined,
            } as any);
            return sendSuccess(res, 'Access explanation', {
                userId,
                resourceType,
                action,
                permission: permission ?? null,
                allowed: decision.allowed,
                reason: decision.reason,
                message: publicMessage(decision.reason),
                layer: decision.layer,
                rule: decision.rule ?? null,
                rolloutMode: decision.rolloutMode ?? null,
                trace: decision.trace ?? [],
                sources: decision.sources ?? [],
            });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to explain access', 500);
        }
    }
}
