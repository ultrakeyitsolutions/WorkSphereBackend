/**
 * Who a user is IN ONE COMPANY.
 *
 * `User.role` is a single, account-wide role. Used on its own, an admin of
 * company A is also an admin of every other company they belong to. This service
 * works the role out per company, from database records only:
 *
 *   Super Admin                      unchanged, everywhere
 *   Home company (User.companyId)    the account role
 *   Other company, admin account     admin only if Company.adminId or an active
 *                                    TenantMembership.role says so
 *   Other company, MANAGER account   manager only if typed Manager there
 *   Anyone else                      ordinary member ("User")
 *
 * It only ever narrows: a person never gets more than their account role.
 * Team Lead is not a role (see Team.leadId), and no module is granted here.
 *
 * Governed by the `company-role` rule (access-rules.ts):
 *   off      returns what the caller already had, without any query
 *   shadow   same result, differences are logged; a failing lookup is ignored
 *   enforce  the company role applies; a failing lookup is an error
 *
 * Later department and team permissions should take the `CompanyActor` as their
 * subject instead of reading User, CompanyMember or Company again.
 */
import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { AuthContextCache, CompanyMembershipFacts } from '../../services/auth-context-cache.service';
import { isAdminRoleName, permissionNames } from '../permissions/effective-permissions';
import { Role } from '../roles/role.model';
import { User } from '../users/user.model';
import { Company } from '../super-admin/companies/company.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { TenantMembership } from '../super-admin/white-label/tenant-membership.model';
import { applyRule, getRuleMode, noteRuleDifference } from './access-rules';
import {
    COMPANY_MEMBER_PERMISSIONS_RULE,
    OverrideSource,
    overrideDifference,
    resolveOverrides,
    sameLists,
} from './membership-permissions';
import { memoizeInRequest } from './access-context';

const RULE = 'company-role' as const;
const MEMBER_ROLE = 'User';
/** Account roles without authority of their own: they may stay as they are in any company. */
const ORDINARY_ROLES = new Set(['', 'USER', 'EMPLOYEE']);

/** The user fields needed; fits a populated document and the cached auth user. */
export interface ActorUser {
    _id?: unknown;
    companyId?: unknown;
    role?: unknown;
}

/** Where the company role came from. */
export type CompanyRoleSource =
    | 'PLATFORM'
    | 'HOME_COMPANY'
    | 'COMPANY_OWNER'
    | 'TENANT_MEMBERSHIP'
    | 'COMPANY_MEMBERSHIP'
    | 'NONE';

export interface CompanyActor {
    userId: string;
    companyId: string;
    /** System role name in this company. */
    role: string;
    source: CompanyRoleSource;
    /** May use this company at all. */
    hasAccess: boolean;
    memberType: string | null;
    /** Set when the result is less than the account role. */
    reason?: 'MEMBERSHIP_NOT_ACTIVE' | 'NO_MEMBERSHIP' | 'ADMIN_ROLE_NOT_HELD_IN_COMPANY' | 'ROLE_NOT_HELD_IN_COMPANY';
}

export interface SessionRole {
    allowed: boolean;
    role: string;
}

const roleNameOf = (user: ActorUser): string => {
    const role = user.role as any;
    return typeof role === 'string' ? role : String(role?.name || '');
};
const isSuperAdmin = (role: string | null): boolean => (role || '').toUpperCase() === 'SUPER_ADMIN';

/** Membership facts once the tenant membership and ownership are known as well. */
type FullFacts = Required<CompanyMembershipFacts>;
const isFull = (facts: CompanyMembershipFacts): facts is FullFacts =>
    facts.tenantRole !== undefined && facts.isOwner !== undefined;

/** Lookups in progress, so requests running at the same moment share one. */
const inFlight = new Map<string, Promise<CompanyMembershipFacts>>();

/**
 * Reads what the database says about a user in a company, in two steps: the membership
 * record, which every case needs, and only when `full` is asked for, the tenant membership
 * and the company's recorded admin. Cached per user and company (AuthContextCache).
 */
async function loadFacts(userId: string, companyId: string, full: true): Promise<FullFacts>;
async function loadFacts(userId: string, companyId: string, full: boolean): Promise<CompanyMembershipFacts>;
async function loadFacts(userId: string, companyId: string, full: boolean): Promise<CompanyMembershipFacts> {
    // Read once per request while rule access-engine is on (access-context.ts); as before otherwise.
    return memoizeInRequest(`facts:${userId}:${companyId}:${full ? 'full' : 'member'}`, () => loadFactsUncached(userId, companyId, full));
}

