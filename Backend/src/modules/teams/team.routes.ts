import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { authorizeRoles } from '../../middleware/authorization.middleware';
import * as TeamController from './team.controller';
import * as TeamOrg from './organization/team-organization.controller';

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

/*
 * ORG 4: organization team management under /teams/org (registered before /:teamId so "org" is
 * never read as a team id). Company Admins only, through the centralized engine (DEPARTMENT /
 * STRUCTURE); /org/me for every employee. 404 while the organization foundation is off.
 */
router.get('/org', TeamOrg.listOrgTeams);
router.post('/org', TeamOrg.createOrgTeam);
router.get('/org/stats', TeamOrg.getOrgTeamStats);
router.get('/org/me', TeamOrg.getMyTeams);
// ORG 6D: Teams Without Department (before /org/:teamId).
router.post('/org/mapping/preview', TeamOrg.previewTeamMapping);
router.post('/org/mapping', TeamOrg.mapTeamsToDepartment);
router.get('/org/:teamId', TeamOrg.getOrgTeam);
router.patch('/org/:teamId', TeamOrg.updateOrgTeam);
router.patch('/org/:teamId/department', TeamOrg.linkOrgTeamDepartment);
router.patch('/org/:teamId/activate', TeamOrg.activateOrgTeam);
router.patch('/org/:teamId/deactivate', TeamOrg.deactivateOrgTeam);
router.patch('/org/:teamId/archive', TeamOrg.archiveOrgTeam);
router.patch('/org/:teamId/restore', TeamOrg.restoreOrgTeam);
router.get('/org/:teamId/dependencies', TeamOrg.getOrgTeamDependencies);
router.get('/org/:teamId/history', TeamOrg.getOrgTeamHistory);
router.get('/org/:teamId/positions', TeamOrg.getOrgTeamPositions);
router.get('/org/:teamId/reporting', TeamOrg.getOrgTeamReporting);
router.get('/org/:teamId/eligible', TeamOrg.getOrgTeamEligible);
// ORG 6B: projects of the shared team details.
router.get('/org/:teamId/projects', TeamOrg.getOrgTeamProjects);
router.post('/org/:teamId/projects', TeamOrg.linkOrgTeamProjects);
router.post('/org/:teamId/projects/unlink', TeamOrg.unlinkOrgTeamProjects);
router.post('/org/:teamId/lead', TeamOrg.assignOrgTeamLead);
router.patch('/org/:teamId/positions/:companyMemberId', TeamOrg.changeOrgTeamPosition);
router.post('/org/:teamId/members/preview', TeamOrg.previewOrgTeamMembers);
router.post('/org/:teamId/members', TeamOrg.addOrgTeamMembers);
router.delete('/org/:teamId/members/:companyMemberId', TeamOrg.removeOrgTeamMember);
router.patch('/org/:teamId/reporting/:companyMemberId', TeamOrg.setOrgTeamReporting);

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
