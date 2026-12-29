import { applyLeaveSchema } from '../companyadmin/leave/leave-admin.validator';
import { Router } from 'express';
import { AttendanceController } from './attendance.controller';
import { adjustBreakSchema, BreakController, breakPolicySchema } from './breaks/break.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { authorizeRoles } from '../../middleware/authorization.middleware';
import { validateRequest } from '../../middleware/validateRequest';
import { requireFeature } from '../../middleware/entitlement.middleware';
import { requireCompanyFeature } from '../../middleware/feature-toggle.middleware';
import { requireAttendanceAccess } from './attendance-access';
import {
    lateArrivalsQuerySchema,
    companyAttendanceRecordsQuerySchema,
    createHolidaySchema,
    updateHolidaySchema,
    holidayYearSchema,
    updateHolidayCalendarSchema,
    copyHolidaysSchema,
    optionalHolidayPickSchema,
    compOffReviewSchema,
} from './attendance.validator';
import { AttendanceGeofenceController } from './geofence/attendance-geofence.controller';
import {
    updateGeofenceSettingsSchema,
    createAttendanceLocationSchema,
    updateAttendanceLocationSchema,
    setAttendanceLocationStatusSchema,
    attendanceLocationIdSchema,
} from './geofence/attendance-geofence.validator';

const router = Router();

// Signed in, with the Attendance module (Leave for leave and comp-off; holidays are open).
// Company-wide data and decisions are also restricted to admins, per route below.
router.use(authenticate);
router.use(requireAttendanceAccess);

const adminOnly = authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN');

/**
 * @route   GET /api/v1/company/attendance/summary
 * @desc    Company attendance summary or employee monthly summary based on query params
 */
router.get('/summary', (req, res, next) => {
    if (req.query.month || req.query.year) {
        return AttendanceController.getSummary(req as any, res, next);
    }
    return adminOnly(req as any, res, () => {
        return AttendanceController.getCompanyAttendanceSummary(req as any, res, next);
    });
});

/**
 * @route   GET /api/v1/company/attendance/late-arrivals
 * @desc    Top late arrivals ranking by late minutes with deterministic tie-breaking
 */
router.get(
    '/late-arrivals',
    adminOnly,
    requireFeature('BASIC_ANALYTICS'),
    validateRequest(lateArrivalsQuerySchema),
    AttendanceController.getCompanyLateArrivals
);

/**
 * @route   GET /api/v1/company/attendance/records
 * @desc    Paginated company attendance records with filters (status, late-only, incomplete)
 */
router.get(
    '/records',
    adminOnly,
    validateRequest(companyAttendanceRecordsQuerySchema),
    AttendanceController.getCompanyAttendanceRecords
);

/**
 * @route   GET /api/v1/company/attendance/admin
 * @desc    Admin daily workforce attendance list with shift, status, and punches
 */
router.get('/admin', adminOnly, AttendanceController.getAdminAttendanceList);

/**
 * @route   GET /api/v1/company/attendance/calendar
 * @desc    Calendar view & breakdown for the company / employee
 */
router.get('/calendar', AttendanceController.getCalendar);

/**
 * @route   GET /api/v1/company/attendance/admin/employees/:employeeId/calendar
 * @desc    Admin view of specific employee attendance calendar
 */
router.get(
    '/admin/employees/:employeeId/calendar',
    adminOnly,
    AttendanceController.getAdminEmployeeCalendar
);

/**
 * @route   POST /api/v1/company/attendance/admin/finalize
 * @desc    Finalize unpunched workforce attendance for a date
 */
router.post('/admin/finalize', adminOnly, AttendanceController.finalizeDailyAttendance);

/**
 * ── Adjustments Endpoints ──
 */
router.post('/adjustments', requireCompanyFeature('enableAttendanceAdjustments'), AttendanceController.requestAdjustment);
router.get('/adjustments', AttendanceController.getAdjustments);
router.patch('/admin/adjustments/:id/approve', adminOnly, AttendanceController.approveAdjustment);
router.patch('/admin/adjustments/:id/reject', adminOnly, AttendanceController.rejectAdjustment);

/**
 * ── Leaves Endpoints ──
 */
router.post('/leaves', validateRequest(applyLeaveSchema), AttendanceController.applyLeave);
router.get('/leaves', AttendanceController.getLeaves);
router.get('/leaves/preview', AttendanceController.previewLeave);
router.patch('/leaves/:id/cancel', AttendanceController.cancelLeave);
router.patch('/admin/leaves/:id/approve', adminOnly, AttendanceController.approveLeave);
router.patch('/admin/leaves/:id/approve-breakdown', adminOnly, AttendanceController.approveLeaveWithBreakdown);
router.patch('/admin/leaves/:id/reject', adminOnly, AttendanceController.rejectLeave);
router.post('/admin/leaves/:id/request-revision', adminOnly, AttendanceController.requestRevision);

/**
 * ── Holidays Endpoints ──
 */
