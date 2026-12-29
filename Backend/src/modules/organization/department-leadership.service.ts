/**
 * Department leadership (ORG 3): department heads and assistant heads.
 *
 * Source of truth: the person's DepartmentMembership in that department
 * (`organizationalPosition` HEAD, ASSISTANT_HEAD or MEMBER). There is no separate leadership
 * collection, so the current leadership can never disagree with the memberships. Every change
 * is recorded in DepartmentHistory (leadership actions, `leadership` details) in the same
 * transaction; previous leaders are read from there.
 *
 * Rules
 *   - One active HEAD per department (unique index active_department_head_unique), any number
 *     of assistant heads up to MAX_ASSISTANT_HEADS. One membership per person and department, so
 *     nobody is HEAD and ASSISTANT_HEAD of the same department at once.
 *   - Only active, non-client company members with an active account can be given a position.
 *     Suspended or removed leaders stay recorded but are not effective (shown as invalid; the
 *     department counts as vacant) until an admin replaces or removes them.
 *   - Assigning someone who is not in the department creates a membership for them in the same
 *     transaction. Their other memberships and primary department are never changed; the new
 *     membership is primary only when the admin asks and the person has no primary department.
 *   - Removing a position returns the person to MEMBER (the membership stays). Ending
 *     memberships and transfers belong to member management (later phases).
 *   - Assigning, replacing and promoting need an ACTIVE department; demoting and removing are
 *     also possible while it is INACTIVE. Nothing is possible on an ARCHIVED department.
 *   - A position grants nothing: no role, permission, module or workspace changes here.
 *
 * Concurrency: every operation runs in DepartmentManagementService.inCompanyTransaction (one per
 * company at a time) and is conditional on the department's `leadershipVersion` the admin saw;
 * a stale value is 409 VERSION_CONFLICT. The unique indexes are the last line of defense.
 */
import { ClientSession, Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { buildSearchRegex } from '../../utils/regex';
import { User } from '../users/user.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Designation } from '../companyadmin/invitations/designation/designation.model';
import { Department } from './department.model';
import { DepartmentMembership } from './department-membership.model';
import { DepartmentHistory } from './department-history.model';
import { DepartmentManagementService, ManagementActor, fail } from './department-management.service';
import { isObjectId } from './department-validation.service';
import { toOption, MAX_PAGE_SIZE } from './department.service';
import { LEADERSHIP_ISSUE_MESSAGES, leaderRows, leadershipIssueOf, LeaderRow } from './department-leadership.queries';
import {
    DEPARTMENT_LEADERSHIP_HISTORY_ACTIONS,
    MAX_ASSISTANT_HEADS,
} from './department.types';
import type {
    DepartmentHistoryAction,
    DepartmentLeadershipResponse,
    EligibilityCode,
    EligibleMemberView,
    LeadershipAssignmentView,
    LeadershipPosition,
    PaginationMeta,
    PreviousLeaderView,
} from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? new Date(String(d)).toISOString() : null);
const POSITION_TITLE: Record<string, string> = { HEAD: 'department head', ASSISTANT_HEAD: 'assistant head', MEMBER: 'member' };
const PREVIOUS_LIMIT = 10;

/** A version condition that also matches documents written before the field existed. */
const versionIs = (field: string, value: number): Record<string, unknown> =>
    value === 0 ? { $or: [{ [field]: 0 }, { [field]: { $exists: false } }, { [field]: null }] } : { [field]: value };

const leadershipConflict = (current: number | null) =>
    fail(409, 'The leadership of this department was changed by someone else. Reload it and try again.', 'VERSION_CONFLICT', { currentVersion: current });

const pagination = (page: number, limit: number, total: number): PaginationMeta => {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return { page, limit, total, totalPages, hasNextPage: page < totalPages };
};

export type ResultingPosition = 'ASSISTANT_HEAD' | 'MEMBER';

export interface AssignLeaderInput {
    companyMemberId: string;
    leadershipVersion: number;
    reason?: string | null;
    /** Only when the person is not in the department and has no primary department. */
    makePrimary?: boolean;
}

export interface ReplaceHeadInput extends AssignLeaderInput {
    /** What the current head becomes. */
    previousHeadPosition: ResultingPosition;
}