async function loadFactsUncached(userId: string, companyId: string, full: boolean): Promise<CompanyMembershipFacts> {
    const cached = AuthContextCache.getMembershipFacts(userId, companyId);
    if (cached && cached.permissions !== undefined && (!full || isFull(cached))) return cached;
    const key = `${userId}:${companyId}:${full ? 'full' : 'member'}`;
    const running = inFlight.get(key);
    if (running) return running;

    const lookup = (async () => {
        const epoch = AuthContextCache.epoch();
        let facts: CompanyMembershipFacts;
        if (cached && cached.permissions !== undefined) {
            facts = { ...cached };
        } else {
            // The same single read as before, with the membership's own permission overrides (PR 9).
            const member: any = await CompanyMember.findOne(
                { userId, companyId },
                'status memberType grantedPermissions revokedPermissions permissionVersion',
                { lean: true }
            );
            // A record without a status is ACTIVE, the schema default (older documents may lack the field).
            facts = {
                ...(cached ?? {}),
                memberStatus: member ? String(member.status ?? 'ACTIVE') : null,
                memberType: member ? String(member.memberType) : null,
                permissions: membershipPermissionFacts(member),
            };
        }
        if (full) {
            const [tenantMember, company]: any[] = await Promise.all([
                TenantMembership.findOne({ userId, companyId, status: 'ACTIVE' }, 'role', { lean: true }),
                Company.findById(companyId, 'adminId', { lean: true }),
            ]);
            facts.tenantRole = tenantMember ? String(tenantMember.role || '') : null;
            facts.isOwner = !!company && String(company.adminId || '') === userId;
        }
        AuthContextCache.setMembershipFacts(userId, companyId, facts, epoch);
        return facts;
    })();
    inFlight.set(key, lookup);
    try {
        return await lookup;
    } finally {
        inFlight.delete(key);
    }
}

/** The membership's own overrides as cached facts (PR 9). Version null: not migrated. */
function membershipPermissionFacts(member: any): NonNullable<CompanyMembershipFacts['permissions']> {
    const version = typeof member?.permissionVersion === 'number' && member.permissionVersion >= 1 ? member.permissionVersion : null;
    return {
        granted: Array.isArray(member?.grantedPermissions) ? member.grantedPermissions.map(String) : [],
        revoked: Array.isArray(member?.revokedPermissions) ? member.revokedPermissions.map(String) : [],
        version,
    };
}

/**
 * The membership's own permission overrides in `companyId` (PR 9), from the same membership
 * read the company role uses (cached per user and company, once per request).
 * Null when there is no membership record.
 */
export async function loadMembershipPermissions(userId: string, companyId: string): Promise<{ status: string | null; granted: string[]; revoked: string[]; version: number | null } | null> {
    const facts = await loadFacts(userId, companyId, false);
    if (facts.memberStatus === null) return null;
    const permissions = facts.permissions ?? { granted: [], revoked: [], version: null };
    return { status: facts.memberStatus, ...permissions };
}

async function loadUser(userId: string): Promise<ActorUser | null> {
    const cached = AuthContextCache.getUser(userId);
    if (cached) return cached;
    if (!Types.ObjectId.isValid(userId)) return null;
    return memoizeInRequest(`actor-user:${userId}`, async () =>
        (await (User.findById(userId, 'companyId role', { lean: true }) as any).populate('role', 'name')) || null);
}

/**
 * The subject with the grants and revocations that apply in `companyId` (PR 9; policy in
 * membership-permissions.ts). Returns `subject` itself when nothing changes, so the rule in
 * `off` adds no query for accounts that never had company-specific storage.
 *
 *   off      account lists; plus the revocations of a migrated membership, read only for
 *            accounts marked `membershipPermissionsSince`
 *   shadow   the same answer; the company-specific one is computed and differences logged
 *   enforce  the company-specific answer; a failed lookup is an error
 *
 * `source` is attached as `permissionSource` for explanations.
 */
