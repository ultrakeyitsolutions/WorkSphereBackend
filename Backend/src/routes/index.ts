import { requireModuleAccess } from '../middleware/module-access.middleware';
import { authenticate } from '../middleware/auth.middleware';
import { Router } from 'express';
import authRoutes from '../modules/auth/auth.routes';
import superAdminRoutes from '../modules/super-admin/super-admin.routes';
import companyAdminRoutes from '../modules/companyadmin/company-admin.routes';
import publicInvitationRoutes from '../modules/companyadmin/invitations/public-invitation.routes';
import dashboardRoutes from '../modules/dashboard/dashboard.routes';
import permissionRoutes from '../modules/permissions/permission.routes';
import projectMemberRoutes from '../modules/companyadmin/projects/project-member.routes';
import chatRoutes from '../modules/chat/chat.routes';
import messageRoutes from '../modules/chat/message.routes';
import fileRoutes from '../modules/files/file.routes';
import callRoutes from '../modules/calls/call.routes';
import notificationRoutes from '../modules/notifications/notification.routes';
import notificationPreferenceRoutes from '../modules/notifications/notification-preference.routes';
import { env } from '../config/env';
import { healthHandler } from '../utils/health';

const router = Router();

// Health endpoint (same as GET /health): status, uptime, MongoDB connection state
router.get('/health', healthHandler);

// ── Public Modules ────────────────────────────────────────────────────────────
router.use('/auth', authRoutes);

// ── Public Account Recovery Routes (no auth) ──────────────────────────────────
// POST /api/v1/public/account-recovery-requests
// GET  /api/v1/public/account-recovery-requests/:requestId/status
// POST /api/v1/public/account-recovery-requests/:requestId/complete
import {
    publicAccountRecoveryRouter,
    superAdminAccountRecoveryRouter,
} from '../modules/auth/recovery/account-recovery.routes';

router.use('/v1/public', publicAccountRecoveryRouter);
router.use('/public', publicAccountRecoveryRouter);

// ── Super Admin Account Recovery Routes (SUPER_ADMIN auth required) ───────────
// GET  /api/v1/superadmin/account-recovery-requests
// GET  /api/v1/superadmin/account-recovery-requests/:requestId
// POST /api/v1/superadmin/account-recovery-requests/:requestId/approve
// POST /api/v1/superadmin/account-recovery-requests/:requestId/reject
router.use('/v1/superadmin', superAdminAccountRecoveryRouter);
router.use('/v1/super-admin', superAdminAccountRecoveryRouter);
router.use('/superadmin', superAdminAccountRecoveryRouter);
router.use('/super-admin', superAdminAccountRecoveryRouter);

// ── Public Invitation Routes (no auth) ────────────────────────────────────────
// GET  /api/v1/invitations/validate?token=xxx
// POST /api/v1/invitations/accept
// POST /api/v1/invitations/register
router.use('/v1/invitations', publicInvitationRoutes);
router.use('/invitations', publicInvitationRoutes);

// ── Public Multi-Tenant White-Label Branding Routes (no auth) ────────────────
// GET  /api/v1/public/branding/resolve
// GET  /api/v1/public/branding
import publicBrandingRoutes from '../modules/super-admin/white-label/public-branding.routes';
import publicTenantRoutes from '../modules/super-admin/white-label/public-tenant.routes';
import publicCompanyRoutes from '../modules/super-admin/companies/public-company.routes';
import { companyBrandingRouter } from '../modules/super-admin/white-label/white-label.routes';
import { WhiteLabelController } from '../modules/super-admin/white-label/white-label.controller';

router.use('/v1/public/companies', publicCompanyRoutes);
router.use('/public/companies', publicCompanyRoutes);
router.use('/v1/public/branding', publicBrandingRoutes);
router.use('/v1/public/tenant', publicTenantRoutes);
router.use('/public/branding', publicBrandingRoutes);
router.use('/public/tenant', publicTenantRoutes);
router.use('/v1/branding', publicBrandingRoutes);
router.use('/branding', publicBrandingRoutes);
router.use('/v1/company/branding', companyBrandingRouter);
router.use('/company/branding', companyBrandingRouter);
router.get('/v1/tenant/config', authenticate, WhiteLabelController.getTenantConfig);
router.get('/tenant/config', authenticate, WhiteLabelController.getTenantConfig);

// ── Permissions Route (auth required) ─────────────────────────────────────────
router.use('/v1/permissions', permissionRoutes);

