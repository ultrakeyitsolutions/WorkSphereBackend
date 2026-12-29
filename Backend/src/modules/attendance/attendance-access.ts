import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { requireModuleAccess } from '../../middleware/module-access.middleware';

const attendanceModule = requireModuleAccess('attendance');
const leaveModule = requireModuleAccess('leave');

const LEAVE_PATHS = /^\/(admin\/)?(leaves|comp-offs)(\/|$)/i;
/** Holidays are also read by the calendar and shift screens. */
const OPEN_PATHS = /^\/holidays(\/|$)/i;

/**
 * Module Access for every attendance address. Used inside the attendance routers, so all the
 * paths they are mounted at (`/attendance`, `/company/attendance`, `/admin/attendance`…) answer alike:
 * leave and comp-off need Leave, holidays need no module, everything else needs Attendance.
 */
export const requireAttendanceAccess = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (OPEN_PATHS.test(req.path)) return next();
    return (LEAVE_PATHS.test(req.path) ? leaveModule : attendanceModule)(req, res, next);
};
