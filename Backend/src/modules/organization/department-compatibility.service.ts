/**
 * Legacy compatibility between the dedicated Department model and the older references (ORG 1D / 1E).
 *
 * Today three things are called "department" without being one:
 *   Team.departmentId                → a Designation id (job title), plus free text departmentName
 *   ManagerAssignment.departmentId   → a Designation id; DEPARTMENT assignments reach teams whose
 *                                      Team.departmentId matches (TeamAccessService)
 *   ?departmentId= on attendance, live/detailed monitoring and dashboard workload filters
 *                                    → matched against CompanyMember.designationId
 * They all keep working unchanged. The dedicated link is Team.organizationDepartmentId
 * (additive). Designation ids are never reinterpreted as Department ids: an explicit mapping
 * (department-migration-plan.ts) is required to move a team.
 */
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Team } from '../teams/team.model';
import { Department } from './department.model';
import { isObjectId } from './department-validation.service';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const LIVE_TEAM = { isArchived: { $ne: true } };

export interface TeamDepartmentReference {
    teamId: string;
    /** Legacy designation id stored as Team.departmentId (not a Department). */
    legacyDesignationId: string | null;
    legacyDepartmentName: string | null;
    /** The dedicated Department, when linked. */
    departmentId: string | null;
    state: 'LINKED' | 'LEGACY_ONLY' | 'UNASSIGNED';
}

export class DepartmentCompatibilityService {
    /** How a team refers to a department today (pure). */
    static describeTeam(team: { _id: unknown; departmentId?: unknown; departmentName?: unknown; organizationDepartmentId?: unknown }): TeamDepartmentReference {
        const departmentId = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
        const legacyDesignationId = team.departmentId ? String(team.departmentId) : null;
        const legacyDepartmentName = team.departmentName ? String(team.departmentName) : null;
        return {
            teamId: String(team._id),
            legacyDesignationId,
            legacyDepartmentName,
            departmentId,
            state: departmentId ? 'LINKED' : legacyDesignationId || legacyDepartmentName ? 'LEGACY_ONLY' : 'UNASSIGNED',
        };
    }

    /** Live teams linked to these departments, counted per department (one aggregation). */
    static async teamCounts(companyId: string, departmentIds: string[]): Promise<Map<string, number>> {
        const counts = new Map<string, number>();
        if (departmentIds.length === 0) return counts;
        const rows = await Team.aggregate([
            { $match: { companyId: toOid(companyId), organizationDepartmentId: { $in: departmentIds.map(toOid) }, ...LIVE_TEAM } },
            { $group: { _id: '$organizationDepartmentId', n: { $sum: 1 } } },
        ]);
        for (const row of rows) counts.set(String(row._id), row.n);
        return counts;
    }

    /** Ids of live teams of one department. */
    static async teamIdsOf(companyId: string, departmentId: string): Promise<string[]> {
        const rows = await Team.find({ companyId: toOid(companyId), organizationDepartmentId: toOid(departmentId), ...LIVE_TEAM }).select('_id').lean();
        return rows.map((r: any) => String(r._id));
    }

    /** Departments linked to these teams (for relationship scope). */
    static async departmentIdsOfTeams(companyId: string, teamFilter: Record<string, unknown>): Promise<string[]> {
        const ids = await Team.distinct('organizationDepartmentId', {
            companyId: toOid(companyId), ...LIVE_TEAM, organizationDepartmentId: { $type: 'objectId' }, ...teamFilter,
        });
        return ids.map(String);
    }

    /**
     * Links a team to a department (or unlinks it with null). Internal: used by the migration
     * tooling and by ORG 2. Leaves the legacy departmentId/departmentName untouched.
     * @returns the previous link, for the audit trail and rollback
     */
    static async linkTeam(companyId: string, teamId: string, departmentId: string | null): Promise<{ previous: string | null; changed: boolean }> {
        if (!isObjectId(teamId)) throw AppError.notFound('Team not found');
        const team: any = await Team.findOne({ _id: toOid(teamId), companyId: toOid(companyId) }).select('organizationDepartmentId').lean();
        if (!team) throw AppError.notFound('Team not found');
        if (departmentId) {
            if (!isObjectId(departmentId)) throw AppError.badRequest('Department is invalid');
            const department: any = await Department.findOne({ _id: toOid(departmentId) }).select('companyId status').lean();
            if (!department || String(department.companyId) !== companyId) throw AppError.badRequest('Department was not found');
            // ORG 2: only active departments take new team links.
            if (department.status !== 'ACTIVE') throw AppError.badRequest(department.status === 'ARCHIVED' ? 'Teams cannot be linked to an archived department' : 'Teams cannot be linked to an inactive department');
        }
        const previous = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
        if (previous === departmentId) return { previous, changed: false };
        await Team.updateOne(
            { _id: toOid(teamId), companyId: toOid(companyId) },
            departmentId ? { $set: { organizationDepartmentId: toOid(departmentId) } } : { $unset: { organizationDepartmentId: 1 } }
        );
        return { previous, changed: true };
    }
}

export default DepartmentCompatibilityService;