// ── Unified Role-Aware Dashboard Routes (auth required) ───────────────────────
router.use('/dashboard', dashboardRoutes);
router.use('/v1/dashboard', dashboardRoutes);

// ── Company Admin Redesigned Dashboard Analytics Routes ───────────────────────
import companyDashboardRoutes from '../modules/dashboard/routes/company-dashboard.routes';
import memberDashboardRoutes from '../modules/dashboard/routes/member-dashboard.routes';

router.use('/v1/company/dashboard', companyDashboardRoutes);
router.use('/v1/company-admin/dashboard', companyDashboardRoutes);
router.use('/company/dashboard', companyDashboardRoutes);
router.use('/company-admin/dashboard', companyDashboardRoutes);

// ── Member Redesigned Dashboard Analytics Routes ──────────────────────────────
router.use('/v1/member/dashboard', memberDashboardRoutes);
router.use('/v1/members/dashboard', memberDashboardRoutes);
router.use('/member/dashboard', memberDashboardRoutes);

// ── Company Admin Attendance Analytics Routes ────────────────────────────────
import companyAttendanceRoutes from '../modules/attendance/company-attendance.routes';
import memberAttendanceRoutes from '../modules/attendance/member-attendance.routes';

router.use('/v1/company/attendance', companyAttendanceRoutes);
router.use('/v1/company-admin/attendance', companyAttendanceRoutes);
router.use('/company/attendance', companyAttendanceRoutes);
router.use('/company-admin/attendance', companyAttendanceRoutes);

// ── Member Attendance Routes ──────────────────────────────────────────────────
router.use('/v1/member/attendance', authenticate, requireModuleAccess('attendance'), memberAttendanceRoutes);
router.use('/v1/members/attendance', authenticate, requireModuleAccess('attendance'), memberAttendanceRoutes);
router.use('/member/attendance', authenticate, requireModuleAccess('attendance'), memberAttendanceRoutes);

// ── Company & Member Routes (auth required) ──────────────────────────────────
import { companySupportRoutes } from '../modules/support-tickets/support-ticket.routes';
import { backupReportRoutes } from '../modules/super-admin/backups/backup.routes';
router.use('/company/support-tickets', companySupportRoutes);
router.use('/v1/company/support-tickets', companySupportRoutes);
import { legalRoutes, publicLegalRoutes } from '../modules/legal/legal.routes';
router.use('/legal', legalRoutes);
import { companyIntegrationRoutes, externalApiRoutes } from '../modules/integrations/integration.routes';
import { companySsoRoutes } from '../modules/auth/sso/sso.routes';
router.use('/company/integrations', companyIntegrationRoutes);
router.use('/v1/company/integrations', companyIntegrationRoutes);
router.use('/company/sso', companySsoRoutes);
router.use('/v1/company/sso', companySsoRoutes);
// For other tools, with an API key instead of a sign-in
router.use('/ext/v1', externalApiRoutes);
router.use('/v1/legal', legalRoutes);
router.use('/public/legal', publicLegalRoutes);
router.use('/v1/public/legal', publicLegalRoutes);
import { publicContactRoutes } from '../modules/contact/contact.routes';
router.use('/public/contact', publicContactRoutes);
router.use('/v1/public/contact', publicContactRoutes);
router.use('/public/backup-reports', backupReportRoutes);
router.use('/v1/public/backup-reports', backupReportRoutes);

router.use('/company', companyAdminRoutes);
router.use('/company-admin', companyAdminRoutes);
router.use('/companyadmin', companyAdminRoutes);
router.use('/v1/company', companyAdminRoutes);
router.use('/v1/company-admin', companyAdminRoutes);
router.use('/v1/companyadmin', companyAdminRoutes);
router.use('/v1/member', companyAdminRoutes);
router.use('/v1/members', companyAdminRoutes);

// ── User / Member Profile Routes (auth required) ─────────────────────────────
import userProfileRoutes from '../modules/users/user-profile.routes';
router.use('/v1/user/profile', userProfileRoutes);
router.use('/user/profile', userProfileRoutes);
router.use('/v1/member/profile', userProfileRoutes);
router.use('/member/profile', userProfileRoutes);


// ── Communication & Global Media Modules ──────────────────────────────────────
router.use('/projects', authenticate, requireModuleAccess('projects'), projectMemberRoutes);
router.use('/conversations', authenticate, requireModuleAccess('chat'), chatRoutes);
router.use('/messages', authenticate, requireModuleAccess('chat'), messageRoutes);
router.use('/files', authenticate, fileRoutes);
router.use('/calls', callRoutes);
router.use('/notifications', notificationRoutes);

