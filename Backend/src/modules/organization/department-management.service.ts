/**
 * Department management (ORG 2B / 2C / 2D): create, edit, move, activate, deactivate, archive,
 * restore, the dependency preview, history, statistics, and the team and member lists a
 * Company Admin sees on a department.
 *
 * Who may call these is decided before (department.controller → AccessControlService →
 * DepartmentAccessService.decide); this service holds the business rules only and trusts the
 * companyId it is given (always the session's company).
 *
 * Lifecycle rules
 *   - Statuses: ACTIVE, INACTIVE, ARCHIVED. PATCH never changes the status; the dedicated
 *     operations do: activate (INACTIVE → ACTIVE), deactivate (ACTIVE → INACTIVE),
 *     archive (ACTIVE|INACTIVE → ARCHIVED), restore (ARCHIVED → INACTIVE, never straight to
 *     ACTIVE, so nothing comes back into use without an explicit activation).
 *   - An ACTIVE department never sits under an INACTIVE parent: creating or moving an active
 *     department under an inactive one is refused, activating needs an active parent (or none),
 *     and deactivating a department with active subdepartments is refused unless the caller
 *     explicitly includes them (they are then deactivated in the same transaction, each with
 *     its own history record).
 *   - Archived departments cannot be parents and cannot be edited (restore first).
 *   - Archiving is refused while live subdepartments, active memberships or live teams depend
 *     on the department; nothing is removed or reassigned automatically.
 *   - Deactivating keeps every membership, team link and history record; it only stops new
 *     assignments (DepartmentMembershipService.assign and linkTeam require ACTIVE).
 *   - Codes stay reserved after archival (unique index includes archived), so restoring never
 *     collides on a code; names are unique among live siblings (company_live_name_unique).
 *
 * Consistency
 *   - Every operation runs in one MongoDB transaction that first writes the company's
 *     OrganizationLock document: concurrent operations of one company are serialized (the later
 *     one is retried by withTransaction and re-reads what the first committed).
 *   - Every update is conditional on the version the caller saw (optimistic concurrency):
 *     a stale version is a 409 VERSION_CONFLICT with the current version.
 *   - The history record is written in the same transaction: no record without the change,
 *     no change without the record.
 *   - Nothing here grants permissions, changes roles, or touches members, teams or access.
 *   - ORG 3: leadership (heads, assistant heads) lives in department-leadership.service.ts and
 *     reuses this file's transaction, history and version helpers. Leaders block archival.
 */
import mongoose, { ClientSession, Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Team } from '../teams/team.model';
import { User } from '../users/user.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Department, departmentNameKey } from './department.model';
import { DepartmentMembership } from './department-membership.model';
import { DepartmentHistory } from './department-history.model';
import { OrganizationLock } from './organization-lock.model';
import { DepartmentValidationService, isObjectId } from './department-validation.service';
import { DepartmentService, toOption, MAX_PAGE_SIZE } from './department.service';
import { leaderRows, summarizeLeadership, EMPTY_LEADERSHIP } from './department-leadership.queries';
import type {
    DepartmentActions,
    DepartmentBlocker,
    DepartmentDependencies,
    DepartmentDetail,
    DepartmentFieldChange,
    DepartmentHistoryAction,
    DepartmentHistoryEntry,
    DepartmentMemberView,
    DepartmentOption,
    DepartmentStats,
    DepartmentStatus,
    DepartmentTeamView,
    PaginationMeta,
} from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? new Date(String(d)).toISOString() : null);
const LIVE_TEAM = { isArchived: { $ne: true } };
const PREVIEW_LIMIT = 50;
const TEAM_PREVIEW_LIMIT = 20;

/** Fields an admin may set on create and edit (status only on create; ACTIVE or INACTIVE). */
export interface DepartmentInput {
    name?: string;
    /** A code, null to clear it; omitted on create = generated from the name. */
    code?: string | null;
    description?: string | null;
    parentDepartmentId?: string | null;
    color?: string | null;
    icon?: string | null;
    sortOrder?: number;
    status?: 'ACTIVE' | 'INACTIVE';
}

export interface ManagementActor {
    companyId: string;
    userId: string;
}

/** 4xx with a stable code and details the screens can show. */
export const fail = (status: number, message: string, code: string, details?: Record<string, unknown>) =>
    // `errors` as an object with `code`: sendError copies it to the response's `code` field.
    new AppError(message, status, { code, ...(details ?? {}) });

const versionConflict = (current: number | null) =>
    fail(409, 'This department was changed by someone else. Reload it and try again.', 'VERSION_CONFLICT', { currentVersion: current });

const pagination = (page: number, limit: number, total: number): PaginationMeta => {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return { page, limit, total, totalPages, hasNextPage: page < totalPages };
};

const pageOf = (page?: number, limit?: number, fallback = 20) => {
    const l = Math.min(Math.max(Math.trunc(limit || fallback), 1), MAX_PAGE_SIZE);
    const p = Math.max(Math.trunc(page || 1), 1);
    return { page: p, limit: l, skip: (p - 1) * l };
};

