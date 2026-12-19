import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { authorizeRoles } from '../../middleware/authorization.middleware';
import * as TeamController from './team.controller';

const router = Router();

router.use(authenticate);

/*
 * Who can do what is decided in TeamService against the caller:
 *  - list / view       : admins see all teams; others see teams they lead, manage, belong to or are assigned to
 *  - create            : admins, and members with Manager access (they become the lead)
 *  - edit / members /
 *    projects / perf   : admins, or the team's own lead / managers
 *  - delete / lead     : admins only (below)
 *
 * Managers are invited with the system role "User", so the old role-name check
 * (authorizeRoles('MANAGER', 'Manager')) refused every manager.
 */
const ADMIN_ONLY = authorizeRoles('COMPANY_ADMIN', 'SUPER_ADMIN', 'Admin', 'ADMIN');

router.get('/', TeamController.getTeams);
router.get('/:teamId', TeamController.getTeamById);

router.post('/', TeamController.createTeam);
router.put('/:teamId', TeamController.updateTeam);
router.delete('/:teamId', ADMIN_ONLY, TeamController.deleteTeam);
router.post('/:teamId/members', TeamController.addTeamMembers);
router.delete('/:teamId/members', TeamController.removeTeamMembers);
router.post('/:teamId/projects', TeamController.linkTeamProjects);
router.delete('/:teamId/projects', TeamController.unlinkTeamProjects);
router.post('/:teamId/transfer-lead', ADMIN_ONLY, TeamController.transferTeamLead);
router.post('/:teamId/transfer-members', TeamController.transferTeamMembers);
router.get('/:teamId/performance', TeamController.getTeamPerformance);

export default router;
