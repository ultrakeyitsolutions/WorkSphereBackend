import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { User } from './user.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { sendSuccess } from '../../utils/response';
import { catchAsync } from '../../utils/catchAsync';
import { AppError } from '../../utils/AppError';
import { getRedisClient } from '../../config/redis';
import {
    buildWorkLocation,
    computeProfileRequirements,
    formatCompanyProfileRef,
    resolveMemberOrganizationContext,
    validateAvatarUrl,
    validatePhoneNumber,
    validateProfileName,
} from './profile-enrichment.util';

const COMPANY_SELECT_FIELDS =
    'name slug logoUrl size industry domain status address city state postalCode country timezone companyEmail companyPhone website';

async function buildEnrichedUserProfile(userId: string) {
    const user: any = await User.findById(userId)
        .select('-password')
        .populate('role', 'name description')
        .populate('companyId', COMPANY_SELECT_FIELDS)
        .lean();

    if (!user) {
        throw AppError.notFound('User not found');
    }

    const companyObj = user.companyId && typeof user.companyId === 'object' ? user.companyId : null;
    const companyId = companyObj?._id || user.companyId || null;

    let memberDetails: any = null;
    if (companyId) {
        memberDetails = await CompanyMember.findOne({
            userId: user._id,
            companyId,
        })
            .populate('roleId', 'name')
            .populate('designationId', 'name')
            .lean();
    }

    const orgContext = companyId
        ? await resolveMemberOrganizationContext(companyId, user._id, memberDetails?._id || null)
        : { departments: [], primaryDepartment: null, teams: [], reportingManager: null };

    const company = formatCompanyProfileRef(companyObj);
    const workLocation = buildWorkLocation(companyObj);

    return {
        id: user._id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber || null,
        avatar: user.avatar || null,
        status: user.status,
        accountStatus: user.accountStatus || user.status,
        isActive: user.isActive,
        mfaEnabled: Boolean(user.mfaEnabled),
        mustChangePassword: Boolean(user.mustChangePassword),
        createdAt: user.createdAt || null,
        updatedAt: user.updatedAt || null,
        role: user.role,
        company,
        workLocation,
        member: memberDetails
            ? {
                  id: memberDetails._id,
                  memberType: memberDetails.memberType || null,
                  role: memberDetails.roleId || null,
                  designation: memberDetails.designationId || null,
                  biometricId: memberDetails.biometricId || null,
                  status: memberDetails.status,
                  joinedAt: memberDetails.joinedAt || null,
                  leftAt: memberDetails.leftAt || null,
                  departments: orgContext.departments,
                  primaryDepartment: orgContext.primaryDepartment,
                  teams: orgContext.teams,
                  reportingManager: orgContext.reportingManager,
              }
            : orgContext.departments.length > 0 || orgContext.teams.length > 0 || orgContext.reportingManager
            ? {
                  id: null,
                  memberType: null,
                  role: null,
                  designation: null,
                  biometricId: null,
                  status: user.status,
                  joinedAt: user.createdAt || null,
                  leftAt: null,
                  departments: orgContext.departments,
                  primaryDepartment: orgContext.primaryDepartment,
                  teams: orgContext.teams,
                  reportingManager: orgContext.reportingManager,
              }
            : null,
        requirements: computeProfileRequirements(user),
    };
}

export class UserProfileController {
    /**
     * GET /api/v1/user/profile
     * GET /api/v1/member/profile
     * Fetch the logged-in user's profile with organization metadata and completeness status.
     */
    static getProfile = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const userId = req.user?.userId;
        if (!userId) {
            throw AppError.unauthorized('User context is required');
        }

        const profile = await buildEnrichedUserProfile(userId);
        return sendSuccess(res, 'Profile retrieved successfully', profile);
    });

    /**
     * PATCH /api/v1/user/profile
     * PUT /api/v1/user/profile
     * PATCH /api/v1/member/profile
     * Self-service update of permitted personal fields ONLY (name, phoneNumber, avatar).
     * Company-controlled fields (email, role, designation, department, team, status,
     * biometricId, joinedAt, companyId) are strictly ignored here.
     */
    static updateProfile = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const userId = req.user?.userId;
        if (!userId) {
            throw AppError.unauthorized('User context is required');
        }

        const { name, phoneNumber, avatar } = req.body || {};

        const updateFields: Record<string, any> = {};
        if (name !== undefined) {
            updateFields.name = validateProfileName(name);
        }
        if (phoneNumber !== undefined) {
            updateFields.phoneNumber = validatePhoneNumber(phoneNumber);
        }
        if (avatar !== undefined) {
            updateFields.avatar = validateAvatarUrl(avatar);
        }

        if (Object.keys(updateFields).length === 0) {
            throw AppError.badRequest('No valid profile fields provided for update');
        }

        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { $set: updateFields },
            { returnDocument: 'after', runValidators: true }
        )
            .select('_id companyId')
            .lean();

        if (!updatedUser) {
            throw AppError.notFound('User not found');
        }

        // Best-effort cache invalidation so profile edits propagate across sessions/services
        try {
            const redis = getRedisClient();
            if (redis) {
                const keys = [`user:${userId}`];
                if (updatedUser.companyId) {
                    keys.push(`worksphere:cache:member:${String(updatedUser.companyId)}:${userId}`);
                }
                await redis.del(...keys).catch(() => {});
            }
        } catch {}

        const profile = await buildEnrichedUserProfile(userId);
        return sendSuccess(res, 'Profile updated successfully', profile);
    });
}
