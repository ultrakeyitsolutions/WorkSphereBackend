import { applyLeaveSchema } from '../companyadmin/leave/leave-admin.validator';
import { validateRequest } from '../../middleware/validateRequest';
import { Router } from 'express';
import { AttendanceController } from './attendance.controller';
import { BreakController, endBreakSchema, startBreakSchema } from './breaks/break.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { requireCompanyFeature } from '../../middleware/feature-toggle.middleware';
import { authorizeRoles } from '../../middleware/authorization.middleware';
import { isAdminRoleName } from '../permissions/effective-permissions';
import { requireAttendanceAccess } from './attendance-access';

// Same guard as company-attendance.routes.ts: company-wide data and decisions are admin-only.
const adminOnly = authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN');

const router = Router();

// Require authentication for all attendance routes
router.use(authenticate);
router.use(requireAttendanceAccess);

// ─── Employee Punch Endpoints ────────────────────────────────────────────────
router.post('/check-in', AttendanceController.checkIn);
router.post('/check-out', AttendanceController.checkOut);
router.post('/break/start', validateRequest(startBreakSchema), BreakController.start);
router.post('/break/end', validateRequest(endBreakSchema), BreakController.end);
router.get('/status', AttendanceController.getCurrentStatus);

// ─── Phase 6: Member Attendance Endpoints ────────────────────────────────────
router.get('/today', AttendanceController.getMemberTodayAttendance);
router.get('/history', AttendanceController.getMemberAttendanceHistory);

// ─── Phase 5: Company Admin Analytics Endpoints ──────────────────────────────
router.get('/records', adminOnly, AttendanceController.getCompanyAttendanceRecords);
router.get('/late-arrivals', adminOnly, AttendanceController.getCompanyLateArrivals);
router.get('/company-summary', adminOnly, AttendanceController.getCompanyAttendanceSummary);

// ─── Employee Calendar & Summary ─────────────────────────────────────────────
router.get('/calendar', AttendanceController.getCalendar);
router.get('/summary', (req, res, next) => {
    const role = (req as any).user?.role;
    const isAdmin = isAdminRoleName(role);
    // If Admin specifically requests organization-level daily/date-range summary without individual month/employee parameters
    if (isAdmin && !req.query.month && !req.query.employeeId && (req.query.date || (req.query.startDate && !req.query.year))) {
        return AttendanceController.getCompanyAttendanceSummary(req as any, res, next);
    }
    return AttendanceController.getSummary(req as any, res, next);
});

// ─── Adjustments Endpoints ───────────────────────────────────────────────────
router.post('/adjustments', requireCompanyFeature('enableAttendanceAdjustments'), AttendanceController.requestAdjustment);
router.get('/adjustments', AttendanceController.getAdjustments);

// ─── Leaves Endpoints ────────────────────────────────────────────────────────
router.post('/leaves', validateRequest(applyLeaveSchema), AttendanceController.applyLeave);
router.get('/leaves', AttendanceController.getLeaves);
router.get('/leaves/preview', AttendanceController.previewLeave);
router.patch('/leaves/:id/cancel', AttendanceController.cancelLeave);

// ─── Admin Attendance Endpoints ──────────────────────────────────────────────
router.get('/admin', adminOnly, AttendanceController.getAdminAttendanceList);
router.get('/admin/employees/:employeeId/calendar', adminOnly, AttendanceController.getAdminEmployeeCalendar);
router.post('/admin/finalize', adminOnly, AttendanceController.finalizeDailyAttendance);
router.patch('/admin/adjustments/:id/approve', adminOnly, AttendanceController.approveAdjustment);
router.patch('/admin/adjustments/:id/reject', adminOnly, AttendanceController.rejectAdjustment);
router.patch('/admin/leaves/:id/approve', adminOnly, AttendanceController.approveLeave);
router.patch('/admin/leaves/:id/approve-breakdown', adminOnly, AttendanceController.approveLeaveWithBreakdown);
router.patch('/admin/leaves/:id/reject', adminOnly, AttendanceController.rejectLeave);
router.post('/admin/leaves/:id/request-revision', adminOnly, AttendanceController.requestRevision);

// ─── Holidays Endpoints ──────────────────────────────────────────────────────
router.post('/holidays', adminOnly, AttendanceController.createHoliday);
router.get('/holidays', AttendanceController.getHolidays);
router.put('/holidays/:id', adminOnly, AttendanceController.updateHoliday);
router.delete('/holidays/:id', adminOnly, AttendanceController.deleteHoliday);

// ─── Reports Endpoints ───────────────────────────────────────────────────────
router.get('/reports/daily', adminOnly, AttendanceController.getDailyReport);
router.get('/reports/weekly', adminOnly, AttendanceController.getWeeklyReport);
router.get('/reports/monthly', adminOnly, AttendanceController.getMonthlyReport);
router.get('/reports/employee/:employeeId', adminOnly, AttendanceController.getEmployeeReport);

// ─── Single Attendance Record Lookup (Role-Aware) ────────────────────────────
router.get('/:attendanceId', (req, res, next) => {
    const role = (req as any).user?.role;
    const isAdmin = isAdminRoleName(role);
    if (isAdmin && !req.baseUrl.includes('member')) {
        return AttendanceController.getCompanyAttendanceRecordById(req as any, res, next);
    }
    return AttendanceController.getMemberAttendanceRecordById(req as any, res, next);
});

export default router;