export interface ChangePositionInput {
    position: LeadershipPosition | 'MEMBER';
    leadershipVersion: number;
    reason?: string | null;
    /** Promotion to HEAD while a head exists: what the current head becomes. */
    previousHeadPosition?: ResultingPosition;
}

interface Ctx {
    actor: ManagementActor;
    departmentId: string;
    session: ClientSession;
    department: any;
    /** leadershipVersion after this operation (set once). */
    nextVersion: number;
    reason: string | null;
}

export class DepartmentLeadershipService {
    // ── Transaction helpers ────────────────────────────────────────────────────

    private static async run<T>(actor: ManagementActor, departmentId: string, expectedVersion: number, reason: string | null | undefined,
        options: { requireActive: boolean }, work: (ctx: Ctx) => Promise<T>): Promise<T> {
        if (!isObjectId(departmentId)) throw AppError.notFound('Department not found');
        try {
            return await DepartmentManagementService.inCompanyTransaction(actor.companyId, async (session) => {
                const department: any = await Department.findOne({ _id: toOid(departmentId), companyId: toOid(actor.companyId) })
                    .select('name status version leadershipVersion').session(session).lean();
                if (!department) throw AppError.notFound('Department not found');
                if (department.status === 'ARCHIVED') throw fail(400, 'Archived departments have no leadership. Restore the department first.', 'INVALID_STATUS');
                if (options.requireActive && department.status !== 'ACTIVE') {
                    throw fail(400, 'Activate the department before assigning a head or assistant heads.', 'DEPARTMENT_NOT_ACTIVE');
                }
                if ((department.leadershipVersion ?? 0) !== expectedVersion) throw leadershipConflict(department.leadershipVersion ?? 0);
                // Claim the version first: a concurrent change of the same department fails here.
                const claimed = await Department.updateOne(
                    { _id: department._id, companyId: toOid(actor.companyId), ...versionIs('leadershipVersion', expectedVersion) },
                    // ORG 7A: a leadership change is a membership change of the department too.
                    { $inc: { leadershipVersion: 1, membershipVersion: 1 } },
                    { session, timestamps: false }
                );
                if (claimed.matchedCount === 0) {
                    const current: any = await Department.findOne({ _id: department._id }).select('leadershipVersion').session(session).lean();
                    throw leadershipConflict(current?.leadershipVersion ?? null);
                }
                return work({ actor, departmentId, session, department, nextVersion: expectedVersion + 1, reason: reason?.trim() || null });
            });
        } catch (error: any) {
            if (error?.code === 11000) {
                const text = String(error?.message ?? '');
                if (text.includes('active_department_head_unique')) throw fail(409, 'This department already has a head. Reload and use Replace head.', 'HEAD_EXISTS');
                if (text.includes('active_member_department_unique')) throw fail(409, 'This person already belongs to this department. Reload and try again.', 'DUPLICATE_ASSIGNMENT');
                if (text.includes('active_primary_unique')) throw fail(409, 'This person already has a primary department. It was not changed.', 'PRIMARY_EXISTS');
            }
            throw error;
        }
    }

    /** The company member, if they may hold a leadership position (same company, active, not a client, active account). */
    private static async eligibleMember(ctx: Ctx, companyMemberId: string): Promise<any> {
        if (!isObjectId(companyMemberId)) throw fail(404, 'This employee was not found in your organization.', 'MEMBER_NOT_FOUND');
        const member: any = await CompanyMember.findOne({ _id: toOid(companyMemberId), companyId: toOid(ctx.actor.companyId) })
            .select('status memberType userId').session(ctx.session).lean();
        if (!member) throw fail(404, 'This employee was not found in your organization.', 'MEMBER_NOT_FOUND');
        const user: any = member.userId ? await User.findById(member.userId).select('isActive status accountStatus').session(ctx.session).lean() : null;
        const issue = leadershipIssueOf(member, user);
        if (issue) {
            const message = issue === 'NOT_ELIGIBLE' ? 'Client accounts cannot lead a department.'
                : issue === 'MEMBER_SUSPENDED' ? 'Suspended employees cannot be given a leadership position.'
                    : 'Only active employees can be given a leadership position.';
            throw fail(400, message, 'MEMBER_NOT_ELIGIBLE', { eligibility: issue });
        }
        return member;
    }

