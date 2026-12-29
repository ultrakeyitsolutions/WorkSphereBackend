/**
 * Team organization (ORG 4): teams inside departments, team lead, operators, members and
 * reporting lines, for Company Admins (authorized by the controller through the centralized
 * engine; this service trusts its caller and only checks data rules).
 *
 * Sources of truth (no second copy of team membership):
 *   Team.leadId       the one primary lead; Team.managerIds keeps its legacy rule (the lead is
 *                     listed), so the existing lead behaviour is unchanged
 *   Team.memberIds    everyone else in the team (operators and members)
 *   TeamMembership    position, assignment date and author, reporting person, end (history)
 *   TeamHistory       one record per change, in the same transaction
 *
 * Rules:
 *   - Writes run in DepartmentManagementService.inCompanyTransaction (serialized per company).
 *   - Details and lifecycle carry Team.version; people changes carry Team.leadershipVersion
 *     (bulk additions do not need it: they cannot conflict, duplicates are refused per person).
 *   - Nothing here changes department memberships, primary departments, employment, projects,
 *     roles, permissions or module access. A new lead is added to Team.managerIds as every
 *     legacy path does, and removed again only if this service added them.
 *   - Suspended, removed or deactivated people are never assigned and never count as a lead.
 *   - Reporting: a TEAM_MEMBER may report to an operator of the same team; otherwise to the
 *     team lead (stored as null). Operators and the lead report up the default chain
 *     (lead → department head). So reporting can never be circular or cross teams/companies.
 */
import { ClientSession } from 'mongoose';
import { logger } from '../../../config/logger';
import { AppError } from '../../../utils/AppError';
import { buildSearchRegex } from '../../../utils/regex';
import { Team } from '../team.model';
import { TeamService } from '../team.service';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { User } from '../../users/user.model';
import { Project } from '../../companyadmin/projects/project.model';
import { Department } from '../../organization/department.model';
import { DepartmentMembership } from '../../organization/department-membership.model';
import { DepartmentManagementService, descendantsOf, fail } from '../../organization/department-management.service';
import { isObjectId } from '../../organization/department-validation.service';
import { isOrganizationFoundationEnabled } from '../../organization/organization-rollout';
import { emitDepartmentsUpdated } from '../../organization/department-events';
import type { PaginationMeta } from '../../organization/department.types';
import { TeamMembership, type TeamPosition } from './team-membership.model';
import { TeamHistory } from './team-history.model';
import {
    designationNames, iso, peopleOf, Person, personRef, positionOfUser, positionView, statusOfTeam, structureOf, summarize,
    teamActions, toOid, userNames,
} from './team-organization.queries';
import type {
    BulkAssignResponse, BulkPreviewEntry, BulkPreviewResponse, EligibleTeamMemberView, MyTeamEntry, PreviousTeamLeadView,
    TeamDependenciesView, TeamEligibility, TeamHistoryAction, TeamHistoryEntryView, TeamOrgDetail, TeamOrgListResponse,
    TeamOrgSummary, TeamPositionsResponse, TeamPositionView, TeamReportingResponse, TeamResultingPosition, TeamStatsView, TeamStatus,
} from './team-organization.types';
import { emitTeamsUpdated } from './team-organization.events';

export interface TeamOrgActor { companyId: string; userId: string }
/** ORG 6A: people and projects of a new team, created with it in one transaction (all or nothing). */
export interface TeamCreatePeople {
    leadCompanyMemberId?: string | null;
    operatorCompanyMemberIds?: string[];
    memberCompanyMemberIds?: string[];
    projectIds?: string[];
}
export interface TeamInput {
    name?: string;
    code?: string | null;
    description?: string | null;
    departmentId?: string | null;
    /** ORG 6A: optional sub-department of `departmentId`; when given it owns the team. */
    subDepartmentId?: string | null;
    color?: string | null;
    icon?: string | null;
    sortOrder?: number;
    status?: 'ACTIVE' | 'INACTIVE';
}

const MAX_PAGE = 100;
const MAX_BULK = 100;
const PREVIEW = 20;
const LIVE = { isArchived: { $ne: true } };

const pageOf = (page?: number, limit?: number, fallback = 20) => {
    const l = Math.min(Math.max(Math.trunc(limit || fallback), 1), MAX_PAGE);
    const p = Math.max(Math.trunc(page || 1), 1);
    return { page: p, limit: l, skip: (p - 1) * l };
};
const pagination = (page: number, limit: number, total: number): PaginationMeta => {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return { page, limit, total, totalPages, hasNextPage: page < totalPages };
};
/** Matches a counter that legacy documents may not have yet (missing = 0). */
const counterIs = (field: string, value: number) => (value === 0 ? { $or: [{ [field]: 0 }, { [field]: { $exists: false } }, { [field]: null }] } : { [field]: value });
const versionConflict = (current: number) => fail(409, 'This team was changed by someone else. Reload it and try again.', 'VERSION_CONFLICT', { currentVersion: current });
const peopleConflict = (current: number) => fail(409, "This team's lead, operators or members were changed by someone else. Reload and try again.", 'VERSION_CONFLICT', { currentVersion: current });
const normalizeCode = (code: string | null | undefined) => (code ? code.trim().toUpperCase() : null);
const POSITION_TITLE: Record<TeamPosition, string> = { TEAM_LEAD: 'team lead', TEAM_OPERATOR: 'team operator', TEAM_MEMBER: 'team member' };
const historyValue = (v: unknown) => (v === undefined || v === null || v === '' ? null : v instanceof Date ? v.toISOString() : typeof v === 'number' ? v : String(v));

/** Why a person cannot take a position (null: they can). */
function issueEligibility(person: Person | undefined): { code: TeamEligibility; message: string } | null {
    if (!person) return { code: 'MEMBER_INACTIVE', message: 'This person is not an active employee of your organization.' };
    if (person.memberType === 'CLIENT') return { code: 'MEMBER_INACTIVE', message: 'Client accounts cannot join teams here.' };
    if (person.issue === 'MEMBER_SUSPENDED') return { code: 'MEMBER_SUSPENDED', message: 'Suspended employees cannot be assigned.' };
    if (person.issue === 'ACCOUNT_INACTIVE') return { code: 'ACCOUNT_INACTIVE', message: 'This account is not active.' };
    if (person.issue) return { code: 'MEMBER_INACTIVE', message: 'This person no longer works in your organization.' };
    return null;
}

/**
 * ORG 7D: secondary MEMBER memberships in a department for people who have none there (ACTIVE or
 * SUSPENDED: a suspended membership is reactivated explicitly, never duplicated). History and the
 * department's membershipVersion are written in the same transaction.
 */
async function addSecondaryMemberships(session: ClientSession, actor: TeamOrgActor, departmentId: string, companyMemberIds: string[], reason: string | null): Promise<number> {
    const company = toOid(actor.companyId);
    const dept: any = await Department.findOne({ _id: toOid(departmentId), companyId: company }).select('status').session(session).lean();
    if (!dept || dept.status !== 'ACTIVE') throw fail(400, 'The team’s department is not active: no membership can be added.', 'DEPARTMENT_NOT_ACTIVE');
    const existing = new Set((await DepartmentMembership.find({ companyId: company, departmentId: toOid(departmentId), status: { $in: ['ACTIVE', 'SUSPENDED'] }, companyMemberId: { $in: companyMemberIds.map(toOid) } }).select('companyMemberId').session(session).lean() as any[]).map((m) => String(m.companyMemberId)));
    const now = new Date();
    const docs = companyMemberIds.filter((id) => !existing.has(id)).map((id) => ({
        companyId: company, departmentId: toOid(departmentId), companyMemberId: toOid(id), organizationalPosition: 'MEMBER' as const, isPrimary: false, status: 'ACTIVE' as const,
        assignmentKind: 'PERMANENT' as const, startDate: now, assignedBy: toOid(actor.userId), updatedBy: toOid(actor.userId), positionAssignedAt: now, positionAssignedBy: toOid(actor.userId),
        changeReason: reason ?? 'Added with a team assignment',
    }));
    if (!docs.length) return 0;
    const created = await DepartmentMembership.create(docs, { session, ordered: true });
    const { MembershipEvent } = await import('../../organization/memberships/membership-event.model.js');
    const { bumpMembershipVersions } = await import('../../organization/memberships/membership-version.js');
    const operationId = `team-assign:${now.getTime()}`;
    await MembershipEvent.create(created.map((m: any) => ({
        companyId: company, companyMemberId: m.companyMemberId, departmentId: m.departmentId, membershipId: m._id, action: 'SECONDARY_ADDED',
        before: null, after: { status: 'ACTIVE', isPrimary: false, position: 'MEMBER' }, actorId: toOid(actor.userId), reason: reason ?? 'Added with a team assignment', operationId, permissionImpact: null,
    })), { session, ordered: true });
    await bumpMembershipVersions(session, actor.companyId, [departmentId]);
    return docs.length;
}

export class TeamOrganizationService {
    // ── Transactions and helpers ───────────────────────────────────────────────

    private static async run<T>(companyId: string, work: (session: ClientSession) => Promise<T>): Promise<T> {
        try {
            return await DepartmentManagementService.inCompanyTransaction(companyId, work);
        } catch (error: any) {
            if (error?.code === 11000) {
                const text = String(error?.message ?? '');
                if (/companyId_1_name_1/.test(text)) throw fail(409, 'A team with this name already exists in your organization', 'NAME_TAKEN');
                if (/active_team_lead_unique/.test(text)) throw fail(409, 'This team already has a lead. Reload and try again.', 'LEAD_EXISTS');
                if (/active_team_position_unique/.test(text)) throw fail(409, 'This person already has a position in this team.', 'ALREADY_IN_TEAM');
            }
            throw error;
        }
    }

