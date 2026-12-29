/**
 * Company-specific permission storage: reads for the admin screens, writes, and the membership
 * lifecycle (PR 9, rule `company-member-permissions`). Which lists apply is decided in
 * membership-permissions.ts; this file only reads and writes them.
 *
 * Writes are bound to one membership (companyId + userId) and never touch another company:
 *
 *   rule enforce        an admin's change is written to the membership in the admin's company,
 *                       with a revision check (nothing is saved if anyone changed it meanwhile).
 *                       A membership without company-specific storage is initialized from the
 *                       lists that apply to it today (lossless for that company), unless the
 *                       account-level lists are ambiguous (person in several companies with
 *                       account-level overrides): those wait for review or the migration.
 *   rule off / shadow   the account is written, as before (PermissionsController); a membership
 *                       of this company that already holds company-specific storage gets the
 *                       same change, so the two never disagree after a rollback.
 *   lifecycle           a new membership starts with company-specific storage and no overrides;
 *                       rejoining drops grants and keeps revocations; a change of home company
 *                       pins the new home membership to what applied there before.
 */
import mongoose, { ClientSession, Types } from 'mongoose';
import { createHash } from 'crypto';
import { logger } from '../../config/logger';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { User } from '../users/user.model';
import { Permission } from '../permissions/permission.model';
import { permissionNames } from '../permissions/effective-permissions';
import { getRuleMode, RuleMode } from './access-rules';
import {
    COMPANY_MEMBER_PERMISSIONS_RULE,
    isMigrated,
    OverrideLists,
    OverrideSource,
    resolveOverrides,
} from './membership-permissions';

export type PermissionEditability = 'EDITABLE' | 'PENDING_MIGRATION' | 'MEMBERSHIP_UNAVAILABLE';

export type PermissionBlockReason =
    | 'MEMBERSHIP_NOT_ACTIVE'
    | 'MULTI_COMPANY_ACCOUNT_OVERRIDES'
    | 'NOT_HOME_COMPANY'
    | 'SHARED_ACROSS_COMPANIES';

/** One member's permission storage in one company, as the admin screens and writes see it. */
export interface MemberPermissionState {
    userId: string;
    membershipId: string;
    status: string;
    /** The membership holds company-specific storage. */
    migrated: boolean;
    version: number | null;
    /** Where a save writes in the current mode. */
    storage: 'MEMBERSHIP' | 'ACCOUNT';
    /** Where the lists that apply now come from. */
    source: OverrideSource;
    /** Grants and revocations that apply now in this company (catalogue keys). */
    granted: string[];
    revoked: string[];
    /** Changes whenever anything a save depends on changes (concurrency check). */
    revision: string;
    /** Also a member of another organization (no detail of it is ever returned). */
    otherOrganizations: boolean;
    isHome: boolean;
    editable: PermissionEditability;
    blockedReason: PermissionBlockReason | null;
    /** Internal: the account-level lists and the membership's own (never sent to screens). */
    account: OverrideLists;
    membership: OverrideLists;
}

export interface PermissionChanges {
    grant: string[];
    revoke: string[];
    reset: string[];
}

export interface MemberPermissionChange {
    userId: string;
    membershipId: string;
    previous: OverrideLists;
    updated: OverrideLists;
    version: number;
    initialized: boolean;
}

/** Thrown inside a write transaction when a membership changed after it was read. */
export class PermissionConflictError extends Error {
    constructor(readonly userIds: string[]) {
        super('PERMISSIONS_CHANGED');
    }
}

const sorted = (list: string[]) => [...new Set(list)].sort();

function revisionOf(version: number | null, account: OverrideLists, membership: OverrideLists, status: string): string {
    return createHash('sha1')
        .update(JSON.stringify([version, sorted(account.granted), sorted(account.revoked), sorted(membership.granted), sorted(membership.revoked), status]))
        .digest('hex')
        .slice(0, 16);
}

/** The lists after a change: revocation and grant replace each other; reset removes both. */
export function applyChanges(current: OverrideLists, changes: PermissionChanges): OverrideLists {
    const granted = new Set(current.granted);
    const revoked = new Set(current.revoked);
    for (const key of changes.grant) {
        granted.add(key);
        revoked.delete(key);
    }
    for (const key of changes.revoke) {
        revoked.add(key);
        granted.delete(key);
    }
    for (const key of changes.reset) {
        granted.delete(key);
        revoked.delete(key);
    }
    return { granted: [...granted], revoked: [...revoked] };
}

