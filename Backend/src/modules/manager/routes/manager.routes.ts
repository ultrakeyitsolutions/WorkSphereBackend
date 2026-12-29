import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import { requireCompanyFeature } from '../../../middleware/feature-toggle.middleware';
import {
    requireManagerWorkspace,
    requireManagerPermission,
} from '../middleware/manager-access.middleware';
import { MANAGER_PERMISSIONS } from '../constants/manager.constants';

import * as ManagerDashboardController from '../controllers/manager-dashboard.controller';
import * as ManagerTeamController from '../controllers/manager-team.controller';
import * as ManagerEmployeeController from '../controllers/manager-employee.controller';
import * as ManagerProjectController from '../controllers/manager-project.controller';
import * as ManagerTaskController from '../controllers/manager-task.controller';
import * as ManagerReportController from '../controllers/manager-report.controller';
import * as ManagerReviewController from '../controllers/manager-review.controller';
import { ReportAccessService } from '../services/report-access.service';
import { validateRequest } from '../../../middleware/validateRequest';
import { createTaskSchema, updateTaskSchema } from '../../tasks/task.validator';
import { requireModuleAccess } from '../../../middleware/module-access.middleware';

const router = Router();

// All manager routes require authentication.
router.use(authenticate);
// Company-level feature toggle: Manager Dashboard must be enabled for the org.
// Runs before role/module checks so disabled features always return the
// canonical FEATURE_DISABLED response (403) instead of a generic module denial.
// Applied at router level so it covers every Manager Dashboard API incl. nested endpoints.
router.use(requireCompanyFeature('enableManagerDashboard'));
router.use(requireManagerWorkspace);

// ── Phase 6: Manager Dashboard ────────────────────────────────────────────────
router.get(
    '/dashboard',
    requireManagerPermission(MANAGER_PERMISSIONS.DASHBOARD_VIEW),
    ManagerDashboardController.getDashboard
);

// ── Phase 7: Team Management ──────────────────────────────────────────────────
router.get(
    '/teams',
    requireManagerPermission(MANAGER_PERMISSIONS.TEAMS_VIEW),
    ManagerTeamController.getTeams
);
router.get(
    '/teams/:teamId',
    requireManagerPermission(MANAGER_PERMISSIONS.TEAMS_VIEW),
    ManagerTeamController.getTeamById
);
router.get(
    '/teams/:teamId/members',
    requireManagerPermission(MANAGER_PERMISSIONS.TEAM_MEMBERS_VIEW),
    ManagerTeamController.getTeamMembers
);
router.get(
    '/teams/:teamId/overview',
    requireManagerPermission(MANAGER_PERMISSIONS.TEAMS_VIEW),
    ManagerTeamController.getTeamOverview
);
router.get(
    '/teams/:teamId/activity',
    requireManagerPermission(MANAGER_PERMISSIONS.TEAMS_VIEW),
    ManagerTeamController.getTeamActivity
);
router.get(
    '/teams/:teamId/performance',
    requireManagerPermission(MANAGER_PERMISSIONS.TEAMS_VIEW),
    ManagerTeamController.getTeamPerformance
);

// ── Phase 8: Individual Employee Inspection ───────────────────────────────────
router.get(
    '/employees',
    requireManagerPermission(MANAGER_PERMISSIONS.EMPLOYEE_PROFILE_VIEW),
    ManagerEmployeeController.getEmployees
);
router.get(
    '/employees/:employeeId',
    requireManagerPermission(MANAGER_PERMISSIONS.EMPLOYEE_PROFILE_VIEW),
    ManagerEmployeeController.getEmployeeById
);
router.get(
    '/employees/:employeeId/projects',
    requireManagerPermission(MANAGER_PERMISSIONS.EMPLOYEE_PROFILE_VIEW),
    ManagerEmployeeController.getEmployeeTasks
);
router.get(
    '/employees/:employeeId/tasks',
    requireManagerPermission(MANAGER_PERMISSIONS.EMPLOYEE_PROFILE_VIEW),
    ManagerEmployeeController.getEmployeeTasks
);
router.get(
    '/employees/:employeeId/attendance',
    requireManagerPermission(MANAGER_PERMISSIONS.REPORTS_ATTENDANCE_VIEW),
    ManagerEmployeeController.getEmployeeAttendance
);
router.get(
    '/employees/:employeeId/timesheets',
    requireManagerPermission(MANAGER_PERMISSIONS.REPORTS_TIMESHEET_VIEW),
    ManagerEmployeeController.getEmployeeTimesheets
);
router.get(
    '/employees/:employeeId/performance',
    requireManagerPermission(MANAGER_PERMISSIONS.REPORTS_EMPLOYEE_VIEW),
    ManagerEmployeeController.getEmployeePerformance
);
router.get(
    '/employees/:employeeId/escalations',
    requireManagerPermission(MANAGER_PERMISSIONS.ESCALATIONS_VIEW),
    ManagerEmployeeController.getEmployeeEscalations
);