    private static async load(companyId: string, teamId: string, session?: ClientSession): Promise<any> {
        if (!isObjectId(teamId)) throw AppError.notFound('Team not found');
        const query = Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) });
        if (session) query.session(session);
        const team = await query.lean();
        if (!team) throw AppError.notFound('Team not found');
        return team;
    }

    /** Conditional write on Team.version; 409 when someone else changed the team first. */
    private static async writeTeam(team: any, expected: number, set: Record<string, unknown>, actorId: string, session: ClientSession, unset?: Record<string, 1>) {
        const current = team.version ?? 0;
        if (current !== expected) throw versionConflict(current);
        const result = await Team.updateOne(
            { _id: team._id, companyId: team.companyId, ...counterIs('version', expected) },
            { $set: { ...set, version: expected + 1, updatedBy: toOid(actorId) }, ...(unset ? { $unset: unset } : {}) },
            { session },
        );
        if (result.matchedCount !== 1) throw versionConflict(current + 1);
        return expected + 1;
    }

    /** Claims the next leadershipVersion (checking the caller's when given). */
    private static async claimPeople(team: any, expected: number | undefined, session: ClientSession, update: Record<string, unknown> = {}): Promise<number> {
        const current = team.leadershipVersion ?? 0;
        if (expected !== undefined && expected !== current) throw peopleConflict(current);
        const result = await Team.updateOne(
            { _id: team._id, companyId: team.companyId, ...counterIs('leadershipVersion', current) },
            { ...update, $set: { ...((update as any).$set ?? {}), leadershipVersion: current + 1 } },
            { session, timestamps: true },
        );
        if (result.matchedCount !== 1) throw peopleConflict(current + 1);
        return current + 1;
    }

    private static async record(session: ClientSession, team: any, actorId: string | null, action: TeamHistoryAction, entry: {
        changes?: { field: string; from: unknown; to: unknown }[]; reason?: string | null; version?: number; leadershipVersion?: number;
        subject?: { companyMemberId: string | null; fromPosition: string | null; toPosition: string | null; fromReportsTo?: string | null; toReportsTo?: string | null; heldSince?: Date | null } | null;
        relatedCompanyMemberId?: string | null; bulk?: { companyMemberIds: string[] } | null; departmentId?: string | null;
    }) {
        await TeamHistory.create([{
            companyId: team.companyId, teamId: team._id,
            departmentId: entry.departmentId !== undefined ? (entry.departmentId ? toOid(entry.departmentId) : null) : team.organizationDepartmentId ?? null,
            actorId: actorId && isObjectId(actorId) ? toOid(actorId) : null,
            action,
            changes: (entry.changes ?? []).map((c) => ({ field: c.field, from: historyValue(c.from), to: historyValue(c.to) })),
            reason: entry.reason?.trim() || null,
            version: entry.version ?? team.version ?? 0,
            leadershipVersion: entry.leadershipVersion ?? team.leadershipVersion ?? 0,
            subject: entry.subject ? {
                companyMemberId: entry.subject.companyMemberId ? toOid(entry.subject.companyMemberId) : null,
                fromPosition: entry.subject.fromPosition, toPosition: entry.subject.toPosition,
                fromReportsTo: entry.subject.fromReportsTo ? toOid(entry.subject.fromReportsTo) : null,
                toReportsTo: entry.subject.toReportsTo ? toOid(entry.subject.toReportsTo) : null,
                heldSince: entry.subject.heldSince ?? null,
            } : null,
            relatedCompanyMemberId: entry.relatedCompanyMemberId ? toOid(entry.relatedCompanyMemberId) : null,
            bulk: entry.bulk ? { count: entry.bulk.companyMemberIds.length, companyMemberIds: entry.bulk.companyMemberIds.slice(0, MAX_BULK).map(toOid) } : null,
        }], { session });
    }

    /** An ACTIVE department of this company, for new links. */
    private static async activeDepartment(companyId: string, departmentId: string, session?: ClientSession): Promise<any> {
        if (!isObjectId(departmentId)) throw fail(400, 'Department is invalid', 'DEPARTMENT_NOT_FOUND');
        const query = Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) }).select('name status');
        if (session) query.session(session);
        const department: any = await query.lean();
        if (!department) throw fail(400, 'Department was not found', 'DEPARTMENT_NOT_FOUND');
        if (department.status !== 'ACTIVE') {
            throw fail(400, department.status === 'ARCHIVED' ? 'Teams cannot be placed in an archived department' : 'Teams cannot be placed in an inactive department', 'DEPARTMENT_NOT_ACTIVE');
        }
        return department;
    }

    private static async assertNameFree(companyId: string, name: string, exceptId: unknown, session: ClientSession) {
        const clash = await Team.findOne({ companyId: toOid(companyId), name, ...(exceptId ? { _id: { $ne: exceptId as any } } : {}) })
            .collation({ locale: 'en', strength: 2 }).select('_id').session(session).lean();
        if (clash) throw fail(409, 'A team with this name already exists in your organization', 'NAME_TAKEN');
    }

    private static async assertCodeFree(companyId: string, code: string | null, exceptId: unknown, session: ClientSession) {
        if (!code) return;
        const clash = await Team.findOne({ companyId: toOid(companyId), code, ...LIVE, ...(exceptId ? { _id: { $ne: exceptId as any } } : {}) })
            .collation({ locale: 'en', strength: 2 }).select('_id').session(session).lean();
        if (clash) throw fail(409, 'This team code is already used in your organization', 'CODE_TAKEN');
    }

    private static activeRecords(team: any, session?: ClientSession) {
        const query = TeamMembership.find({ companyId: team.companyId, teamId: team._id, status: 'ACTIVE' });
        if (session) query.session(session);
        return query.lean();
    }

    /**
     * Ends or corrects position records that no longer match the team (changes made by the older
     * team screens): people who left are ended, a stale lead record becomes a member record, the
     * current lead's record becomes TEAM_LEAD, and reports to an operator who is no longer one go
     * back to the lead. @returns whether anything changed
     */
    static async reconcile(team: any, session: ClientSession, actorId: string | null, pulledManagers: string[] = []): Promise<boolean> {
        const records: any[] = await this.activeRecords(team, session);
        if (!records.length) return false;
        const leadUserId = team.leadId ? String(team.leadId) : null;
        const memberIds = new Set((team.memberIds ?? []).map(String));
        const now = new Date();
        let changed = false;
        const ended: string[] = [];
        // ORG 5A: a lead who stops being the lead outside the organization screens loses the
        // manager relationship the lead assignment added (addedToManagers), not one assigned
        // independently. Pulled after the records are corrected; scopes invalidated by the caller.
        const pull = (uid: string, record: any) => {
            if (record.addedToManagers && uid !== leadUserId && !pulledManagers.includes(uid)) pulledManagers.push(uid);
        };
        // 1. Stale records first (frees the one-lead index before a new lead record is written).
        for (const r of records) {
            const uid = String(r.userId);
            const inTeam = uid === leadUserId || memberIds.has(uid);
            if (r.position === 'TEAM_LEAD' && uid !== leadUserId) pull(uid, r);
            if (!inTeam) {
                await TeamMembership.updateOne({ _id: r._id, status: 'ACTIVE' }, { $set: { status: 'ENDED', endDate: now, endReason: 'No longer in the team (changed outside the organization screens)' }, $inc: { version: 1 } }, { session });
                ended.push(String(r.companyMemberId));
                changed = true;
            } else if (r.position === 'TEAM_LEAD' && uid !== leadUserId) {
                await TeamMembership.updateOne({ _id: r._id }, { $set: { position: 'TEAM_MEMBER', assignedAt: now, assignedBy: actorId ? toOid(actorId) : null, reportsToCompanyMemberId: null, addedToManagers: false }, $inc: { version: 1 } }, { session });
                changed = true;
            }
        }
        // 2. The current lead's record says TEAM_LEAD.
        const leadRecord = leadUserId ? records.find((r) => String(r.userId) === leadUserId) : null;
        if (leadRecord && leadRecord.position !== 'TEAM_LEAD') {
            await TeamMembership.updateOne({ _id: leadRecord._id }, { $set: { position: 'TEAM_LEAD', assignedAt: now, reportsToCompanyMemberId: null }, $inc: { version: 1 } }, { session });
            ended.push(String(leadRecord.companyMemberId));
            changed = true;
        }
        // 3. Reports to people who are no longer operators go back to the lead.
        const operators = new Set(records.filter((r) => r.position === 'TEAM_OPERATOR' && !ended.includes(String(r.companyMemberId)) && String(r.userId) !== leadUserId && memberIds.has(String(r.userId))).map((r) => String(r.companyMemberId)));
        const strayReports = records.filter((r) => r.reportsToCompanyMemberId && !operators.has(String(r.reportsToCompanyMemberId))).map((r) => r._id);
        if (strayReports.length) {
            await TeamMembership.updateMany({ _id: { $in: strayReports }, status: 'ACTIVE' }, { $set: { reportsToCompanyMemberId: null }, $inc: { version: 1 } }, { session });
            changed = true;
        }
        if (pulledManagers.length) {
            await Team.updateOne({ _id: team._id, companyId: team.companyId }, { $pull: { managerIds: { $in: pulledManagers.map(toOid) } } }, { session });
            changed = true;
        }
        return changed;
    }

    /** Creates or updates a person's ACTIVE record; returns what it was before. */
    private static async setPosition(session: ClientSession, team: any, person: Person, position: TeamPosition, actorId: string, opts: { reportsTo?: string | null; reason?: string | null; addedToManagers?: boolean } = {}) {
        const existing: any = await TeamMembership.findOne({ teamId: team._id, companyMemberId: toOid(person.companyMemberId), status: 'ACTIVE' }).session(session).lean();
        const now = new Date();
        const reportsTo = position === 'TEAM_MEMBER' && opts.reportsTo ? toOid(opts.reportsTo) : null;
        if (existing) {
            const set: Record<string, unknown> = { reportsToCompanyMemberId: reportsTo, reason: opts.reason?.trim() || existing.reason || null };
            if (existing.position !== position) Object.assign(set, { position, assignedAt: now, assignedBy: toOid(actorId) });
            if (opts.addedToManagers !== undefined) set.addedToManagers = opts.addedToManagers;
            if (position !== 'TEAM_LEAD') set.addedToManagers = false;
            await TeamMembership.updateOne({ _id: existing._id, status: 'ACTIVE' }, { $set: set, $inc: { version: 1 } }, { session });
        } else {
            await TeamMembership.create([{
                companyId: team.companyId, teamId: team._id, companyMemberId: toOid(person.companyMemberId), userId: toOid(person.userId),
                position, status: 'ACTIVE', assignedAt: now, assignedBy: toOid(actorId), startDate: now, reason: opts.reason?.trim() || null,
                reportsToCompanyMemberId: reportsTo, addedToManagers: position === 'TEAM_LEAD' ? Boolean(opts.addedToManagers) : false,
            }], { session });
        }
        return { record: existing, heldSince: existing?.assignedAt ?? null, fromReportsTo: existing?.reportsToCompanyMemberId ? String(existing.reportsToCompanyMemberId) : null };
    }

    private static async endPosition(session: ClientSession, team: any, companyMemberId: string, reason: string | null) {
        await TeamMembership.updateOne(
            { teamId: team._id, companyMemberId: toOid(companyMemberId), status: 'ACTIVE' },
            { $set: { status: 'ENDED', endDate: new Date(), endReason: reason?.trim() || 'Removed from the team' }, $inc: { version: 1 } },
            { session },
        );
    }

    /** Members reporting to an operator go to `to` (another operator) or the lead (null). */
    private static async moveReports(session: ClientSession, team: any, fromOperator: string, to: string | null): Promise<number> {
        const result = await TeamMembership.updateMany(
            { teamId: team._id, status: 'ACTIVE', reportsToCompanyMemberId: toOid(fromOperator) },
            { $set: { reportsToCompanyMemberId: to ? toOid(to) : null }, $inc: { version: 1 } },
            { session },
        );
        return result.modifiedCount ?? 0;
    }

    /** `operatorId` must be an effective operator of the team (not `exceptId`). */
    private static async assertOperator(companyId: string, team: any, records: any[], operatorId: string, exceptId?: string) {
        const structure = structureOf(team, records);
        const people = await peopleOf(companyId, { memberIds: [operatorId] });
        const person = people.byMember.get(operatorId);
        if (!person || operatorId === exceptId || !structure.operatorUserIds.includes(person.userId)) {
            throw fail(400, 'The reporting person must be another operator of this team.', 'INVALID_REPORTING');
        }
        if (person.issue) throw fail(400, 'The reporting person is not active. Choose another operator or the team lead.', 'INVALID_REPORTING');
    }

    // ── Create, edit, department link, lifecycle ────────────────────────────────

    /**
     * Creates a team (ORG 4), with its lead, operators, members and linked projects in the same
     * transaction (ORG 6A: the one creation path of the Teams dashboard and Department Details).
     * Every person and project is validated first; one invalid entry refuses the whole creation,
     * so a team is never left half assigned. The department is required (ORG 6A); a selected
     * sub-department of it becomes the team's actual department.
     */
    /**
     * ORG 10A: the checks create() makes before writing (name, code, active department and
     * sub-department), without writing. Used when a team creation is submitted for approval, so
     * obvious conflicts are refused at once; create() checks everything again at execution.
     */
    static async checkCreatable(companyId: string, input: { name?: unknown; code?: unknown; departmentId?: unknown; subDepartmentId?: unknown }): Promise<void> {
        const name = String(input.name ?? '').trim();
        if (!name) throw fail(400, 'Team name is required', 'NAME_REQUIRED');
        if (!input.departmentId) throw fail(400, 'Choose the department this team belongs to.', 'DEPARTMENT_REQUIRED');
        await this.assertNameFree(companyId, name, null, null as any);
        await this.assertCodeFree(companyId, normalizeCode(input.code as string | null | undefined), null, null as any);
        await this.activeDepartment(companyId, String(input.departmentId));
        if (input.subDepartmentId && input.subDepartmentId !== input.departmentId) await this.activeDepartment(companyId, String(input.subDepartmentId));
    }

    static async create(actor: TeamOrgActor, input: TeamInput, reason?: string | null, people: TeamCreatePeople = {}): Promise<{ id: string; affectedUserIds: string[] }> {
        const name = (input.name ?? '').trim();
        if (!name) throw fail(400, 'Team name is required', 'NAME_REQUIRED');
        const code = normalizeCode(input.code);
        const leadId = people.leadCompanyMemberId || null;
        const operatorIds = [...new Set(people.operatorCompanyMemberIds ?? [])];
        const memberIds = [...new Set(people.memberCompanyMemberIds ?? [])];
        const all = [...(leadId ? [leadId] : []), ...operatorIds, ...memberIds];
        if (new Set(all).size !== all.length) throw fail(400, 'A person can hold only one position in a team (lead, operator or member).', 'DUPLICATE_PERSON');
        if (all.length > MAX_BULK) throw fail(400, `At most ${MAX_BULK} people can be assigned when creating a team. Add more from the team details.`, 'TOO_MANY_PEOPLE');
        const projectIds = [...new Set(people.projectIds ?? [])];
        const affectedUserIds: string[] = [];
        const id = await this.run(actor.companyId, async (session) => {
            await this.assertNameFree(actor.companyId, name, null, session);
            await this.assertCodeFree(actor.companyId, code, null, session);
            if (!input.departmentId) throw fail(400, 'Choose the department this team belongs to.', 'DEPARTMENT_REQUIRED');
            await this.activeDepartment(actor.companyId, input.departmentId, session);
            let ownerId = input.departmentId;
            if (input.subDepartmentId && input.subDepartmentId !== input.departmentId) {
                await this.activeDepartment(actor.companyId, input.subDepartmentId, session);
                const links: any[] = await Department.find({ companyId: toOid(actor.companyId) }).select('_id parentDepartmentId status name code').session(session).lean();
                const below = descendantsOf(links.map((l) => ({ id: String(l._id), parentId: l.parentDepartmentId ? String(l.parentDepartmentId) : null, status: l.status, name: l.name, code: l.code ?? null })), input.departmentId).map((d) => d.id);
                if (!below.includes(input.subDepartmentId)) throw fail(400, 'The sub-department must belong to the selected department.', 'SUB_DEPARTMENT_MISMATCH');
                ownerId = input.subDepartmentId;
            }
            // People: every one must be an active employee (no clients, suspended or removed people).
            const found = all.length ? await peopleOf(actor.companyId, { memberIds: all }) : null;
            const person = (cmId: string): Person => {
                const p = found?.byMember.get(cmId);
                const problem = issueEligibility(p);
                if (problem) throw fail(400, `${p?.name ?? 'A selected person'}: ${problem.message}`, 'MEMBER_NOT_ELIGIBLE', { companyMemberId: cmId, eligibility: problem.code });
                return p!;
            };
            const lead = leadId ? person(leadId) : null;
            const operators = operatorIds.map(person);
            const members = memberIds.map(person);
            // Projects: this company's, not deleted. Unknown ids refuse the creation (nothing is dropped silently).
            if (projectIds.length) {
                const live = await Project.countDocuments({ _id: { $in: projectIds.filter(isObjectId).map(toOid) }, companyId: toOid(actor.companyId), deletedAt: null }).session(session);
                if (live !== projectIds.length) throw fail(400, 'One or more selected projects were not found. Reload the project list.', 'PROJECT_NOT_FOUND');
            }
            const [team] = await Team.create([{
                companyId: toOid(actor.companyId), name, code: code ?? undefined, description: input.description?.trim() || undefined,
                organizationDepartmentId: toOid(ownerId),
                color: input.color || undefined, icon: input.icon || undefined, sortOrder: input.sortOrder ?? 0,
                leadId: lead ? toOid(lead.userId) : null,
                managerIds: lead ? [toOid(lead.userId)] : [],
                memberIds: [...operators, ...members].map((p) => toOid(p.userId)),
                projectIds: projectIds.map(toOid),
                isActive: input.status !== 'INACTIVE', isArchived: false,
                createdBy: toOid(actor.userId), updatedBy: toOid(actor.userId), version: 0, leadershipVersion: all.length ? 1 : 0,
            }], { session });
            const doc = team.toObject();
            if (lead) await this.setPosition(session, doc, lead, 'TEAM_LEAD', actor.userId, { reason, addedToManagers: true });
            for (const p of operators) await this.setPosition(session, doc, p, 'TEAM_OPERATOR', actor.userId, { reason });
            for (const p of members) await this.setPosition(session, doc, p, 'TEAM_MEMBER', actor.userId, { reason });
            affectedUserIds.push(...[lead, ...operators, ...members].filter(Boolean).map((p) => p!.userId));
            await this.record(session, doc, actor.userId, 'CREATED', {
                reason, departmentId: ownerId,
                changes: [
                    { field: 'name', from: null, to: name }, ...(code ? [{ field: 'code', from: null, to: code }] : []),
                    { field: 'department', from: null, to: ownerId },
                    ...(lead ? [{ field: 'lead', from: null, to: lead.companyMemberId }] : []),
                    ...(operators.length ? [{ field: 'operators', from: null, to: operators.length }] : []),
                    ...(members.length ? [{ field: 'members', from: null, to: members.length }] : []),
                    ...(projectIds.length ? [{ field: 'projects', from: null, to: projectIds.length }] : []),
                ],
                ...(all.length ? { bulk: { companyMemberIds: all }, leadershipVersion: 1 } : {}),
            });
            return String(team._id);
        });
        if (affectedUserIds.length) {
            const team = await Team.findOne({ _id: toOid(id), companyId: toOid(actor.companyId) }).lean();
            await TeamService.invalidateTeamScopes(actor.companyId, [team], affectedUserIds).catch(() => undefined);
        }
        return { id, affectedUserIds };
    }

    // ── Projects (ORG 6B: the team details Projects tab) ────────────────────────

    /** Linked projects of a team (names and status only). */
    static async projects(companyId: string, teamId: string): Promise<{ items: { id: string; name: string; status: string | null; priority: string | null }[]; total: number } | null> {
        if (!isObjectId(teamId)) return null;
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).select('projectIds').lean();
        if (!team) return null;
        const ids = team.projectIds ?? [];
        const rows: any[] = ids.length ? await Project.find({ _id: { $in: ids }, companyId: toOid(companyId), deletedAt: null }).select('name status priority').sort({ name: 1 }).limit(500).lean() : [];
        return { items: rows.map((p) => ({ id: String(p._id), name: p.name, status: p.status ?? null, priority: p.priority ?? null })), total: rows.length };
    }

    /**
     * Links or unlinks projects through the existing team project logic (TeamService: company
     * projects only, Manage right for non-admins, deleted links dropped) and records the change.
     */
    static async changeProjects(actor: TeamOrgActor & { role: string }, teamId: string, kind: 'link' | 'unlink', projectIds: string[], reason?: string | null) {
        const before: any = await this.load(actor.companyId, teamId);
        if (before.isArchived) throw fail(400, 'Restore this team before changing its projects', 'INVALID_STATUS');
        const result: any = kind === 'link'
            ? await TeamService.linkProjects(actor.companyId, teamId, projectIds, { userId: actor.userId, role: actor.role })
            : await TeamService.unlinkProjects(actor.companyId, teamId, projectIds, { userId: actor.userId, role: actor.role });
        const after: any = await this.load(actor.companyId, teamId);
        const was = new Set((before.projectIds ?? []).map(String));
        const now = new Set((after.projectIds ?? []).map(String));
        const changed = kind === 'link' ? [...now].filter((id) => !was.has(id)) : [...was].filter((id) => !now.has(id));
        if (changed.length) {
            await this.run(actor.companyId, async (session) => {
                await Team.updateOne({ _id: after._id, companyId: after.companyId, version: { $type: 'number' as any } }, { $inc: { version: 1 } }, { session });
                await this.record(session, after, actor.userId, kind === 'link' ? 'PROJECTS_LINKED' : 'PROJECTS_UNLINKED', {
                    reason, changes: [{ field: 'projects', from: was.size, to: now.size }, { field: 'projectIds', from: null, to: changed.slice(0, 20).join(',') }],
                });
            });
            emitTeamsUpdated(actor.companyId, { teamId, action: kind === 'link' ? 'PROJECTS_LINKED' : 'PROJECTS_UNLINKED' });
        }
        return { changed: changed.length, notLinkedCount: result?.notLinkedCount ?? 0, notUnlinkedCount: result?.notUnlinkedCount ?? 0 };
    }

    static async update(actor: TeamOrgActor, teamId: string, input: TeamInput, version: number, reason?: string | null): Promise<{ changed: boolean }> {
        return this.run(actor.companyId, async (session) => {
            const team = await this.load(actor.companyId, teamId, session);
            if (team.isArchived) throw fail(400, 'Restore this team before editing it', 'INVALID_STATUS');
            const set: Record<string, unknown> = {};
            const unset: Record<string, 1> = {};
            const changes: { field: string; from: unknown; to: unknown }[] = [];
            const change = (field: string, from: unknown, to: unknown) => {
                if ((from ?? null) === (to ?? null)) return;
                changes.push({ field, from, to });
                if (to === null || to === undefined || to === '') unset[field] = 1; else set[field] = to;
            };
            if (input.name !== undefined) {
                const name = input.name.trim();
                if (!name) throw fail(400, 'Team name is required', 'NAME_REQUIRED');
                if (name !== team.name) await this.assertNameFree(actor.companyId, name, team._id, session);
                change('name', team.name, name);
            }
            if (input.code !== undefined) {
                const code = normalizeCode(input.code);
                if (code !== (team.code ?? null)) await this.assertCodeFree(actor.companyId, code, team._id, session);
                change('code', team.code ?? null, code);
            }
            if (input.description !== undefined) change('description', team.description ?? null, input.description?.trim() || null);
            if (input.color !== undefined) change('color', team.color ?? null, input.color || null);
            if (input.icon !== undefined) change('icon', team.icon ?? null, input.icon || null);
            if (input.sortOrder !== undefined && input.sortOrder !== (team.sortOrder ?? 0)) { changes.push({ field: 'sortOrder', from: team.sortOrder ?? 0, to: input.sortOrder }); set.sortOrder = input.sortOrder; }
            if (!changes.length) {
                if ((team.version ?? 0) !== version) throw versionConflict(team.version ?? 0);
                return { changed: false };
            }
            const next = await this.writeTeam(team, version, set, actor.userId, session, Object.keys(unset).length ? unset : undefined);
            await this.record(session, team, actor.userId, 'UPDATED', { changes, reason, version: next });
            return { changed: true };
        });
    }

    /** Links the team to a department (or removes the link). The legacy departmentId is untouched. */
    static async linkDepartment(actor: TeamOrgActor, teamId: string, departmentId: string | null, version: number, reason?: string | null): Promise<{ from: string | null; to: string | null }> {
        return this.run(actor.companyId, async (session) => {
            const team = await this.load(actor.companyId, teamId, session);
            if (team.isArchived) throw fail(400, 'Restore this team before changing its department', 'INVALID_STATUS');
            const from = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
            if (from === departmentId) throw fail(409, 'The team is already in this department', 'SAME_DEPARTMENT');
            if (departmentId) await this.activeDepartment(actor.companyId, departmentId, session);
            const next = departmentId
                ? await this.writeTeam(team, version, { organizationDepartmentId: toOid(departmentId) }, actor.userId, session)
                : await this.writeTeam(team, version, {}, actor.userId, session, { organizationDepartmentId: 1 });
            await this.record(session, team, actor.userId, departmentId ? 'DEPARTMENT_LINKED' : 'DEPARTMENT_UNLINKED', {
                reason, version: next, departmentId, changes: [{ field: 'department', from, to: departmentId }],
            });
            return { from, to: departmentId };
        });
    }

    static async setStatus(actor: TeamOrgActor, teamId: string, kind: 'activate' | 'deactivate' | 'archive' | 'restore', version: number, opts: { reason?: string | null; departmentId?: string | null } = {}): Promise<{ leadUserId: string | null; departmentChanged: boolean }> {
        const result = await this.run(actor.companyId, async (session) => {
            const team = await this.load(actor.companyId, teamId, session);
            const status = statusOfTeam(team);
            const set: Record<string, unknown> = {};
            const unset: Record<string, 1> = {};
            let departmentChanged = false;
            let action: TeamHistoryAction;
            if (kind === 'activate') {
                if (status !== 'INACTIVE') throw fail(400, 'Only inactive teams can be activated', 'INVALID_STATUS');
                if (team.organizationDepartmentId) {
                    const department: any = await Department.findOne({ _id: team.organizationDepartmentId, companyId: team.companyId }).select('status').session(session).lean();
                    if (department && department.status !== 'ACTIVE') throw fail(400, 'Activate the team’s department first, or link the team to an active department.', 'DEPARTMENT_NOT_ACTIVE');
                }
                set.isActive = true; action = 'ACTIVATED';
            } else if (kind === 'deactivate') {
                if (status !== 'ACTIVE') throw fail(400, 'Only active teams can be deactivated', 'INVALID_STATUS');
                set.isActive = false; action = 'DEACTIVATED';
            } else if (kind === 'archive') {
                if (status === 'ARCHIVED') throw fail(400, 'This team is already archived', 'INVALID_STATUS');
                set.isArchived = true; set.isActive = false; action = 'ARCHIVED';
            } else {
                if (status !== 'ARCHIVED') throw fail(400, 'Only archived teams can be restored', 'INVALID_STATUS');
                set.isArchived = false; set.isActive = false; action = 'RESTORED';
                if (opts.departmentId !== undefined) {
                    if (opts.departmentId) { await this.activeDepartment(actor.companyId, opts.departmentId, session); set.organizationDepartmentId = toOid(opts.departmentId); }
                    else unset.organizationDepartmentId = 1;
                    departmentChanged = String(team.organizationDepartmentId ?? '') !== String(opts.departmentId ?? '');
                } else if (team.organizationDepartmentId) {
                    const department: any = await Department.findOne({ _id: team.organizationDepartmentId, companyId: team.companyId }).select('status').session(session).lean();
                    if (department?.status === 'ARCHIVED') {
                        throw fail(409, 'This team’s department is archived. Choose another department, or restore the team without one.', 'DEPARTMENT_ARCHIVED');
                    }
                }
            }
            const next = await this.writeTeam(team, version, set, actor.userId, session, Object.keys(unset).length ? unset : undefined);
            await this.record(session, team, actor.userId, action, {
                reason: opts.reason, version: next,
                changes: [{ field: 'status', from: status, to: kind === 'activate' ? 'ACTIVE' : kind === 'archive' ? 'ARCHIVED' : 'INACTIVE' },
                    ...(departmentChanged ? [{ field: 'department', from: team.organizationDepartmentId ?? null, to: opts.departmentId ?? null }] : [])],
            });
            return { leadUserId: team.leadId ? String(team.leadId) : null, departmentChanged, team };
        });
        // As the legacy archive: the lead's manager access to this team is withdrawn at once.
        if (kind === 'archive' || kind === 'deactivate') {
            await TeamService.invalidateTeamScopes(actor.companyId, [result.team]).catch(() => undefined);
            if (kind === 'archive' && result.leadUserId) {
                const { FeatureRevocationService } = await import('../../companyadmin/settings/feature-revocation.service.js');
                await FeatureRevocationService.revokeManagerAccess(actor.companyId, result.leadUserId, 'REVOKE_TEAM', teamId, undefined, 'Team was archived').catch(() => undefined);
            }
        } else {
            await TeamService.invalidateTeamScopes(actor.companyId, [result.team]).catch(() => undefined);
        }
        return { leadUserId: result.leadUserId, departmentChanged: result.departmentChanged };
    }

    // ── Lead, operators, members, reporting ────────────────────────────────────

    /**
     * Assigns the team lead, or replaces the current one (who continues as operator or member).
     * The new lead may already be in the team (promotion) or join with this assignment.
     */
    static async assignLead(actor: TeamOrgActor, teamId: string, body: { companyMemberId: string; leadershipVersion: number; previousLeadPosition?: TeamResultingPosition; reason?: string | null }) {
        return this.peopleChange(actor, teamId, body.leadershipVersion, async (session, team, ctx) => {
            const person = await this.eligiblePerson(actor.companyId, body.companyMemberId);
            const structure = structureOf(team, await this.activeRecords(team, session));
            if (structure.leadUserId === person.userId) throw fail(409, `${person.name ?? 'This person'} is already the team lead.`, 'ALREADY_LEAD');
            const previousLead = structure.leadUserId;
            if (previousLead && !body.previousLeadPosition) throw fail(409, 'This team already has a lead. Choose what the current lead continues as.', 'LEAD_EXISTS');
            const fromPosition = positionOfUser(structure, person.userId);
            const update: { $set: Record<string, unknown>; $addToSet: Record<string, unknown>; $pull: Record<string, unknown> } = { $set: { leadId: toOid(person.userId) }, $addToSet: {}, $pull: {} };
            const managerIds = new Set((team.managerIds ?? []).map(String));
            let related: string | null = null;
            let previousHeldSince: Date | null = null;

            if (previousLead) {
                const previousPeople = await peopleOf(actor.companyId, { userIds: [previousLead] });
                const old = previousPeople.byUser.get(previousLead);
                const oldRecord = structure.recordByUser.get(previousLead);
                previousHeldSince = oldRecord?.assignedAt ?? null;
                if (oldRecord?.addedToManagers) { update.$pull.managerIds = toOid(previousLead); ctx.revokedLeads.push(previousLead); }
                else if (managerIds.has(previousLead)) ctx.notes.push(`${old?.name ?? 'The previous lead'} is still listed as a manager of this team (set before the organization screens). Change it in the team settings if needed.`);
                ctx.affected.push(previousLead);
                if (old && !old.issue) {
                    update.$addToSet.memberIds = toOid(previousLead);
                    await this.setPosition(session, team, old, body.previousLeadPosition!, actor.userId, { reason: body.reason });
                    related = old.companyMemberId;
                } else {
                    // A lead who is suspended or gone does not stay on as operator or member.
                    if (old) { await this.endPosition(session, team, old.companyMemberId, 'Lead replaced'); related = old.companyMemberId; }
                    update.$pull.memberIds = toOid(previousLead);
                }
            }
            if (fromPosition === 'TEAM_OPERATOR') {
                const moved = await this.moveReports(session, team, person.companyMemberId, null);
                if (moved) ctx.notes.push(`${moved} member${moved === 1 ? '' : 's'} who reported to ${person.name ?? 'them'} now report to the team lead.`);
            }
            const addedToManagers = !managerIds.has(person.userId);
            if (addedToManagers) update.$addToSet.managerIds = toOid(person.userId);
            const before = await this.setPosition(session, team, person, 'TEAM_LEAD', actor.userId, { reason: body.reason, addedToManagers });
            ctx.affected.push(person.userId);
            const next = await this.claimPeople(team, body.leadershipVersion, session, await this.compactWith(session, team, update));
            await this.record(session, team, actor.userId, previousLead ? 'LEAD_REPLACED' : 'LEAD_ASSIGNED', {
                reason: body.reason, leadershipVersion: next, relatedCompanyMemberId: related,
                subject: { companyMemberId: person.companyMemberId, fromPosition, toPosition: 'TEAM_LEAD', heldSince: before.heldSince },
                changes: previousLead ? [{ field: 'previousLeadPosition', from: 'TEAM_LEAD', to: body.previousLeadPosition ?? null }, { field: 'previousLeadSince', from: previousHeldSince, to: null }] : [],
            });
            ctx.message = previousLead ? `${person.name ?? 'The new lead'} is now the team lead` : `${person.name ?? 'The employee'} is now the team lead`;
            if (!fromPosition) ctx.notes.push(`${person.name ?? 'They'} joined the team with this assignment.`);
        });
    }

    /** Promote, demote or change a person's position in the team (and optionally their reporting person). */
    static async changePosition(actor: TeamOrgActor, teamId: string, companyMemberId: string, body: {
        position: TeamPosition; leadershipVersion: number; previousLeadPosition?: TeamResultingPosition; reportsToCompanyMemberId?: string | null;
        reassignReportsTo?: string | null; reason?: string | null;
    }) {
        if (body.position === 'TEAM_LEAD') {
            return this.assignLead(actor, teamId, { companyMemberId, leadershipVersion: body.leadershipVersion, previousLeadPosition: body.previousLeadPosition, reason: body.reason });
        }
        return this.peopleChange(actor, teamId, body.leadershipVersion, async (session, team, ctx) => {
            const records = await this.activeRecords(team, session);
            const structure = structureOf(team, records);
            const people = await peopleOf(actor.companyId, { memberIds: [companyMemberId] });
            const person = people.byMember.get(companyMemberId);
            const from = person ? positionOfUser(structure, person.userId) : null;
            if (!person || !from) throw fail(404, 'This person is not in the team.', 'NOT_IN_TEAM');
            if (from === body.position) throw fail(409, `${person.name ?? 'This person'} is already a ${POSITION_TITLE[from]}.`, 'SAME_POSITION');
            if (person.issue && body.position === 'TEAM_OPERATOR') throw fail(400, 'Suspended or inactive people cannot become operators.', 'MEMBER_NOT_ELIGIBLE');
            if (body.reportsToCompanyMemberId && body.position === 'TEAM_MEMBER') await this.assertOperator(actor.companyId, team, records, body.reportsToCompanyMemberId, companyMemberId);
            const update: any = { $set: {}, $addToSet: {}, $pull: {} };
            const record = structure.recordByUser.get(person.userId);
            let action: TeamHistoryAction = body.position === 'TEAM_OPERATOR' ? 'OPERATOR_ASSIGNED' : 'POSITION_CHANGED';
            if (from === 'TEAM_LEAD') {
                update.$set.leadId = null;
                update.$addToSet.memberIds = toOid(person.userId);
                if (record?.addedToManagers) { update.$pull.managerIds = toOid(person.userId); ctx.revokedLeads.push(person.userId); }
                else if ((team.managerIds ?? []).map(String).includes(person.userId)) ctx.notes.push(`${person.name ?? 'They'} is still listed as a manager of this team (set before the organization screens).`);
                ctx.notes.push('The team has no lead until you assign one.');
                action = 'LEAD_REMOVED';
            }
            if (from === 'TEAM_OPERATOR') {
                if (body.reassignReportsTo) await this.assertOperator(actor.companyId, team, records, body.reassignReportsTo, companyMemberId);
                const moved = await this.moveReports(session, team, companyMemberId, body.reassignReportsTo ?? null);
                if (moved) ctx.notes.push(`${moved} member${moved === 1 ? '' : 's'} who reported to ${person.name ?? 'them'} now report to ${body.reassignReportsTo ? 'another operator' : 'the team lead'}.`);
            }
            const before = await this.setPosition(session, team, person, body.position, actor.userId, { reason: body.reason, reportsTo: body.reportsToCompanyMemberId ?? null });
            ctx.affected.push(person.userId);
            const next = await this.claimPeople(team, body.leadershipVersion, session, await this.compactWith(session, team, update));
            await this.record(session, team, actor.userId, action, {
                reason: body.reason, leadershipVersion: next,
                subject: { companyMemberId, fromPosition: from, toPosition: body.position, fromReportsTo: before.fromReportsTo, toReportsTo: body.reportsToCompanyMemberId ?? null, heldSince: before.heldSince },
            });
            ctx.message = `${person.name ?? 'The employee'} is now a ${POSITION_TITLE[body.position]}`;
        });
    }

    /** Removes a person from the team (any position). Employment, departments and projects stay. */
    static async removeMember(actor: TeamOrgActor, teamId: string, companyMemberId: string, body: { leadershipVersion: number; reassignReportsTo?: string | null; reason?: string | null }) {
        return this.peopleChange(actor, teamId, body.leadershipVersion, async (session, team, ctx) => {
            const records = await this.activeRecords(team, session);
            const structure = structureOf(team, records);
            const people = await peopleOf(actor.companyId, { memberIds: [companyMemberId] });
            const person = people.byMember.get(companyMemberId);
            const from = person ? positionOfUser(structure, person.userId) : null;
            if (!person || !from) throw fail(404, 'This person is not in the team.', 'NOT_IN_TEAM');
            const update: any = { $set: {}, $addToSet: {}, $pull: { memberIds: toOid(person.userId) } };
            const record = structure.recordByUser.get(person.userId);
            if (from === 'TEAM_LEAD') {
                update.$set.leadId = null;
                if (record?.addedToManagers) { update.$pull.managerIds = toOid(person.userId); ctx.revokedLeads.push(person.userId); }
                ctx.notes.push('The team has no lead until you assign one.');
            }
            if (from === 'TEAM_OPERATOR') {
                if (body.reassignReportsTo) await this.assertOperator(actor.companyId, team, records, body.reassignReportsTo, companyMemberId);
                const moved = await this.moveReports(session, team, companyMemberId, body.reassignReportsTo ?? null);
                if (moved) ctx.notes.push(`${moved} member${moved === 1 ? '' : 's'} who reported to ${person.name ?? 'them'} now report to ${body.reassignReportsTo ? 'another operator' : 'the team lead'}.`);
            }
            await this.endPosition(session, team, companyMemberId, body.reason ?? null);
            ctx.affected.push(person.userId);
            const next = await this.claimPeople(team, body.leadershipVersion, session, await this.compactWith(session, team, update));
            await this.record(session, team, actor.userId, 'MEMBER_REMOVED', {
                reason: body.reason, leadershipVersion: next,
                subject: { companyMemberId, fromPosition: from, toPosition: null, fromReportsTo: record?.reportsToCompanyMemberId ? String(record.reportsToCompanyMemberId) : null, heldSince: record?.assignedAt ?? null },
            });
            ctx.message = `${person.name ?? 'The employee'} was removed from the team`;
        });
    }

    /** Sets whom a member reports to: an operator of the team, or the lead (null). */
    static async setReporting(actor: TeamOrgActor, teamId: string, companyMemberId: string, body: { reportsToCompanyMemberId: string | null; leadershipVersion: number; reason?: string | null }) {
        return this.peopleChange(actor, teamId, body.leadershipVersion, async (session, team, ctx) => {
            const records = await this.activeRecords(team, session);
            const structure = structureOf(team, records);
            const people = await peopleOf(actor.companyId, { memberIds: [companyMemberId] });
            const person = people.byMember.get(companyMemberId);
            const position = person ? positionOfUser(structure, person.userId) : null;
            if (!person || !position) throw fail(404, 'This person is not in the team.', 'NOT_IN_TEAM');
            if (position !== 'TEAM_MEMBER') throw fail(400, 'Only team members have a reporting person here. Operators report to the team lead, and the lead to the department head.', 'INVALID_REPORTING');
            if (body.reportsToCompanyMemberId === companyMemberId) throw fail(400, 'A person cannot report to themselves.', 'INVALID_REPORTING');
            if (body.reportsToCompanyMemberId) await this.assertOperator(actor.companyId, team, records, body.reportsToCompanyMemberId, companyMemberId);
            const current = structure.recordByUser.get(person.userId)?.reportsToCompanyMemberId;
            if (String(current ?? '') === String(body.reportsToCompanyMemberId ?? '')) throw fail(409, 'This is already their reporting person.', 'SAME_REPORTING');
            const before = await this.setPosition(session, team, person, 'TEAM_MEMBER', actor.userId, { reason: body.reason, reportsTo: body.reportsToCompanyMemberId });
            ctx.affected.push(person.userId);
            const next = await this.claimPeople(team, body.leadershipVersion, session);
            await this.record(session, team, actor.userId, 'REPORTING_CHANGED', {
                reason: body.reason, leadershipVersion: next,
                subject: { companyMemberId, fromPosition: position, toPosition: position, fromReportsTo: before.fromReportsTo, toReportsTo: body.reportsToCompanyMemberId },
            });
            ctx.message = 'Reporting person updated';
        });
    }

    /** Classifies people for a bulk addition (no writes). */
    private static async classify(companyId: string, team: any, ids: string[], position: TeamResultingPosition, session?: ClientSession): Promise<BulkPreviewResponse & { people: Map<string, Person> }> {
        const unique = [...new Set(ids.filter(isObjectId))].slice(0, MAX_BULK);
        const [people, records] = await Promise.all([peopleOf(companyId, { memberIds: unique }), this.activeRecords(team, session)]);
        const structure = structureOf(team, records);
        const notes = await this.departmentNotes(companyId, team, [...people.byMember.values()]);
        const out: BulkPreviewResponse & { people: Map<string, Person> } = { position, eligible: [], alreadyAssigned: [], ineligible: [], departmentConflicts: 0, outsideDepartment: [], people: people.byMember };
        const inTeamDepartment = team.organizationDepartmentId
            ? new Set((await DepartmentMembership.find({ companyId: toOid(companyId), departmentId: team.organizationDepartmentId, status: 'ACTIVE', companyMemberId: { $in: unique.map(toOid) } }).select('companyMemberId').lean() as any[]).map((m) => String(m.companyMemberId)))
            : null;
        const teamActive = statusOfTeam(team) === 'ACTIVE';
        for (const id of unique) {
            const person = people.byMember.get(id);
            const entry = (code: BulkPreviewEntry['code'], message: string): BulkPreviewEntry => ({ companyMemberId: id, name: person?.name ?? null, code, message, departmentNote: notes.get(id) ?? null });
            if (!person) { out.ineligible.push(entry('NOT_FOUND', 'Not an employee of your organization.')); continue; }
            const here = positionOfUser(structure, person.userId);
            const problem = issueEligibility(person);
            if (!teamActive) out.ineligible.push(entry('TEAM_NOT_ACTIVE', 'Activate the team before adding people.'));
            else if (problem) out.ineligible.push(entry(problem.code, problem.message));
            else if (here) out.alreadyAssigned.push(entry('ALREADY_IN_TEAM', `Already the ${POSITION_TITLE[here]} of this team.`));
            else {
                out.eligible.push(entry('ELIGIBLE', `Will join as ${POSITION_TITLE[position]}.`));
                if (notes.get(id)) out.departmentConflicts++;
                if (inTeamDepartment && !inTeamDepartment.has(id)) out.outsideDepartment!.push(id);
            }
        }
        return out;
    }

    static async previewMembers(companyId: string, teamId: string, ids: string[], position: TeamResultingPosition): Promise<BulkPreviewResponse> {
        const team = await this.load(companyId, teamId);
        const { people: _people, ...preview } = await this.classify(companyId, team, ids, position);
        return preview;
    }

    /** Adds people (one or many) as members or operators. Only eligible people are added; the rest are reported. */
    static async addMembers(actor: TeamOrgActor, teamId: string, body: { companyMemberIds: string[]; position: TeamResultingPosition; reportsToCompanyMemberId?: string | null; reason?: string | null; departmentMembership?: 'KEEP' | 'ADD_SECONDARY' }) {
        let skipped: BulkPreviewEntry[] = [];
        let added: { companyMemberId: string; name: string | null }[] = [];
        const result = await this.peopleChange(actor, teamId, undefined, async (session, team, ctx) => {
            if (statusOfTeam(team) !== 'ACTIVE') throw fail(400, 'Activate the team before adding people.', 'TEAM_NOT_ACTIVE');
            const records = await this.activeRecords(team, session);
            if (body.reportsToCompanyMemberId && body.position === 'TEAM_MEMBER') await this.assertOperator(actor.companyId, team, records, body.reportsToCompanyMemberId);
            const preview = await this.classify(actor.companyId, team, body.companyMemberIds, body.position, session);
            skipped = [...preview.alreadyAssigned, ...preview.ineligible];
            if (!preview.eligible.length) throw fail(400, 'None of the selected people can be added.', 'NOTHING_TO_ADD', { skipped });
            for (const entry of preview.eligible) {
                const person = preview.people.get(entry.companyMemberId)!;
                await this.setPosition(session, team, person, body.position, actor.userId, { reason: body.reason, reportsTo: body.reportsToCompanyMemberId ?? null });
                ctx.affected.push(person.userId);
            }
            added = preview.eligible.map((e) => ({ companyMemberId: e.companyMemberId, name: e.name }));
            // ORG 7D: an explicit choice adds a secondary membership in the team's department (never a transfer).
            if (body.departmentMembership === 'ADD_SECONDARY' && team.organizationDepartmentId && preview.outsideDepartment?.length) {
                const created = await addSecondaryMemberships(session, actor, String(team.organizationDepartmentId), preview.outsideDepartment, body.reason ?? null);
                if (created) ctx.notes.push(`${created} secondary department membership${created === 1 ? ' was' : 's were'} added.`);
            }
            const userIds = preview.eligible.map((e) => toOid(preview.people.get(e.companyMemberId)!.userId));
            const next = await this.claimPeople(team, undefined, session, { $addToSet: { memberIds: { $each: userIds } } });
            if (added.length === 1) {
                await this.record(session, team, actor.userId, body.position === 'TEAM_OPERATOR' ? 'OPERATOR_ASSIGNED' : 'MEMBER_ADDED', {
                    reason: body.reason, leadershipVersion: next,
                    subject: { companyMemberId: added[0].companyMemberId, fromPosition: null, toPosition: body.position, toReportsTo: body.reportsToCompanyMemberId ?? null },
                });
            } else {
                await this.record(session, team, actor.userId, 'BULK_ASSIGNED', {
                    reason: body.reason, leadershipVersion: next, bulk: { companyMemberIds: added.map((a) => a.companyMemberId) },
                    changes: [{ field: 'position', from: null, to: body.position }],
                });
            }
            ctx.message = `${added.length} ${added.length === 1 ? 'person was' : 'people were'} added${skipped.length ? `; ${skipped.length} could not be added` : ''}`;
        });
        return { ...result, added, skipped };
    }

    /** Shared frame of every people change: transaction, status, reconcile, side effects after commit. */
    private static async peopleChange(actor: TeamOrgActor, teamId: string, expected: number | undefined, work: (session: ClientSession, team: any, ctx: { affected: string[]; revokedLeads: string[]; notes: string[]; message: string }) => Promise<void>) {
        const ctx = { affected: [] as string[], revokedLeads: [] as string[], notes: [] as string[], message: 'Team updated' };
        const team = await this.run(actor.companyId, async (session) => {
            const team = await this.load(actor.companyId, teamId, session);
            if (statusOfTeam(team) !== 'ACTIVE') throw fail(400, team.isArchived ? 'Restore and activate this team first.' : 'Activate this team before changing its people.', 'TEAM_NOT_ACTIVE');
            if (expected !== undefined && (team.leadershipVersion ?? 0) !== expected) throw peopleConflict(team.leadershipVersion ?? 0);
            const pulled: string[] = [];
            await this.reconcile(team, session, actor.userId, pulled);
            // ORG 5A: managers pulled by reconcile are handled after commit; work on the current team.
            const current = pulled.length ? await this.load(actor.companyId, teamId, session) : team;
            ctx.revokedLeads.push(...pulled);
            await work(session, current, ctx);
            return current;
        });
        await this.afterPeopleChange(actor.companyId, team, ctx.affected, ctx.revokedLeads);
        return { message: ctx.message, notes: ctx.notes, affectedUserIds: [...new Set(ctx.affected)] };
    }

    /** Scopes of everyone whose relationships changed; leads who lost the team lose its manager access. */
    private static async afterPeopleChange(companyId: string, team: any, affected: string[], revokedLeadList: string[]) {
        const revokedLeads = [...new Set(revokedLeadList)];
        await TeamService.invalidateTeamScopes(companyId, [team], [...affected, ...revokedLeads]).catch(() => undefined);
        if (revokedLeads.length) {
            const { FeatureRevocationService } = await import('../../companyadmin/settings/feature-revocation.service.js');
            await Promise.all(revokedLeads.map((uid) => FeatureRevocationService.revokeManagerAccess(companyId, uid, 'REVOKE_TEAM', String(team._id), undefined, 'No longer the team lead').catch(() => undefined)));
        }
        emitTeamsUpdated(companyId, { teamId: String(team._id), action: 'PEOPLE_CHANGED', affectedIds: [...new Set([...affected, ...revokedLeads])], targeted: true });
        if (team.organizationDepartmentId) emitDepartmentsUpdated(companyId, { departmentId: String(team.organizationDepartmentId), action: 'TEAM_CHANGED' });
    }

    /**
     * Applies the $pull part of a team update on its own (MongoDB refuses $pull and $addToSet on
     * the same array in one update, e.g. the old lead leaves managerIds while the new one joins)
     * and returns the rest for claimPeople.
     */
    private static async compactWith(session: ClientSession, team: any, update: Record<string, any>) {
        const out: Record<string, any> = {};
        for (const [op, fields] of Object.entries(update)) if (fields && Object.keys(fields).length) out[op] = fields;
        if (out.$pull) {
            await Team.updateOne({ _id: team._id, companyId: team.companyId }, { $pull: out.$pull }, { session });
            delete out.$pull;
        }
        return out;
    }

    private static async eligiblePerson(companyId: string, companyMemberId: string): Promise<Person> {
        if (!isObjectId(companyMemberId)) throw fail(404, 'Employee not found', 'MEMBER_NOT_FOUND');
        const people = await peopleOf(companyId, { memberIds: [companyMemberId] });
        const person = people.byMember.get(companyMemberId);
        if (!person) throw fail(404, 'Employee not found', 'MEMBER_NOT_FOUND');
        const problem = issueEligibility(person);
        if (problem) throw fail(400, problem.message, 'MEMBER_NOT_ELIGIBLE', { eligibility: problem.code });
        return person;
    }

    /** Department notes for people: the team's department differs from their primary one. Nothing is changed. */
    private static async departmentNotes(companyId: string, team: any, people: Person[]): Promise<Map<string, string>> {
        const notes = new Map<string, string>();
        if (!team.organizationDepartmentId || !people.length) return notes;
        const teamDepartment = String(team.organizationDepartmentId);
        const memberships: any[] = await DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: { $in: people.map((p) => toOid(p.companyMemberId)) }, status: 'ACTIVE' })
            .select('companyMemberId departmentId isPrimary').lean();
        const departmentIds = [...new Set(memberships.filter((m) => m.isPrimary).map((m) => String(m.departmentId)))];
        const names = departmentIds.length ? new Map((await Department.find({ _id: { $in: departmentIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean() as any[]).map((d) => [String(d._id), d.name])) : new Map();
        for (const p of people) {
            const own = memberships.filter((m) => String(m.companyMemberId) === p.companyMemberId);
            const inDepartment = own.some((m) => String(m.departmentId) === teamDepartment);
            const primary = own.find((m) => m.isPrimary);
            if (primary && String(primary.departmentId) !== teamDepartment) notes.set(p.companyMemberId, `Primary department is ${names.get(String(primary.departmentId)) ?? 'another department'}. It is not changed.`);
            else if (!inDepartment) notes.set(p.companyMemberId, 'Not a member of this team’s department. No department membership is created.');
        }
        return notes;
    }

    // ── Session primitives for organization transfers and swaps (ORG 6E / 6F) ──────────
    //
    // The caller owns the transaction (DepartmentManagementService.inCompanyTransaction), checks
    // the expected versions first and runs these in order; each one re-reads the team inside the
    // session, so several changes of one team in one transaction never use a stale counter.

    /** The team in the session, after correcting stale position records. */
    static async loadForTransfer(companyId: string, teamId: string, session: ClientSession, actorId: string): Promise<{ team: any; revokedLeads: string[] }> {
        const team = await this.load(companyId, teamId, session);
        const pulled: string[] = [];
        await this.reconcile(team, session, actorId, pulled);
        return { team: pulled.length ? await this.load(companyId, teamId, session) : team, revokedLeads: pulled };
    }

    /** Current team position of a person (null: not in the team), read in the session. */
    static async positionInSession(companyId: string, teamId: string, userId: string, session: ClientSession): Promise<{ position: TeamPosition | null; record: any | null; team: any }> {
        const team = await this.load(companyId, teamId, session);
        const structure = structureOf(team, await this.activeRecords(team, session));
        return { position: positionOfUser(structure, userId), record: structure.recordByUser.get(userId) ?? null, team };
    }

    /**
     * Takes a person out of one team (any position): the transfer's source side. Members who
     * reported to them (operator) go back to the lead; a lead's manager link added by the lead
     * assignment is withdrawn. Other teams and memberships are untouched.
     */
    static async removeInSession(session: ClientSession, companyId: string, teamId: string, person: Person, actorId: string, opts: { reason?: string | null; action: TeamHistoryAction; related?: string | null; demoteTo?: TeamResultingPosition | null }): Promise<{ from: TeamPosition; revokedLeads: string[]; movedReports: number; leadVacated: boolean }> {
        const team = await this.load(companyId, teamId, session);
        const records = await this.activeRecords(team, session);
        const structure = structureOf(team, records);
        const from = positionOfUser(structure, person.userId);
        if (!from) throw fail(409, `${person.name ?? 'This person'} is no longer in ${team.name}. Reload and try again.`, 'NOT_IN_TEAM');
        const record = structure.recordByUser.get(person.userId);
        const update: any = { $set: {}, $addToSet: {}, $pull: {} };
        const revokedLeads: string[] = [];
        let movedReports = 0;
        const demote = opts.demoteTo ?? null;
        if (from === 'TEAM_LEAD') {
            update.$set.leadId = null;
            if (record?.addedToManagers) { update.$pull.managerIds = toOid(person.userId); revokedLeads.push(person.userId); }
            if (demote) update.$addToSet.memberIds = toOid(person.userId);
        }
        if (!demote) update.$pull.memberIds = toOid(person.userId);
        if (from === 'TEAM_OPERATOR' && demote !== 'TEAM_OPERATOR') movedReports = await this.moveReports(session, team, person.companyMemberId, null);
        if (demote) await this.setPosition(session, team, person, demote, actorId, { reason: opts.reason });
        else await this.endPosition(session, team, person.companyMemberId, opts.reason ?? 'Transferred');
        const next = await this.claimPeople(team, undefined, session, await this.compactWith(session, team, update));
        await this.record(session, team, actorId, opts.action, {
            reason: opts.reason, leadershipVersion: next, relatedCompanyMemberId: opts.related ?? null,
            subject: { companyMemberId: person.companyMemberId, fromPosition: from, toPosition: demote, fromReportsTo: record?.reportsToCompanyMemberId ? String(record.reportsToCompanyMemberId) : null, heldSince: record?.assignedAt ?? null },
        });
        return { from, revokedLeads, movedReports, leadVacated: from === 'TEAM_LEAD' };
    }

    /**
     * Gives a person a position in a team: the transfer's destination side. Someone already in the
     * team may only be promoted to lead (leadership swaps); otherwise ALREADY_IN_TEAM. A team with a
     * lead needs `previousLeadPosition` for a new lead (what the current lead continues as).
     */
    static async placeInSession(session: ClientSession, companyId: string, teamId: string, person: Person, position: TeamPosition, actorId: string, opts: {
        reason?: string | null; action: TeamHistoryAction; related?: string | null; reportsTo?: string | null; previousLeadPosition?: TeamResultingPosition | null; allowPromotion?: boolean;
    }): Promise<{ from: TeamPosition | null; replacedLeadUserId: string | null; revokedLeads: string[] }> {
        const problem = issueEligibility(person);
        if (problem) throw fail(400, `${person.name ?? 'This person'}: ${problem.message}`, 'MEMBER_NOT_ELIGIBLE', { eligibility: problem.code });
        const team = await this.load(companyId, teamId, session);
        if (statusOfTeam(team) !== 'ACTIVE') throw fail(400, `${team.name} is not active. Activate it before moving people into it.`, 'TEAM_NOT_ACTIVE');
        const records = await this.activeRecords(team, session);
        const structure = structureOf(team, records);
        const here = positionOfUser(structure, person.userId);
        if (here && !(opts.allowPromotion && position === 'TEAM_LEAD' && here !== 'TEAM_LEAD')) {
            throw fail(409, `${person.name ?? 'This person'} is already in ${team.name}.`, 'ALREADY_IN_TEAM');
        }
        if (position === 'TEAM_MEMBER' && opts.reportsTo) await this.assertOperator(companyId, team, records, opts.reportsTo, person.companyMemberId);
        const update: any = { $set: {}, $addToSet: {}, $pull: {} };
        const revokedLeads: string[] = [];
        let replaced: string | null = null;
        if (position === 'TEAM_LEAD') {
            const previousLead = structure.leadUserId;
            if (previousLead && previousLead !== person.userId) {
                if (!opts.previousLeadPosition) throw fail(409, `${team.name} already has a lead. Choose what the current lead continues as.`, 'LEAD_EXISTS');
                const old = (await peopleOf(companyId, { userIds: [previousLead] })).byUser.get(previousLead);
                const oldRecord = structure.recordByUser.get(previousLead);
                if (oldRecord?.addedToManagers) { update.$pull.managerIds = toOid(previousLead); revokedLeads.push(previousLead); }
                if (old && !old.issue) { update.$addToSet.memberIds = toOid(previousLead); await this.setPosition(session, team, old, opts.previousLeadPosition, actorId, { reason: opts.reason }); }
                else { if (old) await this.endPosition(session, team, old.companyMemberId, 'Lead replaced'); update.$pull.memberIds = toOid(previousLead); }
                replaced = previousLead;
            }
            if (here === 'TEAM_OPERATOR') await this.moveReports(session, team, person.companyMemberId, null);
            update.$set.leadId = toOid(person.userId);
            const addedToManagers = !(team.managerIds ?? []).map(String).includes(person.userId);
            if (addedToManagers) update.$addToSet.managerIds = toOid(person.userId);
            await this.setPosition(session, team, person, 'TEAM_LEAD', actorId, { reason: opts.reason, addedToManagers });
        } else {
            update.$addToSet.memberIds = toOid(person.userId);
            await this.setPosition(session, team, person, position, actorId, { reason: opts.reason, reportsTo: opts.reportsTo ?? null });
        }
        // $pull and $addToSet of the same array cannot share one update (compactWith applies $pull first).
        if (update.$pull.memberIds && update.$addToSet.memberIds && String(update.$pull.memberIds) === String(update.$addToSet.memberIds)) delete update.$pull.memberIds;
        const next = await this.claimPeople(team, undefined, session, await this.compactWith(session, team, update));
        await this.record(session, team, actorId, opts.action, {
            reason: opts.reason, leadershipVersion: next, relatedCompanyMemberId: opts.related ?? null,
            subject: { companyMemberId: person.companyMemberId, fromPosition: here, toPosition: position, toReportsTo: opts.reportsTo ?? null },
        });
        return { from: here, replacedLeadUserId: replaced, revokedLeads };
    }

    /** Moves a whole team to another department in the session (its id, people, projects and policies stay). */
    static async moveTeamInSession(session: ClientSession, companyId: string, teamId: string, departmentId: string, expectedVersion: number, actorId: string, reason: string | null, action: TeamHistoryAction = 'TEAM_TRANSFERRED'): Promise<{ from: string | null; to: string }> {
        const team = await this.load(companyId, teamId, session);
        if (team.isArchived) throw fail(400, 'Restore this team before moving it', 'INVALID_STATUS');
        const from = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
        if (from === departmentId) throw fail(409, 'The team is already in this department', 'SAME_DEPARTMENT');
        await this.activeDepartment(companyId, departmentId, session);
        const next = await this.writeTeam(team, expectedVersion, { organizationDepartmentId: toOid(departmentId) }, actorId, session);
        await this.record(session, team, actorId, action, { reason, version: next, departmentId, changes: [{ field: 'department', from, to: departmentId }] });
        return { from, to: departmentId };
    }

    /** After a committed transfer: scopes, manager access of leads who lost a team, events. */
    static async afterTransfer(companyId: string, teamIds: string[], affectedUserIds: string[], revokedLeads: { userId: string; teamId: string }[]): Promise<void> {
        const teams: any[] = teamIds.length ? await Team.find({ _id: { $in: [...new Set(teamIds)].map(toOid) }, companyId: toOid(companyId) }).lean() : [];
        await TeamService.invalidateTeamScopes(companyId, teams, [...affectedUserIds, ...revokedLeads.map((r) => r.userId)]).catch(() => undefined);
        if (revokedLeads.length) {
            const { FeatureRevocationService } = await import('../../companyadmin/settings/feature-revocation.service.js');
            await Promise.all(revokedLeads.map((r) => FeatureRevocationService.revokeManagerAccess(companyId, r.userId, 'REVOKE_TEAM', r.teamId, undefined, 'No longer the team lead (transfer)').catch(() => undefined)));
        }
    }

    // ── Reads ──────────────────────────────────────────────────────────────────

    static async list(companyId: string, query: {
        search?: string; status?: TeamStatus[]; departmentId?: string; includeSubdepartments?: boolean; unmapped?: boolean;
        lead?: 'VACANT' | 'ASSIGNED'; page?: number; limit?: number;
    }, canManage: boolean): Promise<TeamOrgListResponse> {
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const filter = await this.listFilter(companyId, query);
        const [teams, total] = await Promise.all([
            Team.find(filter).select('name code description color icon sortOrder isActive isArchived version leadershipVersion organizationDepartmentId departmentName leadId memberIds projectIds createdAt updatedAt')
                .sort({ sortOrder: 1, name: 1, _id: 1 }).collation({ locale: 'en', strength: 2 }).skip(skip).limit(limit).lean(),
            Team.countDocuments(filter),
        ]);
        return { items: await summarize(companyId, teams, canManage), pagination: pagination(page, limit, total) };
    }

    /** The list filter (ORG 6B: shared by the list and the filtered statistics). */
    private static async listFilter(companyId: string, query: {
        search?: string; status?: TeamStatus[]; departmentId?: string; includeSubdepartments?: boolean; unmapped?: boolean; lead?: 'VACANT' | 'ASSIGNED';
    }): Promise<Record<string, unknown>> {
        const and: Record<string, unknown>[] = [{ companyId: toOid(companyId) }];
        const statuses = query.status?.length ? query.status : ['ACTIVE', 'INACTIVE'];
        and.push({ $or: statuses.map((s) => s === 'ARCHIVED' ? { isArchived: true } : s === 'INACTIVE' ? { ...LIVE, isActive: false } : { ...LIVE, isActive: { $ne: false } }) });
        if (query.departmentId && isObjectId(query.departmentId)) {
            let ids = [query.departmentId];
            if (query.includeSubdepartments) {
                const links: any[] = await Department.find({ companyId: toOid(companyId) }).select('_id parentDepartmentId status name code').lean();
                ids = [query.departmentId, ...descendantsOf(links.map((l) => ({ id: String(l._id), parentId: l.parentDepartmentId ? String(l.parentDepartmentId) : null, status: l.status, name: l.name, code: l.code ?? null })), query.departmentId).map((d) => d.id)];
            }
            and.push({ organizationDepartmentId: { $in: ids.map(toOid) } });
        } else if (query.unmapped) {
            and.push({ organizationDepartmentId: { $in: [null] } });
        }
        if (query.search?.trim()) {
            const regex = buildSearchRegex(query.search);
            and.push({ $or: [{ name: regex }, { code: regex }] });
        }
        if (query.lead) {
            const ineffective = await this.ineffectiveLeads(companyId);
            and.push(query.lead === 'VACANT'
                ? { $or: [{ leadId: null }, { leadId: { $in: ineffective.map(toOid) } }] }
                : { leadId: { $ne: null, $nin: ineffective.map(toOid) } });
        }
        return { $and: and };
    }

    /** Users who lead a live team but cannot lead (suspended, removed, deactivated). */
    private static async ineffectiveLeads(companyId: string): Promise<string[]> {
        const leadIds = (await Team.distinct('leadId', { companyId: toOid(companyId), ...LIVE, leadId: { $ne: null } })).map(String);
        if (!leadIds.length) return [];
        const people = await peopleOf(companyId, { userIds: leadIds });
        return leadIds.filter((id) => { const p = people.byUser.get(id); return !p || Boolean(p.issue) || p.memberType === 'CLIENT'; });
    }

    /**
     * ORG 6B: statistics of the teams the dashboard filters select (department, sub-departments,
     * unmapped, search, status). Without filters: the whole company, as stats().
     */
    static async filteredStats(companyId: string, query: { search?: string; status?: TeamStatus[]; departmentId?: string; includeSubdepartments?: boolean; unmapped?: boolean }): Promise<TeamStatsView> {
        const hasFilter = Boolean(query.search?.trim() || query.departmentId || query.unmapped || query.status?.length);
        if (!hasFilter) return { ...(await this.stats(companyId)), filtered: false };
        const company = toOid(companyId);
        // Counts over all statuses of the selection; `total` excludes archived as stats() does.
        const filter = await this.listFilter(companyId, { ...query, status: query.status?.length ? query.status : ['ACTIVE', 'INACTIVE', 'ARCHIVED'] });
        // ORG 7A: one aggregation over the whole selection (no sample, no document transfer).
        const ineffective = (await this.ineffectiveLeads(companyId)).map(toOid);
        const live = { isArchived: { $ne: true } };
        const [facets] = await Team.aggregate([
            { $match: filter },
            {
                $facet: {
                    counts: [{
                        $group: {
                            _id: null,
                            all: { $sum: 1 },
                            live: { $sum: { $cond: [{ $ne: ['$isArchived', true] }, 1, 0] } },
                            inactive: { $sum: { $cond: [{ $and: [{ $ne: ['$isArchived', true] }, { $eq: ['$isActive', false] }] }, 1, 0] } },
                            unmapped: { $sum: { $cond: [{ $and: [{ $ne: ['$isArchived', true] }, { $not: [{ $ifNull: ['$organizationDepartmentId', false] }] }] }, 1, 0] } },
                            withLead: { $sum: { $cond: [{ $and: [{ $ne: ['$isArchived', true] }, { $ifNull: ['$leadId', false] }, { $not: [{ $in: ['$leadId', ineffective] }] }] }, 1, 0] } },
                            people: { $sum: { $cond: [{ $ne: ['$isArchived', true] }, { $size: { $ifNull: ['$memberIds', []] } }, 0] } },
                        },
                    }],
                    projects: [{ $match: live }, { $unwind: '$projectIds' }, { $group: { _id: '$projectIds' } }, { $count: 'n' }],
                    operators: [
                        { $match: live },
                        { $lookup: { from: TeamMembership.collection.name, let: { teamId: '$_id' }, pipeline: [
                            { $match: { $expr: { $and: [{ $eq: ['$teamId', '$$teamId'] }, { $eq: ['$companyId', company] }, { $eq: ['$status', 'ACTIVE'] }, { $eq: ['$position', 'TEAM_OPERATOR'] }] } } },
                            { $count: 'n' },
                        ], as: 'ops' } },
                        { $group: { _id: null, n: { $sum: { $ifNull: [{ $arrayElemAt: ['$ops.n', 0] }, 0] } } } },
                    ],
                },
            },
        ]);
        const c = facets?.counts?.[0] ?? { all: 0, live: 0, inactive: 0, unmapped: 0, withLead: 0, people: 0 };
        const operators = facets?.operators?.[0]?.n ?? 0;
        return {
            total: c.live, active: c.live - c.inactive, inactive: c.inactive, archived: c.all - c.live,
            unmapped: c.unmapped,
            withLead: c.withLead, withoutLead: c.live - c.withLead, operators, members: Math.max(0, c.people - operators),
            linkedProjects: facets?.projects?.[0]?.n ?? 0, filtered: true,
        };
    }

    static async stats(companyId: string): Promise<TeamStatsView> {
        const company = toOid(companyId);
        const [byStatus, liveIds, ineffective] = await Promise.all([
            Team.aggregate([
                { $match: { companyId: company } },
                {
                    $group: {
                        _id: null,
                        total: { $sum: { $cond: [{ $ne: ['$isArchived', true] }, 1, 0] } },
                        archived: { $sum: { $cond: [{ $eq: ['$isArchived', true] }, 1, 0] } },
                        inactive: { $sum: { $cond: [{ $and: [{ $ne: ['$isArchived', true] }, { $eq: ['$isActive', false] }] }, 1, 0] } },
                        unmapped: { $sum: { $cond: [{ $and: [{ $ne: ['$isArchived', true] }, { $not: [{ $ifNull: ['$organizationDepartmentId', false] }] }] }, 1, 0] } },
                        withLeadRaw: { $sum: { $cond: [{ $and: [{ $ne: ['$isArchived', true] }, { $ifNull: ['$leadId', false] }] }, 1, 0] } },
                        members: { $sum: { $cond: [{ $ne: ['$isArchived', true] }, { $size: { $ifNull: ['$memberIds', []] } }, 0] } },
                    },
                },
            ]),
            Team.distinct('_id', { companyId: company, ...LIVE }),
            this.ineffectiveLeads(companyId),
        ]);
        const s = byStatus[0] ?? { total: 0, archived: 0, inactive: 0, unmapped: 0, withLeadRaw: 0, members: 0 };
        const [ineffectiveTeams, operators, projectIds] = await Promise.all([
            ineffective.length ? Team.countDocuments({ companyId: company, ...LIVE, leadId: { $in: ineffective.map(toOid) } }) : Promise.resolve(0),
            liveIds.length ? TeamMembership.countDocuments({ companyId: company, teamId: { $in: liveIds }, status: 'ACTIVE', position: 'TEAM_OPERATOR' }) : Promise.resolve(0),
            Team.distinct('projectIds', { companyId: company, ...LIVE }),
        ]);
        const withLead = s.withLeadRaw - ineffectiveTeams;
        return {
            total: s.total, active: s.total - s.inactive, inactive: s.inactive, archived: s.archived, unmapped: s.unmapped,
            withLead, withoutLead: s.total - withLead, operators, members: Math.max(0, s.members - operators),
            linkedProjects: (projectIds as unknown[]).length,
        };
    }

    static async detail(companyId: string, teamId: string, canManage: boolean): Promise<TeamOrgDetail | null> {
        if (!isObjectId(teamId)) return null;
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).lean();
        if (!team) return null;
        const [summary] = await summarize(companyId, [team], canManage);
        const names = await userNames([team.createdBy && String(team.createdBy), team.updatedBy && String(team.updatedBy)]);
        const departmentPath: { id: string; name: string }[] = [];
        if (team.organizationDepartmentId) {
            const all: any[] = await Department.find({ companyId: toOid(companyId) }).select('name parentDepartmentId').lean();
            const byId = new Map(all.map((d) => [String(d._id), d]));
            let current = byId.get(String(team.organizationDepartmentId));
            for (let guard = 0; current && guard < 50; guard++) {
                departmentPath.unshift({ id: String(current._id), name: current.name });
                current = current.parentDepartmentId ? byId.get(String(current.parentDepartmentId)) : undefined;
            }
        }
        return {
            ...summary,
            createdBy: team.createdBy ? { companyMemberId: '', name: names.get(String(team.createdBy)) ?? null } : null,
            updatedBy: team.updatedBy ? { companyMemberId: '', name: names.get(String(team.updatedBy)) ?? null } : null,
            departmentPath,
        };
    }

    /** Lead, operators, a page of members (searchable), vacancy, previous leads. */
    static async positions(companyId: string, teamId: string, query: { page?: number; limit?: number; search?: string }, canManage: boolean): Promise<TeamPositionsResponse | null> {
        if (!isObjectId(teamId)) return null;
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).select('name isActive isArchived version leadershipVersion leadId memberIds companyId').lean();
        if (!team) return null;
        const records: any[] = await this.activeRecords(team);
        const structure = structureOf(team, records);
        const { page, limit, skip } = pageOf(query.page, query.limit, 25);
        const userMatch: Record<string, unknown> = { _id: { $in: structure.plainMemberUserIds.map(toOid) } };
        if (query.search?.trim()) userMatch.name = buildSearchRegex(query.search);
        const [pageUsers, memberTotal] = structure.plainMemberUserIds.length
            ? await Promise.all([
                User.find(userMatch).select('_id').sort({ name: 1, _id: 1 }).collation({ locale: 'en', strength: 2 }).skip(skip).limit(limit).lean(),
                User.countDocuments(userMatch),
            ])
            : [[], 0];
        const shownUsers = [...(structure.leadUserId ? [structure.leadUserId] : []), ...structure.operatorUserIds, ...(pageUsers as any[]).map((u) => String(u._id))];
        const reportsTo = records.filter((r) => r.reportsToCompanyMemberId).map((r) => String(r.reportsToCompanyMemberId));
        const people = await peopleOf(companyId, { userIds: shownUsers, memberIds: reportsTo });
        const [designations, assigners] = await Promise.all([
            designationNames(companyId, [...people.byUser.values()].map((p) => p.designationId)),
            userNames(records.map((r) => r.assignedBy && String(r.assignedBy))),
        ]);
        const names = { designation: designations, user: assigners, member: people.byMember };
        const reportsCount = new Map<string, number>();
        for (const uid of structure.plainMemberUserIds) {
            const to = structure.recordByUser.get(uid)?.reportsToCompanyMemberId;
            if (to) reportsCount.set(String(to), (reportsCount.get(String(to)) ?? 0) + 1);
        }
        const view = (uid: string, position: TeamPosition): TeamPositionView => {
            const person = people.byUser.get(uid);
            return positionView(person, uid, position, structure.recordByUser.get(uid), names, person ? reportsCount.get(person.companyMemberId) ?? 0 : 0);
        };
        const lead = structure.leadUserId ? view(structure.leadUserId, 'TEAM_LEAD') : null;
        const status = statusOfTeam(team);
        return {
            team: { id: String(team._id), name: team.name, status, version: team.version ?? 0 },
            leadershipVersion: team.leadershipVersion ?? 0,
            lead,
            vacancy: { leadVacant: !lead || lead.status !== 'ACTIVE', reason: !lead ? 'NO_LEAD' : lead.status !== 'ACTIVE' ? 'LEAD_NOT_EFFECTIVE' : null },
            operators: structure.operatorUserIds.map((uid) => view(uid, 'TEAM_OPERATOR')).sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? ''))),
            members: { items: (pageUsers as any[]).map((u) => view(String(u._id), 'TEAM_MEMBER')), pagination: pagination(page, limit, memberTotal as number) },
            previousLeads: await this.previousLeads(companyId, team),
            actions: teamActions(status, canManage),
        };
    }

    private static async previousLeads(companyId: string, team: any): Promise<PreviousTeamLeadView[]> {
        const rows: any[] = await TeamHistory.find({
            companyId: toOid(companyId), teamId: team._id,
            $or: [{ action: 'LEAD_REPLACED' }, { action: 'LEAD_REMOVED' }, { action: 'MEMBER_REMOVED', 'subject.fromPosition': 'TEAM_LEAD' }],
        }).sort({ createdAt: -1, _id: -1 }).limit(10).lean();
        const memberIds = rows.map((r) => (r.action === 'LEAD_REPLACED' ? r.relatedCompanyMemberId : r.subject?.companyMemberId)).filter(Boolean);
        const [people, actors] = await Promise.all([peopleOf(companyId, { memberIds }), userNames(rows.map((r) => r.actorId && String(r.actorId)))]);
        return rows.map((r) => {
            const id = r.action === 'LEAD_REPLACED' ? r.relatedCompanyMemberId : r.subject?.companyMemberId;
            const person = id ? people.byMember.get(String(id)) : undefined;
            const since = r.action === 'LEAD_REPLACED' ? (r.changes ?? []).find((c: any) => c.field === 'previousLeadSince')?.from ?? null : r.subject?.heldSince ?? null;
            const became = r.action === 'LEAD_REPLACED' ? (r.changes ?? []).find((c: any) => c.field === 'previousLeadPosition')?.to ?? null : r.subject?.toPosition ?? null;
            return {
                companyMemberId: id ? String(id) : null, name: person?.name ?? null, avatar: person?.avatar ?? null,
                since: since ? iso(since) : null, until: iso(r.createdAt),
                endedBy: r.actorId ? { companyMemberId: '', name: actors.get(String(r.actorId)) ?? null } : null,
                becamePosition: became, reason: r.reason ?? null,
            };
        });
    }

    /** Department head → lead → operators (with their members) → members reporting to the lead. */
    static async reporting(companyId: string, teamId: string): Promise<TeamReportingResponse | null> {
        const positions = await this.positions(companyId, teamId, { limit: MAX_PAGE }, false);
        if (!positions) return null;
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).select('organizationDepartmentId leadId memberIds companyId').lean();
        const records: any[] = await this.activeRecords(team);
        const structure = structureOf(team, records);
        let departmentHead: TeamReportingResponse['departmentHead'] = null;
        if (team.organizationDepartmentId) {
            const head: any = await DepartmentMembership.findOne({ companyId: toOid(companyId), departmentId: team.organizationDepartmentId, status: 'ACTIVE', organizationalPosition: 'HEAD' }).select('companyMemberId').lean();
            if (head) {
                const people = await peopleOf(companyId, { memberIds: [head.companyMemberId] });
                const p = people.byMember.get(String(head.companyMemberId));
                if (p && !p.issue) departmentHead = { companyMemberId: p.companyMemberId, name: p.name, avatar: p.avatar };
            }
        }
        // Every member (not only one page) grouped by reporting person; lists are capped for display.
        const people = await peopleOf(companyId, { userIds: structure.plainMemberUserIds });
        const designations = await designationNames(companyId, [...people.byUser.values()].map((p) => p.designationId));
        const names = { designation: designations, user: new Map<string, string | null>(), member: people.byMember };
        const operatorIds = new Set(positions.operators.map((o) => o.companyMemberId));
        const byOperator = new Map<string, TeamPositionView[]>();
        const direct: TeamPositionView[] = [];
        for (const uid of structure.plainMemberUserIds) {
            const record = structure.recordByUser.get(uid);
            const v = positionView(people.byUser.get(uid), uid, 'TEAM_MEMBER', record, names);
            const to = record?.reportsToCompanyMemberId ? String(record.reportsToCompanyMemberId) : null;
            if (to && operatorIds.has(to)) (byOperator.get(to) ?? byOperator.set(to, []).get(to)!).push(v);
            else direct.push(v);
        }
        const byName = (a: TeamPositionView, b: TeamPositionView) => String(a.name ?? '').localeCompare(String(b.name ?? ''));
        return {
            departmentHead,
            lead: positions.lead,
            operators: positions.operators.map((o) => {
                const reports = (byOperator.get(o.companyMemberId) ?? []).sort(byName);
                return { ...o, reports: reports.slice(0, 50), reportsTotal: reports.length };
            }),
            directToLead: direct.sort(byName).slice(0, 50),
            directToLeadTotal: direct.length,
            leadershipVersion: positions.leadershipVersion,
        };
    }

    /**
     * Employees for a team position: server-side search, filters (department, designation, another
     * team) and pages, with the reason each one can or cannot be chosen.
     */
    static async eligible(companyId: string, teamId: string, query: {
        search?: string; page?: number; limit?: number; position?: TeamPosition; departmentId?: string; designationId?: string; inTeamId?: string;
    }): Promise<{ items: EligibleTeamMemberView[]; pagination: PaginationMeta; teamStatus: TeamStatus } | null> {
        if (!isObjectId(teamId)) return null;
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).select('isActive isArchived leadId memberIds organizationDepartmentId companyId').lean();
        if (!team) return null;
        const purpose: TeamPosition = query.position ?? 'TEAM_MEMBER';
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const match: Record<string, unknown> = { companyId: toOid(companyId), memberType: { $ne: 'CLIENT' }, status: { $in: ['ACTIVE', 'SUSPENDED'] } };
        if (query.designationId && isObjectId(query.designationId)) match.designationId = toOid(query.designationId);
        if (query.departmentId && isObjectId(query.departmentId)) {
            const ids = await DepartmentMembership.distinct('companyMemberId', { companyId: toOid(companyId), departmentId: toOid(query.departmentId), status: 'ACTIVE' });
            match._id = { $in: ids };
        }
        if (query.inTeamId && isObjectId(query.inTeamId)) {
            const other: any = await Team.findOne({ _id: toOid(query.inTeamId), companyId: toOid(companyId) }).select('leadId memberIds').lean();
            match.userId = { $in: other ? [...(other.memberIds ?? []), ...(other.leadId ? [other.leadId] : [])] : [] };
        }
        const userMatch: Record<string, unknown> = { accountStatus: { $ne: 'DELETED' } };
        if (query.search?.trim()) userMatch.name = buildSearchRegex(query.search);
        const [result] = await CompanyMember.aggregate([
            { $match: match },
            { $lookup: { from: User.collection.collectionName, let: { uid: '$userId' }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$uid'] } } }, { $match: userMatch }, { $project: { name: 1 } }], as: 'user' } },
            { $unwind: '$user' },
            { $sort: { 'user.name': 1, _id: 1 } },
            { $facet: { items: [{ $skip: skip }, { $limit: limit }, { $project: { _id: 1 } }], total: [{ $count: 'n' }] } },
        ]).collation({ locale: 'en', strength: 2 });
        const ids: string[] = (result?.items ?? []).map((m: any) => String(m._id));
        const total: number = result?.total?.[0]?.n ?? 0;
        const people = await peopleOf(companyId, { memberIds: ids });
        const list = ids.map((id) => people.byMember.get(id)).filter((p): p is Person => Boolean(p));
        const userOids = list.map((p) => toOid(p.userId));
        const [records, otherTeams, designations, notes, primaries] = await Promise.all([
            this.activeRecords(team),
            userOids.length ? Team.aggregate([
                { $match: { companyId: toOid(companyId), ...LIVE, _id: { $ne: team._id }, $or: [{ memberIds: { $in: userOids } }, { leadId: { $in: userOids } }] } },
                { $project: { name: 1, leadId: 1, memberIds: { $setIntersection: [{ $ifNull: ['$memberIds', []] }, userOids] } } },
                { $limit: 500 },
            ]) : Promise.resolve([]),
            designationNames(companyId, list.map((p) => p.designationId)),
            this.departmentNotes(companyId, team, list),
            DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: { $in: ids.map(toOid) }, status: 'ACTIVE', isPrimary: true }).select('companyMemberId departmentId').lean(),
        ]);
        const otherOperatorRecords: any[] = (otherTeams as any[]).length
            ? await TeamMembership.find({ companyId: toOid(companyId), teamId: { $in: (otherTeams as any[]).map((t) => t._id) }, userId: { $in: userOids }, status: 'ACTIVE', position: 'TEAM_OPERATOR' }).select('teamId userId').lean()
            : [];
        const primaryNames = new Map((await Department.find({ _id: { $in: (primaries as any[]).map((m) => m.departmentId) }, companyId: toOid(companyId) }).select('name').lean() as any[]).map((d) => [String(d._id), d.name]));
        const primaryOf = new Map((primaries as any[]).map((m) => [String(m.companyMemberId), String(m.departmentId)]));
        const structure = structureOf(team, records);
        const teamActive = statusOfTeam(team) === 'ACTIVE';
        const items = list.map((p): EligibleTeamMemberView => {
            const here = positionOfUser(structure, p.userId);
            const others = (otherTeams as any[]).filter((t) => String(t.leadId) === p.userId || (t.memberIds ?? []).some((m: any) => String(m) === p.userId)).map((t) => ({
                teamId: String(t._id), teamName: t.name,
                position: (String(t.leadId) === p.userId ? 'TEAM_LEAD' : otherOperatorRecords.some((r) => String(r.teamId) === String(t._id) && String(r.userId) === p.userId) ? 'TEAM_OPERATOR' : 'TEAM_MEMBER') as TeamPosition,
            }));
            const problem = issueEligibility(p);
            let eligibility: TeamEligibility = 'ELIGIBLE';
            let message: string;
            if (!teamActive) { eligibility = 'TEAM_NOT_ACTIVE'; message = 'Activate the team before assigning people.'; }
            else if (problem) { eligibility = problem.code; message = problem.message; }
            else if (here === 'TEAM_LEAD') { eligibility = 'ALREADY_LEAD'; message = 'Already the team lead.'; }
            else if (purpose === 'TEAM_MEMBER' && here) { eligibility = 'ALREADY_IN_TEAM'; message = `Already the ${POSITION_TITLE[here]} of this team.`; }
            else if (purpose === 'TEAM_OPERATOR' && here === 'TEAM_OPERATOR') { eligibility = 'ALREADY_OPERATOR'; message = 'Already an operator of this team.'; }
            else if (here) message = `${here === 'TEAM_OPERATOR' ? 'Operator' : 'Member'} of this team. Will become the ${POSITION_TITLE[purpose]}.`;
            else message = `Not in this team yet: will join as ${POSITION_TITLE[purpose]}.`;
            const primaryId = primaryOf.get(p.companyMemberId);
            return {
                companyMemberId: p.companyMemberId, name: p.name, avatar: p.avatar,
                designation: p.designationId ? designations.get(p.designationId) ?? null : null,
                primaryDepartment: primaryId ? { id: primaryId, name: primaryNames.get(primaryId) ?? 'Department' } : null,
                positionHere: here, otherTeams: others.slice(0, 3), otherTeamCount: others.length,
                eligible: eligibility === 'ELIGIBLE', eligibility, message, departmentNote: notes.get(p.companyMemberId) ?? null,
            };
        });
        return { items, pagination: pagination(page, limit, total), teamStatus: statusOfTeam(team) };
    }

    /** Impact preview for linking, deactivating or archiving (and department conflicts with ?departmentId=). */
    static async dependencies(companyId: string, teamId: string, departmentId?: string): Promise<TeamDependenciesView | null> {
        if (!isObjectId(teamId)) return null;
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).lean();
        if (!team) return null;
        const records: any[] = await this.activeRecords(team);
        const structure = structureOf(team, records);
        const everyone = [...(structure.leadUserId ? [structure.leadUserId] : []), ...structure.memberUserIds];
        const people = await peopleOf(companyId, { userIds: everyone });
        const [summary] = await summarize(companyId, [team], false);
        const projectIds = (team.projectIds ?? []);
        const [projects, managerAssignments] = await Promise.all([
            projectIds.length ? Project.find({ _id: { $in: projectIds }, companyId: toOid(companyId), deletedAt: null }).select('name').sort({ name: 1 }).limit(10).lean() : Promise.resolve([]),
            import('../../manager/models/manager-assignment.model.js').then(({ ManagerAssignment }) => ManagerAssignment.countDocuments({ companyId: toOid(companyId), teamId: team._id, isActive: true })).catch(() => 0),
        ]);
        const projectTotal = projectIds.length ? await Project.countDocuments({ _id: { $in: projectIds }, companyId: toOid(companyId), deletedAt: null }) : 0;
        const membersShown = everyone.slice(0, PREVIEW).map((uid) => ({ companyMemberId: people.byUser.get(uid)?.companyMemberId ?? '', name: people.byUser.get(uid)?.name ?? null, position: positionOfUser(structure, uid)! }));
        let departmentConflicts: TeamDependenciesView['departmentConflicts'] = null;
        if (departmentId && isObjectId(departmentId)) {
            const department: any = await Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) }).select('name').lean();
            if (department) {
                const all = [...people.byUser.values()];
                const memberships: any[] = all.length ? await DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: { $in: all.map((p) => toOid(p.companyMemberId)) }, status: 'ACTIVE' }).select('companyMemberId departmentId isPrimary').lean() : [];
                const primaryIds = [...new Set(memberships.filter((m) => m.isPrimary).map((m) => String(m.departmentId)))];
                const names = primaryIds.length ? new Map((await Department.find({ _id: { $in: primaryIds.map(toOid) } }).select('name').lean() as any[]).map((d) => [String(d._id), d.name])) : new Map();
                let notIn = 0; let elsewhere = 0;
                const samples: NonNullable<TeamDependenciesView['departmentConflicts']>['samples'] = [];
                for (const p of all) {
                    const own = memberships.filter((m) => String(m.companyMemberId) === p.companyMemberId);
                    const inDepartment = own.some((m) => String(m.departmentId) === departmentId);
                    const primary = own.find((m) => m.isPrimary);
                    const primaryElsewhere = Boolean(primary) && String(primary.departmentId) !== departmentId;
                    if (!inDepartment) notIn++;
                    if (primaryElsewhere) elsewhere++;
                    if ((!inDepartment || primaryElsewhere) && samples.length < PREVIEW) samples.push({ companyMemberId: p.companyMemberId, name: p.name, primaryDepartment: primary ? names.get(String(primary.departmentId)) ?? null : null, inDepartment });
                }
                departmentConflicts = { departmentId, departmentName: department.name, notInDepartment: notIn, primaryElsewhere: elsewhere, samples };
            }
        }
        return {
            team: { id: String(team._id), name: team.name, status: statusOfTeam(team), version: team.version ?? 0 },
            lead: summary.lead,
            operatorCount: summary.operatorCount,
            memberCount: summary.memberCount,
            members: { items: membersShown, total: everyone.length, truncated: everyone.length > PREVIEW },
            projects: { total: projectTotal, items: (projects as any[]).map((p) => ({ id: String(p._id), name: p.name })), truncated: projectTotal > (projects as any[]).length },
            managerCount: (team.managerIds ?? []).length,
            managerAssignments: managerAssignments as number,
            department: summary.department,
            departmentConflicts,
        };
    }

    static async history(companyId: string, teamId: string, query: { page?: number; limit?: number; positionsOnly?: boolean }): Promise<{ items: TeamHistoryEntryView[]; pagination: PaginationMeta } | null> {
        if (!isObjectId(teamId)) return null;
        if (!(await Team.exists({ _id: toOid(teamId), companyId: toOid(companyId) }))) return null;
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const filter: Record<string, unknown> = { companyId: toOid(companyId), teamId: toOid(teamId) };
        if (query.positionsOnly) filter.action = { $in: ['LEAD_ASSIGNED', 'LEAD_REPLACED', 'LEAD_REMOVED', 'OPERATOR_ASSIGNED', 'POSITION_CHANGED', 'MEMBER_ADDED', 'MEMBER_REMOVED', 'BULK_ASSIGNED', 'REPORTING_CHANGED'] };
        const [rows, total] = await Promise.all([
            TeamHistory.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
            TeamHistory.countDocuments(filter),
        ]);
        const memberIds = (rows as any[]).flatMap((r) => [r.subject?.companyMemberId, r.subject?.fromReportsTo, r.subject?.toReportsTo, r.relatedCompanyMemberId, ...(r.bulk?.companyMemberIds ?? []).slice(0, 10)]).filter(Boolean);
        const departmentIds = (rows as any[]).flatMap((r) => (r.changes ?? []).filter((c: any) => c.field === 'department').flatMap((c: any) => [c.from, c.to])).filter((x) => x && isObjectId(String(x)));
        const [people, actors, departments] = await Promise.all([
            peopleOf(companyId, { memberIds }),
            userNames((rows as any[]).map((r) => r.actorId && String(r.actorId))),
            departmentIds.length ? Department.find({ _id: { $in: departmentIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean() : Promise.resolve([]),
        ]);
        const departmentName = new Map((departments as any[]).map((d) => [String(d._id), d.name]));
        const ref = (id: unknown) => (id ? personRef(people.byMember.get(String(id)), String(id)) : null);
        const items = (rows as any[]).map((r): TeamHistoryEntryView => {
            const depChange = (r.changes ?? []).find((c: any) => c.field === 'department');
            return {
                id: String(r._id), action: r.action,
                actor: { id: r.actorId ? String(r.actorId) : null, name: r.actorId ? actors.get(String(r.actorId)) ?? null : null },
                createdAt: iso(r.createdAt), reason: r.reason ?? null, version: r.version ?? 0, leadershipVersion: r.leadershipVersion ?? 0,
                changes: (r.changes ?? []).filter((c: any) => c.field !== 'department' && c.field !== 'previousLeadSince'),
                subject: r.subject ? {
                    companyMemberId: r.subject.companyMemberId ? String(r.subject.companyMemberId) : null,
                    name: r.subject.companyMemberId ? people.byMember.get(String(r.subject.companyMemberId))?.name ?? null : null,
                    fromPosition: r.subject.fromPosition ?? null, toPosition: r.subject.toPosition ?? null,
                    fromReportsTo: ref(r.subject.fromReportsTo), toReportsTo: ref(r.subject.toReportsTo),
                } : null,
                related: ref(r.relatedCompanyMemberId),
                bulk: r.bulk ? { count: r.bulk.count ?? 0, names: (r.bulk.companyMemberIds ?? []).slice(0, 10).map((id: any) => people.byMember.get(String(id))?.name).filter(Boolean) } : null,
                department: depChange ? {
                    from: depChange.from ? { id: String(depChange.from), name: departmentName.get(String(depChange.from)) ?? null } : null,
                    to: depChange.to ? { id: String(depChange.to), name: departmentName.get(String(depChange.to)) ?? null } : null,
                } : null,
            };
        });
        return { items, pagination: pagination(page, limit, total) };
    }

    /** The caller's own teams: position, department, lead, reporting person, since when. */
    static async myTeams(companyId: string, userId: string): Promise<MyTeamEntry[]> {
        const uid = toOid(userId);
        const teams: any[] = await Team.find({ companyId: toOid(companyId), ...LIVE, $or: [{ leadId: uid }, { memberIds: uid }] })
            .select('name code isActive isArchived color icon organizationDepartmentId leadId memberIds companyId').sort({ name: 1 }).limit(100).lean();
        if (!teams.length) return [];
        const records: any[] = await TeamMembership.find({ companyId: toOid(companyId), teamId: { $in: teams.map((t) => t._id) }, status: 'ACTIVE' })
            .select('teamId userId companyMemberId position assignedAt reportsToCompanyMemberId status').lean();
        const own = records.filter((r) => String(r.userId) === userId);
        const people = await peopleOf(companyId, {
            userIds: teams.map((t) => t.leadId).filter(Boolean),
            memberIds: own.map((r) => r.reportsToCompanyMemberId).filter(Boolean),
        });
        const departmentIds = [...new Set(teams.map((t) => t.organizationDepartmentId && String(t.organizationDepartmentId)).filter(Boolean))] as string[];
        const departments = departmentIds.length ? new Map((await Department.find({ _id: { $in: departmentIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean() as any[]).map((d) => [String(d._id), d.name])) : new Map();
        return teams.map((t) => {
            const structure = structureOf(t, records.filter((r) => String(r.teamId) === String(t._id)));
            const position = positionOfUser(structure, userId) ?? 'TEAM_MEMBER';
            const record = structure.recordByUser.get(userId);
            const lead = t.leadId && String(t.leadId) !== userId ? people.byUser.get(String(t.leadId)) : undefined;
            const operator = position === 'TEAM_MEMBER' && record?.reportsToCompanyMemberId ? people.byMember.get(String(record.reportsToCompanyMemberId)) : undefined;
            const reportsTo = position === 'TEAM_LEAD' ? null
                : operator ? { name: operator.name, position: 'TEAM_OPERATOR' as TeamPosition }
                    : lead && !lead.issue ? { name: lead.name, position: 'TEAM_LEAD' as TeamPosition } : null;
            return {
                team: { id: String(t._id), name: t.name, code: t.code ?? null, status: statusOfTeam(t), color: t.color ?? null, icon: t.icon ?? null },
                department: t.organizationDepartmentId && departments.has(String(t.organizationDepartmentId)) ? { id: String(t.organizationDepartmentId), name: departments.get(String(t.organizationDepartmentId)) } : null,
                position,
                lead: position === 'TEAM_LEAD' ? null : lead ? { name: lead.name, avatar: lead.avatar } : null,
                reportsTo,
                assignedAt: iso(record?.assignedAt),
            };
        });
    }

    // ── Legacy compatibility ───────────────────────────────────────────────────

    /**
     * After a change through the older team endpoints (members, lead, transfer, archive): ends
     * position records that no longer match, so positions never disagree with the team. Only
     * while the organization foundation is on for the company. Never throws.
     */
    static async syncAfterLegacyChange(companyId: string, teamIds: unknown[], actorId: string | null): Promise<void> {
        if (!isOrganizationFoundationEnabled(companyId)) return;
        for (const id of [...new Set(teamIds.filter(Boolean).map(String))]) {
            try {
                // ORG 5A: a legacy write changed the team: organization screens holding an older
                // version must reload (both counters, only on teams that already carry them).
                await Team.updateOne({ _id: toOid(id), companyId: toOid(companyId), leadershipVersion: { $type: 'number' as any } }, { $inc: { leadershipVersion: 1 } });
                await Team.updateOne({ _id: toOid(id), companyId: toOid(companyId), version: { $type: 'number' as any } }, { $inc: { version: 1 } });
                const pulled: string[] = [];
                if (await TeamMembership.exists({ companyId: toOid(companyId), teamId: toOid(id), status: 'ACTIVE' })) {
                    await this.run(companyId, async (session) => {
                        const team = await this.load(companyId, id, session);
                        if (await this.reconcile(team, session, actorId, pulled)) {
                            const next = await this.claimPeople(team, undefined, session);
                            await this.record(session, team, actorId, 'POSITIONS_SYNCED', { leadershipVersion: next, reason: 'Positions updated after a change in the team settings' });
                        }
                    });
                }
                if (pulled.length) {
                    const team = await Team.findOne({ _id: toOid(id), companyId: toOid(companyId) }).lean();
                    if (team) await this.afterPeopleChange(companyId, team, [], pulled);
                } else {
                    emitTeamsUpdated(companyId, { teamId: id, action: 'LEGACY_CHANGED' });
                }
            } catch (error) {
                logger.warn({ err: error, teamId: id }, '[TeamOrganization] positions not synchronized after a legacy team change');
            }
        }
    }

    /** Summaries keyed by team id for the legacy team list (department, operators, positions per user). */
    static async legacyExtras(companyId: string, teams: any[]): Promise<Map<string, { organizationDepartment: { id: string; name: string } | null; operatorsCount: number; positions: Record<string, TeamPosition> }>> {
        const out = new Map<string, { organizationDepartment: { id: string; name: string } | null; operatorsCount: number; positions: Record<string, TeamPosition> }>();
        if (!teams.length || !isOrganizationFoundationEnabled(companyId)) return out;
        const departmentIds = [...new Set(teams.map((t) => t.organizationDepartmentId && String(t.organizationDepartmentId)).filter(Boolean))] as string[];
        const [departments, records] = await Promise.all([
            departmentIds.length ? Department.find({ _id: { $in: departmentIds.map(toOid) }, companyId: toOid(companyId) }).select('name').lean() : Promise.resolve([]),
            TeamMembership.find({ companyId: toOid(companyId), teamId: { $in: teams.map((t) => t._id ?? t.id) }, status: 'ACTIVE' }).select('teamId userId position status').lean(),
        ]);
        const names = new Map((departments as any[]).map((d) => [String(d._id), d.name]));
        for (const t of teams) {
            const teamId = String(t._id ?? t.id);
            const raw = { leadId: t.leadId?._id ?? t.leadId ?? null, memberIds: (t.memberIds ?? []).filter(Boolean).map((m: any) => m?._id ?? m) };
            const structure = structureOf(raw, (records as any[]).filter((r) => String(r.teamId) === teamId));
            const positions: Record<string, TeamPosition> = {};
            if (structure.leadUserId) positions[structure.leadUserId] = 'TEAM_LEAD';
            for (const u of structure.operatorUserIds) positions[u] = 'TEAM_OPERATOR';
            for (const u of structure.plainMemberUserIds) positions[u] = 'TEAM_MEMBER';
            const depId = t.organizationDepartmentId ? String(t.organizationDepartmentId) : null;
            out.set(teamId, { organizationDepartment: depId && names.has(depId) ? { id: depId, name: names.get(depId) } : null, operatorsCount: structure.operatorUserIds.length, positions });
        }
        return out;
    }
}

export default TeamOrganizationService;