    private static membershipOf(ctx: Ctx, companyMemberId: unknown) {
        return DepartmentMembership.findOne({
            companyId: toOid(ctx.actor.companyId), departmentId: toOid(ctx.departmentId), companyMemberId: toOid(companyMemberId), status: 'ACTIVE',
        }).session(ctx.session).lean() as Promise<any | null>;
    }

    private static currentHead(ctx: Ctx) {
        return DepartmentMembership.findOne({
            companyId: toOid(ctx.actor.companyId), departmentId: toOid(ctx.departmentId), status: 'ACTIVE', organizationalPosition: 'HEAD',
        }).session(ctx.session).lean() as Promise<any | null>;
    }

    private static async assertAssistantRoom(ctx: Ctx, adding: number) {
        const count = await DepartmentMembership.countDocuments({
            companyId: toOid(ctx.actor.companyId), departmentId: toOid(ctx.departmentId), status: 'ACTIVE', organizationalPosition: 'ASSISTANT_HEAD',
        }).session(ctx.session);
        if (count + adding > MAX_ASSISTANT_HEADS) {
            throw fail(409, `A department can have at most ${MAX_ASSISTANT_HEADS} assistant heads.`, 'ASSISTANT_LIMIT', { max: MAX_ASSISTANT_HEADS });
        }
    }

    /** Sets the position of an active membership (conditional on its version), returns what it was. */
    private static async setPosition(ctx: Ctx, membership: any, to: string): Promise<{ from: string; heldSince: Date | null }> {
        const now = new Date();
        const result = await DepartmentMembership.updateOne(
            { _id: membership._id, companyId: toOid(ctx.actor.companyId), status: 'ACTIVE', ...versionIs('version', membership.version ?? 0) },
            {
                $set: { organizationalPosition: to, positionAssignedAt: now, positionAssignedBy: toOid(ctx.actor.userId), positionReason: ctx.reason, updatedBy: toOid(ctx.actor.userId) },
                $inc: { version: 1 },
            },
            { session: ctx.session, runValidators: true }
        );
        if (result.matchedCount === 0) throw leadershipConflict(null);
        return { from: String(membership.organizationalPosition), heldSince: membership.positionAssignedAt ?? membership.startDate ?? null };
    }

    /** A new membership holding `position` (never primary unless asked and possible). */
    private static async createMembership(ctx: Ctx, companyMemberId: unknown, position: string, makePrimary: boolean): Promise<any> {
        const base = { companyId: toOid(ctx.actor.companyId), companyMemberId: toOid(companyMemberId), status: 'ACTIVE' as const };
        if (makePrimary && await DepartmentMembership.exists({ ...base, isPrimary: true }).session(ctx.session)) {
            throw fail(409, 'This person already has a primary department. It is never changed here.', 'PRIMARY_EXISTS');
        }
        // ORG 7B: a suspended membership in this department is reactivated in membership management, never duplicated.
        if (await DepartmentMembership.exists({ companyId: base.companyId, companyMemberId: base.companyMemberId, departmentId: toOid(ctx.departmentId), status: 'SUSPENDED' }).session(ctx.session)) {
            throw fail(409, 'This person’s membership in this department is suspended. Reactivate it first; leadership is never restored automatically.', 'MEMBERSHIP_SUSPENDED');
        }
        const now = new Date();
        const [created] = await DepartmentMembership.create([{
            ...base, departmentId: toOid(ctx.departmentId), organizationalPosition: position, isPrimary: makePrimary,
            assignmentKind: 'PERMANENT', startDate: now, assignedBy: toOid(ctx.actor.userId), updatedBy: toOid(ctx.actor.userId),
            positionAssignedAt: now, positionAssignedBy: toOid(ctx.actor.userId), positionReason: ctx.reason,
        }], { session: ctx.session });
        return created;
    }

    private static async record(ctx: Ctx, action: DepartmentHistoryAction, entry: {
        companyMemberId: unknown; membershipId: unknown; from: string | null; to: string | null; heldSince: Date | null; membershipCreated?: boolean; related?: unknown;
    }) {
        await DepartmentManagementService.record(ctx.session, {
            companyId: ctx.actor.companyId, departmentId: ctx.departmentId, actorId: ctx.actor.userId, action,
            changes: [{ field: 'organizationalPosition', from: entry.from, to: entry.to }],
            reason: ctx.reason, version: ctx.department.version ?? 0,
            leadership: {
                companyMemberId: toOid(entry.companyMemberId), membershipId: toOid(entry.membershipId),
                fromPosition: entry.from, toPosition: entry.to, heldSince: entry.heldSince,
                membershipCreated: Boolean(entry.membershipCreated), relatedCompanyMemberId: entry.related ? toOid(entry.related) : null,
                leadershipVersion: ctx.nextVersion,
            },
        });
    }

