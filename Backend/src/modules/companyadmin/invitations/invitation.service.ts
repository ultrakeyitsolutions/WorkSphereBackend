
import { CompanySecurityPolicyService } from '../settings/company-security-policy.service';
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { env } from '../../../config/env';
import { Company } from '../../super-admin/companies/company.model';
import { CompanyRole } from './roles/company-role.model';
import { Designation } from './designation/designation.model';
import { CompanyMember } from './company-member.model';
import { Invitation } from './invitation.model';
import { InvitationDelivery } from './invitation-delivery.model';
import { invitationEmailQueue } from './invitation-queue.service';
import { User } from '../../users/user.model';
import { Role } from '../../roles/role.model';
import { EmailService } from './email.service';
import { hashPassword, comparePassword } from '../../../utils/password';
import { generateAccessToken, generateRefreshToken } from '../../../utils/tokens';
import { SubscriptionQuotaService } from '../../../services/subscription-quota.service';
import { AppError } from '../../../utils/AppError';
import { isEmailProviderQuotaError } from './invitation-rate-limit.service';
import { buildTenantBaseUrl } from '../../../utils/tenant-url.util';
import { Team } from '../../teams/team.model';
import { Project } from '../projects/project.model';
import { ALL_MANAGER_PERMISSION_KEYS } from '../../manager/constants/manager.constants';
import { MembershipPermissionService } from '../../access-control/membership-permissions.service';

/**
 * An invitation opened on another company's subdomain must not be usable there.
 * `requestWorkspace` is the slug of the subdomain the request came from (null on the central domain).
 */
function assertInvitationWorkspace(company: any, requestWorkspace?: string | null) {
    if (requestWorkspace && company?.slug && String(company.slug).toLowerCase() !== requestWorkspace.toLowerCase()) {
        throw new AppError('This invitation belongs to a different organization.', 403, { code: 'CROSS_TENANT_ACCESS_DENIED' });
    }
}

