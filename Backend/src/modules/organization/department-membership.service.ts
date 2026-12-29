/**
 * Department memberships (ORG 1C / 1F). Internal service: ORG 1 exposes only the caller's own
 * memberships over HTTP (GET /departments/me). Assigning and ending memberships are used by
 * tests and the migration tooling, and are the base for the ORG 3+ workflows (transfers,
 * temporary assignments, acting heads). Nothing here grants a permission.
 */
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Department } from './department.model';
import { DepartmentMembership, IDepartmentMembershipDocument } from './department-membership.model';
import { DepartmentValidationService, isObjectId } from './department-validation.service';
import type { DepartmentAssignmentKind, DepartmentMembershipView } from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? new Date(String(d)).toISOString() : null);

export interface AssignMembershipInput {
    departmentId: string;
    companyMemberId: string;
    organizationalPosition?: string;
    isPrimary?: boolean;
    assignmentKind?: DepartmentAssignmentKind;
    startDate?: Date;
}

export class DepartmentMembershipService {
    /** The caller's membership record in a company (status and type), or null. One query. */
    static async resolveCompanyMember(companyId: string, userId: string): Promise<{ id: string; status: string; memberType: string } | null> {
        if (!isObjectId(companyId) || !isObjectId(userId)) return null;
        const member: any = await CompanyMember.findOne({ companyId: toOid(companyId), userId: toOid(userId) }).select('_id status memberType').lean();
        return member ? { id: String(member._id), status: member.status, memberType: member.memberType } : null;
    }

    static toView(m: any): DepartmentMembershipView {
        return {
            id: String(m._id),
            departmentId: String(m.departmentId),
            organizationalPosition: String(m.organizationalPosition),
            isPrimary: Boolean(m.isPrimary),
            status: m.status,
            assignmentKind: m.assignmentKind ?? 'PERMANENT',
            startDate: iso(m.startDate),
            endDate: iso(m.endDate),
            positionSince: iso(m.positionAssignedAt ?? m.startDate),
        };
    }