    /** Gives `companyMemberId` a position in the department (existing membership or a new one). */
    private static async place(ctx: Ctx, member: any, existing: any | null, position: LeadershipPosition, makePrimary: boolean, action: DepartmentHistoryAction | null, related?: unknown) {
        if (existing) {
            const { from, heldSince } = await this.setPosition(ctx, existing, position);
            const resolved = action ?? (from === 'MEMBER' ? 'LEADER_ASSIGNED' : 'LEADER_POSITION_CHANGED');
            await this.record(ctx, resolved, { companyMemberId: member._id, membershipId: existing._id, from, to: position, heldSince, related });
        } else {
            const created = await this.createMembership(ctx, member._id, position, makePrimary);
            await this.record(ctx, action ?? 'LEADER_ASSIGNED', { companyMemberId: member._id, membershipId: created._id, from: null, to: position, heldSince: null, membershipCreated: true, related });
        }
    }

    // ── Operations ─────────────────────────────────────────────────────────────

    /** Assign a head to a department without one (an assistant head of it is promoted). */
    static async assignHead(actor: ManagementActor, departmentId: string, input: AssignLeaderInput) {
        return this.run(actor, departmentId, input.leadershipVersion, input.reason, { requireActive: true }, async (ctx) => {
            const member = await this.eligibleMember(ctx, input.companyMemberId);
            const head = await this.currentHead(ctx);
            if (head) {
                throw String(head.companyMemberId) === String(member._id)
                    ? fail(409, 'This person is already the head of this department.', 'ALREADY_HEAD')
                    : fail(409, 'This department already has a head. Use Replace head instead.', 'HEAD_EXISTS');
            }
            const existing = await this.membershipOf(ctx, member._id);
            await this.place(ctx, member, existing, 'HEAD', Boolean(input.makePrimary) && !existing, null);
            return { affectedMemberIds: [String(member._id)], membershipCreated: !existing };
        });
    }

    /** Add an assistant head (an existing member is promoted; the head must be demoted instead). */
    static async addAssistant(actor: ManagementActor, departmentId: string, input: AssignLeaderInput) {
        return this.run(actor, departmentId, input.leadershipVersion, input.reason, { requireActive: true }, async (ctx) => {
            const member = await this.eligibleMember(ctx, input.companyMemberId);
            const existing = await this.membershipOf(ctx, member._id);
            if (existing?.organizationalPosition === 'HEAD') throw fail(409, 'This person is the department head. Use Change to assistant head instead.', 'ALREADY_HEAD');
            if (existing?.organizationalPosition === 'ASSISTANT_HEAD') throw fail(409, 'This person is already an assistant head of this department.', 'ALREADY_ASSISTANT_HEAD');
            await this.assertAssistantRoom(ctx, 1);
            await this.place(ctx, member, existing, 'ASSISTANT_HEAD', Boolean(input.makePrimary) && !existing, null);
            return { affectedMemberIds: [String(member._id)], membershipCreated: !existing };
        });
    }

    /** Replace the current head with someone else; the previous head becomes assistant head or member. */
    static async replaceHead(actor: ManagementActor, departmentId: string, input: ReplaceHeadInput) {
        return this.run(actor, departmentId, input.leadershipVersion, input.reason, { requireActive: true }, async (ctx) => {
            const head = await this.currentHead(ctx);
            if (!head) throw fail(409, 'This department has no head. Use Assign head instead.', 'NO_HEAD');
            if (String(head.companyMemberId) === String(input.companyMemberId)) throw fail(409, 'This person is already the head of this department.', 'ALREADY_HEAD');
            const member = await this.eligibleMember(ctx, input.companyMemberId);
            const existing = await this.membershipOf(ctx, member._id);
            if (input.previousHeadPosition === 'ASSISTANT_HEAD') {
                // The new head leaves the assistant positions if they held one.
                await this.assertAssistantRoom(ctx, existing?.organizationalPosition === 'ASSISTANT_HEAD' ? 0 : 1);
            }
            // The current head first: the unique head index never sees two heads.
            const previous = await this.setPosition(ctx, head, input.previousHeadPosition);
            await this.record(ctx, 'HEAD_REPLACED', { companyMemberId: head.companyMemberId, membershipId: head._id, from: previous.from, to: input.previousHeadPosition, heldSince: previous.heldSince, related: member._id });
            await this.place(ctx, member, existing, 'HEAD', Boolean(input.makePrimary) && !existing, 'HEAD_REPLACED', head.companyMemberId);
            return { affectedMemberIds: [String(head.companyMemberId), String(member._id)], membershipCreated: !existing };
        });
    }

