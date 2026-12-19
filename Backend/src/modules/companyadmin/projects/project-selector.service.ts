import { buildSearchRegex } from '../../../utils/regex';
import { Types } from 'mongoose';
import CompanyMember from '../invitations/company-member.model';
import CompanyRole from '../invitations/roles/company-role.model';
import { ManagerAssignment } from '../../manager/models/manager-assignment.model';

/** Company role names treated as managers in the project-manager picker. */
const MANAGER_ROLE_NAME = /manager|team\s*lead/i;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface SelectorItem {
    id: string;
    name: string;
    email: string;
    avatar?: string | null;
    memberType?: string;
    role?: { name: string } | null;
    designation?: { name: string } | null;
}

export interface SelectorResult {
    data: SelectorItem[];
    pagination: {
        page: number;
        limit: number;
        total: number;
        totalPages: number;
    };
}

// ─── Shared query shape ────────────────────────────────────────────────────────

export interface SelectorQuery {
    page?: number;
    limit?: number;
    search?: string;
}

// ─── ProjectSelectorService ────────────────────────────────────────────────────

export class ProjectSelectorService {

    /**
     * Internal method — fetches active members of a specific type for a company.
     * Returns minimal fields: id, name, email.
     * Used by the three selector endpoints (employees, managers, clients).
     */
    private static async fetchByType(
        companyId: string,
        memberType: 'EMPLOYEE' | 'MANAGER' | 'CLIENT' | ('EMPLOYEE' | 'MANAGER' | 'CLIENT')[],
        query: SelectorQuery,
        /** Extra ways to qualify, OR-ed with the memberType filter (e.g. manager assignments). */
        extraMatch: Record<string, any>[] = []
    ): Promise<SelectorResult> {
        const page = Math.max(1, query.page ?? 1);
        const limit = Math.min(200, Math.max(1, query.limit ?? 50));
        const skip = (page - 1) * limit;

        // Build aggregation pipeline: join CompanyMember → User, filter, project
        const typeMatch = { memberType: Array.isArray(memberType) ? { $in: memberType } : memberType };
        const matchStage: Record<string, any> = {
            companyId: new Types.ObjectId(companyId),
            status: 'ACTIVE',
            ...(extraMatch.length ? { $or: [typeMatch, ...extraMatch] } : typeMatch),
        };

        const pipeline: any[] = [
            { $match: matchStage },
            // Join User document
            {
                $lookup: {
                    from: 'users',
                    localField: 'userId',
                    foreignField: '_id',
                    as: 'user',
                },
            },
            { $unwind: '$user' },
            // Only keep active, non-deactivated users
            {
                $match: {
                    'user.isActive': true,
                    'user.status': { $ne: 'DEACTIVATED' },
                },
            },
        ];

        // Optional name/email search
        if (query.search?.trim()) {
            const regex = buildSearchRegex(query.search);
            pipeline.push({
                $match: {
                    $or: [
                        { 'user.name': { $regex: regex } },
                        { 'user.email': { $regex: regex } },
                    ],
                },
            });
        }

        // Role + designation names, so pickers can show "Project Manager · Engineering"
        pipeline.push(
            { $lookup: { from: 'companyroles', localField: 'roleId', foreignField: '_id', as: 'companyRole' } },
            { $lookup: { from: 'designations', localField: 'designationId', foreignField: '_id', as: 'designationDoc' } },
            {
                $project: {
                    _id: 0,
                    id: { $toString: '$userId' },
                    name: '$user.name',
                    email: '$user.email',
                    avatar: { $ifNull: ['$user.avatar', null] },
                    memberType: '$memberType',
                    role: {
                        $cond: [
                            { $gt: [{ $size: '$companyRole' }, 0] },
                            { name: { $arrayElemAt: ['$companyRole.name', 0] } },
                            null,
                        ],
                    },
                    designation: {
                        $cond: [
                            { $gt: [{ $size: '$designationDoc' }, 0] },
                            { name: { $arrayElemAt: ['$designationDoc.name', 0] } },
                            null,
                        ],
                    },
                },
            }
        );

        // Paginate using $facet
        pipeline.push({
            $facet: {
                metadata: [{ $count: 'total' }],
                data: [
                    { $sort: { name: 1 } },
                    { $skip: skip },
                    { $limit: limit },
                ],
            },
        });

        const [result] = await CompanyMember.aggregate(pipeline);
        const total = result?.metadata?.[0]?.total ?? 0;

        return {
            data: result?.data ?? [],
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        };
    }

    // ─── Public selectors ─────────────────────────────────────────────────────

    /**
     * GET /api/v1/company/projects/selectors/employees
     * Returns all active EMPLOYEE members of the company.
     */
    static async getEmployeeSelector(companyId: string, query: SelectorQuery): Promise<SelectorResult> {
        return ProjectSelectorService.fetchByType(companyId, 'EMPLOYEE', query);
    }

    /**
     * GET /api/v1/company/projects/selectors/managers
     * Returns all active MANAGER members of the company.
     */
    static async getManagerSelector(companyId: string, query: SelectorQuery): Promise<SelectorResult> {
        // A "manager" is any active member who is MANAGER type, OR has an active manager
        // assignment (same rule as the Managers page), OR holds a company role named like
        // "Manager" / "Team Lead" (roles are labels, so admins often invite managers as EMPLOYEE).
        const cId = new Types.ObjectId(companyId);
        const [assignedManagerIds, managerRoles] = await Promise.all([
            ManagerAssignment.distinct('managerId', { companyId: cId, isActive: true }),
            CompanyRole.find({ companyId: cId, isActive: true }).select('_id name').lean(),
        ]);
        const managerRoleIds = managerRoles.filter((r: any) => MANAGER_ROLE_NAME.test(r.name)).map((r: any) => r._id);

        const extra: Record<string, any>[] = [];
        if (assignedManagerIds.length) extra.push({ userId: { $in: assignedManagerIds } });
        if (managerRoleIds.length) extra.push({ roleId: { $in: managerRoleIds }, memberType: { $ne: 'CLIENT' } });

        return ProjectSelectorService.fetchByType(companyId, 'MANAGER', query, extra);
    }

    /**
     * GET /api/v1/company/projects/selectors/clients
     * Returns all active CLIENT members of the company.
     */
    static async getClientSelector(companyId: string, query: SelectorQuery): Promise<SelectorResult> {
        return ProjectSelectorService.fetchByType(companyId, 'CLIENT', query);
    }

    /**
     * GET /api/v1/company/projects/selectors/members
     * Returns all active assignable company members (EMPLOYEE and MANAGER).
     */
    static async getMemberSelector(companyId: string, query: SelectorQuery): Promise<SelectorResult> {
        return ProjectSelectorService.fetchByType(companyId, ['EMPLOYEE', 'MANAGER'], query);
    }
}
