import { Response } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { AttendanceGeofenceService } from './attendance-geofence.service';

const context = (req: AuthenticatedRequest): { companyId: string; userId: string } => {
    const companyId = req.user?.companyId;
    const userId = req.user?.userId;
    if (!companyId || !userId) throw AppError.unauthorized('Company context is required.');
    return { companyId: String(companyId), userId: String(userId) };
};

export class AttendanceGeofenceController {
    /** Employee: whether check-in/check-out needs a location. */
    static getPunchConfig = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId } = context(req);
        sendSuccess(res, 'Attendance location settings.', await AttendanceGeofenceService.getPunchConfig(companyId));
    });

    static getSettings = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId } = context(req);
        sendSuccess(res, 'Attendance location settings.', await AttendanceGeofenceService.getSettings(companyId));
    });

    static updateSettings = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = context(req);
        const result = await AttendanceGeofenceService.updateSettings(companyId, userId, req.body);
        sendSuccess(res, 'Attendance location settings updated.', result);
    });

    static listLocations = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId } = context(req);
        sendSuccess(res, 'Attendance locations.', await AttendanceGeofenceService.listLocations(companyId));
    });

    static getAssignmentOptions = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId } = context(req);
        sendSuccess(res, 'Assignment options.', await AttendanceGeofenceService.getAssignmentOptions(companyId));
    });

    static getLocation = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId } = context(req);
        sendSuccess(res, 'Attendance location.', await AttendanceGeofenceService.getLocation(companyId, String(req.params.id)));
    });

    static createLocation = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = context(req);
        const result = await AttendanceGeofenceService.createLocation(companyId, userId, req.body);
        sendSuccess(res, 'Location added.', result, 201);
    });

    static updateLocation = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = context(req);
        const result = await AttendanceGeofenceService.updateLocation(companyId, userId, String(req.params.id), req.body);
        sendSuccess(res, 'Location updated.', result);
    });

    static setLocationStatus = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = context(req);
        const isActive = !!req.body.isActive;
        const result = await AttendanceGeofenceService.setLocationActive(companyId, userId, String(req.params.id), isActive);
        sendSuccess(res, isActive ? 'Location activated.' : 'Location deactivated.', result);
    });

    static deleteLocation = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId } = context(req);
        const result = await AttendanceGeofenceService.deleteLocation(companyId, String(req.params.id));
        sendSuccess(res, 'Location deleted.', result);
    });
}
