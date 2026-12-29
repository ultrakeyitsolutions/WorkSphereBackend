import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { MeetingRequestController } from './meeting-request.controller';
import { requireCompanyFeature } from '../../middleware/feature-toggle.middleware';
import { MemberPermissionService } from '../access-control/member-permission.service';

const router = Router();

// Authentication required for all meeting request endpoints
router.use(authenticate);

// POST /api/meetings/requests (Quick meeting request creation)
router.post('/', requireCompanyFeature('enableQuickMeetings'), MemberPermissionService.require('QUICK_MEETING_CREATE'), MemberPermissionService.requireSwitch('MEETING_CREATE'), MeetingRequestController.createRequest);

// GET /api/meetings/requests/pending
router.get('/pending', MeetingRequestController.getPendingRequests);

export default router;
