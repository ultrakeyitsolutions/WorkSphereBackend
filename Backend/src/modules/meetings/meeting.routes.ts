import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import meetingRequestRoutes from './meeting-request.routes';
import { MeetingController } from './meeting.controller';
import { requireModuleAccess } from '../../middleware/module-access.middleware';
import { meetingManagerAccess } from './meeting-manager-access';
import { MemberPermissionService } from '../access-control/member-permission.service';

const router = Router();

// Authentication and module access required for all meeting endpoints
router.use(authenticate);
router.use(requireModuleAccess('meetings'));

// ── Sub-routes ───────────────────────────────────────────────────────────────
router.use('/requests', meetingRequestRoutes);

// ── Instant Video Room Creation ───────────────────────────────────────────────
router.post('/instant', MemberPermissionService.require('QUICK_MEETING_CREATE'), MeetingController.createInstantMeeting);

// ── Summary Metrics ───────────────────────────────────────────────────────────
router.get('/summary-metrics', meetingManagerAccess('self-or-team'), MeetingController.getSummaryMetrics);

// ── List & Queries ────────────────────────────────────────────────────────────
router.get('/my', MeetingController.getMyMeetings);
router.get('/assigned', MeetingController.getAssignedMeetings);
// Rule manager-permissions: off keeps the role check (COMPANY_ADMIN, Admin, SUPER_ADMIN, MANAGER).
router.get('/company', meetingManagerAccess('company'), MeetingController.getCompanyMeetings);
router.get('/team', meetingManagerAccess('team'), MeetingController.getTeamMeetings);
router.get('/upcoming', MeetingController.getUpcomingMeetings);
router.get('/history', MeetingController.getMeetingHistory);
router.get('/availability', MeetingController.getAvailability);

// ── Consolidated Reports ──────────────────────────────────────────────────────
router.get('/reports', meetingManagerAccess('self-or-team'), MeetingController.getMeetingReports);

// ── Single Meeting Lifecycle Actions ──────────────────────────────────────────
router.get('/:meetingId', MeetingController.getMeetingById);
router.post('/:meetingId/accept', MeetingController.acceptMeeting);
router.post('/:meetingId/reject', MeetingController.rejectMeeting);
router.post('/:meetingId/reschedule-request', MemberPermissionService.requireSwitch('MEETING_UPDATE'), MeetingController.requestReschedule);

router.post('/:meetingId/reschedule/accept', MeetingController.acceptReschedule);
router.post('/:meetingId/reschedule/reject', MeetingController.rejectReschedule);
router.post('/:meetingId/reschedule/propose', MemberPermissionService.requireSwitch('MEETING_UPDATE'), MeetingController.proposeReschedule);

router.post('/:meetingId/cancel', MemberPermissionService.requireSwitch('MEETING_DELETE'), MeetingController.cancelMeeting);
router.post('/:meetingId/join', MeetingController.joinMeeting);

export default router;