    /**
     * Change the position of a membership: promote to HEAD (with `previousHeadPosition` when a
     * head exists), make assistant head, or return to MEMBER (= remove leadership).
     */
    static async changePosition(actor: ManagementActor, departmentId: string, assignmentId: string, input: ChangePositionInput) {
        const to = input.position;
        return this.run(actor, departmentId, input.leadershipVersion, input.reason, { requireActive: to !== 'MEMBER' }, async (ctx) => {
            if (!isObjectId(assignmentId)) throw fail(404, 'This leadership assignment was not found.', 'ASSIGNMENT_NOT_FOUND');
            const membership: any = await DepartmentMembership.findOne({
                _id: toOid(assignmentId), companyId: toOid(actor.companyId), departmentId: toOid(departmentId), status: 'ACTIVE',
            }).session(ctx.session).lean();
            if (!membership) throw fail(404, 'This leadership assignment was not found. It may have been ended.', 'ASSIGNMENT_NOT_FOUND');
            const from = String(membership.organizationalPosition);
            if (from === to) throw fail(409, `This person is already ${to === 'MEMBER' ? 'a regular member' : `the ${POSITION_TITLE[to]}`} here.`, 'SAME_POSITION');
            const affected = [String(membership.companyMemberId)];

            if (to === 'MEMBER') {
                const { heldSince } = await this.setPosition(ctx, membership, 'MEMBER');
                await this.record(ctx, 'LEADER_REMOVED', { companyMemberId: membership.companyMemberId, membershipId: membership._id, from, to, heldSince });
                return { affectedMemberIds: affected, membershipCreated: false };
            }
            const member = await this.eligibleMember(ctx, String(membership.companyMemberId));
            if (to === 'ASSISTANT_HEAD') {
                if (from !== 'HEAD') await this.assertAssistantRoom(ctx, 1);
                await this.place(ctx, member, membership, 'ASSISTANT_HEAD', false, null);
                return { affectedMemberIds: affected, membershipCreated: false };
            }
            // to HEAD
            const head = await this.currentHead(ctx);
            if (head) {
                if (!input.previousHeadPosition) {
                    throw fail(409, 'This department already has a head. Choose what the current head becomes.', 'HEAD_EXISTS', { currentHeadMemberId: String(head.companyMemberId) });
                }
                if (input.previousHeadPosition === 'ASSISTANT_HEAD') await this.assertAssistantRoom(ctx, from === 'ASSISTANT_HEAD' ? 0 : 1);
                const previous = await this.setPosition(ctx, head, input.previousHeadPosition);
                await this.record(ctx, 'HEAD_REPLACED', { companyMemberId: head.companyMemberId, membershipId: head._id, from: previous.from, to: input.previousHeadPosition, heldSince: previous.heldSince, related: member._id });
                await this.place(ctx, member, membership, 'HEAD', false, 'HEAD_REPLACED', head.companyMemberId);
                return { affectedMemberIds: [String(head.companyMemberId), ...affected], membershipCreated: false };
            }
            await this.place(ctx, member, membership, 'HEAD', false, null);
            return { affectedMemberIds: affected, membershipCreated: false };
        });
    }

