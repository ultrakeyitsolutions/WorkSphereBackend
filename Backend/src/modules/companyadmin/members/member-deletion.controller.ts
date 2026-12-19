import { Response } from 'express';
import { AuthenticatedRequest } from '../../../modules/auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { MemberDeletionService } from './member-deletion.service';
import { sendSuccess } from '../../../utils/response';
import { Types } from 'mongoose';

const VALID_MODES = ['MEMBER_ONLY', 'ENTIRE_RECORD'] as const;
type Mode = (typeof VALID_MODES)[number];

export const deleteMember = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = (req.user?.companyId || '') as string;
    const memberId = (req.params.memberId || '') as string;
    const { deletionMode, confirmation } = req.body || {};

    if (!companyId || !Types.ObjectId.isValid(companyId)) {
        return res.status(400).json({ success: false, message: 'Company context not found or invalid' });
    }
    if (!memberId || !Types.ObjectId.isValid(memberId)) {
        return res.status(400).json({ success: false, message: 'Valid member ID is required' });
    }
    if (!deletionMode || !VALID_MODES.includes(deletionMode)) {
        return res.status(400).json({ success: false, message: 'Invalid deletion mode. Use MEMBER_ONLY or ENTIRE_RECORD.' });
    }
    if (deletionMode === 'ENTIRE_RECORD' && confirmation !== true) {
        return res.status(400).json({ success: false, message: 'Confirmation required for entire record deletion' });
    }

    const initiatorId = req.user?.userId as string;
    if (!initiatorId || !Types.ObjectId.isValid(initiatorId)) {
        return res.status(401).json({ success: false, message: 'User context not found in token' });
    }

    try {
        const result = await MemberDeletionService.deleteMember(
            new Types.ObjectId(companyId),
            new Types.ObjectId(memberId),
            deletionMode as Mode,
            new Types.ObjectId(initiatorId),
            req.body?.reason,
            req.user?.role || '',
            deletionMode === 'ENTIRE_RECORD' ? true : undefined
        );
        return sendSuccess(res, result.message, result.data);
    } catch (err: any) {
        const status = err?.statusCode && err.statusCode < 500 ? err.statusCode : 400;
        return res.status(status).json({ success: false, message: err?.message || 'Member deletion failed' });
    }
});

/** GET preview — what each deletion mode will affect, shown before confirming. */
export const getMemberDeletionPlan = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = (req.user?.companyId || '') as string;
    const memberId = (req.params.memberId || '') as string;
    const initiatorId = req.user?.userId as string | undefined;

    if (!companyId || !Types.ObjectId.isValid(companyId) || !memberId || !Types.ObjectId.isValid(memberId)) {
        return res.status(400).json({ success: false, message: 'Valid Company ID and Member ID are required' });
    }

    try {
        const plan = await MemberDeletionService.getDeletionPlan(
            new Types.ObjectId(companyId),
            new Types.ObjectId(memberId),
            initiatorId && Types.ObjectId.isValid(initiatorId) ? new Types.ObjectId(initiatorId) : undefined
        );
        return sendSuccess(res, 'Deletion plan preview retrieved successfully', plan);
    } catch (err: any) {
        const status = err?.statusCode && err.statusCode < 500 ? err.statusCode : 400;
        return res.status(status).json({ success: false, message: err?.message || 'Failed to load deletion plan' });
    }
});
