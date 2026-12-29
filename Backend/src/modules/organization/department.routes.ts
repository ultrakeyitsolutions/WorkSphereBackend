/**
 * Read-only Department API (ORG 1G), mounted at /api/v1/departments and /api/departments.
 *
 *   GET /access        is the foundation on, and what may the caller do (always 200)
 *   GET /              paginated list: search, status, parentId, sort, order, includeCounts
 *   GET /options       small records for selectors; ids= resolves selected values
 *   GET /hierarchy     the tree (scoped)
 *   GET /me            the caller's own memberships
 *   GET /:departmentId one department with its path
 *
 * ORG 2 management (Company Admins of the session company, through AccessControlService):
 *   GET    /stats, /code-suggestion
 *   POST   /                      create
 *   PATCH  /:id                   edit details and parent (version required)
 *   PATCH  /:id/activate | /:id/deactivate
 *   DELETE /:id                   archive (soft; blocked by dependencies)
 *   POST   /:id/restore           back as INACTIVE
 *   GET    /:id/dependencies | /:id/history | /:id/teams | /:id/members
 *
 * ORG 3 leadership (Company Admins; a position grants nothing):
 *   GET    /:id/leadership                       head, assistant heads, vacancy, previous leaders
 *   GET    /:id/leadership/eligible-members      server-side search, paginated, with reasons
 *   GET    /:id/leadership/history               leadership timeline
 *   POST   /:id/leadership/head                  assign a head (none yet)
 *   POST   /:id/leadership/assistants            add an assistant head
 *   PATCH  /:id/leadership/replace               replace the head (previous head → assistant or member)
 *   PATCH  /:id/leadership/:assignmentId/position  promote, demote, back to member
 *   DELETE /:id/leadership/:assignmentId          remove the position (membership stays)
 *
 * Static paths are registered before /:departmentId. Authorization happens in the handlers;
 * the foundation rollout answers 404 when off. Member transfers and team workflows come later.
 */
import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import * as DepartmentController from './department.controller';

const router = Router();

router.use(authenticate);

router.get('/access', DepartmentController.getDepartmentAccess);
router.get('/options', DepartmentController.listDepartmentOptions);
router.get('/hierarchy', DepartmentController.getDepartmentHierarchy);
router.get('/me', DepartmentController.getMyDepartments);
router.get('/stats', DepartmentController.getDepartmentStats);
router.get('/code-suggestion', DepartmentController.suggestDepartmentCodeHandler);
router.get('/', DepartmentController.listDepartments);
router.post('/', DepartmentController.createDepartment);
router.get('/:departmentId', DepartmentController.getDepartment);
router.patch('/:departmentId', DepartmentController.updateDepartment);
router.delete('/:departmentId', DepartmentController.archiveDepartment);
router.patch('/:departmentId/activate', DepartmentController.activateDepartment);
router.patch('/:departmentId/deactivate', DepartmentController.deactivateDepartment);
router.post('/:departmentId/restore', DepartmentController.restoreDepartment);
router.get('/:departmentId/dependencies', DepartmentController.getDepartmentDependencies);
router.get('/:departmentId/history', DepartmentController.getDepartmentHistory);
router.get('/:departmentId/teams', DepartmentController.getDepartmentTeams);
router.get('/:departmentId/members', DepartmentController.getDepartmentMembers);
// ORG 3: leadership (static segments before /:assignmentId).
router.get('/:departmentId/leadership', DepartmentController.getDepartmentLeadership);
router.get('/:departmentId/leadership/eligible-members', DepartmentController.getEligibleLeaders);
router.get('/:departmentId/leadership/history', DepartmentController.getDepartmentLeadershipHistory);
router.post('/:departmentId/leadership/head', DepartmentController.assignDepartmentHead);
router.post('/:departmentId/leadership/assistants', DepartmentController.addAssistantHead);
router.patch('/:departmentId/leadership/replace', DepartmentController.replaceDepartmentHead);
router.patch('/:departmentId/leadership/:assignmentId/position', DepartmentController.changeLeadershipPosition);
router.delete('/:departmentId/leadership/:assignmentId', DepartmentController.removeLeadership);

export default router;
