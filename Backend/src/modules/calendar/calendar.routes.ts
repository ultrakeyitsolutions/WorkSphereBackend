import { Router } from 'express';
import { CalendarController } from './calendar.controller';
import { WorkforceCalendarController } from './workforce-calendar.controller';
import { MemberPermissionService } from '../access-control/member-permission.service';

const router = Router();

// ── Calendar Events Endpoints ───────────────────────────────────────────────
router.get('/entitlements', CalendarController.getEntitlements);
router.get('/events', CalendarController.getEvents);
// MEETING_*: refused only when the company's On / Off switch is off for the person.
router.post('/events', MemberPermissionService.requireSwitch('MEETING_CREATE'), CalendarController.createEvent);
router.put('/events/:id', MemberPermissionService.requireSwitch('MEETING_UPDATE'), CalendarController.updateEvent);
router.patch('/events/:id/reschedule', MemberPermissionService.requireSwitch('MEETING_UPDATE'), CalendarController.rescheduleEvent);
router.patch('/events/:id/rsvp', CalendarController.rsvpEvent);
router.delete('/events/:id', MemberPermissionService.requireSwitch('MEETING_DELETE'), CalendarController.deleteEvent);
router.post('/events/:id/conference', CalendarController.prepareConference);

// ── Working days, holidays, shifts and leave ────────────────────────────────
router.get('/workforce', WorkforceCalendarController.get);
router.get('/workforce/options', WorkforceCalendarController.getOptions);

// ── Quick Meeting Generator ────────────────────────────────────────────────
// QUICK_MEETING_CREATE (rule member-permissions; off: not checked, as before).
router.post('/quick-meeting', MemberPermissionService.require('QUICK_MEETING_CREATE'), CalendarController.quickMeeting);

// ── OAuth Integrations ─────────────────────────────────────────────────────
router.get('/oauth/status', CalendarController.getOAuthStatus);
router.get('/oauth/:provider/config', CalendarController.getOAuthConfig);
router.post('/oauth/:provider/config', CalendarController.saveOAuthConfig);
router.post('/oauth/:provider/connect', CalendarController.connectOAuth);
router.delete('/oauth/:provider/disconnect', CalendarController.disconnectOAuth);

export default router;