async function applyMembershipOverrides<T extends ActorUser>(subject: T, account: T, companyId: string): Promise<T> {
    const mode = getRuleMode(COMPANY_MEMBER_PERMISSIONS_RULE, companyId);
    if (isSuperAdmin(roleNameOf(account)) || !Types.ObjectId.isValid(companyId)) return subject;
    if (mode === 'off' && !(account as any).membershipPermissionsSince) return subject;

    const userId = String(account._id);
    let membership: Awaited<ReturnType<typeof loadMembershipPermissions>>;
    try {
        membership = await loadMembershipPermissions(userId, companyId);
    } catch (error: any) {
        if (mode === 'enforce') throw error;
        logger.warn({ accessRule: COMPANY_MEMBER_PERMISSIONS_RULE, mode, errorName: error?.name }, '[AccessRules] Membership permission lookup failed; account permissions used');
        return subject;
    }

    const accountLists = {
        granted: permissionNames((account as any).grantedPermissions),
        revoked: permissionNames((account as any).revokedPermissions),
    };
    const isHome = !!account.companyId && String(account.companyId) === companyId;
    // Off and shadow decide alike: a membership's own revocations are kept only for accounts marked
    // as having had company-specific writes (the only way the lists can differ from the account's).
    const marked = !!(account as any).membershipPermissionsSince;
    const decided = mode === 'enforce'
        ? resolveOverrides('company', accountLists, membership, isHome)
        : resolveOverrides('account', accountLists, marked && membership ? { ...membership, marked } : null, isHome);

    if (mode === 'shadow') {
        const company = resolveOverrides('company', accountLists, membership, isHome);
        const { lost, gained } = overrideDifference((subject as any).role, decided, company);
        // Directions only, never the keys themselves.
        if (lost.length > 0) reportDifference({ userId, companyId } as CompanyActor, 'MEMBER_PERMISSIONS_WOULD_REDUCE', COMPANY_MEMBER_PERMISSIONS_RULE);
        if (gained.length > 0) reportDifference({ userId, companyId } as CompanyActor, 'MEMBER_PERMISSIONS_WOULD_INCREASE', COMPANY_MEMBER_PERMISSIONS_RULE);
    }

    if (sameLists(decided, accountLists)) return subject;
    return {
        _id: account._id,
        companyId: account.companyId,
        role: (subject as any).role,
        grantedPermissions: decided.granted,
        revokedPermissions: decided.revoked,
        permissionSource: decided.source as OverrideSource,
    } as unknown as T;
}

/** One log line per person, company and reason per minute: `authenticate` runs on every request. */
const LOG_INTERVAL_MS = 60_000;
const recentlyLogged = new Map<string, number>();
function reportDifference(actor: CompanyActor, reason: string, rule: typeof RULE | typeof COMPANY_MEMBER_PERMISSIONS_RULE = RULE): void {
    const key = `${rule}:${actor.userId}:${actor.companyId}:${reason}`;
    const now = Date.now();
    if ((recentlyLogged.get(key) || 0) > now - LOG_INTERVAL_MS) return;
    if (recentlyLogged.size > 5000) recentlyLogged.clear();
    recentlyLogged.set(key, now);
    if (rule === RULE) applyRule(RULE, false, { reason, userId: actor.userId, companyId: actor.companyId });
    else noteRuleDifference(rule, { reason, userId: actor.userId, companyId: actor.companyId });
}

export class CompanyActorService {
    /** The role itself, whatever mode the rule is in. */
    static async resolve(user: ActorUser, companyId: string): Promise<CompanyActor> {
        const userId = String(user._id);
        const accountRole = roleNameOf(user) || MEMBER_ROLE;
        const base = { userId, companyId, role: accountRole, hasAccess: true, memberType: null };
        if (isSuperAdmin(accountRole)) return { ...base, source: 'PLATFORM' };

        const isAdmin = isAdminRoleName(accountRole);
        const home = user.companyId ? String(user.companyId) : null;
        // As at sign-in: an admin of their own company does not depend on a membership record.
        if (home === companyId && isAdmin) return { ...base, source: 'HOME_COMPANY' };

        const memberFacts = await loadFacts(userId, companyId, false);
        const actor = { ...base, memberType: memberFacts.memberType };
        const asMember = { ...actor, role: MEMBER_ROLE, source: 'COMPANY_MEMBERSHIP' as const };
        const refused = { ...actor, role: MEMBER_ROLE, source: 'NONE' as const, hasAccess: false };

        if (memberFacts.memberStatus && memberFacts.memberStatus !== 'ACTIVE') return { ...refused, reason: 'MEMBERSHIP_NOT_ACTIVE' };
        // Home company without a membership record: still a member, as today.
        if (home === companyId) return { ...actor, source: 'HOME_COMPANY' };

        // An active member without an admin account needs nothing more: the membership decides.
        const upper = accountRole.toUpperCase();
        if (!isAdmin && memberFacts.memberStatus === 'ACTIVE') {
            const keeps = ORDINARY_ROLES.has(upper) || (upper === 'MANAGER' && memberFacts.memberType === 'MANAGER');
            return keeps ? { ...actor, source: 'COMPANY_MEMBERSHIP' } : { ...asMember, reason: 'ROLE_NOT_HELD_IN_COMPANY' };
        }
        const facts = await loadFacts(userId, companyId, true);

        // Ownership stands in for a membership only on accounts with no home company,
        // the one case where it already does today.
        const belongs = facts.memberStatus === 'ACTIVE' || facts.tenantRole !== null || (!home && facts.isOwner);
        if (!belongs) return { ...refused, reason: 'NO_MEMBERSHIP' };

        if (isAdmin) {
            if (facts.isOwner) return { ...actor, source: 'COMPANY_OWNER' };
            if (isAdminRoleName(facts.tenantRole) && !isSuperAdmin(facts.tenantRole)) return { ...actor, source: 'TENANT_MEMBERSHIP' };
            return { ...asMember, reason: 'ADMIN_ROLE_NOT_HELD_IN_COMPANY' };
        }
        // Belongs through a tenant membership or ownership only: no member type to go by.
        return ORDINARY_ROLES.has(upper) ? { ...actor, source: 'COMPANY_MEMBERSHIP' } : { ...asMember, reason: 'ROLE_NOT_HELD_IN_COMPANY' };
    }

