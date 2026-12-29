/**
 * Organization permission policies (ORG 5F), mounted at /api/v1/organization-permissions and
 * /api/organization-permissions. Authorization in the handlers (org-permission.controller.ts).
 *
 *   GET    /access                       enabled for the company, may the caller manage (always 200)
 *   GET    /me                           the caller's own access summary (My Access)
 *   GET    /catalogue                    editable and read-only permissions, by module
 *   GET    /overview                     counts, drafts, rollout state
 *   GET    /targets                      targets with a published policy or a draft
 *   GET    /policy?targetType&targetId&position&contextType     one target in the editor
 *   GET    /policy/history?…             revisions of one target
 *   GET    /history                      every publication of the company
 *   PUT    /policy/draft                 save a draft (draftVersion: null for a new one)
 *   DELETE /policy/draft                 discard a draft
 *   POST   /policy/validate              unsupported keys, parent locks, narrowed scopes
 *   POST   /policy/preview               impact of publishing the draft
 *   POST   /policy/publish               publish (confirm, draftVersion, companyRevision)
 *   POST   /policy/restore/preview       impact of restoring a revision
 *   POST   /policy/restore               restore a revision as a new revision
 *   POST   /policy/bulk                  the same changes into several drafts
 *   POST   /policy/copy                  copy one target's rules into drafts of others
 *   GET    /templates                    POST /templates   PATCH /templates/:id   DELETE /templates/:id
 *   POST   /templates/:id/apply          apply a template to targets as drafts
 *   GET    /effective/:userId            a member's effective access (admin)
 *   GET    /explain/:userId?permission&projectId   why (admin)
 *   GET    /switches?targetType&targetId  simple On / Off switches of a department, team or person
 *   POST   /switches/preview              who one switch would affect
 *   POST   /switches/apply                turn it (applies at once)
 *   GET    /switches/history              latest switch changes
 *   POST   /switches/mode/preview         who gains or loses access when "closest setting wins" starts or stops
 *   POST   /switches/mode                 start or stop it for the company
 *   GET    /effective/:userId/contexts?departmentId&teamId   ORG 7G: per-department comparison (admin)
 */
import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as C from './org-permission.controller';
import * as S from './access-switches.controller';

const router = Router();
router.use(authenticate);

router.get('/access', C.getAccess);
router.get('/me', C.getMyAccess);
router.get('/catalogue', C.getCatalogue);
router.get('/overview', C.getOverview);
router.get('/targets', C.listTargets);
router.get('/history', C.getCompanyHistory);
router.get('/policy', C.getPolicy);
router.get('/policy/history', C.getPolicyHistory);
router.put('/policy/draft', C.saveDraft);
router.delete('/policy/draft', C.discardDraft);
router.post('/policy/validate', C.validatePolicy);
router.post('/policy/preview', C.previewPolicy);
router.post('/policy/publish', C.publishPolicy);
router.post('/policy/restore/preview', C.previewRestoreRevision);
router.post('/policy/restore', C.restoreRevision);
router.post('/policy/bulk', C.bulkUpdate);
router.post('/policy/copy', C.copyPolicy);
router.get('/templates', C.listTemplates);
router.post('/templates', C.createTemplate);
router.patch('/templates/:templateId', C.updateTemplate);
router.delete('/templates/:templateId', C.archiveTemplate);
router.post('/templates/:templateId/apply', C.applyTemplate);
router.get('/effective/:userId/contexts', C.getEffectiveAccessByContext);
router.get('/effective/:userId', C.getEffectiveAccess);
router.get('/explain/:userId', C.explainAccess);
router.get('/switches', S.getSwitches);
router.get('/switches/history', S.getSwitchHistory);
router.post('/switches/preview', S.previewSwitch);
router.post('/switches/apply', S.applySwitch);
router.post('/switches/mode/preview', S.previewMode);
router.post('/switches/mode', S.setMode);

export default router;
