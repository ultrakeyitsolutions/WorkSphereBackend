/**
 * Leadership reads (ORG 3), shared by the department list, hierarchy, statistics, the lifecycle
 * preview and the leadership endpoints. No dependency on the management services (no cycles).
 *
 * The current leadership is read from DepartmentMembership (organizationalPosition HEAD or
 * ASSISTANT_HEAD, status ACTIVE): there is no second copy of who leads a department.
 *
 * Effective leader: a recorded leader whose company membership is ACTIVE, not a client, and whose
 * account is active. Suspended, removed or deactivated people stay recorded (history, and so the
 * admin sees what needs attention) but are never counted as an effective head: the department is
 * shown as vacant and the assignment as invalid. Nothing here grants anything.
 *
 * Query budget: one aggregation (memberships → company members → users) for any number of
 * departments, so lists and trees do not query per row.
 */
import { Types } from 'mongoose';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { User } from '../users/user.model';
import { DepartmentMembership } from './department-membership.model';
import type { DepartmentLeadershipSummary, LeaderBrief, LeadershipIssue, LeadershipPosition } from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));

export const LEADERSHIP_ISSUE_MESSAGES: Record<LeadershipIssue, string> = {
    MEMBER_SUSPENDED: 'This person is suspended. They are not counted as a leader until reactivated or replaced.',
    MEMBER_INACTIVE: 'This person no longer works in your organization. Replace or remove them.',
    MEMBER_NOT_FOUND: 'This person was removed from your organization. Replace or remove them.',
    ACCOUNT_INACTIVE: 'This person’s account is deactivated. Replace or remove them.',
    NOT_ELIGIBLE: 'Client accounts cannot lead a department. Replace or remove them.',
};

/** Why a person cannot be an effective leader, or null when they can. Pure. */
export function leadershipIssueOf(member: any | null | undefined, user: any | null | undefined): LeadershipIssue | null {
    if (!member) return 'MEMBER_NOT_FOUND';
    if (member.memberType === 'CLIENT') return 'NOT_ELIGIBLE';
    const status = String(member.status ?? 'ACTIVE');
    if (status === 'SUSPENDED') return 'MEMBER_SUSPENDED';
    if (status !== 'ACTIVE') return 'MEMBER_INACTIVE';
    if (!user) return 'MEMBER_NOT_FOUND';
    if (user.isActive === false) return 'ACCOUNT_INACTIVE';
    if (user.status && user.status !== 'ACTIVE') return user.status === 'SUSPENDED' ? 'MEMBER_SUSPENDED' : 'ACCOUNT_INACTIVE';
    if (user.accountStatus && user.accountStatus !== 'ACTIVE') return 'ACCOUNT_INACTIVE';
    return null;
}

/** One recorded leader with the facts needed to show and judge them. */
export interface LeaderRow {
    membershipId: string;
    departmentId: string;
    companyMemberId: string;
    position: LeadershipPosition;
    isPrimary: boolean;
    startDate: Date | null;
    positionAssignedAt: Date | null;
    positionAssignedBy: string | null;
    assignedBy: string | null;
    version: number;
    member: { status: string; memberType: string; designationId: string | null; userId: string | null } | null;
    user: { name: string | null; avatar: string | null; isActive?: boolean; status?: string; accountStatus?: string } | null;
    issue: LeadershipIssue | null;
}

/**
 * Recorded leaders (active HEAD and ASSISTANT_HEAD memberships) of a company, for some
 * departments (`departmentIds`) or all (null). One aggregation.
 */