    /** Active memberships of a member, primary first. */
    static async activeFor(companyId: string, companyMemberId: string): Promise<any[]> {
        return DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: toOid(companyMemberId), status: 'ACTIVE' })
            .select('departmentId organizationalPosition isPrimary status assignmentKind startDate endDate positionAssignedAt')
            .sort({ isPrimary: -1, startDate: 1 })
            .lean();
    }

    /** The member's active primary membership, or null. */
    static async primaryFor(companyId: string, companyMemberId: string): Promise<any | null> {
        return DepartmentMembership.findOne({ companyId: toOid(companyId), companyMemberId: toOid(companyMemberId), status: 'ACTIVE', isPrimary: true })
            .select('departmentId organizationalPosition isPrimary status assignmentKind startDate endDate positionAssignedAt')
            .lean();
    }

    /** Every membership of a member, newest first (history included). */
    static async historyFor(companyId: string, companyMemberId: string): Promise<any[]> {
        return DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: toOid(companyMemberId) }).sort({ startDate: -1 }).lean();
    }

    /** Ids of departments a member belongs to now. */
    static async departmentIdsFor(companyId: string, companyMemberId: string): Promise<string[]> {
        const rows = await DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: toOid(companyMemberId), status: 'ACTIVE' }).select('departmentId').lean();
        return rows.map((r: any) => String(r.departmentId));
    }

    /**
     * Adds a member to a department. Same company for both, an active member, a department that
     * is not archived, a known position, no duplicate active membership, one primary at most.
     * @throws 400 / 404 / 409 with plain messages
     */
    static async assign(companyId: string, actorUserId: string, input: AssignMembershipInput): Promise<IDepartmentMembershipDocument> {
        if (!isObjectId(input.departmentId) || !isObjectId(input.companyMemberId)) throw AppError.badRequest('Department or member is invalid');
        const position = String(input.organizationalPosition || 'MEMBER').toUpperCase();
        if (!DepartmentValidationService.isKnownPosition(position)) throw AppError.badRequest('Unknown organizational position');

        const [department, member]: any[] = await Promise.all([
            Department.findOne({ _id: toOid(input.departmentId) }).select('companyId status').lean(),
            CompanyMember.findOne({ _id: toOid(input.companyMemberId) }).select('companyId status').lean(),
        ]);
        // Records of another company are reported as not found.
        if (!department || String(department.companyId) !== companyId) throw AppError.notFound('Department not found');
        if (!member || String(member.companyId) !== companyId) throw AppError.notFound('Member not found');
        // ORG 2: only active departments take new members (inactive and archived keep their history).
        if (department.status !== 'ACTIVE') throw AppError.badRequest(department.status === 'ARCHIVED' ? 'Members cannot be added to an archived department' : 'Members cannot be added to an inactive department');
        if (member.status !== 'ACTIVE') throw AppError.badRequest('Only active members can be added to a department');

        const base = { companyId: toOid(companyId), companyMemberId: toOid(input.companyMemberId), status: 'ACTIVE' as const };
        // ORG 8A: the check and the insert run under the company organization lock (as every other
        // membership writer does), so a concurrent reactivation of a SUSPENDED membership cannot slip
        // between them. The partial unique indexes cover ACTIVE only until the migration in
        // docs/ORG_MEMBERSHIP_INDEX_MIGRATION.md is approved.
        const { DepartmentManagementService } = await import('./department-management.service.js');
        try {
            return await DepartmentManagementService.inCompanyTransaction(companyId, async (session) => {
                if (await DepartmentMembership.exists({ ...base, status: { $in: ['ACTIVE', 'SUSPENDED'] }, departmentId: toOid(input.departmentId) } as any).session(session)) {
                    throw AppError.conflict('This member already belongs to this department');
                }
                if (input.isPrimary && await DepartmentMembership.exists({ ...base, isPrimary: true }).session(session)) {
                    throw AppError.conflict('This member already has a primary department');
                }
                const [created] = await DepartmentMembership.create([{
                    ...base,
                    departmentId: toOid(input.departmentId),
                    organizationalPosition: position,
                    isPrimary: Boolean(input.isPrimary),
                    assignmentKind: input.assignmentKind ?? 'PERMANENT',
                    startDate: input.startDate ?? new Date(),
                    assignedBy: toOid(actorUserId),
                }], { session });
                return created;
            });
        } catch (error: any) {
            // Two requests at once: the partial unique indexes decide.
            if (error?.code === 11000) throw AppError.conflict('This membership already exists');
            throw error;
        }
    }

    /**
     * Ends an active membership (kept as history). `expectedVersion` makes it fail with 409
     * when someone else changed it meanwhile.
     */
    static async end(companyId: string, membershipId: string, actorUserId: string, options: { reason?: string; expectedVersion?: number; endDate?: Date } = {}) {
        if (!isObjectId(membershipId)) throw AppError.notFound('Membership not found');
        const membership = await DepartmentMembership.findOne({ _id: toOid(membershipId), companyId: toOid(companyId) });
        if (!membership) throw AppError.notFound('Membership not found');
        // ORG 7B: a SUSPENDED membership can be ended too; full lifecycle management is in OrgMembershipService.
        if (membership.status === 'ENDED') throw AppError.conflict('This membership has already ended');
        if (options.expectedVersion !== undefined && membership.version !== options.expectedVersion) {
            throw AppError.conflict('This membership was changed by someone else. Reload and try again.');
        }
        membership.status = 'ENDED';
        membership.endDate = options.endDate ?? new Date();
        membership.endedBy = toOid(actorUserId);
        membership.updatedBy = toOid(actorUserId);
        membership.endReason = options.reason ? String(options.reason).slice(0, 200) : null;
        try {
            return await membership.save();
        } catch (error: any) {
            if (error?.name === 'VersionError') throw AppError.conflict('This membership was changed by someone else. Reload and try again.');
            throw error;
        }
    }
}

export default DepartmentMembershipService;