/** JWT claims that bind the issued session to the inviting company (same shape as normal login). */
function companySessionClaims(company: any) {
    return {
        companyId: String(company._id),
        tenantId: company.tenantId || String(company._id),
        tenantSlug: company.slug,
    };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const isEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/** Generate a cryptographically secure raw token and its SHA-256 hash */
function generateToken(): { rawToken: string; tokenHash: string } {
    const rawToken = crypto.randomBytes(48).toString('hex'); // 96-char hex
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    return { rawToken, tokenHash };
}

/** Resolve tokenHash from a raw token string coming from the URL */
function hashToken(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface InviteMemberInput {
    emailOrPhone: string;
    roleId: string;
    designationId: string;
    memberType: 'EMPLOYEE' | 'CLIENT' | 'MANAGER';
    /** PR 7: Manager invitations only. Nothing sensitive is chosen unless the admin chose it. */
    managerSetup?: {
        workspaceAccess?: boolean;
        permissions?: string[];
        teamIds?: string[];
        projectIds?: string[];
        employeeIds?: string[];
        accessLevel?: 'READ_ONLY' | 'LIMITED' | 'FULL';
        assignmentPermissions?: string[];
    } | null;
}

const MANAGER_KEYS = new Set<string>(ALL_MANAGER_PERMISSION_KEYS);
const uniqueIds = (ids: unknown): string[] => [...new Set((Array.isArray(ids) ? ids : []).map(String))];

/** The teams, projects and employees of this company among those requested (one query each per batch). */
export async function validManagerResources(companyId: Types.ObjectId, members: InviteMemberInput[]) {
    const all = (field: 'teamIds' | 'projectIds' | 'employeeIds') =>
        [...new Set(members.flatMap((m) => uniqueIds(m.managerSetup?.[field])))].filter((id) => Types.ObjectId.isValid(id));
    const [teamIds, projectIds, employeeIds] = [all('teamIds'), all('projectIds'), all('employeeIds')];
    const [teams, projects, employees] = await Promise.all([
        teamIds.length ? Team.find({ _id: { $in: teamIds }, companyId, isArchived: false }, '_id', { lean: true }) : [],
        projectIds.length ? Project.find({ _id: { $in: projectIds }, companyId, deletedAt: null }, '_id', { lean: true }) : [],
        employeeIds.length ? CompanyMember.find({ companyId, userId: { $in: employeeIds }, status: 'ACTIVE' }, 'userId', { lean: true }) : [],
    ]);
    return {
        teams: new Set((teams as any[]).map((t) => String(t._id))),
        projects: new Set((projects as any[]).map((p) => String(p._id))),
        employees: new Set((employees as any[]).map((e) => String(e.userId))),
    };
}

/** The setup as stored, or an error naming what is wrong. */
export function normalizeManagerSetup(
    setup: NonNullable<InviteMemberInput['managerSetup']>,
    valid: Awaited<ReturnType<typeof validManagerResources>>
) {
    const permissions = uniqueIds(setup.permissions);
    const assignmentPermissions = uniqueIds(setup.assignmentPermissions);
    if ([...permissions, ...assignmentPermissions].some((p) => !MANAGER_KEYS.has(p))) {
        throw new Error('Unknown manager permission in the manager setup');
    }
    const ids = (field: 'teamIds' | 'projectIds' | 'employeeIds', set: Set<string>) => {
        const list = uniqueIds(setup[field]);
        if (list.some((id) => !set.has(id))) throw new Error('Some selected teams, projects or employees are not in this organization');
        return list.map((id) => new Types.ObjectId(id));
    };
    const accessLevel = setup.accessLevel ?? 'READ_ONLY';
    return {
        workspaceAccess: setup.workspaceAccess === true,
        permissions,
        teamIds: ids('teamIds', valid.teams),
        projectIds: ids('projectIds', valid.projects),
        employeeIds: ids('employeeIds', valid.employees),
        accessLevel,
        assignmentPermissions: accessLevel === 'LIMITED' ? assignmentPermissions : [],
    };
}

/**
 * The Manager Workspace chosen at invitation, granted once the person has joined (through
 * Module Access, like every grant). A failure here never undoes the joining: it is logged
 * without personal data and the admin can grant it in Module Access.
 */
async function grantInvitedManagerWorkspace(companyId: unknown, userId: unknown, invitedBy: unknown) {
    try {
        const { ManagerLifecycleService } = await import('../../manager/services/manager-lifecycle.service.js');
        const actor = invitedBy && Types.ObjectId.isValid(String(invitedBy)) ? String(invitedBy) : String(userId);
        await ManagerLifecycleService.setWorkspaceAccess(String(companyId), String(userId), actor, true);
    } catch (error: any) {
        console.warn(JSON.stringify({ level: 'warn', component: 'invitation-service', event: 'manager_workspace_grant_failed', companyId: String(companyId), userId: String(userId), error: String(error?.name || 'Error') }));
    }
}

export interface AcceptInvitationInput {
    token: string;
    password: string;
}

export interface RegisterViaInvitationInput {
    token: string;
    name: string;
    password: string;
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class InvitationService {

    // ── ① Bulk invite ──────────────────────────────────────────────────────────

    /**
     * Bulk create invitations and enqueue their emails for background delivery.
     *
     * Performance optimizations vs the previous synchronous implementation:
     * 1. Company / roles / designations are validated ONCE per batch (not per member).
     * 2. Independent members are validated & inserted in parallel (bounded concurrency).
     * 3. SMTP email delivery is moved to a background queue (InvitationEmailQueue)
     *    so the HTTP response returns immediately after the invitation is durably
     *    stored in MongoDB. Delivery status is reported as QUEUED; the background
     *  worker transitions it to SENT/FAILED and retries with exponential backoff.
     * 4. Structured timing logs are emitted per phase (db, token, total).
     *
     * Reliability: the invitation record + QUEUED delivery record are committed
     * to the database before returning, so no invitation is lost even if the SMTP
     * provider is temporarily unavailable. Failed deliveries are retried up to
     * INVITATION_EMAIL_MAX_ATTEMPTS times and remain resendable via the resend
     * endpoint. An invitation is never reported as "delivered" unless the email
     * was actually accepted by the SMTP provider.
     */
    static async invite(
        members: InviteMemberInput[],
        companyId: string,
        invitedByUserId: string
    ) {
        const totalStart = Date.now();
        const companyObjId = new Types.ObjectId(companyId);
        const invitedByObjId = new Types.ObjectId(invitedByUserId);

        // Validate company (once per batch)
        const dbStart = Date.now();
        const company = await Company.findById(companyObjId).lean();
        if (!company) throw new Error('Company not found');
        if (company.status !== 'ACTIVE' || !company.isActive) {
            throw new Error('Company is not active');
        }
        const companyName = company.name;
        const dbMs = Date.now() - dbStart;

        // ── Enforce Subscription User Limit ──
        const quotaReservation = await SubscriptionQuotaService.reserveQuota(companyId, 'users', members.length);

        // ── Batch-validate roles & designations once (not per member) ──
        const uniqueRoleIds = [...new Set(members.map((m) => m.roleId))];
        const uniqueDesignationIds = [...new Set(members.map((m) => m.designationId))];

        const [roles, designations] = await Promise.all([
            CompanyRole.find({
                _id: { $in: uniqueRoleIds.map((id) => new Types.ObjectId(id)) },
                companyId: companyObjId,
            }).lean(),
            Designation.find({
                _id: { $in: uniqueDesignationIds.map((id) => new Types.ObjectId(id)) },
                companyId: companyObjId,
            }).lean(),
        ]);

        const managerResources = members.some((m) => m.managerSetup)
            ? await validManagerResources(companyObjId, members)
            : { teams: new Set<string>(), projects: new Set<string>(), employees: new Set<string>() };

        const roleById = new Map<string, any>();
        for (const r of roles) roleById.set(String(r._id), r);
        const designationById = new Map<string, any>();
        for (const d of designations) designationById.set(String(d._id), d);

        const results: Array<{
            emailOrPhone: string;
            status: string;
            reason?: string;
            invitationId?: string;
            deliveryStatus?: 'QUEUED' | 'SENT' | 'FAILED';
            deliveryError?: string;
        }> = [];
        let created = 0;
        let failed = 0;

        // Bounded concurrency for independent member processing.
        const concurrency = Number(env.INVITATION_MEMBER_CONCURRENCY || '10');

        type MemberOutcome = {
            emailOrPhone: string;
            status: string;
            reason?: string;
            invitationId?: string;
            deliveryStatus?: 'QUEUED' | 'SENT' | 'FAILED';
            created: boolean;
        };

        async function processWithLimit<T>(
            items: InviteMemberInput[],
            fn: (item: InviteMemberInput, idx: number) => Promise<T>
        ): Promise<T[]> {
            const out: Array<T | undefined> = new Array(items.length);
            let i = 0;
            async function worker(): Promise<void> {
                while (i < items.length) {
                    const idx = i++;
                    out[idx] = await fn(items[idx], idx);
                }
            }
            await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }).map(() => worker()));
            return out as T[];
        }

        const outcomes = await processWithLimit<MemberOutcome>(members, async (member) => {
            const { emailOrPhone, roleId, designationId, memberType, managerSetup } = member;
            const memberStart = Date.now();

            try {
                // ── Determine channel (normalise BEFORE validating) ─────────
                const raw = String(emailOrPhone || '').trim();
                const channel = isEmail(raw) ? 'EMAIL' : 'SMS';
                const email = channel === 'EMAIL' ? raw.toLowerCase() : undefined;
                const phone = channel === 'SMS' ? raw.replace(/[\s()-]/g, '') : undefined;

                if (channel === 'SMS' && !/^\+?\d{7,15}$/.test(phone || '')) {
                    throw new Error('Enter a valid email address');
                }
                // No SMS provider is configured: phone invites used to be saved as
                // "QUEUED" and never delivered. Refuse them clearly instead.
                if (channel === 'SMS') {
                    throw new Error('Invites by phone number are not available yet. Please use an email address.');
                }

                // ── Validate Role (from batch cache) ───────────────────────
                const role = roleById.get(roleId);
                if (!role) throw new Error(`Role ${roleId} not found or does not belong to this company`);
                if (!role.isActive) throw new Error(`Role "${role.name}" is not active`);

                // ── Validate Designation (from batch cache) ────────────────
                const designation = designationById.get(designationId);
                if (!designation) throw new Error(`Designation ${designationId} not found or does not belong to this company`);
                if (!designation.isActive) throw new Error(`Designation "${designation.name}" is not active`);

                // ── Manager setup (PR 7) ───────────────────────────────────
                if (managerSetup && memberType !== 'MANAGER') throw new Error('Manager setup applies only to invitations as Manager');
                const storedManagerSetup = managerSetup ? normalizeManagerSetup(managerSetup, managerResources) : null;

                // ── Strict: already a member of THIS company? ──────────────
                if (email) {
                    const existingUser: any = await User.findOne({ email });
                    if (existingUser) {
                        const existingMember: any = await CompanyMember.findOne({
                            companyId: companyObjId,
                            userId: existingUser._id,
                        });
                        if (existingMember) {
                            return {
                                emailOrPhone,
                                status: 'ALREADY_MEMBER',
                                reason: existingMember.status === 'ACTIVE'
                                    ? 'Already a member of this company'
                                    : `Already a member of this company (status: ${String(existingMember.status).toLowerCase()})`,
                                created: false,
                            };
                        }
                        // Suspended by the platform (not just removed from a company) — do not invite.
                        const suspended = existingUser.status === 'SUSPENDED' || existingUser.accountStatus === 'SUSPENDED';
                        if (suspended && existingUser.deletionReason !== 'REMOVED_FROM_COMPANY') {
                            return {
                                emailOrPhone,
                                status: 'FAILED',
                                reason: 'This account is suspended on the platform and cannot be invited',
                                created: false,
                            };
                        }
                    }
                }

                // ── Strict: existing PENDING invitation? ───────────────────
                const pendingQuery: Record<string, unknown> = { companyId: companyObjId, status: 'PENDING' };
                if (email) pendingQuery.email = email;
                else pendingQuery.phoneNumber = phone;

                const existingPending = await Invitation.findOne(pendingQuery);
                if (existingPending) {
                    if (!existingPending.expiresAt || existingPending.expiresAt > new Date()) {
                        return {
                            emailOrPhone,
                            status: 'ALREADY_INVITED',
                            reason: 'An invitation is already pending for this contact. Use "Resend" in the invitation list instead.',
                            created: false,
                        };
                    }
                    // Stale pending invite — expire it so a fresh one can be issued.
                    await Invitation.updateOne({ _id: existingPending._id, status: 'PENDING' }, { $set: { status: 'EXPIRED' } });
                }

                // ── Generate token ─────────────────────────────────────────
                const tokenStart = Date.now();
                const { rawToken, tokenHash } = generateToken();
                const tokenMs = Date.now() - tokenStart;

                const expiresAt = new Date();
                expiresAt.setDate(expiresAt.getDate() + env.INVITATION_EXPIRES_DAYS);

                // ── Create Invitation ──────────────────────────────────────
                const invitation = await Invitation.create({
                    companyId: companyObjId,
                    email,
                    phoneNumber: phone,
                    roleId: new Types.ObjectId(roleId),
                    designationId: new Types.ObjectId(designationId),
                    memberType,
                    managerSetup: storedManagerSetup,
                    invitedByUserId: invitedByObjId,
                    tokenHash,
                    expiresAt,
                    status: 'PENDING',
                });

                // ── Create Delivery Record (QUEUED for background delivery) ─
                const delivery = await InvitationDelivery.create({
                    invitationId: invitation._id,
                    channel,
                    status: 'QUEUED',
                    attemptCount: 0,
                });

                // ── Enqueue email for background delivery ─────────────────
                if (channel === 'EMAIL' && email) {
                    invitationEmailQueue.enqueue({
                        deliveryId: delivery._id,
                        invitationId: invitation._id,
                        email,
                        rawToken,
                        companyName,
                        roleName: role.name,
                        designationName: designation.name,
                        companyId: String(company._id),
                        attempt: 0,
                        nextRetryAt: new Date(),
                    });
                }

                const memberMs = Date.now() - memberStart;
                console.log(JSON.stringify({
                    level: 'info',
                    component: 'invitation-service',
                    event: 'invitation_created',
                    email: emailOrPhone,
                    invitationId: String(invitation._id),
                    deliveryId: String(delivery._id),
                    channel,
                    dbMs: memberMs,
                    tokenMs,
                    deliveryStatus: 'QUEUED',
                }));

                return {
                    emailOrPhone,
                    status: 'INVITED',
                    invitationId: String(invitation._id),
                    deliveryStatus: 'QUEUED',
                    created: true,
                };

            } catch (err: any) {
                // Unique partial index hit: a concurrent request created the same pending invite.
                if (err?.code === 11000) {
                    return {
                        emailOrPhone,
                        status: 'ALREADY_INVITED',
                        reason: 'An invitation is already pending for this contact.',
                        created: false,
                    };
                }
                return {
                    emailOrPhone,
                    status: 'FAILED',
                    reason: err?.message ?? 'Unknown error',
                    created: false,
                };
            }
        });

        for (const outcome of outcomes) {
            if (outcome.created) {
                created++;
                results.push({
                    emailOrPhone: outcome.emailOrPhone,
                    status: outcome.status,
                    invitationId: outcome.invitationId,
                    deliveryStatus: (outcome.deliveryStatus as 'QUEUED' | 'SENT' | 'FAILED' | undefined),
                });
            } else {
                failed++;
                results.push({
                    emailOrPhone: outcome.emailOrPhone,
                    status: outcome.status,
                    reason: outcome.reason,
                });
            }
        }

        await quotaReservation.commit();

        const totalMs = Date.now() - totalStart;
        console.log(JSON.stringify({
            level: 'info',
            component: 'invitation-service',
            event: 'invite_batch_complete',
            companyId,
            total: members.length,
            created,
            failed,
            totalMs,
            dbMs,
        }));

        return {
            total: members.length,
            created,
            failed,
            results,
        };
    }

    // ── ② Validate invitation token (public) ──────────────────────────────────

    static async validateToken(rawToken: string, requestWorkspace?: string | null) {
        const tokenHash = hashToken(rawToken);
        const invitation = await Invitation.findOne({ $or: [{ tokenHash }, { previousTokenHashes: tokenHash }] })
            .populate<{ roleId: { name: string } }>('roleId', 'name')
            .populate<{ designationId: { name: string } }>('designationId', 'name')
            .populate<{ companyId: { name: string; slug?: string; status: string; isActive: boolean; logoUrl?: string } }>('companyId')
            .populate<{ invitedByUserId: { name?: string; email?: string } }>('invitedByUserId', 'name email');

        if (!invitation) throw AppError.notFound('Invitation not found or invalid token');
        if (invitation.status !== 'PENDING') throw new AppError(`Invitation is ${invitation.status.toLowerCase()}`, 410);
        if (new Date() > invitation.expiresAt) {
            // Auto-expire
            await Invitation.findByIdAndUpdate(invitation._id, { status: 'EXPIRED' });
            throw new AppError('Invitation has expired', 410);
        }

        const company = invitation.companyId as any;
        if (!company || company.status !== 'ACTIVE' || !company.isActive) {
            throw AppError.badRequest('Company is not active');
        }
        assertInvitationWorkspace(company, requestWorkspace);

        const email = invitation.email ?? null;
        const userExists = email ? !!(await User.findOne({ email })) : false;

        let whiteLabel: any = null;
        try {
            const { WhiteLabelSettings } = await import('../../super-admin/white-label/white-label.model.js');
            whiteLabel = await WhiteLabelSettings.findOne({ companyId: company._id || company.id }).lean();
        } catch {
            // fallback if white-label settings are absent
        }

        const orgId = String(company._id || company.id || '');
        const orgName = company.name || '';
        const orgSlug = company.slug || orgName.toLowerCase().replace(/\s+/g, '-');
        const roleName = (invitation.roleId as any)?.name ?? null;
        const desgName = (invitation.designationId as any)?.name ?? null;
        const inviter = invitation.invitedByUserId as any;
        const inviterName = inviter?.name || (inviter?.email ? inviter.email.split('@')[0] : null);

        const logoUrl = whiteLabel?.logoUrl || company.logoUrl || null;
        const theme = whiteLabel?.theme || {
            primaryColor: '#2563EB',
            secondaryColor: '#1E293B',
            accentColor: '#3B82F6',
            backgroundColor: '#FFFFFF',
            textColor: '#0F172A',
        };

        return {
            valid: true,
            data: {
                organizationId: orgId,
                organizationName: orgName,
                assignedRole: roleName,
                inviterName,
                email,
                phoneNumber: invitation.phoneNumber ?? null,
                role: roleName,
                designation: desgName,
                expiresAt: invitation.expiresAt,
                userExists,
                organization: {
                    id: orgId,
                    name: orgName,
                    slug: orgSlug,
                    logoUrl,
                    theme,
                },
                companyName: orgName,
            },
        };
    }

    // ── ③ Accept invitation (existing user) ───────────────────────────────────

    static async acceptInvitation(input: AcceptInvitationInput, requestWorkspace?: string | null) {
        const tokenHash = hashToken(input.token);

        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            const invitation = await Invitation.findOne({ $or: [{ tokenHash }, { previousTokenHashes: tokenHash }] }).session(session)
                .populate<{ roleId: { _id: Types.ObjectId; name: string } }>('roleId', '_id name')
                .populate<{ designationId: { _id: Types.ObjectId; name: string } }>('designationId', '_id name')
                .populate<{ companyId: { _id: Types.ObjectId; name: string; slug?: string; status: string; isActive: boolean } }>('companyId');

            if (!invitation) throw AppError.notFound('Invalid invitation token');

            const company = invitation.companyId as any;
            if (!company || company.status !== 'ACTIVE' || !company.isActive) {
                throw AppError.badRequest('Company is not active');
            }
            assertInvitationWorkspace(company, requestWorkspace);

            // Find user by email
            const email = invitation.email;
            if (!email) throw AppError.badRequest('Invitation has no email — use SMS flow');

            const user = await User.findOne({ email }, '+password').session(session);
            if (!user) throw AppError.notFound('No account found for this email. Please register instead.');

            // Verify password first before state assertions
            const passwordMatch = await comparePassword(input.password, user.password || '');
            if (!passwordMatch) throw AppError.unauthorized('Invalid password');

            // Check if invitation is already accepted by this user (idempotent replay)
            if (invitation.status === 'ACCEPTED') {
                const existingMember = await CompanyMember.findOne({
                    companyId: company._id,
                    userId: user._id,
                }).session(session);
                if (existingMember) {
                    await session.commitTransaction();
                    const payload = { userId: String(user._id), email: user.email, role: (user.role as any)?.name || 'User', ...companySessionClaims(company) };
                    const accessToken = generateAccessToken(payload);
                    const refreshToken = generateRefreshToken(payload);
                    return {
                        user: { id: String(user._id), name: user.name, email: user.email },
                        company: { id: String(company._id), name: company.name, slug: company.slug || company.name?.toLowerCase().replace(/\s+/g, '-') },
                        membership: { roleId: String(existingMember.roleId), designationId: String(existingMember.designationId), status: existingMember.status },
                        accessToken,
                        refreshToken,
                        redirectTo: '/dashboard',
                        workspace: company.slug || company.name?.toLowerCase().replace(/\s+/g, '-'),
                        workspaceUrl: buildTenantBaseUrl(company.slug),
                    };
                }
                throw new AppError('Invitation is accepted', 410);
            }

            if (invitation.status !== 'PENDING') throw new AppError(`Invitation is ${invitation.status.toLowerCase()}`, 410);
            if (new Date() > invitation.expiresAt) {
                await Invitation.findByIdAndUpdate(invitation._id, { status: 'EXPIRED' }, { session });
                throw new AppError('Invitation has expired', 410);
            }

            // Check already a member
            const existingMembership = await CompanyMember.findOne({
                companyId: company._id,
                userId: user._id,
            }).session(session);
            if (existingMembership) throw AppError.conflict('User is already a member of this company');

            // Account deactivated only because they were removed from a company →
            // a new invitation legitimately brings them back. Any other suspension
            // (platform/security) must NOT be lifted by an invitation.
            const userSuspended = user.isActive === false || user.status === 'SUSPENDED' || (user as any).accountStatus === 'SUSPENDED';
            if (userSuspended) {
                if ((user as any).deletionReason !== 'REMOVED_FROM_COMPANY') {
                    throw AppError.forbidden('This account is suspended. Please contact support.');
                }
                user.isActive = true;
                user.status = 'ACTIVE' as any;
                (user as any).accountStatus = 'ACTIVE';
                (user as any).deletionReason = null;
                (user as any).deletedBy = null;
                (user as any).companyId = company._id;
                await user.save({ session });
            }


            // Create membership
            const roleObj = invitation.roleId as any;
            const desgObj = invitation.designationId as any;

            const [membership] = await CompanyMember.create(
                [{
                    companyId: company._id,
                    userId: user._id,
                    roleId: roleObj._id,
                    designationId: desgObj._id,
                    memberType: invitation.memberType,
                    status: 'ACTIVE',
                    joinedAt: new Date(),
                    // PR 9: company-specific permissions from the start, nothing overridden:
                    // no individual grant of another organization is carried in.
                    ...MembershipPermissionService.newMembershipFields(),
                }],
                { session }
            );

            // Joining as Manager goes through the shared lifecycle (view-only baseline in enforce).
            let grantManagerWorkspace = false;
            if (invitation.memberType === 'MANAGER') {
                const { ManagerLifecycleService } = await import('../../manager/services/manager-lifecycle.service.js');
                ({ grantWorkspace: grantManagerWorkspace } = await ManagerLifecycleService.onInvitedManagerJoined(
                    company._id as any, user._id as any, (invitation as any).invitedByUserId, session, (invitation as any).managerSetup));
            }

            // Mark invitation as ACCEPTED
            await Invitation.findByIdAndUpdate(
                invitation._id,
                {
                    status: 'ACCEPTED',
                    acceptedUserId: user._id,
                    acceptedAt: new Date(),
                },
                { session }
            );

            await session.commitTransaction();
            if (grantManagerWorkspace) await grantInvitedManagerWorkspace(company._id, user._id, (invitation as any).invitedByUserId);

            // Generate tokens
            const payload = { userId: String(user._id), email: user.email, role: (user.role as any)?.name || 'User', ...companySessionClaims(company) };
            const accessToken = generateAccessToken(payload);
            const refreshToken = generateRefreshToken(payload);

            return {
                user: { id: String(user._id), name: user.name, email: user.email },
                company: { id: String(company._id), name: company.name, slug: company.slug || company.name?.toLowerCase().replace(/\s+/g, '-') },
                membership: { roleId: String(roleObj._id), designationId: String(desgObj._id), status: membership.status },
                accessToken,
                refreshToken,
                redirectTo: '/dashboard',
                workspace: company.slug || company.name?.toLowerCase().replace(/\s+/g, '-'),
                workspaceUrl: buildTenantBaseUrl(company.slug),
            };

        } catch (err) {
            await session.abortTransaction();
            throw err;
        } finally {
            session.endSession();
        }
    }

    // ── ④ Register via invitation (new user) ──────────────────────────────────

    static async registerViaInvitation(input: RegisterViaInvitationInput, requestWorkspace?: string | null) {
        const tokenHash = hashToken(input.token);

        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            const invitation = await Invitation.findOne({ $or: [{ tokenHash }, { previousTokenHashes: tokenHash }] }).session(session)
                .populate<{ roleId: { _id: Types.ObjectId; name: string } }>('roleId', '_id name')
                .populate<{ designationId: { _id: Types.ObjectId; name: string } }>('designationId', '_id name')
                .populate<{ companyId: { _id: Types.ObjectId; name: string; slug?: string; tenantId?: string; status: string; isActive: boolean } }>('companyId', '_id name slug tenantId status isActive');

            if (!invitation) throw new Error('Invalid invitation token');
            if (invitation.status !== 'PENDING') throw new Error(`Invitation is ${invitation.status.toLowerCase()}`);
            if (new Date() > invitation.expiresAt) {
                await Invitation.findByIdAndUpdate(invitation._id, { status: 'EXPIRED' }, { session });
                throw new Error('Invitation has expired');
            }

            const company = invitation.companyId as any;
            if (!company || company.status !== 'ACTIVE' || !company.isActive) {
                throw new Error('Company is not active');
            }
            assertInvitationWorkspace(company, requestWorkspace);

            const email = invitation.email;
            if (!email) throw new Error('Invitation has no email — use SMS flow');

            // Email must not be taken
            const existingUser = await User.findOne({ email }).session(session);
            if (existingUser) throw new Error('An account with this email already exists. Please use the login flow instead.');

            // Resolve the default "User" system role for auth
            // const { Role } = await import('../../roles/role.model');
            let systemRole = await Role.findOne({ name: 'User' });
            if (!systemRole) {
                const [created] = await Role.create([{ name: 'User' }], { session });
                systemRole = created;
            }

            CompanySecurityPolicyService.assertLength(
                input.password,
                (await CompanySecurityPolicyService.get(String(company._id))).minPasswordLength
            );

            // Hash password
            const passwordHash = await hashPassword(input.password);

            // Create user
            const [newUser] = await User.create(
                [{
                    name: input.name.trim(),
                    email,
                    password: passwordHash,
                    role: systemRole._id,
                    isActive: true,
                    status: 'ACTIVE',
                    companyId: company._id,
                }],
                { session }
            );

            // Create membership
            const roleObj = invitation.roleId as any;
            const desgObj = invitation.designationId as any;

            const [membership] = await CompanyMember.create(
                [{
                    companyId: company._id,
                    userId: newUser._id,
                    roleId: roleObj._id,
                    designationId: desgObj._id,
                    memberType: invitation.memberType,
                    status: 'ACTIVE',
                    joinedAt: new Date(),
                    // PR 9: company-specific permissions from the start, nothing overridden:
                    // no individual grant of another organization is carried in.
                    ...MembershipPermissionService.newMembershipFields(),
                }],
                { session }
            );

            // Joining as Manager goes through the shared lifecycle (view-only baseline in enforce).
            let grantManagerWorkspace = false;
            if (invitation.memberType === 'MANAGER') {
                const { ManagerLifecycleService } = await import('../../manager/services/manager-lifecycle.service.js');
                ({ grantWorkspace: grantManagerWorkspace } = await ManagerLifecycleService.onInvitedManagerJoined(
                    company._id as any, newUser._id as any, (invitation as any).invitedByUserId, session, (invitation as any).managerSetup));
            }

            // Mark invitation ACCEPTED
            await Invitation.findByIdAndUpdate(
                invitation._id,
                {
                    status: 'ACCEPTED',
                    acceptedUserId: newUser._id,
                    acceptedAt: new Date(),
                },
                { session }
            );

            await session.commitTransaction();
            if (grantManagerWorkspace) await grantInvitedManagerWorkspace(company._id, newUser._id, (invitation as any).invitedByUserId);

            const payload = { userId: String(newUser._id), email: newUser.email, role: 'User', ...companySessionClaims(company) };
            const accessToken = generateAccessToken(payload);
            const refreshToken = generateRefreshToken(payload);

            return {
                user: { id: String(newUser._id), name: newUser.name, email: newUser.email },
                company: { id: String(company._id), name: company.name, slug: company.slug },
                membership: { roleId: String(roleObj._id), designationId: String(desgObj._id), status: membership.status },
                accessToken,
                refreshToken,
                workspace: company.slug,
                workspaceUrl: buildTenantBaseUrl(company.slug),
            };

        } catch (err) {
            await session.abortTransaction();
            throw err;
        } finally {
            session.endSession();
        }
    }

    // ── ⑤ List invitations for a company ─────────────────────────────────────

    static async listByCompany(companyId: string) {
        const companyObjId = new Types.ObjectId(companyId);
        const invitations = await Invitation.find({
            companyId: companyObjId,
            status: { $ne: 'REVOKED' },
        })
            .select('-tokenHash -previousTokenHashes')
            .populate('roleId', 'name')
            .populate('designationId', 'name')
            .populate('invitedByUserId', 'name email')
            .sort({ createdAt: -1 })
            .lean();

        // Legacy data: members deleted before invitations were revoked on deletion
        // still have ACCEPTED invitations. Hide those whose membership is gone.
        const acceptedUserIds = invitations
            .filter((i: any) => i.status === 'ACCEPTED' && i.acceptedUserId)
            .map((i: any) => i.acceptedUserId);
        const liveMembers = acceptedUserIds.length
            ? await CompanyMember.find({ companyId: companyObjId, userId: { $in: acceptedUserIds } }).distinct('userId')
            : [];
        const live = new Set(liveMembers.map(String));

        const now = new Date();
        return invitations
            .filter((i: any) => i.status !== 'ACCEPTED' || (i.acceptedUserId && live.has(String(i.acceptedUserId))))
            .map((i: any) => (i.status === 'PENDING' && i.expiresAt && new Date(i.expiresAt) < now ? { ...i, status: 'EXPIRED' } : i));
    }

    /**
     * One page of the invitation list, filtered and searched in the database.
     * Same visibility rules as listByCompany: revoked invitations and accepted invitations whose
     * member was removed are hidden; a PENDING invitation past its expiry counts as EXPIRED.
     */
    static async listByCompanyPaged(
        companyId: string,
        opts: { page: number; limit: number; status?: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED'; search?: string }
    ) {
        const companyObjId = new Types.ObjectId(companyId);
        const now = new Date();
        const page = Math.max(1, Math.floor(opts.page));
        const limit = Math.min(50, Math.max(1, Math.floor(opts.limit)));

        const liveMemberIds = await CompanyMember.find({ companyId: companyObjId }).distinct('userId');
        const visible = {
            $or: [{ status: { $nin: ['ACCEPTED', 'REVOKED'] } }, { status: 'ACCEPTED', acceptedUserId: { $in: liveMemberIds } }],
        };
        const livePending: Record<string, any> = { status: 'PENDING', $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gte: now } }] };
        const byStatus: Record<string, Record<string, unknown>> = {
            PENDING: livePending,
            ACCEPTED: { status: 'ACCEPTED' },
            CANCELLED: { status: 'CANCELLED' },
            EXPIRED: { $or: [{ status: 'EXPIRED' }, { status: 'PENDING', expiresAt: { $lt: now } }] },
        };

        const and: Record<string, unknown>[] = [{ companyId: companyObjId }, visible];
        if (opts.status && byStatus[opts.status]) and.push(byStatus[opts.status]);

        const search = (opts.search || '').trim().slice(0, 100);
        if (search) {
            const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            const [roleIds, designationIds] = await Promise.all([
                CompanyRole.find({ companyId: companyObjId, name: rx }).distinct('_id'),
                Designation.find({ companyId: companyObjId, name: rx }).distinct('_id'),
            ]);
            and.push({ $or: [{ email: rx }, { phoneNumber: rx }, { roleId: { $in: roleIds } }, { designationId: { $in: designationIds } }] });
        }
        const filter = { $and: and };

        const [items, total, pendingCount] = await Promise.all([
            Invitation.find(filter)
                .select('-tokenHash -previousTokenHashes')
                .populate('roleId', 'name')
                .populate('designationId', 'name')
                .populate('invitedByUserId', 'name email')
                .sort({ createdAt: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            Invitation.countDocuments(filter),
            Invitation.countDocuments({ companyId: companyObjId, ...livePending }),
        ]);

        return {
            items: items.map((i: any) => (i.status === 'PENDING' && i.expiresAt && new Date(i.expiresAt) < now ? { ...i, status: 'EXPIRED' } : i)),
            pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            pendingCount,
        };
    }

    // ── ⑥ Resend / Cancel Invitation ──────────────────────────────────────────

    static async resendInvitation(companyId: string, invitationId: string, invitedByUserId: string) {
        if (!Types.ObjectId.isValid(invitationId)) throw AppError.badRequest('Invalid invitation id');
        const invitation = await Invitation.findOne({ _id: invitationId, companyId });
        if (!invitation) throw AppError.notFound('Invitation not found');
        if (invitation.status !== 'PENDING' && invitation.status !== 'EXPIRED') {
            throw AppError.badRequest(`Cannot resend an invitation that is ${invitation.status.toLowerCase()}`);
        }
        if (invitation.email) {
            const existingUser = await User.findOne({ email: invitation.email }).select('_id').lean();
            if (existingUser && (await CompanyMember.exists({ companyId, userId: existingUser._id }))) {
                throw AppError.conflict('This person is already a member of your company');
            }
        }
        if (invitation.status === 'EXPIRED') {
            const otherPending = await Invitation.exists({
                _id: { $ne: invitation._id },
                companyId,
                status: 'PENDING',
                ...(invitation.email ? { email: invitation.email } : { phoneNumber: invitation.phoneNumber }),
            });
            if (otherPending) throw AppError.conflict('A newer pending invitation already exists for this contact');
            invitation.status = 'PENDING';
        }

        // Refresh token & expiration
        const { rawToken, tokenHash } = generateToken();
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + env.INVITATION_EXPIRES_DAYS);

        const prevHashes = invitation.previousTokenHashes || [];
        if (invitation.tokenHash && !prevHashes.includes(invitation.tokenHash)) {
            prevHashes.push(invitation.tokenHash);
        }
        invitation.previousTokenHashes = prevHashes;
        invitation.tokenHash = tokenHash;
        invitation.expiresAt = expiresAt;
        invitation.invitedByUserId = new Types.ObjectId(invitedByUserId);
        await invitation.save();

        const channel = invitation.email ? 'EMAIL' : 'SMS';

        const delivery = await InvitationDelivery.create({
            invitationId: invitation._id,
            channel,
            status: 'QUEUED',
            attemptCount: 0,
        });

        if (channel === 'EMAIL' && invitation.email) {
            const company = await Company.findById(companyId);
            const role = await CompanyRole.findById(invitation.roleId);
            const designation = await Designation.findById(invitation.designationId);

            if (company && role && designation) {
                try {
                    await InvitationDelivery.findByIdAndUpdate(delivery._id, {
                        status: 'SENDING',
                        $inc: { attemptCount: 1 },
                    });

                    const deliveryResult = await EmailService.sendInvitationEmail({
                        to: invitation.email,
                        rawToken,
                        companyName: company.name,
                        roleName: role.name,
                        designationName: designation.name,
                        companyId: String(company._id),
                    });

                    await InvitationDelivery.findByIdAndUpdate(delivery._id, {
                        status: 'SENT',
                        providerMessageId: deliveryResult.messageId,
                        senderEmail: deliveryResult.senderEmail,
                        senderMode: deliveryResult.senderMode,
                        sentAt: new Date(),
                    });
                } catch (emailErr: any) {
                    console.error(`[InvitationService] Resend failed for ${invitation.email}:`, emailErr);

                    if (isEmailProviderQuotaError(emailErr)) {
                        const providerMsg = 'The email service provider (SMTP) has temporarily reached its sending quota. The invitation is saved in the system, but email delivery is throttled by your mail provider. Please check your provider sending limits or try again later.';
                        await InvitationDelivery.findByIdAndUpdate(delivery._id, {
                            status: 'FAILED',
                            failureReason: `EMAIL_PROVIDER_QUOTA_EXCEEDED: ${emailErr?.message || 'Provider quota exceeded'}`,
                            failedAt: new Date(),
                        });
                        throw new AppError(providerMsg, 503, {
                            code: 'EMAIL_PROVIDER_QUOTA_EXCEEDED',
                            providerMessage: emailErr?.message,
                        });
                    }

                    await InvitationDelivery.findByIdAndUpdate(delivery._id, {
                        status: 'FAILED',
                        failureReason: emailErr?.message ?? 'Unknown error',
                        failedAt: new Date(),
                    });
                    throw new AppError(`Failed to deliver invitation email: ${emailErr?.message || 'SMTP delivery failed'}`, 502);
                }
            }
        }

        return { message: 'Invitation resent' };
    }

    static async cancelInvitation(companyId: string, invitationId: string) {
        if (!Types.ObjectId.isValid(invitationId)) throw AppError.badRequest('Invalid invitation id');
        const invitation = await Invitation.findOne({ _id: invitationId, companyId });
        if (!invitation) throw AppError.notFound('Invitation not found');
        if (invitation.status !== 'PENDING') throw AppError.badRequest('Can only cancel pending invitations');

        invitation.status = 'CANCELLED';
        invitation.cancelledAt = new Date();
        await invitation.save();

        return { message: 'Invitation cancelled' };
    }
}