export async function leaderRows(companyId: string, departmentIds: string[] | null): Promise<LeaderRow[]> {
    if (departmentIds && departmentIds.length === 0) return [];
    const match: Record<string, unknown> = {
        companyId: toOid(companyId), status: 'ACTIVE', organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] },
    };
    if (departmentIds) match.departmentId = { $in: departmentIds.map(toOid) };
    const rows = await DepartmentMembership.aggregate([
        { $match: match },
        { $sort: { departmentId: 1, organizationalPosition: -1, positionAssignedAt: 1, startDate: 1, _id: 1 } },
        {
            $lookup: {
                from: CompanyMember.collection.collectionName,
                let: { mid: '$companyMemberId' },
                pipeline: [
                    { $match: { $expr: { $and: [{ $eq: ['$_id', '$$mid'] }, { $eq: ['$companyId', toOid(companyId)] }] } } },
                    { $project: { status: 1, memberType: 1, designationId: 1, userId: 1 } },
                ],
                as: 'member',
            },
        },
        { $set: { member: { $first: '$member' } } },
        {
            $lookup: {
                from: User.collection.collectionName,
                let: { uid: '$member.userId' },
                pipeline: [
                    { $match: { $expr: { $eq: ['$_id', '$$uid'] } } },
                    { $project: { name: 1, avatar: 1, isActive: 1, status: 1, accountStatus: 1 } },
                ],
                as: 'user',
            },
        },
        { $set: { user: { $first: '$user' } } },
        {
            $project: {
                departmentId: 1, companyMemberId: 1, organizationalPosition: 1, isPrimary: 1, startDate: 1,
                positionAssignedAt: 1, positionAssignedBy: 1, assignedBy: 1, version: 1, member: 1, user: 1,
            },
        },
    ]);
    return rows.map((r: any): LeaderRow => {
        const member = r.member ? {
            status: String(r.member.status ?? 'ACTIVE'), memberType: String(r.member.memberType ?? ''),
            designationId: r.member.designationId ? String(r.member.designationId) : null, userId: r.member.userId ? String(r.member.userId) : null,
        } : null;
        const user = r.user ? { name: r.user.name ?? null, avatar: r.user.avatar ?? null, isActive: r.user.isActive, status: r.user.status, accountStatus: r.user.accountStatus } : null;
        return {
            membershipId: String(r._id), departmentId: String(r.departmentId), companyMemberId: String(r.companyMemberId),
            position: r.organizationalPosition === 'HEAD' ? 'HEAD' : 'ASSISTANT_HEAD', isPrimary: Boolean(r.isPrimary),
            startDate: r.startDate ?? null, positionAssignedAt: r.positionAssignedAt ?? null,
            positionAssignedBy: r.positionAssignedBy ? String(r.positionAssignedBy) : null, assignedBy: r.assignedBy ? String(r.assignedBy) : null,
            version: r.version ?? 0, member, user, issue: leadershipIssueOf(member, user),
        };
    });
}

const brief = (row: LeaderRow): LeaderBrief => ({ companyMemberId: row.companyMemberId, name: row.user?.name ?? null, avatar: row.user?.avatar ?? null, effective: row.issue === null });

export const EMPTY_LEADERSHIP: DepartmentLeadershipSummary = Object.freeze({ head: null, assistantHeadCount: 0, headVacant: true, invalidAssignments: 0 }) as DepartmentLeadershipSummary;

/** Per-department summaries from leader rows. Departments without leaders get the empty summary. Pure. */
export function summarizeLeadership(departmentIds: string[], rows: LeaderRow[]): Map<string, DepartmentLeadershipSummary> {
    const out = new Map<string, DepartmentLeadershipSummary>(departmentIds.map((id) => [id, { ...EMPTY_LEADERSHIP }]));
    for (const row of rows) {
        const summary = out.get(row.departmentId) ?? { ...EMPTY_LEADERSHIP };
        if (row.position === 'HEAD') {
            summary.head = brief(row);
            summary.headVacant = row.issue !== null;
        } else if (row.issue === null) {
            summary.assistantHeadCount += 1;
        }
        if (row.issue !== null) summary.invalidAssignments += 1;
        out.set(row.departmentId, summary);
    }
    return out;
}

/** Leadership summaries for some departments (one aggregation). */
export async function leadershipFor(companyId: string, departmentIds: string[]): Promise<Map<string, DepartmentLeadershipSummary>> {
    if (departmentIds.length === 0) return new Map();
    return summarizeLeadership(departmentIds, await leaderRows(companyId, departmentIds));
}

/** Ids of departments of a company with an effective head (for the vacancy filter and statistics). */
export async function departmentIdsWithEffectiveHead(companyId: string): Promise<Set<string>> {
    const rows = await leaderRows(companyId, null);
    return new Set(rows.filter((r) => r.position === 'HEAD' && r.issue === null).map((r) => r.departmentId));
}
