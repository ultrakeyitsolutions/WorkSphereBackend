import mongoose, { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { DepartmentMembership } from '../organization/department-membership.model';
import { Team } from '../teams/team.model';
import { TeamMembership } from '../teams/organization/team-membership.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { User } from './user.model';

export interface ProfileDepartmentRef {
    id: string;
    name: string;
    code?: string | null;
    position: string;
    isPrimary: boolean;
    status: string;
    startDate?: Date | string | null;
}

export interface ProfileTeamRef {
    id: string;
    name: string;
    code?: string | null;
    position: string;
}

export interface ProfileManagerRef {
    id: string;
    companyMemberId?: string | null;
    name: string;
    email?: string | null;
    avatar?: string | null;
    designation?: string | null;
}

export interface MemberOrganizationContext {
    departments: ProfileDepartmentRef[];
    primaryDepartment: ProfileDepartmentRef | null;
    teams: ProfileTeamRef[];
    reportingManager: ProfileManagerRef | null;
}

/**
 * Formats a readable work location string from an existing Company document
 * without adding any new database schema fields.
 */
export function buildWorkLocation(company: any): string | null {
    if (!company || typeof company !== 'object') return null;
    const parts = [
        company.address,
        company.city,
        company.state,
        company.postalCode,
        company.country,
    ]
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean);

    if (parts.length > 0) return parts.join(', ');
    if (typeof company.timezone === 'string' && company.timezone.trim()) {
        return company.timezone.trim();
    }
    return null;
}

/**
 * Projects a populated Company document to safe public profile fields.
 */
export function formatCompanyProfileRef(company: any) {
    if (!company || typeof company !== 'object') return null;
    if (!company._id && !company.id && !company.name) return null;
    return {
        id: company._id || company.id,
        _id: company._id || company.id,
        name: company.name || null,
        slug: company.slug || null,
        logoUrl: company.logoUrl || null,
        size: company.size || null,
        industry: company.industry || null,
        domain: company.domain || null,
        status: company.status || null,
        companyEmail: company.companyEmail || null,
        companyPhone: company.companyPhone || null,
        website: company.website || null,
        address: company.address || null,
        city: company.city || null,
        state: company.state || null,
        postalCode: company.postalCode || null,
        country: company.country || null,
        timezone: company.timezone || null,
    };
}

/**
 * Validates and normalizes an editable profile full name.
 */
export function validateProfileName(raw: unknown): string {
    if (typeof raw !== 'string') {
        throw AppError.badRequest('Full name must be a text value');
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        throw AppError.badRequest('Full name is required');
    }
    if (trimmed.length > 120) {
        throw AppError.badRequest('Full name must be 120 characters or fewer');
    }
    return trimmed;
}

/**
 * Validates and normalizes an editable phone number (optional/nullable).
 */
export function validatePhoneNumber(raw: unknown): string | null {
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string') {
        throw AppError.badRequest('Phone number must be a text value');
    }
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length > 30) {
        throw AppError.badRequest('Phone number must be 30 characters or fewer');
    }
    if (!/^[+\d()\s.\-]+$/.test(trimmed)) {
        throw AppError.badRequest('Please enter a valid phone number');
    }
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
        throw AppError.badRequest('Phone number must contain between 7 and 15 digits');
    }
    return trimmed;
}

/**
 * Validates an avatar URL (allows https://, http://, or relative / paths).
 * Rejects dangerous schemes such as javascript: or data:.
 */
export function validateAvatarUrl(raw: unknown): string | null {
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string') {
        throw AppError.badRequest('Profile photo URL must be a text value');
    }
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length > 2048) {
        throw AppError.badRequest('Profile photo URL is too long');
    }
    if (trimmed.startsWith('/')) {
        return trimmed;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new Error('Invalid protocol');
        }
        return trimmed;
    } catch {
        throw AppError.badRequest('Profile photo URL must be a valid http(s) URL');
    }
}

/**
 * Escapes user input before constructing a RegExp.
 */