router.post('/holidays', adminOnly, validateRequest(createHolidaySchema), AttendanceController.createHoliday);
router.get('/holidays', AttendanceController.getHolidays);
// Self-service (any member): the holidays that apply to me, and my optional-holiday picks
router.get('/holidays/mine', AttendanceController.getMyHolidays);
router.post('/holidays/:id/pick', validateRequest(optionalHolidayPickSchema), AttendanceController.pickOptionalHoliday);
// Yearly list: settings, publish drafts, lock/unlock, copy from another year
router.post('/holidays/copy', adminOnly, validateRequest(copyHolidaysSchema), AttendanceController.copyHolidays);
router.get('/holidays/calendar/:year', adminOnly, validateRequest(holidayYearSchema), AttendanceController.getHolidayCalendar);
router.patch('/holidays/calendar/:year', adminOnly, validateRequest(updateHolidayCalendarSchema), AttendanceController.updateHolidayCalendar);
router.post('/holidays/calendar/:year/publish', adminOnly, validateRequest(holidayYearSchema), AttendanceController.publishHolidayYear);
router.post('/holidays/calendar/:year/lock', adminOnly, validateRequest(holidayYearSchema), AttendanceController.lockHolidayYear);
router.post('/holidays/calendar/:year/unlock', adminOnly, validateRequest(holidayYearSchema), AttendanceController.unlockHolidayYear);
router.put('/holidays/:id', adminOnly, validateRequest(updateHolidaySchema), AttendanceController.updateHoliday);
router.delete('/holidays/:id', adminOnly, AttendanceController.deleteHoliday);

/**
 * ── Comp-off Endpoints ──
 */
router.get('/comp-offs/mine', AttendanceController.getMyCompOffs);
router.get('/admin/comp-offs', adminOnly, AttendanceController.getCompOffs);
router.patch('/admin/comp-offs/:id/approve', adminOnly, validateRequest(compOffReviewSchema), AttendanceController.approveCompOff);
router.patch('/admin/comp-offs/:id/reject', adminOnly, validateRequest(compOffReviewSchema), AttendanceController.rejectCompOff);

/**
 * ── Reports Endpoints ──
 */
router.get('/reports/daily', adminOnly, AttendanceController.getDailyReport);
router.get('/reports/weekly', adminOnly, AttendanceController.getWeeklyReport);
router.get('/reports/monthly', adminOnly, AttendanceController.getMonthlyReport);
router.get('/reports/employee/:employeeId', adminOnly, AttendanceController.getEmployeeReport);

// ─── Location-based attendance (geofencing) ──────────────────────────────────
// Employees read only whether a location is needed for check-in/check-out (no coordinates).
// Managing locations is a Company Admin setting (same adminOnly guard as holidays and reports).
router.get('/geofence/config', AttendanceGeofenceController.getPunchConfig);
router.get('/geofence/settings', adminOnly, AttendanceGeofenceController.getSettings);
router.put('/geofence/settings', adminOnly, validateRequest(updateGeofenceSettingsSchema), AttendanceGeofenceController.updateSettings);
router.get('/geofence/assignment-options', adminOnly, AttendanceGeofenceController.getAssignmentOptions);
router.get('/geofence/locations', adminOnly, AttendanceGeofenceController.listLocations);
router.post('/geofence/locations', adminOnly, validateRequest(createAttendanceLocationSchema), AttendanceGeofenceController.createLocation);
router.get('/geofence/locations/:id', adminOnly, validateRequest(attendanceLocationIdSchema), AttendanceGeofenceController.getLocation);
router.put('/geofence/locations/:id', adminOnly, validateRequest(updateAttendanceLocationSchema), AttendanceGeofenceController.updateLocation);
router.patch('/geofence/locations/:id/status', adminOnly, validateRequest(setAttendanceLocationStatusSchema), AttendanceGeofenceController.setLocationStatus);
router.delete('/geofence/locations/:id', adminOnly, validateRequest(attendanceLocationIdSchema), AttendanceGeofenceController.deleteLocation);

// ─── Breaks ──────────────────────────────────────────────────────────────────
// History and report: admins see the company, managers their team, everyone else themselves.
router.get('/breaks', BreakController.getHistory);
router.get('/breaks/report', BreakController.getReport);
router.get('/breaks/options', BreakController.getOptions);
router.get('/breaks/policy', BreakController.getPolicy);
router.put('/breaks/policy', adminOnly, validateRequest(breakPolicySchema), BreakController.updatePolicy);
router.patch('/breaks/:id', adminOnly, validateRequest(adjustBreakSchema), BreakController.adjust);

/**
 * @route   GET /api/v1/company/attendance/status
 * @desc    The signed-in member's current attendance status (web and mobile headers call this path).
 *          ORG 12.1J: it was missing here, so `/:attendanceId` answered 400 "Invalid attendance ID
 *          format" on every page. Same handler and module check as GET /api/v1/attendance/status.
 */
router.get('/status', AttendanceController.getCurrentStatus);

/**
 * @route   GET /api/v1/company/attendance/:attendanceId
 * @desc    Attendance record detail: own record, a manager's team member, or any for admins (MUST be after all named routes)
 */
router.get('/:attendanceId', AttendanceController.getCompanyAttendanceRecordById);

export default router;