import meetingRoutes from '../modules/meetings/meeting.routes';
import stickyNoteRoutes from '../modules/sticky-notes/sticky-note.routes';

// ── Meetings Module ───────────────────────────────────────────────────────────
router.use('/meetings', authenticate, requireModuleAccess('meetings'), meetingRoutes);
router.use('/v1/meetings', authenticate, requireModuleAccess('meetings'), meetingRoutes);

// ── Sticky Notes Module ───────────────────────────────────────────────────────
router.use('/sticky-notes', stickyNoteRoutes);
router.use('/v1/sticky-notes', stickyNoteRoutes);

// Also alias under /v1 for flexibility
router.use('/v1/projects', authenticate, requireModuleAccess('projects'), projectMemberRoutes);
router.use('/v1/conversations', authenticate, requireModuleAccess('chat'), chatRoutes);
router.use('/v1/messages', authenticate, requireModuleAccess('chat'), messageRoutes);
router.use('/v1/files', authenticate, fileRoutes);
router.use('/v1/calls', callRoutes);
router.use('/v1/notifications', notificationRoutes);
router.use('/v1/company/notification-preferences', notificationPreferenceRoutes);

import attendanceRoutes from '../modules/attendance/attendance.routes';

// ── Attendance Module (auth required) ─────────────────────────────────────────
// Sign-in and Module Access are checked inside the router (attendance-access.ts), alike for every path.
router.use('/attendance', attendanceRoutes);
router.use('/v1/attendance', attendanceRoutes);
router.use('/admin/attendance', attendanceRoutes);
router.use('/v1/admin/attendance', attendanceRoutes);

import impersonationRoutes from '../modules/super-admin/impersonation/impersonation.routes';

// ── Impersonation Routes (Super Admin & Company Admin) ────────────────────────
// POST /api/superadmin/impersonation/start
// POST /api/superadmin/impersonation/stop
// GET  /api/superadmin/impersonation/current
// POST /api/v1/company/impersonation/start
router.use('/superadmin/impersonation', impersonationRoutes);
router.use('/super-admin/impersonation', impersonationRoutes);
router.use('/v1/superadmin/impersonation', impersonationRoutes);
router.use('/v1/super-admin/impersonation', impersonationRoutes);
router.use('/company/impersonation', impersonationRoutes);
router.use('/companyadmin/impersonation', impersonationRoutes);
router.use('/company-admin/impersonation', impersonationRoutes);
router.use('/v1/company/impersonation', impersonationRoutes);
router.use('/v1/companyadmin/impersonation', impersonationRoutes);
router.use('/v1/company-admin/impersonation', impersonationRoutes);

import superAdminDashboardRoutes from '../modules/super-admin';

// ── Super Admin Dashboard & Modular Routes ────────────────────────────────────
router.use('/superadmin', superAdminDashboardRoutes);
router.use('/super-admin', superAdminDashboardRoutes);
router.use('/v1/superadmin', superAdminDashboardRoutes);
router.use('/v1/super-admin', superAdminDashboardRoutes);

// ── Global Search Routes (auth required, role-aware) ─────────────────────────
import globalSearchRoutes from '../modules/super-admin/global-search/global-search.routes';
router.use('/global-search', globalSearchRoutes);
router.use('/v1/global-search', globalSearchRoutes);

// ── Payment & Subscription Billing Routes ──────────────────────────────────
import { paymentRoutes } from '../modules/payments';
router.use('/v1/payments', paymentRoutes);
router.use('/payments', paymentRoutes);

// ── Escalation & Workforce Compliance Routes ───────────────────────────────
import escalationRoutes from '../modules/escalation/routes/escalation.routes';
router.use('/escalations', escalationRoutes);
router.use('/v1/escalations', escalationRoutes);

// ── Manager Workspace & Team Access Routes ──────────────────────────────────
import managerRoutes from '../modules/manager/routes/manager.routes';
import managerAdminRoutes from '../modules/manager/routes/manager-admin.routes';
import teamRoutes from '../modules/teams/team.routes';

import managerSelfRoutes from '../modules/manager/routes/manager-self.routes';
// The screens ask here whether the workspace may open (no module gate in front: see the file).
router.use('/manager-access', managerSelfRoutes);
router.use('/v1/manager-access', managerSelfRoutes);