export function escapeRegex(value: string): string {
    return value.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Computes member profile completeness requirements using existing mandatory fields.
 */
export function computeProfileRequirements(user: any) {
    const missingRequirements: string[] = [];
    if (!user?.avatar || String(user.avatar).trim() === '') {
        missingRequirements.push('AVATAR_MISSING');
    }
    if (!user?.phoneNumber || String(user.phoneNumber).trim() === '') {
        missingRequirements.push('PHONE_MISSING');
    }
    if (!user?.name || String(user.name).trim() === '') {
        missingRequirements.push('NAME_MISSING');
    }
    const totalRequirements = 3;
    const completedRequirements = totalRequirements - missingRequirements.length;
    const completionPercentage = Math.round((completedRequirements / totalRequirements) * 100);
    const isProfileComplete = missingRequirements.length === 0;

    return {
        isProfileComplete,
        completionPercentage,
        missingRequirements,
        mandatoryNotice: !isProfileComplete
            ? 'Mandatory Requirement: Please upload your profile photo and verify contact details.'
            : null,
    };
}

/**
 * Resolves a member's departments, teams, and reporting manager from existing
 * organization and team collections (read-only, zero schema changes).
 */
export async function resolveMemberOrganizationContext(
    companyId: string | Types.ObjectId | null | undefined,
    userId: string | Types.ObjectId | null | undefined,
    companyMemberId?: string | Types.ObjectId | null
): Promise<MemberOrganizationContext> {
    const empty: MemberOrganizationContext = {
        departments: [],
        primaryDepartment: null,
        teams: [],
        reportingManager: null,
    };

    if (!companyId || !userId || mongoose.connection.readyState !== 1) {
        return empty;
    }

    const companyIdStr = String(companyId);
    const userIdStr = String(userId);
    if (!Types.ObjectId.isValid(companyIdStr) || !Types.ObjectId.isValid(userIdStr)) {
        return empty;
    }

    const cObjId = new Types.ObjectId(companyIdStr);
    const uObjId = new Types.ObjectId(userIdStr);
    const mObjId =
        companyMemberId && Types.ObjectId.isValid(String(companyMemberId))
            ? new Types.ObjectId(String(companyMemberId))
            : null;

    try {
        // 1. Departments from active DepartmentMembership rows
        const departments: ProfileDepartmentRef[] = [];
        let primaryDepartment: ProfileDepartmentRef | null = null;
        let primaryDeptObjId: Types.ObjectId | null = null;

        if (mObjId) {
            const deptMemberships: any[] = await DepartmentMembership.find({
                companyId: cObjId,
                companyMemberId: mObjId,
                status: 'ACTIVE',
            })
                .populate('departmentId', 'name code status')
                .sort({ isPrimary: -1, startDate: 1 })
                .lean();

            for (const dm of deptMemberships) {
                const dept = dm.departmentId;
                if (!dept || typeof dept !== 'object') continue;
                const entry: ProfileDepartmentRef = {
                    id: String(dept._id || dept.id),
                    name: dept.name,
                    code: dept.code || null,
                    position: dm.organizationalPosition || 'MEMBER',
                    isPrimary: Boolean(dm.isPrimary),
                    status: dm.status || 'ACTIVE',
                    startDate: dm.startDate || null,
                };
                departments.push(entry);
                if (dm.isPrimary && !primaryDepartment) {
                    primaryDepartment = entry;
                    primaryDeptObjId = new Types.ObjectId(String(dept._id));
                }
            }
            if (!primaryDepartment && departments.length > 0) {
                primaryDepartment = departments[0];
                primaryDeptObjId = new Types.ObjectId(departments[0].id);
            }
        }

        // 2. Teams from Team model (leadId, managerIds, memberIds) + TeamMembership positions
        const teamDocs: any[] = await Team.find({
            companyId: cObjId,
            isArchived: { $ne: true },
            $or: [
                { memberIds: uObjId },
                { managerIds: uObjId },
                { leadId: uObjId },
            ],
        })
            .select('name code leadId managerIds memberIds')
            .sort({ sortOrder: 1, name: 1 })
            .lean();

        const teamMembershipByTeam = new Map<string, any>();
        if (mObjId && teamDocs.length > 0) {
            const tms: any[] = await TeamMembership.find({
                companyId: cObjId,
                companyMemberId: mObjId,
                teamId: { $in: teamDocs.map((t) => t._id) },
                status: 'ACTIVE',
            })
                .select('teamId position reportsToCompanyMemberId')
                .lean();
            for (const tm of tms) {
                teamMembershipByTeam.set(String(tm.teamId), tm);
            }
        }

        const teams: ProfileTeamRef[] = teamDocs.map((t) => {
            const tm = teamMembershipByTeam.get(String(t._id));
            let position = tm?.position || 'TEAM_MEMBER';
            if (!tm) {
                if (t.leadId && String(t.leadId) === userIdStr) position = 'TEAM_LEAD';
                else if (Array.isArray(t.managerIds) && t.managerIds.some((id: any) => String(id) === userIdStr)) {
                    position = 'TEAM_MANAGER';
                }
            }
            return {
                id: String(t._id),
                name: t.name,
                code: t.code || null,
                position,
            };
        });

        // 3. Reporting Manager: priority order:
        //    (a) Explicit TeamMembership.reportsToCompanyMemberId
        //    (b) Lead of one of the member's teams (if not self)
        //    (c) Active HEAD of the member's primary department (if not self)
        let reportingManager: ProfileManagerRef | null = null;
        let managerUserId: string | null = null;
        let managerMemberId: string | null = null;

        for (const t of teamDocs) {
            const tm = teamMembershipByTeam.get(String(t._id));
            if (tm?.reportsToCompanyMemberId) {
                const mgrMember: any = await CompanyMember.findOne({
                    _id: tm.reportsToCompanyMemberId,
                    companyId: cObjId,
                })
                    .select('userId designationId')
                    .populate('designationId', 'name')
                    .lean();
                if (mgrMember && String(mgrMember.userId) !== userIdStr) {
                    managerUserId = String(mgrMember.userId);
                    managerMemberId = String(mgrMember._id);
                    const mgrUser: any = await User.findById(managerUserId)
                        .select('name email avatar')
                        .lean();
                    if (mgrUser) {
                        reportingManager = {
                            id: String(mgrUser._id),
                            companyMemberId: managerMemberId,
                            name: mgrUser.name,
                            email: mgrUser.email || null,
                            avatar: mgrUser.avatar || null,
                            designation: mgrMember.designationId?.name || null,
                        };
                        break;
                    }
                }
            }
        }

        if (!reportingManager) {
            for (const t of teamDocs) {
                if (t.leadId && String(t.leadId) !== userIdStr) {
                    const mgrUser: any = await User.findById(t.leadId)
                        .select('name email avatar')
                        .lean();
                    if (mgrUser) {
                        const mgrMember: any = await CompanyMember.findOne({
                            companyId: cObjId,
                            userId: mgrUser._id,
                        })
                            .select('_id designationId')
                            .populate('designationId', 'name')
                            .lean();
                        reportingManager = {
                            id: String(mgrUser._id),
                            companyMemberId: mgrMember ? String(mgrMember._id) : null,
                            name: mgrUser.name,
                            email: mgrUser.email || null,
                            avatar: mgrUser.avatar || null,
                            designation: mgrMember?.designationId?.name || null,
                        };
                        break;
                    }
                }
            }
        }

        if (!reportingManager && primaryDeptObjId) {
            const headDm: any = await DepartmentMembership.findOne({
                companyId: cObjId,
                departmentId: primaryDeptObjId,
                organizationalPosition: 'HEAD',
                status: 'ACTIVE',
            })
                .select('companyMemberId')
                .lean();
            if (headDm?.companyMemberId && (!mObjId || String(headDm.companyMemberId) !== String(mObjId))) {
                const headMember: any = await CompanyMember.findOne({
                    _id: headDm.companyMemberId,
                    companyId: cObjId,
                })
                    .select('userId designationId')
                    .populate('designationId', 'name')
                    .lean();
                if (headMember && String(headMember.userId) !== userIdStr) {
                    const headUser: any = await User.findById(headMember.userId)
                        .select('name email avatar')
                        .lean();
                    if (headUser) {
                        reportingManager = {
                            id: String(headUser._id),
                            companyMemberId: String(headMember._id),
                            name: headUser.name,
                            email: headUser.email || null,
                            avatar: headUser.avatar || null,
                            designation: headMember.designationId?.name || null,
                        };
                    }
                }
            }
        }

        return {
            departments,
            primaryDepartment,
            teams,
            reportingManager,
        };
    } catch {
        return empty;
    }
}
