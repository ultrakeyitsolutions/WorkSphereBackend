import { Router } from 'express';
import { InvitationController } from './invitation.controller';
import {
    invitationBulkRateLimiter,
    invitationResendRateLimiter,
} from './invitation-rate-limit.service';

/**
 * All routes here are mounted under /api/v1/company/invitations
 * and protected by the company-admin middleware chain.
 */
const router = Router();

// POST /api/v1/company/invitations
router.post('/', invitationBulkRateLimiter, InvitationController.inviteMembers);

// GET  /api/v1/company/invitations
router.get('/', InvitationController.list);

// POST /api/v1/company/invitations/:invitationId/resend
router.post('/:invitationId/resend', invitationResendRateLimiter, InvitationController.resend);

// POST /api/v1/company/invitations/:invitationId/cancel
router.post('/:invitationId/cancel', InvitationController.cancel);

export default router;