/** Values as stored in history (ids as strings, dates as ISO, missing as null). */
const historyValue = (v: unknown): string | number | null => {
    if (v === undefined || v === null || v === '') return null;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'number') return v;
    return String(v);
};

/** What an admin may do with a department in a given status (no database access). */
export function departmentActions(status: DepartmentStatus, canManage: boolean, canLead: boolean = canManage): DepartmentActions {
    const live = status !== 'ARCHIVED';
    return {
        canEdit: canManage && live,
        canAddSubdepartment: canManage && live,
        canActivate: canManage && status === 'INACTIVE',
        canDeactivate: canManage && status === 'ACTIVE',
        canArchive: canManage && live,
        canRestore: canManage && status === 'ARCHIVED',
        canViewHistory: canManage,
        canManageLeadership: canLead && live,
    };
}

/**
 * A short code from a name: initials for several words ("Human Resources" → "HR"), the first
 * three letters for one word ("Engineering" → "ENG"). Letters outside A–Z are dropped; a name
 * with none gives "DEPT". Pure.
 */
export function suggestDepartmentCode(name: string): string {
    const words = String(name || '')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    let base = words.length > 1 ? words.map((w) => w[0]).join('').slice(0, 6) : (words[0] ?? '').slice(0, 3);
    if (base.length < 2) base = (words.join('') + 'DEPT').slice(0, Math.max(2, Math.min(4, words.join('').length + 4)));
    if (!/^[A-Z0-9]/.test(base)) base = 'D' + base;
    return base.slice(0, 16);
}

interface Link { id: string; parentId: string | null; status: DepartmentStatus; name: string; code: string | null }

/** Descendants of `rootId` (breadth first, cycle-safe). Pure. */
export function descendantsOf(links: Link[], rootId: string): Link[] {
    const children = new Map<string, Link[]>();
    for (const l of links) if (l.parentId) (children.get(l.parentId) ?? children.set(l.parentId, []).get(l.parentId)!).push(l);
    const out: Link[] = [];
    const seen = new Set<string>([rootId]);
    const queue = [rootId];
    while (queue.length) {
        for (const child of children.get(queue.shift()!) ?? []) {
            if (seen.has(child.id)) continue;
            seen.add(child.id);
            out.push(child);
            queue.push(child.id);
        }
    }
    return out;
}

export class DepartmentManagementService {
    // ── Transactions ───────────────────────────────────────────────────────────

    /** Runs `work` in a transaction serialized per company (see the file comment). Also used by ORG 3 leadership. */
    static async inCompanyTransaction<T>(companyId: string, work: (session: ClientSession) => Promise<T>): Promise<T> {
        const company = toOid(companyId);
        // Create the lock document outside the transaction (idempotent), so two first-time
        // transactions never race on its insertion.
        await OrganizationLock.updateOne({ companyId: company }, { $setOnInsert: { seq: 0 } }, { upsert: true })
            .catch((error: any) => { if (error?.code !== 11000) throw error; });
        const session = await mongoose.startSession();
        try {
            let result: T | undefined;
            await session.withTransaction(async () => {
                await OrganizationLock.updateOne({ companyId: company }, { $inc: { seq: 1 } }, { session });
                result = await work(session);
            });
            return result as T;
        } catch (error: any) {
            if (error?.code === 11000) {
                const text = String(error?.message ?? '');
                if (/nameKey|live_name/.test(text)) throw fail(409, 'A department with this name already exists here', 'NAME_TAKEN');
                if (/normalizedCode|company_code/.test(text)) throw fail(409, 'This department code is already used in your organization', 'CODE_TAKEN');
            }
            throw error;
        } finally {
            await session.endSession();
        }
    }