export class MembershipPermissionService {
    /** The rule's mode for this company (PR 10: an organization can be set apart for a pilot). */
    static mode(companyId?: string): RuleMode {
        return getRuleMode(COMPANY_MEMBER_PERMISSIONS_RULE, companyId);
    }

    /**
     * Permission storage of these people in this company, in a fixed number of queries for any
     * number of people. People without a membership in this company are left out.
     */
    static async statesFor(companyId: string, userIds: string[], options: { sharedRefused?: boolean } = {}): Promise<Map<string, MemberPermissionState>> {
        const ids = [...new Set(userIds.map(String))].filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
        const result = new Map<string, MemberPermissionState>();
        if (ids.length === 0 || !Types.ObjectId.isValid(companyId)) return result;
        const company = new Types.ObjectId(companyId);

        const [memberships, users, others] = await Promise.all([
            CompanyMember.find(
                { companyId: company, userId: { $in: ids } },
                'userId status grantedPermissions revokedPermissions permissionVersion',
                { lean: true }
            ),
            User.find({ _id: { $in: ids } }, 'companyId grantedPermissions revokedPermissions membershipPermissionsSince', { lean: true }),
            CompanyMember.aggregate([
                { $match: { userId: { $in: ids }, companyId: { $ne: company } } },
                { $group: { _id: '$userId' } },
            ]),
        ]);

        // Account-level lists hold Permission ids: one lookup for every name needed.
        const permissionIds = new Set<string>();
        for (const user of users as any[]) {
            for (const id of [...(user.grantedPermissions || []), ...(user.revokedPermissions || [])]) permissionIds.add(String(id));
        }
        const nameOf = new Map<string, string>();
        if (permissionIds.size > 0) {
            const docs = await Permission.find({ _id: { $in: [...permissionIds].map((id) => new Types.ObjectId(id)) } }, 'name', { lean: true });
            for (const doc of docs as any[]) nameOf.set(String(doc._id), String(doc.name));
        }
        const names = (list: unknown[] | undefined) => (list || []).map((id) => nameOf.get(String(id))).filter((n): n is string => !!n);

        const userById = new Map<string, any>((users as any[]).map((u) => [String(u._id), u]));
        const multi = new Set<string>((others as any[]).map((row) => String(row._id)));
        const mode = this.mode(companyId);

        for (const m of memberships as any[]) {
            const userId = String(m.userId);
            const user = userById.get(userId);
            if (!user) continue;
            const account = { granted: names(user.grantedPermissions), revoked: names(user.revokedPermissions) };
            const own = { granted: (m.grantedPermissions || []).map(String), revoked: (m.revokedPermissions || []).map(String) };
            const version = isMigrated({ version: m.permissionVersion }) ? Number(m.permissionVersion) : null;
            const status = String(m.status ?? 'ACTIVE');
            const isHome = !!user.companyId && String(user.companyId) === companyId;
            const applied = resolveOverrides(mode === 'enforce' ? 'company' : 'account', account, { ...own, version, marked: !!user.membershipPermissionsSince }, isHome);
            const otherOrganizations = multi.has(userId);
            const hasAccountOverrides = account.granted.length + account.revoked.length > 0;

            let editable: PermissionEditability = 'EDITABLE';
            let blockedReason: PermissionBlockReason | null = null;
            if (mode === 'enforce') {
                if (status !== 'ACTIVE') {
                    editable = 'MEMBERSHIP_UNAVAILABLE';
                    blockedReason = 'MEMBERSHIP_NOT_ACTIVE';
                } else if (version === null && otherOrganizations && hasAccountOverrides) {
                    editable = 'PENDING_MIGRATION';
                    blockedReason = 'MULTI_COMPANY_ACCOUNT_OVERRIDES';
                }
            } else if (!isHome) {
                // As before PR 9: account-level lists are edited only by the home company.
                editable = 'PENDING_MIGRATION';
                blockedReason = 'NOT_HOME_COMPANY';
            } else if (otherOrganizations && options.sharedRefused) {
                editable = 'PENDING_MIGRATION';
                blockedReason = 'SHARED_ACROSS_COMPANIES';
            }

            result.set(userId, {
                userId,
                membershipId: String(m._id),
                status,
                migrated: version !== null,
                version,
                storage: mode === 'enforce' ? 'MEMBERSHIP' : 'ACCOUNT',
                source: applied.source,
                granted: applied.granted,
                revoked: applied.revoked,
                revision: revisionOf(version, account, own, status),
                otherOrganizations,
                isHome,
                editable,
                blockedReason,
                account,
                membership: own,
            });
        }
        return result;
    }