import accessRoutes from '../modules/access-control/access.routes';
// PR 8: capabilities for buttons without a resource list (public decisions only).
router.use('/access', accessRoutes);
router.use('/v1/access', accessRoutes);

router.use('/manager', authenticate, requireModuleAccess('manager'), managerRoutes);
router.use('/v1/manager', authenticate, requireModuleAccess('manager'), managerRoutes);

import reportsRoutes from '../modules/manager/routes/reports.routes';
router.use('/reports', reportsRoutes);
router.use('/v1/reports', reportsRoutes);

router.use('/teams', teamRoutes);
router.use('/v1/teams', teamRoutes);

// ── Departments (ORG 1, read-only; behind ORGANIZATION_FOUNDATION_MODE) ──────
import departmentRoutes from '../modules/organization/department.routes';
router.use('/departments', departmentRoutes);
router.use('/v1/departments', departmentRoutes);

// ── Organization permission policies (ORG 5; rule organization-permissions decides enforcement) ──
import orgPermissionRoutes from '../modules/organization/permissions/org-permission.routes';
router.use('/organization-permissions', orgPermissionRoutes);
router.use('/v1/organization-permissions', orgPermissionRoutes);

// ── Organization transfers and swaps (ORG 6; Company Admins, delegated capabilities when enforced) ──
import orgTransferRoutes from '../modules/organization/transfers/org-transfer.routes';
router.use('/organization-transfers', orgTransferRoutes);
router.use('/v1/organization-transfers', orgTransferRoutes);
// ORG 7: multiple department memberships
import orgMembershipRoutes from '../modules/organization/memberships/membership.routes';
router.use('/organization-memberships', orgMembershipRoutes);
router.use('/v1/organization-memberships', orgMembershipRoutes);
// ── Temporary delegation (ORG 8; rule organization-delegation, default off) ──
import orgDelegationRoutes from '../modules/organization/delegations/delegation.routes';
router.use('/organization-delegations', orgDelegationRoutes);
router.use('/v1/organization-delegations', orgDelegationRoutes);
// ── Approval workflows and requests (ORG 9; rule organization-approvals, default off) ──
import orgApprovalRoutes from '../modules/organization/approvals/approval.routes';
router.use('/organization-approvals', orgApprovalRoutes);
router.use('/v1/organization-approvals', orgApprovalRoutes);
// ── Interactive organization chart (ORG 10; read only, foundation-gated) ──
import orgChartRoutes from '../modules/organization/chart/org-chart.routes';
router.use('/organization-chart', orgChartRoutes);
router.use('/v1/organization-chart', orgChartRoutes);
// ── My Department / My Team (read only; the units a person leads) ──
import unitRoutes from '../modules/organization/units/unit.routes';
router.use('/organization-units', unitRoutes);
router.use('/v1/organization-units', unitRoutes);
// ── Permission simulator (ORG 11; read only, Company Admins, foundation-gated) ──
import orgSimulatorRoutes from '../modules/organization/simulator/simulator.routes';
router.use('/organization-simulator', orgSimulatorRoutes);
router.use('/v1/organization-simulator', orgSimulatorRoutes);

// ── Organization analytics, health and activity (ORG 12C/12D; read only, Company Admins, foundation-gated) ──
import orgAnalyticsRoutes from '../modules/organization/analytics/org-analytics.routes';
router.use('/organization-analytics', orgAnalyticsRoutes);
router.use('/v1/organization-analytics', orgAnalyticsRoutes);

router.use('/superadmin/managers', managerAdminRoutes);
router.use('/v1/superadmin/managers', managerAdminRoutes);
router.use('/super-admin/managers', managerAdminRoutes);
router.use('/v1/super-admin/managers', managerAdminRoutes);
router.use('/companyadmin/managers', managerAdminRoutes);
router.use('/v1/companyadmin/managers', managerAdminRoutes);

// ── Status Updates Module (Member Daily Reports & Company Admin Monitoring) ──
import { statusUpdateRoutes } from '../modules/status-updates';
router.use('/status-updates', statusUpdateRoutes);
router.use('/v1/status-updates', statusUpdateRoutes);
router.use('/company/status-updates', statusUpdateRoutes);
router.use('/v1/company/status-updates', statusUpdateRoutes);
router.use('/member/status-updates', statusUpdateRoutes);
router.use('/v1/member/status-updates', statusUpdateRoutes);

// ── Legacy / Plan / Storage Super Admin Routes ────────────────────────────────
router.use('/super-admin', superAdminRoutes);

export default router;