    private static async load(companyId: string, departmentId: string, session: ClientSession): Promise<any> {
        if (!isObjectId(departmentId)) throw AppError.notFound('Department not found');
        const department = await Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) }).session(session).lean();
        if (!department) throw AppError.notFound('Department not found');
        return department;
    }

    private static checkVersion(department: any, expectedVersion: number) {
        if ((department.version ?? 0) !== expectedVersion) throw versionConflict(department.version ?? 0);
    }

    /** Conditional update on the version the caller saw; 409 when someone else changed it first. */
    private static async write(companyId: string, department: any, expectedVersion: number, set: Record<string, unknown>, session: ClientSession) {
        const result = await Department.updateOne(
            { _id: department._id, companyId: toOid(companyId), version: expectedVersion },
            { $set: set, $inc: { version: 1 } },
            { session, runValidators: true }
        );
        if (result.matchedCount === 0) {
            const current: any = await Department.findOne({ _id: department._id }).select('version').session(session).lean();
            throw versionConflict(current?.version ?? null);
        }
        return expectedVersion + 1;
    }

    /** Writes one history record in the operation's transaction (ORG 3 leadership records carry `leadership`). */
    static async record(session: ClientSession, entry: {
        companyId: string; departmentId: unknown; actorId: string; action: DepartmentHistoryAction;
        changes: DepartmentFieldChange[]; reason?: string | null; version: number; leadership?: Record<string, unknown> | null;
    }) {
        await DepartmentHistory.create([{
            companyId: toOid(entry.companyId), departmentId: toOid(entry.departmentId), actorId: isObjectId(entry.actorId) ? toOid(entry.actorId) : null,
            action: entry.action, changes: entry.changes, reason: entry.reason?.trim() || null, version: entry.version,
            ...(entry.leadership ? { leadership: entry.leadership } : {}),
        }], { session });
    }

    private static async parentOf(companyId: string, parentId: unknown, session: ClientSession): Promise<any | null> {
        if (!parentId) return null;
        return Department.findOne({ _id: toOid(parentId), companyId: toOid(companyId) }).select('status name').session(session).lean();
    }

    private static async links(companyId: string, session?: ClientSession): Promise<Link[]> {
        const query = Department.find({ companyId: toOid(companyId) }).select('_id parentDepartmentId status name code');
        if (session) query.session(session);
        const rows = await query.lean();
        return rows.map((r: any) => ({ id: String(r._id), parentId: r.parentDepartmentId ? String(r.parentDepartmentId) : null, status: r.status, name: r.name, code: r.code ?? null }));
    }

    // ── Codes ──────────────────────────────────────────────────────────────────

    /** The first free code for a name: the suggestion, then SUGGESTION-2, -3… (one query). */
    static async generateCode(companyId: string, name: string, session?: ClientSession): Promise<string> {
        const base = suggestDepartmentCode(name);
        const query = Department.find({ companyId: toOid(companyId), normalizedCode: { $regex: `^${base}(-\\d+)?$` } }).select('normalizedCode');
        if (session) query.session(session);
        const taken = new Set((await query.lean()).map((r: any) => r.normalizedCode));
        if (!taken.has(base)) return base;
        for (let n = 2; n < 1000; n++) {
            const candidate = `${base}-${n}`;
            if (!taken.has(candidate)) return candidate;
        }
        throw fail(409, 'A code could not be generated for this name. Enter a code.', 'CODE_TAKEN');
    }

    // ── Create ─────────────────────────────────────────────────────────────────

    static async create(actor: ManagementActor, input: DepartmentInput, reason?: string | null): Promise<{ id: string; affectedIds: string[] }> {
        const { companyId, userId } = actor;
        const { name, normalizedName } = DepartmentValidationService.validateName(input.name);
        const status: DepartmentStatus = input.status ?? 'ACTIVE';
        const explicitCode = input.code !== undefined && input.code !== null && String(input.code).trim() !== '';
        const { code: givenCode } = DepartmentValidationService.validateCode(explicitCode ? input.code : null);

        return this.inCompanyTransaction(companyId, async (session) => {
            const parentId = await DepartmentValidationService.assertValidParent(companyId, null, input.parentDepartmentId);
            if (parentId) {
                const parent = await this.parentOf(companyId, parentId, session);
                if (status === 'ACTIVE' && parent?.status !== 'ACTIVE') {
                    throw fail(400, 'An active department cannot be placed under an inactive department. Activate the parent first, or create this department as inactive.', 'PARENT_INACTIVE');
                }
            }
            await DepartmentValidationService.assertNameAvailable(companyId, normalizedName, parentId);
            const code = givenCode ?? await this.generateCode(companyId, name, session);
            if (givenCode) await DepartmentValidationService.assertCodeAvailable(companyId, code);

            const values = {
                name, code, description: input.description?.trim() || null, parentDepartmentId: parentId,
                color: input.color || null, icon: input.icon || null, sortOrder: input.sortOrder ?? 0, status,
            };
            const [created] = await Department.create([{
                companyId: toOid(companyId), ...values, normalizedName, normalizedCode: code,
                nameKey: departmentNameKey(parentId, normalizedName, status), createdBy: toOid(userId), updatedBy: toOid(userId),
                ...(status === 'INACTIVE' ? { deactivatedAt: new Date(), deactivatedBy: toOid(userId) } : {}),
            }], { session });
            const changes = Object.entries(values)
                .filter(([, v]) => v !== null && v !== '')
                .map(([field, v]) => ({ field, from: null, to: historyValue(v) }));
            await this.record(session, { companyId, departmentId: created._id, actorId: userId, action: 'CREATED', changes, reason, version: created.version ?? 0 });
            return { id: String(created._id), affectedIds: [] };
        });
    }

    // ── Edit (details and parent) ──────────────────────────────────────────────

    static async update(actor: ManagementActor, departmentId: string, input: DepartmentInput, expectedVersion: number, reason?: string | null) {
        const { companyId, userId } = actor;
        return this.inCompanyTransaction(companyId, async (session) => {
            const current = await this.load(companyId, departmentId, session);
            this.checkVersion(current, expectedVersion);
            if (current.status === 'ARCHIVED') throw fail(400, 'Archived departments cannot be edited. Restore the department first.', 'INVALID_STATUS');

            const set: Record<string, unknown> = {};
            const changes: DepartmentFieldChange[] = [];
            const change = (field: string, from: unknown, to: unknown) => {
                if (historyValue(from) === historyValue(to)) return;
                set[field] = to;
                changes.push({ field, from: historyValue(from), to: historyValue(to) });
            };

            let normalizedName = current.normalizedName;
            if (input.name !== undefined) {
                const named = DepartmentValidationService.validateName(input.name);
                if (named.name !== current.name) { change('name', current.name, named.name); set.normalizedName = named.normalizedName; normalizedName = named.normalizedName; }
            }
            let parentId: Types.ObjectId | null = current.parentDepartmentId ?? null;
            if (input.parentDepartmentId !== undefined && String(input.parentDepartmentId ?? '') !== String(current.parentDepartmentId ?? '')) {
                parentId = await DepartmentValidationService.assertValidParent(companyId, departmentId, input.parentDepartmentId);
                if (parentId && current.status === 'ACTIVE') {
                    const parent = await this.parentOf(companyId, parentId, session);
                    if (parent?.status !== 'ACTIVE') throw fail(400, 'An active department cannot be moved under an inactive department. Activate that department first.', 'PARENT_INACTIVE');
                }
                change('parentDepartmentId', current.parentDepartmentId, parentId);
            }
            if ('name' in set || 'parentDepartmentId' in set) {
                await DepartmentValidationService.assertNameAvailable(companyId, normalizedName, parentId, departmentId);
                set.nameKey = departmentNameKey(parentId, normalizedName, current.status);
            }
            if (input.code !== undefined) {
                const { code } = DepartmentValidationService.validateCode(input.code);
                const next = code ?? await this.generateCode(companyId, set.name ? String(set.name) : current.name, session);
                if (next !== current.code) {
                    await DepartmentValidationService.assertCodeAvailable(companyId, next, departmentId);
                    change('code', current.code, next);
                    set.normalizedCode = next;
                }
            }
            if (input.description !== undefined) change('description', current.description, input.description?.trim() || null);
            if (input.color !== undefined) change('color', current.color, input.color || null);
            if (input.icon !== undefined) change('icon', current.icon, input.icon || null);
            if (input.sortOrder !== undefined) change('sortOrder', current.sortOrder ?? 0, input.sortOrder);

            if (changes.length === 0) return { id: departmentId, affectedIds: [] as string[], changed: false };
            set.updatedBy = toOid(userId);
            const version = await this.write(companyId, current, expectedVersion, set, session);
            const action: DepartmentHistoryAction = changes.some((c) => c.field === 'parentDepartmentId') ? 'PARENT_CHANGED' : 'UPDATED';
            await this.record(session, { companyId, departmentId, actorId: userId, action, changes, reason, version });
            return { id: departmentId, affectedIds: [] as string[], changed: true };
        });
    }

    // ── Activate / deactivate ──────────────────────────────────────────────────

    static async activate(actor: ManagementActor, departmentId: string, expectedVersion: number, reason?: string | null) {
        const { companyId, userId } = actor;
        return this.inCompanyTransaction(companyId, async (session) => {
            const current = await this.load(companyId, departmentId, session);
            this.checkVersion(current, expectedVersion);
            if (current.status !== 'INACTIVE') throw fail(400, current.status === 'ARCHIVED' ? 'Restore the department before activating it.' : 'This department is already active.', 'INVALID_STATUS');
            const parent = await this.parentOf(companyId, current.parentDepartmentId, session);
            if (current.parentDepartmentId && parent?.status !== 'ACTIVE') {
                throw fail(400, `Activate the parent department${parent?.name ? ` "${parent.name}"` : ''} first.`, 'PARENT_INACTIVE');
            }
            const version = await this.write(companyId, current, expectedVersion, { status: 'ACTIVE', deactivatedAt: null, deactivatedBy: null, updatedBy: toOid(userId) }, session);
            await this.record(session, { companyId, departmentId, actorId: userId, action: 'ACTIVATED', changes: [{ field: 'status', from: 'INACTIVE', to: 'ACTIVE' }], reason, version });
            return { id: departmentId, affectedIds: [] as string[] };
        });
    }

    /**
     * Deactivates a department. With active subdepartments, `includeSubdepartments` must be
     * true: they are deactivated too (listed in the preview, each recorded in history).
     */
    static async deactivate(actor: ManagementActor, departmentId: string, expectedVersion: number, options: { includeSubdepartments?: boolean; reason?: string | null } = {}) {
        const { companyId, userId } = actor;
        return this.inCompanyTransaction(companyId, async (session) => {
            const current = await this.load(companyId, departmentId, session);
            this.checkVersion(current, expectedVersion);
            if (current.status !== 'ACTIVE') throw fail(400, current.status === 'ARCHIVED' ? 'Archived departments cannot be deactivated.' : 'This department is already inactive.', 'INVALID_STATUS');
            const activeDescendants = descendantsOf(await this.links(companyId, session), departmentId).filter((d) => d.status === 'ACTIVE');
            if (activeDescendants.length > 0 && !options.includeSubdepartments) {
                throw fail(409, `This department has ${activeDescendants.length} active subdepartment${activeDescendants.length === 1 ? '' : 's'}. Deactivate them too, or move them first.`, 'ACTIVE_SUBDEPARTMENTS', {
                    count: activeDescendants.length, subdepartments: activeDescendants.slice(0, PREVIEW_LIMIT).map((d) => ({ id: d.id, name: d.name })),
                });
            }
            const now = new Date();
            const set = { status: 'INACTIVE', deactivatedAt: now, deactivatedBy: toOid(userId), updatedBy: toOid(userId) };
            const version = await this.write(companyId, current, expectedVersion, set, session);
            await this.record(session, { companyId, departmentId, actorId: userId, action: 'DEACTIVATED', changes: [{ field: 'status', from: 'ACTIVE', to: 'INACTIVE' }], reason: options.reason, version });

            const affectedIds = activeDescendants.map((d) => d.id);
            if (affectedIds.length) {
                const ids = affectedIds.map(toOid);
                // Read versions inside the transaction, then update only those still ACTIVE.
                const rows = await Department.find({ _id: { $in: ids }, companyId: toOid(companyId), status: 'ACTIVE' }).select('_id version').session(session).lean();
                await Department.updateMany({ _id: { $in: rows.map((r: any) => r._id) }, companyId: toOid(companyId), status: 'ACTIVE' }, { $set: set, $inc: { version: 1 } }, { session });
                const note = `Deactivated with parent department "${current.name}"${options.reason?.trim() ? `: ${options.reason.trim()}` : ''}`.slice(0, 500);
                await DepartmentHistory.insertMany(rows.map((r: any) => ({
                    companyId: toOid(companyId), departmentId: r._id, actorId: toOid(userId), action: 'DEACTIVATED',
                    changes: [{ field: 'status', from: 'ACTIVE', to: 'INACTIVE' }], reason: note, version: (r.version ?? 0) + 1,
                })), { session });
            }
            return { id: departmentId, affectedIds };
        });
    }

    // ── Archive / restore ──────────────────────────────────────────────────────

    /** Archive blockers for a department (live subdepartments, active memberships, live teams). */
    private static async archiveBlockers(companyId: string, departmentId: string, session?: ClientSession): Promise<DepartmentBlocker[]> {
        const company = toOid(companyId);
        const id = toOid(departmentId);
        const withSession = <Q extends { session: (s: ClientSession) => unknown }>(q: Q) => (session ? (q.session(session) as Q) : q);
        const [children, memberships, teams, leaders] = await Promise.all([
            withSession(Department.countDocuments({ companyId: company, parentDepartmentId: id, status: { $ne: 'ARCHIVED' } })),
            withSession(DepartmentMembership.countDocuments({ companyId: company, departmentId: id, status: 'ACTIVE' })),
            withSession(Team.countDocuments({ companyId: company, organizationDepartmentId: id, ...LIVE_TEAM })),
            // ORG 3: leaders are memberships too; reported separately so the admin knows to hand over leadership first.
            withSession(DepartmentMembership.countDocuments({ companyId: company, departmentId: id, status: 'ACTIVE', organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] } })),
        ]);
        const blockers: DepartmentBlocker[] = [];
        if (leaders) blockers.push({ code: 'ACTIVE_LEADERSHIP', count: leaders, message: `${leaders} head or assistant head position${leaders === 1 ? ' is' : 's are'} still assigned.`, resolution: 'Remove the department head and assistant heads first (Leadership). Nobody is removed automatically.' });
        if (children) blockers.push({ code: 'LIVE_SUBDEPARTMENTS', count: children, message: `${children} subdepartment${children === 1 ? ' is' : 's are'} not archived.`, resolution: 'Archive the subdepartments or move them to another department first.' });
        if (memberships) blockers.push({ code: 'ACTIVE_MEMBERSHIPS', count: memberships, message: `${memberships} member${memberships === 1 ? '' : 's'} still belong${memberships === 1 ? 's' : ''} to this department.`, resolution: 'End or move these memberships first. Members are never removed automatically.' });
        if (teams) blockers.push({ code: 'LINKED_TEAMS', count: teams, message: `${teams} team${teams === 1 ? ' is' : 's are'} linked to this department.`, resolution: 'Link these teams to another department or archive them first. Teams are never removed automatically.' });
        return blockers;
    }

    static async archive(actor: ManagementActor, departmentId: string, expectedVersion: number, reason?: string | null) {
        const { companyId, userId } = actor;
        return this.inCompanyTransaction(companyId, async (session) => {
            const current = await this.load(companyId, departmentId, session);
            this.checkVersion(current, expectedVersion);
            if (current.status === 'ARCHIVED') throw fail(400, 'This department is already archived.', 'INVALID_STATUS');
            const blockers = await this.archiveBlockers(companyId, departmentId, session);
            if (blockers.length) throw fail(409, 'This department cannot be archived yet.', 'DEPENDENCIES', { blockers });
            const version = await this.write(companyId, current, expectedVersion, {
                status: 'ARCHIVED', archivedAt: new Date(), archivedBy: toOid(userId), nameKey: null, updatedBy: toOid(userId),
            }, session);
            await this.record(session, { companyId, departmentId, actorId: userId, action: 'ARCHIVED', changes: [{ field: 'status', from: current.status, to: 'ARCHIVED' }], reason, version });
            return { id: departmentId, affectedIds: [] as string[] };
        });
    }

    /**
     * Restores an archived department as INACTIVE (never straight to ACTIVE). Keeps the old
     * parent when it is still live; `parentDepartmentId` (null = top level) chooses another.
     */
    static async restore(actor: ManagementActor, departmentId: string, expectedVersion: number, options: { parentDepartmentId?: string | null; reason?: string | null } = {}) {
        const { companyId, userId } = actor;
        return this.inCompanyTransaction(companyId, async (session) => {
            const current = await this.load(companyId, departmentId, session);
            this.checkVersion(current, expectedVersion);
            if (current.status !== 'ARCHIVED') throw fail(400, 'Only archived departments can be restored.', 'INVALID_STATUS');
            const target = options.parentDepartmentId !== undefined ? options.parentDepartmentId : (current.parentDepartmentId ? String(current.parentDepartmentId) : null);
            if (target) {
                const parent = await this.parentOf(companyId, target, session);
                if (!parent || parent.status === 'ARCHIVED') {
                    throw fail(400, 'The parent department is archived or no longer exists. Restore the parent first, or restore this department at the top level or under another department.', 'PARENT_UNAVAILABLE');
                }
            }
            const parentId = await DepartmentValidationService.assertValidParent(companyId, departmentId, target);
            const taken = await Department.exists({ companyId: toOid(companyId), nameKey: departmentNameKey(parentId, current.normalizedName, 'INACTIVE'), _id: { $ne: current._id } }).session(session);
            if (taken) throw fail(409, `Another department named "${current.name}" already exists there. Rename it, or restore this department under another parent.`, 'NAME_TAKEN');
            const set: Record<string, unknown> = {
                status: 'INACTIVE', archivedAt: null, archivedBy: null, deactivatedAt: new Date(), deactivatedBy: toOid(userId),
                parentDepartmentId: parentId, nameKey: departmentNameKey(parentId, current.normalizedName, 'INACTIVE'), updatedBy: toOid(userId),
            };
            const changes: DepartmentFieldChange[] = [{ field: 'status', from: 'ARCHIVED', to: 'INACTIVE' }];
            if (String(parentId ?? '') !== String(current.parentDepartmentId ?? '')) changes.push({ field: 'parentDepartmentId', from: historyValue(current.parentDepartmentId), to: historyValue(parentId) });
            const version = await this.write(companyId, current, expectedVersion, set, session);
            await this.record(session, { companyId, departmentId, actorId: userId, action: 'RESTORED', changes, reason: options.reason, version });
            return { id: departmentId, affectedIds: [] as string[] };
        });
    }

    // ── Reads for admins ───────────────────────────────────────────────────────

    /** The impact preview: dependencies and what each lifecycle operation would do. */
    static async dependencies(companyId: string, departmentId: string): Promise<DepartmentDependencies | null> {
        const department: any = await DepartmentService.resolveById(companyId, departmentId);
        if (!department) return null;
        const company = toOid(companyId);
        const id = toOid(departmentId);
        const [links, teamRows, teamTotal, membershipRows, blockers, leaders] = await Promise.all([
            this.links(companyId),
            Team.find({ companyId: company, organizationDepartmentId: id, ...LIVE_TEAM }).select('name').sort({ name: 1 }).limit(TEAM_PREVIEW_LIMIT).lean(),
            Team.countDocuments({ companyId: company, organizationDepartmentId: id, ...LIVE_TEAM }),
            DepartmentMembership.aggregate([
                { $match: { companyId: company, departmentId: id } },
                { $group: { _id: { status: '$status', primary: '$isPrimary' }, n: { $sum: 1 } } },
            ]),
            department.status === 'ARCHIVED' ? Promise.resolve([] as DepartmentBlocker[]) : this.archiveBlockers(companyId, departmentId),
            leaderRows(companyId, [departmentId]),
        ]);
        const descendants = descendantsOf(links, departmentId);
        const byId = new Map(links.map((l) => [l.id, l]));
        const memberships = { active: 0, primary: 0, ended: 0 };
        for (const row of membershipRows) {
            if (row._id.status === 'ACTIVE') { memberships.active += row.n; if (row._id.primary) memberships.primary += row.n; } else memberships.ended += row.n;
        }
        const activeDescendants = descendants.filter((d) => d.status === 'ACTIVE');
        const status: DepartmentStatus = department.status;
        const parent = department.parentDepartmentId ? byId.get(String(department.parentDepartmentId)) : null;
        const invalid = (message: string): DepartmentBlocker => ({ code: 'INVALID_STATUS', count: 0, message, resolution: '' });

        const activate = status !== 'INACTIVE'
            ? { allowed: false, blockers: [invalid(status === 'ACTIVE' ? 'Already active.' : 'Restore the department first.')] }
            : parent && parent.status !== 'ACTIVE'
                ? { allowed: false, blockers: [{ code: 'PARENT_INACTIVE' as const, count: 1, message: `The parent department "${parent.name}" is not active.`, resolution: 'Activate the parent department first.' }] }
                : { allowed: true, blockers: [] };
        let restore: { allowed: boolean; blockers: DepartmentBlocker[] } = { allowed: true, blockers: [] };
        if (status !== 'ARCHIVED') restore = { allowed: false, blockers: [invalid('Only archived departments can be restored.')] };
        else {
            const parentLive = !department.parentDepartmentId || (parent && parent.status !== 'ARCHIVED');
            const targetParent = parentLive && department.parentDepartmentId ? String(department.parentDepartmentId) : null;
            const nameTaken = links.some((l) => l.id !== departmentId && l.status !== 'ARCHIVED' && (l.parentId ?? null) === targetParent
                && DepartmentValidationService.normalizeName(l.name).normalizedName === department.normalizedName);
            const blockers: DepartmentBlocker[] = [];
            if (!parentLive) blockers.push({ code: 'PARENT_UNAVAILABLE', count: 1, message: 'The parent department is archived.', resolution: 'Restore the parent first, or restore this department at the top level or under another department.' });
            if (nameTaken) blockers.push({ code: 'NAME_TAKEN', count: 1, message: `Another live department named "${department.name}" exists ${parentLive && department.parentDepartmentId ? 'under the same parent' : 'at the top level'}.`, resolution: 'Rename that department, or restore this one under another parent.' });
            // A missing parent alone is resolvable by choosing a new parent: only a name clash blocks the default restore.
            restore = { allowed: blockers.length === 0, blockers };
        }

        return {
            department: { ...toOption(department), version: department.version ?? 0 },
            subdepartments: {
                active: activeDescendants.length,
                inactive: descendants.filter((d) => d.status === 'INACTIVE').length,
                archived: descendants.filter((d) => d.status === 'ARCHIVED').length,
                items: descendants.filter((d) => d.status !== 'ARCHIVED').slice(0, PREVIEW_LIMIT)
                    .map((d): DepartmentOption => ({ id: d.id, name: d.name, code: d.code, status: d.status, parentDepartmentId: d.parentId })),
                truncated: descendants.filter((d) => d.status !== 'ARCHIVED').length > PREVIEW_LIMIT,
            },
            teams: { total: teamTotal, items: teamRows.map((t: any) => ({ id: String(t._id), name: t.name })), truncated: teamTotal > teamRows.length },
            memberships,
            deactivate: status === 'ACTIVE'
                ? { allowed: true, blockers: [], cascadeCount: activeDescendants.length }
                : { allowed: false, blockers: [invalid(status === 'INACTIVE' ? 'Already inactive.' : 'Archived departments cannot be deactivated.')], cascadeCount: 0 },
            archive: status === 'ARCHIVED' ? { allowed: false, blockers: [invalid('Already archived.')] } : { allowed: blockers.length === 0, blockers },
            restore,
            activate,
            leadership: summarizeLeadership([departmentId], leaders).get(departmentId) ?? { ...EMPTY_LEADERSHIP },
        };
    }

    /** Company-wide totals for the overview (two aggregations: departments, then leaders). */
    static async stats(companyId: string): Promise<DepartmentStats> {
        const [[row], leaders, liveIds] = await Promise.all([Department.aggregate([
            { $match: { companyId: toOid(companyId) } },
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    active: { $sum: { $cond: [{ $eq: ['$status', 'ACTIVE'] }, 1, 0] } },
                    inactive: { $sum: { $cond: [{ $eq: ['$status', 'INACTIVE'] }, 1, 0] } },
                    archived: { $sum: { $cond: [{ $eq: ['$status', 'ARCHIVED'] }, 1, 0] } },
                    subdepartments: { $sum: { $cond: [{ $and: [{ $ne: ['$status', 'ARCHIVED'] }, { $ne: [{ $ifNull: ['$parentDepartmentId', null] }, null] }] }, 1, 0] } },
                },
            },
        ]), leaderRows(companyId, null), Department.distinct('_id', { companyId: toOid(companyId), status: { $ne: 'ARCHIVED' } })]);
        const live = new Set(liveIds.map(String));
        const effective = leaders.filter((l) => l.issue === null && live.has(l.departmentId));
        const withHead = new Set(effective.filter((l) => l.position === 'HEAD').map((l) => l.departmentId)).size;
        return {
            total: row?.total ?? 0, active: row?.active ?? 0, inactive: row?.inactive ?? 0, archived: row?.archived ?? 0, subdepartments: row?.subdepartments ?? 0,
            withHead, withoutHead: Math.max(0, live.size - withHead),
            activeHeads: effective.filter((l) => l.position === 'HEAD').length,
            activeAssistantHeads: effective.filter((l) => l.position === 'ASSISTANT_HEAD').length,
        };
    }

    /**
     * Paginated history of one department (newest first), with actor names; ORG 3 leadership
     * records also name the person concerned. `actions` limits it (the leadership timeline).
     * 2 queries + up to 2 for names.
     */
    static async history(companyId: string, departmentId: string, query: { page?: number; limit?: number }, options: { actions?: readonly string[] } = {}): Promise<{ items: DepartmentHistoryEntry[]; pagination: PaginationMeta } | null> {
        if (!(await DepartmentService.resolveById(companyId, departmentId, '_id'))) return null;
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const filter: Record<string, unknown> = { companyId: toOid(companyId), departmentId: toOid(departmentId) };
        if (options.actions?.length) filter.action = { $in: [...options.actions] };
        const [rows, total] = await Promise.all([
            DepartmentHistory.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
            DepartmentHistory.countDocuments(filter),
        ]);
        const memberIds = [...new Set(rows.flatMap((r: any) => [r.leadership?.companyMemberId, r.leadership?.relatedCompanyMemberId]).filter(Boolean).map(String))];
        const members = memberIds.length
            ? await CompanyMember.find({ _id: { $in: memberIds.map(toOid) }, companyId: toOid(companyId) }).select('userId').lean()
            : [];
        const userOfMember = new Map(members.map((m: any) => [String(m._id), String(m.userId)]));
        const userIds = [...new Set([...rows.map((r: any) => r.actorId && String(r.actorId)).filter(Boolean), ...userOfMember.values()])];
        const users = userIds.length ? await User.find({ _id: { $in: userIds.map(toOid) } }).select('name').lean() : [];
        const names = new Map(users.map((u: any) => [String(u._id), u.name ?? null]));
        const memberName = (id: unknown) => (id ? names.get(userOfMember.get(String(id)) ?? '') ?? null : null);
        return {
            items: rows.map((r: any) => ({
                id: String(r._id), departmentId: String(r.departmentId), action: r.action,
                actor: { id: r.actorId ? String(r.actorId) : null, name: r.actorId ? names.get(String(r.actorId)) ?? null : null },
                changes: (r.changes ?? []).map((c: any) => ({ field: c.field, from: c.from ?? null, to: c.to ?? null })),
                reason: r.reason ?? null, version: r.version ?? 0, createdAt: iso(r.createdAt),
                leadership: r.leadership ? {
                    subject: { companyMemberId: r.leadership.companyMemberId ? String(r.leadership.companyMemberId) : null, name: memberName(r.leadership.companyMemberId) },
                    fromPosition: r.leadership.fromPosition ?? null,
                    toPosition: r.leadership.toPosition ?? null,
                    heldSince: iso(r.leadership.heldSince),
                    membershipCreated: Boolean(r.leadership.membershipCreated),
                    related: r.leadership.relatedCompanyMemberId
                        ? { companyMemberId: String(r.leadership.relatedCompanyMemberId), name: memberName(r.leadership.relatedCompanyMemberId) }
                        : null,
                } : null,
            })),
            pagination: pagination(page, limit, total),
        };
    }

    /** Live teams linked to a department (paginated). */
    static async teams(companyId: string, departmentId: string, query: { page?: number; limit?: number }): Promise<{ items: DepartmentTeamView[]; pagination: PaginationMeta } | null> {
        if (!(await DepartmentService.resolveById(companyId, departmentId, '_id'))) return null;
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const match = { companyId: toOid(companyId), organizationDepartmentId: toOid(departmentId), ...LIVE_TEAM };
        const [rows, total] = await Promise.all([
            Team.aggregate([
                { $match: match }, { $sort: { name: 1, _id: 1 } }, { $skip: skip }, { $limit: limit },
                { $project: { name: 1, memberCount: { $size: { $ifNull: ['$memberIds', []] } } } },
            ]),
            Team.countDocuments(match),
        ]);
        return { items: rows.map((t: any) => ({ id: String(t._id), name: t.name, memberCount: t.memberCount ?? 0 })), pagination: pagination(page, limit, total) };
    }

    /** Active members of a department: name and position only (paginated, 4 queries). */
    static async members(companyId: string, departmentId: string, query: { page?: number; limit?: number }): Promise<{ items: DepartmentMemberView[]; pagination: PaginationMeta } | null> {
        if (!(await DepartmentService.resolveById(companyId, departmentId, '_id'))) return null;
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const filter = { companyId: toOid(companyId), departmentId: toOid(departmentId), status: 'ACTIVE' as const };
        const [rows, total] = await Promise.all([
            DepartmentMembership.find(filter).select('companyMemberId organizationalPosition isPrimary startDate').sort({ isPrimary: -1, startDate: 1, _id: 1 }).skip(skip).limit(limit).lean(),
            DepartmentMembership.countDocuments(filter),
        ]);
        const members = rows.length ? await CompanyMember.find({ _id: { $in: rows.map((r: any) => r.companyMemberId) }, companyId: toOid(companyId) }).select('userId').lean() : [];
        const userOf = new Map(members.map((m: any) => [String(m._id), String(m.userId)]));
        const users = members.length ? await User.find({ _id: { $in: members.map((m: any) => m.userId) } }).select('name').lean() : [];
        const nameOf = new Map(users.map((u: any) => [String(u._id), u.name ?? null]));
        return {
            items: rows.map((r: any) => ({
                membershipId: String(r._id), companyMemberId: String(r.companyMemberId),
                name: nameOf.get(userOf.get(String(r.companyMemberId)) ?? '') ?? null,
                organizationalPosition: r.organizationalPosition, isPrimary: Boolean(r.isPrimary), startDate: iso(r.startDate),
            })),
            pagination: pagination(page, limit, total),
        };
    }

    /** The department after a mutation, as the detail endpoint returns it (with counts and path). */
    static async detailAfter(companyId: string, departmentId: string): Promise<DepartmentDetail> {
        const detail = await DepartmentService.detail(companyId, departmentId, null, true, true);
        if (!detail) throw AppError.notFound('Department not found');
        return detail;
    }
}

export default DepartmentManagementService;