// ── Phase 9: Project Management ───────────────────────────────────────────────
router.get(
    '/projects',
    requireManagerPermission(MANAGER_PERMISSIONS.PROJECTS_VIEW),
    ManagerProjectController.getProjects
);
router.get(
    '/projects/:projectId',
    requireManagerPermission(MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW),
    ManagerProjectController.getProjectById
);
router.get(
    '/projects/:projectId/members',
    requireManagerPermission(MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW),
    ManagerProjectController.getProjectMembers
);
router.get(
    '/projects/:projectId/tasks',
    requireManagerPermission(MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW),
    ManagerProjectController.getProjectTasks
);
router.get(
    '/projects/:projectId/report',
    requireManagerPermission(MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW),
    ManagerProjectController.getProjectReport
);
router.get(
    '/projects/:projectId/activity',
    requireManagerPermission(MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW),
    ManagerProjectController.getProjectActivity
);

router.get(
    '/projects/:projectId/assignees',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_ASSIGN),
    ManagerTaskController.getAssignees
);

// ── Phase 10: Task Management ─────────────────────────────────────────────────
router.get(
    '/tasks',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_VIEW),
    ManagerTaskController.getTasks
);
router.get(
    '/tasks/reports',
    ReportAccessService.guard('VIEW', 'TASK_MANAGEMENT'),
    ManagerReportController.getTaskManagementReport
);
router.get(
    '/tasks/:taskId',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_VIEW),
    ManagerTaskController.getTaskById
);
router.post(
    '/tasks',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_CREATE),
    validateRequest(createTaskSchema),
    ManagerTaskController.createTask
);
router.put(
    '/tasks/:taskId',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_UPDATE),
    validateRequest(updateTaskSchema),
    ManagerTaskController.updateTask
);
router.patch(
    '/tasks/:taskId/assign',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_ASSIGN),
    ManagerTaskController.assignTask
);
router.patch(
    '/tasks/:taskId/status',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_UPDATE),
    ManagerTaskController.updateTaskStatus
);
router.patch(
    '/tasks/:taskId/priority',
    requireManagerPermission(MANAGER_PERMISSIONS.TASKS_UPDATE),
    ManagerTaskController.updateTaskPriority
);

// ── Phase 11 & Phase 13: Professional Reporting & Export ──────────────────────
// The manager permission decides unless Grant Access turned the report on or off (ReportAccessService).
router.get('/reports', ManagerReportController.listReports);
router.get(
    '/reports/team-performance',
    ReportAccessService.guard('VIEW', 'TEAM_PERFORMANCE'),
    ManagerReportController.getTeamPerformanceReport
);
router.get(
    '/reports/employee-performance',
    ReportAccessService.guard('VIEW', 'EMPLOYEE_PERFORMANCE'),
    ManagerReportController.getEmployeePerformanceReport
);
router.get(
    '/reports/project-performance',
    ReportAccessService.guard('VIEW', 'PROJECT_PERFORMANCE'),
    ManagerReportController.getProjectPerformanceReport
);
router.get(
    '/reports/tasks',
    ReportAccessService.guard('VIEW', 'TASK_MANAGEMENT'),
    ManagerReportController.getTaskManagementReport
);
router.get(
    '/reports/attendance-timesheet',
    ReportAccessService.guard('VIEW', 'ATTENDANCE_TIMESHEET'),
    ManagerReportController.getAttendanceTimesheetReport
);
router.get(
    '/reports/workload',
    ReportAccessService.guard('VIEW', 'WORKLOAD_DISTRIBUTION'),
    ManagerReportController.getWorkloadDistributionReport
);
router.get(
    '/reports/escalations',
    ReportAccessService.guard('VIEW', 'ESCALATION_COMPLIANCE'),
    ManagerReportController.getEscalationReport
);
router.get(
    '/reports/activity',
    ReportAccessService.guard('VIEW', 'TEAM_ACTIVITY'),
    ManagerReportController.getTeamActivityReport
);
router.get(
    '/reports/deadlines',
    ReportAccessService.guard('VIEW', 'DEADLINE_DELIVERY'),
    ManagerReportController.getDeadlineDeliveryReport
);
router.get(
    '/reports/summary',
    ReportAccessService.guard('VIEW', 'MANAGEMENT_SUMMARY'),
    ManagerReportController.getManagementSummaryReport
);
router.get(
    '/reports/export',
    ReportAccessService.guard('EXPORT'),
    ManagerReportController.exportReport
);

// ── PR 7: leave and attendance-correction reviews (rule: manager-permissions) ──
// Each also needs its own module or company feature, and the employee inside the manager's scope.
const LEAVES = requireManagerPermission(MANAGER_PERMISSIONS.LEAVES_REVIEW);
const CORRECTIONS = requireManagerPermission(MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW);
const correctionsFeature = requireCompanyFeature('enableAttendanceAdjustments');
router.get('/leave-requests', requireModuleAccess('leave'), LEAVES, ManagerReviewController.getLeaveRequests);
router.patch('/leave-requests/:id/approve', requireModuleAccess('leave'), LEAVES, ManagerReviewController.approveLeave);
router.patch('/leave-requests/:id/reject', requireModuleAccess('leave'), LEAVES, ManagerReviewController.rejectLeave);
router.get('/attendance-corrections', correctionsFeature, requireModuleAccess('attendance'), CORRECTIONS, ManagerReviewController.getAttendanceCorrections);
router.patch('/attendance-corrections/:id/approve', correctionsFeature, requireModuleAccess('attendance'), CORRECTIONS, ManagerReviewController.approveAttendanceCorrection);
router.patch('/attendance-corrections/:id/reject', correctionsFeature, requireModuleAccess('attendance'), CORRECTIONS, ManagerReviewController.rejectAttendanceCorrection);

export default router;