    /** What the screens may see of a state (no account-level or other-company detail). */
    static publicState(state: MemberPermissionState) {
        return {
            userId: state.userId,
            storage: state.storage,
            source: state.source,
            migrated: state.migrated,
            version: state.version,
            revision: state.revision,
            grantedPermissions: state.granted,
            revokedPermissions: state.revoked,
            otherOrganizations: state.otherOrganizations,
            editable: state.editable,
            blockedReason: state.blockedReason,
        };
    }

    /**
     * Applies one change to these memberships of one company, all or nothing (rule enforce).
     * Every state must be EDITABLE and come from statesFor in this request. A membership that
     * changed after it was read (version or migration state) aborts the whole change.
     */
    static async writeMemberships(
        companyId: string,
        states: MemberPermissionState[],
        changes: PermissionChanges,
        actorId: string
    ): Promise<MemberPermissionChange[]> {
        const now = new Date();
        const actor = Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : null;
        const results: MemberPermissionChange[] = [];
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                results.length = 0;
                const conflicts: string[] = [];
                for (const state of states) {
                    // Initialization starts from what applies now in this company (lossless).
                    const previous = state.migrated ? state.membership : { granted: state.granted, revoked: state.revoked };
                    const updated = applyChanges(previous, changes);
                    const version = (state.version ?? 0) + 1;
                    const set: Record<string, unknown> = {
                        grantedPermissions: updated.granted,
                        revokedPermissions: updated.revoked,
                        permissionVersion: version,
                        permissionsUpdatedAt: now,
                        permissionsUpdatedBy: actor,
                    };
                    if (!state.migrated) {
                        set.permissionsOrigin = { kind: 'ADMIN_EDIT', at: now, runId: null, legacyGranted: state.account.granted, legacyRevoked: state.account.revoked };
                    }
                    const filter: Record<string, unknown> = {
                        _id: new Types.ObjectId(state.membershipId),
                        companyId: new Types.ObjectId(companyId),
                        status: 'ACTIVE',
                        permissionVersion: state.migrated ? state.version : { $exists: false },
                    };
                    const write = await CompanyMember.updateOne(filter, { $set: set }, { session, runValidators: true });
                    if (write.matchedCount !== 1) conflicts.push(state.userId);
                    results.push({ userId: state.userId, membershipId: state.membershipId, previous, updated, version, initialized: !state.migrated });
                }
                if (conflicts.length > 0) throw new PermissionConflictError(conflicts);
                // Marks the accounts whose memberships may now carry their own revocations, so a
                // rollback of the rule keeps them (actor.service.ts). No permission is written here.
                await User.updateMany(
                    { _id: { $in: states.map((s) => new Types.ObjectId(s.userId)) }, membershipPermissionsSince: { $in: [null] } },
                    { $set: { membershipPermissionsSince: now } },
                    { session }
                );
            });
        } finally {
            await session.endSession();
        }
        return results;
    }

    /**
     * Rule off or shadow: after the account-level change, the same change on this company's
     * memberships that already hold company-specific storage (never another company's). Keeps
     * the two from disagreeing after a rollback. Retries once on a concurrent change.
     */
    static async mirrorToMigratedMemberships(companyId: string, userIds: string[], changes: PermissionChanges, actorId: string): Promise<number> {
        if (!Types.ObjectId.isValid(companyId)) return 0;
        const ids = userIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
        let mirrored = 0;
        for (let attempt = 0; attempt < 2; attempt++) {
            const memberships: any[] = await CompanyMember.find(
                { companyId: new Types.ObjectId(companyId), userId: { $in: ids }, permissionVersion: { $gte: 1 } },
                'userId grantedPermissions revokedPermissions permissionVersion',
                { lean: true }
            );
            const missed: Types.ObjectId[] = [];
            for (const m of memberships) {
                const updated = applyChanges({ granted: m.grantedPermissions || [], revoked: m.revokedPermissions || [] }, changes);
                const write = await CompanyMember.updateOne(
                    { _id: m._id, permissionVersion: m.permissionVersion },
                    {
                        $set: {
                            grantedPermissions: updated.granted,
                            revokedPermissions: updated.revoked,
                            permissionVersion: m.permissionVersion + 1,
                            permissionsUpdatedAt: new Date(),
                            permissionsUpdatedBy: Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : null,
                        },
                    }
                );
                if (write.matchedCount === 1) mirrored++;
                else missed.push(m.userId);
            }
            if (missed.length === 0) break;
            ids.splice(0, ids.length, ...missed);
            if (attempt === 1) {
                logger.warn({ accessRule: COMPANY_MEMBER_PERMISSIONS_RULE, companyId, count: missed.length }, '[MemberPermissions] Membership changed during mirroring; left for review');
            }
        }
        return mirrored;
    }

    // ── Membership lifecycle ─────────────────────────────────────────────────────

    /** Fields for a membership created now: company-specific storage, nothing overridden. */
    static newMembershipFields(now = new Date()) {
        return {
            grantedPermissions: [] as string[],
            revokedPermissions: [] as string[],
            permissionVersion: 1,
            permissionsUpdatedAt: now,
            permissionsOrigin: { kind: 'NEW_MEMBERSHIP' as const, at: now, runId: null },
        };
    }

    /**
     * Someone comes back to a company (reactivated after leaving, or moved back by a transfer):
     * grants from before are dropped, revocations kept (no obsolete privilege returns, no
     * restriction is lifted). A membership without company-specific storage is pinned to the
     * revocations that applied to it.
     */
    static async onRejoin(companyId: string, userId: string, session?: ClientSession): Promise<void> {
        await this.pin(companyId, userId, 'REJOIN', session);
    }

    /**
     * The account's home company is about to become `companyId` (transfer, or removal from the
     * home company). Account-level grants were set for the old home company: without this, the
     * compatibility policy would apply them in the new one. Pins the membership to what applies
     * there today (no account grants, account revocations kept).
     */
    static async beforeHomeChange(companyId: string, userId: string, session?: ClientSession): Promise<void> {
        await this.pin(companyId, userId, 'HOME_CHANGE', session);
    }

    private static async pin(companyId: string, userId: string, kind: 'REJOIN' | 'HOME_CHANGE', session?: ClientSession): Promise<void> {
        if (!Types.ObjectId.isValid(companyId) || !Types.ObjectId.isValid(userId)) return;
        const filter = { companyId: new Types.ObjectId(companyId), userId: new Types.ObjectId(userId) };
        const membership: any = await CompanyMember.findOne(filter, 'revokedPermissions permissionVersion', { lean: true, session });
        if (!membership) return;
        const now = new Date();
        if (isMigrated({ version: membership.permissionVersion })) {
            // Its own storage already: only a rejoin drops grants.
            if (kind !== 'REJOIN') return;
            await CompanyMember.updateOne(
                { _id: membership._id, permissionVersion: membership.permissionVersion },
                { $set: { grantedPermissions: [], permissionVersion: membership.permissionVersion + 1, permissionsUpdatedAt: now } },
                { session }
            );
            return;
        }
        const account: any = await User.findById(userId, 'grantedPermissions revokedPermissions', { session }).populate('grantedPermissions revokedPermissions', 'name').lean();
        const legacy = { granted: permissionNames(account?.grantedPermissions), revoked: permissionNames(account?.revokedPermissions) };
        await CompanyMember.updateOne(
            { _id: membership._id, permissionVersion: { $exists: false } },
            {
                $set: {
                    grantedPermissions: [],
                    revokedPermissions: legacy.revoked,
                    permissionVersion: 1,
                    permissionsUpdatedAt: now,
                    permissionsOrigin: { kind, at: now, runId: null, legacyGranted: legacy.granted, legacyRevoked: legacy.revoked },
                },
            },
            { session }
        );
    }

    // ── Lists for screens ───────────────────────────────────────────────────────

    /**
     * The grants and revocations that apply in this company, for rows that carry the membership's
     * own lists and the account's (names). Used by the member list, which reads both in its
     * aggregation, so no query is added.
     */
    static listedOverrides(
        companyId: string,
        row: { homeCompanyId?: unknown; accountGranted?: string[]; accountRevoked?: string[]; membershipGranted?: string[] | null; membershipRevoked?: string[] | null; permissionVersion?: number | null; accountMarked?: boolean }
    ): OverrideLists & { source: OverrideSource; migrated: boolean } {
        const mode = this.mode(companyId);
        const version = isMigrated({ version: row.permissionVersion ?? null }) ? Number(row.permissionVersion) : null;
        return resolveOverrides(
            mode === 'enforce' ? 'company' : 'account',
            { granted: row.accountGranted || [], revoked: row.accountRevoked || [] },
            { granted: row.membershipGranted || [], revoked: row.membershipRevoked || [], version, marked: !!row.accountMarked },
            !!row.homeCompanyId && String(row.homeCompanyId) === companyId
        );
    }
}

export default MembershipPermissionService;