    /** Remove a head or assistant head position: the person stays in the department as a member. */
    static async remove(actor: ManagementActor, departmentId: string, assignmentId: string, input: { leadershipVersion: number; reason?: string | null }) {
        return this.run(actor, departmentId, input.leadershipVersion, input.reason, { requireActive: false }, async (ctx) => {
            if (!isObjectId(assignmentId)) throw fail(404, 'This leadership assignment was not found.', 'ASSIGNMENT_NOT_FOUND');
            const membership: any = await DepartmentMembership.findOne({
                _id: toOid(assignmentId), companyId: toOid(actor.companyId), departmentId: toOid(departmentId), status: 'ACTIVE',
                organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] },
            }).session(ctx.session).lean();
            if (!membership) throw fail(404, 'This leadership assignment was not found. It may have been removed already.', 'ASSIGNMENT_NOT_FOUND');
            const { from, heldSince } = await this.setPosition(ctx, membership, 'MEMBER');
            await this.record(ctx, 'LEADER_REMOVED', { companyMemberId: membership.companyMemberId, membershipId: membership._id, from, to: 'MEMBER', heldSince });
            return { affectedMemberIds: [String(membership.companyMemberId)], membershipCreated: false };
        });
    }

    // ── Reads ──────────────────────────────────────────────────────────────────

    /** Current leadership, vacancy, recent previous leaders and allowed actions. Fixed number of queries. */
    static async view(companyId: string, departmentId: string): Promise<DepartmentLeadershipResponse | null> {
        if (!isObjectId(departmentId)) return null;
        const department: any = await Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) })
            .select('name code status parentDepartmentId version leadershipVersion').lean();
        if (!department) return null;
        const [rows, previousRows] = await Promise.all([
            leaderRows(companyId, [departmentId]),
            DepartmentHistory.find({
                companyId: toOid(companyId), departmentId: toOid(departmentId),
                action: { $in: [...DEPARTMENT_LEADERSHIP_HISTORY_ACTIONS] },
                'leadership.fromPosition': { $in: ['HEAD', 'ASSISTANT_HEAD'] },
                // A promotion from assistant to head is not the end of a leadership tenure.
                $nor: [{ 'leadership.fromPosition': 'ASSISTANT_HEAD', 'leadership.toPosition': 'HEAD' }],
            }).sort({ createdAt: -1, _id: -1 }).limit(PREVIOUS_LIMIT).lean(),
        ]);

        // Names: designations of current leaders; users of assigners, previous leaders and the admins who ended them.
        const designationIds = [...new Set(rows.map((r) => r.member?.designationId).filter(Boolean))] as string[];
        const previousMemberIds = [...new Set(previousRows.map((r: any) => String(r.leadership?.companyMemberId)).filter((id) => isObjectId(id)))];
        const [designations, previousMembers] = await Promise.all([
            designationIds.length ? Designation.find({ _id: { $in: designationIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean() : Promise.resolve([]),
            previousMemberIds.length ? CompanyMember.find({ _id: { $in: previousMemberIds.map(toOid) }, companyId: toOid(companyId) }).select('userId').lean() : Promise.resolve([]),
        ]);
        const designationName = new Map((designations as any[]).map((d) => [String(d._id), d.name ?? null]));
        const userOfMember = new Map((previousMembers as any[]).map((m) => [String(m._id), String(m.userId)]));
        const userIds = [...new Set([
            ...rows.map((r) => r.positionAssignedBy ?? r.assignedBy),
            ...previousRows.map((r: any) => (r.actorId ? String(r.actorId) : null)),
            ...userOfMember.values(),
        ].filter((id): id is string => Boolean(id) && isObjectId(id)))];
        const users = userIds.length ? await User.find({ _id: { $in: userIds.map(toOid) } }).select('name avatar').lean() : [];
        const userById = new Map((users as any[]).map((u) => [String(u._id), u]));

        const toView = (row: LeaderRow): LeadershipAssignmentView => {
            const assignerId = row.positionAssignedBy ?? row.assignedBy;
            return {
                assignmentId: row.membershipId, companyMemberId: row.companyMemberId,
                name: row.user?.name ?? null, avatar: row.user?.avatar ?? null,
                designation: row.member?.designationId ? designationName.get(row.member.designationId) ?? null : null,
                position: row.position,
                assignedAt: iso(row.positionAssignedAt ?? row.startDate),
                assignedBy: { id: assignerId, name: assignerId ? userById.get(assignerId)?.name ?? null : null },
                membershipStartDate: iso(row.startDate), isPrimary: row.isPrimary,
                status: row.issue ? 'INVALID' : 'ACTIVE', issue: row.issue, issueMessage: row.issue ? LEADERSHIP_ISSUE_MESSAGES[row.issue] : null,
                version: row.version,
            };
        };
        const headRow = rows.find((r) => r.position === 'HEAD') ?? null;
        const assistants = rows.filter((r) => r.position === 'ASSISTANT_HEAD');
        const previousHeads: PreviousLeaderView[] = previousRows.map((r: any) => {
            const user = userById.get(userOfMember.get(String(r.leadership.companyMemberId)) ?? '');
            return {
                companyMemberId: String(r.leadership.companyMemberId), name: user?.name ?? null, avatar: user?.avatar ?? null,
                position: r.leadership.fromPosition === 'HEAD' ? 'HEAD' : 'ASSISTANT_HEAD',
                since: iso(r.leadership.heldSince), until: iso(r.createdAt),
                endedBy: { id: r.actorId ? String(r.actorId) : null, name: r.actorId ? userById.get(String(r.actorId))?.name ?? null : null },
                reason: r.reason ?? null,
            };
        });
        const active = department.status === 'ACTIVE';
        const headVacant = !headRow || headRow.issue !== null;
        return {
            department: { ...toOption(department), version: department.version ?? 0 },
            leadershipVersion: department.leadershipVersion ?? 0,
            head: headRow ? toView(headRow) : null,
            assistantHeads: assistants.map(toView),
            vacancy: { headVacant, reason: !headRow ? 'NO_HEAD' : headRow.issue ? 'HEAD_NOT_EFFECTIVE' : null, invalidAssignments: rows.filter((r) => r.issue).length },
            previousHeads,
            maxAssistantHeads: MAX_ASSISTANT_HEADS,
            actions: {
                canAssignHead: active && !headRow,
                canAddAssistant: active && assistants.length < MAX_ASSISTANT_HEADS,
                canReplaceHead: active && Boolean(headRow),
                canChangePositions: active,
                canRemove: department.status !== 'ARCHIVED' && rows.length > 0,
            },
        };
    }

    /**
     * Employees an admin may pick for a position, searched by name on the server and paginated,
     * with the reason when someone is unavailable. Clients, people who left and deleted accounts
     * are not listed. Shows name, avatar, designation, primary department and positions only.
     * 1 aggregation + 3 queries for the page.
     */
    static async eligibleMembers(companyId: string, departmentId: string, query: { search?: string; page?: number; limit?: number; position?: LeadershipPosition }): Promise<{ items: EligibleMemberView[]; pagination: PaginationMeta; departmentStatus: string } | null> {
        if (!isObjectId(departmentId)) return null;
        const department: any = await Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) }).select('status').lean();
        if (!department) return null;
        const purpose: LeadershipPosition = query.position === 'ASSISTANT_HEAD' ? 'ASSISTANT_HEAD' : 'HEAD';
        const limit = Math.min(Math.max(Math.trunc(query.limit || 20), 1), MAX_PAGE_SIZE);
        const page = Math.max(Math.trunc(query.page || 1), 1);
        const search = (query.search ?? '').trim();
        const userMatch: Record<string, unknown> = { accountStatus: { $ne: 'DELETED' } };
        if (search) userMatch.name = buildSearchRegex(search);

        const [result] = await CompanyMember.aggregate([
            { $match: { companyId: toOid(companyId), memberType: { $ne: 'CLIENT' }, status: { $in: ['ACTIVE', 'SUSPENDED'] } } },
            {
                $lookup: {
                    from: User.collection.collectionName,
                    let: { uid: '$userId' },
                    pipeline: [
                        { $match: { $expr: { $eq: ['$_id', '$$uid'] } } },
                        { $match: userMatch },
                        { $project: { name: 1, avatar: 1, isActive: 1, status: 1, accountStatus: 1 } },
                    ],
                    as: 'user',
                },
            },
            { $unwind: '$user' },
            { $sort: { 'user.name': 1, _id: 1 } },
            {
                $facet: {
                    items: [{ $skip: (page - 1) * limit }, { $limit: limit }, { $project: { status: 1, memberType: 1, designationId: 1, userId: 1, user: 1 } }],
                    total: [{ $count: 'n' }],
                },
            },
        ]).collation({ locale: 'en', strength: 2 });
        const members: any[] = result?.items ?? [];
        const total: number = result?.total?.[0]?.n ?? 0;

        const memberIds = members.map((m) => m._id);
        const designationIds = [...new Set(members.map((m) => m.designationId && String(m.designationId)).filter(Boolean))];
        const [designations, memberships] = await Promise.all([
            designationIds.length ? Designation.find({ _id: { $in: designationIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean() : Promise.resolve([]),
            memberIds.length ? DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: { $in: memberIds }, status: 'ACTIVE' })
                .select('departmentId companyMemberId organizationalPosition isPrimary').lean() : Promise.resolve([]),
        ]);
        const departmentIds = [...new Set((memberships as any[]).map((m) => String(m.departmentId)))];
        const departments = departmentIds.length
            ? await Department.find({ _id: { $in: departmentIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean()
            : [];
        const designationName = new Map((designations as any[]).map((d) => [String(d._id), d.name ?? null]));
        const departmentName = new Map((departments as any[]).map((d) => [String(d._id), d.name]));
        const membershipsOf = new Map<string, any[]>();
        for (const m of memberships as any[]) (membershipsOf.get(String(m.companyMemberId)) ?? membershipsOf.set(String(m.companyMemberId), []).get(String(m.companyMemberId))!).push(m);

        const departmentActive = department.status === 'ACTIVE';
        const items = members.map((m): EligibleMemberView => {
            const own = membershipsOf.get(String(m._id)) ?? [];
            const here = own.find((x) => String(x.departmentId) === departmentId) ?? null;
            const primary = own.find((x) => x.isPrimary) ?? null;
            const primaryDepartment = primary && departmentName.has(String(primary.departmentId))
                ? { id: String(primary.departmentId), name: departmentName.get(String(primary.departmentId))! } : null;
            const issue = leadershipIssueOf(m, m.user);
            const positionHere = here ? String(here.organizationalPosition) : null;

            let eligibility: EligibilityCode = 'ELIGIBLE';
            let message: string;
            if (!departmentActive) { eligibility = 'DEPARTMENT_NOT_ACTIVE'; message = 'Activate the department before assigning leaders.'; }
            else if (issue === 'MEMBER_SUSPENDED') { eligibility = 'MEMBER_SUSPENDED'; message = 'Suspended employees cannot be given a leadership position.'; }
            else if (issue) { eligibility = issue === 'ACCOUNT_INACTIVE' ? 'ACCOUNT_INACTIVE' : 'MEMBER_INACTIVE'; message = 'This account is not active.'; }
            else if (positionHere === 'HEAD') { eligibility = 'ALREADY_HEAD'; message = 'Already the head of this department.'; }
            else if (positionHere === 'ASSISTANT_HEAD' && purpose === 'ASSISTANT_HEAD') { eligibility = 'ALREADY_ASSISTANT_HEAD'; message = 'Already an assistant head of this department.'; }
            else if (positionHere === 'ASSISTANT_HEAD') message = 'Assistant head here. Will become the department head.';
            else if (positionHere) message = 'Member of this department.';
            else message = primaryDepartment
                ? `Not in this department yet: a membership will be created. Their primary department stays ${primaryDepartment.name}.`
                : 'Not in this department yet: a membership will be created.';

            return {
                companyMemberId: String(m._id),
                name: m.user?.name ?? null,
                avatar: m.user?.avatar ?? null,
                designation: m.designationId ? designationName.get(String(m.designationId)) ?? null : null,
                primaryDepartment,
                positionHere,
                leadershipElsewhere: own
                    .filter((x) => String(x.departmentId) !== departmentId && (x.organizationalPosition === 'HEAD' || x.organizationalPosition === 'ASSISTANT_HEAD') && departmentName.has(String(x.departmentId)))
                    .map((x) => ({ departmentId: String(x.departmentId), departmentName: departmentName.get(String(x.departmentId))!, position: x.organizationalPosition as LeadershipPosition })),
                eligible: eligibility === 'ELIGIBLE',
                eligibility,
                message,
                willCreateMembership: eligibility === 'ELIGIBLE' && !here,
                canBecomePrimary: eligibility === 'ELIGIBLE' && !here && !primary,
            };
        });
        return { items, pagination: pagination(page, limit, total), departmentStatus: department.status };
    }

    /** The leadership timeline of a department (leadership history records only). */
    static history(companyId: string, departmentId: string, query: { page?: number; limit?: number }) {
        return DepartmentManagementService.history(companyId, departmentId, query, { actions: DEPARTMENT_LEADERSHIP_HISTORY_ACTIONS });
    }
}

export default DepartmentLeadershipService;