    /** `resolve` for callers that only have the user id; `null` when the account does not exist. */
    static async resolveById(userId: string, companyId: string): Promise<CompanyActor | null> {
        const user = await loadUser(userId);
        return user ? this.resolve(user, companyId) : null;
    }

    /**
     * The role a session, token or socket should use in `companyId`.
     * @param currentRole the role the caller uses today (from the token or the account)
     */
    static async roleFor(user: ActorUser, companyId: string | null | undefined, currentRole: string): Promise<SessionRole> {
        return this.apply(async () => user, companyId, currentRole);
    }

    /** Same, for callers that only have the user id. */
    static async roleForId(userId: string, companyId: string | null | undefined, currentRole: string): Promise<SessionRole> {
        return this.apply(() => loadUser(userId), companyId, currentRole);
    }

    /**
     * The user as permission checks should see them in `companyId`: the same object when
     * nothing changes, otherwise the company role with that role's permissions.
     * `null` means no access to the company.
     */
    static async permissionSubject<T extends ActorUser>(user: T, companyId: string | null | undefined): Promise<T | null> {
        const accountRole = roleNameOf(user);
        const { allowed, role } = await this.roleFor(user, companyId, accountRole);
        if (!allowed) return null;
        return this.withRole(user, role, companyId ? String(companyId) : undefined);
    }

    /**
     * The user with `role`'s permissions in place of the account role's (grants and revokes
     * kept): how permission checks should see someone whose company role differs. The same
     * object when the role is unchanged; an account without any role stays without one.
     */
    static async withRole<T extends ActorUser>(user: T, role: string, companyId?: string): Promise<T> {
        const subject = await this.withRoleOnly(user, role);
        // PR 9: the grants and revocations of this company (rule company-member-permissions).
        return companyId ? applyMembershipOverrides(subject, user, companyId) : subject;
    }

    private static async withRoleOnly<T extends ActorUser>(user: T, role: string): Promise<T> {
        const accountRole = roleNameOf(user);
        if (role === accountRole || !accountRole) return user;
        const roleDoc = await Role.findOne({ name: role }).populate('permissions').lean();
        return {
            _id: user._id,
            companyId: user.companyId,
            role: roleDoc || { name: role, permissions: [] },
            grantedPermissions: (user as any).grantedPermissions,
            revokedPermissions: (user as any).revokedPermissions,
        } as unknown as T;
    }

    private static async apply(
        getUser: () => Promise<ActorUser | null>,
        companyId: string | null | undefined,
        currentRole: string
    ): Promise<SessionRole> {
        const unchanged: SessionRole = { allowed: true, role: currentRole };
        const mode = getRuleMode(RULE);
        if (mode === 'off' || !companyId || isSuperAdmin(currentRole)) return unchanged;

        try {
            const user = await getUser();
            if (!user) return mode === 'enforce' ? { allowed: false, role: MEMBER_ROLE } : unchanged;
            // A company session never turns into a platform session; that takes a new sign-in.
            if (isSuperAdmin(roleNameOf(user))) return unchanged;

            const actor = await this.resolve(user, String(companyId));
            const losesRole = !ORDINARY_ROLES.has((currentRole || '').toUpperCase()) && actor.role !== currentRole;
            if (!actor.hasAccess || losesRole) reportDifference(actor, actor.reason || 'SESSION_ROLE_OUTDATED');
            return mode === 'enforce' ? { allowed: actor.hasAccess, role: actor.role } : unchanged;
        } catch (error: any) {
            if (mode === 'enforce') throw error;
            logger.warn({ accessRule: RULE, mode, errorName: error?.name }, '[AccessRules] Company role lookup failed; request not affected');
            return unchanged;
        }
    }
}
export default CompanyActorService;
